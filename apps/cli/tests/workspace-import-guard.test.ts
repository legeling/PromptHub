import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  closeDatabase,
  DatabaseAdapter,
  resetRuntimePaths,
} from "@prompthub/core";
import {
  execCli,
  makeTempRoot,
  withDataDir,
  withTempHome,
} from "./helpers/cli-harness";

const ROOTS: string[] = [];
const RULE_BODY = "# Original user instructions\n";
const PROMPT_TITLE = "Restored prompt";
const CONFLICT_EXIT = 4;
const AGENT_OVERRIDES = [
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "WORKBUDDY_CONFIG_DIR",
  "MAVIS_DATA_DIR",
  "STEP_CODING_AGENT_DIR",
  "PI_DESKTOP_DATA_DIR",
  "CLINE_MCP_SETTINGS_PATH",
];

afterEach(() => {
  closeDatabase();
  resetRuntimePaths();
  vi.unstubAllEnvs();
  for (const root of ROOTS.splice(0)) {
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  }
});

/**
 * 在宿主规则出现前导出真实提示词，避免把目标机器的规则混入源备份。
 * @throws {Error} 创建或导出备份失败。
 */
async function exportPrompt(root: string): Promise<string> {
  const backup = path.join(root, "workspace.json");
  const prefix = withDataDir(root);
  const created = await execCli([
    ...prefix,
    "prompt",
    "create",
    "--title",
    PROMPT_TITLE,
    "--user-prompt",
    "From backup",
  ]);
  expect(created.exitCode).toBe(0);

  const exported = await execCli([
    ...prefix,
    "workspace",
    "export",
    "--file",
    backup,
  ]);
  expect(exported.exitCode).toBe(0);
  expect(exported.json.rules).toBe(0);
  return backup;
}

/**
 * 重开只读连接核对持久化结果，避免通过 rules list 本身触发扫描。
 * @throws {Error} 无法打开目标数据库或读取记录。
 */
function readTarget(root: string) {
  const file = path.join(root, "user-data", "data", "prompthub.db");
  const db = new DatabaseAdapter(file, { readOnly: true });
  try {
    return {
      rules: db.all("SELECT id, content_hash FROM rules ORDER BY id"),
      prompts: db.all("SELECT title FROM prompts"),
    };
  } finally {
    db.close();
  }
}

it("isolates Agent overrides and restores them even when a temporary home fails", async () => {
  const root = makeTempRoot(ROOTS);
  for (const key of AGENT_OVERRIDES) {
    vi.stubEnv(key, root);
  }

  const failure = new Error("temporary home failure");
  await expect(
    withTempHome(root, async (home) => {
      for (const key of AGENT_OVERRIDES) {
        expect(process.env[key]).toBeUndefined();
      }
      expect(process.env.XDG_CONFIG_HOME).toBe(path.join(home, ".config"));
      throw failure;
    }),
  ).rejects.toBe(failure);

  for (const key of AGENT_OVERRIDES) {
    expect(process.env[key]).toBe(root);
  }
});

it.each(["claude", "codex"])(
  "imports into an empty workspace with an external %s rule and rejects a second import",
  async (agent) => {
    const source = makeTempRoot(ROOTS);
    const target = makeTempRoot(ROOTS, { seedDatabase: false });
    await withTempHome(source, async (home) => {
      const backup = await exportPrompt(source);
      let rule = path.join(home, ".claude", "CLAUDE.md");
      if (agent === "codex") {
        const external = path.join(source, "external-codex");
        process.env.CODEX_HOME = external;
        rule = path.join(external, "AGENTS.md");
      }
      fs.mkdirSync(path.dirname(rule), { recursive: true });
      fs.writeFileSync(rule, RULE_BODY);

      const command = [
        ...withDataDir(target),
        "workspace",
        "import",
        "--file",
        backup,
      ];
      const first = await execCli(command);
      expect(first.exitCode, first.joinedStderr).toBe(0);
      expect(first.json.forceCleared).toBe(false);
      const restored = readTarget(target);
      expect(restored.rules).toEqual([]);
      expect(restored.prompts).toEqual([{ title: PROMPT_TITLE }]);

      const repeated = await execCli(command);
      expect(repeated.exitCode).toBe(CONFLICT_EXIT);
      expect(repeated.errorJson.error.code).toBe("CONFLICT");
      expect(readTarget(target)).toEqual(restored);
      expect(fs.readFileSync(rule, "utf8")).toBe(RULE_BODY);
    });
  },
);

it("ignores empty global rule placeholders without refreshing them from the host", async () => {
  const source = makeTempRoot(ROOTS);
  const target = makeTempRoot(ROOTS);
  await withTempHome(source, async (home) => {
    const backup = await exportPrompt(source);
    const prefix = withDataDir(target);
    expect((await execCli([...prefix, "rules", "scan"])).exitCode).toBe(0);
    const empty = readTarget(target);
    expect(empty.rules.length).toBeGreaterThan(0);

    const external = path.join(home, ".claude");
    fs.mkdirSync(external, { recursive: true });
    fs.writeFileSync(path.join(external, "CLAUDE.md"), RULE_BODY);
    const imported = await execCli([
      ...prefix,
      "workspace",
      "import",
      "--file",
      backup,
    ]);
    expect(imported.exitCode).toBe(0);
    expect(readTarget(target).rules).toEqual(empty.rules);
  });
});

it("protects a workspace with only a saved rule after its host file disappears", async () => {
  const root = makeTempRoot(ROOTS);
  const target = makeTempRoot(ROOTS);
  await withTempHome(root, async (home) => {
    const backup = await exportPrompt(root);
    const command = [
      ...withDataDir(target),
      "workspace",
      "import",
      "--file",
      backup,
    ];
    const scan = [...withDataDir(target), "rules", "scan"];
    expect((await execCli(scan)).exitCode).toBe(0);
    const empty = readTarget(target);
    expect(empty.rules.length).toBeGreaterThan(0);

    const rule = path.join(home, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(rule), { recursive: true });
    fs.writeFileSync(rule, RULE_BODY);
    expect((await execCli(scan)).exitCode).toBe(0);
    const saved = readTarget(target);
    expect(saved.rules).not.toEqual(empty.rules);
    fs.unlinkSync(rule);

    const conflict = await execCli(command);
    expect(conflict.exitCode).toBe(CONFLICT_EXIT);
    expect(conflict.errorJson.error.code).toBe("CONFLICT");
    expect(readTarget(target)).toEqual(saved);
  });
});

it("refuses to overwrite legacy rule history without migrating it during the check", async () => {
  const source = makeTempRoot(ROOTS);
  const target = makeTempRoot(ROOTS);
  await withTempHome(source, async () => {
    const backup = await exportPrompt(source);
    const history = path.join(
      target,
      "user-data",
      "rule-history",
      "claude-global.json",
    );
    fs.mkdirSync(path.dirname(history), { recursive: true });
    const version = {
      id: "prior",
      savedAt: "2025-01-01T00:00:00.000Z",
      content: RULE_BODY,
      source: "manual-save",
    };
    const original = JSON.stringify([version]);
    fs.writeFileSync(history, original);

    const refused = await execCli([
      ...withDataDir(target),
      "workspace",
      "import",
      "--file",
      backup,
    ]);
    expect(refused.exitCode).toBe(CONFLICT_EXIT);
    expect(refused.errorJson.error.code).toBe("CONFLICT");
    expect(fs.readFileSync(history, "utf8")).toBe(original);
    expect(readTarget(target)).toEqual({
      rules: [],
      prompts: [],
    });
  });
});
