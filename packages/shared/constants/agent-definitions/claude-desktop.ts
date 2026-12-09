import type { AgentPlatformDefinition } from "@prompthub/shared/types/agent-platform";

/**
 * Claude Desktop 独立内置平台定义。
 * - 用户级 MCP 位于 `<rootDir>/claude_desktop_config.json`（保留 `preferences` 等非 `mcpServers` 字段）；
 * - Cowork（local-agent-mode）Skills 按登录账号隔离在 `<rootDir>/local-agent-mode-sessions/skills-plugin/<org>/<account>/skills/`，
 *   因 Cowork 不会读取符号链接技能的伴随文件，分发强制使用 copy 模式并同步维护同级 `manifest.json`；
 * - macOS 侧通过 `com.anthropic.claudefordesktop` 校验 `.app` 安装状态，非 macOS 侧校验可执行文件或实质配置/账号目录以防残留目录误报；
 * - Claude Desktop 无文件级 Rules、开放 Provider/Model 配置或开放 Sessions/Usage 适配器，均按真实状态诚实声明。
 */
export const claudeDesktopAgentDefinition = {
  platform: {
    id: "claude-desktop",
    name: "Claude Desktop",
    icon: "Sparkles",
    rootDir: {
      darwin: "~/Library/Application Support/Claude",
      win32: "%APPDATA%\\Claude",
      linux: "~/.config/Claude",
    },
    skillsRelativePath: "local-agent-mode-sessions/skills-plugin",
    skillDistributionMode: "copy-only",
    mcpRelativePath: "claude_desktop_config.json",
    configFiles: ["claude_desktop_config.json"],
    launchPaths: {
      darwin: ["/Applications/Claude.app", "~/Applications/Claude.app"],
      win32: ["%LOCALAPPDATA%\\AnthropicClaude\\Claude.exe"],
    },
    macBundleId: "com.anthropic.claudefordesktop",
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
