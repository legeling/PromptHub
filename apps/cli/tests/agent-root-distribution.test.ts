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
