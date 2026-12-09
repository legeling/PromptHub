import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * TRAE IDE CN（国内版）内置平台定义。
 * Skills 位于 `~/.trae-cn/skills` 且因 TRAE Rust `libai_agent` 不跟随符号链接而强制使用复制模式；
 * 用户级 MCP 位于系统应用配置目录（macOS `~/Library/Application Support/Trae CN/User/mcp.json`、
 * Windows `%APPDATA%\Trae CN\User\mcp.json`、Linux `~/.config/Trae CN/User/mcp.json`），采用 JSONC 格式；
 * macOS 侧通过 `cn.trae.app` 校验 `.app` 安装状态以防残留目录误报。
 */
export const traeCnAgentDefinition = {
  platform: {
    id: "trae-cn",
    name: "TRAE IDE CN",
    icon: "Zap",
    rootDir: {
      darwin: "~/.trae-cn",
      win32: "%USERPROFILE%\\.trae-cn",
      linux: "~/.trae-cn",
    },
    launchPaths: {
      darwin: ["/Applications/Trae CN.app", "~/Applications/Trae CN.app"],
      win32: ["%LOCALAPPDATA%\\Programs\\Trae CN\\Trae CN.exe"],
    },
    macBundleId: "cn.trae.app",
    skillsRelativePath: "skills",
    skillDistributionMode: "copy-only",
    mcpRelativePath: "../Library/Application Support/Trae CN/User/mcp.json",
    mcpRelativePathByOs: {
      darwin: "../Library/Application Support/Trae CN/User/mcp.json",
      win32: "..\\AppData\\Roaming\\Trae CN\\User\\mcp.json",
      linux: "../.config/Trae CN/User/mcp.json",
    },
    configuredRootMcpRelativePath: "User/mcp.json",
    configFiles: ["settings.json", "mcp.json"],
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
      status: "planned",
      evidence: "adapter-evidence-pending",
    },
    appearance: {
      enabled: false,
      status: "unsupported",
      evidence: "appearance-adapter-unavailable",
    },
  },
} satisfies AgentPlatformDefinition;
