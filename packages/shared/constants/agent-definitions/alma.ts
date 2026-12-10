import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Alma 独立内置平台定义。
 * - 用户级资产根目录：三平台固定为 `~/.config/alma`（Windows 为 `%USERPROFILE%\.config\alma`），
 *   与 Electron 运行时数据目录（`~/Library/Application Support/alma` / `%APPDATA%\alma`）区分；
 * - 原生全局规则为 `<rootDir>/USER.md`（`alma-global`），采用 Profile 保护模式仅管理 PromptHub 受管段落，
 *   绝不破坏文件头部供 Telegram/Discord Bot 读取的 YAML frontmatter 与用户自写 Profile 内容；
 * - 原生 MCP 位于 `<rootDir>/mcp.json`（顶层 `mcpServers`，对齐 `fmtAlma`：stdio 不写 `type`/`transport`，
 *   streamable HTTP 写 `url`/`headers?`，仅 SSE 写 `transport: "sse"`）；
 * - Skills 目录位于 `<rootDir>/skills`（Alma 运行时亦会额外读取 Claude/Codex/`~/.agents/skills`，
 *   PromptHub 仅管理 Alma 专属 `<rootDir>/skills` 目录，不越界改动其他平台或共享目录）；
 * - 宿主机探测核验 macOS `com.yetone.alma` `.app`、Windows/Linux 启动路径、非软链 `mcp.json`/`USER.md`/
 *   实质 `skills/` 与桌面数据目录 `chat_threads.db` 判 `installed`，仅 Linux 上可解析 `alma-server` 判 `cli-only`，
 *   拒绝空目录、残留缓存目录与软链误报；
 * - Provider/Sessions/Usage 与运行时 HTTP Secrets API 暂未接入，按真实能力诚实声明不造空壳。
 */
export const almaAgentDefinition = {
  platform: {
    id: "alma",
    name: "Alma",
    icon: "Bot",
    rootDir: {
      darwin: "~/.config/alma",
      win32: "%USERPROFILE%\\.config\\alma",
      linux: "~/.config/alma",
    },
    skillsRelativePath: "skills",
    mcpRelativePath: "mcp.json",
    globalRuleFile: "USER.md",
    configFiles: ["mcp.json", "USER.md"],
    macBundleId: "com.yetone.alma",
    launchPaths: {
      darwin: ["/Applications/Alma.app", "~/Applications/Alma.app"],
      win32: ["%LOCALAPPDATA%\\Programs\\Alma\\Alma.exe"],
      linux: ["/opt/alma/alma", "/opt/Alma/alma"],
    },
    cli: {
      executableCandidates: ["alma-server"],
      versionArgs: ["--version"],
      evidence: "alma-linux-headless-server",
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
