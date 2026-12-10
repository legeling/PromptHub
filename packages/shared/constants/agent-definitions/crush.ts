import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Charmbracelet Crush 独立内置平台定义。
 * - 用户级配置根目录：macOS / Linux 优先 `$XDG_CONFIG_HOME/crush`（缺失或命中软链回退 `~/.config/crush`），
 *   存放 `crush.json`、`skills/` 与 `CRUSH.md`；
 *   Windows 上 `crush.json` 与 `skills/` 位于 `%LOCALAPPDATA%\crush`，而全局规则 `CRUSH.md` 仍位于
 *   `$XDG_CONFIG_HOME/crush/CRUSH.md`（默认 `%USERPROFILE%\.config\crush\CRUSH.md`），与 Crush 0.14+ 真实读取路径对齐；
 * - 原生 MCP 位于 `<rootDir>/crush.json` 顶层 `"mcp"` 映射（对齐 `fmtCrush`：`type: "stdio" | "http" | "sse"`，
 *   支持 `command`/`args`/`env`/`url`/`headers`/`disabled`/`timeout`/`disabled_tools`）；
 * - Skills 目录位于 `<rootDir>/skills`，并在 Windows 上因 Crush 不跟随 NTFS junction 而强制声明
 *   `skillDistributionModeByOs.win32 = "copy-only"`（优先复制，避免安装后不可见）；
 * - 宿主机探测核验非软链 `crush.json` / `CRUSH.md` / 实质 `skills/` 判 `installed`，
 *   仅非软链、非空且具可执行权限的 `crush` CLI 判 `cli-only`，拒绝空目录、仅缓存/日志、`.DS_Store`、软链与不可执行文件误报；
 * - Provider/Sessions/Usage 暂未接入专属适配器，均按真实能力诚实声明不造空壳。
 */
export const crushAgentDefinition = {
  platform: {
    id: "crush",
    name: "Crush",
    icon: "Terminal",
    rootDir: {
      darwin: "~/.config/crush",
      win32: "%LOCALAPPDATA%\\crush",
      linux: "~/.config/crush",
    },
    rootEnvironmentVariable: "XDG_CONFIG_HOME",
    rootEnvironmentSubdirectory: "crush",
    rootEnvironmentPlatforms: ["darwin", "linux"],
    skillsRelativePath: "skills",
    skillDistributionModeByOs: {
      win32: "copy-only",
    },
    mcpRelativePath: "crush.json",
    globalRuleFile: "CRUSH.md",
    globalRuleRootDirByOs: {
      win32: "%USERPROFILE%\\.config\\crush",
    },
    globalRuleRootEnvironmentVariable: "XDG_CONFIG_HOME",
    globalRuleRootEnvironmentSubdirectory: "crush",
    projectRuleFile: "AGENTS.md",
    configFiles: ["crush.json", "CRUSH.md"],
    cli: {
      executableCandidates: ["crush"],
      versionArgs: ["--version"],
      evidence: "charmbracelet-crush-cli",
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
