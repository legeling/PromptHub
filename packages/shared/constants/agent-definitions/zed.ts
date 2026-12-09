import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Zed 编辑器独立内置平台定义。
 * - 用户级配置根目录：macOS 固定 `~/.config/zed`、Windows 为 `%APPDATA%\Zed`、Linux 优先 `$XDG_CONFIG_HOME/zed`（缺失或命中软链回退 `~/.config/zed`）；
 * - 原生 MCP 配置位于 `<rootDir>/settings.json`（JSONC）的 `context_servers` 字段，支持 `stdio`（`command`/`args`/`env`）与 `streamable-http`（`url`/`headers`）；
 * - Zed 无本地文件级 Skills 目录（`skillsSupported: false`）、无单文件全局 Rules，且 API Key 存系统钥匙串，均按真实能力诚实声明不造空壳；
 * - 宿主机探测核验 macOS `dev.zed.Zed` `.app`、真实 `zed` CLI（仅 CLI 存在时为 `cli-only`）或非软链 `settings.json`，拒绝空目录与软链误报。
 */
export const zedAgentDefinition = {
  platform: {
    id: "zed",
    name: "Zed",
    icon: "Code",
    rootDir: {
      darwin: "~/.config/zed",
      win32: "%APPDATA%\\Zed",
      linux: "~/.config/zed",
    },
    rootEnvironmentVariable: "XDG_CONFIG_HOME",
    rootEnvironmentSubdirectory: "zed",
    rootEnvironmentPlatforms: ["linux"],
    skillsRelativePath: "",
    skillsSupported: false,
    mcpRelativePath: "settings.json",
    configFiles: ["settings.json"],
    launchPaths: {
      darwin: ["/Applications/Zed.app", "~/Applications/Zed.app"],
      win32: ["%LOCALAPPDATA%\\Programs\\Zed\\Zed.exe"],
    },
    macBundleId: "dev.zed.Zed",
    cli: {
      executableCandidates: ["zed"],
      versionArgs: ["--version"],
      evidence: "official-zed-cli",
    },
  },
  capabilities: {
    providerModel: {
      enabled: false,
      status: "unsupported",
      evidence: "outside-initial-support-scope",
    },
    sessions: {
      enabled: false,
      status: "unsupported",
      evidence: "outside-initial-support-scope",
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
