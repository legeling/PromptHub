import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * StepCode（阶跃星辰 `step` CLI）独立内置平台定义。
 * - 配置根与规则目录解析优先级（对齐 Magpie `stepcode.go` 与 `targets.go` `case "stepcode"`）：
 *   1. `$STEP_CODING_AGENT_DIR`（严格绝对路径、按平台区分波浪号展开、拒绝相对路径/NUL/普通文件/不安全软链）→
 *      配置根为 `dirname($STEP_CODING_AGENT_DIR)`，全局 Rules 所在 `agentDir` 为 `$STEP_CODING_AGENT_DIR` 本身；
 *   2. `$STEPCODE_CONFIG_DIR`（严格绝对路径或无 `..` 路径穿越的相对目录名拼于用户主目录下）→
 *      配置根为 `<configDir>`，全局 Rules 所在 `agentDir` 为 `<configDir>/agent`；
 *   3. 默认配置根 `~/.stepcode`（Windows `%USERPROFILE%\.stepcode`），全局 Rules 所在 `agentDir` 为 `~/.stepcode/agent`。
 * - 诚实能力声明：基于 `stepfun-ai/Step-Code 3ba89e0c` 实证，仅存在全局 Rules（`<agentDir>/AGENTS.md` 与只读覆写
 *   `<agentDir>/AGENTS.override.md`）及原生配置 `config.toml`、`models.json`；无实证用户级 Skills 目录或 MCP 文件，
 *   严格声明 `skillsSupported: false` 与 `mcpSupported: false`，不造假 Skills 目标或 MCP 预设；
 * - CLI 命令为 `step`（而非 `stepcode`）；宿主机探测核验非软链 `config.toml` / `models.json` / `<agentDir>/AGENTS.md` /
 *   `<agentDir>/AGENTS.override.md` 判 `installed`，仅合法非空可执行 `step` CLI 判 `cli-only`，拒绝空目录、
 *   缓存残留、软链、路径穿越与不可执行文件误报。
 */
export const stepcodeAgentDefinition = {
  platform: {
    id: "stepcode",
    name: "StepCode",
    icon: "Terminal",
    rootDir: {
      darwin: "~/.stepcode",
      win32: "%USERPROFILE%\\.stepcode",
      linux: "~/.stepcode",
    },
    rootEnvironmentVariable: "STEPCODE_CONFIG_DIR",
    skillsRelativePath: "",
    skillsSupported: false,
    mcpSupported: false,
    globalRuleFile: "agent/AGENTS.md",
    globalRuleOverrideFile: "AGENTS.override.md",
    projectRuleFile: "AGENTS.md",
    configFiles: ["config.toml", "models.json", "agent/AGENTS.md"],
    cli: {
      executableCandidates: ["step"],
      versionArgs: ["--version"],
      evidence: "stepcode-cli",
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
