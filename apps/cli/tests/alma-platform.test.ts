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
      `${JSON.stringify(
        {
          mcpServers: {
            existing_alma_http: {
              url: "https://existing.alma.test/mcp",
            },
            dual_alma_prefers_url: {
              url: "https://dual.alma.test/mcp",
              command: "npx",
              args: ["-y", "@legacy/unused"],
            },
          },
        },
        null,
        2,
      )}\n`,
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

    const mcpImport = await execCli([...prefix, "mcp", "import", almaMcpPath]);
    expect(mcpImport.exitCode, mcpImport.joinedStderr).toBe(0);
    const importedGet = await execCli([
      ...prefix,
      "mcp",
      "get",
      "existing_alma_http",
    ]);
    expect(importedGet.exitCode, importedGet.joinedStderr).toBe(0);
    expect(importedGet.json.transport).toBe("streamable-http");

    const dualImportedGet = await execCli([
      ...prefix,
      "mcp",
      "get",
      "dual_alma_prefers_url",
    ]);
    expect(dualImportedGet.exitCode, dualImportedGet.joinedStderr).toBe(0);
    expect(dualImportedGet.json.transport).toBe("streamable-http");
    expect(dualImportedGet.json.url).toBe("https://dual.alma.test/mcp");
    expect(dualImportedGet.json.command).toBeUndefined();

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

it("applies Alma url-over-command precedence when CLI imports mcp.json from a custom non-alma-named root", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const customRoot = path.join(home, "custom-workspace-root");
    fs.mkdirSync(customRoot, { recursive: true });
    const customMcpPath = path.join(customRoot, "mcp.json");
    fs.writeFileSync(
      customMcpPath,
      `${JSON.stringify(
        {
          mcpServers: {
            custom_root_dual: {
              url: "https://custom.alma.test/sse",
              transport: "sse",
              command: "npx",
              args: ["-y", "@ignored/stdio"],
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    expect(
      (
        await execCli([
          ...prefix,
          "agent",
          "configure",
          "alma",
          "--root",
          customRoot,
        ])
      ).exitCode,
    ).toBe(0);

    const imported = await execCli([
      ...prefix,
      "mcp",
      "import",
      customMcpPath,
    ]);
    expect(imported.exitCode, imported.joinedStderr).toBe(0);

    const serverGet = await execCli([
      ...prefix,
      "mcp",
      "get",
      "custom_root_dual",
    ]);
    expect(serverGet.exitCode, serverGet.joinedStderr).toBe(0);
    expect(serverGet.json.transport).toBe("sse");
    expect(serverGet.json.url).toBe("https://custom.alma.test/sse");
    expect(serverGet.json.command).toBeUndefined();
  });
});
