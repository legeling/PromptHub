import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * TRAE IDE（国际版）内置平台定义。
 * Skills 位于 `~/.trae/skills` 且因 TRAE Rust `libai_agent` 不跟随符号链接而强制使用复制模式；
 * 用户级 MCP 位于系统应用配置目录（macOS `~/Library/Application Support/Trae/User/mcp.json`、
 * Windows `%APPDATA%\Trae\User\mcp.json`、Linux `~/.config/Trae/User/mcp.json`），采用 JSONC 格式；
 * macOS 侧通过 `com.trae.app` 校验 `.app` 安装状态以防残留目录误报。
 */
export const traeAgentDefinition = {
  platform: {
    id: "trae",
    name: "TRAE IDE",
    icon: "Zap",
    rootDir: {
      darwin: "~/.trae",
      win32: "%USERPROFILE%\\.trae",
      linux: "~/.trae",
    },
    launchPaths: {
      darwin: ["/Applications/Trae.app", "~/Applications/Trae.app"],
      win32: ["%LOCALAPPDATA%\\Programs\\Trae\\Trae.exe"],
    },
    macBundleId: "com.trae.app",
    skillsRelativePath: "skills",
    skillDistributionMode: "copy-only",
    mcpRelativePath: "../Library/Application Support/Trae/User/mcp.json",
    mcpRelativePathByOs: {
      darwin: "../Library/Application Support/Trae/User/mcp.json",
      win32: "..\\AppData\\Roaming\\Trae\\User\\mcp.json",
      linux: "../.config/Trae/User/mcp.json",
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
