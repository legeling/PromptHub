import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { closeDatabase, resetRuntimePaths } from "@prompthub/core";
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
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("handles vibe (Mistral Vibe) end-to-end across CLI agent, AGENTS.md Rules, and Skills while rejecting --mcp-path and MCP presets", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const vibeRoot = path.join(home, ".vibe");
    fs.mkdirSync(vibeRoot, { recursive: true });
    const rulePath = path.join(vibeRoot, "AGENTS.md");
    fs.writeFileSync(rulePath, "# Initial Vibe CLI Rules\n", "utf8");
    fs.writeFileSync(
      path.join(vibeRoot, "config.toml"),
      'active_model = "devstral-2"\n',
      "utf8",
    );

    expect(
      (
        await execCli([
          ...prefix,
          "agent",
          "configure",
          "vibe",
          "--root",
          vibeRoot,
        ])
      ).exitCode,
    ).toBe(0);

    const rejectedMcpOverride = await execCli([
      ...prefix,
      "agent",
      "configure",
      "vibe",
      "--mcp-path",
      "custom-mcp.json",
    ]);
    expect(rejectedMcpOverride.exitCode).toBe(2);
    expect(rejectedMcpOverride.joinedStderr).toContain(
      "UNSUPPORTED_AGENT_OPTION",
    );

    const agentGet = await execCli([...prefix, "agent", "get", "vibe"]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.id).toBe("vibe");
    expect(agentGet.json.name).toBe("Mistral Vibe");
    expect(agentGet.json.paths.root).toBe(vibeRoot);
    expect(agentGet.json.paths.skills).toBe(path.join(vibeRoot, "skills"));
    expect(agentGet.json.paths.rules).toBe(rulePath);
    expect(agentGet.json.paths.mcp).toBeUndefined();
    expect(agentGet.json.paths.configFiles).toEqual([
      path.join(vibeRoot, "config.toml"),
      rulePath,
    ]);

    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "sample-vibe-mcp",
          "--command",
          "node",
        ])
      ).exitCode,
    ).toBe(0);
    const rejectedApply = await execCli([
      ...prefix,
      "mcp",
      "apply",
      "--preset",
      "vibe",
      "--servers",
      "sample-vibe-mcp",
    ]);
    expect(rejectedApply.exitCode).not.toBe(0);

    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "vibe-global",
      "--content",
      "# Updated Vibe Rules via CLI\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(rulePath, "utf8")).toBe(
      "# Updated Vibe Rules via CLI\n",
    );

    const skillSource = path.join(root, "vibe-cli-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: vibe-cli-skill\ndescription: Mistral Vibe CLI Skill\n---\n# Hi\n",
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
          "vibe-cli-skill",
          "--platform",
          "vibe",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      fs.existsSync(path.join(vibeRoot, "skills", "vibe-cli-skill", "SKILL.md")),
    ).toBe(true);

    const externalSkillDir = path.join(vibeRoot, "skills", "external-vibe-skill");
    fs.mkdirSync(externalSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(externalSkillDir, "SKILL.md"),
      "---\nname: external-vibe-skill\ndescription: External Vibe Skill\n---\n# External\n",
      "utf8",
    );
    const scanResult = await execCli([...prefix, "skill", "scan"]);
    expect(scanResult.exitCode, scanResult.joinedStderr).toBe(0);
    expect(
      (scanResult.json as Array<{ name: string; platforms: string[] }>).some(
        (entry) =>
          entry.name === "external-vibe-skill" &&
          entry.platforms.includes("Mistral Vibe"),
      ),
    ).toBe(true);

    expect(
      (
        await execCli([
          ...prefix,
          "skill",
          "undistribute",
          "vibe-cli-skill",
          "--platform",
          "vibe",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      fs.existsSync(path.join(vibeRoot, "skills", "vibe-cli-skill")),
    ).toBe(false);
    expect(fs.existsSync(path.join(externalSkillDir, "SKILL.md"))).toBe(true);
  });
});

it("resolves valid $VIBE_HOME and falls back cleanly to ~/.vibe when $VIBE_HOME uses POSIX backslash-tilde, regular file, or symlink", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const customVibeHome = path.join(root, "custom-vibe-home");
    const defaultVibeHome = path.join(home, ".vibe");
    const regularFile = path.join(root, "vibe-regular-file");
    fs.mkdirSync(customVibeHome, { recursive: true });
    fs.mkdirSync(defaultVibeHome, { recursive: true });
    fs.writeFileSync(regularFile, "not-a-directory\n", "utf8");
    fs.writeFileSync(
      path.join(customVibeHome, "AGENTS.md"),
      "# Custom VIBE_HOME\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(defaultVibeHome, "AGENTS.md"),
      "# Default VIBE_HOME\n",
      "utf8",
    );

    // 1. 合法 $VIBE_HOME 生效
    vi.stubEnv("VIBE_HOME", customVibeHome);
    const validGet = await execCli([...prefix, "agent", "get", "vibe"]);
    expect(validGet.exitCode, validGet.joinedStderr).toBe(0);
    expect(validGet.json.paths.root).toBe(customVibeHome);
    expect(validGet.json.paths.rules).toBe(
      path.join(customVibeHome, "AGENTS.md"),
    );

    // 2. POSIX 下 ~\relative 必须拒绝并回退 ~/.vibe
    if (process.platform !== "win32") {
      vi.stubEnv("VIBE_HOME", "~\\relative-vibe");
      const backslashGet = await execCli([...prefix, "agent", "get", "vibe"]);
      expect(backslashGet.exitCode, backslashGet.joinedStderr).toBe(0);
      expect(backslashGet.json.paths.root).toBe(defaultVibeHome);
    }

    // 3. $VIBE_HOME 指向普通文件时必须回退 ~/.vibe，且 rules save 成功落盘默认目录不损该文件
    vi.stubEnv("VIBE_HOME", regularFile);
    const fileFallbackGet = await execCli([...prefix, "agent", "get", "vibe"]);
    expect(fileFallbackGet.exitCode, fileFallbackGet.joinedStderr).toBe(0);
    expect(fileFallbackGet.json.paths.root).toBe(defaultVibeHome);

    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "vibe-global",
      "--content",
      "# Saved After Regular File Fallback\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(path.join(defaultVibeHome, "AGENTS.md"), "utf8")).toBe(
      "# Saved After Regular File Fallback\n",
    );
    expect(fs.readFileSync(regularFile, "utf8")).toBe("not-a-directory\n");

    // 4. 软链 $VIBE_HOME 拒绝并回退 ~/.vibe
    if (process.platform !== "win32") {
      const symlinkVibeHome = path.join(root, "symlink-vibe-home");
      fs.symlinkSync(customVibeHome, symlinkVibeHome);
      vi.stubEnv("VIBE_HOME", symlinkVibeHome);
      const symlinkGet = await execCli([...prefix, "agent", "get", "vibe"]);
      expect(symlinkGet.exitCode, symlinkGet.joinedStderr).toBe(0);
      expect(symlinkGet.json.paths.root).toBe(defaultVibeHome);
    }
  });
});
