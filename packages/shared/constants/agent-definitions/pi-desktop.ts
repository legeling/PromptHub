import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * PI-Desktop（`vastsa/pi-desktop`，Electron 桌面端）独立内置平台定义。
 * - Agents 资产根目录（对齐 Magpie `piDesktopAgentsDir` 与 `crates/host-core/src/agent_capabilities.rs`）：
 *   1. `$PI_DESKTOP_AGENTS_DIR`（严格绝对路径、函数回调防 `$&` 转义、POSIX 禁 `~\`、Win 强制盘符/UNC、
 *      拦截 `~/../` 穿越、NUL、已存在普通文件与不安全软链）；
 *   2. 默认 `~/.agents`（Windows `%USERPROFILE%\.agents`）。
 * - 核心资产：
 *   - Skills：`<agentsDir>/skills`（`skillsSupported: true`）；
 *   - MCP：`<agentsDir>/servers` 目录型配置（每服务一个 `<id>.json`，支持 `stdio` 与 `streamable-http`→`http`，
 *     原生不支持 SSE，服务名严格校验 `^[A-Za-z][A-Za-z0-9_-]{0,63}$`）；
 *   - Rules：固定 `~/.pi/agent/AGENTS.md`（Windows `%USERPROFILE%\.pi\agent\AGENTS.md`，与 Pi 共享，
 *     不受 `PI_CODING_AGENT_DIR` 影响；若 `~/.pi/agent/` 已存在用户自建 `CLAUDE.md` 且无 `AGENTS.md` 时，
 *     新建 `AGENTS.md` 会被 Pi 优先加载，编辑前需留意共存边界）。
 * - 宿主机防误报探测：严禁把通用共享目录 `~/.agents`、其他助手写入的 `~/.agents/skills` 或 Pi 独有的
 *   `~/.pi/agent/AGENTS.md` 误判为 PI-Desktop 已安装；仅在核验非软链 macOS `PI-Desktop.app`
 *   （Bundle ID `net.aiuo.pi-desktop` + 非软链 `Contents/Info.plist`）、Windows `PI-Desktop.exe`、
 *   专属数据目录 `pi.sqlite`（`$PI_DESKTOP_DATA_DIR` → `storage-location.json` → `~/.pi-desktop`）或
 *   非空合法 `<agentsDir>/servers/*.json` 时判 `installed`。
 * - Provider/Sessions/Usage 暂未接入专属适配器，均按真实能力诚实声明不造空壳。
 */
export const piDesktopAgentDefinition = {
  platform: {
    id: "pi-desktop",
    name: "PI-Desktop",
    icon: "Terminal",
    rootDir: {
      darwin: "~/.agents",
      win32: "%USERPROFILE%\\.agents",
      linux: "~/.agents",
    },
    rootEnvironmentVariable: "PI_DESKTOP_AGENTS_DIR",
    skillsRelativePath: "skills",
    skillsSupported: true,
    mcpRelativePath: "servers",
    globalRuleFile: "AGENTS.md",
    globalRuleRootDirByOs: {
      darwin: "~/.pi/agent",
      win32: "%USERPROFILE%\\.pi\\agent",
      linux: "~/.pi/agent",
    },
    projectRuleFile: "AGENTS.md",
    configFiles: ["AGENTS.md"],
    launchPaths: {
      darwin: [
        "/Applications/PI-Desktop.app",
        "~/Applications/PI-Desktop.app",
      ],
      win32: [
        "%LOCALAPPDATA%\\Programs\\PI-Desktop\\PI-Desktop.exe",
        "%LOCALAPPDATA%\\Programs\\pi-desktop\\PI-Desktop.exe",
      ],
    },
    macBundleId: "net.aiuo.pi-desktop",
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
