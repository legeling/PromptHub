import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * DeepSeek Harness (`dsh`) 内置平台定义。
 * 原生读取 `$DSH_HOME/skills`（默认 `~/.dsh/skills`）与 `$DSH_HOME/AGENTS.md`，
 * 并通过 `$DSH_HOME/profiles/<name>/cordis.patch.yml`（及旧版 `config.yaml`）的
 * `@deepseek-ai/dsh-mcp-client` 补丁块加载 MCP 服务。
 */
export const deepseekHarnessAgentDefinition = {
  platform: {
    id: "deepseek-harness",
    name: "DeepSeek Harness",
    icon: "Plug",
    rootEnvironmentVariable: "DSH_HOME",
    rootDir: {
      darwin: "~/.dsh",
      win32: "%USERPROFILE%\\.dsh",
      linux: "~/.dsh",
    },
    launchPaths: {
      darwin: [
        "/Applications/DeepSeek Harness.app",
        "~/Applications/DeepSeek Harness.app",
        "/Applications/DSH Desktop.app",
        "~/Applications/DSH Desktop.app",
      ],
    },
    skillsRelativePath: "skills",
    mcpRelativePath: "profiles/web/cordis.patch.yml",
    globalRuleFile: "AGENTS.md",
    assetModel: "plugin-harness",
    harnessProfilesRelativePath: "profiles",
    configFiles: ["profiles/web/cordis.patch.yml", "config.yaml", "AGENTS.md"],
    cli: {
      executableCandidates: ["dsh"],
      versionArgs: ["--version"],
      evidence: "official-deepseek-harness-cli",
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
