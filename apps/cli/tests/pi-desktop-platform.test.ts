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

it("handles pi-desktop (PI-Desktop) end-to-end across CLI agent, directory-based servers/<id>.json MCP, shared ~/.pi/agent/AGENTS.md Rules, and Skills", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const agentsDir = path.join(home, ".agents");
    const serversDir = path.join(agentsDir, "servers");
    const piRuleDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(serversDir, { recursive: true });
    fs.mkdirSync(piRuleDir, { recursive: true });
    const rulePath = path.join(piRuleDir, "AGENTS.md");
    fs.writeFileSync(rulePath, "# Initial PI-Desktop Rules\n", "utf8");

    // 预置旁侧非托管服务文件
    const unmanagedPath = path.join(serversDir, "user_kept.json");
    fs.writeFileSync(
      unmanagedPath,
      JSON.stringify({
        id: "user_kept",
        label: "User Kept",
        transport: "stdio",
        command: "node",
      }),
      "utf8",
    );

    // 1. agent get 返回 ~/.agents 根、servers MCP 目录、skills 目录与共享 ~/.pi/agent/AGENTS.md
    const agentGet = await execCli([...prefix, "agent", "get", "pi-desktop"]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.id).toBe("pi-desktop");
    expect(agentGet.json.name).toBe("PI-Desktop");
    expect(agentGet.json.paths.root).toBe(agentsDir);
    expect(agentGet.json.paths.skills).toBe(path.join(agentsDir, "skills"));
    expect(agentGet.json.paths.mcp).toBe(serversDir);
    expect(agentGet.json.paths.rules).toBe(rulePath);
    expect(agentGet.json.paths.configFiles).toEqual([rulePath]);

    // 2. 创建 stdio、streamable-http 与 sse 服务，验证 apply 写入独立 <id>.json 且拒绝 sse
    const secretVal = "sk-pidesktop-cli-secret-999";
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "pd_stdio",
          "--command",
          "npx",
          "--args",
          "-y,@mcp/fs",
          "--env",
          JSON.stringify({ API_KEY: secretVal }),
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
          "pd_http",
          "--transport",
          "streamable-http",
          "--url",
          "https://mcp.pidesktop.test/v1",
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
          "pd_sse",
          "--transport",
          "sse",
          "--url",
          "https://mcp.pidesktop.test/sse",
        ])
      ).exitCode,
    ).toBe(0);

    const rejectedSse = await execCli([
      ...prefix,
      "mcp",
      "apply",
      "--preset",
      "pi-desktop",
      "--servers",
      "pd_sse",
    ]);
    expect(rejectedSse.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(serversDir, "pd_sse.json"))).toBe(false);

    const applyRes = await execCli([
      ...prefix,
      "mcp",
      "apply",
      "--preset",
      "pi-desktop",
      "--servers",
      "pd_stdio,pd_http",
      "--force",
    ]);
    expect(applyRes.exitCode, applyRes.joinedStderr).toBe(0);
    expect(applyRes.stdout).not.toContain(secretVal);

    expect(
      JSON.parse(
        fs.readFileSync(path.join(serversDir, "pd_stdio.json"), "utf8"),
      ),
    ).toMatchObject({
      id: "pd_stdio",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@mcp/fs"],
      env: { API_KEY: secretVal },
    });
    expect(
      JSON.parse(
        fs.readFileSync(path.join(serversDir, "pd_http.json"), "utf8"),
      ),
    ).toMatchObject({
      id: "pd_http",
      transport: "http",
      url: "https://mcp.pidesktop.test/v1",
    });
    expect(fs.existsSync(unmanagedPath)).toBe(true);

    // 3. CLI 目录导入（自动发现 user_kept）
    const importDirRes = await execCli([
      ...prefix,
      "mcp",
      "import",
      serversDir,
    ]);
    expect(importDirRes.exitCode, importDirRes.joinedStderr).toBe(0);
    expect(
      (importDirRes.json.imported as Array<{ name: string }>).some(
        (item) => item.name === "user_kept",
      ),
    ).toBe(true);

    // 4. CLI 移除仅删除目标服务文件，保留其他服务
    const removeRes = await execCli([
      ...prefix,
      "mcp",
      "remove",
      "--preset",
      "pi-desktop",
      "--servers",
      "pd_stdio",
    ]);
    expect(removeRes.exitCode, removeRes.joinedStderr).toBe(0);
    expect(fs.existsSync(path.join(serversDir, "pd_stdio.json"))).toBe(false);
    expect(fs.existsSync(path.join(serversDir, "pd_http.json"))).toBe(true);
    expect(fs.existsSync(unmanagedPath)).toBe(true);

    // 5. Rules 保存到 ~/.pi/agent/AGENTS.md
    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "pi-desktop-global",
      "--content",
      "# Updated PI-Desktop CLI Rules\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(rulePath, "utf8")).toBe(
      "# Updated PI-Desktop CLI Rules\n",
    );

    // 6. Skills 分发与卸载
    const skillSource = path.join(root, "pd-cli-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: pd-cli-skill\ndescription: PI-Desktop CLI Skill\n---\n# Hi\n",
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
          "pd-cli-skill",
          "--platform",
          "pi-desktop",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      fs.existsSync(path.join(agentsDir, "skills", "pd-cli-skill", "SKILL.md")),
    ).toBe(true);
  });
});

it("resolves $PI_DESKTOP_AGENTS_DIR > ~/.agents in CLI and rejects ~/../ traversal, POSIX ~\\, and regular files", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const customAgents = path.join(root, "custom-pi-agents");
    const regularFile = path.join(root, "plain-agents-file");
    fs.mkdirSync(customAgents, { recursive: true });
    fs.writeFileSync(regularFile, "plain\n", "utf8");

    vi.stubEnv("PI_DESKTOP_AGENTS_DIR", customAgents);
    const customGet = await execCli([...prefix, "agent", "get", "pi-desktop"]);
    expect(customGet.exitCode, customGet.joinedStderr).toBe(0);
    expect(customGet.json.paths.root).toBe(customAgents);
    expect(customGet.json.paths.mcp).toBe(path.join(customAgents, "servers"));
    expect(customGet.json.paths.skills).toBe(path.join(customAgents, "skills"));
    expect(customGet.json.paths.rules).toBe(
      path.join(home, ".pi", "agent", "AGENTS.md"),
    );

    for (const invalidEnv of [
      "~/../sibling",
      "relative/agents",
      "~\\relative-agents",
      regularFile,
    ]) {
      vi.stubEnv("PI_DESKTOP_AGENTS_DIR", invalidEnv);
      const fallback = await execCli([...prefix, "agent", "get", "pi-desktop"]);
      expect(fallback.exitCode, fallback.joinedStderr).toBe(0);
      expect(fallback.json.paths.root).toBe(path.join(home, ".agents"));
    }

    // P1 ②: agent configure pi-desktop --root <dir>（不设 --rules-path）保持 ~/.pi/agent/AGENTS.md 不劫持
    vi.stubEnv("PI_DESKTOP_AGENTS_DIR", "");
    const configuredRoot = path.join(root, "configured-pi-agents");
    fs.mkdirSync(configuredRoot, { recursive: true });
    const configRes = await execCli([
      ...prefix,
      "agent",
      "configure",
      "pi-desktop",
      "--root",
      configuredRoot,
    ]);
    expect(configRes.exitCode, configRes.joinedStderr).toBe(0);
    expect(configRes.json.paths.root).toBe(configuredRoot);
    expect(configRes.json.paths.rules).toBe(
      path.join(home, ".pi", "agent", "AGENTS.md"),
    );

    const sharedPiRulePath = path.join(home, ".pi", "agent", "AGENTS.md");
    fs.mkdirSync(path.dirname(sharedPiRulePath), { recursive: true });
    const saveAfterRootOverride = await execCli([
      ...prefix,
      "rules",
      "save",
      "pi-desktop-global",
      "--content",
      "# Root Override Keeps Shared Pi Rules\n",
    ]);
    expect(
      saveAfterRootOverride.exitCode,
      saveAfterRootOverride.joinedStderr,
    ).toBe(0);
    expect(fs.readFileSync(sharedPiRulePath, "utf8")).toBe(
      "# Root Override Keeps Shared Pi Rules\n",
    );
    expect(fs.existsSync(path.join(configuredRoot, "AGENTS.md"))).toBe(false);

    // P2 ①: CLI 导入含 description + timeoutSeconds 的 PI-Desktop JSON 并部署到空目录无损保留
    const importSourceFile = path.join(root, "docs_meta.json");
    fs.writeFileSync(
      importSourceFile,
      JSON.stringify({
        id: "docs_meta",
        label: "Docs Meta",
        description: "PI-Desktop Docs Metadata",
        transport: "http",
        url: "https://docs.pidesktop.test/mcp",
        timeoutSeconds: 45,
      }),
      "utf8",
    );
    const importRes = await execCli([
      ...prefix,
      "mcp",
      "import",
      importSourceFile,
    ]);
    expect(importRes.exitCode, importRes.joinedStderr).toBe(0);
    const applyRes = await execCli([
      ...prefix,
      "mcp",
      "apply",
      "--preset",
      "pi-desktop",
      "--servers",
      "docs_meta",
    ]);
    expect(applyRes.exitCode, applyRes.joinedStderr).toBe(0);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(configuredRoot, "servers", "docs_meta.json"),
          "utf8",
        ),
      ),
    ).toMatchObject({
      id: "docs_meta",
      description: "PI-Desktop Docs Metadata",
      timeoutSeconds: 45,
      transport: "http",
      url: "https://docs.pidesktop.test/mcp",
    });
  });
});

it("preserves literal $& in HOME across CLI agent get and rules save for pi-desktop", async () => {
  const root = makeTempRoot(roots);
  const dollarHome = path.join(root, "home$&");
  fs.mkdirSync(path.join(dollarHome, ".pi", "agent"), { recursive: true });
  vi.stubEnv("HOME", dollarHome);
  vi.stubEnv("USERPROFILE", dollarHome);
  vi.stubEnv("PI_DESKTOP_AGENTS_DIR", "");
  const prefix = withDataDir(root);
  const expectedRulePath = path.join(dollarHome, ".pi", "agent", "AGENTS.md");

  const getRes = await execCli([...prefix, "agent", "get", "pi-desktop"]);
  expect(getRes.exitCode, getRes.joinedStderr).toBe(0);
  expect(getRes.json.paths.rules).toBe(expectedRulePath);

  const saveRes = await execCli([
    ...prefix,
    "rules",
    "save",
    "pi-desktop-global",
    "--content",
    "# Dollar Home Rule\n",
  ]);
  expect(saveRes.exitCode, saveRes.joinedStderr).toBe(0);
  expect(fs.readFileSync(expectedRulePath, "utf8")).toBe(
    "# Dollar Home Rule\n",
  );
  expect(fs.existsSync(path.join(root, "home~"))).toBe(false);
});
