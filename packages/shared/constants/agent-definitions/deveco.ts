import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * DevEco Code（华为 OpenHarmony 生态 OpenCode 衍生版，`deveco` CLI）独立内置平台定义。
 * - 配置根目录优先级（对齐 Magpie `devecoDir`）：
 *   1. `$DEVECO_CONFIG_DIR`（严格绝对路径、函数回调替换防 `$&`、POSIX 禁 `~\`、Win 强制盘符/UNC、拒认 NUL/普通文件/不安全软链）；
 *   2. `$XDG_CONFIG_HOME/deveco`（同上安全校验）；
 *   3. 默认 `~/.config/deveco`（Windows `%USERPROFILE%\.config\deveco`）。
 * - 核心三件套：`<devecoDir>/skills`（Skills）、`<devecoDir>/AGENTS.md`（全局 Rules `deveco-global`）与
 *   `<devecoDir>/deveco.json`（原生 MCP，完整复用 OpenCode `mcp` 顶层 `local`/`remote` 协议，兼容 JSONC 读取）；
 * - 宿主机探测核验非软链 `deveco.json`/`deveco.jsonc`/`config.json`/`AGENTS.md`/实质 `skills/` 或数据目录
 *   `$XDG_DATA_HOME/deveco/auth.json`（非绝对回退 `~/.local/share/deveco/auth.json`）判 `installed`，
 *   仅合法可执行 `deveco` CLI（兼容 Homebrew/`npm -g` 软链，拒绝 0 字节与 `0644`）判 `cli-only`；
 * - Provider/Sessions/Usage 暂未接入专属适配器，均按真实能力诚实声明不造空壳。
 */
export const devecoAgentDefinition = {
  platform: {
    id: "deveco",
    name: "DevEco Code",
    icon: "Terminal",
    rootDir: {
      darwin: "~/.config/deveco",
      win32: "%USERPROFILE%\\.config\\deveco",
      linux: "~/.config/deveco",
    },
    rootEnvironmentVariable: "DEVECO_CONFIG_DIR",
    skillsRelativePath: "skills",
    skillsSupported: true,
    mcpRelativePath: "deveco.json",
    globalRuleFile: "AGENTS.md",
    projectRuleFile: "AGENTS.md",
    configFiles: ["deveco.jsonc", "deveco.json", "config.json", "AGENTS.md"],
    cli: {
      executableCandidates: ["deveco"],
      versionArgs: ["--version"],
      evidence: "deveco-code-cli",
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
