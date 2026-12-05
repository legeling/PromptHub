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
const EMPTY_TIMESTAMP = "";

interface ConfirmedFieldSnapshot<TValue> {
  value: TValue;
  updatedAt: string;
}

interface FieldPersistenceTracker<TValue> {
  nextSequence: number;
  highestConfirmedSequence: number;
  appliedSequence: number;
  inFlightSequences: Set<number>;
  confirmedSnapshot: ConfirmedFieldSnapshot<TValue> | null;
}

interface FieldSuccessOutcome<TValue> {
  shouldRefresh: boolean;
  reapplyValue: TValue | null;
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
    nextSequence: INITIAL_COMMIT_SEQUENCE,
    highestConfirmedSequence: INITIAL_COMMIT_SEQUENCE,
    appliedSequence: INITIAL_COMMIT_SEQUENCE,
    inFlightSequences: new Set<number>(),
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
 * 判断在途集合中是否存在序号大于指定值的并发提交。
 *
 * @param {Set<number>} inFlightSequences 当前在途提交序号集合
 * @param {number} sequence 待比较的提交序号
 * @returns {boolean} 是否存在更新的在途提交
 * @throws {Error} 本函数不主动抛出异常
 */
function hasNewerInFlightSequence(
  inFlightSequences: Set<number>,
  sequence: number,
): boolean {
  for (const candidate of inFlightSequences) {
    if (candidate > sequence) {
      return true;
    }
  }

  return false;
}

/**
 * 在两个 ISO 时间戳之间选取较新者，确保全局 `settingsUpdatedAt` 单调不减。
 *
 * @param {string} left 第一个时间戳字符串
 * @param {string} right 第二个时间戳字符串
 * @returns {string} 较新的时间戳字符串
 * @throws {Error} 本函数不主动抛出异常
 */
function pickLaterTimestamp(left: string, right: string): string {
  if (!left) {
    return right;
  }

  if (!right) {
    return left;
  }

  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (!Number.isNaN(leftMs) && !Number.isNaN(rightMs)) {
    if (rightMs > leftMs) {
      return right;
    }

    return left;
  }

  if (right > left) {
    return right;
  }

  return left;
}

/**
 * 为指定字段追踪器分配单调递增序号，并在无在途写入时捕获最近已确认基线。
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
  if (tracker.inFlightSequences.size === INITIAL_IN_FLIGHT_COUNT) {
    tracker.confirmedSnapshot = {
      value: currentValue,
      updatedAt: currentUpdatedAt,
    };
  }

  tracker.nextSequence += 1;
  const sequence = tracker.nextSequence;
  tracker.inFlightSequences.add(sequence);
  tracker.appliedSequence = sequence;
  return sequence;
}

/**
 * 在主进程确认落盘成功后更新字段已确认基线，并在更新提交均已失败回滚时回填最新存活成功值。
 *
 * 例如同字段 A(seq 1) 与 B(seq 2) 并发在途时，若 B 先失败回滚到初始值、A 随后成功，
 * A 是主进程真实落盘的唯一有效值，必须同步回填到内存并触发下游刷新，避免丢失已落盘写入。
 *
 * @param {FieldPersistenceTracker<TValue>} tracker 目标字段追踪器
 * @param {number} sequence 本次提交在该字段上的序号
 * @param {TValue} confirmedValue 本次已在主进程落盘成功的字段值
 * @param {string} confirmedUpdatedAt 提交确认后的时间戳
 * @returns {FieldSuccessOutcome<TValue>} 是否需要刷新下游以及是否需要回填内存值
 * @throws {Error} 本函数不主动抛出异常
 */
function finishFieldCommitSuccess<TValue>(
  tracker: FieldPersistenceTracker<TValue>,
  sequence: number,
  confirmedValue: TValue,
  confirmedUpdatedAt: string,
): FieldSuccessOutcome<TValue> {
  tracker.inFlightSequences.delete(sequence);

  if (sequence > tracker.highestConfirmedSequence) {
    tracker.highestConfirmedSequence = sequence;
    tracker.confirmedSnapshot = {
      value: confirmedValue,
      updatedAt: confirmedUpdatedAt,
    };
  }

  const newerInFlight = hasNewerInFlightSequence(
    tracker.inFlightSequences,
    sequence,
  );
  const isHighestConfirmed = sequence === tracker.highestConfirmedSequence;
  let shouldRefresh = false;
  let reapplyValue: TValue | null = null;

  if (!newerInFlight && isHighestConfirmed) {
    shouldRefresh = true;
    if (tracker.appliedSequence !== sequence) {
      reapplyValue = confirmedValue;
      tracker.appliedSequence = sequence;
    }
  }

  if (tracker.inFlightSequences.size === INITIAL_IN_FLIGHT_COUNT) {
    tracker.confirmedSnapshot = null;
    tracker.appliedSequence = INITIAL_COMMIT_SEQUENCE;
  }

  return {
    shouldRefresh,
    reapplyValue,
  };
}

/**
 * 在主进程落盘失败后，仅当当前内存态仍由本次失败提交写入且无更新在途提交时返回回滚快照。
 *
 * @param {FieldPersistenceTracker<TValue>} tracker 目标字段追踪器
 * @param {number} sequence 本次提交在该字段上的序号
 * @returns {ConfirmedFieldSnapshot<TValue> | null} 需要应用回滚的基线快照；无需回滚则返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
function finishFieldCommitFailure<TValue>(
  tracker: FieldPersistenceTracker<TValue>,
  sequence: number,
): ConfirmedFieldSnapshot<TValue> | null {
  tracker.inFlightSequences.delete(sequence);

  const isCurrentlyApplied = tracker.appliedSequence === sequence;
  const newerInFlight = hasNewerInFlightSequence(
    tracker.inFlightSequences,
    sequence,
  );

  let rollbackSnapshot: ConfirmedFieldSnapshot<TValue> | null = null;
  if (
    isCurrentlyApplied &&
    !newerInFlight &&
    tracker.confirmedSnapshot !== null
  ) {
    rollbackSnapshot = tracker.confirmedSnapshot;
    tracker.appliedSequence = tracker.highestConfirmedSequence;
  }

  if (tracker.inFlightSequences.size === INITIAL_IN_FLIGHT_COUNT) {
    tracker.confirmedSnapshot = null;
    tracker.appliedSequence = INITIAL_COMMIT_SEQUENCE;
  }

  return rollbackSnapshot;
}

/**
 * 创建按字段隔离的 Agent 根目录与身份设置耐久持久化控制器。
 *
 * 通过为 `customAgents`、`builtinAgentOverrides` 与 `agentIdentityPreferences` 各自独立维护
 * 在途序号集合、已应用序号、最高已确认序号与回滚基线，同时维护全局单调不减的已确认时间戳，保证：
 * 1. 每次保存均严格等待主进程原子写入完成，绝不静默吞错；
 * 2. 跨字段并发交错时，任一字段失败绝不回滚其他字段，且绝不把其他成功字段推进过的 `settingsUpdatedAt` 往回拨；
 * 3. 同字段多笔并发交错时，更新请求先失败后前序存活请求成功会被回填到内存，且前序成功不会提前清空在途基线。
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

  let totalInFlightCount = INITIAL_IN_FLIGHT_COUNT;
  let highestConfirmedUpdatedAt = EMPTY_TIMESTAMP;

  /**
   * 执行单次带字段级并发保序、存活成功回填与单调时间戳保护的耐久持久化提交。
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

    totalInFlightCount += 1;
    context.setTouched(memoryPatch);
    const touchedUpdatedAt = context.get().settingsUpdatedAt;

    try {
      await context.persistSettingsToMain(mainPatch);
    } catch (error) {
      totalInFlightCount -= 1;

      const rollbackPatch: Partial<SettingsState> = {};
      let hasRollback = false;
      let restoredIdentity: AgentIdentityPreferences | null = null;
      let latestRollbackBaselineAt = EMPTY_TIMESTAMP;

      if (customSequence !== null) {
        const snapshot = finishFieldCommitFailure(
          trackers.customAgents,
          customSequence,
        );
        if (snapshot !== null) {
          rollbackPatch.customAgents = snapshot.value;
          latestRollbackBaselineAt = pickLaterTimestamp(
            latestRollbackBaselineAt,
            snapshot.updatedAt,
          );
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
          latestRollbackBaselineAt = pickLaterTimestamp(
            latestRollbackBaselineAt,
            snapshot.updatedAt,
          );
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
          latestRollbackBaselineAt = pickLaterTimestamp(
            latestRollbackBaselineAt,
            snapshot.updatedAt,
          );
          restoredIdentity = snapshot.value;
          hasRollback = true;
        }
      }

      if (hasRollback) {
        // 仅在全部在途写请求归零时才校准全局时间戳，且不得早于任何已确认成功的写入时间戳。
        if (
          totalInFlightCount === INITIAL_IN_FLIGHT_COUNT &&
          latestRollbackBaselineAt !== EMPTY_TIMESTAMP
        ) {
          rollbackPatch.settingsUpdatedAt = pickLaterTimestamp(
            latestRollbackBaselineAt,
            highestConfirmedUpdatedAt,
          );
        }

        context.set(rollbackPatch);
      }

      if (restoredIdentity !== null) {
        notifyManagedAgentIdentities(restoredIdentity);
      }

      throw error;
    }

    totalInFlightCount -= 1;
    highestConfirmedUpdatedAt = pickLaterTimestamp(
      highestConfirmedUpdatedAt,
      touchedUpdatedAt,
    );

    const reapplyPatch: Partial<SettingsState> = {};
    let hasReapplyPatch = false;
    let shouldRefreshConsumers = false;
    let shouldRefreshIdentity = false;

    if (customSequence !== null && payload.customAgents !== undefined) {
      const outcome = finishFieldCommitSuccess(
        trackers.customAgents,
        customSequence,
        payload.customAgents,
        touchedUpdatedAt,
      );
      if (outcome.shouldRefresh) {
        shouldRefreshConsumers = true;
      }
      if (outcome.reapplyValue !== null) {
        reapplyPatch.customAgents = outcome.reapplyValue;
        hasReapplyPatch = true;
      }
    }

    if (
      builtinSequence !== null &&
      payload.builtinAgentOverrides !== undefined
    ) {
      const outcome = finishFieldCommitSuccess(
        trackers.builtinAgentOverrides,
        builtinSequence,
        payload.builtinAgentOverrides,
        touchedUpdatedAt,
      );
      if (outcome.shouldRefresh) {
        shouldRefreshConsumers = true;
      }
      if (outcome.reapplyValue !== null) {
        reapplyPatch.builtinAgentOverrides = outcome.reapplyValue;
        hasReapplyPatch = true;
      }
    }

    if (
      identitySequence !== null &&
      payload.agentIdentityPreferences !== undefined
    ) {
      const outcome = finishFieldCommitSuccess(
        trackers.agentIdentityPreferences,
        identitySequence,
        payload.agentIdentityPreferences,
        touchedUpdatedAt,
      );
      if (outcome.shouldRefresh) {
        shouldRefreshConsumers = true;
        shouldRefreshIdentity = true;
      }
      if (outcome.reapplyValue !== null) {
        reapplyPatch.agentIdentityPreferences = outcome.reapplyValue;
        hasReapplyPatch = true;
      }
    }

    const currentUpdatedAt = context.get().settingsUpdatedAt;
    const monotonicUpdatedAt = pickLaterTimestamp(
      currentUpdatedAt,
      highestConfirmedUpdatedAt,
    );
    if (monotonicUpdatedAt !== currentUpdatedAt) {
      reapplyPatch.settingsUpdatedAt = monotonicUpdatedAt;
      hasReapplyPatch = true;
    }

    if (hasReapplyPatch) {
      context.set(reapplyPatch);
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
