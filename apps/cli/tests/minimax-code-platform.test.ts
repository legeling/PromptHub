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

it("handles minimax-code (MiniMax Code) end-to-end across CLI agent, AGENTS.md Rules, and Skills without fabricating MCP presets", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const minimaxRoot = path.join(home, ".minimax");
    fs.mkdirSync(minimaxRoot, { recursive: true });
    const rulePath = path.join(minimaxRoot, "AGENTS.md");
    fs.writeFileSync(rulePath, "# Initial MiniMax CLI Rules\n", "utf8");
    fs.writeFileSync(
      path.join(minimaxRoot, "config.yaml"),
      "defaultModel: minimax/MiniMax-M1\n",
      "utf8",
    );

    expect(
      (
        await execCli([
          ...prefix,
          "agent",
          "configure",
          "minimax-code",
          "--root",
          minimaxRoot,
        ])
      ).exitCode,
    ).toBe(0);

    const agentGet = await execCli([
      ...prefix,
      "agent",
      "get",
      "minimax-code",
    ]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.id).toBe("minimax-code");
    expect(agentGet.json.paths.root).toBe(minimaxRoot);
    expect(agentGet.json.paths.skills).toBe(path.join(minimaxRoot, "skills"));
    expect(agentGet.json.paths.rules).toBe(rulePath);
    expect(agentGet.json.paths.mcp).toBeUndefined();
    expect(agentGet.json.paths.configFiles).toEqual([
      path.join(minimaxRoot, "config.yaml"),
      rulePath,
    ]);

    // 确认 CLI mcp apply --preset minimax-code 拒绝未知预设，绝不伪造 MCP 目标
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "sample-mcp",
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
      "minimax-code",
      "--servers",
      "sample-mcp",
    ]);
    expect(rejectedApply.exitCode).not.toBe(0);

    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "minimax-code-global",
      "--content",
      "# Updated MiniMax Rules via CLI\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(rulePath, "utf8")).toBe(
      "# Updated MiniMax Rules via CLI\n",
    );

    const skillSource = path.join(root, "minimax-cli-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: minimax-cli-skill\ndescription: MiniMax CLI Skill\n---\n# Hi\n",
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
          "minimax-cli-skill",
          "--platform",
          "minimax-code",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      fs.existsSync(
        path.join(minimaxRoot, "skills", "minimax-cli-skill", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      (
        await execCli([
          ...prefix,
          "skill",
          "undistribute",
          "minimax-cli-skill",
          "--platform",
          "minimax-code",
        ])
      ).exitCode,
    ).toBe(0);
    expect(
      fs.existsSync(path.join(minimaxRoot, "skills", "minimax-cli-skill")),
    ).toBe(false);
  });
});

it("honors absolute $MINIMAX_DATA_DIR and ignores relative $MINIMAX_DATA_DIR in CLI agent get", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const customEnvDir = path.join(root, "minimax-env-dir");
    fs.mkdirSync(customEnvDir, { recursive: true });

    vi.stubEnv("MINIMAX_DATA_DIR", customEnvDir);
    const envAgentGet = await execCli([
      ...prefix,
      "agent",
      "get",
      "minimax-code",
    ]);
    expect(envAgentGet.exitCode, envAgentGet.joinedStderr).toBe(0);
    expect(envAgentGet.json.paths.root).toBe(customEnvDir);
    expect(envAgentGet.json.paths.rules).toBe(
      path.join(customEnvDir, "AGENTS.md"),
    );

    vi.stubEnv("MINIMAX_DATA_DIR", "relative/minimax-dir");
    const fallbackAgentGet = await execCli([
      ...prefix,
      "agent",
      "get",
      "minimax-code",
    ]);
    expect(fallbackAgentGet.exitCode, fallbackAgentGet.joinedStderr).toBe(0);
    expect(fallbackAgentGet.json.paths.root).toBe(path.join(home, ".minimax"));

    // 1. POSIX 下 ~\relative 绝不被误展开，自动回退至有效 MAVIS_DATA_DIR
    const validMavisDir = path.join(root, "mavis-valid-dir");
    fs.mkdirSync(validMavisDir, { recursive: true });
    vi.stubEnv("MINIMAX_DATA_DIR", "~\\relative-escaped");
    vi.stubEnv("MAVIS_DATA_DIR", validMavisDir);
    const backslashFallback = await execCli([
      ...prefix,
      "agent",
      "get",
      "minimax-code",
    ]);
    expect(backslashFallback.exitCode, backslashFallback.joinedStderr).toBe(0);
    expect(backslashFallback.json.paths.root).toBe(validMavisDir);

    // 2. MINIMAX_DATA_DIR 指向已存在的普通文件时回退至有效 MAVIS_DATA_DIR，rules save 正常落盘
    const blockingFile = path.join(root, "minimax-plain-file");
    fs.writeFileSync(blockingFile, "not a directory\n", "utf8");
    vi.stubEnv("MINIMAX_DATA_DIR", blockingFile);
    vi.stubEnv("MAVIS_DATA_DIR", validMavisDir);
    const fileFallback = await execCli([
      ...prefix,
      "agent",
      "get",
      "minimax-code",
    ]);
    expect(fileFallback.exitCode, fileFallback.joinedStderr).toBe(0);
    expect(fileFallback.json.paths.root).toBe(validMavisDir);

    const ruleSaveFallback = await execCli([
      ...prefix,
      "rules",
      "save",
      "minimax-code-global",
      "--content",
      "# Saved via MAVIS fallback\n",
    ]);
    expect(ruleSaveFallback.exitCode, ruleSaveFallback.joinedStderr).toBe(0);
    expect(
      fs.readFileSync(path.join(validMavisDir, "AGENTS.md"), "utf8"),
    ).toBe("# Saved via MAVIS fallback\n");

    // 3. 对 mcpSupported: false 的 minimax-code 拒绝 --mcp-path 配置且不污染 agent get
    const rejectMcpConfigure = await execCli([
      ...prefix,
      "agent",
      "configure",
      "minimax-code",
      "--mcp-path",
      "custom.json",
    ]);
    expect(rejectMcpConfigure.exitCode).toBe(2);
    expect(rejectMcpConfigure.joinedStderr).toContain(
      "UNSUPPORTED_AGENT_OPTION",
    );

    const afterRejectGet = await execCli([
      ...prefix,
      "agent",
      "get",
      "minimax-code",
    ]);
    expect(afterRejectGet.exitCode, afterRejectGet.joinedStderr).toBe(0);
    expect(afterRejectGet.json.paths.mcp).toBeUndefined();
  });
});
