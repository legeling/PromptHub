import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Devin CLI 独立内置平台定义。
 * - 用户级配置根目录：macOS 固定 `~/.config/devin`、Windows 为 `%APPDATA%\devin`、
 *   Linux 优先 `$XDG_CONFIG_HOME/devin`（缺失或命中软链回退 `~/.config/devin`）；
 * - 原生全局规则为 `<rootDir>/AGENTS.md`（`devin-global`，当 `AGENTS.md` 不存在且存在非软链 `AGENT.md` 时平滑兼容读取），
 *   原生 MCP 位于 `<rootDir>/mcp_config.json`（顶层 `mcpServers`，每条带 `transport: "stdio" | "http" | "sse"`）；
 * - Skills 目录位于 `<rootDir>/skills`；
 * - 宿主机探测核验非软链 `config.json`/`mcp_config.json`/`AGENTS.md`/`AGENT.md`/实质 `skills/` 判 `installed`，
 *   仅 `devin` CLI 可解析判 `cli-only`，拒绝空目录与软链误报；
 * - Provider/Sessions/Usage 暂未接入专属适配器，均按真实能力诚实声明不造空壳。
 */
export const devinAgentDefinition = {
  platform: {
    id: "devin",
    name: "Devin CLI",
    searchAliases: [
      "Devin",
    ],
    icon: "Terminal",
    rootDir: {
      darwin: "~/.config/devin",
      win32: "%APPDATA%\\devin",
      linux: "~/.config/devin",
    },
    rootEnvironmentVariable: "XDG_CONFIG_HOME",
    rootEnvironmentSubdirectory: "devin",
    rootEnvironmentPlatforms: ["linux"],
    skillsRelativePath: "skills",
    mcpRelativePath: "mcp_config.json",
    globalRuleFile: "AGENTS.md",
    globalRuleFallbackFiles: ["AGENT.md"],
    configFiles: ["config.json", "mcp_config.json"],
    cli: {
      executableCandidates: ["devin"],
      versionArgs: ["--version"],
      evidence: "official-devin-cli",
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
