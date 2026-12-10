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

it("handles deveco (DevEco Code) end-to-end across CLI agent, OpenCode-compatible deveco.json MCP, AGENTS.md Rules, and Skills", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const devecoRoot = path.join(home, ".config", "deveco");
    fs.mkdirSync(devecoRoot, { recursive: true });
    const rulePath = path.join(devecoRoot, "AGENTS.md");
    const mcpPath = path.join(devecoRoot, "deveco.json");
    fs.writeFileSync(rulePath, "# Initial DevEco CLI Rules\n", "utf8");
    fs.writeFileSync(
      mcpPath,
      `${JSON.stringify(
        {
          model: "huawei/ark-coder",
          small_model: "huawei/ark-mini",
          mcp: {
            existing_user_tool: {
              type: "local",
              command: ["python3", "user.py"],
              enabled: true,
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
          "deveco",
          "--root",
          devecoRoot,
        ])
      ).exitCode,
    ).toBe(0);

    const agentGet = await execCli([...prefix, "agent", "get", "deveco"]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.id).toBe("deveco");
    expect(agentGet.json.name).toBe("DevEco Code");
    expect(agentGet.json.paths.root).toBe(devecoRoot);
    expect(agentGet.json.paths.skills).toBe(path.join(devecoRoot, "skills"));
    expect(agentGet.json.paths.mcp).toBe(mcpPath);
    expect(agentGet.json.paths.rules).toBe(rulePath);

    // MCP create + apply + export（零明文泄露）+ import
    const secretVal = "sk-deveco-cli-secret-999";
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "deveco-ohos",
          "--command",
          "npx",
          "--args",
          "-y,@ohos/mcp-server",
          "--env",
          JSON.stringify({ OHOS_TOKEN: secretVal }),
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
          "deveco-remote",
          "--transport",
          "streamable-http",
          "--url",
          "https://remote.deveco.test/mcp",
        ])
      ).exitCode,
    ).toBe(0);

    const applied = await execCli([
      ...prefix,
      "mcp",
      "apply",
      "--preset",
      "deveco",
      "--servers",
      "deveco-ohos,deveco-remote",
    ]);
    expect(applied.exitCode, applied.joinedStderr).toBe(0);

    const diskMcp = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as {
      model: string;
      small_model: string;
      mcp: Record<string, Record<string, unknown>>;
    };
    expect(diskMcp.model).toBe("huawei/ark-coder");
    expect(diskMcp.small_model).toBe("huawei/ark-mini");
    expect(diskMcp.mcp.existing_user_tool).toBeDefined();
    expect(diskMcp.mcp["deveco-ohos"]).toMatchObject({
      type: "local",
      command: ["npx", "-y", "@ohos/mcp-server"],
      environment: { OHOS_TOKEN: secretVal },
      enabled: true,
    });
    expect(diskMcp.mcp["deveco-remote"]).toMatchObject({
      type: "remote",
      url: "https://remote.deveco.test/mcp",
      enabled: true,
    });

    const exported = await execCli([
      ...prefix,
      "mcp",
      "export",
      "--target",
      "deveco",
      "--servers",
      "deveco-ohos",
    ]);
    expect(exported.exitCode, exported.joinedStderr).toBe(0);
    expect(exported.joinedStdout).not.toContain(secretVal);
    expect(exported.joinedStdout).toContain("[REDACTED]");

    const imported = await execCli([...prefix, "mcp", "import", mcpPath]);
    expect(imported.exitCode, imported.joinedStderr).toBe(0);
    expect(
      (imported.json.imported as Array<{ name: string }>).some(
        (entry) => entry.name === "existing_user_tool",
      ),
    ).toBe(true);

    // Rules save
    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "deveco-global",
      "--content",
      "# Updated DevEco Rules via CLI\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(rulePath, "utf8")).toBe(
      "# Updated DevEco Rules via CLI\n",
    );

    // Skills import -> distribute -> scan -> undistribute
    const skillSource = path.join(root, "deveco-cli-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: deveco-cli-skill\ndescription: DevEco CLI Skill\n---\n# Hi\n",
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
          "deveco-cli-skill",
          "--platform",
          "deveco",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      fs.existsSync(
        path.join(devecoRoot, "skills", "deveco-cli-skill", "SKILL.md"),
      ),
    ).toBe(true);

    const externalSkillDir = path.join(devecoRoot, "skills", "external-deveco");
    fs.mkdirSync(externalSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(externalSkillDir, "SKILL.md"),
      "---\nname: external-deveco\ndescription: External DevEco Skill\n---\n# External\n",
      "utf8",
    );
    const scanResult = await execCli([...prefix, "skill", "scan"]);
    expect(scanResult.exitCode, scanResult.joinedStderr).toBe(0);
    expect(
      (scanResult.json as Array<{ name: string; platforms: string[] }>).some(
        (entry) =>
          entry.name === "external-deveco" &&
          entry.platforms.includes("DevEco Code"),
      ),
    ).toBe(true);

    expect(
      (
        await execCli([
          ...prefix,
          "skill",
          "undistribute",
          "deveco-cli-skill",
          "--platform",
          "deveco",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      fs.existsSync(path.join(devecoRoot, "skills", "deveco-cli-skill")),
    ).toBe(false);
  });
});

it("resolves $DEVECO_CONFIG_DIR > $XDG_CONFIG_HOME/deveco > ~/.config/deveco in CLI and falls back on invalid env paths", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const explicitDir = path.join(root, "explicit-deveco");
    const xdgDir = path.join(root, "xdg-base");
    const xdgDeveco = path.join(xdgDir, "deveco");
    const defaultDir = path.join(home, ".config", "deveco");
    const regularFile = path.join(root, "regular-file");
    fs.mkdirSync(explicitDir, { recursive: true });
    fs.mkdirSync(xdgDeveco, { recursive: true });
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(regularFile, "not-a-dir\n", "utf8");

    vi.stubEnv("DEVECO_CONFIG_DIR", explicitDir);
    vi.stubEnv("XDG_CONFIG_HOME", xdgDir);
    const explicitGet = await execCli([...prefix, "agent", "get", "deveco"]);
    expect(explicitGet.exitCode, explicitGet.joinedStderr).toBe(0);
    expect(explicitGet.json.paths.root).toBe(explicitDir);

    // DEVECO_CONFIG_DIR 指向普通文件时回退至 XDG_CONFIG_HOME/deveco
    vi.stubEnv("DEVECO_CONFIG_DIR", regularFile);
    const xdgFallbackGet = await execCli([...prefix, "agent", "get", "deveco"]);
    expect(xdgFallbackGet.exitCode, xdgFallbackGet.joinedStderr).toBe(0);
    expect(xdgFallbackGet.json.paths.root).toBe(xdgDeveco);

    // 两者均非法（POSIX ~\relative + 普通文件）时回退至 ~/.config/deveco
    if (process.platform !== "win32") {
      vi.stubEnv("DEVECO_CONFIG_DIR", "~\\relative-deveco");
      vi.stubEnv("XDG_CONFIG_HOME", regularFile);
      const defaultFallbackGet = await execCli([
        ...prefix,
        "agent",
        "get",
        "deveco",
      ]);
      expect(defaultFallbackGet.exitCode, defaultFallbackGet.joinedStderr).toBe(
        0,
      );
      expect(defaultFallbackGet.json.paths.root).toBe(defaultDir);
    }
  });
});
