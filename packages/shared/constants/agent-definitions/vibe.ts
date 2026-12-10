import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Mistral Vibe（`vibe` CLI 与 Vibe Desktop 共享运行时）独立内置平台定义。
 * - 数据目录解析优先级（对齐 Magpie `vibe.go` 与 `vibe/utils/vibe_home.py`）：
 *   1. `$VIBE_HOME`（按平台区分波浪号展开——POSIX 严禁 `~\`、拒绝相对路径/NUL 字符/普通文件/不安全软链）；
 *   2. 默认 `~/.vibe`（Windows `%USERPROFILE%\.vibe`）。
 * - 核心资产：`<vibeHome>/skills`（Skills）、`<vibeHome>/AGENTS.md`（全局 Rules `vibe-global`）与
 *   `<vibeHome>/config.toml`（原生配置）；Mistral Vibe 的 MCP 存于 `config.toml` `[[mcp_servers]]` 表数组，
 *   PromptHub 本期未接入该格式，严格声明 `mcpSupported: false`，不造假 MCP 预设或目标；
 * - 宿主机探测核验 macOS `Vibe.app`（非软链目录 + 非软链 `Contents/Info.plist` + Bundle ID
 *   `ai.mistral.lechat.desktop`）、Windows `%LOCALAPPDATA%\Programs\le-chat-desktop\Vibe.exe` 或非软链
 *   `config.toml` / `AGENTS.md` / 实质 `skills/` 判 `installed`，仅合法可执行且排除 `avibe` 的 `vibe` CLI
 *   判 `cli-only`，拒绝空目录、残留缓存、软链 `.app`、错误 Bundle ID、非法 `$VIBE_HOME` 与不可执行文件误报；
 * - Provider/Sessions/Usage 暂未接入专属适配器，均按真实能力诚实声明不造空壳。
 */
export const vibeAgentDefinition = {
  platform: {
    id: "vibe",
    name: "Mistral Vibe",
    icon: "Terminal",
    rootDir: {
      darwin: "~/.vibe",
      win32: "%USERPROFILE%\\.vibe",
      linux: "~/.vibe",
    },
    rootEnvironmentVariable: "VIBE_HOME",
    skillsRelativePath: "skills",
    skillsSupported: true,
    mcpSupported: false,
    globalRuleFile: "AGENTS.md",
    projectRuleFile: "AGENTS.md",
    configFiles: ["config.toml", "AGENTS.md"],
    launchPaths: {
      darwin: ["/Applications/Vibe.app", "~/Applications/Vibe.app"],
      win32: ["%LOCALAPPDATA%\\Programs\\le-chat-desktop\\Vibe.exe"],
    },
    cli: {
      executableCandidates: ["vibe"],
      versionArgs: ["--version"],
      evidence: "mistral-vibe-cli",
    },
  },
  capabilities: {
    providerModel: {
      enabled: false,
      status: "planned",
      evidence: "adapter-evidence-pending",
    },
    sessions: {
      enabled: false,
      status: "planned",
      evidence: "adapter-evidence-pending",
    },
    usage: {
      enabled: false,
      status: "unsupported",
      evidence: "outside-initial-support-scope",
    },
    appearance: {
      enabled: false,
      status: "unsupported",
      evidence: "appearance-adapter-unavailable",
    },
  },
} satisfies AgentPlatformDefinition;
