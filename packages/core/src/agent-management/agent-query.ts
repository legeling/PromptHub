import type {
  SkillPlatform,
  SkillPlatformOsKey,
} from "@prompthub/shared/constants/platforms";
import {
  getPlatformMcpRelativePath,
  getPlatformSearchTerms,
} from "@prompthub/shared/constants/platforms";
import { getAgentPlatformCapabilityInventory } from "@prompthub/shared/constants/agent-platform-capabilities";
import type {
  AgentIdentityChoice,
  AgentIdentityPreference,
  AgentIdentityPreferences,
  AgentPlatformDetectionRecord,
  BuiltinAgentOverrideConfig,
  ManagedAgentCapability,
  ManagedAgentFilter,
  ManagedAgentSummary,
} from "@prompthub/shared/types";

const COMMON_AGENT_ORDER = [
  "claude",
  "claude-desktop",
  "codex",
  "deepseek-harness",
  "antigravity",
  "antigravity-cli",
  "gemini",
  "kimi",
  "qwen",
  "opencode",
  "pi",
  "oh-my-pi",
  "cursor",
  "zed",
  "copilot",
  "windsurf",
  "cline",
  "openclaw",
  "grok-app",
  "goose",
  "devin",
  "droid",
  "alma",
  "crush",
  "minimax-code",
  "vibe",
  "deveco",
  "stepcode",
  "pi-desktop",
] as const;

const DISPLAY_NAMES: Record<AgentIdentityChoice, string> = {
  codex: "Codex",
  chatgpt: "ChatGPT",
};

export const DEFAULT_CODEX_IDENTITY: AgentIdentityPreference = Object.freeze({
  name: "codex",
  icon: "codex",
});

export interface BuildManagedAgentsInput {
  platforms: SkillPlatform[];
  detectedPlatformIds: string[];
  detectionRecords?: Record<string, AgentPlatformDetectionRecord>;
  pinnedPlatformIds: string[];
  disabledPlatformIds?: string[];
  builtinOverrides: Record<string, BuiltinAgentOverrideConfig>;
  agentIdentityPreferences?: AgentIdentityPreferences;
  osKey: SkillPlatformOsKey;
}

/**
 * 解析 Agent 的分层探测状态（`installed` / `cli-only` / `not-installed`）与根目录真实存在性。
 * 优先采用显式 `detectionRecords`，其次采用平台对象上挂载的探测结果，最后回退到布尔 `isDetected`。
 *
 * @param platform - 平台定义对象
 * @param isDetected - 兼容旧协议的布尔探测标记
 * @param detectionRecords - 可选的主进程分层探测记录映射
 * @returns 分层安装状态与根目录存在标记
 * @throws {never} 本函数不主动抛出异常
 */
function resolveAgentDetectionRecord(
  platform: SkillPlatform,
  isDetected: boolean,
  detectionRecords?: Record<string, AgentPlatformDetectionRecord>,
): AgentPlatformDetectionRecord {
  const explicit = detectionRecords?.[platform.id];
  if (explicit) {
    return explicit;
  }
  if (platform.detectedInstallState !== undefined) {
    return {
      platformId: platform.id,
      installState: platform.detectedInstallState,
      rootDirExists: Boolean(platform.rootDirExists),
    };
  }
  if (isDetected) {
    return {
      platformId: platform.id,
      installState: "installed",
      rootDirExists: true,
    };
  }
  return {
    platformId: platform.id,
    installState: "not-installed",
    rootDirExists: false,
  };
}

/**
 * 规范化 Agent 配置相对路径用于比对（统一斜杠并移除前导 `./`）。
 *
 * @param value - 原始相对路径
 * @returns 规范化后的 POSIX 风格相对路径
 * @throws {never} 本函数不主动抛出异常
 */
function normalizeConfigRelativePath(value: string): string {
  return value
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/");
}

/**
 * 解析 Agent 展示与 CLI `agent get` 使用的配置文件绝对路径列表：
 * 当未配置用户自定义 `configRelativePaths` 覆盖项，且当前生效的 `resolvedMcpPath`
 * 或 `resolvedRulePath` 与平台默认相对路径不同（如外部 `CLINE_MCP_SETTINGS_PATH` 或
 * Windows 上 Crush 的拆分全局规则根 `CRUSH.md`）时，将对应条目同步映射为真实生效路径，
 * 保证 `agent get`、MCP 与 Rules 解析保持单一真相来源。
 *
 * @param platform - 平台定义对象
 * @param root - 平台根目录
 * @param override - 内置 Agent 覆盖配置
 * @param resolvedMcpPath - 当前生效的 MCP 配置文件路径
 * @param resolvedRulePath - 当前生效的全局规则文件路径
 * @param configRelativePaths - 声明的相对配置文件路径列表
 * @returns 生效的配置文件路径列表
 * @throws {never} 本函数不主动抛出异常
 */
function resolveAgentConfigFiles(
  platform: SkillPlatform,
  root: string,
  override: BuiltinAgentOverrideConfig,
  resolvedMcpPath: string | undefined,
  resolvedRulePath: string | undefined,
  configRelativePaths: string[],
): string[] {
  let defaultMcpRelative = "";
  if (!override.configRelativePaths && platform.mcpRelativePath?.trim()) {
    defaultMcpRelative = normalizeConfigRelativePath(platform.mcpRelativePath);
  }
  let defaultRuleRelative = "";
  if (!override.configRelativePaths && platform.globalRuleFile?.trim()) {
    defaultRuleRelative = normalizeConfigRelativePath(platform.globalRuleFile);
  }
  const results: string[] = [];
  for (const relativePath of configRelativePaths) {
    const normalizedRelative = normalizeConfigRelativePath(relativePath);
    if (
      defaultMcpRelative &&
      resolvedMcpPath &&
      normalizedRelative === defaultMcpRelative
    ) {
      results.push(resolvedMcpPath);
      continue;
    }
    if (
      defaultRuleRelative &&
      resolvedRulePath &&
      normalizedRelative === defaultRuleRelative
    ) {
      results.push(resolvedRulePath);
      continue;
    }
    const joined = joinPath(root, relativePath);
    if (joined) {
      results.push(joined);
    }
  }
  return results;
}

/**
 * 解析 Agent 概览展示的 MCP 配置文件路径，优先遵循用户覆盖项，其次采用主进程/CLI
 * 统一解析并下发的 `resolvedMcpPath`（如 TRAE `APPDATA`/`XDG_CONFIG_HOME` 与 CodeBuddy 多路径发现结果），
 * 最后回退到基于根目录拼接的相对路径。
 *
 * @param platform - 平台定义对象
 * @param root - 平台根目录
 * @param override - 内置 Agent 覆盖配置
 * @param osKey - 目标操作系统键
 * @returns 解析后的 MCP 配置文件路径或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveAgentMcpPath(
  platform: SkillPlatform,
  root: string,
  override: BuiltinAgentOverrideConfig,
  osKey: SkillPlatformOsKey,
): string | undefined {
  if (platform.mcpSupported === false) {
    return undefined;
  }
  if (override.mcpRelativePath?.trim()) {
    return joinPath(root, override.mcpRelativePath);
  }
  const overrideRoot = override.rootPath?.trim();
  const resolvedMcp = platform.resolvedMcpPath?.trim();
  if (
    resolvedMcp &&
    (!overrideRoot || overrideRoot === platform.resolvedRootPath?.trim())
  ) {
    return resolvedMcp;
  }
  return joinPath(
    root,
    getPlatformMcpRelativePath(platform, Boolean(overrideRoot), osKey),
  );
}

/**
 * 解析 Agent 概览展示的全局规则文件路径，优先遵循用户覆盖项，其次采用主进程/CLI
 * 下发的 `resolvedGlobalRulePath`（如 Qoder/Qoder CN 读取 `settings.json` `context.fileName` 或
 * Windows 上 Crush 的拆分全局规则根），再次回退至平台声明的 `globalRuleRootDirByOs[osKey]`，
 * 最后回退到基于根目录拼接的默认 `globalRuleFile`。
 *
 * @param platform - 平台定义对象
 * @param root - 平台根目录
 * @param override - 内置 Agent 覆盖配置
 * @param osKey - 目标操作系统键
 * @returns 解析后的全局规则文件路径或 `undefined`
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveAgentGlobalRulePath(
  platform: SkillPlatform,
  root: string,
  override: BuiltinAgentOverrideConfig,
  osKey: SkillPlatformOsKey,
): string | undefined {
  if (override.rulesRelativePath?.trim()) {
    return joinPath(root, override.rulesRelativePath);
  }
  const overrideRoot = override.rootPath?.trim();
  const hasIndependentRuleRoot = platform.id === "pi-desktop";
  const resolvedRule = platform.resolvedGlobalRulePath?.trim();
  if (
    resolvedRule &&
    (!overrideRoot ||
      overrideRoot === platform.resolvedRootPath?.trim() ||
      hasIndependentRuleRoot)
  ) {
    return resolvedRule;
  }
  const splitRuleRoot = platform.globalRuleRootDirByOs?.[osKey]?.trim();
  if (
    (!overrideRoot || hasIndependentRuleRoot) &&
    splitRuleRoot &&
    platform.globalRuleFile
  ) {
    return joinPath(splitRuleRoot, platform.globalRuleFile);
  }
  return joinPath(root, platform.globalRuleFile);
}

/**
 * 解析 Agent 的 Skills 绝对/展示路径；当 `plugin-harness` 已声明真实 `skillsRelativePath`
 *（如 DeepSeek Harness 的 `$DSH_HOME/skills`）时同样返回完整路径。
 *
 * @param platform - 平台定义对象
 * @param root - 平台根目录
 * @param skillsRelativePath - 相对 Skills 目录路径
 * @returns 解析后的 Skills 路径或空字符串
 * @throws {never} 本函数不主动抛出异常
 */
function resolveAgentSkillsPath(
  platform: SkillPlatform,
  root: string,
  skillsRelativePath: string,
): string {
  if (platform.skillsSupported === false) {
    return "";
  }
  const trimmed = skillsRelativePath.trim();
  if (trimmed.length > 0) {
    return joinPath(root, trimmed) || root;
  }
  if (platform.assetModel === "plugin-harness") {
    return "";
  }
  return root;
}

function normalizeChoice(value: unknown): AgentIdentityChoice | undefined {
  return value === "codex" || value === "chatgpt" ? value : undefined;
}

export function normalizeAgentIdentityPreferences(
  value: unknown,
): AgentIdentityPreferences {
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const codex =
    record.codex &&
    typeof record.codex === "object" &&
    !Array.isArray(record.codex)
      ? (record.codex as Record<string, unknown>)
      : {};

  return {
    codex: {
      name: normalizeChoice(codex.name) ?? DEFAULT_CODEX_IDENTITY.name,
      icon: normalizeChoice(codex.icon) ?? DEFAULT_CODEX_IDENTITY.icon,
    },
  };
}

export function resolveAgentIdentity(
  platformId: string,
  fallbackName: string,
  preferences: AgentIdentityPreferences | undefined,
): { name: string; iconId: string } {
  if (platformId !== "codex") {
    return { name: fallbackName, iconId: platformId };
  }

  const preference = normalizeAgentIdentityPreferences(preferences).codex!;
  return {
    name: DISPLAY_NAMES[preference.name],
    iconId: preference.icon,
  };
}

function joinPath(basePath: string, relativePath?: string): string | undefined {
  if (!relativePath?.trim()) return undefined;
  const separator = basePath.includes("\\") ? "\\" : "/";
  const base = basePath.replace(/[\\/]+$/, "");
  const combined = `${base}${separator}${relativePath.trim()}`;
  const segments = combined.split(/[\\/]+/).filter(Boolean);
  const normalized: string[] = [];
  const protectedDepth =
    base.startsWith("~") || base.startsWith("%") || /^[A-Za-z]:[\\/]/.test(base)
      ? 1
      : 0;

  for (const segment of segments) {
    if (segment === ".") continue;
    if (segment === ".." && normalized.length > protectedDepth) {
      normalized.pop();
      continue;
    }
    if (segment !== "..") normalized.push(segment);
  }

  const prefix = base.startsWith(separator) ? separator : "";
  return `${prefix}${normalized.join(separator)}`;
}

function capability(
  status: ManagedAgentCapability["status"],
  reason?: string,
): ManagedAgentCapability {
  return reason ? { status, reason } : { status };
}

function buildCapabilities(
  platform: SkillPlatform,
): ManagedAgentSummary["capabilities"] {
  const inventory = getAgentPlatformCapabilityInventory(platform);
  const provider =
    inventory.providerModel.status === "supported"
      ? capability("supported")
      : inventory.providerModel.status === "partial"
        ? capability("partial", "model-config-only")
        : capability(inventory.providerModel.status, "adapter-pending");
  const appearance =
    inventory.appearance.status === "supported"
      ? capability("supported")
      : capability(
          inventory.appearance.status,
          "appearance-adapter-unavailable",
        );
  const sessions =
    inventory.sessions.status === "supported"
      ? capability("supported")
      : inventory.sessions.status === "partial"
        ? capability("partial", inventory.sessions.evidence)
        : capability(inventory.sessions.status, "adapter-pending");
  const usage =
    inventory.usage.status === "supported"
      ? capability("supported")
      : capability(inventory.usage.status, "adapter-pending");
  const maintenance =
    inventory.maintenanceCli.status === "partial"
      ? capability("partial", "cli-diagnostics-read-only")
      : capability(
          inventory.maintenanceCli.status,
          "lifecycle-adapter-pending",
        );
  return {
    overview: capability("supported"),
    provider,
    appearance,
    assets: capability("partial", "asset-paths-only"),
    configFiles:
      inventory.configFiles.status === "partial"
        ? capability("partial", "direct-file-editing")
        : capability("unsupported", "no-verified-config-path"),
    sessions,
    usage,
    maintenance,
  };
}

function rankAgent(agent: ManagedAgentSummary): [number, number, number] {
  const curatedIndex = COMMON_AGENT_ORDER.indexOf(
    agent.id as (typeof COMMON_AGENT_ORDER)[number],
  );
  return [
    agent.isPinned ? 0 : 1,
    agent.isDetected || agent.isConfigured ? 0 : 1,
    curatedIndex === -1 ? COMMON_AGENT_ORDER.length : curatedIndex,
  ];
}

export function sortManagedAgents(
  agents: ManagedAgentSummary[],
): ManagedAgentSummary[] {
  return [...agents].sort((left, right) => {
    const leftRank = rankAgent(left);
    const rightRank = rankAgent(right);
    for (let index = 0; index < leftRank.length; index += 1) {
      const delta = leftRank[index] - rightRank[index];
      if (delta !== 0) return delta;
    }
    return left.name.localeCompare(right.name);
  });
}

export function buildManagedAgents({
  platforms,
  detectedPlatformIds,
  detectionRecords,
  pinnedPlatformIds,
  disabledPlatformIds = [],
  builtinOverrides,
  agentIdentityPreferences,
  osKey,
}: BuildManagedAgentsInput): ManagedAgentSummary[] {
  const detected = new Set(detectedPlatformIds);
  const pinned = new Set(pinnedPlatformIds);
  const disabled = new Set(disabledPlatformIds);

  return sortManagedAgents(
    platforms
      .filter((platform) => !disabled.has(platform.id))
      .map((platform) => {
        const identity = resolveAgentIdentity(
          platform.id,
          platform.name,
          agentIdentityPreferences,
        );
        const override = builtinOverrides[platform.id] ?? {};
        const root =
          override.rootPath?.trim() ||
          platform.resolvedRootPath ||
          platform.rootDir[osKey];
        const isDetected = detected.has(platform.id);
        const detection = resolveAgentDetectionRecord(
          platform,
          isDetected,
          detectionRecords,
        );
        const isConfigured = Boolean(
          platform.isConfigured || platform.isCustom,
        );
        const skillsRelativePath =
          override.skillsRelativePath || platform.skillsRelativePath;
        const configRelativePaths =
          override.configRelativePaths || platform.configFiles || [];
        const resolvedMcpPath = resolveAgentMcpPath(
          platform,
          root,
          override,
          osKey,
        );
        const resolvedRulePath = resolveAgentGlobalRulePath(
          platform,
          root,
          override,
          osKey,
        );
        const resolvedConfigFiles = resolveAgentConfigFiles(
          platform,
          root,
          override,
          resolvedMcpPath,
          resolvedRulePath,
          configRelativePaths,
        );

        return {
          id: platform.id,
          name: identity.name,
          icon: platform.icon,
          displayIconId: identity.iconId,
          isCustom: Boolean(platform.isCustom),
          isConfigured,
          isDetected,
          installState: detection.installState,
          rootDirExists: detection.rootDirExists,
          isPinned: pinned.has(platform.id),
          launchable: Boolean(platform.launchPaths?.[osKey]?.length),
          lifecycle: platform.lifecycle,
          replacementPlatformId: platform.replacementPlatformId,
          workspaceKind:
            platform.assetModel === "plugin-harness"
              ? "plugin-harness"
              : "standard",
          status: isDetected
            ? "installed"
            : isConfigured
              ? "configured"
              : "not-detected",
          paths: {
            root,
            skills: resolveAgentSkillsPath(platform, root, skillsRelativePath),
            profiles: joinPath(root, platform.harnessProfilesRelativePath),
            mcp: resolvedMcpPath,
            plugins: joinPath(
              root,
              override.pluginsRelativePath || platform.pluginsRelativePath,
            ),
            rules: resolvedRulePath,
            projectRules: platform.projectRuleFile,
            projectRuleKind: platform.projectRuleKind,
            configFiles: resolvedConfigFiles,
            configFileRelativePaths: configRelativePaths,
          },
          capabilities: buildCapabilities(platform),
        };
      }),
  );
}

function matchesFilter(
  agent: ManagedAgentSummary,
  filter: ManagedAgentFilter,
): boolean {
  if (filter === "installed") return agent.isDetected;
  if (filter === "configured") return agent.isConfigured;
  if (filter === "custom") return agent.isCustom;
  if (filter === "not-detected") return !agent.isDetected;
  if (filter === "needs-attention") {
    return agent.isConfigured && !agent.isDetected;
  }
  return true;
}

export function filterManagedAgents(
  agents: ManagedAgentSummary[],
  searchQuery: string,
  filter: ManagedAgentFilter,
): ManagedAgentSummary[] {
  const query = searchQuery.trim().toLocaleLowerCase();
  return agents.filter((agent) => {
    if (!matchesFilter(agent, filter)) return false;
    if (!query) return true;
    return [
      agent.name,
      agent.id,
      ...getPlatformSearchTerms(agent.id),
      agent.paths.root,
      agent.paths.skills,
      agent.paths.mcp,
      agent.paths.plugins,
      agent.paths.rules,
      agent.lifecycle,
      agent.replacementPlatformId,
      ...agent.paths.configFiles,
      ...agent.paths.configFileRelativePaths,
    ]
      .filter(Boolean)
      .some((value) => value?.toLocaleLowerCase().includes(query));
  });
}
