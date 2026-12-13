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

it("handles minimax-code (MiniMax Code) end-to-end across CLI agent, mcp.json MCP, AGENTS.md Rules, and Skills", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const minimaxRoot = path.join(home, ".minimax");
    fs.mkdirSync(minimaxRoot, { recursive: true });
    const rulePath = path.join(minimaxRoot, "AGENTS.md");
    const mcpPath = path.join(minimaxRoot, "mcp.json");
    fs.writeFileSync(rulePath, "# Initial MiniMax CLI Rules\n", "utf8");
    fs.writeFileSync(
      path.join(minimaxRoot, "config.yaml"),
      "defaultModel: minimax/MiniMax-M1\n",
      "utf8",
    );
    fs.writeFileSync(
      mcpPath,
      `${JSON.stringify(
        {
          mcpServers: {
            user_disabled: {
              type: "stdio",
              command: "uvx",
              args: ["user-tool"],
              enabled: false,
              configured: true,
              builtin: false,
              timeout: 30000,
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
    expect(agentGet.json.paths.mcp).toBe(mcpPath);
    expect(agentGet.json.paths.rules).toBe(rulePath);
    expect(agentGet.json.paths.configFiles).toEqual([
      path.join(minimaxRoot, "config.yaml"),
      mcpPath,
      rulePath,
    ]);

    // CLI mcp create / apply / remove --preset minimax-code 闭环 + 保留桌面端用户条目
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
          "--args",
          "server.js",
        ])
      ).exitCode,
    ).toBe(0);
    const applyRes = await execCli([
      ...prefix,
      "mcp",
      "apply",
      "--preset",
      "minimax-code",
      "--servers",
      "sample-mcp",
    ]);
    expect(applyRes.exitCode, applyRes.joinedStderr).toBe(0);

    const afterApply = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(afterApply.mcpServers["sample-mcp"]).toEqual({
      type: "stdio",
      command: "node",
      args: ["server.js"],
    });
    expect(afterApply.mcpServers.user_disabled).toEqual({
      type: "stdio",
      command: "uvx",
      args: ["user-tool"],
      enabled: false,
      configured: true,
      builtin: false,
      timeout: 30000,
    });

    // 模拟桌面端改写托管条目开关（enabled: false, configured: true, builtin: false），再更新仍无损保留
    afterApply.mcpServers["sample-mcp"] = {
      ...afterApply.mcpServers["sample-mcp"],
      enabled: false,
      configured: true,
      builtin: false,
    };
    fs.writeFileSync(mcpPath, `${JSON.stringify(afterApply, null, 2)}\n`, "utf8");
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "update",
          "sample-mcp",
          "--args",
          "server-v2.js",
        ])
      ).exitCode,
    ).toBe(0);
    const reapplyRes = await execCli([
      ...prefix,
      "mcp",
      "apply",
      "--preset",
      "minimax-code",
      "--servers",
      "sample-mcp",
    ]);
    expect(reapplyRes.exitCode, reapplyRes.joinedStderr).toBe(0);
    const afterReapply = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(afterReapply.mcpServers["sample-mcp"]).toEqual({
      type: "stdio",
      command: "node",
      args: ["server-v2.js"],
      enabled: false,
      configured: true,
      builtin: false,
    });

    // 含 ${NAME} 环境变量引用的服务在 CLI apply --preset minimax-code 下 fail-closed 拒写
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "envref-mcp",
          "--transport",
          "streamable-http",
          "--url",
          "https://mcp.example.com/v1",
          "--headers",
          JSON.stringify({ Authorization: "Bearer ${MINIMAX_DOCS_TOKEN}" }),
        ])
      ).exitCode,
    ).toBe(0);
    const rejectedEnvRef = await execCli([
      ...prefix,
      "mcp",
      "apply",
      "--preset",
      "minimax-code",
      "--servers",
      "envref-mcp",
    ]);
    expect(rejectedEnvRef.exitCode).not.toBe(0);
    expect(fs.readFileSync(mcpPath, "utf8")).not.toContain("envref-mcp");

    // CLI mcp import 识别 MiniMax Code mcp.json（含用户条目与 timeout 毫秒换算）
    const importRes = await execCli([...prefix, "mcp", "import", mcpPath]);
    expect(importRes.exitCode, importRes.joinedStderr).toBe(0);
    expect(
      (importRes.json.imported as Array<{ name: string; enabled: boolean; toolTimeoutSec?: number }>).find(
        (item) => item.name === "user_disabled",
      ),
    ).toMatchObject({
      name: "user_disabled",
      enabled: false,
      toolTimeoutSec: 30,
    });

    // CLI mcp remove --preset minimax-code 仅移除托管条目，保留用户条目
    const removeRes = await execCli([
      ...prefix,
      "mcp",
      "remove",
      "--preset",
      "minimax-code",
      "--servers",
      "sample-mcp",
    ]);
    expect(removeRes.exitCode, removeRes.joinedStderr).toBe(0);
    const afterRemove = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(afterRemove.mcpServers["sample-mcp"]).toBeUndefined();
    expect(afterRemove.mcpServers.user_disabled).toEqual({
      type: "stdio",
      command: "uvx",
      args: ["user-tool"],
      enabled: false,
      configured: true,
      builtin: false,
      timeout: 30000,
    });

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

    // 3. 支持为 minimax-code 配置 --mcp-path 并在 agent get 中反映新路径
    const configureMcpRes = await execCli([
      ...prefix,
      "agent",
      "configure",
      "minimax-code",
      "--mcp-path",
      "custom-mcp.json",
    ]);
    expect(configureMcpRes.exitCode, configureMcpRes.joinedStderr).toBe(0);

    const afterConfigureGet = await execCli([
      ...prefix,
      "agent",
      "get",
      "minimax-code",
    ]);
    expect(afterConfigureGet.exitCode, afterConfigureGet.joinedStderr).toBe(0);
    expect(afterConfigureGet.json.paths.mcp).toBe(
      path.join(validMavisDir, "custom-mcp.json"),
    );
  });
});
