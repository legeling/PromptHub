import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Hermes Agent 内置平台定义。
 * 根目录遵循 `$HERMES_HOME` 或 `~/.hermes`；全局身份与指令文件为 `SOUL.md`
 * （若用户此前曾手动维护旧版 `AGENTS.md`，PromptHub 不会删除旧文件），
 * MCP 服务配置位于 `config.yaml` 的 `mcp_servers` 映射中。
 */
export const hermesAgentDefinition = {
  platform: {
    id: "hermes",
    name: "Hermes Agent",
    icon: "Bot",
    rootEnvironmentVariable: "HERMES_HOME",
    rootDir: {
      darwin: "~/.hermes",
      win32: "%LOCALAPPDATA%\\hermes",
      linux: "~/.hermes",
    },
    skillsRelativePath: "skills",
    mcpRelativePath: "config.yaml",
    globalRuleFile: "SOUL.md",
    configFiles: ["config.yaml", "SOUL.md"],
  },
  modelConfig: { format: "yaml", relativePaths: ["config.yaml"] },
  capabilities: {
    providerModel: {
      enabled: false,
      status: "partial",
      evidence: "model-config-adapter",
    },
    sessions: {
      enabled: true,
      status: "supported",
      evidence: "verified-hermes-state-db",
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
