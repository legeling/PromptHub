import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * WorkBuddy AI（国际版，www.workbuddy.ai）内置平台定义。
 * 数据目录固定在 `~/.workbuddy-ai`（不共享国内版 `$WORKBUDDY_CONFIG_DIR`），
 * macOS 侧以 `com.workbuddy.workbuddy-ai` 应用包校验安装状态；
 * 全局指令写入 `app/app-config.json` 的 `personalization.customPrompt` 字段。
 */
export const workbuddyAiAgentDefinition = {
  platform: {
    id: "workbuddy-ai",
    name: "WorkBuddy AI",
    icon: "Bot",
    rootDir: {
      darwin: "~/.workbuddy-ai",
      win32: "%USERPROFILE%\\.workbuddy-ai",
      linux: "~/.workbuddy-ai",
    },
    launchPaths: {
      darwin: [
        "/Applications/WorkBuddy AI.app",
        "~/Applications/WorkBuddy AI.app",
      ],
    },
    macBundleId: "com.workbuddy.workbuddy-ai",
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
