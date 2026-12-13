import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * MiniMax Code（`mcode` CLI 与 MiniMax Code Desktop 共享运行时）独立内置平台定义。
 * - 数据目录解析优先级：
 *   1. `$MINIMAX_DATA_DIR`（仅合法绝对路径且通过祖先/末级软链校验，非法或相对路径跳过）；
 *   2. `$MAVIS_DATA_DIR`（同上校验）；
 *   3. MiniMax Code Desktop 迁移目录（macOS `~/Library/Application Support` / Windows `%APPDATA%` 下
 *      `MiniMax/minimax-agent-cn-config.json` 或 `MiniMax Agent/minimax-agent-config.json` 中的
 *      `config.localRuntimeDataParentDir` + `/.minimax`）；
 *   4. 默认 `~/.minimax`（Windows `%USERPROFILE%\.minimax`）。
 * - 核心资产：`<dataDir>/skills`（Skills）、`<dataDir>/mcp.json`（用户级全局 MCP，基于 `@minimax-ai/code 0.8.8`
 *   `McpStore` 的 Claude Code `mcpServers` JSON 契约，支持 `stdio`/`http`/`sse` 与毫秒级 `timeout`，
 *   无损保留桌面端自写字段 `enabled`/`configured`/`builtin`，且因运行时不展开 `${NAME}` 而对环境变量引用 fail-closed 拒写）、
 *   `<dataDir>/AGENTS.md`（全局 Rules `minimax-code-global`）与 `<dataDir>/config.yaml`（原生配置）；
 * - 宿主机探测核验 macOS `MiniMax Code.app`（`com.minimax.agent.cn` / `com.minimax.agent` 非软链包）、
 *   Windows `MiniMax Code.exe`、或非软链 `config.yaml` / `mcp.json` / `AGENTS.md` / 实质 `skills/` 判 `installed`，
 *   仅非软链非空具可执行权限的 `mcode` CLI 判 `cli-only`，拒绝空目录、残留缓存、软链与不可执行文件误报；
 * - Provider/Sessions/Usage 暂未接入专属适配器，均按真实能力诚实声明不造空壳。
 */
export const minimaxCodeAgentDefinition = {
  platform: {
    id: "minimax-code",
    name: "MiniMax Code",
    icon: "Terminal",
    rootDir: {
      darwin: "~/.minimax",
      win32: "%USERPROFILE%\\.minimax",
      linux: "~/.minimax",
    },
    rootEnvironmentVariable: "MINIMAX_DATA_DIR",
    legacyRootEnvironmentVariable: "MAVIS_DATA_DIR",
    skillsRelativePath: "skills",
    skillsSupported: true,
    mcpSupported: true,
    mcpRelativePath: "mcp.json",
    globalRuleFile: "AGENTS.md",
    projectRuleFile: "AGENTS.md",
    configFiles: ["config.yaml", "mcp.json", "AGENTS.md"],
    launchPaths: {
      darwin: ["/Applications/MiniMax Code.app", "~/Applications/MiniMax Code.app"],
      win32: ["%LOCALAPPDATA%\\Programs\\MiniMax Code\\MiniMax Code.exe"],
    },
    cli: {
      executableCandidates: ["mcode"],
      versionArgs: ["--version"],
      evidence: "minimax-code-cli",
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
