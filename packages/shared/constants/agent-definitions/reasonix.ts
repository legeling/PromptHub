import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Reasonix 内置平台定义。
 * 全局指令读取状态目录下的 `REASONIX.md`；MCP 仅通过项目工作区 `.mcp.json` 分发，
 * 不向全局原生 `config.toml` 写入 MCP。
 */
export const reasonixAgentDefinition = {
  platform: {
    id: "reasonix",
    name: "Reasonix",
    icon: "Code",
    rootDir: {
      darwin: "~/.reasonix",
      win32: "%APPDATA%\\reasonix",
      linux: "~/.reasonix",
    },
    skillsRelativePath: "skills",
    commandsRelativePath: "commands",
    globalRuleFile: "REASONIX.md",
    configFiles: ["config.toml", "settings.json", "trust.json"],
  },
  capabilities: {
    providerModel: {
      enabled: false,
      status: "planned",
      evidence: "adapter-evidence-pending",
    },
    sessions: {
      enabled: true,
      status: "supported",
      evidence: "verified-reasonix-events-v1",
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
