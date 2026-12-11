import type {
  AgentIdentityPreference,
  SkillProject,
} from "@prompthub/shared/types";
import { normalizeNetworkProxySettings } from "@prompthub/shared/utils/network-proxy";
import {
  normalizeGitLabHost,
  sanitizeGitLabUsernameField,
} from "@prompthub/shared/utils/gitlab-auth";
import {
  normalizeBuiltinAgentOverrides,
  normalizeCustomAgentDraft,
  normalizeCustomAgents,
} from "../../services/agent-root-paths";
import {
  isSkillSafetyChannel,
  isSkillSafetyPolicyValue,
  normalizeSkillSafetyStoreId,
} from "../../services/skill-safety-policy";
import {
  normalizeProjectDeployTargets,
  normalizeProjectRecordPath,
} from "../../services/skill-project-settings";
import type {
  SettingsActionContext,
  SettingsActionGroup,
} from "./settings-action-context";
import {
  areStringArraysEqual,
  createProjectRecordId,
} from "./settings-normalizers";
import type { ProjectSkillImportPreferences } from "./settings-types";
import {
  createAgentSettingsPersistenceController,
  type AgentSettingsPersistenceController,
} from "./settings-agent-persistence";
import { normalizeAgentIdentityPreferences } from "../../services/agent-identity";

const CODEX_PLATFORM_ID = "codex";

type AgentActionKey =
  | "setCustomAgents"
  | "addCustomAgent"
  | "updateCustomAgent"
  | "removeCustomAgent"
  | "setProjectSkillImportModePreference"
  | "setProjectSkillImportPreferences"
  | "addSkillProject"
  | "updateSkillProject"
  | "removeSkillProject"
  | "updateBuiltinAgentOverride"
  | "resetBuiltinAgentOverride"
  | "setCodexIdentityPreference"
  | "setDisabledPlatformIds"
  | "setRulePlatformTracked"
  | "setSkillPlatformOrder"
  | "moveSkillPlatformOrder"
  | "resetSkillPlatformOrder"
  | "setSkillInstallMethod"
  | "setSkillSafetyScanEnabled"
  | "setSkillSafetyScanMethod"
  | "setAutoScanInstalledSkills"
  | "setAutoScanStoreSkillsBeforeInstall"
  | "setSkillSafetyChannelPolicy"
  | "setSkillSafetyStorePolicy"
  | "trustSkillUpdateSource"
  | "revokeSkillUpdateSourceTrust"
  | "setGithubToken"
  | "setGitlabHost"
  | "setGitlabUsername"
  | "setGitlabToken"
  | "saveGitlabAuthSettings"
  | "setNetworkProxy";

function normalizeProjectScanPaths(
  scanPaths: string[] | undefined,
  rootPath: string,
): string[] {
  const normalizedRoot = normalizeProjectRecordPath(rootPath);
  return Array.from(
    new Set(
      (scanPaths ?? [])
        .map((entry) => normalizeProjectRecordPath(entry))
        .filter(
          (entry) =>
            entry.length > 0 &&
            entry.toLowerCase() !== normalizedRoot.toLowerCase(),
        ),
    ),
  );
}

const PLAIN_HORIZONTAL_WHITESPACE_PATTERN = /^[ \t]+$/;
const CONTROL_CHAR_INPUT_PATTERN = /[\u0000-\u001F\u007F]/;

function sanitizeGithubToken(token: string): string {
  return token.replace(/[\r\n\x00-\x1f\x7f]/g, "").trim();
}

/**
 * 校验并规范化 GitLab 实例地址配置；拒绝控制字符、子路径、查询串与内嵌凭据，
 * 仅显式空串或水平空白视为清空回默认 `gitlab.com`。
 *
 * @param host - 原始实例地址输入
 * @returns 规范化后的小写 `host[:port]` 或空串
 * @throws {Error} 含控制字符或格式非法时抛出异常
 */
function parseGitlabHostSetting(host: string): string {
  if (host.length === 0 || PLAIN_HORIZONTAL_WHITESPACE_PATTERN.test(host)) {
    return "";
  }
  if (CONTROL_CHAR_INPUT_PATTERN.test(host)) {
    throw new Error(
      "Invalid GitLab host: control characters are not allowed",
    );
  }
  const gitlabHost = normalizeGitLabHost(host);
  if (gitlabHost.length === 0) {
    throw new Error(
      "Invalid GitLab host: expected hostname or origin without path, query, or credentials",
    );
  }
  return gitlabHost;
}

/**
 * 校验并规范化 GitLab HTTP Basic Auth 用户名配置；拒绝冒号 `:` 与控制字符。
 *
 * @param username - 原始用户名输入
 * @returns 清理后的用户名或空串
 * @throws {Error} 含控制字符或冒号时抛出异常
 */
function parseGitlabUsernameSetting(username: string): string {
  if (
    username.length === 0 ||
    PLAIN_HORIZONTAL_WHITESPACE_PATTERN.test(username)
  ) {
    return "";
  }
  if (CONTROL_CHAR_INPUT_PATTERN.test(username)) {
    throw new Error(
      "Invalid GitLab username: control characters are not allowed",
    );
  }
  const gitlabUsername = sanitizeGitLabUsernameField(username);
  if (gitlabUsername === null) {
    throw new Error(
      "Invalid GitLab username: colon ':' is not allowed in HTTP Basic authentication",
    );
  }
  return gitlabUsername;
}

/**
 * 校验并规范化原子持久化中的 GitLab 访问令牌/密码字段，拒绝控制字符防止 HTTP 头注入。
 *
 * @param token - 原始令牌或密码输入
 * @returns 去除首尾空白后的令牌或空串
 * @throws {Error} 含控制字符时抛出异常
 */
function parseGitlabTokenSetting(token: string): string {
  if (token.length === 0 || PLAIN_HORIZONTAL_WHITESPACE_PATTERN.test(token)) {
    return "";
  }
  if (CONTROL_CHAR_INPUT_PATTERN.test(token)) {
    throw new Error(
      "Invalid GitLab token: control characters are not allowed",
    );
  }
  return token.trim();
}

function validateCustomAgent(
  context: SettingsActionContext,
  agent: ReturnType<typeof normalizeCustomAgentDraft>,
  existingId?: string,
): void {
  if (!agent.name || !agent.rootPath) {
    throw new Error("Custom agent name and rootPath are required");
  }
  const duplicate = context
    .get()
    .customAgents.some(
      (item) =>
        item.id !== existingId &&
        item.rootPath.toLowerCase() === agent.rootPath.toLowerCase(),
    );
  if (duplicate) throw new Error("Custom agent root path already exists");
}

/**
 * 创建自定义 Agent 列表的耐久写入动作组。
 *
 * @param {SettingsActionContext} context 设置 store 动作上下文
 * @param {AgentSettingsPersistenceController} persistence 耐久持久化控制器
 * @returns {SettingsActionGroup<"setCustomAgents" | "addCustomAgent">} 列表写入动作组
 * @throws {Error} 校验失败或主进程持久化失败时抛出异常
 */
function createAgentCollectionActions(
  context: SettingsActionContext,
  persistence: AgentSettingsPersistenceController,
) {
  const { get } = context;

  return {
    setCustomAgents: (agents) => {
      const customAgents = normalizeCustomAgents(agents);
      return persistence.commitCustomAgents(customAgents);
    },
    addCustomAgent: (input) => {
      const agent = normalizeCustomAgentDraft(input);
      validateCustomAgent(context, agent);
      return get().setCustomAgents([agent, ...get().customAgents]);
    },
  } satisfies SettingsActionGroup<"setCustomAgents" | "addCustomAgent">;
}

function buildUpdatedCustomAgent(
  current: ReturnType<typeof normalizeCustomAgentDraft>,
  updates: Parameters<
    SettingsActionGroup<"updateCustomAgent">["updateCustomAgent"]
  >[1],
) {
  return normalizeCustomAgentDraft({
    id: current.id,
    name: updates.name ?? current.name,
    rootPath: updates.rootPath ?? current.rootPath,
    enabled: updates.enabled ?? current.enabled,
    skillsRelativePath:
      updates.skillsRelativePath ?? current.skillsRelativePath,
    mcpRelativePath: updates.mcpRelativePath ?? current.mcpRelativePath,
    pluginsRelativePath:
      updates.pluginsRelativePath ?? current.pluginsRelativePath,
    rulesRelativePath: updates.rulesRelativePath ?? current.rulesRelativePath,
    agentsRelativePath:
      updates.agentsRelativePath ?? current.agentsRelativePath,
    commandsRelativePath:
      updates.commandsRelativePath ?? current.commandsRelativePath,
    configRelativePaths:
      updates.configRelativePaths ?? current.configRelativePaths,
  });
}

/**
 * 创建自定义 Agent 更新与删除的耐久写入动作组。
 *
 * @param {SettingsActionContext} context 设置 store 动作上下文
 * @returns {SettingsActionGroup<"updateCustomAgent" | "removeCustomAgent">} 更新与删除动作组
 * @throws {Error} 校验失败或主进程持久化失败时抛出异常
 */
function createCustomAgentMutationActions(context: SettingsActionContext) {
  const { get } = context;

  return {
    updateCustomAgent: (agentId, updates) => {
      const agents = get().customAgents;
      const current = agents.find((agent) => agent.id === agentId);
      if (!current) {
        return Promise.resolve();
      }

      const agent = buildUpdatedCustomAgent(current, updates);
      validateCustomAgent(context, agent, agentId);
      const nextAgents = agents.map((item) => {
        if (item.id === agentId) {
          return agent;
        }

        return item;
      });
      return get().setCustomAgents(nextAgents);
    },
    removeCustomAgent: (agentId) => {
      const remainingAgents = get().customAgents.filter((agent) => {
        return agent.id !== agentId;
      });
      return get().setCustomAgents(remainingAgents);
    },
  } satisfies SettingsActionGroup<"updateCustomAgent" | "removeCustomAgent">;
}

/**
 * 组合全部自定义 Agent 耐久操作动作。
 *
 * @param {SettingsActionContext} context 设置 store 动作上下文
 * @param {AgentSettingsPersistenceController} persistence 耐久持久化控制器
 * @returns {SettingsActionGroup<"setCustomAgents" | "addCustomAgent" | "updateCustomAgent" | "removeCustomAgent">} 自定义 Agent 动作组
 * @throws {Error} 子动作在校验或持久化失败时抛出异常
 */
function createCustomAgentActions(
  context: SettingsActionContext,
  persistence: AgentSettingsPersistenceController,
) {
  return {
    ...createAgentCollectionActions(context, persistence),
    ...createCustomAgentMutationActions(context),
  };
}

function normalizeImportTargets(entries: string[]): string[] {
  return Array.from(
    new Set(
      entries
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  );
}

function createProjectPreferenceActions(context: SettingsActionContext) {
  const { get, setTouched } = context;
  return {
    setProjectSkillImportModePreference: (method) => {
      if (get().projectSkillImportModePreference !== method) {
        setTouched({ projectSkillImportModePreference: method });
      }
    },
    setProjectSkillImportPreferences: (projectId, preferences) => {
      const id = projectId.trim();
      if (!id) return;
      const next: ProjectSkillImportPreferences = {
        selectedTargetIds: normalizeImportTargets(
          preferences.selectedTargetIds,
        ),
        customTargets: normalizeImportTargets(preferences.customTargets),
      };
      const current = get().projectSkillImportPreferencesByProjectId[id];
      if (areProjectPreferencesEqual(current, next)) return;
      setTouched({
        projectSkillImportPreferencesByProjectId: {
          ...get().projectSkillImportPreferencesByProjectId,
          [id]: next,
        },
      });
    },
  } satisfies SettingsActionGroup<
    "setProjectSkillImportModePreference" | "setProjectSkillImportPreferences"
  >;
}

function areProjectPreferencesEqual(
  current: ProjectSkillImportPreferences | undefined,
  next: ProjectSkillImportPreferences,
): boolean {
  return Boolean(
    current &&
    areStringArraysEqual(current.selectedTargetIds, next.selectedTargetIds) &&
    areStringArraysEqual(current.customTargets, next.customTargets),
  );
}

function buildSkillProject(
  input: Parameters<
    SettingsActionGroup<"addSkillProject">["addSkillProject"]
  >[0],
): SkillProject {
  const name = input.name.trim();
  const rootPath = normalizeProjectRecordPath(input.rootPath);
  if (!name || !rootPath) {
    throw new Error("Skill project name and rootPath are required");
  }
  const now = Date.now();
  return {
    id: createProjectRecordId(),
    name,
    rootPath,
    scanPaths: normalizeProjectScanPaths(input.scanPaths, rootPath),
    deployTargets: normalizeProjectDeployTargets(input.deployTargets, rootPath),
    createdAt: now,
    updatedAt: now,
  };
}

function assertUniqueProjectPath(
  projects: SkillProject[],
  rootPath: string,
  excludedId?: string,
): void {
  const duplicate = projects.some(
    (project) =>
      project.id !== excludedId &&
      project.rootPath.toLowerCase() === rootPath.toLowerCase(),
  );
  if (duplicate) throw new Error("Skill project root path already exists");
}

function createSkillProjectActions(context: SettingsActionContext) {
  const { get, setTouched, syncSettingsToMain } = context;
  return {
    addSkillProject: (input) => {
      const project = buildSkillProject(input);
      const current = get().skillProjects;
      assertUniqueProjectPath(current, project.rootPath);
      const skillProjects = [project, ...current];
      setTouched({ skillProjects });
      void syncSettingsToMain({ skillProjects });
      return project;
    },
    updateSkillProject: (projectId, updates) => {
      const projects = get().skillProjects;
      const current = projects.find((project) => project.id === projectId);
      if (!current) return;
      const next = buildUpdatedSkillProject(current, updates);
      assertUniqueProjectPath(projects, next.rootPath, projectId);
      const skillProjects = projects.map((project) =>
        project.id === projectId ? next : project,
      );
      setTouched({ skillProjects });
      void syncSettingsToMain({ skillProjects });
    },
    removeSkillProject: (projectId) => {
      const skillProjects = get().skillProjects.filter(
        (project) => project.id !== projectId,
      );
      const preferences = { ...get().projectSkillImportPreferencesByProjectId };
      delete preferences[projectId];
      setTouched({
        skillProjects,
        projectSkillImportPreferencesByProjectId: preferences,
      });
      void syncSettingsToMain({ skillProjects });
    },
  } satisfies SettingsActionGroup<
    "addSkillProject" | "updateSkillProject" | "removeSkillProject"
  >;
}

function buildUpdatedSkillProject(
  current: SkillProject,
  updates: Parameters<
    SettingsActionGroup<"updateSkillProject">["updateSkillProject"]
  >[1],
): SkillProject {
  const rootPath =
    typeof updates.rootPath === "string"
      ? normalizeProjectRecordPath(updates.rootPath)
      : current.rootPath;
  const name =
    typeof updates.name === "string" ? updates.name.trim() : current.name;
  if (!name || !rootPath) {
    throw new Error("Skill project name and rootPath are required");
  }
  return {
    ...current,
    name,
    rootPath,
    scanPaths:
      updates.scanPaths === undefined
        ? current.scanPaths
        : normalizeProjectScanPaths(updates.scanPaths, rootPath),
    deployTargets: normalizeProjectDeployTargets(
      updates.deployTargets ?? current.deployTargets,
      rootPath,
    ),
    lastScannedAt:
      updates.lastScannedAt === undefined
        ? current.lastScannedAt
        : updates.lastScannedAt,
    updatedAt: Date.now(),
  };
}

function createProjectActions(context: SettingsActionContext) {
  return {
    ...createProjectPreferenceActions(context),
    ...createSkillProjectActions(context),
  };
}

/**
 * 创建内置 Agent 根目录覆盖的耐久写入与重置动作组。
 *
 * 当修改 Codex 且同时提供身份偏好时，通过同一次主进程 `settings:set` 原子事务提交两者，
 * 避免路径与身份偏好拆分写入导致的部分成功撕裂。
 *
 * @param {SettingsActionContext} context 设置 store 动作上下文
 * @param {AgentSettingsPersistenceController} persistence 耐久持久化控制器
 * @returns {SettingsActionGroup<"updateBuiltinAgentOverride" | "resetBuiltinAgentOverride">} 内置覆盖动作组
 * @throws {Error} 当主进程校验或持久化失败时抛出异常
 */
function createBuiltinOverrideActions(
  context: SettingsActionContext,
  persistence: AgentSettingsPersistenceController,
) {
  const { get } = context;

  return {
    updateBuiltinAgentOverride: (platformId, updates, options) => {
      const nextOverrides = normalizeBuiltinAgentOverrides({
        ...get().builtinAgentOverrides,
        [platformId]: updates,
      });

      if (
        platformId === CODEX_PLATFORM_ID &&
        options?.codexIdentity !== undefined
      ) {
        const currentCodex = normalizeAgentIdentityPreferences(
          get().agentIdentityPreferences,
        ).codex!;
        const nextIdentityPreferences = normalizeAgentIdentityPreferences({
          codex: {
            ...currentCodex,
            ...options.codexIdentity,
          },
        });

        return persistence.commitBuiltinAgentOverrides(
          nextOverrides,
          nextIdentityPreferences,
        );
      }

      return persistence.commitBuiltinAgentOverrides(nextOverrides);
    },
    resetBuiltinAgentOverride: (platformId) => {
      const nextOverrides = {
        ...get().builtinAgentOverrides,
      };
      delete nextOverrides[platformId];
      return persistence.commitBuiltinAgentOverrides(
        normalizeBuiltinAgentOverrides(nextOverrides),
      );
    },
  } satisfies SettingsActionGroup<
    "updateBuiltinAgentOverride" | "resetBuiltinAgentOverride"
  >;
}

function refreshManagedAgentIdentities(
  preferences: ReturnType<typeof normalizeAgentIdentityPreferences>,
): void {
  void import("../agent.store").then(({ useAgentStore }) => {
    useAgentStore.getState().applyIdentityPreferences(preferences);
  });
}

function createAgentIdentityActions(context: SettingsActionContext) {
  const { get, setTouched, syncSettingsToMain } = context;
  return {
    setCodexIdentityPreference: (updates: Partial<AgentIdentityPreference>) => {
      const current = normalizeAgentIdentityPreferences(
        get().agentIdentityPreferences,
      ).codex!;
      const agentIdentityPreferences = normalizeAgentIdentityPreferences({
        codex: { ...current, ...updates },
      });
      setTouched({ agentIdentityPreferences });
      void syncSettingsToMain({ agentIdentityPreferences });
      refreshManagedAgentIdentities(agentIdentityPreferences);
    },
  } satisfies SettingsActionGroup<"setCodexIdentityPreference">;
}

function syncDisabledPlatforms(
  context: SettingsActionContext,
  disabledPlatformIds: string[],
): void {
  context.setTouched({ disabledPlatformIds });
  context.syncSettingsToMainThenRefreshRules({ disabledPlatformIds });
}

function createPlatformTrackingActions(context: SettingsActionContext) {
  const { get } = context;
  return {
    setDisabledPlatformIds: (platformIds) =>
      syncDisabledPlatforms(
        context,
        Array.from(
          new Set(
            platformIds.filter((id) => typeof id === "string" && id.trim()),
          ),
        ),
      ),
    setRulePlatformTracked: (platformId, tracked) => {
      const disabled = new Set(get().disabledPlatformIds);
      if (tracked) disabled.delete(platformId);
      else disabled.add(platformId);
      syncDisabledPlatforms(context, Array.from(disabled));
    },
  } satisfies SettingsActionGroup<
    "setDisabledPlatformIds" | "setRulePlatformTracked"
  >;
}

function createPlatformOrderActions(context: SettingsActionContext) {
  const { get, setTouched, syncSettingsToMain } = context;
  const syncOrder = (skillPlatformOrder: string[]) => {
    setTouched({ skillPlatformOrder });
    void syncSettingsToMain({ skillPlatformOrder });
  };
  return {
    setSkillPlatformOrder: (order) =>
      syncOrder(
        order.filter(
          (id, index) =>
            typeof id === "string" && id.trim() && order.indexOf(id) === index,
        ),
      ),
    moveSkillPlatformOrder: (platformId, direction) => {
      const order = [...get().skillPlatformOrder];
      const currentIndex = order.indexOf(platformId);
      const targetIndex =
        direction === "up" ? currentIndex - 1 : currentIndex + 1;
      if (currentIndex === -1 || targetIndex < 0 || targetIndex >= order.length)
        return;
      [order[currentIndex], order[targetIndex]] = [
        order[targetIndex],
        order[currentIndex],
      ];
      syncOrder(order);
    },
    resetSkillPlatformOrder: () => syncOrder([]),
  } satisfies SettingsActionGroup<
    | "setSkillPlatformOrder"
    | "moveSkillPlatformOrder"
    | "resetSkillPlatformOrder"
  >;
}

/**
 * 组合平台身份、内置覆盖、可见性与排序相关动作。
 *
 * @param {SettingsActionContext} context 设置 store 动作上下文
 * @param {AgentSettingsPersistenceController} persistence 耐久持久化控制器
 * @returns 平台设置动作组
 * @throws {Error} 子动作在校验或持久化失败时抛出异常
 */
function createPlatformActions(
  context: SettingsActionContext,
  persistence: AgentSettingsPersistenceController,
) {
  return {
    ...createAgentIdentityActions(context),
    ...createBuiltinOverrideActions(context, persistence),
    ...createPlatformTrackingActions(context),
    ...createPlatformOrderActions(context),
  };
}

function createSkillUpdateSettingsActions(context: SettingsActionContext) {
  const { get, set, setTouched } = context;
  return {
    setSkillInstallMethod: (skillInstallMethod) =>
      setTouched({ skillInstallMethod }),
    setSkillSafetyScanEnabled: (skillSafetyScanEnabled) =>
      setTouched({ skillSafetyScanEnabled }),
    setSkillSafetyScanMethod: (skillSafetyScanMethod) =>
      setTouched({ skillSafetyScanMethod }),
    setAutoScanInstalledSkills: (autoScanInstalledSkills) =>
      setTouched({ autoScanInstalledSkills }),
    setAutoScanStoreSkillsBeforeInstall: (autoScanStoreSkillsBeforeInstall) =>
      setTouched({ autoScanStoreSkillsBeforeInstall }),
    setSkillSafetyChannelPolicy: (channel, policy) => {
      if (!isSkillSafetyChannel(channel)) return;
      set((state) => {
        const next = { ...state.skillSafetyChannelPolicies };
        if (isSkillSafetyPolicyValue(policy)) next[channel] = policy;
        else delete next[channel];
        return {
          skillSafetyChannelPolicies: next,
          settingsUpdatedAt: new Date().toISOString(),
        };
      });
    },
    setSkillSafetyStorePolicy: (storeId, policy) => {
      const normalizedStoreId = normalizeSkillSafetyStoreId(storeId);
      if (!normalizedStoreId) return;
      set((state) => {
        const next = { ...state.skillSafetyStorePolicies };
        if (isSkillSafetyPolicyValue(policy)) next[normalizedStoreId] = policy;
        else delete next[normalizedStoreId];
        const boundedEntries = Object.entries(next).slice(-512);
        return {
          skillSafetyStorePolicies: Object.fromEntries(boundedEntries),
          settingsUpdatedAt: new Date().toISOString(),
        };
      });
    },
    trustSkillUpdateSource: (sourceKey) => {
      const normalized = sourceKey.trim().slice(0, 512);
      if (!normalized) return;
      set((state) => ({
        trustedSkillUpdateSourceKeys: Array.from(
          new Set([...state.trustedSkillUpdateSourceKeys, normalized]),
        ).slice(-512),
      }));
    },
    revokeSkillUpdateSourceTrust: (sourceKey) =>
      set((state) => ({
        trustedSkillUpdateSourceKeys: state.trustedSkillUpdateSourceKeys.filter(
          (key) => key !== sourceKey,
        ),
      })),
    setGithubToken: (token) => {
      const githubToken = sanitizeGithubToken(token);
      setTouched({ githubToken });
      void context.syncSettingsToMain({ githubToken });
    },
    setGitlabHost: (host) => {
      const gitlabHost = parseGitlabHostSetting(host);
      setTouched({ gitlabHost });
      void context.syncSettingsToMain({ gitlabHost });
    },
    setGitlabUsername: (username) => {
      const gitlabUsername = parseGitlabUsernameSetting(username);
      setTouched({ gitlabUsername });
      void context.syncSettingsToMain({ gitlabUsername });
    },
    setGitlabToken: (token) => {
      const gitlabToken = sanitizeGithubToken(token);
      setTouched({ gitlabToken });
      void context.syncSettingsToMain({ gitlabToken });
    },
    saveGitlabAuthSettings: async (input) => {
      const gitlabHost = parseGitlabHostSetting(input.gitlabHost);
      const gitlabUsername = parseGitlabUsernameSetting(input.gitlabUsername);
      const patch: {
        gitlabHost: string;
        gitlabUsername: string;
        gitlabToken?: string;
      } = {
        gitlabHost,
        gitlabUsername,
      };

      if (input.gitlabToken !== undefined) {
        patch.gitlabToken = parseGitlabTokenSetting(input.gitlabToken);
      }

      // 先经主进程原子持久化，确认落盘成功后再更新 Zustand 状态，避免写入被拒时 UI 假成功。
      await context.persistSettingsToMain(patch);
      setTouched(patch);
    },
    setNetworkProxy: (updates) => {
      const networkProxy = normalizeNetworkProxySettings({
        ...get().networkProxy,
        ...updates,
      });
      setTouched({ networkProxy });
      void context.syncSettingsToMain({ networkProxy });
    },
  } satisfies SettingsActionGroup<
    | "setSkillInstallMethod"
    | "setSkillSafetyScanEnabled"
    | "setSkillSafetyScanMethod"
    | "setAutoScanInstalledSkills"
    | "setAutoScanStoreSkillsBeforeInstall"
    | "setSkillSafetyChannelPolicy"
    | "setSkillSafetyStorePolicy"
    | "trustSkillUpdateSource"
    | "revokeSkillUpdateSourceTrust"
    | "setGithubToken"
    | "setGitlabHost"
    | "setGitlabUsername"
    | "setGitlabToken"
    | "saveGitlabAuthSettings"
    | "setNetworkProxy"
  >;
}

/**
 * 创建全部 Agent、项目与平台设置动作，并为 Agent 根目录写操作注入耐久持久化控制器。
 *
 * @param {SettingsActionContext} context 设置 store 动作上下文
 * @returns {SettingsActionGroup<AgentActionKey>} 完整的 Agent 设置动作组
 * @throws {Error} 耐久写动作在校验或持久化失败时向上抛出异常
 */
export function createAgentSettingsActions(
  context: SettingsActionContext,
): SettingsActionGroup<AgentActionKey> {
  const persistence = createAgentSettingsPersistenceController(context);

  return {
    ...createCustomAgentActions(context, persistence),
    ...createProjectActions(context),
    ...createPlatformActions(context, persistence),
    ...createSkillUpdateSettingsActions(context),
  };
}
