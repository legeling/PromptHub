import type {
  AgentIdentityPreferences,
  BuiltinAgentOverrideConfig,
  CustomAgentConfig,
  Settings,
} from "@prompthub/shared/types";
import type { SettingsActionContext } from "./settings-action-context";
import type { SettingsState } from "./settings-types";

const INITIAL_COMMIT_SEQUENCE = 0;
const INITIAL_IN_FLIGHT_COUNT = 0;

interface ConfirmedFieldSnapshot<TValue> {
  value: TValue;
  updatedAt: string;
}

interface FieldPersistenceTracker<TValue> {
  latestSequence: number;
  highestConfirmedSequence: number;
  inFlightCount: number;
  confirmedSnapshot: ConfirmedFieldSnapshot<TValue> | null;
}

interface AgentFieldTrackerMap {
  customAgents: FieldPersistenceTracker<CustomAgentConfig[]>;
  builtinAgentOverrides: FieldPersistenceTracker<
    Record<string, BuiltinAgentOverrideConfig>
  >;
  agentIdentityPreferences: FieldPersistenceTracker<AgentIdentityPreferences>;
}

interface AgentSettingsCommitPayload {
  customAgents?: CustomAgentConfig[];
  builtinAgentOverrides?: Record<string, BuiltinAgentOverrideConfig>;
  agentIdentityPreferences?: AgentIdentityPreferences;
}

export interface AgentSettingsPersistenceController {
  commitCustomAgents: (customAgents: CustomAgentConfig[]) => Promise<void>;
  commitBuiltinAgentOverrides: (
    builtinAgentOverrides: Record<string, BuiltinAgentOverrideConfig>,
    agentIdentityPreferences?: AgentIdentityPreferences,
  ) => Promise<void>;
}

/**
 * 为单个受管设置字段创建初始在途追踪状态。
 *
 * @returns {FieldPersistenceTracker<TValue>} 初始化后的单字段追踪器
 * @throws {Error} 本函数不主动抛出异常
 */
function createFieldTracker<TValue>(): FieldPersistenceTracker<TValue> {
  return {
    latestSequence: INITIAL_COMMIT_SEQUENCE,
    highestConfirmedSequence: INITIAL_COMMIT_SEQUENCE,
    inFlightCount: INITIAL_IN_FLIGHT_COUNT,
    confirmedSnapshot: null,
  };
}

/**
 * 通知已加载的 Agent 工作台同步最新的 Codex 身份偏好。
 *
 * @param {AgentIdentityPreferences} preferences 已规范化的 Agent 身份偏好
 * @returns {void}
 * @throws {Error} 本函数不主动抛出异常
 */
function notifyManagedAgentIdentities(
  preferences: AgentIdentityPreferences,
): void {
  void import("../agent.store").then(({ useAgentStore }) => {
    useAgentStore.getState().applyIdentityPreferences(preferences);
  });
}

/**
 * 为指定字段追踪器分配单调递增序号，并在该字段无在途写入时捕获最近已确认基线。
 *
 * @param {FieldPersistenceTracker<TValue>} tracker 目标字段追踪器
 * @param {TValue} currentValue 提交前该字段的内存值
 * @param {string} currentUpdatedAt 提交前的设置更新时间戳
 * @returns {number} 本次提交在该字段上的序号
 * @throws {Error} 本函数不主动抛出异常
 */
function beginFieldCommit<TValue>(
  tracker: FieldPersistenceTracker<TValue>,
  currentValue: TValue,
  currentUpdatedAt: string,
): number {
  if (tracker.inFlightCount === INITIAL_IN_FLIGHT_COUNT) {
    tracker.confirmedSnapshot = {
      value: currentValue,
      updatedAt: currentUpdatedAt,
    };
  }

  tracker.inFlightCount += 1;
  tracker.latestSequence += 1;
  return tracker.latestSequence;
}

/**
 * 在主进程确认落盘成功后按序号推进该字段的已确认基线，并保留仍有在途写入时的基线引用。
 *
 * 当仍有其他并发写入在途时不得提前清空基线，否则后续并发写入失败将无已确认快照可回滚。
 *
 * @param {FieldPersistenceTracker<TValue>} tracker 目标字段追踪器
 * @param {number} sequence 本次提交在该字段上的序号
 * @param {TValue} confirmedValue 本次已在主进程落盘成功的字段值
 * @param {string} confirmedUpdatedAt 提交确认后的时间戳
 * @returns {boolean} 本次提交是否为该字段当前最新提交
 * @throws {Error} 本函数不主动抛出异常
 */
function finishFieldCommitSuccess<TValue>(
  tracker: FieldPersistenceTracker<TValue>,
  sequence: number,
  confirmedValue: TValue,
  confirmedUpdatedAt: string,
): boolean {
  tracker.inFlightCount -= 1;

  if (sequence > tracker.highestConfirmedSequence) {
    tracker.highestConfirmedSequence = sequence;
    tracker.confirmedSnapshot = {
      value: confirmedValue,
      updatedAt: confirmedUpdatedAt,
    };
  }

  const isLatestForField = sequence === tracker.latestSequence;

  if (tracker.inFlightCount === INITIAL_IN_FLIGHT_COUNT) {
    tracker.confirmedSnapshot = null;
  }

  return isLatestForField;
}

/**
 * 在主进程落盘失败后仅在无更新提交覆盖该字段时返回回滚快照，绝不干扰其他字段。
 *
 * @param {FieldPersistenceTracker<TValue>} tracker 目标字段追踪器
 * @param {number} sequence 本次提交在该字段上的序号
 * @returns {ConfirmedFieldSnapshot<TValue> | null} 需要应用回滚的基线快照；若已有更新提交则返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
function finishFieldCommitFailure<TValue>(
  tracker: FieldPersistenceTracker<TValue>,
  sequence: number,
): ConfirmedFieldSnapshot<TValue> | null {
  tracker.inFlightCount -= 1;

  let rollbackSnapshot: ConfirmedFieldSnapshot<TValue> | null = null;
  if (
    sequence === tracker.latestSequence &&
    tracker.confirmedSnapshot !== null
  ) {
    rollbackSnapshot = tracker.confirmedSnapshot;
  }

  if (tracker.inFlightCount === INITIAL_IN_FLIGHT_COUNT) {
    tracker.confirmedSnapshot = null;
  }

  return rollbackSnapshot;
}

/**
 * 创建按字段隔离的 Agent 根目录与身份设置耐久持久化控制器。
 *
 * 通过为 `customAgents`、`builtinAgentOverrides` 与 `agentIdentityPreferences` 各自独立维护
 * 提交序号、在途计数与最近已确认落盘基线，保证：
 * 1. 每次保存均严格等待主进程原子写入完成，绝不静默吞错；
 * 2. 跨字段并发交错时，任一字段写入失败绝不回滚或覆盖其他字段已成功的写入；
 * 3. 同字段多笔并发交错时，前序成功不会提前清空在途基线，后续写入失败可精准回滚到最近已确认值。
 *
 * @param {SettingsActionContext} context 设置 store 动作上下文
 * @returns {AgentSettingsPersistenceController} 耐久持久化控制器实例
 * @throws {Error} 控制器方法在主进程持久化失败时向上抛出原始错误
 */
export function createAgentSettingsPersistenceController(
  context: SettingsActionContext,
): AgentSettingsPersistenceController {
  const trackers: AgentFieldTrackerMap = {
    customAgents: createFieldTracker<CustomAgentConfig[]>(),
    builtinAgentOverrides: createFieldTracker<
      Record<string, BuiltinAgentOverrideConfig>
    >(),
    agentIdentityPreferences: createFieldTracker<AgentIdentityPreferences>(),
  };

  /**
   * 执行单次带字段级并发保序与精准回滚保护的耐久持久化提交。
   *
   * @param {AgentSettingsCommitPayload} payload 待提交的受管字段集合
   * @returns {Promise<void>} 主进程持久化完成后的 Promise
   * @throws {Error} 当主进程校验拒绝、IPC 不可用或落盘失败时抛出异常
   */
  async function commitDurablePatch(
    payload: AgentSettingsCommitPayload,
  ): Promise<void> {
    const currentState = context.get();
    const memoryPatch: Partial<SettingsState> = {};
    const mainPatch: Partial<Settings> = {};

    let customSequence: number | null = null;
    let builtinSequence: number | null = null;
    let identitySequence: number | null = null;

    if (payload.customAgents !== undefined) {
      customSequence = beginFieldCommit(
        trackers.customAgents,
        currentState.customAgents,
        currentState.settingsUpdatedAt,
      );
      memoryPatch.customAgents = payload.customAgents;
      mainPatch.customAgents = payload.customAgents;
    }

    if (payload.builtinAgentOverrides !== undefined) {
      builtinSequence = beginFieldCommit(
        trackers.builtinAgentOverrides,
        currentState.builtinAgentOverrides,
        currentState.settingsUpdatedAt,
      );
      memoryPatch.builtinAgentOverrides = payload.builtinAgentOverrides;
      mainPatch.builtinAgentOverrides = payload.builtinAgentOverrides;
    }

    if (payload.agentIdentityPreferences !== undefined) {
      identitySequence = beginFieldCommit(
        trackers.agentIdentityPreferences,
        currentState.agentIdentityPreferences,
        currentState.settingsUpdatedAt,
      );
      memoryPatch.agentIdentityPreferences = payload.agentIdentityPreferences;
      mainPatch.agentIdentityPreferences = payload.agentIdentityPreferences;
    }

    context.setTouched(memoryPatch);
    const touchedUpdatedAt = context.get().settingsUpdatedAt;

    try {
      await context.persistSettingsToMain(mainPatch);
    } catch (error) {
      const rollbackPatch: Partial<SettingsState> = {};
      let hasRollback = false;
      let restoredIdentity: AgentIdentityPreferences | null = null;

      if (customSequence !== null) {
        const snapshot = finishFieldCommitFailure(
          trackers.customAgents,
          customSequence,
        );
        if (snapshot !== null) {
          rollbackPatch.customAgents = snapshot.value;
          rollbackPatch.settingsUpdatedAt = snapshot.updatedAt;
          hasRollback = true;
        }
      }

      if (builtinSequence !== null) {
        const snapshot = finishFieldCommitFailure(
          trackers.builtinAgentOverrides,
          builtinSequence,
        );
        if (snapshot !== null) {
          rollbackPatch.builtinAgentOverrides = snapshot.value;
          rollbackPatch.settingsUpdatedAt = snapshot.updatedAt;
          hasRollback = true;
        }
      }

      if (identitySequence !== null) {
        const snapshot = finishFieldCommitFailure(
          trackers.agentIdentityPreferences,
          identitySequence,
        );
        if (snapshot !== null) {
          rollbackPatch.agentIdentityPreferences = snapshot.value;
          rollbackPatch.settingsUpdatedAt = snapshot.updatedAt;
          restoredIdentity = snapshot.value;
          hasRollback = true;
        }
      }

      if (hasRollback) {
        context.set(rollbackPatch);
      }

      if (restoredIdentity !== null) {
        notifyManagedAgentIdentities(restoredIdentity);
      }

      throw error;
    }

    let shouldRefreshConsumers = false;
    let shouldRefreshIdentity = false;

    if (customSequence !== null && payload.customAgents !== undefined) {
      const isLatest = finishFieldCommitSuccess(
        trackers.customAgents,
        customSequence,
        payload.customAgents,
        touchedUpdatedAt,
      );
      if (isLatest) {
        shouldRefreshConsumers = true;
      }
    }

    if (
      builtinSequence !== null &&
      payload.builtinAgentOverrides !== undefined
    ) {
      const isLatest = finishFieldCommitSuccess(
        trackers.builtinAgentOverrides,
        builtinSequence,
        payload.builtinAgentOverrides,
        touchedUpdatedAt,
      );
      if (isLatest) {
        shouldRefreshConsumers = true;
      }
    }

    if (
      identitySequence !== null &&
      payload.agentIdentityPreferences !== undefined
    ) {
      const isLatest = finishFieldCommitSuccess(
        trackers.agentIdentityPreferences,
        identitySequence,
        payload.agentIdentityPreferences,
        touchedUpdatedAt,
      );
      if (isLatest) {
        shouldRefreshConsumers = true;
        shouldRefreshIdentity = true;
      }
    }

    if (shouldRefreshConsumers) {
      context.refreshAfterAgentSettingsPersist();
    }

    if (
      shouldRefreshIdentity &&
      payload.agentIdentityPreferences !== undefined
    ) {
      notifyManagedAgentIdentities(payload.agentIdentityPreferences);
    }
  }

  return {
    commitCustomAgents: (customAgents) => {
      return commitDurablePatch({
        customAgents,
      });
    },
    commitBuiltinAgentOverrides: (
      builtinAgentOverrides,
      agentIdentityPreferences,
    ) => {
      return commitDurablePatch({
        builtinAgentOverrides,
        agentIdentityPreferences,
      });
    },
  };
}
