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

it("handles stepcode (StepCode) end-to-end across CLI agent and AGENTS.md Rules while rejecting --mcp-path, --skills-path, MCP presets, and skill distribution", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const stepRoot = path.join(home, ".stepcode");
    const stepAgentDir = path.join(stepRoot, "agent");
    fs.mkdirSync(stepAgentDir, { recursive: true });
    const rulePath = path.join(stepAgentDir, "AGENTS.md");
    const overridePath = path.join(stepAgentDir, "AGENTS.override.md");
    fs.writeFileSync(rulePath, "# Initial StepCode CLI Rules\n", "utf8");
    fs.writeFileSync(overridePath, "# Override Active\n", "utf8");
    fs.writeFileSync(
      path.join(stepRoot, "config.toml"),
      'defaultProvider = "stepfun"\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(stepRoot, "models.json"),
      '{"providers":{}}\n',
      "utf8",
    );

    // 1. 拒绝 --mcp-path 与 --skills-path（exit 2, UNSUPPORTED_AGENT_OPTION）
    const rejectedMcp = await execCli([
      ...prefix,
      "agent",
      "configure",
      "stepcode",
      "--mcp-path",
      "mcp.json",
    ]);
    expect(rejectedMcp.exitCode).toBe(2);
    expect(rejectedMcp.joinedStderr).toContain("UNSUPPORTED_AGENT_OPTION");

    const rejectedSkills = await execCli([
      ...prefix,
      "agent",
      "configure",
      "stepcode",
      "--skills-path",
      "skills",
    ]);
    expect(rejectedSkills.exitCode).toBe(2);
    expect(rejectedSkills.joinedStderr).toContain("UNSUPPORTED_AGENT_OPTION");

    // 2. agent get 返回真实路径与诚实空 Skills/MCP 能力
    const agentGet = await execCli([...prefix, "agent", "get", "stepcode"]);
    expect(agentGet.exitCode, agentGet.joinedStderr).toBe(0);
    expect(agentGet.json.id).toBe("stepcode");
    expect(agentGet.json.name).toBe("StepCode");
    expect(agentGet.json.paths.root).toBe(stepRoot);
    expect(agentGet.json.paths.skills).toBe("");
    expect(agentGet.json.paths.mcp).toBeUndefined();
    expect(agentGet.json.paths.rules).toBe(rulePath);
    expect(agentGet.json.paths.configFiles).toEqual([
      path.join(stepRoot, "config.toml"),
      path.join(stepRoot, "models.json"),
      rulePath,
    ]);

    // 3. MCP apply --preset stepcode 必须拒绝
    expect(
      (
        await execCli([
          ...prefix,
          "mcp",
          "create",
          "--name",
          "sample-stepcode-mcp",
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
      "stepcode",
      "--servers",
      "sample-stepcode-mcp",
    ]);
    expect(rejectedApply.exitCode).not.toBe(0);

    // 4. skill scan 正常通过，skill distribute --platform stepcode 必须拒绝且不落盘
    const scanResult = await execCli([...prefix, "skill", "scan"]);
    expect(scanResult.exitCode, scanResult.joinedStderr).toBe(0);
    const skillSource = path.join(root, "stepcode-rejected-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    fs.writeFileSync(
      path.join(skillSource, "SKILL.md"),
      "---\nname: stepcode-rejected-skill\ndescription: Should not install to StepCode\n---\n# StepCode\n",
      "utf8",
    );
    expect(
      (await execCli([...prefix, "skill", "import", skillSource])).exitCode,
    ).toBe(0);
    const rejectedDistribute = await execCli([
      ...prefix,
      "skill",
      "distribute",
      "stepcode-rejected-skill",
      "--platform",
      "stepcode",
    ]);
    expect(rejectedDistribute.exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(stepRoot, "stepcode-rejected-skill"))).toBe(
      false,
    );

    // 5. rules list / save / read 完整生效并携带 AGENTS.override.md 提醒
    const rulesList = await execCli([...prefix, "rules", "list"]);
    expect(rulesList.exitCode, rulesList.joinedStderr).toBe(0);
    const stepRule = (
      rulesList.json as Array<{
        id: string;
        path: string;
        overriddenByFileName?: string;
        overrideRulePath?: string;
      }>
    ).find((item) => item.id === "stepcode-global");
    expect(stepRule).toMatchObject({
      id: "stepcode-global",
      path: rulePath,
      overriddenByFileName: "AGENTS.override.md",
      overrideRulePath: overridePath,
    });

    const rulesSave = await execCli([
      ...prefix,
      "rules",
      "save",
      "stepcode-global",
      "--content",
      "# Updated StepCode CLI Rules\n",
    ]);
    expect(rulesSave.exitCode, rulesSave.joinedStderr).toBe(0);
    expect(fs.readFileSync(rulePath, "utf8")).toBe(
      "# Updated StepCode CLI Rules\n",
    );
  });
});

it("resolves $STEP_CODING_AGENT_DIR > $STEPCODE_CONFIG_DIR > ~/.stepcode in CLI and falls back on traversal or invalid env paths", async () => {
  const root = makeTempRoot(roots);
  await withTempHome(root, async (home) => {
    const prefix = withDataDir(root);
    const customParent = path.join(root, "custom-step-parent");
    const customAgentDir = path.join(customParent, "alt-agent");
    fs.mkdirSync(customAgentDir, { recursive: true });
    fs.writeFileSync(
      path.join(customAgentDir, "AGENTS.md"),
      "# Env AgentDir Rules\n",
      "utf8",
    );

    // 1. $STEP_CODING_AGENT_DIR 优先级最高
    vi.stubEnv("STEP_CODING_AGENT_DIR", customAgentDir);
    vi.stubEnv("STEPCODE_CONFIG_DIR", ".ignored-stepcode");
    const fromAgentDir = await execCli([...prefix, "agent", "get", "stepcode"]);
    expect(fromAgentDir.exitCode, fromAgentDir.joinedStderr).toBe(0);
    expect(fromAgentDir.json.paths.root).toBe(customParent);
    expect(fromAgentDir.json.paths.rules).toBe(
      path.join(customAgentDir, "AGENTS.md"),
    );
    expect(fromAgentDir.json.paths.configFiles).toEqual([
      path.join(customParent, "config.toml"),
      path.join(customParent, "models.json"),
      path.join(customAgentDir, "AGENTS.md"),
    ]);

    // 2. $STEP_CODING_AGENT_DIR 非法时回退至安全相对 $STEPCODE_CONFIG_DIR（拼于 home 下）
    const relConfigDir = path.join(home, ".my-stepcode");
    fs.mkdirSync(path.join(relConfigDir, "agent"), { recursive: true });
    vi.stubEnv("STEP_CODING_AGENT_DIR", "~\\invalid-agent");
    vi.stubEnv("STEPCODE_CONFIG_DIR", ".my-stepcode");
    const fromRelativeConfig = await execCli([
      ...prefix,
      "agent",
      "get",
      "stepcode",
    ]);
    expect(fromRelativeConfig.exitCode, fromRelativeConfig.joinedStderr).toBe(
      0,
    );
    expect(fromRelativeConfig.json.paths.root).toBe(relConfigDir);
    expect(fromRelativeConfig.json.paths.rules).toBe(
      path.join(relConfigDir, "agent", "AGENTS.md"),
    );

    // 3. $STEP_CODING_AGENT_DIR / $STEPCODE_CONFIG_DIR 含 .. 或 ~/../ 路径穿越或指向普通文件时安全回退默认 ~/.stepcode
    const regularFile = path.join(root, "stepcode-plain-file");
    fs.writeFileSync(regularFile, "plain\n", "utf8");
    for (const invalidConfig of [
      "../escape",
      "~/../sibling",
      regularFile,
      "~\\bad-step",
    ]) {
      vi.stubEnv("STEP_CODING_AGENT_DIR", "~/../sibling");
      vi.stubEnv("STEPCODE_CONFIG_DIR", invalidConfig);
      const fallback = await execCli([...prefix, "agent", "get", "stepcode"]);
      expect(fallback.exitCode, fallback.joinedStderr).toBe(0);
      expect(fallback.json.paths.root).toBe(path.join(home, ".stepcode"));
      expect(fallback.json.paths.rules).toBe(
        path.join(home, ".stepcode", "agent", "AGENTS.md"),
      );
    }
  });
});
