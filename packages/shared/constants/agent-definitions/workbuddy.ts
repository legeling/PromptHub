import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Tencent WorkBuddy（国内版）内置平台定义。
 * 根目录遵循 `$WORKBUDDY_CONFIG_DIR` 或 `~/.workbuddy`，macOS 侧以
 * `com.tencent.workbuddy.mac` 应用包校验安装状态，避免卸载残留目录误报；
 * 全局指令写入 `app/app-config.json` 的 `personalization.customPrompt` 字段。
 */
export const workbuddyAgentDefinition = {
  platform: {
    id: "workbuddy",
    name: "Tencent WorkBuddy",
    icon: "Bot",
    rootEnvironmentVariable: "WORKBUDDY_CONFIG_DIR",
    rootDir: {
      darwin: "~/.workbuddy",
      win32: "%USERPROFILE%\\.workbuddy",
      linux: "~/.workbuddy",
    },
    launchPaths: {
      darwin: ["/Applications/WorkBuddy.app", "~/Applications/WorkBuddy.app"],
    },
    macBundleId: "com.tencent.workbuddy.mac",
    skillsRelativePath: "skills",
    mcpRelativePath: "mcp.json",
    globalRuleFile: "app/app-config.json",
    globalRuleJsonField: "personalization.customPrompt",
    configFiles: ["mcp.json", "models.json", "app/app-config.json"],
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
