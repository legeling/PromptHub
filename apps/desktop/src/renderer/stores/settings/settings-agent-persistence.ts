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

interface AgentSettingsBaseline {
  customAgents: CustomAgentConfig[];
  builtinAgentOverrides: Record<string, BuiltinAgentOverrideConfig>;
  agentIdentityPreferences: AgentIdentityPreferences;
  settingsUpdatedAt: string;
}

interface AgentSettingsCommitPayload {
  memoryPatch: Partial<SettingsState>;
  mainPatch: Partial<Settings>;
  identityForRefresh?: AgentIdentityPreferences;
}

export interface AgentSettingsPersistenceController {
  commitCustomAgents: (customAgents: CustomAgentConfig[]) => Promise<void>;
  commitBuiltinAgentOverrides: (
    builtinAgentOverrides: Record<string, BuiltinAgentOverrideConfig>,
    agentIdentityPreferences?: AgentIdentityPreferences,
  ) => Promise<void>;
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
 * 从当前设置状态捕获用于失败回滚的基线快照。
 *
 * @param {SettingsState} state 当前渲染层设置状态
 * @returns {AgentSettingsBaseline} 可完整还原的 Agent 设置基线快照
 * @throws {Error} 本函数不主动抛出异常
 */
function captureAgentSettingsBaseline(
  state: SettingsState,
): AgentSettingsBaseline {
  return {
    customAgents: state.customAgents,
    builtinAgentOverrides: state.builtinAgentOverrides,
    agentIdentityPreferences: state.agentIdentityPreferences,
    settingsUpdatedAt: state.settingsUpdatedAt,
  };
}

/**
 * 将一次已确认落盘的提交字段推进到当前飞行中基线，避免后续写入失败时误回滚到更旧快照。
 *
 * @param {AgentSettingsBaseline} baseline 当前回滚基线
 * @param {Partial<Settings>} confirmedPatch 本次已在主进程落盘成功的字段补丁
 * @returns {AgentSettingsBaseline} 推进后的回滚基线
 * @throws {Error} 本函数不主动抛出异常
 */
function advanceConfirmedBaseline(
  baseline: AgentSettingsBaseline,
  confirmedPatch: Partial<Settings>,
): AgentSettingsBaseline {
  const nextBaseline: AgentSettingsBaseline = {
    customAgents: baseline.customAgents,
    builtinAgentOverrides: baseline.builtinAgentOverrides,
    agentIdentityPreferences: baseline.agentIdentityPreferences,
    settingsUpdatedAt: baseline.settingsUpdatedAt,
  };

  if (confirmedPatch.customAgents !== undefined) {
    nextBaseline.customAgents = confirmedPatch.customAgents;
  }

  if (confirmedPatch.builtinAgentOverrides !== undefined) {
    nextBaseline.builtinAgentOverrides = confirmedPatch.builtinAgentOverrides;
  }

  if (confirmedPatch.agentIdentityPreferences !== undefined) {
    nextBaseline.agentIdentityPreferences =
      confirmedPatch.agentIdentityPreferences;
  }

  return nextBaseline;
}

/**
 * 创建 Agent 根目录与身份设置的耐久持久化控制器。
 *
 * 通过单调递增的提交序号与已确认落盘基线，保证：
 * 1. 每次保存均严格等待主进程原子写入完成，绝不静默吞错；
 * 2. 写入失败时仅在无更新提交覆盖的情况下将内存态精准回滚到最近已落盘基线；
 * 3. 乱序返回的旧保存请求不会覆盖较新的已确认状态或触发过期工作台刷新。
 *
 * @param {SettingsActionContext} context 设置 store 动作上下文
 * @returns {AgentSettingsPersistenceController} 耐久持久化控制器实例
 * @throws {Error} 控制器方法在主进程持久化失败时向上抛出原始错误
 */
export function createAgentSettingsPersistenceController(
  context: SettingsActionContext,
): AgentSettingsPersistenceController {
  let latestCommitSequence = INITIAL_COMMIT_SEQUENCE;
  let inFlightCommitCount = INITIAL_IN_FLIGHT_COUNT;
  let confirmedBaseline: AgentSettingsBaseline | null = null;

  /**
   * 执行单次带并发保序与失败回滚保护的耐久持久化提交。
   *
   * @param {AgentSettingsCommitPayload} payload 内存与主进程提交载荷
   * @returns {Promise<void>} 主进程持久化完成后的 Promise
   * @throws {Error} 当主进程校验拒绝、IPC 不可用或落盘失败时抛出异常
   */
  async function commitDurablePatch(
    payload: AgentSettingsCommitPayload,
  ): Promise<void> {
    if (inFlightCommitCount === INITIAL_IN_FLIGHT_COUNT) {
      confirmedBaseline = captureAgentSettingsBaseline(context.get());
    }

    inFlightCommitCount += 1;
    latestCommitSequence += 1;
    const currentSequence = latestCommitSequence;

    context.setTouched(payload.memoryPatch);

    try {
      await context.persistSettingsToMain(payload.mainPatch);
    } catch (error) {
      inFlightCommitCount -= 1;

      const isLatestCommit = currentSequence === latestCommitSequence;
      if (isLatestCommit && confirmedBaseline !== null) {
        const rollbackTarget = confirmedBaseline;
        confirmedBaseline = null;
        context.set(rollbackTarget);

        if (payload.identityForRefresh !== undefined) {
          notifyManagedAgentIdentities(rollbackTarget.agentIdentityPreferences);
        }
      }

      throw error;
    }

    inFlightCommitCount -= 1;

    if (currentSequence === latestCommitSequence) {
      confirmedBaseline = null;
      context.refreshAfterAgentSettingsPersist();

      if (payload.identityForRefresh !== undefined) {
        notifyManagedAgentIdentities(payload.identityForRefresh);
      }

      return;
    }

    if (confirmedBaseline !== null) {
      confirmedBaseline = advanceConfirmedBaseline(
        confirmedBaseline,
        payload.mainPatch,
      );
    }
  }

  return {
    commitCustomAgents: (customAgents) => {
      return commitDurablePatch({
        memoryPatch: {
          customAgents,
        },
        mainPatch: {
          customAgents,
        },
      });
    },
    commitBuiltinAgentOverrides: (
      builtinAgentOverrides,
      agentIdentityPreferences,
    ) => {
      const memoryPatch: Partial<SettingsState> = {
        builtinAgentOverrides,
      };
      const mainPatch: Partial<Settings> = {
        builtinAgentOverrides,
      };

      if (agentIdentityPreferences !== undefined) {
        memoryPatch.agentIdentityPreferences = agentIdentityPreferences;
        mainPatch.agentIdentityPreferences = agentIdentityPreferences;
      }

      return commitDurablePatch({
        memoryPatch,
        mainPatch,
        identityForRefresh: agentIdentityPreferences,
      });
    },
  };
}
