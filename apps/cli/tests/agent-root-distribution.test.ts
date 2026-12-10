import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  closeDatabase,
  getMcpTargetPresets,
  resetRuntimePaths,
} from "@prompthub/core";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import {
  execCli,
  makeTempRoot,
  withDataDir,
  withTempHome,
} from "./helpers/cli-harness";

const roots: string[] = [];
afterEach(() => {
  closeDatabase();
  resetRuntimePaths();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

it("uses persisted absolute roots and MCP subpaths across the writable preset matrix", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "docs",
          "--command",
          "node",
        ])
      ).exitCode,
    ).toBe(0);
    const presets = getMcpTargetPresets(home).filter(
      (preset) => preset.id === preset.platformId,
    );
    for (const preset of presets) {
      const chosen = path.join(home, "selected", preset.id);
      const relativeRoot = path.relative(process.cwd(), chosen);
      const relativeFile = path.join("nested", path.basename(preset.path));
      const configured = await execCli([
        ...prefix,
        "agent",
        "configure",
        preset.id,
        "--root",
        relativeRoot,
        "--mcp-path",
        relativeFile,
      ]);
      expect(configured.exitCode, configured.joinedStderr).toBe(0);
      expect(configured.json.paths.root).toBe(chosen);
      closeDatabase();
      resetRuntimePaths();
      const applied = await execCli([
        ...prefix,
        "mcp",
        "apply",
        "--preset",
        preset.id,
        "--servers",
        "docs",
      ]);
      expect(applied.exitCode, `${preset.id}: ${applied.joinedStderr}`).toBe(0);
      const target = path.join(chosen, relativeFile);
      expect(applied.json.path).toBe(target);
      expect(fs.readFileSync(target, "utf8")).toContain("docs");
      expect(
        (
          await execCli([
            ...prefix,
            "mcp",
            "remove",
            "--preset",
            preset.id,
            "--servers",
            "docs",
          ])
        ).exitCode,
      ).toBe(0);
      expect(fs.readFileSync(target, "utf8")).not.toContain("docs");
      if (fs.existsSync(preset.path))
        expect(fs.readFileSync(preset.path, "utf8")).not.toContain("docs");
    }
  });
});

it.each(["cursor", "codex", "opencode", "claude", "kimi"])(
  "distributes complete Skill packages using %s Agent paths and reads the same status",
  async (id) => {
    const root = makeTempRoot(roots);
    await withTempHome(root, async (home) => {
      const prefix = withDataDir(root);
      const platform = SKILL_PLATFORMS.find((item) => item.id === id);
      expect(platform).toBeDefined();
      const chosen = path.join(home, "selected", id);
      if (platform?.rootEnvironmentVariable)
        vi.stubEnv(platform.rootEnvironmentVariable, chosen);
      else
        expect(
          (
            await execCli([
              ...prefix,
              "agent",
              "configure",
              id,
              "--root",
              chosen,
            ])
          ).exitCode,
        ).toBe(0);
      expect(
        (
          await execCli([
            ...prefix,
            "agent",
            "configure",
            id,
            "--skills-path",
            "team/packages",
          ])
        ).exitCode,
      ).toBe(0);
      const agent = await execCli([...prefix, "agent", "get", id]);
      const source = path.join(root, "writer");
      fs.mkdirSync(path.join(source, "assets"), { recursive: true });
      fs.writeFileSync(
        path.join(source, "SKILL.md"),
        "---\nname: writer\ndescription: Regression package\n---\nInstructions\n",
      );
      const bytes = Buffer.from([0, 128, 255]);
      fs.writeFileSync(path.join(source, "assets/example.bin"), bytes);
      expect(
        (await execCli([...prefix, "skill", "import", source])).exitCode,
      ).toBe(0);
      expect(
        (
          await execCli([
            ...prefix,
            "skill",
            "distribute",
            "writer",
            "--platform",
            id,
          ])
        ).exitCode,
      ).toBe(0);
      const installed = path.join(agent.json.paths.skills, "writer");
      expect(
        fs.readFileSync(path.join(installed, "assets/example.bin")),
      ).toEqual(bytes);
      closeDatabase();
      resetRuntimePaths();
      expect(
        (await execCli([...prefix, "skill", "platform-status", "writer"])).json[
          id
        ],
      ).toBe(true);
      expect(
        (
          await execCli([
            ...prefix,
            "skill",
            "undistribute",
            "writer",
            "--platform",
            id,
          ])
        ).exitCode,
      ).toBe(0);
      expect(fs.existsSync(installed)).toBe(false);
      expect(fs.readFileSync(path.join(source, "assets/example.bin"))).toEqual(
        bytes,
      );
      expect(
        (await execCli([...prefix, "skill", "platform-status", "writer"])).json[
          id
        ],
      ).toBe(false);
    });
  },
);

it("keeps qoder-cn CLI agent get and rules scan/save aligned on custom root context.fileName over env var", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const oldEnvRoot = path.join(home, "old-env-qoder-cn");
    const customNewRoot = path.join(home, "custom-new-qoder-cn");
    fs.mkdirSync(oldEnvRoot, { recursive: true });
    fs.mkdirSync(customNewRoot, { recursive: true });
    fs.writeFileSync(
      path.join(oldEnvRoot, "settings.json"),
      JSON.stringify({ context: { fileName: "OLD_ENV.md" } }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(customNewRoot, "settings.json"),
      JSON.stringify({ context: { fileName: "CUSTOM.md" } }),
      "utf8",
    );

    vi.stubEnv("QODERCN_CONFIG_DIR", oldEnvRoot);

    const configured = await execCli([
      ...prefix,
      "agent",
      "configure",
      "qoder-cn",
      "--root",
      customNewRoot,
    ]);
    expect(configured.exitCode, configured.joinedStderr).toBe(0);
    expect(configured.json.paths.root).toBe(customNewRoot);
    expect(configured.json.paths.rules).toBe(path.join(customNewRoot, "CUSTOM.md"));

    const fetched = await execCli([...prefix, "agent", "get", "qoder-cn"]);
    expect(fetched.exitCode, fetched.joinedStderr).toBe(0);
    expect(fetched.json.paths.root).toBe(customNewRoot);
    expect(fetched.json.paths.rules).toBe(path.join(customNewRoot, "CUSTOM.md"));

    const scanned = await execCli([...prefix, "rules", "scan"]);
    expect(scanned.exitCode, scanned.joinedStderr).toBe(0);
    const cnRule = (scanned.json as Array<{ id: string; targetPath: string }>).find(
      (item) => item.id === "qoder-cn-global",
    );
    expect(cnRule?.targetPath).toBe(path.join(customNewRoot, "CUSTOM.md"));

    const saved = await execCli([
      ...prefix,
      "rules",
      "save",
      "qoder-cn-global",
      "--content",
      "# CLI custom root rule\n",
    ]);
    expect(saved.exitCode, saved.joinedStderr).toBe(0);
    expect(saved.json.targetPath).toBe(path.join(customNewRoot, "CUSTOM.md"));
    expect(fs.readFileSync(path.join(customNewRoot, "CUSTOM.md"), "utf8")).toBe(
      "# CLI custom root rule\n",
    );
    expect(fs.existsSync(path.join(oldEnvRoot, "OLD_ENV.md"))).toBe(false);
    expect(fs.existsSync(path.join(oldEnvRoot, "CUSTOM.md"))).toBe(false);
  });
});

it("aligns Cline agent get configFiles and agent config read/list with validated external CLINE_MCP_SETTINGS_PATH", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const defaultMcpPath = path.join(
      home,
      ".cline",
      "data",
      "settings",
      "cline_mcp_settings.json",
    );
    const externalMcpPath = path.join(
      root,
      "external-cline",
      "cline_mcp_settings.json",
    );
    fs.mkdirSync(path.dirname(defaultMcpPath), { recursive: true });
    fs.mkdirSync(path.dirname(externalMcpPath), { recursive: true });
    fs.writeFileSync(
      defaultMcpPath,
      JSON.stringify({ mcpServers: { "old-default": { command: "old" } } }),
      "utf8",
    );
    const externalPayload = JSON.stringify({
      mcpServers: { "external-env": { command: "node", args: ["ext.js"] } },
    });
    fs.writeFileSync(externalMcpPath, externalPayload, "utf8");
    vi.stubEnv("CLINE_MCP_SETTINGS_PATH", externalMcpPath);

    const fetched = await execCli([...prefix, "agent", "get", "cline"]);
    expect(fetched.exitCode, fetched.joinedStderr).toBe(0);
    expect(fetched.json.paths.mcp).toBe(externalMcpPath);
    expect(fetched.json.paths.configFiles).toContain(externalMcpPath);
    expect(fetched.json.paths.configFiles).not.toContain(defaultMcpPath);

    const listed = await execCli([...prefix, "agent", "config", "list", "cline"]);
    expect(listed.exitCode, listed.joinedStderr).toBe(0);
    const mcpEntry = (
      listed.json as Array<{ path: string; size?: number }>
    ).find((item) => item.path === "data/settings/cline_mcp_settings.json");
    expect(mcpEntry?.size).toBe(Buffer.byteLength(externalPayload, "utf8"));

    const readByLogicalPath = await execCli([
      ...prefix,
      "agent",
      "config",
      "read",
      "cline",
      "data/settings/cline_mcp_settings.json",
    ]);
    expect(readByLogicalPath.exitCode, readByLogicalPath.joinedStderr).toBe(0);
    expect(readByLogicalPath.json.content).toContain("external-env");
    expect(readByLogicalPath.json.content).not.toContain("old-default");

    const readByExternalPath = await execCli([
      ...prefix,
      "agent",
      "config",
      "read",
      "cline",
      externalMcpPath,
    ]);
    expect(readByExternalPath.exitCode, readByExternalPath.joinedStderr).toBe(0);
    expect(readByExternalPath.json.content).toContain("external-env");
  });
});

it("handles claude-desktop as an independent CLI agent for MCP and Cowork multi-account copy-only Skills without touching claude", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const desktopRoot = path.join(home, "custom-claude-desktop");
    const accountRoot = path.join(
      desktopRoot,
      "local-agent-mode-sessions",
      "skills-plugin",
      "org-cli",
      "acct-cli",
    );
    fs.mkdirSync(accountRoot, { recursive: true });
    fs.writeFileSync(
      path.join(accountRoot, "manifest.json"),
      JSON.stringify({ lastUpdated: 1700000000000, skills: [] }),
      "utf8",
    );
    const desktopConfigPath = path.join(
      desktopRoot,
      "claude_desktop_config.json",
    );
    fs.writeFileSync(
      desktopConfigPath,
      JSON.stringify({ preferences: { theme: "dark" }, mcpServers: {} }),
      "utf8",
    );
    const claudeCodeConfigPath = path.join(home, ".claude.json");
    fs.writeFileSync(
      claudeCodeConfigPath,
      JSON.stringify({ mcpServers: { "claude-code-stay": { command: "uvx" } } }),
      "utf8",
    );

    const configured = await execCli([
      ...prefix,
      "agent",
      "configure",
      "claude-desktop",
      "--root",
      desktopRoot,
    ]);
    expect(configured.exitCode, configured.joinedStderr).toBe(0);
    expect(configured.json.paths.mcp).toBe(desktopConfigPath);
    expect(configured.json.paths.configFiles).toContain(desktopConfigPath);

    const createdMcp = await execCli([
      ...prefix,
      "mcp",
      "create",
      "--name",
      "desktop-docs",
      "--command",
      "node",
    ]);
    expect(createdMcp.exitCode, createdMcp.joinedStderr).toBe(0);

    const applied = await execCli([
      ...prefix,
      "mcp",
      "apply",
      "--preset",
      "claude-desktop",
      "--servers",
      "desktop-docs",
    ]);
    expect(applied.exitCode, applied.joinedStderr).toBe(0);
    const desktopJson = JSON.parse(
      fs.readFileSync(desktopConfigPath, "utf8"),
    ) as { preferences?: { theme?: string }; mcpServers?: Record<string, unknown> };
    expect(desktopJson.preferences).toEqual({ theme: "dark" });
    expect(Object.keys(desktopJson.mcpServers ?? {})).toContain("desktop-docs");
    expect(fs.readFileSync(claudeCodeConfigPath, "utf8")).not.toContain(
      "desktop-docs",
    );

    const skillSource = path.join(root, "cowork-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: cowork-skill\ndescription: Cowork CLI test\n---\n# Cowork\n",
      "utf8",
    );
    expect(
      (await execCli([...prefix, "skill", "import", skillSource])).exitCode,
    ).toBe(0);
    const distributed = await execCli([
      ...prefix,
      "skill",
      "distribute",
      "cowork-skill",
      "--platform",
      "claude-desktop",
    ]);
    expect(distributed.exitCode, distributed.joinedStderr).toBe(0);
    const copiedSkillDir = path.join(accountRoot, "skills", "cowork-skill");
    expect(fs.lstatSync(copiedSkillDir).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(copiedSkillDir, "SKILL.md"))).toBe(true);

    const manifestAfter = JSON.parse(
      fs.readFileSync(path.join(accountRoot, "manifest.json"), "utf8"),
    ) as { skills: Array<{ skillId: string }> };
    expect(manifestAfter.skills.map((entry) => entry.skillId)).toEqual([
      "cowork-skill",
    ]);

    const undistributed = await execCli([
      ...prefix,
      "skill",
      "undistribute",
      "cowork-skill",
      "--platform",
      "claude-desktop",
    ]);
    expect(undistributed.exitCode, undistributed.joinedStderr).toBe(0);
    expect(fs.existsSync(copiedSkillDir)).toBe(false);
  });
});

it("discovers only legitimate initialized Claude Desktop Cowork skills in default CLI skill scan", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const desktopRoot = path.join(home, "custom-claude-desktop-scan");
    const pluginBase = path.join(
      desktopRoot,
      "local-agent-mode-sessions",
      "skills-plugin",
    );
    const accountA = path.join(pluginBase, "org-1", "acct-a");
    const accountB = path.join(pluginBase, "org-1", "acct-b");
    const uninitialized = path.join(pluginBase, "org-1", "uninit");
    const corruptPlugin = path.join(pluginBase, "org-1", "corrupt-plugin");

    fs.mkdirSync(path.join(accountA, "skills", "alpha-skill"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(accountA, "manifest.json"),
      JSON.stringify({ lastUpdated: "2026-01-01T00:00:00.000Z", skills: [] }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(accountA, "skills", "alpha-skill", "SKILL.md"),
      "---\nname: alpha-skill\ndescription: Alpha Cowork\n---\n# Alpha\n",
      "utf8",
    );

    fs.mkdirSync(path.join(accountB, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(accountB, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "anthropic-skills" }),
      "utf8",
    );
    fs.mkdirSync(path.join(accountB, "skills", "beta-skill"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(accountB, "skills", "beta-skill", "SKILL.md"),
      "---\nname: beta-skill\ndescription: Beta Cowork\n---\n# Beta\n",
      "utf8",
    );

    fs.mkdirSync(path.join(uninitialized, "skills", "ghost-skill"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(uninitialized, "skills", "ghost-skill", "SKILL.md"),
      "---\nname: ghost-skill\n---\n# Ghost\n",
      "utf8",
    );

    fs.mkdirSync(path.join(corruptPlugin, ".claude-plugin"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(corruptPlugin, ".claude-plugin", "plugin.json"),
      "{broken-json",
      "utf8",
    );
    fs.mkdirSync(path.join(corruptPlugin, "skills", "corrupt-skill"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(corruptPlugin, "skills", "corrupt-skill", "SKILL.md"),
      "---\nname: corrupt-skill\n---\n# Corrupt\n",
      "utf8",
    );

    if (process.platform !== "win32") {
      const outside = path.join(root, "outside-cli-skill");
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(
        path.join(outside, "SKILL.md"),
        "---\nname: linked-skill\n---\n# Linked\n",
        "utf8",
      );
      fs.symlinkSync(outside, path.join(accountA, "skills", "linked-skill"));
    }

    const configured = await execCli([
      ...prefix,
      "agent",
      "configure",
      "claude-desktop",
      "--root",
      desktopRoot,
    ]);
    expect(configured.exitCode, configured.joinedStderr).toBe(0);

    const scanned = await execCli([...prefix, "skill", "scan"]);
    expect(scanned.exitCode, scanned.joinedStderr).toBe(0);
    const claudeDesktopSkills = (
      scanned.json as Array<{ name: string; platforms: string[] }>
    )
      .filter((entry) => entry.platforms.includes("Claude Desktop"))
      .map((entry) => entry.name)
      .sort();
    expect(claudeDesktopSkills).toEqual(["alpha-skill", "beta-skill"]);
  });
});

it("handles zed as an independent CLI agent for JSONC context_servers MCP, config reading, and no-skills safety", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const zedRoot = path.join(home, "custom-zed");
    const settingsPath = path.join(zedRoot, "settings.json");
    fs.mkdirSync(zedRoot, { recursive: true });
    fs.writeFileSync(
      settingsPath,
      "{\n" +
        "  // Keep my Zed editor comment\n" +
        '  "theme": "Ayu Dark",\n' +
        '  "context_servers": {\n' +
        '    "user-zed-srv": { "command": "uvx", "args": ["user-srv"] },\n' +
        "  },\n" +
        "}\n",
      "utf8",
    );

    const configured = await execCli([
      ...prefix,
      "agent",
      "configure",
      "zed",
      "--root",
      zedRoot,
    ]);
    expect(configured.exitCode, configured.joinedStderr).toBe(0);
    expect(configured.json.paths.mcp).toBe(settingsPath);
    expect(configured.json.paths.skills).toBe("");
    expect(configured.json.paths.configFiles).toContain(settingsPath);

    const agentGet = await execCli([...prefix, "agent", "get", "zed"]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.paths.mcp).toBe(settingsPath);
    expect(agentGet.json.paths.skills).toBe("");

    const configRead = await execCli([
      ...prefix,
      "agent",
      "config",
      "read",
      "zed",
      "settings.json",
    ]);
    expect(configRead.exitCode, configRead.joinedStderr).toBe(0);
    expect(configRead.json.content).toContain("Keep my Zed editor comment");
    expect(configRead.json.content).toContain("Ayu Dark");

    const createdMcp = await execCli([
      ...prefix,
      "mcp",
      "create",
      "--name",
      "zed-docs",
      "--command",
      "node",
    ]);
    expect(createdMcp.exitCode, createdMcp.joinedStderr).toBe(0);

    const applied = await execCli([
      ...prefix,
      "mcp",
      "apply",
      "--preset",
      "zed",
      "--servers",
      "zed-docs",
    ]);
    expect(applied.exitCode, applied.joinedStderr).toBe(0);

    const updatedSettings = fs.readFileSync(settingsPath, "utf8");
    expect(updatedSettings).toContain("// Keep my Zed editor comment");
    expect(updatedSettings).toContain('"theme": "Ayu Dark"');
    expect(updatedSettings).toContain('"user-zed-srv"');
    expect(updatedSettings).toContain('"zed-docs"');

    // 无本地 Skills 目录：CLI skill scan 不报错，skill distribute --platform zed 安全拒绝且不落盘
    const scanResult = await execCli([...prefix, "skill", "scan"]);
    expect(scanResult.exitCode, scanResult.joinedStderr).toBe(0);

    const skillSource = path.join(root, "zed-rejected-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: zed-rejected-skill\ndescription: Should not install to Zed\n---\n# Zed\n",
      "utf8",
    );
    expect(
      (await execCli([...prefix, "skill", "import", skillSource])).exitCode,
    ).toBe(0);
    const failedDist = await execCli([
      ...prefix,
      "skill",
      "distribute",
      "zed-rejected-skill",
      "--platform",
      "zed",
    ]);
    expect(failedDist.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(zedRoot, "zed-rejected-skill"))).toBe(false);
  });
});

it("handles grok-app as an independent CLI agent for TOML MCP, Rules, Skills, and config reading isolated from grok", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const grokRoot = path.join(home, ".grok");
    const grokAppRoot = path.join(home, "custom-grok-app-agent-home");
    fs.mkdirSync(grokRoot, { recursive: true });
    fs.mkdirSync(grokAppRoot, { recursive: true });

    const grokConfigPath = path.join(grokRoot, "config.toml");
    const grokRulePath = path.join(grokRoot, "AGENTS.md");
    fs.writeFileSync(grokConfigPath, '[models]\ndefault = "grok"\n', "utf8");
    fs.writeFileSync(grokRulePath, "# Grok Build Rule\n", "utf8");

    const grokAppConfigPath = path.join(grokAppRoot, "config.toml");
    const grokAppRulePath = path.join(grokAppRoot, "AGENTS.md");
    fs.writeFileSync(
      grokAppConfigPath,
      '[models]\ndefault = "grok"\n\n[model.custom]\nbase_url = "https://example.test/v1"\n',
      "utf8",
    );
    fs.writeFileSync(grokAppRulePath, "# Initial Grok App Rule\n", "utf8");

    expect(
      (
        await execCli([
          ...prefix,
          "agent",
          "configure",
          "grok-app",
          "--root",
          grokAppRoot,
        ])
      ).exitCode,
    ).toBe(0);

    const agentGet = await execCli([...prefix, "agent", "get", "grok-app"]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.id).toBe("grok-app");
    expect(agentGet.json.paths.root).toBe(grokAppRoot);
    expect(agentGet.json.paths.mcp).toBe(grokAppConfigPath);
    expect(agentGet.json.paths.rules).toBe(grokAppRulePath);
    expect(agentGet.json.paths.skills).toBe(path.join(grokAppRoot, "skills"));

    const configRead = await execCli([
      ...prefix,
      "agent",
      "config",
      "read",
      "grok-app",
      "config.toml",
    ]);
    expect(configRead.exitCode, configRead.joinedStderr).toBe(0);
    expect(configRead.json.content).toContain("[model.custom]");

    // MCP 分发到 grok-app 不影响 grok
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "grok-app-docs",
          "--command",
          "node",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "apply",
          "--preset",
          "grok-app",
          "--servers",
          "grok-app-docs",
        ])
      ).exitCode,
    ).toBe(0);
    expect(fs.readFileSync(grokAppConfigPath, "utf8")).toContain(
      "[mcp_servers.grok-app-docs]",
    );
    expect(fs.readFileSync(grokConfigPath, "utf8")).not.toContain(
      "grok-app-docs",
    );

    // Rules 写入 grok-app-global 不影响 grok-global
    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "grok-app-global",
      "--content",
      "# Saved Grok App Rule\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(grokAppRulePath, "utf8")).toBe(
      "# Saved Grok App Rule\n",
    );
    expect(fs.readFileSync(grokRulePath, "utf8")).toBe("# Grok Build Rule\n");

    // Skills 分发与卸载隔离
    const skillSource = path.join(root, "grok-app-cli-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: grok-app-cli-skill\ndescription: Grok App CLI Skill\n---\n# Hi\n",
      "utf8",
    );
    expect(
      (await execCli([...prefix, "skill", "import", skillSource])).exitCode,
    ).toBe(0);
    const distributed = await execCli([
      ...prefix,
      "skill",
      "distribute",
      "grok-app-cli-skill",
      "--platform",
      "grok-app",
    ]);
    expect(distributed.exitCode, distributed.joinedStderr).toBe(0);
    expect(
      fs.existsSync(
        path.join(grokAppRoot, "skills", "grok-app-cli-skill", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(grokRoot, "skills", "grok-app-cli-skill")),
    ).toBe(false);

    const undistributed = await execCli([
      ...prefix,
      "skill",
      "undistribute",
      "grok-app-cli-skill",
      "--platform",
      "grok-app",
    ]);
    expect(undistributed.exitCode, undistributed.joinedStderr).toBe(0);
    expect(
      fs.existsSync(path.join(grokAppRoot, "skills", "grok-app-cli-skill")),
    ).toBe(false);
  });
});

it("handles goose (Block Goose) end-to-end across CLI agent, YAML extensions MCP, .goosehints Rules, and Skills", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const gooseRoot = path.join(home, "custom-goose-config");
    fs.mkdirSync(gooseRoot, { recursive: true });

    const gooseConfigPath = path.join(gooseRoot, "config.yaml");
    const gooseHintsPath = path.join(gooseRoot, ".goosehints");
    fs.writeFileSync(
      gooseConfigPath,
      [
        "GOOSE_PROVIDER: anthropic",
        "extensions:",
        "  developer:",
        "    enabled: true",
        "    name: developer",
        "    type: builtin",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(gooseHintsPath, "# Initial Goose Hints\n", "utf8");

    expect(
      (
        await execCli([
          ...prefix,
          "agent",
          "configure",
          "goose",
          "--root",
          gooseRoot,
        ])
      ).exitCode,
    ).toBe(0);

    const agentGet = await execCli([...prefix, "agent", "get", "goose"]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.id).toBe("goose");
    expect(agentGet.json.paths.root).toBe(gooseRoot);
    expect(agentGet.json.paths.mcp).toBe(gooseConfigPath);
    expect(agentGet.json.paths.rules).toBe(gooseHintsPath);
    expect(agentGet.json.paths.skills).toBe(path.join(gooseRoot, "skills"));

    const configList = await execCli([
      ...prefix,
      "agent",
      "config",
      "list",
      "goose",
    ]);
    expect(configList.exitCode, configList.joinedStderr).toBe(0);

    const configRead = await execCli([
      ...prefix,
      "agent",
      "config",
      "read",
      "goose",
      "config.yaml",
    ]);
    expect(configRead.exitCode, configRead.joinedStderr).toBe(0);
    expect(configRead.json.content).toContain("GOOSE_PROVIDER: anthropic");

    // MCP apply 到 Goose config.yaml 保留 builtin developer 扩展
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "goose-cli-mcp",
          "--command",
          "node",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "apply",
          "--preset",
          "goose",
          "--servers",
          "goose-cli-mcp",
        ])
      ).exitCode,
    ).toBe(0);
    const updatedYaml = fs.readFileSync(gooseConfigPath, "utf8");
    expect(updatedYaml).toContain("goose-cli-mcp");
    expect(updatedYaml).toContain("cmd: node");
    expect(updatedYaml).toContain("type: builtin");

    // Rules 写入 goose-global (.goosehints)
    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "goose-global",
      "--content",
      "# Updated Goose Hints via CLI\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(gooseHintsPath, "utf8")).toBe(
      "# Updated Goose Hints via CLI\n",
    );

    // Skills 分发与卸载
    const skillSource = path.join(root, "goose-cli-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: goose-cli-skill\ndescription: Goose CLI Skill\n---\n# Hi\n",
      "utf8",
    );
    expect(
      (await execCli([...prefix, "skill", "import", skillSource])).exitCode,
    ).toBe(0);
    const distributed = await execCli([
      ...prefix,
      "skill",
      "distribute",
      "goose-cli-skill",
      "--platform",
      "goose",
    ]);
    expect(distributed.exitCode, distributed.joinedStderr).toBe(0);
    expect(
      fs.existsSync(
        path.join(gooseRoot, "skills", "goose-cli-skill", "SKILL.md"),
      ),
    ).toBe(true);

    const undistributed = await execCli([
      ...prefix,
      "skill",
      "undistribute",
      "goose-cli-skill",
      "--platform",
      "goose",
    ]);
    expect(undistributed.exitCode, undistributed.joinedStderr).toBe(0);
    expect(
      fs.existsSync(path.join(gooseRoot, "skills", "goose-cli-skill")),
    ).toBe(false);
  });
});

it("handles devin (Devin CLI) end-to-end across CLI agent, JSON mcp_config.json MCP, AGENTS.md/AGENT.md Rules, and Skills", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const devinRoot = path.join(home, "custom-devin-config");
    fs.mkdirSync(devinRoot, { recursive: true });

    const devinConfigPath = path.join(devinRoot, "config.json");
    const devinMcpPath = path.join(devinRoot, "mcp_config.json");
    const devinSingularRulePath = path.join(devinRoot, "AGENT.md");
    fs.writeFileSync(
      devinConfigPath,
      '{"agent":{"model":"swe-2"}}\n',
      "utf8",
    );
    fs.writeFileSync(
      devinMcpPath,
      `${JSON.stringify(
        {
          profile: "cli-test",
          mcpServers: {
            existing_sse: {
              url: "https://sse.example.test/devin",
              transport: "sse",
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.writeFileSync(devinSingularRulePath, "# Existing AGENT.md\n", "utf8");

    expect(
      (
        await execCli([
          ...prefix,
          "agent",
          "configure",
          "devin",
          "--root",
          devinRoot,
        ])
      ).exitCode,
    ).toBe(0);

    // 1. agent get 在仅有 AGENT.md 时自动解析指向 AGENT.md
    const agentGet = await execCli([...prefix, "agent", "get", "devin"]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.id).toBe("devin");
    expect(agentGet.json.paths.root).toBe(devinRoot);
    expect(agentGet.json.paths.mcp).toBe(devinMcpPath);
    expect(agentGet.json.paths.rules).toBe(devinSingularRulePath);
    expect(agentGet.json.paths.skills).toBe(path.join(devinRoot, "skills"));

    // 2. agent config list / read
    const configList = await execCli([
      ...prefix,
      "agent",
      "config",
      "list",
      "devin",
    ]);
    expect(configList.exitCode, configList.joinedStderr).toBe(0);

    const configRead = await execCli([
      ...prefix,
      "agent",
      "config",
      "read",
      "devin",
      "config.json",
    ]);
    expect(configRead.exitCode, configRead.joinedStderr).toBe(0);
    expect(configRead.json.content).toContain('"model":"swe-2"');

    // 3. 通用 CLI mcp import 准确识别 Devin SSE 条目
    const imported = await execCli([
      ...prefix,
      "mcp",
      "import",
      devinMcpPath,
    ]);
    expect(imported.exitCode, imported.joinedStderr).toBe(0);
    const importedGet = await execCli([
      ...prefix,
      "mcp",
      "get",
      "existing_sse",
    ]);
    expect(importedGet.exitCode, importedGet.joinedStderr).toBe(0);
    expect(importedGet.json.transport).toBe("sse");

    // 4. mcp apply 到 Devin mcp_config.json 写入 transport: "stdio" 并保留顶层 profile 与同级服务
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "devin-cli-mcp",
          "--command",
          "node",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "apply",
          "--preset",
          "devin",
          "--servers",
          "devin-cli-mcp",
        ])
      ).exitCode,
    ).toBe(0);
    const updatedMcp = JSON.parse(fs.readFileSync(devinMcpPath, "utf8")) as {
      profile: string;
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(updatedMcp.profile).toBe("cli-test");
    expect(updatedMcp.mcpServers.existing_sse).toMatchObject({
      transport: "sse",
    });
    expect(updatedMcp.mcpServers["devin-cli-mcp"]).toMatchObject({
      command: "node",
      transport: "stdio",
    });

    // 5. rules save 写回已存在的 AGENT.md
    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "devin-global",
      "--content",
      "# Updated Devin Rule via CLI\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(devinSingularRulePath, "utf8")).toBe(
      "# Updated Devin Rule via CLI\n",
    );

    // 6. Skills 分发与卸载
    const skillSource = path.join(root, "devin-cli-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: devin-cli-skill\ndescription: Devin CLI Skill\n---\n# Hi\n",
      "utf8",
    );
    expect(
      (await execCli([...prefix, "skill", "import", skillSource])).exitCode,
    ).toBe(0);
    const distributed = await execCli([
      ...prefix,
      "skill",
      "distribute",
      "devin-cli-skill",
      "--platform",
      "devin",
    ]);
    expect(distributed.exitCode, distributed.joinedStderr).toBe(0);
    expect(
      fs.existsSync(
        path.join(devinRoot, "skills", "devin-cli-skill", "SKILL.md"),
      ),
    ).toBe(true);

    const undistributed = await execCli([
      ...prefix,
      "skill",
      "undistribute",
      "devin-cli-skill",
      "--platform",
      "devin",
    ]);
    expect(undistributed.exitCode, undistributed.joinedStderr).toBe(0);
    expect(
      fs.existsSync(path.join(devinRoot, "skills", "devin-cli-skill")),
    ).toBe(false);
  });
});

it("handles droid (Factory Droid) end-to-end across CLI agent, JSON mcp.json MCP, AGENTS.md Rules, and Skills", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const droidRoot = path.join(home, "custom-factory-root");
    fs.mkdirSync(droidRoot, { recursive: true });

    const droidSettingsPath = path.join(droidRoot, "settings.json");
    const droidMcpPath = path.join(droidRoot, "mcp.json");
    const droidRulePath = path.join(droidRoot, "AGENTS.md");
    fs.writeFileSync(
      droidSettingsPath,
      '{"sessionDefaultSettings":{"model":"claude-sonnet-4-6"}}\n',
      "utf8",
    );
    fs.writeFileSync(
      droidMcpPath,
      `${JSON.stringify(
        {
          workspaceProfile: "cli-factory",
          mcpServers: {
            existing_droid_http: {
              type: "http",
              url: "https://mcp.example.test/factory",
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.writeFileSync(droidRulePath, "# Initial Droid AGENTS.md\n", "utf8");

    expect(
      (
        await execCli([
          ...prefix,
          "agent",
          "configure",
          "droid",
          "--root",
          droidRoot,
        ])
      ).exitCode,
    ).toBe(0);

    const agentGet = await execCli([...prefix, "agent", "get", "droid"]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.id).toBe("droid");
    expect(agentGet.json.paths.root).toBe(droidRoot);
    expect(agentGet.json.paths.mcp).toBe(droidMcpPath);
    expect(agentGet.json.paths.rules).toBe(droidRulePath);
    expect(agentGet.json.paths.skills).toBe(path.join(droidRoot, "skills"));

    const configList = await execCli([
      ...prefix,
      "agent",
      "config",
      "list",
      "droid",
    ]);
    expect(configList.exitCode, configList.joinedStderr).toBe(0);

    const configRead = await execCli([
      ...prefix,
      "agent",
      "config",
      "read",
      "droid",
      "settings.json",
    ]);
    expect(configRead.exitCode, configRead.joinedStderr).toBe(0);
    expect(configRead.json.content).toContain("claude-sonnet-4-6");

    // 通用 CLI mcp import 准确识别 Droid HTTP 条目
    const imported = await execCli([
      ...prefix,
      "mcp",
      "import",
      droidMcpPath,
    ]);
    expect(imported.exitCode, imported.joinedStderr).toBe(0);
    const importedGet = await execCli([
      ...prefix,
      "mcp",
      "get",
      "existing_droid_http",
    ]);
    expect(importedGet.exitCode, importedGet.joinedStderr).toBe(0);
    expect(importedGet.json.transport).toBe("streamable-http");

    // mcp apply 到 Droid mcp.json 写入 type: "stdio" 并保留顶层字段与同级服务
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "droid-cli-mcp",
          "--command",
          "node",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "apply",
          "--preset",
          "droid",
          "--servers",
          "droid-cli-mcp",
        ])
      ).exitCode,
    ).toBe(0);
    const updatedMcp = JSON.parse(fs.readFileSync(droidMcpPath, "utf8")) as {
      workspaceProfile: string;
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(updatedMcp.workspaceProfile).toBe("cli-factory");
    expect(updatedMcp.mcpServers.existing_droid_http).toMatchObject({
      type: "http",
    });
    expect(updatedMcp.mcpServers["droid-cli-mcp"]).toMatchObject({
      type: "stdio",
      command: "node",
    });

    // rules save 写入 droid-global (AGENTS.md)
    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "droid-global",
      "--content",
      "# Updated Droid Rule via CLI\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(droidRulePath, "utf8")).toBe(
      "# Updated Droid Rule via CLI\n",
    );

    // Skills 分发与卸载
    const skillSource = path.join(root, "droid-cli-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: droid-cli-skill\ndescription: Droid CLI Skill\n---\n# Hi\n",
      "utf8",
    );
    expect(
      (await execCli([...prefix, "skill", "import", skillSource])).exitCode,
    ).toBe(0);
    const distributed = await execCli([
      ...prefix,
      "skill",
      "distribute",
      "droid-cli-skill",
      "--platform",
      "droid",
    ]);
    expect(distributed.exitCode, distributed.joinedStderr).toBe(0);
    expect(
      fs.existsSync(
        path.join(droidRoot, "skills", "droid-cli-skill", "SKILL.md"),
      ),
    ).toBe(true);

    const undistributed = await execCli([
      ...prefix,
      "skill",
      "undistribute",
      "droid-cli-skill",
      "--platform",
      "droid",
    ]);
    expect(undistributed.exitCode, undistributed.joinedStderr).toBe(0);
    expect(
      fs.existsSync(path.join(droidRoot, "skills", "droid-cli-skill")),
    ).toBe(false);
  });
});

it("handles alma (Alma) end-to-end across CLI agent, fmtAlma mcp.json MCP, profile-safe USER.md Rules, and Skills", async () => {
    const root = makeTempRoot(roots);
    await withTempHome(root, async (home) => {
      const prefix = withDataDir(root);
      const almaRoot = path.join(home, ".config", "alma");
      fs.mkdirSync(almaRoot, { recursive: true });

      const almaMcpPath = path.join(almaRoot, "mcp.json");
      const almaRulePath = path.join(almaRoot, "USER.md");
      const originalProfile =
        '---\nname: "AlmaOwner"\ntelegram_id: "555666"\n---\n# Profile\n';
      fs.writeFileSync(
        almaMcpPath,
        JSON.stringify(
          {
            mcpServers: {
              existing_alma_http: {
                url: "https://existing.alma.test/mcp",
              },
            },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      fs.writeFileSync(almaRulePath, originalProfile, "utf8");

      expect(
        (
          await execCli([
            ...prefix,
            "agent",
            "configure",
            "alma",
            "--root",
            almaRoot,
          ])
        ).exitCode,
      ).toBe(0);

      const agentGet = await execCli([...prefix, "agent", "get", "alma"]);
      expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
      expect(agentGet.json.id).toBe("alma");
      expect(agentGet.json.paths.root).toBe(almaRoot);
      expect(agentGet.json.paths.mcp).toBe(almaMcpPath);
      expect(agentGet.json.paths.rules).toBe(almaRulePath);
      expect(agentGet.json.paths.skills).toBe(path.join(almaRoot, "skills"));

      const mcpImport = await execCli([
        ...prefix,
        "mcp",
        "import",
        almaMcpPath,
      ]);
      expect(mcpImport.exitCode, mcpImport.joinedStderr).toBe(0);
      const importedGet = await execCli([
        ...prefix,
        "mcp",
        "get",
        "existing_alma_http",
      ]);
      expect(importedGet.exitCode, importedGet.joinedStderr).toBe(0);
      expect(importedGet.json.transport).toBe("streamable-http");

      expect(
        (
          await execCli([
            ...prefix,
            "mcp",
            "create",
            "--name",
            "alma-cli-mcp",
            "--command",
            "node",
          ])
        ).exitCode,
      ).toBe(0);

      const mcpApply = await execCli([
        ...prefix,
        "mcp",
        "apply",
        "--preset",
        "alma",
        "--servers",
        "alma-cli-mcp",
      ]);
      expect(mcpApply.exitCode, mcpApply.joinedStderr).toBe(0);
      const updatedMcp = JSON.parse(fs.readFileSync(almaMcpPath, "utf8")) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      expect(updatedMcp.mcpServers.existing_alma_http).toMatchObject({
        url: "https://existing.alma.test/mcp",
      });
      expect(updatedMcp.mcpServers["alma-cli-mcp"]).toEqual({
        command: "node",
        args: [],
      });

      const rulesSave = await execCli([
        ...prefix,
        "rules",
        "save",
        "alma-global",
        "--content",
        "Respond concisely in Chinese.",
      ]);
      expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
      const savedUserMd = fs.readFileSync(almaRulePath, "utf8");
      expect(
        savedUserMd.startsWith(
          '---\nname: "AlmaOwner"\ntelegram_id: "555666"\n---',
        ),
      ).toBe(true);
      expect(savedUserMd).toContain("Respond concisely in Chinese.");

      const skillSource = path.join(root, "alma-cli-skill");
      fs.mkdirSync(skillSource, { recursive: true });
      fs.writeFileSync(
        path.join(skillSource, "SKILL.md"),
        "---\nname: alma-cli-skill\ndescription: Alma CLI Skill\n---\n# Hi\n",
        "utf8",
      );
      expect(
        (await execCli([...prefix, "skill", "import", skillSource])).exitCode,
      ).toBe(0);
      expect(
        (
          await execCli([
            ...prefix,
            "skill",
            "distribute",
            "alma-cli-skill",
            "--platform",
            "alma",
          ])
        ).exitCode,
      ).toBe(0);
      expect(
        fs.existsSync(
          path.join(almaRoot, "skills", "alma-cli-skill", "SKILL.md"),
        ),
      ).toBe(true);
      expect(
        (
          await execCli([
            ...prefix,
            "skill",
            "undistribute",
            "alma-cli-skill",
            "--platform",
            "alma",
          ])
        ).exitCode,
      ).toBe(0);
    expect(
      fs.existsSync(path.join(almaRoot, "skills", "alma-cli-skill")),
    ).toBe(false);
  });
});
