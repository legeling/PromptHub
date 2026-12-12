import assert from "node:assert/strict";
import test from "node:test";

import {
  AGENT_DEFINITIONS,
  getAgentDefinitionById,
} from "@prompthub/shared/constants/agent-definitions";
import {
  AGENT_PLATFORM_DEPTH_CAPABILITIES,
  getAgentPlatformCapabilityInventory,
  isAgentDepthCapabilityAvailable,
} from "@prompthub/shared/constants/agent-platform-capabilities";
import {
  SKILL_PLATFORMS,
  getPlatformById,
  getPlatformGlobalRuleTemplate,
  getPlatformRootEnvironmentVariables,
  getPlatformSearchTerms,
  getPlatformSkillsTemplate,
  joinPlatformPath,
  normalizeLegacySkillPathToRootTemplate,
  resolvePlatformSkillDistributionMode,
} from "@prompthub/shared/constants/platforms";

const expectedIds = [
  "claude",
  "claude-desktop",
  "deepseek-harness",
  "copilot",
  "cursor",
  "cherry-studio",
  "doubao",
  "windsurf",
  "kiro",
  "gemini",
  "antigravity",
  "antigravity-cli",
  "trae",
  "trae-cn",
  "trae-work",
  "trae-work-cn",
  "opencode",
  "pi",
  "oh-my-pi",
  "cline",
  "codex",
  "kimi",
  "reasonix",
  "augment",
  "zcode",
  "grok",
  "grok-app",
  "qwen",
  "qwen-work",
  "kilo",
  "amp",
  "openclaw",
  "copaw",
  "autoclaw",
  "nanoclaw",
  "qclaw",
  "qoder",
  "qoder-cn",
  "qoderwork",
  "hermes",
  "codebuddy",
  "workbuddy",
  "workbuddy-ai",
  "zed",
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
];

test("keeps every built-in identity and registration order in one definition", () => {
  assert.deepEqual(
    AGENT_DEFINITIONS.map(({ platform }) => platform.id),
    expectedIds,
  );
  assert.equal(new Set(expectedIds).size, AGENT_DEFINITIONS.length);
  assert.deepEqual(Object.keys(AGENT_PLATFORM_DEPTH_CAPABILITIES), expectedIds);
  for (const [index, definition] of AGENT_DEFINITIONS.entries()) {
    assert.equal(SKILL_PLATFORMS[index], definition.platform);
    assert.equal(getPlatformById(definition.platform.id), definition.platform);
    assert.equal(getAgentDefinitionById(definition.platform.id), definition);
  }
});

test("declares one ordered model entrypoint for each implemented provider", () => {
  for (const definition of AGENT_DEFINITIONS) {
    if (
      isAgentDepthCapabilityAvailable(definition.platform.id, "providerModel")
    ) {
      assert.ok(definition.modelConfig, definition.platform.id);
    }
    const config = definition.modelConfig;
    if (!config) continue;
    assert.ok(config.relativePaths.length > 0, definition.platform.id);
    assert.equal(
      new Set(config.relativePaths).size,
      config.relativePaths.length,
    );
    for (const relativePath of config.relativePaths) {
      assert.ok(
        !relativePath.startsWith("/") &&
          !relativePath.split("/").includes("..") &&
          !relativePath.includes("\0"),
      );
    }
  }
});

test("keeps Qwen Work CN skills separate from Qwen Code and unverified capabilities (#224)", () => {
  const platform = getPlatformById("qwen-work");
  assert.ok(platform);
  assert.equal(
    getPlatformSkillsTemplate(platform, "darwin"),
    "~/.qwenworkcn/skills",
  );
  assert.equal(
    getPlatformSkillsTemplate(platform, "linux"),
    "~/.qwenworkcn/skills",
  );
  assert.equal(
    getPlatformSkillsTemplate(platform, "win32"),
    "%USERPROFILE%\\.qwenworkcn\\skills",
  );
  assert.equal(platform.rootEnvironmentVariable, undefined);
  assert.equal(platform.mcpRelativePath, "mcp.json");
  assert.equal(platform.globalRuleFile, "awareness/main/AGENTS.md");
  assert.equal(platform.cli, undefined);
  assert.notEqual(
    platform.rootDir.darwin,
    getPlatformById("qwen")?.rootDir.darwin,
  );
  const definition = getAgentDefinitionById("qwen-work");
  assert.ok(definition);
  assert.ok(
    Object.values(definition.capabilities).every(
      (capability) => !capability.enabled,
    ),
  );
});

test("exposes Qwen Work assets without disabled implemented depth capabilities", () => {
  const definition = getAgentDefinitionById("qwen-work");
  assert.ok(definition);
  const inventory = getAgentPlatformCapabilityInventory(definition.platform);
  for (const key of ["skills", "mcp", "rules"] as const) {
    assert.equal(inventory[key].status, "partial", key);
  }
  for (const key of [
    "providerModel",
    "sessions",
    "usage",
    "appearance",
  ] as const) {
    assert.equal(definition.capabilities[key].enabled, false, key);
    assert.ok(
      ["planned", "unsupported"].includes(definition.capabilities[key].status),
      `${key} must not hide an implemented adapter behind a disabled switch`,
    );
    assert.equal(isAgentDepthCapabilityAvailable("qwen-work", key), false, key);
    assert.ok(["planned", "unsupported"].includes(inventory[key].status), key);
  }
  assert.equal(definition.platform.pluginsRelativePath, undefined);
  assert.equal(definition.modelConfig, undefined);
  assert.equal(definition.platform.cli, undefined);
});

test("calibrates WorkBuddy and WorkBuddy AI as separate builds with macOS bundle IDs and JSON rule fields", () => {
  const cn = getPlatformById("workbuddy");
  const intl = getPlatformById("workbuddy-ai");
  assert.ok(cn && intl);
  assert.equal(cn.rootEnvironmentVariable, "WORKBUDDY_CONFIG_DIR");
  assert.equal(cn.rootDir.darwin, "~/.workbuddy");
  assert.equal(cn.macBundleId, "com.tencent.workbuddy.mac");
  assert.equal(cn.globalRuleFile, "app/app-config.json");
  assert.equal(cn.globalRuleJsonField, "personalization.customPrompt");
  assert.deepEqual(cn.configFiles, [
    "mcp.json",
    "models.json",
    "app/app-config.json",
  ]);
  assert.deepEqual(cn.launchPaths?.darwin, [
    "/Applications/WorkBuddy.app",
    "~/Applications/WorkBuddy.app",
  ]);

  assert.equal(intl.rootEnvironmentVariable, undefined);
  assert.equal(intl.rootDir.darwin, "~/.workbuddy-ai");
  assert.equal(intl.macBundleId, "com.workbuddy.workbuddy-ai");
  assert.equal(intl.globalRuleFile, "app/app-config.json");
  assert.equal(intl.globalRuleJsonField, "personalization.customPrompt");
  assert.deepEqual(intl.configFiles, [
    "mcp.json",
    "models.json",
    "app/app-config.json",
  ]);
  assert.deepEqual(intl.launchPaths?.darwin, [
    "/Applications/WorkBuddy AI.app",
    "~/Applications/WorkBuddy AI.app",
  ]);

  for (const platform of [cn, intl]) {
    const inventory = getAgentPlatformCapabilityInventory(platform);
    assert.equal(inventory.skills.status, "partial");
    assert.equal(inventory.mcp.status, "partial");
    assert.equal(inventory.rules.status, "partial");
    assert.equal(inventory.launch.status, "supported");
  }
});

test("keeps path declarations and existing template consumers unchanged", () => {
  const claude = getPlatformById("claude");
  const codex = getPlatformById("codex");
  const antigravity = getPlatformById("antigravity");
  assert.ok(claude && codex && antigravity);
  assert.equal(claude.rootEnvironmentVariable, "CLAUDE_CONFIG_DIR");
  assert.equal(codex.rootEnvironmentVariable, "CODEX_HOME");
  assert.equal(claude.mcpRelativePath, "../.claude.json");
  assert.equal(codex.mcpRelativePath, "config.toml");
  assert.equal(getPlatformSkillsTemplate(codex, "darwin"), "~/.codex/skills");
  assert.equal(
    getPlatformSkillsTemplate(codex, "win32"),
    "%USERPROFILE%\\.codex\\skills",
  );
  assert.equal(
    getPlatformSkillsTemplate(antigravity, "darwin"),
    "~/.gemini/config/skills",
  );
});

test("preserves the enabled product scope independently of adapter maturity", () => {
  const enabledIds = (capability: "providerModel" | "usage"): string[] =>
    AGENT_DEFINITIONS.filter(({ platform }) =>
      isAgentDepthCapabilityAvailable(platform.id, capability),
    )
      .map(({ platform }) => platform.id)
      .sort();
  assert.deepEqual(enabledIds("providerModel"), [
    "antigravity-cli",
    "claude",
    "codex",
    "copilot",
    "gemini",
    "grok",
    "kimi",
    "opencode",
    "pi",
    "qwen",
  ]);
  assert.deepEqual(enabledIds("usage"), [
    "antigravity",
    "claude",
    "codex",
    "copilot",
    "gemini",
    "grok",
    "kimi",
  ]);

  const gemini = getAgentDefinitionById("gemini");
  assert.ok(gemini);
  assert.deepEqual(gemini.capabilities.providerModel, {
    enabled: true,
    status: "supported",
    evidence: "verified-provider-adapter",
  });
  assert.equal(gemini.capabilities.usage.enabled, true);
  assert.equal(gemini.capabilities.usage.status, "supported");
  const geminiInventory = getAgentPlatformCapabilityInventory(gemini.platform);
  assert.deepEqual(geminiInventory.providerModel, {
    status: "supported",
    evidence: "verified-provider-adapter",
  });
  assert.equal(geminiInventory.usage.status, "supported");
  assert.equal(geminiInventory.sessions.status, "supported");
  assert.equal(geminiInventory.skills.status, "partial");

  const kiro = getAgentDefinitionById("kiro");
  assert.ok(kiro);
  assert.equal(kiro.capabilities.providerModel.enabled, false);
  const kiroInventory = getAgentPlatformCapabilityInventory(kiro.platform);
  assert.deepEqual(kiroInventory.providerModel, {
    status: "unsupported",
    evidence: "outside-initial-support-scope",
  });
});

test("does not claim implementation from a switch or an unknown identity", () => {
  for (const { platform, capabilities } of AGENT_DEFINITIONS) {
    for (const [key, capability] of Object.entries(capabilities)) {
      assert.equal(
        typeof capability.enabled,
        "boolean",
        `${platform.id}.${key}`,
      );
      assert.notEqual(capability.evidence.trim(), "", `${platform.id}.${key}`);
      if (capability.enabled) {
        assert.ok(
          ["supported", "partial"].includes(capability.status),
          `${platform.id}.${key}`,
        );
      }
    }
  }
  for (const id of ["custom", "", "constructor", "toString", "__proto__"]) {
    assert.equal(getAgentDefinitionById(id), undefined);
    assert.equal(isAgentDepthCapabilityAvailable(id, "providerModel"), false);
    assert.equal(isAgentDepthCapabilityAvailable(id, "usage"), false);
  }
});

test("preserves Windows UNC leading backslashes in joinPlatformPath and normalizes legacy antigravity-cli skill paths", () => {
  assert.equal(
    joinPlatformPath(
      "\\\\server\\share\\.gemini\\antigravity-cli",
      "../config/skills",
    ),
    "\\\\server\\share\\.gemini\\config\\skills",
  );
  assert.equal(
    joinPlatformPath("\\\\server\\share\\nested", "../../../config/skills"),
    "\\\\server\\share\\config\\skills",
  );

  const antigravityCli = getPlatformById("antigravity-cli");
  assert.ok(antigravityCli);
  assert.equal(
    normalizeLegacySkillPathToRootTemplate(
      antigravityCli,
      "C:\\Users\\Alice\\.gemini\\antigravity-cli\\skills",
    ),
    "C:\\Users\\Alice\\.gemini\\antigravity-cli",
  );
  assert.equal(
    normalizeLegacySkillPathToRootTemplate(
      antigravityCli,
      "\\\\server\\share\\.gemini\\config\\skills",
    ),
    "\\\\server\\share\\.gemini\\antigravity-cli",
  );
});

test("registers Qoder and Qoder CN as independent builds with distinct env vars, CLIs, and context-driven global rules", () => {
  const qoder = getPlatformById("qoder");
  const qoderCn = getPlatformById("qoder-cn");
  assert.ok(qoder && qoderCn);

  assert.equal(qoder.name, "Qoder");
  assert.equal(qoder.rootEnvironmentVariable, "QODER_CONFIG_DIR");
  assert.deepEqual(qoder.rootDir, {
    darwin: "~/.qoder",
    win32: "%USERPROFILE%\\.qoder",
    linux: "~/.qoder",
  });
  assert.deepEqual(qoder.cli?.executableCandidates, ["qodercli"]);
  assert.equal(qoder.globalRuleFile, "AGENTS.md");
  assert.equal(qoder.globalRuleSettingsContextFile, "settings.json");

  assert.equal(qoderCn.name, "Qoder CN");
  assert.equal(qoderCn.rootEnvironmentVariable, "QODERCN_CONFIG_DIR");
  assert.deepEqual(qoderCn.rootDir, {
    darwin: "~/.qoder-cn",
    win32: "%USERPROFILE%\\.qoder-cn",
    linux: "~/.qoder-cn",
  });
  assert.deepEqual(qoderCn.cli?.executableCandidates, ["qoderclicn"]);
  assert.equal(qoderCn.globalRuleFile, "AGENTS.md");
  assert.equal(qoderCn.globalRuleSettingsContextFile, "settings.json");
  assert.equal(qoderCn.skillsRelativePath, "skills");
  assert.equal(qoderCn.mcpRelativePath, "settings.json");
  assert.equal(qoderCn.projectRuleFile, "AGENTS.md");
});

test("registers zed as an independent built-in agent with honest no-skills capabilities and native settings.json MCP", () => {
  const zed = getPlatformById("zed");
  assert.ok(zed);
  assert.equal(zed.name, "Zed");
  assert.equal(zed.rootDir.darwin, "~/.config/zed");
  assert.equal(zed.rootDir.win32, "%APPDATA%\\Zed");
  assert.equal(zed.rootDir.linux, "~/.config/zed");
  assert.equal(zed.rootEnvironmentVariable, "XDG_CONFIG_HOME");
  assert.equal(zed.rootEnvironmentSubdirectory, "zed");
  assert.deepEqual(zed.rootEnvironmentPlatforms, ["linux"]);
  assert.equal(zed.skillsRelativePath, "");
  assert.equal(zed.skillsSupported, false);
  assert.equal(zed.mcpRelativePath, "settings.json");
  assert.deepEqual(zed.configFiles, ["settings.json"]);
  assert.equal(zed.macBundleId, "dev.zed.Zed");
  assert.deepEqual(zed.cli?.executableCandidates, ["zed"]);
  assert.equal(zed.globalRuleFile, undefined);

  const inventory = getAgentPlatformCapabilityInventory(zed);
  assert.equal(inventory.skills.status, "unsupported");
  assert.equal(inventory.mcp.status, "partial");
  assert.equal(inventory.rules.status, "planned");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "unsupported");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.launch.status, "supported");
  assert.equal(inventory.maintenanceCli.status, "partial");
});

test("registers claude-desktop as an independent built-in agent with honest capabilities and copy-only Cowork skills", () => {
  const desktop = getPlatformById("claude-desktop");
  const claudeCode = getPlatformById("claude");
  assert.ok(desktop);
  assert.ok(claudeCode);

  assert.equal(desktop.name, "Claude Desktop");
  assert.equal(desktop.rootDir.darwin, "~/Library/Application Support/Claude");
  assert.equal(desktop.rootDir.win32, "%APPDATA%\\Claude");
  assert.equal(desktop.rootDir.linux, "~/.config/Claude");
  assert.equal(desktop.mcpRelativePath, "claude_desktop_config.json");
  assert.deepEqual(desktop.configFiles, ["claude_desktop_config.json"]);
  assert.equal(desktop.skillDistributionMode, "copy-only");
  assert.equal(desktop.macBundleId, "com.anthropic.claudefordesktop");
  assert.equal(desktop.globalRuleFile, undefined);
  assert.equal(desktop.projectRuleFile, undefined);

  const inventory = getAgentPlatformCapabilityInventory(desktop);
  assert.equal(inventory.mcp.status, "partial");
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.rules.status, "planned");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");

  // 确保 Claude Code 既有契约零回归
  assert.equal(claudeCode.mcpRelativePath, "../.claude.json");
  assert.equal(claudeCode.globalRuleFile, "CLAUDE.md");
});

test("registers grok-app as an independent built-in agent isolated from grok with honest capabilities", () => {
  const grokApp = getPlatformById("grok-app");
  const grokBuild = getPlatformById("grok");
  assert.ok(grokApp);
  assert.ok(grokBuild);

  assert.equal(grokApp.name, "Grok App");
  assert.equal(
    grokApp.rootDir.darwin,
    "~/Library/Application Support/com.grokapp.grok-app/agent-home",
  );
  assert.equal(
    grokApp.rootDir.win32,
    "%APPDATA%\\grokapp\\grok-app\\data\\agent-home",
  );
  assert.equal(grokApp.rootDir.linux, "~/.local/share/grok-app/agent-home");
  assert.equal(grokApp.rootEnvironmentVariable, "GROK_APP_HOME");
  assert.equal(grokApp.rootEnvironmentSubdirectory, "agent-home");
  assert.equal(grokApp.skillsRelativePath, "skills");
  assert.equal(grokApp.mcpRelativePath, "config.toml");
  assert.equal(grokApp.globalRuleFile, "AGENTS.md");
  assert.deepEqual(grokApp.configFiles, ["config.toml"]);
  assert.equal(grokApp.macBundleId, "com.grokapp.grok-app");

  const inventory = getAgentPlatformCapabilityInventory(grokApp);
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.mcp.status, "partial");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.launch.status, "supported");

  // 确保 Grok Build (~/.grok) 既有契约零回归
  assert.equal(grokBuild.rootDir.darwin, "~/.grok");
  assert.equal(grokBuild.rootEnvironmentVariable, "GROK_HOME");
  assert.equal(grokBuild.mcpRelativePath, "config.toml");
  assert.equal(grokBuild.globalRuleFile, "AGENTS.md");
});

test("registers goose (Block Goose) as an independent built-in agent with honest capabilities and XDG Linux root", () => {
  const goose = getPlatformById("goose");
  assert.ok(goose);

  assert.equal(goose.name, "Goose");
  assert.equal(goose.rootDir.darwin, "~/.config/goose");
  assert.equal(goose.rootDir.win32, "%APPDATA%\\Block\\goose\\config");
  assert.equal(goose.rootDir.linux, "~/.config/goose");
  assert.equal(goose.rootEnvironmentVariable, "XDG_CONFIG_HOME");
  assert.equal(goose.rootEnvironmentSubdirectory, "goose");
  assert.deepEqual(goose.rootEnvironmentPlatforms, ["linux"]);
  assert.equal(goose.skillsRelativePath, "skills");
  assert.equal(goose.mcpRelativePath, "config.yaml");
  assert.equal(goose.globalRuleFile, ".goosehints");
  assert.deepEqual(goose.configFiles, ["config.yaml"]);
  assert.equal(goose.macBundleId, "com.electron.goose");
  assert.deepEqual(goose.cli?.executableCandidates, ["goose"]);

  const inventory = getAgentPlatformCapabilityInventory(goose);
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.mcp.status, "partial");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.launch.status, "supported");
});

test("registers devin (Devin CLI) as an independent built-in agent with honest capabilities and XDG Linux root", () => {
  const devin = getPlatformById("devin");
  assert.ok(devin);

  assert.equal(devin.name, "Devin CLI");
  assert.equal(devin.rootDir.darwin, "~/.config/devin");
  assert.equal(devin.rootDir.win32, "%APPDATA%\\devin");
  assert.equal(devin.rootDir.linux, "~/.config/devin");
  assert.equal(devin.rootEnvironmentVariable, "XDG_CONFIG_HOME");
  assert.equal(devin.rootEnvironmentSubdirectory, "devin");
  assert.deepEqual(devin.rootEnvironmentPlatforms, ["linux"]);
  assert.equal(devin.skillsRelativePath, "skills");
  assert.equal(devin.mcpRelativePath, "mcp_config.json");
  assert.equal(devin.globalRuleFile, "AGENTS.md");
  assert.deepEqual(devin.globalRuleFallbackFiles, ["AGENT.md"]);
  assert.deepEqual(devin.configFiles, ["config.json", "mcp_config.json"]);
  assert.deepEqual(devin.cli?.executableCandidates, ["devin"]);

  const inventory = getAgentPlatformCapabilityInventory(devin);
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.mcp.status, "partial");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.maintenanceCli.status, "partial");
});

test("registers droid (Factory Droid) as an independent built-in agent with honest capabilities and FACTORY_HOME_OVERRIDE root", () => {
  const droid = getPlatformById("droid");
  assert.ok(droid);

  assert.equal(droid.name, "Droid");
  assert.equal(droid.rootDir.darwin, "~/.factory");
  assert.equal(droid.rootDir.win32, "%USERPROFILE%\\.factory");
  assert.equal(droid.rootDir.linux, "~/.factory");
  assert.equal(droid.rootEnvironmentVariable, "FACTORY_HOME_OVERRIDE");
  assert.equal(droid.rootEnvironmentSubdirectory, ".factory");
  assert.equal(droid.skillsRelativePath, "skills");
  assert.equal(droid.mcpRelativePath, "mcp.json");
  assert.equal(droid.globalRuleFile, "AGENTS.md");
  assert.deepEqual(droid.configFiles, ["settings.json", "mcp.json"]);
  assert.deepEqual(droid.cli?.executableCandidates, ["droid"]);

  const inventory = getAgentPlatformCapabilityInventory(droid);
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.mcp.status, "partial");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.maintenanceCli.status, "partial");
});

test("registers alma (Alma) as an independent built-in agent with honest capabilities and cross-platform ~/.config/alma root", () => {
  const alma = getPlatformById("alma");
  assert.ok(alma);

  assert.equal(alma.name, "Alma");
  assert.equal(alma.rootDir.darwin, "~/.config/alma");
  assert.equal(alma.rootDir.win32, "%USERPROFILE%\\.config\\alma");
  assert.equal(alma.rootDir.linux, "~/.config/alma");
  assert.equal(alma.skillsRelativePath, "skills");
  assert.equal(alma.mcpRelativePath, "mcp.json");
  assert.equal(alma.globalRuleFile, "USER.md");
  assert.deepEqual(alma.configFiles, ["mcp.json", "USER.md"]);
  assert.equal(alma.macBundleId, "com.yetone.alma");
  assert.deepEqual(alma.cli?.executableCandidates, ["alma-server"]);

  const inventory = getAgentPlatformCapabilityInventory(alma);
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.mcp.status, "partial");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.launch.status, "supported");
  assert.equal(inventory.maintenanceCli.status, "partial");
});

test("registers crush (Charmbracelet Crush) as an independent built-in agent with XDG POSIX root, Windows split CRUSH.md, and win32 copy-only skills", () => {
  const crush = getPlatformById("crush");
  assert.ok(crush);

  assert.equal(crush.name, "Crush");
  assert.equal(crush.rootDir.darwin, "~/.config/crush");
  assert.equal(crush.rootDir.win32, "%LOCALAPPDATA%\\crush");
  assert.equal(crush.rootDir.linux, "~/.config/crush");
  assert.equal(crush.rootEnvironmentVariable, "XDG_CONFIG_HOME");
  assert.equal(crush.rootEnvironmentSubdirectory, "crush");
  assert.deepEqual(crush.rootEnvironmentPlatforms, ["darwin", "linux"]);
  assert.equal(crush.skillsRelativePath, "skills");
  assert.equal(crush.mcpRelativePath, "crush.json");
  assert.equal(crush.globalRuleFile, "CRUSH.md");
  assert.equal(
    crush.globalRuleRootDirByOs?.win32,
    "%USERPROFILE%\\.config\\crush",
  );
  assert.equal(crush.globalRuleRootEnvironmentVariable, "XDG_CONFIG_HOME");
  assert.equal(crush.globalRuleRootEnvironmentSubdirectory, "crush");
  assert.equal(
    getPlatformGlobalRuleTemplate(crush, "darwin"),
    "~/.config/crush/CRUSH.md",
  );
  assert.equal(
    getPlatformGlobalRuleTemplate(crush, "win32"),
    "%USERPROFILE%\\.config\\crush\\CRUSH.md",
  );
  assert.equal(
    resolvePlatformSkillDistributionMode(crush, "win32"),
    "copy-only",
  );
  assert.equal(
    resolvePlatformSkillDistributionMode(crush, "darwin"),
    "default",
  );
  assert.equal(resolvePlatformSkillDistributionMode(crush, "linux"), "default");
  assert.deepEqual(crush.configFiles, ["crush.json", "CRUSH.md"]);
  assert.deepEqual(crush.cli?.executableCandidates, ["crush"]);

  const inventory = getAgentPlatformCapabilityInventory(crush);
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.mcp.status, "partial");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.maintenanceCli.status, "partial");
});

test("registers minimax-code (MiniMax Code) as an independent built-in agent with Skills + AGENTS.md Rules and honest mcpSupported: false", () => {
  const minimax = getPlatformById("minimax-code");
  assert.ok(minimax);

  assert.equal(minimax.name, "MiniMax Code");
  assert.equal(minimax.rootDir.darwin, "~/.minimax");
  assert.equal(minimax.rootDir.win32, "%USERPROFILE%\\.minimax");
  assert.equal(minimax.rootDir.linux, "~/.minimax");
  assert.equal(minimax.rootEnvironmentVariable, "MINIMAX_DATA_DIR");
  assert.equal(minimax.legacyRootEnvironmentVariable, "MAVIS_DATA_DIR");
  assert.equal(minimax.skillsRelativePath, "skills");
  assert.equal(minimax.skillsSupported, true);
  assert.equal(minimax.mcpSupported, false);
  assert.equal(minimax.mcpRelativePath, undefined);
  assert.equal(minimax.globalRuleFile, "AGENTS.md");
  assert.equal(minimax.projectRuleFile, "AGENTS.md");
  assert.deepEqual(minimax.configFiles, ["config.yaml", "AGENTS.md"]);
  assert.deepEqual(minimax.cli?.executableCandidates, ["mcode"]);

  const inventory = getAgentPlatformCapabilityInventory(minimax);
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.mcp.status, "unsupported");
  assert.equal(inventory.mcp.evidence, "no-user-wide-mcp-config-file");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.launch.status, "supported");
  assert.equal(inventory.maintenanceCli.status, "partial");
});

test("registers vibe (Mistral Vibe) as an independent built-in agent with Skills + AGENTS.md Rules and honest mcpSupported: false", () => {
  const vibe = getPlatformById("vibe");
  assert.ok(vibe);

  assert.equal(vibe.name, "Mistral Vibe");
  assert.equal(vibe.rootDir.darwin, "~/.vibe");
  assert.equal(vibe.rootDir.win32, "%USERPROFILE%\\.vibe");
  assert.equal(vibe.rootDir.linux, "~/.vibe");
  assert.equal(vibe.rootEnvironmentVariable, "VIBE_HOME");
  assert.equal(vibe.skillsRelativePath, "skills");
  assert.equal(vibe.skillsSupported, true);
  assert.equal(vibe.mcpSupported, false);
  assert.equal(vibe.mcpRelativePath, undefined);
  assert.equal(vibe.globalRuleFile, "AGENTS.md");
  assert.equal(vibe.projectRuleFile, "AGENTS.md");
  assert.deepEqual(vibe.configFiles, ["config.toml", "AGENTS.md"]);
  assert.deepEqual(vibe.launchPaths?.darwin, [
    "/Applications/Vibe.app",
    "~/Applications/Vibe.app",
  ]);
  assert.deepEqual(vibe.launchPaths?.win32, [
    "%LOCALAPPDATA%\\Programs\\le-chat-desktop\\Vibe.exe",
  ]);
  assert.equal(vibe.launchPaths?.linux, undefined);
  assert.deepEqual(vibe.cli?.executableCandidates, ["vibe"]);

  const inventory = getAgentPlatformCapabilityInventory(vibe);
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.mcp.status, "unsupported");
  assert.equal(inventory.mcp.evidence, "no-user-wide-mcp-config-file");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.launch.status, "supported");
  assert.equal(inventory.maintenanceCli.status, "partial");
  assert.equal(inventory.maintenanceCli.evidence, "mistral-vibe-cli");
});

test("registers deveco (DevEco Code) as an independent built-in agent with Skills + AGENTS.md Rules + OpenCode-compatible deveco.json MCP", () => {
  const deveco = getPlatformById("deveco");
  assert.ok(deveco);

  assert.equal(deveco.name, "DevEco Code");
  assert.equal(deveco.rootDir.darwin, "~/.config/deveco");
  assert.equal(deveco.rootDir.win32, "%USERPROFILE%\\.config\\deveco");
  assert.equal(deveco.rootDir.linux, "~/.config/deveco");
  assert.equal(deveco.rootEnvironmentVariable, "DEVECO_CONFIG_DIR");
  assert.equal(deveco.skillsRelativePath, "skills");
  assert.equal(deveco.skillsSupported, true);
  assert.equal(deveco.mcpRelativePath, "deveco.json");
  assert.equal(deveco.globalRuleFile, "AGENTS.md");
  assert.equal(deveco.projectRuleFile, "AGENTS.md");
  assert.deepEqual(deveco.configFiles, [
    "deveco.jsonc",
    "deveco.json",
    "config.json",
    "AGENTS.md",
  ]);
  assert.deepEqual(deveco.cli?.executableCandidates, ["deveco"]);

  const inventory = getAgentPlatformCapabilityInventory(deveco);
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.mcp.status, "partial");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.maintenanceCli.status, "partial");
  assert.equal(inventory.maintenanceCli.evidence, "deveco-code-cli");
});

test("registers stepcode (StepCode) as an independent built-in agent with <agentDir>/AGENTS.md Rules, AGENTS.override.md hint, and honest skillsSupported=false / mcpSupported=false", () => {
  const stepcode = getPlatformById("stepcode");
  assert.ok(stepcode);
  assert.equal(stepcode.id, "stepcode");
  assert.equal(stepcode.name, "StepCode");
  assert.equal(stepcode.rootDir.darwin, "~/.stepcode");
  assert.equal(stepcode.rootDir.win32, "%USERPROFILE%\\.stepcode");
  assert.equal(stepcode.rootDir.linux, "~/.stepcode");
  assert.equal(stepcode.rootEnvironmentVariable, "STEPCODE_CONFIG_DIR");
  assert.equal(stepcode.skillsRelativePath, "");
  assert.equal(stepcode.skillsSupported, false);
  assert.equal(stepcode.mcpSupported, false);
  assert.equal(stepcode.mcpRelativePath, undefined);
  assert.equal(stepcode.globalRuleFile, "agent/AGENTS.md");
  assert.equal(stepcode.globalRuleOverrideFile, "AGENTS.override.md");
  assert.equal(stepcode.projectRuleFile, "AGENTS.md");
  assert.deepEqual(stepcode.configFiles, [
    "config.toml",
    "models.json",
    "agent/AGENTS.md",
  ]);
  assert.deepEqual(stepcode.cli?.executableCandidates, ["step"]);

  const inventory = getAgentPlatformCapabilityInventory(stepcode);
  assert.equal(inventory.skills.status, "unsupported");
  assert.equal(inventory.mcp.status, "unsupported");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.configFiles.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.maintenanceCli.status, "partial");
  assert.equal(inventory.maintenanceCli.evidence, "stepcode-cli");
});

test("registers pi-desktop (PI-Desktop) as an independent built-in agent with ~/.agents root, directory-based servers/ MCP, <agentsDir>/skills, and shared ~/.pi/agent/AGENTS.md Rules", () => {
  const piDesktop = getPlatformById("pi-desktop");
  assert.ok(piDesktop);
  assert.equal(piDesktop.id, "pi-desktop");
  assert.equal(piDesktop.name, "PI-Desktop");
  assert.equal(piDesktop.rootDir.darwin, "~/.agents");
  assert.equal(piDesktop.rootDir.win32, "%USERPROFILE%\\.agents");
  assert.equal(piDesktop.rootDir.linux, "~/.agents");
  assert.equal(piDesktop.rootEnvironmentVariable, "PI_DESKTOP_AGENTS_DIR");
  assert.equal(piDesktop.skillsRelativePath, "skills");
  assert.equal(piDesktop.skillsSupported, true);
  assert.equal(piDesktop.mcpRelativePath, "servers");
  assert.equal(piDesktop.globalRuleFile, "AGENTS.md");
  assert.deepEqual(piDesktop.globalRuleRootDirByOs, {
    darwin: "~/.pi/agent",
    win32: "%USERPROFILE%\\.pi\\agent",
    linux: "~/.pi/agent",
  });
  assert.equal(piDesktop.projectRuleFile, "AGENTS.md");
  assert.deepEqual(piDesktop.configFiles, ["AGENTS.md"]);
  assert.equal(piDesktop.macBundleId, "net.aiuo.pi-desktop");
  assert.deepEqual(piDesktop.launchPaths?.darwin, [
    "/Applications/PI-Desktop.app",
    "~/Applications/PI-Desktop.app",
  ]);
  assert.deepEqual(piDesktop.launchPaths?.win32, [
    "%LOCALAPPDATA%\\Programs\\PI-Desktop\\PI-Desktop.exe",
    "%LOCALAPPDATA%\\Programs\\pi-desktop\\PI-Desktop.exe",
  ]);

  const inventory = getAgentPlatformCapabilityInventory(piDesktop);
  assert.equal(inventory.skills.status, "partial");
  assert.equal(inventory.mcp.status, "partial");
  assert.equal(inventory.rules.status, "partial");
  assert.equal(inventory.configFiles.status, "partial");
  assert.equal(inventory.providerModel.status, "unsupported");
  assert.equal(inventory.sessions.status, "planned");
  assert.equal(inventory.usage.status, "unsupported");
  assert.equal(inventory.appearance.status, "unsupported");
  assert.equal(inventory.launch.status, "supported");
});

test("preserves stable IDs and prioritizes rebranded macOS app launch paths for cursor, windsurf, and devin", () => {
  const cursor = getPlatformById("cursor");
  const windsurf = getPlatformById("windsurf");
  const devin = getPlatformById("devin");

  assert.ok(cursor);
  assert.ok(windsurf);
  assert.ok(devin);

  assert.equal(cursor.id, "cursor");
  assert.equal(cursor.name, "Grok Build (Cursor)");
  assert.equal(cursor.rootDir.darwin, "~/.cursor");
  assert.deepEqual(cursor.launchPaths?.darwin, [
    "/Applications/Grok Build.app",
    "~/Applications/Grok Build.app",
    "/Applications/Cursor.app",
    "~/Applications/Cursor.app",
  ]);

  assert.equal(windsurf.id, "windsurf");
  assert.equal(windsurf.name, "Devin Desktop (Windsurf)");
  assert.equal(windsurf.rootDir.darwin, "~/.codeium/windsurf");
  assert.deepEqual(windsurf.launchPaths?.darwin, [
    "/Applications/Devin Desktop.app",
    "~/Applications/Devin Desktop.app",
    "/Applications/Devin.app",
    "~/Applications/Devin.app",
    "/Applications/Windsurf.app",
    "~/Applications/Windsurf.app",
  ]);

  assert.equal(devin.id, "devin");
  assert.equal(devin.name, "Devin CLI");

  const grok = getPlatformById("grok");
  assert.ok(grok);
  assert.equal(grok.id, "grok");
  assert.equal(grok.name, "Grok Build CLI");
  assert.deepEqual(grok.searchAliases, ["Grok Build"]);

  assert.deepEqual(getPlatformSearchTerms("cursor"), [
    "cursor",
    "Grok Build (Cursor)",
    "Grok Build",
  ]);
  assert.deepEqual(getPlatformSearchTerms("grok"), [
    "grok",
    "Grok Build CLI",
    "Grok Build",
  ]);
  assert.deepEqual(getPlatformSearchTerms("windsurf"), [
    "windsurf",
    "Devin Desktop (Windsurf)",
    "Devin Desktop",
  ]);
  assert.deepEqual(getPlatformSearchTerms("devin"), [
    "devin",
    "Devin CLI",
  ]);
  assert.deepEqual(getPlatformSearchTerms("workspace"), []);
});

test("declares CodeBuddy root environment variable precedence WORKBUDDY_CONFIG_DIR > CODEBUDDY_CONFIG_DIR while keeping single-variable platforms compatible", () => {
  const codebuddy = getPlatformById("codebuddy");
  const workbuddy = getPlatformById("workbuddy");
  const claude = getPlatformById("claude");
  const workbuddyAi = getPlatformById("workbuddy-ai");

  assert.ok(codebuddy && workbuddy && claude && workbuddyAi);
  assert.equal(codebuddy.rootEnvironmentVariable, "CODEBUDDY_CONFIG_DIR");
  assert.deepEqual(codebuddy.rootEnvironmentVariables, [
    "WORKBUDDY_CONFIG_DIR",
    "CODEBUDDY_CONFIG_DIR",
  ]);
  assert.deepEqual(getPlatformRootEnvironmentVariables(codebuddy), [
    "WORKBUDDY_CONFIG_DIR",
    "CODEBUDDY_CONFIG_DIR",
  ]);
  assert.deepEqual(getPlatformRootEnvironmentVariables(workbuddy), [
    "WORKBUDDY_CONFIG_DIR",
  ]);
  assert.deepEqual(getPlatformRootEnvironmentVariables(claude), [
    "CLAUDE_CONFIG_DIR",
  ]);
  assert.deepEqual(getPlatformRootEnvironmentVariables(workbuddyAi), []);

  assert.deepEqual(
    getPlatformRootEnvironmentVariables({
      rootEnvironmentVariable: "FALLBACK_VAR",
      rootEnvironmentVariables: ["  PRIMARY_VAR  ", "", "PRIMARY_VAR"],
    }),
    ["PRIMARY_VAR", "FALLBACK_VAR"],
  );
});
