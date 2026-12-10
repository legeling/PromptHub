import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Factory Droid CLI 独立内置平台定义。
 * - 用户级配置根目录：三平台默认 `~/.factory`（Windows 为 `%USERPROFILE%\.factory`），
 *   支持 `$FACTORY_HOME_OVERRIDE/.factory` 环境变量覆盖（缺失或命中软链安全回退默认 `~/.factory`）；
 * - 原生全局规则为 `<rootDir>/AGENTS.md`（`droid-global`），原生 MCP 位于 `<rootDir>/mcp.json`
 *   （顶层 `mcpServers`，对齐 `type: "stdio" | "http" | "sse"` 格式）；
 * - Skills 目录位于 `<rootDir>/skills`；
 * - 宿主机探测核验非软链 `settings.json`/`mcp.json`/`AGENTS.md`/实质 `skills/` 判 `installed`，
 *   仅 `droid` CLI 可解析判 `cli-only`，拒绝空目录与软链误报；
 * - Provider/Sessions/Usage 暂未接入专属适配器，均按真实能力诚实声明不造空壳。
 */
export const droidAgentDefinition = {
  platform: {
    id: "droid",
    name: "Droid",
    icon: "Bot",
    rootDir: {
      darwin: "~/.factory",
      win32: "%USERPROFILE%\\.factory",
      linux: "~/.factory",
    },
    rootEnvironmentVariable: "FACTORY_HOME_OVERRIDE",
    rootEnvironmentSubdirectory: ".factory",
    skillsRelativePath: "skills",
    mcpRelativePath: "mcp.json",
    globalRuleFile: "AGENTS.md",
    configFiles: ["settings.json", "mcp.json"],
    cli: {
      executableCandidates: ["droid"],
      versionArgs: ["--version"],
      evidence: "official-factory-droid-cli",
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
      status: "unsupported",
      evidence: "outside-initial-support-scope",
    },
    appearance: {
      enabled: false,
      status: "unsupported",
      evidence: "appearance-adapter-unavailable",
    },
  },
} satisfies AgentPlatformDefinition;
