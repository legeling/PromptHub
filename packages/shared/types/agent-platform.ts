import type {
  AgentCliInstallSource,
  AgentInstallState,
  AgentPlatformCapabilityDeclaration,
  AgentProductLifecycle,
} from "@prompthub/shared/types/agent";

export interface AgentCliDescriptor {
  executableCandidates: string[];
  /** Desktop-bundled native runtimes, in discovery order. */
  bundledExecutablePaths?: Partial<Record<SkillPlatformOsKey, string[]>>;
  windowsAppPackage?: { name: string; executableRelativePath: string };
  vscodeExtensionRuntime?: {
    id: string;
    extensionsRelativePath: string;
    executablePaths: Partial<
      Record<SkillPlatformOsKey, Partial<Record<"x64" | "arm64", string>>>
    >;
  };
  versionArgs: string[];
  evidence: string;
  update?: AgentCliUpdateDescriptor;
}

export interface AgentCliUpdateDescriptor {
  args: string[];
  command?: {
    executableCandidates: string[];
    supportedInstallSources: AgentCliInstallSource[];
  };
  rollbackArgsPrefix?: string[];
  rollbackTargetPrefix: string;
  evidence: string;
}

export interface SkillPlatform {
  id: string;
  name: string;
  /** 可选检索别名（如历史品牌名或通用简称），供 CLI 与桌面端统一复用检索匹配。 */
  searchAliases?: string[];
  icon: string; // lucide icon name
  rootDir: {
    darwin: string;
    win32: string;
    linux: string;
  };
  rootEnvironmentVariable?: string;
  /** 按优先级排列的根目录环境变量候选列表（从高到低依次回退；若声明则优先生效并向下兼容 `rootEnvironmentVariable`）。 */
  rootEnvironmentVariables?: readonly string[];
  /** Subdirectory under an environment-owned base such as XDG_CONFIG_HOME. */
  rootEnvironmentSubdirectory?: string;
  /** 仅在指定操作系统上启用 `rootEnvironmentVariable`（如 Zed 仅 Linux 读取 `XDG_CONFIG_HOME`，macOS 固定 `~/.config/zed`）。 */
  rootEnvironmentPlatforms?: SkillPlatformOsKey[];
  environmentRootRelativeToCwd?: boolean;
  legacyRootEnvironmentVariable?: string;
  rootDirFallbacks?: Partial<Record<SkillPlatformOsKey, string[]>>;
  launchPaths?: Partial<Record<SkillPlatformOsKey, string[]>>;
  /** Verified macOS CFBundleIdentifier when macOS installation must be confirmed by its .app bundle. */
  macBundleId?: string;
  resolvedRootPath?: string;
  /** 主进程或 CLI 解析得到的真实 MCP 配置文件绝对路径（与 `getMcpTargetPresets` 口径一致）。 */
  resolvedMcpPath?: string;
  /** 主进程或 CLI 解析得到的真实全局规则文件绝对路径（如读取 `settings.json` 的 `context.fileName` 后）。 */
  resolvedGlobalRulePath?: string;
  /** 主进程最近一次宿主机探测出的分层安装状态。 */
  detectedInstallState?: AgentInstallState;
  /** 主进程最近一次宿主机探测时根目录是否真实存在。 */
  rootDirExists?: boolean;
  skillsRelativePath: string;
  /** 是否存在本地文件级 Skills 目录；未声明默认 `true`，无本地 Skills 目录的平台（如 Zed）显式声明为 `false`。 */
  skillsSupported?: boolean;
  /** Skill 分发策略约束：当目标运行时不跟随符号链接（如 TRAE Rust `libai_agent`）时强制使用 `"copy-only"`。 */
  skillDistributionMode?: "default" | "copy-only";
  /** 按操作系统覆盖 Skill 分发策略（如 Crush 在 Windows 上不识别 NTFS junction，需仅在 `win32` 强制 `"copy-only"`）。 */
  skillDistributionModeByOs?: Partial<
    Record<SkillPlatformOsKey, "default" | "copy-only">
  >;
  assetModel?: "directory" | "plugin-harness";
  harnessProfilesRelativePath?: string;
  mcpRelativePath?: string;
  /** 是否存在用户级全局 MCP 配置文件；未声明默认随 `mcpRelativePath` 推导，无全局 MCP 文件的平台（如 MiniMax Code）显式声明为 `false`。 */
  mcpSupported?: boolean;
  /** 指向外部 MCP 配置文件绝对路径的环境变量名（如 Cline 的 `CLINE_MCP_SETTINGS_PATH`）。 */
  mcpPathEnvironmentVariable?: string;
  /** 按操作系统区分的 MCP 相对路径（当用户级 MCP 位于各系统应用配置目录而非 `rootDir` 内时使用）。 */
  mcpRelativePathByOs?: Partial<Record<SkillPlatformOsKey, string>>;
  /** Native MCP location when the user configuration root is explicitly set. */
  configuredRootMcpRelativePath?: string;
  pluginsRelativePath?: string;
  /** Additional read-only Plugin roots relative to the configured platform root. */
  pluginDiscoveryRootRelativePaths?: string[];
  agentsRelativePath?: string;
  commandsRelativePath?: string;
  globalRuleFile?: string;
  /** 按操作系统覆盖全局规则所在根目录（如 Crush 在 Windows 将 `CRUSH.md` 放在 `%USERPROFILE%\.config\crush` 而非 `%LOCALAPPDATA%\crush`）。 */
  globalRuleRootDirByOs?: Partial<Record<SkillPlatformOsKey, string>>;
  /** 搭配 `globalRuleRootDirByOs` 使用的规则根目录环境变量名（如 Crush 在 Windows 同时支持 `$XDG_CONFIG_HOME/crush/CRUSH.md`）。 */
  globalRuleRootEnvironmentVariable?: string;
  /** 搭配 `globalRuleRootEnvironmentVariable` 拼接的子目录名（如 `"crush"`）。 */
  globalRuleRootEnvironmentSubdirectory?: string;
  /** 当主 `globalRuleFile` 不存在时按顺序平滑兼容读取的同目录非软链只读回退文件名（如 Devin 的 `AGENT.md`）。 */
  globalRuleFallbackFiles?: string[];
  /** 与 `globalRuleFile` 同目录下优先级更高、会覆盖主全局规则文件的只读覆写文件名（如 `AGENTS.override.md`）。 */
  globalRuleOverrideFile?: string;
  /** 相对于 `rootDir` 的 JSON 设置文件路径，当平台支持通过该文件中的 `context.fileName` 自定义全局规则文件名时声明（如 `settings.json`）。 */
  globalRuleSettingsContextFile?: string;
  /** Dot-separated JSON field path when global rules are stored inside a JSON settings file (e.g. personalization.customPrompt). */
  globalRuleJsonField?: string;
  projectRuleFile?: string;
  projectRuleKind?: "workspace" | "cursor";
  configFiles?: string[];
  cli?: AgentCliDescriptor;
  isCustom?: boolean;
  isConfigured?: boolean;
  lifecycle?: AgentProductLifecycle;
  replacementPlatformId?: string;
}

export type SkillPlatformOsKey = "darwin" | "win32" | "linux";

export type AgentDepthCapabilityKey =
  | "providerModel"
  | "sessions"
  | "usage"
  | "appearance";

export interface AgentDepthCapabilityConfig extends AgentPlatformCapabilityDeclaration {
  /** Product availability is independent of the existing adapter's maturity. */
  enabled: boolean;
}

export interface AgentPlatformDefinition {
  platform: SkillPlatform;
  modelConfig?: {
    format: "json" | "toml" | "yaml";
    /** Ordered native model configuration paths, relative to the model root. */
    relativePaths: string[];
    /** Redirect only roots matching the declared platform-root suffix. */
    defaultRootRelativePath?: string;
  };
  capabilities: Record<AgentDepthCapabilityKey, AgentDepthCapabilityConfig>;
}
