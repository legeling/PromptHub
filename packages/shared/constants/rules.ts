import { getPlatformById } from "./platforms";

function requirePlatform(platformId: string) {
  const platform = getPlatformById(platformId);
  if (!platform) {
    throw new Error(`Missing rule platform metadata for: ${platformId}`);
  }
  return platform;
}

const claudePlatform = requirePlatform("claude");
const deepseekHarnessPlatform = requirePlatform("deepseek-harness");
const copilotPlatform = requirePlatform("copilot");
const codexPlatform = requirePlatform("codex");
const reasonixPlatform = requirePlatform("reasonix");
const zcodePlatform = requirePlatform("zcode");
const grokPlatform = requirePlatform("grok");
const grokAppPlatform = requirePlatform("grok-app");
const qwenPlatform = requirePlatform("qwen");
const qwenWorkPlatform = requirePlatform("qwen-work");
const kimiPlatform = requirePlatform("kimi");
const antigravityPlatform = requirePlatform("antigravity");
const geminiPlatform = requirePlatform("gemini");
const opencodePlatform = requirePlatform("opencode");
const piPlatform = requirePlatform("pi");
const ohMyPiPlatform = requirePlatform("oh-my-pi");
const windsurfPlatform = requirePlatform("windsurf");
const kiroPlatform = requirePlatform("kiro");
const clinePlatform = requirePlatform("cline");
const augmentPlatform = requirePlatform("augment");
const openclawPlatform = requirePlatform("openclaw");
const qclawPlatform = requirePlatform("qclaw");
const hermesPlatform = requirePlatform("hermes");
const codebuddyPlatform = requirePlatform("codebuddy");
const workbuddyPlatform = requirePlatform("workbuddy");
const workbuddyAiPlatform = requirePlatform("workbuddy-ai");
const ampPlatform = requirePlatform("amp");
const kiloPlatform = requirePlatform("kilo");
const cursorPlatform = requirePlatform("cursor");
const qoderPlatform = requirePlatform("qoder");
const qoderCnPlatform = requirePlatform("qoder-cn");
const goosePlatform = requirePlatform("goose");
const devinPlatform = requirePlatform("devin");
const droidPlatform = requirePlatform("droid");
const almaPlatform = requirePlatform("alma");
const crushPlatform = requirePlatform("crush");
const minimaxCodePlatform = requirePlatform("minimax-code");
const vibePlatform = requirePlatform("vibe");
const devecoPlatform = requirePlatform("deveco");
const stepcodePlatform = requirePlatform("stepcode");
const piDesktopPlatform = requirePlatform("pi-desktop");

export const RULE_FILE_GROUPS = ["workspace", "assistant", "tooling"] as const;

export const PROJECT_RULE_FILE_TEMPLATES = {
  workspace: {
    platformId: "workspace",
    platformIcon: "FolderRoot",
    relativePath: "AGENTS.md",
    canonicalFileName: "AGENTS.md",
    description: "Project rule file loaded from a user-managed directory.",
  },
  cursor: {
    platformId: "cursor",
    platformIcon: cursorPlatform.icon,
    relativePath: ".cursor/rules/prompthub.mdc",
    canonicalFileName: "prompthub.mdc",
    description:
      "Grok Build (Cursor) project rule managed in the project's .cursor/rules directory.",
  },
} as const;

export const RULE_PLATFORM_ORDER = [
  "claude",
  "deepseek-harness",
  "copilot",
  "codex",
  "cursor",
  "reasonix",
  "zcode",
  "grok",
  "grok-app",
  "qwen",
  "qwen-work",
  "kimi",
  "antigravity",
  "gemini",
  "opencode",
  "pi",
  "oh-my-pi",
  "windsurf",
  "kiro",
  "cline",
  "augment",
  "openclaw",
  "qclaw",
  "hermes",
  "codebuddy",
  "workbuddy",
  "workbuddy-ai",
  "qoder",
  "qoder-cn",
  "goose",
  "devin",
  "droid",
  "alma",
  "crush",
  "minimax-code",
  "vibe",
  "deveco",
  "stepcode",
  "pi-desktop",
  "amp",
  "kilo",
] as const;

export const KNOWN_RULE_FILE_TEMPLATES = {
  "claude-global": {
    id: "claude-global",
    platformId: "claude",
    platformName: claudePlatform.name,
    platformIcon: claudePlatform.icon,
    platformDescription:
      "Global Claude Code rules stored next to the managed Claude skills directory.",
    name: "CLAUDE.md",
    description:
      "Global Claude rules loaded from the local Claude configuration.",
    group: "assistant",
  },
  "deepseek-harness-global": {
    id: "deepseek-harness-global",
    platformId: "deepseek-harness",
    platformName: deepseekHarnessPlatform.name,
    platformIcon: deepseekHarnessPlatform.icon,
    platformDescription:
      "Global DeepSeek Harness instructions loaded from $DSH_HOME/AGENTS.md.",
    name: "AGENTS.md",
    description:
      "Global DeepSeek Harness instructions loaded for every session.",
    group: "assistant",
  },
  "copilot-global": {
    id: "copilot-global",
    platformId: "copilot",
    platformName: copilotPlatform.name,
    platformIcon: copilotPlatform.icon,
    platformDescription:
      "Personal GitHub Copilot CLI instructions stored in the Copilot configuration directory.",
    name: "copilot-instructions.md",
    description:
      "Personal GitHub Copilot CLI instructions loaded for every session.",
    group: "assistant",
  },
  "codex-global": {
    id: "codex-global",
    platformId: "codex",
    platformName: codexPlatform.name,
    platformIcon: codexPlatform.icon,
    platformDescription:
      "Global Codex instructions stored next to the managed Codex settings directory.",
    name: "AGENTS.md",
    description:
      "Global Codex instructions loaded from the local Codex configuration.",
    group: "assistant",
  },
  "cursor-global": {
    id: "cursor-global",
    platformId: "cursor",
    platformName: cursorPlatform.name,
    platformIcon: cursorPlatform.icon,
    platformDescription:
      "User-level Grok Build (Cursor) rule stored in ~/.cursor/rules/prompthub.mdc; applies via upward lookup to projects under the home directory (projects outside the home directory require a project-level rule). Other user .mdc rules remain unmanaged.",
    name: "prompthub.mdc",
    description:
      "User-level Grok Build (Cursor) rule loaded from ~/.cursor/rules/prompthub.mdc with alwaysApply YAML frontmatter; applies via upward lookup to projects under the home directory (use a project-level rule for projects outside it).",
    group: "assistant",
  },
  "reasonix-global": {
    id: "reasonix-global",
    platformId: "reasonix",
    platformName: reasonixPlatform.name,
    platformIcon: reasonixPlatform.icon,
    platformDescription:
      "Global Reasonix instructions loaded from REASONIX.md in the local Reasonix directory.",
    name: "REASONIX.md",
    description:
      "Global Reasonix instructions loaded before project-level files.",
    group: "assistant",
  },
  "zcode-global": {
    id: "zcode-global",
    platformId: "zcode",
    platformName: zcodePlatform.name,
    platformIcon: zcodePlatform.icon,
    platformDescription:
      "Global ZCode Agent instructions stored next to the managed ZCode skills directory.",
    name: "AGENTS.md",
    description:
      "Global ZCode Agent instructions loaded from the local ZCode configuration.",
    group: "assistant",
  },
  "grok-global": {
    id: "grok-global",
    platformId: "grok",
    platformName: grokPlatform.name,
    platformIcon: grokPlatform.icon,
    platformDescription:
      "Global Grok Build CLI instructions stored in the local Grok configuration directory.",
    name: "AGENTS.md",
    description:
      "Global Grok Build CLI instructions loaded for every project.",
    group: "assistant",
  },
  "grok-app-global": {
    id: "grok-app-global",
    platformId: "grok-app",
    platformName: grokAppPlatform.name,
    platformIcon: grokAppPlatform.icon,
    platformDescription:
      "Global Grok App instructions stored in the independent mode agent-home directory.",
    name: "AGENTS.md",
    description:
      "Global Grok App instructions loaded from agent-home/AGENTS.md.",
    group: "assistant",
  },
  "goose-global": {
    id: "goose-global",
    platformId: "goose",
    platformName: goosePlatform.name,
    platformIcon: goosePlatform.icon,
    platformDescription:
      "Global Block Goose instructions stored in .goosehints inside the Goose configuration directory.",
    name: ".goosehints",
    description:
      "Global Block Goose instructions loaded from .goosehints for every session.",
    group: "assistant",
  },
  "qwen-global": {
    id: "qwen-global",
    platformId: "qwen",
    platformName: qwenPlatform.name,
    platformIcon: qwenPlatform.icon,
    platformDescription:
      "Global Qwen Code instructions stored in the Qwen user configuration directory.",
    name: "QWEN.md",
    description: "Global Qwen Code instructions loaded for every project.",
    group: "assistant",
  },
  "qwen-work-global": {
    id: "qwen-work-global",
    platformId: "qwen-work",
    platformName: qwenWorkPlatform.name,
    platformIcon: qwenWorkPlatform.icon,
    platformDescription:
      "Qwen Work CN work manual in the awareness directory; other memory files remain unmanaged.",
    name: "AGENTS.md",
    description:
      "Work manual applied when awareness mode is enabled in Qwen Work CN.",
    group: "assistant",
  },
  "kimi-global": {
    id: "kimi-global",
    platformId: "kimi",
    platformName: kimiPlatform.name,
    platformIcon: kimiPlatform.icon,
    platformDescription:
      "Global Kimi Code instructions stored in the local Kimi Code configuration directory.",
    name: "AGENTS.md",
    description:
      "Global Kimi Code instructions loaded from the local Kimi Code configuration.",
    group: "assistant",
  },
  "antigravity-global": {
    id: "antigravity-global",
    platformId: "antigravity",
    platformName: antigravityPlatform.name,
    platformIcon: antigravityPlatform.icon,
    platformDescription:
      "Shared Antigravity and Antigravity CLI global instructions stored in ~/.gemini/config/GEMINI.md (separate from Gemini CLI's ~/.gemini/GEMINI.md).",
    name: "GEMINI.md",
    description:
      "Global Antigravity and Antigravity CLI instructions loaded from ~/.gemini/config/GEMINI.md.",
    group: "assistant",
  },
  "gemini-global": {
    id: "gemini-global",
    platformId: "gemini",
    platformName: geminiPlatform.name,
    platformIcon: geminiPlatform.icon,
    platformDescription:
      "Global Gemini CLI context stored next to the managed Gemini settings directory.",
    name: "GEMINI.md",
    description:
      "Global Gemini CLI context loaded from the local Gemini configuration.",
    group: "assistant",
  },
  "opencode-global": {
    id: "opencode-global",
    platformId: "opencode",
    platformName: opencodePlatform.name,
    platformIcon: opencodePlatform.icon,
    platformDescription:
      "Global OpenCode rules stored next to the managed OpenCode skills directory.",
    name: "AGENTS.md",
    description:
      "Global OpenCode rules loaded from the local OpenCode configuration.",
    group: "tooling",
  },
  "oh-my-pi-global": {
    id: "oh-my-pi-global",
    platformId: "oh-my-pi",
    platformName: ohMyPiPlatform.name,
    platformIcon: ohMyPiPlatform.icon,
    platformDescription:
      "Global Oh My Pi rules stored in the local Oh My Pi agent directory.",
    name: "RULES.md",
    description: "Global Oh My Pi rules loaded for every project.",
    group: "assistant",
  },
  "pi-global": {
    id: "pi-global",
    platformId: "pi",
    platformName: piPlatform.name,
    platformIcon: piPlatform.icon,
    platformDescription:
      "Global Pi instructions stored in the local Pi agent directory.",
    name: "AGENTS.md",
    description: "Global Pi instructions loaded for every project.",
    group: "assistant",
  },
  "windsurf-global": {
    id: "windsurf-global",
    platformId: "windsurf",
    platformName: windsurfPlatform.name,
    platformIcon: windsurfPlatform.icon,
    platformDescription:
      "Global Devin Desktop (Windsurf) rules stored in the local Cascade memories directory.",
    name: "global_rules.md",
    description:
      "Global Devin Desktop (Windsurf) rules loaded from the local Windsurf configuration.",
    group: "tooling",
  },
  "kiro-global": {
    id: "kiro-global",
    platformId: "kiro",
    platformName: kiroPlatform.name,
    platformIcon: kiroPlatform.icon,
    platformDescription:
      "Global Kiro AGENTS.md entry stored in the user steering directory.",
    name: "AGENTS.md",
    description:
      "Global Kiro instructions loaded from the user steering directory. Other steering files remain Kiro-managed.",
    group: "assistant",
  },
  "cline-global": {
    id: "cline-global",
    platformId: "cline",
    platformName: clinePlatform.name,
    platformIcon: clinePlatform.icon,
    platformDescription:
      "Global Cline AGENTS.md entry stored in the CLI rules directory.",
    name: "AGENTS.md",
    description:
      "Global Cline instructions loaded from the CLI rules directory. Other rule files remain Cline-managed.",
    group: "tooling",
  },
  "augment-global": {
    id: "augment-global",
    platformId: "augment",
    platformName: augmentPlatform.name,
    platformIcon: augmentPlatform.icon,
    platformDescription:
      "Global Augment user guidelines stored in the documented local guidelines file.",
    name: "user-guidelines.md",
    description:
      "Global Augment user guidelines applied to Agent and Chat sessions.",
    group: "tooling",
  },
  "openclaw-global": {
    id: "openclaw-global",
    platformId: "openclaw",
    platformName: openclawPlatform.name,
    platformIcon: openclawPlatform.icon,
    platformDescription:
      "OpenClaw workspace persona and tone file injected into every session.",
    name: "SOUL.md",
    description:
      "Global OpenClaw persona rules loaded from the local workspace bootstrap directory.",
    group: "assistant",
  },
  "qclaw-global": {
    id: "qclaw-global",
    platformId: "qclaw",
    platformName: qclawPlatform.name,
    platformIcon: qclawPlatform.icon,
    platformDescription:
      "QClaw compatibility persona rules stored in its OpenClaw-style workspace directory.",
    name: "SOUL.md",
    description:
      "QClaw compatibility persona rules loaded from the local workspace bootstrap directory.",
    group: "assistant",
  },
  "hermes-global": {
    id: "hermes-global",
    platformId: "hermes",
    platformName: hermesPlatform.name,
    platformIcon: hermesPlatform.icon,
    platformDescription:
      "Global Hermes Agent persona and instructions stored in $HERMES_HOME/SOUL.md (any legacy AGENTS.md remains untouched).",
    name: "SOUL.md",
    description:
      "Global Hermes Agent persona and instruction rules loaded from SOUL.md.",
    group: "assistant",
  },
  "codebuddy-global": {
    id: "codebuddy-global",
    platformId: "codebuddy",
    platformName: codebuddyPlatform.name,
    platformIcon: codebuddyPlatform.icon,
    platformDescription:
      "Global CodeBuddy instructions stored in the local CodeBuddy configuration directory.",
    name: "CODEBUDDY.md",
    description:
      "Global CodeBuddy instructions loaded from the local CodeBuddy configuration.",
    group: "assistant",
  },
  "workbuddy-global": {
    id: "workbuddy-global",
    platformId: "workbuddy",
    platformName: workbuddyPlatform.name,
    platformIcon: workbuddyPlatform.icon,
    platformDescription:
      "Global Tencent WorkBuddy custom instructions stored in app/app-config.json (personalization.customPrompt).",
    name: "app-config.json",
    description:
      "Global Tencent WorkBuddy custom instructions synchronized to personalization.customPrompt in app/app-config.json.",
    group: "assistant",
  },
  "workbuddy-ai-global": {
    id: "workbuddy-ai-global",
    platformId: "workbuddy-ai",
    platformName: workbuddyAiPlatform.name,
    platformIcon: workbuddyAiPlatform.icon,
    platformDescription:
      "Global WorkBuddy AI custom instructions stored in app/app-config.json (personalization.customPrompt).",
    name: "app-config.json",
    description:
      "Global WorkBuddy AI custom instructions synchronized to personalization.customPrompt in app/app-config.json.",
    group: "assistant",
  },
  "qoder-global": {
    id: "qoder-global",
    platformId: "qoder",
    platformName: qoderPlatform.name,
    platformIcon: qoderPlatform.icon,
    platformDescription:
      "Global Qoder instructions stored in $QODER_CONFIG_DIR (default ~/.qoder), defaulting to AGENTS.md or settings.json context.fileName.",
    name: "AGENTS.md",
    description:
      "Global Qoder instructions loaded before every session from AGENTS.md (or the safe filename configured in settings.json context.fileName).",
    group: "assistant",
  },
  "qoder-cn-global": {
    id: "qoder-cn-global",
    platformId: "qoder-cn",
    platformName: qoderCnPlatform.name,
    platformIcon: qoderCnPlatform.icon,
    platformDescription:
      "Global Qoder CN instructions stored in $QODERCN_CONFIG_DIR (default ~/.qoder-cn), defaulting to AGENTS.md or settings.json context.fileName.",
    name: "AGENTS.md",
    description:
      "Global Qoder CN instructions loaded before every session from AGENTS.md (or the safe filename configured in settings.json context.fileName).",
    group: "assistant",
  },
  "devin-global": {
    id: "devin-global",
    platformId: "devin",
    platformName: devinPlatform.name,
    platformIcon: devinPlatform.icon,
    platformDescription:
      "Global Devin CLI instructions stored in ~/.config/devin/AGENTS.md (%APPDATA%\\devin on Windows, $XDG_CONFIG_HOME/devin on Linux; also compatible with existing AGENT.md).",
    name: "AGENTS.md",
    description:
      "Global Devin CLI rules loaded before every session from AGENTS.md (or existing non-symlink AGENT.md).",
    group: "assistant",
  },
  "droid-global": {
    id: "droid-global",
    platformId: "droid",
    platformName: droidPlatform.name,
    platformIcon: droidPlatform.icon,
    platformDescription:
      "Global Factory Droid CLI instructions stored in ~/.factory/AGENTS.md (or $FACTORY_HOME_OVERRIDE/.factory/AGENTS.md).",
    name: "AGENTS.md",
    description:
      "Global Factory Droid rules loaded from ~/.factory/AGENTS.md before project overrides.",
    group: "assistant",
  },
  "alma-global": {
    id: "alma-global",
    platformId: "alma",
    platformName: almaPlatform.name,
    platformIcon: almaPlatform.icon,
    platformDescription:
      "Profile-safe Alma instructions appended to ~/.config/alma/USER.md without touching YAML frontmatter or user profile lines.",
    name: "USER.md",
    description:
      "Global Alma user instructions managed inside a dedicated block in ~/.config/alma/USER.md while preserving owner YAML frontmatter.",
    group: "assistant",
  },
  "crush-global": {
    id: "crush-global",
    platformId: "crush",
    platformName: crushPlatform.name,
    platformIcon: crushPlatform.icon,
    platformDescription:
      "Global Charmbracelet Crush instructions stored in $XDG_CONFIG_HOME/crush/CRUSH.md (default ~/.config/crush/CRUSH.md on macOS/Linux and %USERPROFILE%\\.config\\crush\\CRUSH.md on Windows).",
    name: "CRUSH.md",
    description:
      "Global Charmbracelet Crush rules loaded from CRUSH.md in Crush's XDG config folder.",
    group: "assistant",
  },
  "minimax-code-global": {
    id: "minimax-code-global",
    platformId: "minimax-code",
    platformName: minimaxCodePlatform.name,
    platformIcon: minimaxCodePlatform.icon,
    platformDescription:
      "Global MiniMax Code instructions stored in <dataDir>/AGENTS.md ($MINIMAX_DATA_DIR, $MAVIS_DATA_DIR, MiniMax Code Desktop's moved data folder, or ~/.minimax).",
    name: "AGENTS.md",
    description:
      "Global MiniMax Code rules loaded before every conversation from AGENTS.md in MiniMax Code's data folder.",
    group: "assistant",
  },
  "vibe-global": {
    id: "vibe-global",
    platformId: "vibe",
    platformName: vibePlatform.name,
    platformIcon: vibePlatform.icon,
    platformDescription:
      "Global Mistral Vibe instructions stored in $VIBE_HOME/AGENTS.md (default ~/.vibe/AGENTS.md on macOS/Linux and %USERPROFILE%\\.vibe\\AGENTS.md on Windows).",
    name: "AGENTS.md",
    description:
      "Global Mistral Vibe instructions injected into the system prompt from AGENTS.md in Vibe's home directory.",
    group: "assistant",
  },
  "deveco-global": {
    id: "deveco-global",
    platformId: "deveco",
    platformName: devecoPlatform.name,
    platformIcon: devecoPlatform.icon,
    platformDescription:
      "Global DevEco Code instructions stored in <devecoDir>/AGENTS.md ($DEVECO_CONFIG_DIR, $XDG_CONFIG_HOME/deveco, or ~/.config/deveco).",
    name: "AGENTS.md",
    description:
      "Global DevEco Code rules loaded from AGENTS.md in DevEco Code's configuration directory.",
    group: "assistant",
  },
  "stepcode-global": {
    id: "stepcode-global",
    platformId: "stepcode",
    platformName: stepcodePlatform.name,
    platformIcon: stepcodePlatform.icon,
    platformDescription:
      "Global StepCode instructions stored in <agentDir>/AGENTS.md ($STEP_CODING_AGENT_DIR, or <configDir>/agent under $STEPCODE_CONFIG_DIR / ~/.stepcode).",
    name: "AGENTS.md",
    description:
      "Global StepCode rules loaded from AGENTS.md in StepCode's agent directory (overridden when AGENTS.override.md is present).",
    group: "assistant",
  },
  "pi-desktop-global": {
    id: "pi-desktop-global",
    platformId: "pi-desktop",
    platformName: piDesktopPlatform.name,
    platformIcon: piDesktopPlatform.icon,
    platformDescription:
      "Global PI-Desktop instructions stored in ~/.pi/agent/AGENTS.md (shared with Pi; creating AGENTS.md takes precedence over an existing ~/.pi/agent/CLAUDE.md in Pi).",
    name: "AGENTS.md",
    description:
      "Global PI-Desktop rules loaded from ~/.pi/agent/AGENTS.md before project instructions.",
    group: "assistant",
  },
  "amp-global": {
    id: "amp-global",
    platformId: "amp",
    platformName: ampPlatform.name,
    platformIcon: ampPlatform.icon,
    platformDescription:
      "Global Amp instructions stored in the local Amp configuration directory (~/.config/amp/).",
    name: "AGENTS.md",
    description:
      "Global Amp rules loaded from the local Amp configuration. Amp also checks $HOME/.config/AGENTS.md as a fallback.",
    group: "tooling",
  },
  "kilo-global": {
    id: "kilo-global",
    platformId: "kilo",
    platformName: kiloPlatform.name,
    platformIcon: kiloPlatform.icon,
    platformDescription:
      "Global Kilo Code rules stored in the local Kilo Code rules directory.",
    name: "global.md",
    description:
      "Global Kilo Code rules loaded from the local Kilo Code configuration. Kilo Code reads all .md files in ~/.kilo/rules/.",
    group: "tooling",
  },
} as const;
