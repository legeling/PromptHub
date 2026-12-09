import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Qoder CN（国内版）内置平台定义。
 * 与国际版 `qoder` 完全独立：默认根目录 `~/.qoder-cn`、环境变量 `QODERCN_CONFIG_DIR`、
 * CLI 命令 `qoderclicn`；全局规则默认 `AGENTS.md`，支持通过 `settings.json` 的 `context.fileName` 自定义文件名。
 */
export const qoderCnAgentDefinition = {
  platform: {
    id: "qoder-cn",
    name: "Qoder CN",
    icon: "Bot",
    rootEnvironmentVariable: "QODERCN_CONFIG_DIR",
    rootDir: {
      darwin: "~/.qoder-cn",
      win32: "%USERPROFILE%\\.qoder-cn",
      linux: "~/.qoder-cn",
    },
    skillsRelativePath: "skills",
    mcpRelativePath: "settings.json",
    globalRuleFile: "AGENTS.md",
    globalRuleSettingsContextFile: "settings.json",
    projectRuleFile: "AGENTS.md",
    projectRuleKind: "workspace",
    configFiles: ["settings.json"],
    cli: {
      executableCandidates: ["qoderclicn"],
      versionArgs: ["--version"],
      evidence: "official-qoder-cn-cli",
    },
  },
  modelConfig: { format: "json", relativePaths: ["settings.json"] },
  capabilities: {
    providerModel: {
      enabled: false,
      status: "partial",
      evidence: "model-config-adapter",
    },
    sessions: {
      enabled: true,
      status: "supported",
      evidence: "verified-qoder-transcript-jsonl-v1",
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
