import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase } from "@prompthub/db";
import {
  createRulesWorkspaceService,
  RuleOutOfSyncError,
} from "../src/rules-workspace";
import { RuleDB, initDatabase } from "../src/database";
import {
  configureRuntimePaths,
  getRulesDir,
  resetRuntimePaths,
} from "../src/runtime-paths";
import {
  ALMA_MANAGED_RULE_BLOCK_END,
  ALMA_MANAGED_RULE_BLOCK_START,
} from "../src/rules-alma-profile";

const tempDirs: string[] = [];

function createWorkspace(prefix = "ph-rules-save-conflict-") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);
  const userDataPath = path.join(root, "user-data");
  const fakeHome = path.join(root, "home");
  fs.mkdirSync(userDataPath, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  configureRuntimePaths({ userDataPath });
  const db = initDatabase();

  const service = createRulesWorkspaceService({
    getRulesDir,
    createRuleDb: () => new RuleDB(db),
    getPlatformGlobalRulePath: (platform) => {
      if (platform.id === "claude") {
        return path.join(fakeHome, ".claude", "CLAUDE.md");
      }
      if (platform.id === "cursor") {
        return path.join(fakeHome, ".cursor", "rules", "prompthub.mdc");
      }
      if (platform.id === "workbuddy") {
        return path.join(fakeHome, ".workbuddy", "settings.json");
      }
      if (platform.id === "alma") {
        return path.join(fakeHome, ".config", "alma", "USER.md");
      }
      return path.join(fakeHome, `.${platform.id}`, "AGENTS.md");
    },
    getPlatformRootDir: (platform) => {
      if (platform.id === "alma") {
        return path.join(fakeHome, ".config", "alma");
      }
      return path.join(fakeHome, `.${platform.id}`);
    },
  });

  return { root, fakeHome, db, service };
}

afterEach(() => {
  closeDatabase();
  resetRuntimePaths();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("saveRuleContent external conflict protection across rule carriers", () => {
  it("protects plain markdown, Cursor .mdc, JSON-field, and Alma profile rules against silent overwrite", async () => {
    const { fakeHome, service } = createWorkspace();

    // 1. Plain global markdown (Claude)
    const claudePath = path.join(fakeHome, ".claude", "CLAUDE.md");
    await service.saveRuleContent("claude-global", "# Managed v1\n", {
      rejectOutOfSync: true,
    });
    const claudeBefore = await service.readRuleContent("claude-global");
    fs.writeFileSync(claudePath, "# External Claude edit\n", "utf8");

    const claudeErr = await service
      .saveRuleContent("claude-global", "# Stale draft\n", {
        rejectOutOfSync: true,
      })
      .catch((err: unknown) => err);
    expect(claudeErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((claudeErr as RuleOutOfSyncError).targetContent).toBe(
      "# External Claude edit\n",
    );
    expect(fs.readFileSync(claudePath, "utf8")).toBe(
      "# External Claude edit\n",
    );
    const claudeAfter = await service.readRuleContent("claude-global");
    expect(claudeAfter.versions).toEqual(claudeBefore.versions);
    expect(claudeAfter.content).toBe("# Managed v1\n");

    const claudeForced = await service.saveRuleContent(
      "claude-global",
      "# Confirmed overwrite\n",
      { rejectOutOfSync: false },
    );
    expect(claudeForced.syncStatus).toBe("synced");
    expect(fs.readFileSync(claudePath, "utf8")).toBe(
      "# Confirmed overwrite\n",
    );

    // 2. Cursor .mdc (frontmatter + body drift)
    const cursorPath = path.join(
      fakeHome,
      ".cursor",
      "rules",
      "prompthub.mdc",
    );
    await service.saveRuleContent("cursor-global", "# Cursor v1\n", {
      rejectOutOfSync: true,
    });
    const cursorBefore = await service.readRuleContent("cursor-global");
    const externalMdc =
      "---\ndescription: External custom scope\nglobs: src/**/*.ts\nalwaysApply: false\n---\n# External MDC\n";
    fs.writeFileSync(cursorPath, externalMdc, "utf8");

    const cursorErr = await service
      .saveRuleContent("cursor-global", "# Stale Cursor draft\n", {
        rejectOutOfSync: true,
      })
      .catch((err: unknown) => err);
    expect(cursorErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((cursorErr as RuleOutOfSyncError).targetContent).toBe(externalMdc);
    expect(fs.readFileSync(cursorPath, "utf8")).toBe(externalMdc);
    expect((await service.readRuleContent("cursor-global")).versions).toEqual(
      cursorBefore.versions,
    );

    // 3. JSON field global rule (WorkBuddy personalization.customPrompt)
    const workbuddyPath = path.join(fakeHome, ".workbuddy", "settings.json");
    fs.mkdirSync(path.dirname(workbuddyPath), { recursive: true });
    fs.writeFileSync(
      workbuddyPath,
      JSON.stringify({ theme: "dark", otherKey: 42 }, null, 2),
      "utf8",
    );
    await service.saveRuleContent("workbuddy-global", "Prompt v1", {
      rejectOutOfSync: true,
    });
    const wbBefore = await service.readRuleContent("workbuddy-global");
    fs.writeFileSync(
      workbuddyPath,
      JSON.stringify(
        {
          theme: "dark",
          otherKey: 42,
          personalization: { customPrompt: "External WorkBuddy prompt" },
        },
        null,
        2,
      ),
      "utf8",
    );

    const wbErr = await service
      .saveRuleContent("workbuddy-global", "Stale WorkBuddy draft", {
        rejectOutOfSync: true,
      })
      .catch((err: unknown) => err);
    expect(wbErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((wbErr as RuleOutOfSyncError).targetContent).toBe(
      "External WorkBuddy prompt",
    );
    expect(JSON.parse(fs.readFileSync(workbuddyPath, "utf8"))).toMatchObject({
      theme: "dark",
      otherKey: 42,
      personalization: { customPrompt: "External WorkBuddy prompt" },
    });
    expect(
      (await service.readRuleContent("workbuddy-global")).versions,
    ).toEqual(wbBefore.versions);

    // 4. Alma profile USER.md managed block (preserving owner frontmatter)
    const almaPath = path.join(fakeHome, ".config", "alma", "USER.md");
    fs.mkdirSync(path.dirname(almaPath), { recursive: true });
    const ownerPrefix = "---\nowner: alice\n---\n# Personal Profile\n";
    fs.writeFileSync(almaPath, ownerPrefix, "utf8");
    await service.saveRuleContent("alma-global", "Alma managed v1", {
      rejectOutOfSync: true,
    });
    const almaBefore = await service.readRuleContent("alma-global");
    const externalAlma = `${ownerPrefix}\n${ALMA_MANAGED_RULE_BLOCK_START}\nExternal Alma block\n${ALMA_MANAGED_RULE_BLOCK_END}\n`;
    fs.writeFileSync(almaPath, externalAlma, "utf8");

    const almaErr = await service
      .saveRuleContent("alma-global", "Stale Alma draft", {
        rejectOutOfSync: true,
      })
      .catch((err: unknown) => err);
    expect(almaErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((almaErr as RuleOutOfSyncError).targetContent).toBe(
      "External Alma block",
    );
    expect(fs.readFileSync(almaPath, "utf8")).toBe(externalAlma);
    expect((await service.readRuleContent("alma-global")).versions).toEqual(
      almaBefore.versions,
    );
  });

  it("blocks first save when a non-empty external rule file already exists on disk without writing DB or disk", async () => {
    const { root, fakeHome, db, service } = createWorkspace();

    // Global rule not yet materialized in DB while external CLAUDE.md appears on disk
    const claudePath = path.join(fakeHome, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudePath), { recursive: true });
    fs.writeFileSync(claudePath, "# Hand-written external CLAUDE.md\n", "utf8");

    const globalErr = await service
      .saveRuleContent("claude-global", "", { rejectOutOfSync: true })
      .catch((err: unknown) => err);
    expect(globalErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((globalErr as RuleOutOfSyncError).targetContent).toBe(
      "# Hand-written external CLAUDE.md\n",
    );
    expect((globalErr as RuleOutOfSyncError).descriptor).toMatchObject({
      id: "claude-global",
      exists: true,
      syncStatus: "out-of-sync",
    });
    // Zero DB write and zero disk mutation
    expect(new RuleDB(db).getById("claude-global")).toBeNull();
    expect(fs.readFileSync(claudePath, "utf8")).toBe(
      "# Hand-written external CLAUDE.md\n",
    );

    // Project rule created when file was missing, then external tool writes file before first save
    const projectRoot = path.join(root, "fresh-project");
    fs.mkdirSync(projectRoot, { recursive: true });
    const createdProject = await service.createProjectRule({
      id: "fresh",
      name: "Fresh Project",
      rootPath: projectRoot,
    });
    const projectAgentsPath = path.join(projectRoot, "AGENTS.md");
    fs.writeFileSync(projectAgentsPath, "# External project rules\n", "utf8");

    const projectErr = await service
      .saveRuleContent(createdProject.id, "# My first draft\n", {
        rejectOutOfSync: true,
      })
      .catch((err: unknown) => err);
    expect(projectErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((projectErr as RuleOutOfSyncError).targetContent).toBe(
      "# External project rules\n",
    );
    expect(new RuleDB(db).readVersions(createdProject.id)).toEqual([]);
    expect(fs.readFileSync(projectAgentsPath, "utf8")).toBe(
      "# External project rules\n",
    );

    // JSON-field first save: existing non-empty field blocks; missing field allows first save
    const workbuddyPath = path.join(fakeHome, ".workbuddy", "settings.json");
    fs.mkdirSync(path.dirname(workbuddyPath), { recursive: true });
    fs.writeFileSync(
      workbuddyPath,
      JSON.stringify({ personalization: { customPrompt: "Pre-existing" } }),
      "utf8",
    );
    await expect(
      service.saveRuleContent("workbuddy-global", "New prompt", {
        rejectOutOfSync: true,
      }),
    ).rejects.toBeInstanceOf(RuleOutOfSyncError);
    expect(new RuleDB(db).getById("workbuddy-global")).toBeNull();

    // Alma first save: pre-existing managed block blocks; owner-only profile allows lossless append
    const almaPath = path.join(fakeHome, ".config", "alma", "USER.md");
    fs.mkdirSync(path.dirname(almaPath), { recursive: true });
    fs.writeFileSync(
      almaPath,
      `---\nowner: bob\n---\n${ALMA_MANAGED_RULE_BLOCK_START}\nExisting block\n${ALMA_MANAGED_RULE_BLOCK_END}\n`,
      "utf8",
    );
    await expect(
      service.saveRuleContent("alma-global", "New block", {
        rejectOutOfSync: true,
      }),
    ).rejects.toBeInstanceOf(RuleOutOfSyncError);
    expect(new RuleDB(db).getById("alma-global")).toBeNull();
  });

  it("stays fail-closed for symlinks, invalid UTF-8, corrupted JSON, and malformed Alma markers", async () => {
    const { root, fakeHome, service } = createWorkspace();

    // Corrupted JSON target
    const workbuddyPath = path.join(fakeHome, ".workbuddy", "settings.json");
    fs.mkdirSync(path.dirname(workbuddyPath), { recursive: true });
    fs.writeFileSync(workbuddyPath, "{ broken json", "utf8");
    const brokenJsonResult = await service.saveRuleContent(
      "workbuddy-global",
      "Should not overwrite broken JSON",
      { rejectOutOfSync: true },
    );
    expect(brokenJsonResult.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(workbuddyPath, "utf8")).toBe("{ broken json");

    // Invalid UTF-8 plain target
    const claudePath = path.join(fakeHome, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudePath), { recursive: true });
    const invalidBytes = Buffer.from([0xff, 0xfe, 0x00, 0x61]);
    fs.writeFileSync(claudePath, invalidBytes);
    const invalidUtf8Result = await service.saveRuleContent(
      "claude-global",
      "# Must not overwrite binary",
      { rejectOutOfSync: true },
    );
    expect(invalidUtf8Result.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(claudePath).equals(invalidBytes)).toBe(true);

    // Malformed Alma marker
    const almaPath = path.join(fakeHome, ".config", "alma", "USER.md");
    fs.mkdirSync(path.dirname(almaPath), { recursive: true });
    const brokenAlma = `---\nowner: alice\n---\n${ALMA_MANAGED_RULE_BLOCK_START}\nUnclosed\n`;
    fs.writeFileSync(almaPath, brokenAlma, "utf8");
    const brokenAlmaResult = await service.saveRuleContent(
      "alma-global",
      "Should not overwrite broken Alma",
      { rejectOutOfSync: true },
    );
    expect(brokenAlmaResult.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(almaPath, "utf8")).toBe(brokenAlma);

    // Symlink target on JSON field & plain target (non-Windows)
    if (process.platform !== "win32") {
      const outsideJson = path.join(root, "outside-settings.json");
      fs.writeFileSync(outsideJson, JSON.stringify({ safe: true }), "utf8");
      fs.rmSync(workbuddyPath);
      fs.symlinkSync(outsideJson, workbuddyPath);
      const symlinkJsonResult = await service.saveRuleContent(
        "workbuddy-global",
        "Must not write through symlink",
        { rejectOutOfSync: true },
      );
      expect(symlinkJsonResult.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(outsideJson, "utf8")).toBe(
        JSON.stringify({ safe: true }),
      );
    }
  });
});
