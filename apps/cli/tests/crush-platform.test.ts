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

it("handles crush (Charmbracelet Crush) end-to-end across CLI agent, fmtCrush crush.json MCP, CRUSH.md Rules, and Skills", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const crushRoot = path.join(home, ".config", "crush");
    fs.mkdirSync(crushRoot, { recursive: true });

    const crushMcpPath = path.join(crushRoot, "crush.json");
    const crushRulePath = path.join(crushRoot, "CRUSH.md");
    fs.writeFileSync(
      crushMcpPath,
      `${JSON.stringify(
        {
          $schema: "https://charm.land/crush.json",
          providers: {
            anthropic: { api_key: "${ANTHROPIC_API_KEY}" },
          },
          mcp: {
            existing_crush_http: {
              type: "http",
              url: "https://existing.crush.test/mcp",
              timeout: 25,
              disabled_tools: ["write_disk"],
            },
            dual_crush_prefers_url: {
              type: "http",
              url: "https://dual.crush.test/mcp",
              command: "npx",
              args: ["-y", "@legacy/ignored"],
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.writeFileSync(crushRulePath, "# Initial Crush Rules\n", "utf8");

    expect(
      (
        await execCli([
          ...prefix,
          "agent",
          "configure",
          "crush",
          "--root",
          crushRoot,
        ])
      ).exitCode,
    ).toBe(0);

    const agentGet = await execCli([...prefix, "agent", "get", "crush"]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.id).toBe("crush");
    expect(agentGet.json.paths.root).toBe(crushRoot);
    expect(agentGet.json.paths.mcp).toBe(crushMcpPath);
    expect(agentGet.json.paths.rules).toBe(crushRulePath);
    expect(agentGet.json.paths.skills).toBe(path.join(crushRoot, "skills"));

    const mcpImport = await execCli([...prefix, "mcp", "import", crushMcpPath]);
    expect(mcpImport.exitCode, mcpImport.joinedStderr).toBe(0);

    const httpGet = await execCli([
      ...prefix,
      "mcp",
      "get",
      "existing_crush_http",
    ]);
    expect(httpGet.exitCode, httpGet.joinedStderr).toBe(0);
    expect(httpGet.json.transport).toBe("streamable-http");
    expect(httpGet.json.startupTimeoutSec).toBe(25);
    expect(httpGet.json.disabledTools).toEqual(["write_disk"]);

    const dualGet = await execCli([
      ...prefix,
      "mcp",
      "get",
      "dual_crush_prefers_url",
    ]);
    expect(dualGet.exitCode, dualGet.joinedStderr).toBe(0);
    expect(dualGet.json.transport).toBe("streamable-http");
    expect(dualGet.json.url).toBe("https://dual.crush.test/mcp");
    expect(dualGet.json.command).toBeUndefined();

    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "crush-cli-mcp",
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
      "crush",
      "--servers",
      "crush-cli-mcp",
    ]);
    expect(mcpApply.exitCode, mcpApply.joinedStderr).toBe(0);

    const updatedDoc = JSON.parse(fs.readFileSync(crushMcpPath, "utf8")) as {
      $schema: string;
      providers: Record<string, unknown>;
      mcp: Record<string, Record<string, unknown>>;
    };
    expect(updatedDoc.$schema).toBe("https://charm.land/crush.json");
    expect(updatedDoc.providers.anthropic).toBeDefined();
    expect(updatedDoc.mcp.existing_crush_http).toMatchObject({
      type: "http",
      url: "https://existing.crush.test/mcp",
    });
    expect(updatedDoc.mcp["crush-cli-mcp"]).toEqual({
      type: "stdio",
      command: "node",
      args: [],
    });

    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "crush-global",
      "--content",
      "# Updated Crush Rules via CLI\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(crushRulePath, "utf8")).toBe(
      "# Updated Crush Rules via CLI\n",
    );

    const skillSource = path.join(root, "crush-cli-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: crush-cli-skill\ndescription: Crush CLI Skill\n---\n# Hi\n",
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
          "crush-cli-skill",
          "--platform",
          "crush",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      fs.existsSync(
        path.join(crushRoot, "skills", "crush-cli-skill", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      (
        await execCli([
          ...prefix,
          "skill",
          "undistribute",
          "crush-cli-skill",
          "--platform",
          "crush",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      fs.existsSync(path.join(crushRoot, "skills", "crush-cli-skill")),
    ).toBe(false);
  });
});

it("applies Crush url-over-command precedence when CLI imports from a custom configured root with non-default filename", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const customRoot = path.join(home, "custom-charm-dir");
    fs.mkdirSync(customRoot, { recursive: true });
    const customConfig = path.join(customRoot, "crush.json");
    fs.writeFileSync(
      customConfig,
      `${JSON.stringify(
        {
          mcp: {
            custom_crush_sse: {
              type: "sse",
              url: "https://custom.crush.test/sse",
              command: "npx",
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
          "crush",
          "--root",
          customRoot,
        ])
      ).exitCode,
    ).toBe(0);

    const imported = await execCli([
      ...prefix,
      "mcp",
      "import",
      customConfig,
    ]);
    expect(imported.exitCode, imported.joinedStderr).toBe(0);

    const serverGet = await execCli([
      ...prefix,
      "mcp",
      "get",
      "custom_crush_sse",
    ]);
    expect(serverGet.exitCode, serverGet.joinedStderr).toBe(0);
    expect(serverGet.json.transport).toBe("sse");
    expect(serverGet.json.url).toBe("https://custom.crush.test/sse");
    expect(serverGet.json.command).toBeUndefined();

    // 任意非 crush.json 命名的 Crush JSON 文件导入也保持 url 优先、timeout 与 disabled_tools 一致
    const renamedCrushExport = path.join(root, "exported-snippet.json");
    fs.writeFileSync(
      renamedCrushExport,
      `${JSON.stringify(
        {
          $schema: "https://charm.land/crush.json",
          mcp: {
            renamed_crush_http: {
              type: "http",
              url: "https://renamed.crush.test/mcp",
              command: "npx",
              args: ["-y", "@legacy/should-not-win"],
              timeout: 30,
              disabled_tools: ["dangerous_op"],
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const renamedImport = await execCli([
      ...prefix,
      "mcp",
      "import",
      renamedCrushExport,
    ]);
    expect(renamedImport.exitCode, renamedImport.joinedStderr).toBe(0);

    const renamedGet = await execCli([
      ...prefix,
      "mcp",
      "get",
      "renamed_crush_http",
    ]);
    expect(renamedGet.exitCode, renamedGet.joinedStderr).toBe(0);
    expect(renamedGet.json.transport).toBe("streamable-http");
    expect(renamedGet.json.url).toBe("https://renamed.crush.test/mcp");
    expect(renamedGet.json.command).toBeUndefined();
    expect(renamedGet.json.startupTimeoutSec).toBe(30);
    expect(renamedGet.json.disabledTools).toEqual(["dangerous_op"]);
  });
});
