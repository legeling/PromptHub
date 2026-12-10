import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Block Goose 独立内置平台定义。
 * - 用户级配置根目录：macOS 固定 `~/.config/goose`、Windows 为 `%APPDATA%\Block\goose\config`、
 *   Linux 优先 `$XDG_CONFIG_HOME/goose`（缺失或命中软链回退 `~/.config/goose`）；
 * - 原生全局规则为 `<rootDir>/.goosehints`（`goose-global`），原生 MCP 位于 `<rootDir>/config.yaml` 的顶层 `extensions:`；
 * - Skills 目录采用 `<rootDir>/skills`（Goose 原生读取路径），避免在 Windows/自定义根下经 `..` 逃逸根目录，
 *   且避免卸载时误删共享 `~/.agents/skills`（后者由独立共享目标 `agent-skills-global` 管理）；
 * - 宿主机探测核验 macOS `com.electron.goose` `.app`、非软链 `config.yaml`/`.goosehints`/实质 `skills/`，
 *   以及经反 Go 迁移工具（`pressly/goose`）身份校验的真实 Block Goose CLI，拒绝空目录、软链与 Go `goose` 误报；
 * - Provider/Sessions/Usage 暂未接入专属适配器，均按真实能力诚实声明不造空壳。
 */
export const gooseAgentDefinition = {
  platform: {
    id: "goose",
    name: "Goose",
    icon: "Bot",
    rootDir: {
      darwin: "~/.config/goose",
      win32: "%APPDATA%\\Block\\goose\\config",
      linux: "~/.config/goose",
    },
    rootEnvironmentVariable: "XDG_CONFIG_HOME",
    rootEnvironmentSubdirectory: "goose",
    rootEnvironmentPlatforms: ["linux"],
    skillsRelativePath: "skills",
    mcpRelativePath: "config.yaml",
    globalRuleFile: ".goosehints",
    configFiles: ["config.yaml"],
    launchPaths: {
      darwin: ["/Applications/Goose.app", "~/Applications/Goose.app"],
      win32: [
        "%LOCALAPPDATA%\\Programs\\Goose\\Goose.exe",
        "%LOCALAPPDATA%\\Goose\\Goose.exe",
      ],
    },
    macBundleId: "com.electron.goose",
    cli: {
      executableCandidates: ["goose"],
      versionArgs: ["--version"],
      evidence: "official-block-goose-cli",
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
