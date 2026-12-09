import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Qoder（国际版）内置平台定义。
 * 支持通过 `QODER_CONFIG_DIR` 覆盖配置目录（默认 `~/.qoder`）与 `qodercli` 可执行文件探测；
 * 全局规则默认读取 `AGENTS.md`，并支持通过 `settings.json` 的 `context.fileName` 自定义文件名。
 */
export const qoderAgentDefinition = {
  platform: {
    id: "qoder",
    name: "Qoder",
    icon: "Bot",
    rootEnvironmentVariable: "QODER_CONFIG_DIR",
    rootDir: {
      darwin: "~/.qoder",
      win32: "%USERPROFILE%\\.qoder",
      linux: "~/.qoder",
    },
    skillsRelativePath: "skills",
    mcpRelativePath: "settings.json",
    globalRuleFile: "AGENTS.md",
    globalRuleSettingsContextFile: "settings.json",
    projectRuleFile: "AGENTS.md",
    projectRuleKind: "workspace",
    configFiles: ["settings.json"],
    cli: {
      executableCandidates: ["qodercli"],
      versionArgs: ["--version"],
      evidence: "official-qoder-cli",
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
