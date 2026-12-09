import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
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
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

it("uses the persisted Agent root for CLI MCP preset apply and removal", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const selected = path.join(home, "selected-cursor");
    const prefix = withDataDir(root);
    expect(
      (
        await execCli([
          ...prefix,
          "agent",
          "configure",
          "cursor",
          "--root",
          selected,
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "fixture",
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
          "cursor",
          "--servers",
          "fixture",
        ])
      ).exitCode,
    ).toBe(0);
    const file = path.join(selected, "mcp.json");
    expect(
      JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.fixture.command,
    ).toBe("node");
    expect(fs.existsSync(path.join(home, ".cursor", "mcp.json"))).toBe(false);
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "remove",
          "--preset",
          "cursor",
          "--servers",
          "fixture",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.fixture,
    ).toBeUndefined();
  });
});

it("maps malformed UTF-8 target files consistently to INVALID_TARGET_CONFIG (exit 2) across mcp import, apply, and remove", async () => {
  const root = makeTempRoot(roots);
  const prefix = withDataDir(root);

  const createRes = await execCli([
    ...prefix,
    "mcp",
    "create",
    "--name",
    "fixture",
    "--command",
    "node",
  ]);
  expect(createRes.exitCode).toBe(0);

  const badTargetPath = path.join(root, "malformed-trae-mcp.json");
  const badBytes = Buffer.concat([
    Buffer.from('{\n  // invalid byte: ', "utf8"),
    Buffer.from([0xff]),
    Buffer.from('\n  "mcpServers": {}\n}\n', "utf8"),
  ]);
  fs.writeFileSync(badTargetPath, badBytes);

  const importRes = await execCli([...prefix, "mcp", "import", badTargetPath]);
  expect(importRes.exitCode).toBe(2);
  expect(importRes.errorJson.error.code).toBe("INVALID_TARGET_CONFIG");

  const applyRes = await execCli([
    ...prefix,
    "mcp",
    "apply",
    "--target",
    "trae",
    "--path",
    badTargetPath,
    "--servers",
    "fixture",
  ]);
  expect(applyRes.exitCode).toBe(2);
  expect(applyRes.errorJson.error.code).toBe("INVALID_TARGET_CONFIG");

  const removeRes = await execCli([
    ...prefix,
    "mcp",
    "remove",
    "--target",
    "trae",
    "--path",
    badTargetPath,
    "--servers",
    "fixture",
  ]);
  expect(removeRes.exitCode).toBe(2);
  expect(removeRes.errorJson.error.code).toBe("INVALID_TARGET_CONFIG");

  expect(fs.readFileSync(badTargetPath)).toEqual(badBytes);
});

it("imports both legacy nested command.path and modern flat Zed context_servers entries via CLI mcp import", async () => {
  const root = makeTempRoot(roots);
  const prefix = withDataDir(root);
  const zedSettingsPath = path.join(root, "zed-settings.json");
  fs.writeFileSync(
    zedSettingsPath,
    [
      "{",
      "  // Zed settings with both legacy and modern context_servers shapes",
      '  "context_servers": {',
      '    "zed-legacy": {',
      '      "source": "custom",',
      '      "command": {',
      '        "path": "npx",',
      '        "args": ["-y", "@acme/legacy-mcp"],',
      '        "env": { "LEGACY_FLAG": "1" },',
      "      },",
      "    },",
      '    "zed-modern": {',
      '      "command": "node",',
      '      "args": ["server.js"],',
      '      "env": { "MODERN_FLAG": "2" },',
      "    },",
      "  },",
      "}",
    ].join("\n"),
    "utf8",
  );

  const importRes = await execCli([...prefix, "mcp", "import", zedSettingsPath]);
  expect(importRes.exitCode).toBe(0);

  const listRes = await execCli([...prefix, "mcp", "list"]);
  expect(listRes.exitCode).toBe(0);
  const listed = listRes.json as Array<{
    name: string;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
  }>;
  expect(listed.map((item) => item.name).sort()).toEqual([
    "zed-legacy",
    "zed-modern",
  ]);
  const legacyServer = listed.find((item) => item.name === "zed-legacy");
  const modernServer = listed.find((item) => item.name === "zed-modern");
  expect(legacyServer?.command).toBe("npx");
  expect(legacyServer?.args).toEqual(["-y", "@acme/legacy-mcp"]);
  expect(modernServer?.command).toBe("node");
  expect(modernServer?.args).toEqual(["server.js"]);
});
