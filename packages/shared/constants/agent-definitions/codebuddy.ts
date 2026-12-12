import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * CodeBuddy Code 内置平台定义。
 * 配置根目录按 `WORKBUDDY_CONFIG_DIR` > `CODEBUDDY_CONFIG_DIR` > 默认 `~/.codebuddy` 优先级解析，
 * 保留单变量 `rootEnvironmentVariable: "CODEBUDDY_CONFIG_DIR"` 向下兼容；
 * 用户级 MCP 按 `.mcp.json` → `mcp.json` → `.codebuddy.json` 顺序发现，避免存量配置迁移丢失。
 */
export const codebuddyAgentDefinition = {
  platform: {
    id: "codebuddy",
    name: "CodeBuddy",
    icon: "Code",
    rootEnvironmentVariable: "CODEBUDDY_CONFIG_DIR",
    rootEnvironmentVariables: [
      "WORKBUDDY_CONFIG_DIR",
      "CODEBUDDY_CONFIG_DIR",
    ],
    rootDir: {
      darwin: "~/.codebuddy",
      win32: "%USERPROFILE%\\.codebuddy",
      linux: "~/.codebuddy",
    },
    skillsRelativePath: "skills",
    agentsRelativePath: "agents",
    commandsRelativePath: "commands",
    mcpRelativePath: ".mcp.json",
    globalRuleFile: "CODEBUDDY.md",
    configFiles: ["settings.json", ".mcp.json", "CODEBUDDY.md"],
    cli: {
      executableCandidates: ["codebuddy"],
      versionArgs: ["--version"],
      evidence: "official-codebuddy-cli",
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
