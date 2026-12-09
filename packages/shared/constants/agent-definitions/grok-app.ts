import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Grok App（RongleCat/grok-app，Tauri 桌面端）独立内置平台定义。
 * - 用户级配置根目录指向独立模式 `agent-home`：
 *   macOS `~/Library/Application Support/com.grokapp.grok-app/agent-home`、
 *   Windows `%APPDATA%\grokapp\grok-app\data\agent-home`、
 *   Linux `~/.local/share/grok-app/agent-home`；
 * - 支持全平台 `$GROK_APP_HOME` 环境变量自动拼接 `agent-home` 子目录（命中软链或非法路径时安全回退默认根）；
 * - 与 Grok Build（`grok`，`~/.grok`）彻底隔离：独立管理 `agent-home/skills`、`agent-home/AGENTS.md`（`grok-app-global`）
 *   与 `agent-home/config.toml`（TOML `[mcp_servers.<name>]`）；
 * - Grok App 自定义渠道采用专用 `app_models` JSON 且改写 `[models].default` 会挤掉 App 登录态，
 *   因此不挂载 `grok` CLI 的 Provider/Sessions/Usage 适配器，诚实声明能力边界。
 */
export const grokAppAgentDefinition = {
  platform: {
    id: "grok-app",
    name: "Grok App",
    icon: "Terminal",
    rootDir: {
      darwin:
        "~/Library/Application Support/com.grokapp.grok-app/agent-home",
      win32: "%APPDATA%\\grokapp\\grok-app\\data\\agent-home",
      linux: "~/.local/share/grok-app/agent-home",
    },
    rootEnvironmentVariable: "GROK_APP_HOME",
    rootEnvironmentSubdirectory: "agent-home",
    skillsRelativePath: "skills",
    mcpRelativePath: "config.toml",
    globalRuleFile: "AGENTS.md",
    configFiles: ["config.toml"],
    launchPaths: {
      darwin: [
        "/Applications/Grok App.app",
        "~/Applications/Grok App.app",
        "/Applications/Grok.app",
        "~/Applications/Grok.app",
      ],
      win32: [
        "%LOCALAPPDATA%\\Programs\\grok-app\\grok-app.exe",
        "%LOCALAPPDATA%\\Grok App\\Grok App.exe",
      ],
    },
    macBundleId: "com.grokapp.grok-app",
  },
  capabilities: {
    providerModel: {
      enabled: false,
      status: "unsupported",
      evidence: "outside-initial-support-scope",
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
