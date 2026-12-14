import { execFileSync, spawn } from "node:child_process";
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

  it("blocks concurrent external process edits during normal save across all 4 carriers without leaving orphan versions", async () => {
    const { fakeHome, service } = createWorkspace("ph-rules-save-race-");

    const replaceFromExternalProcess = (
      targetPath: string,
      nextContent: string,
    ) => {
      execFileSync(
        process.execPath,
        [
          "-e",
          `const fs = require("node:fs");
           const target = process.argv[1];
           const content = process.argv[2];
           const tmp = target + ".ext." + process.pid + ".tmp";
           fs.writeFileSync(tmp, content, "utf8");
           fs.renameSync(tmp, target);`,
          targetPath,
          nextContent,
        ],
        { stdio: "pipe" },
      );
    };

    // 1. Claude plain markdown
    const claudePath = path.join(fakeHome, ".claude", "CLAUDE.md");
    await service.saveRuleContent("claude-global", "# Baseline Claude\n", {
      rejectOutOfSync: true,
    });
    const claudeBefore = await service.readRuleContent("claude-global");
    const claudeRaceErr = await service
      .saveRuleContent("claude-global", "# My racing Claude draft\n", {
        rejectOutOfSync: true,
        onBeforeTargetCommit: () => {
          replaceFromExternalProcess(
            claudePath,
            "# External editor mid-save Claude\n",
          );
        },
      })
      .catch((err: unknown) => err);
    expect(claudeRaceErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((claudeRaceErr as RuleOutOfSyncError).targetContent).toBe(
      "# External editor mid-save Claude\n",
    );
    expect(
      (claudeRaceErr as RuleOutOfSyncError).targetFingerprint,
    ).toBeTruthy();
    expect(fs.readFileSync(claudePath, "utf8")).toBe(
      "# External editor mid-save Claude\n",
    );
    const claudeAfter = await service.readRuleContent("claude-global");
    expect(claudeAfter.content).toBe("# Baseline Claude\n");
    expect(claudeAfter.versions).toEqual(claudeBefore.versions);

    // 2. Cursor .mdc
    const cursorPath = path.join(
      fakeHome,
      ".cursor",
      "rules",
      "prompthub.mdc",
    );
    await service.saveRuleContent("cursor-global", "# Baseline Cursor\n", {
      rejectOutOfSync: true,
    });
    const cursorBefore = await service.readRuleContent("cursor-global");
    const externalMdc =
      "---\ndescription: External mid-save\nalwaysApply: false\n---\n# External mid-save MDC\n";
    const cursorRaceErr = await service
      .saveRuleContent("cursor-global", "# My racing Cursor draft\n", {
        rejectOutOfSync: true,
        onBeforeTargetCommit: () => {
          replaceFromExternalProcess(cursorPath, externalMdc);
        },
      })
      .catch((err: unknown) => err);
    expect(cursorRaceErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((cursorRaceErr as RuleOutOfSyncError).targetContent).toBe(
      externalMdc,
    );
    expect(fs.readFileSync(cursorPath, "utf8")).toBe(externalMdc);
    const cursorAfter = await service.readRuleContent("cursor-global");
    expect(cursorAfter.content).toBe("# Baseline Cursor\n");
    expect(cursorAfter.versions).toEqual(cursorBefore.versions);

    // 3. WorkBuddy JSON field
    const workbuddyPath = path.join(fakeHome, ".workbuddy", "settings.json");
    fs.mkdirSync(path.dirname(workbuddyPath), { recursive: true });
    fs.writeFileSync(
      workbuddyPath,
      JSON.stringify({ theme: "dark" }, null, 2),
      "utf8",
    );
    await service.saveRuleContent("workbuddy-global", "Baseline WB", {
      rejectOutOfSync: true,
    });
    const wbBefore = await service.readRuleContent("workbuddy-global");
    const wbExternalJson = JSON.stringify(
      {
        theme: "dark",
        personalization: { customPrompt: "External mid-save WB" },
      },
      null,
      2,
    );
    const wbRaceErr = await service
      .saveRuleContent("workbuddy-global", "My racing WB draft", {
        rejectOutOfSync: true,
        onBeforeTargetCommit: () => {
          replaceFromExternalProcess(workbuddyPath, wbExternalJson);
        },
      })
      .catch((err: unknown) => err);
    expect(wbRaceErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((wbRaceErr as RuleOutOfSyncError).targetContent).toBe(
      "External mid-save WB",
    );
    expect(JSON.parse(fs.readFileSync(workbuddyPath, "utf8"))).toMatchObject({
      theme: "dark",
      personalization: { customPrompt: "External mid-save WB" },
    });
    const wbAfter = await service.readRuleContent("workbuddy-global");
    expect(wbAfter.content).toBe("Baseline WB");
    expect(wbAfter.versions).toEqual(wbBefore.versions);

    // 4. Alma USER.md managed block
    const almaPath = path.join(fakeHome, ".config", "alma", "USER.md");
    fs.mkdirSync(path.dirname(almaPath), { recursive: true });
    const ownerPrefix = "---\nowner: alice\n---\n# Profile\n";
    fs.writeFileSync(almaPath, ownerPrefix, "utf8");
    await service.saveRuleContent("alma-global", "Baseline Alma", {
      rejectOutOfSync: true,
    });
    const almaBefore = await service.readRuleContent("alma-global");
    const externalAlma = `${ownerPrefix}\n${ALMA_MANAGED_RULE_BLOCK_START}\nExternal mid-save Alma\n${ALMA_MANAGED_RULE_BLOCK_END}\n`;
    const almaRaceErr = await service
      .saveRuleContent("alma-global", "My racing Alma draft", {
        rejectOutOfSync: true,
        onBeforeTargetCommit: () => {
          replaceFromExternalProcess(almaPath, externalAlma);
        },
      })
      .catch((err: unknown) => err);
    expect(almaRaceErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((almaRaceErr as RuleOutOfSyncError).targetContent).toBe(
      "External mid-save Alma",
    );
    expect(fs.readFileSync(almaPath, "utf8")).toBe(externalAlma);
    const almaAfter = await service.readRuleContent("alma-global");
    expect(almaAfter.content).toBe("Baseline Alma");
    expect(almaAfter.versions).toEqual(almaBefore.versions);
  });

  it("binds overwrite confirmation to expectedTargetFingerprint and supports strictly readonly conflict refresh", async () => {
    const { fakeHome, db, service } = createWorkspace("ph-rules-fingerprint-");

    // 1. Readonly refresh for an unmaterialized global rule must not write to SQLite
    const claudePath = path.join(fakeHome, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudePath), { recursive: true });
    fs.writeFileSync(claudePath, "# Pre-existing v1\n", "utf8");

    const readonlyV1 = await service.readRuleContent("claude-global", {
      readonly: true,
    });
    expect(readonlyV1.syncStatus).toBe("out-of-sync");
    expect(readonlyV1.managedExists).toBe(false);
    expect(readonlyV1.targetContent).toBe("# Pre-existing v1\n");
    expect(readonlyV1.targetFingerprint).toBeTruthy();
    expect(new RuleDB(db).getById("claude-global")).toBeNull();

    fs.writeFileSync(claudePath, "# Pre-existing v2\n", "utf8");
    const readonlyV2 = await service.readRuleContent("claude-global", {
      readonly: true,
    });
    expect(readonlyV2.targetContent).toBe("# Pre-existing v2\n");
    expect(readonlyV2.targetFingerprint).not.toBe(readonlyV1.targetFingerprint);
    expect(new RuleDB(db).getById("claude-global")).toBeNull();

    // 2. Stale fingerprint blocks even forceOverwrite (rejectOutOfSync: false)
    await service.saveRuleContent("claude-global", "# Managed base\n", {
      rejectOutOfSync: false,
    });
    const baseVersions = (await service.readRuleContent("claude-global"))
      .versions;

    fs.writeFileSync(claudePath, "# shown-1\n", "utf8");
    const shownConflict = await service
      .saveRuleContent("claude-global", "# final-draft\n", {
        rejectOutOfSync: true,
      })
      .catch((err: unknown) => err);
    expect(shownConflict).toBeInstanceOf(RuleOutOfSyncError);
    const shownFingerprint = (shownConflict as RuleOutOfSyncError)
      .targetFingerprint!;
    expect(shownFingerprint).toBeTruthy();

    // While the conflict modal is open, disk changes to unseen-2
    fs.writeFileSync(claudePath, "# unseen-2\n", "utf8");
    const staleConfirmErr = await service
      .saveRuleContent("claude-global", "# final-draft\n", {
        rejectOutOfSync: false,
        expectedTargetFingerprint: shownFingerprint,
      })
      .catch((err: unknown) => err);
    expect(staleConfirmErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((staleConfirmErr as RuleOutOfSyncError).targetContent).toBe(
      "# unseen-2\n",
    );
    const updatedFingerprint = (staleConfirmErr as RuleOutOfSyncError)
      .targetFingerprint!;
    expect(updatedFingerprint).not.toBe(shownFingerprint);
    expect(fs.readFileSync(claudePath, "utf8")).toBe("# unseen-2\n");
    expect((await service.readRuleContent("claude-global")).versions).toEqual(
      baseVersions,
    );

    // Confirming again with the latest fingerprint succeeds
    const confirmed = await service.saveRuleContent(
      "claude-global",
      "# final-draft\n",
      {
        rejectOutOfSync: false,
        expectedTargetFingerprint: updatedFingerprint,
      },
    );
    expect(confirmed.syncStatus).toBe("synced");
    expect(fs.readFileSync(claudePath, "utf8")).toBe("# final-draft\n");
    expect(confirmed.versions.length).toBe(baseVersions.length + 1);
  });

  it("serializes concurrent in-process saves to the same target path", async () => {
    const { fakeHome, service } = createWorkspace("ph-rules-serial-");
    const claudePath = path.join(fakeHome, ".claude", "CLAUDE.md");
    await service.saveRuleContent("claude-global", "# Initial\n", {
      rejectOutOfSync: true,
    });

    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstSave = service.saveRuleContent("claude-global", "# First\n", {
      rejectOutOfSync: true,
      onBeforeTargetCommit: async () => {
        events.push("first-before-commit");
        await firstGate;
        events.push("first-releasing");
      },
    });
    const secondSave = service.saveRuleContent("claude-global", "# Second\n", {
      rejectOutOfSync: true,
      onBeforeTargetCommit: () => {
        events.push("second-before-commit");
      },
    });

    // Wait a tick to ensure secondSave is queued behind firstSave's target lock
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events).toEqual(["first-before-commit"]);
    releaseFirst();

    const [firstResult, secondResult] = await Promise.all([
      firstSave,
      secondSave,
    ]);
    expect(events).toEqual([
      "first-before-commit",
      "first-releasing",
      "second-before-commit",
    ]);
    expect(firstResult.syncStatus).toBe("synced");
    expect(secondResult.syncStatus).toBe("synced");
    expect(fs.readFileSync(claudePath, "utf8")).toBe("# Second\n");
  });

  it("never silently loses external edits or misreports synced under real external-process races across all 4 carriers", async () => {
    const { fakeHome, service } = createWorkspace("ph-rules-real-race-");
    const pad32k = "A".repeat(32 * 1024);

    const spawnReadyExternalRacer = (
      targetPath: string,
      externalRawContent: string,
      delayAfterTmpMs: number,
    ): Promise<{
      done: Promise<{
        sawTmp: boolean;
        confirmedOnDisk: boolean;
        replacedAtNs: bigint;
      }>;
    }> =>
      new Promise((resolveReady, rejectReady) => {
        const child = spawn(
          process.execPath,
          [
            "-e",
            `const fs = require("node:fs");
             const path = require("node:path");
             const target = process.argv[1];
             const extContent = process.argv[2];
             const delayMs = Number(process.argv[3]);
             const dir = path.dirname(target);
             const base = path.basename(target);
             process.stdout.write("READY\\n");
             const deadline = Date.now() + 4000;
             const spinWait = (ms) => {
               const end = performance.now() + ms;
               while (performance.now() < end) {}
             };
             let sawTmp = false;
             while (Date.now() < deadline) {
               let entries = [];
               try { entries = fs.readdirSync(dir); } catch {}
               if (entries.some((name) => name.startsWith("." + base + ".") && name.endsWith(".ph-tmp"))) {
                 sawTmp = true;
                 break;
               }
             }
             if (sawTmp && delayMs > 0) spinWait(delayMs);
             const extTmp = path.join(dir, ".ext-racer-" + process.pid + "-" + Date.now() + ".tmp");
             fs.writeFileSync(extTmp, extContent, "utf8");
             fs.renameSync(extTmp, target);
             const replacedAtNs = process.hrtime.bigint().toString();
             let readBack = "";
             try { readBack = fs.readFileSync(target, "utf8"); } catch {}
             process.stdout.write(JSON.stringify({ sawTmp, confirmedOnDisk: readBack === extContent, replacedAtNs }) + "\\n");`,
            targetPath,
            externalRawContent,
            String(delayAfterTmpMs),
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        let readyResolved = false;
        let resolveDone!: (value: {
          sawTmp: boolean;
          confirmedOnDisk: boolean;
          replacedAtNs: bigint;
        }) => void;
        let rejectDone!: (error: Error) => void;
        const done = new Promise<{
          sawTmp: boolean;
          confirmedOnDisk: boolean;
          replacedAtNs: bigint;
        }>((resolve, reject) => {
          resolveDone = resolve;
          rejectDone = reject;
        });

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          if (!readyResolved && stdout.includes("READY\n")) {
            readyResolved = true;
            resolveReady({ done });
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", (err) => {
          if (!readyResolved) rejectReady(err);
          rejectDone(err);
        });
        child.on("close", (code) => {
          if (code !== 0) {
            const err = new Error(`External racer exited ${code}: ${stderr}`);
            if (!readyResolved) rejectReady(err);
            rejectDone(err);
            return;
          }
          const lines = stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
          const payload = JSON.parse(lines[lines.length - 1] ?? "{}") as {
            sawTmp: boolean;
            confirmedOnDisk: boolean;
            replacedAtNs: string;
          };
          resolveDone({
            sawTmp: payload.sawTmp,
            confirmedOnDisk: payload.confirmedOnDisk,
            replacedAtNs: BigInt(payload.replacedAtNs),
          });
        });
      });

    const cases: Array<{
      ruleId:
        | "claude-global"
        | "cursor-global"
        | "workbuddy-global"
        | "alma-global";
      targetPath: string;
      seedFile?: () => void;
      baselineDraft: string;
      makeDraft: (round: number) => string;
      makeExternalRaw: (round: number) => string;
      extractLogical: (raw: string) => string;
    }> = [
      {
        ruleId: "claude-global",
        targetPath: path.join(fakeHome, ".claude", "CLAUDE.md"),
        baselineDraft: `# Claude Base\n${pad32k}\n`,
        makeDraft: (r) => `# Claude Draft ${r}\n${pad32k}\n`,
        makeExternalRaw: (r) => `# Claude External ${r}\n${pad32k}\n`,
        extractLogical: (raw) => raw,
      },
      {
        ruleId: "cursor-global",
        targetPath: path.join(fakeHome, ".cursor", "rules", "prompthub.mdc"),
        baselineDraft: `# Cursor Base\n${pad32k}\n`,
        makeDraft: (r) => `# Cursor Draft ${r}\n${pad32k}\n`,
        makeExternalRaw: (r) =>
          `---\ndescription: Ext ${r}\nalwaysApply: false\n---\n# Cursor External ${r}\n${pad32k}\n`,
        extractLogical: (raw) => raw,
      },
      {
        ruleId: "workbuddy-global",
        targetPath: path.join(fakeHome, ".workbuddy", "settings.json"),
        seedFile: () => {
          fs.mkdirSync(path.join(fakeHome, ".workbuddy"), { recursive: true });
          fs.writeFileSync(
            path.join(fakeHome, ".workbuddy", "settings.json"),
            JSON.stringify({ theme: "dark" }, null, 2),
            "utf8",
          );
        },
        baselineDraft: `WB Base ${pad32k}`,
        makeDraft: (r) => `WB Draft ${r} ${pad32k}`,
        makeExternalRaw: (r) =>
          JSON.stringify(
            {
              theme: "dark",
              personalization: { customPrompt: `WB External ${r} ${pad32k}` },
            },
            null,
            2,
          ),
        extractLogical: (raw) =>
          (JSON.parse(raw) as { personalization?: { customPrompt?: string } })
            .personalization?.customPrompt ?? "",
      },
      {
        ruleId: "alma-global",
        targetPath: path.join(fakeHome, ".config", "alma", "USER.md"),
        seedFile: () => {
          fs.mkdirSync(path.join(fakeHome, ".config", "alma"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(fakeHome, ".config", "alma", "USER.md"),
            "---\nowner: alice\n---\n# Profile\n",
            "utf8",
          );
        },
        baselineDraft: `Alma Base ${pad32k}`,
        makeDraft: (r) => `Alma Draft ${r} ${pad32k}`,
        makeExternalRaw: (r) =>
          `---\nowner: alice\n---\n# Profile\n\n${ALMA_MANAGED_RULE_BLOCK_START}\nAlma External ${r} ${pad32k}\n${ALMA_MANAGED_RULE_BLOCK_END}\n`,
        extractLogical: (raw) => {
          const start = raw.indexOf(ALMA_MANAGED_RULE_BLOCK_START);
          const end = raw.indexOf(ALMA_MANAGED_RULE_BLOCK_END);
          if (start < 0 || end < 0) return "";
          return raw
            .slice(start + ALMA_MANAGED_RULE_BLOCK_START.length, end)
            .trim();
        },
      },
    ];

    for (const entry of cases) {
      entry.seedFile?.();
      for (const [round, delayMs] of [0, 0.2, 0.5, 1, 2].entries()) {
        // Reset to clean synced baseline before each race round
        await service.saveRuleContent(entry.ruleId, entry.baselineDraft, {
          rejectOutOfSync: false,
        });
        const before = await service.readRuleContent(entry.ruleId);
        const draft = entry.makeDraft(round);
        const externalRaw = entry.makeExternalRaw(round);
        const expectedExternalLogical = entry.extractLogical(externalRaw);

        const { done: racerDone } = await spawnReadyExternalRacer(
          entry.targetPath,
          externalRaw,
          delayMs,
        );
        const saveResult = await service
          .saveRuleContent(entry.ruleId, draft, { rejectOutOfSync: true })
          .then((value) => ({
            ok: true as const,
            value,
            returnedAtNs: process.hrtime.bigint(),
          }))
          .catch((error: unknown) => ({
            ok: false as const,
            error,
            returnedAtNs: process.hrtime.bigint(),
          }));
        const racer = await racerDone;

        const finalDiskRaw = fs.readFileSync(entry.targetPath, "utf8");
        const finalDiskLogical = entry.extractLogical(finalDiskRaw);
        const readonlyCheck = await service.readRuleContent(entry.ruleId, {
          readonly: true,
        });

        // No hidden temp or prior files left behind
        const dirEntries = fs.readdirSync(path.dirname(entry.targetPath));
        expect(
          dirEntries.filter(
            (name) => name.endsWith(".ph-tmp") || name.endsWith(".ph-prior"),
          ),
        ).toEqual([]);

        if ("error" in saveResult) {
          expect(saveResult.error).toBeInstanceOf(RuleOutOfSyncError);
          expect(finalDiskLogical).toBe(expectedExternalLogical);
          expect(readonlyCheck.versions).toEqual(before.versions);
          expect(readonlyCheck.content).toBe(entry.baselineDraft);
        } else {
          // If external process confirmed its own write on disk, draft must NOT have clobbered it
          if (racer.confirmedOnDisk) {
            expect(finalDiskLogical).toBe(expectedExternalLogical);
          }
          // If saveResult returned a fingerprint matching the external content, syncStatus MUST be out-of-sync (never synced)
          if (
            saveResult.value.targetFingerprint ===
              readonlyCheck.targetFingerprint &&
            readonlyCheck.syncStatus === "out-of-sync"
          ) {
            expect(saveResult.value.syncStatus).toBe("out-of-sync");
            expect(saveResult.value.targetContent).toBe(
              expectedExternalLogical,
            );
          }
          // If external write occurred strictly before save returned and persisted on disk, save must not claim synced
          if (
            racer.replacedAtNs < saveResult.returnedAtNs &&
            finalDiskLogical === expectedExternalLogical &&
            saveResult.value.targetFingerprint ===
              readonlyCheck.targetFingerprint
          ) {
            expect(saveResult.value.syncStatus).toBe("out-of-sync");
          }
        }
      }
    }
  }, 30000);

  it("blocks silent recreation on external deletion during save or after showing conflict, while allowing fresh first create", async () => {
    const { fakeHome, service } = createWorkspace("ph-rules-delete-confirm-");

    // 1. Fresh missing target can still be created normally
    const claudePath = path.join(fakeHome, ".claude", "CLAUDE.md");
    const firstCreate = await service.saveRuleContent(
      "claude-global",
      "# Initial\n",
      { rejectOutOfSync: true },
    );
    expect(firstCreate.syncStatus).toBe("synced");
    expect(fs.readFileSync(claudePath, "utf8")).toBe("# Initial\n");

    // 2. External deletion during save triggers RuleOutOfSyncError with v1:missing and does NOT recreate file
    const versionsBeforeMidDelete = (
      await service.readRuleContent("claude-global")
    ).versions;
    const midDeleteErr = await service
      .saveRuleContent("claude-global", "# Draft during delete\n", {
        rejectOutOfSync: true,
        onBeforeTargetCommit: () => {
          fs.rmSync(claudePath);
        },
      })
      .catch((err: unknown) => err);
    expect(midDeleteErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((midDeleteErr as RuleOutOfSyncError).targetContent).toBe("");
    expect((midDeleteErr as RuleOutOfSyncError).targetFingerprint).toBe(
      "v1:missing",
    );
    expect((midDeleteErr as RuleOutOfSyncError).descriptor?.exists).toBe(false);
    expect(fs.existsSync(claudePath)).toBe(false);
    expect((await service.readRuleContent("claude-global")).versions).toEqual(
      versionsBeforeMidDelete,
    );

    // 3. Conflict shown for existing external file -> external deletes file -> confirming with stale fingerprint is blocked
    fs.writeFileSync(claudePath, "# seen-before-delete\n", "utf8");
    const shownErr = await service
      .saveRuleContent("claude-global", "# recreate-draft\n", {
        rejectOutOfSync: true,
      })
      .catch((err: unknown) => err);
    expect(shownErr).toBeInstanceOf(RuleOutOfSyncError);
    const seenFingerprint = (shownErr as RuleOutOfSyncError).targetFingerprint!;

    fs.rmSync(claudePath);
    const deletedConfirmErr = await service
      .saveRuleContent("claude-global", "# recreate-draft\n", {
        rejectOutOfSync: false,
        expectedTargetFingerprint: seenFingerprint,
      })
      .catch((err: unknown) => err);
    expect(deletedConfirmErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((deletedConfirmErr as RuleOutOfSyncError).targetFingerprint).toBe(
      "v1:missing",
    );
    expect(fs.existsSync(claudePath)).toBe(false);
    expect((await service.readRuleContent("claude-global")).versions).toEqual(
      versionsBeforeMidDelete,
    );

    // Confirming again with v1:missing recreates the file cleanly
    const recreated = await service.saveRuleContent(
      "claude-global",
      "# recreate-draft\n",
      {
        rejectOutOfSync: false,
        expectedTargetFingerprint: "v1:missing",
      },
    );
    expect(recreated.syncStatus).toBe("synced");
    expect(fs.readFileSync(claudePath, "utf8")).toBe("# recreate-draft\n");
  });

  it("rolls back disk when SQLite publish fails without clobbering third-party edits, and binds use-managed conflict resolution to fingerprint", async () => {
    const { fakeHome, db, service } = createWorkspace("ph-rules-rollback-");

    const claudePath = path.join(fakeHome, ".claude", "CLAUDE.md");
    await service.saveRuleContent("claude-global", "# Base v1\n", {
      rejectOutOfSync: true,
    });
    const baseRead = await service.readRuleContent("claude-global");

    // Inject SQLite failure when inserting new rule version
    db.exec(`
      CREATE TRIGGER fail_rule_version_insert
      BEFORE INSERT ON rule_versions
      BEGIN
        SELECT RAISE(ABORT, 'simulated sqlite version write failure');
      END;
    `);

    await expect(
      service.saveRuleContent("claude-global", "# Draft that fails DB\n", {
        rejectOutOfSync: true,
      }),
    ).rejects.toThrow("simulated sqlite version write failure");

    // Disk must be rolled back to Base v1, zero drift, no leftover backup files
    expect(fs.readFileSync(claudePath, "utf8")).toBe("# Base v1\n");
    const afterFailure = await service.readRuleContent("claude-global");
    expect(afterFailure.syncStatus).toBe("synced");
    expect(afterFailure.content).toBe("# Base v1\n");
    expect(afterFailure.versions).toEqual(baseRead.versions);
    expect(
      fs
        .readdirSync(path.dirname(claudePath))
        .filter((name) => name.includes(".ph-")),
    ).toEqual([]);

    // Remove SQLite fault -> retrying the exact same draft succeeds immediately (no false conflict)
    db.exec("DROP TRIGGER fail_rule_version_insert;");
    const retrySaved = await service.saveRuleContent(
      "claude-global",
      "# Draft that fails DB\n",
      { rejectOutOfSync: true },
    );
    expect(retrySaved.syncStatus).toBe("synced");
    expect(fs.readFileSync(claudePath, "utf8")).toBe(
      "# Draft that fails DB\n",
    );

    // Adjacent entry: resolveRuleConflict("use-managed") bound to expectedTargetFingerprint
    fs.writeFileSync(claudePath, "# shown-sync-external\n", "utf8");
    const syncRead = await service.readRuleContent("claude-global", {
      readonly: true,
    });
    expect(syncRead.syncStatus).toBe("out-of-sync");
    const shownSyncFp = syncRead.targetFingerprint!;

    // External changes again while user is on secondary confirmation dialog
    fs.writeFileSync(claudePath, "# unseen-sync-external\n", "utf8");
    const staleSyncErr = await service
      .resolveRuleConflict("claude-global", "use-managed", {
        expectedTargetFingerprint: shownSyncFp,
      })
      .catch((err: unknown) => err);
    expect(staleSyncErr).toBeInstanceOf(RuleOutOfSyncError);
    expect((staleSyncErr as RuleOutOfSyncError).targetContent).toBe(
      "# unseen-sync-external\n",
    );
    expect(fs.readFileSync(claudePath, "utf8")).toBe(
      "# unseen-sync-external\n",
    );

    const latestSyncFp = (staleSyncErr as RuleOutOfSyncError)
      .targetFingerprint!;
    const resolvedManaged = await service.resolveRuleConflict(
      "claude-global",
      "use-managed",
      { expectedTargetFingerprint: latestSyncFp },
    );
    expect(resolvedManaged.syncStatus).toBe("synced");
    expect(fs.readFileSync(claudePath, "utf8")).toBe(
      "# Draft that fails DB\n",
    );
  });

  it("preserves and recovers late writes through pre-opened file descriptors across all 4 carriers even after reopen", async () => {
    const { root, fakeHome, service } = createWorkspace("ph-rules-open-fd-");
    const userDataPath = path.join(root, "user-data");
    const pad512k = "L".repeat(512 * 1024);

    const carriers: Array<{
      ruleId:
        | "claude-global"
        | "cursor-global"
        | "workbuddy-global"
        | "alma-global";
      targetPath: string;
      seedFile?: () => void;
      baselineDraft: string;
      newDraft: string;
      makeExternalRaw: (label: string) => string;
      extractLogical: (raw: string) => string;
    }> = [
      {
        ruleId: "claude-global",
        targetPath: path.join(fakeHome, ".claude", "CLAUDE.md"),
        baselineDraft: `# Claude OpenFD Base\n${pad512k}\n`,
        newDraft: `# Claude OpenFD Draft\n${pad512k}\n`,
        makeExternalRaw: (label) => `# Claude OpenFD ${label}\n${pad512k}\n`,
        extractLogical: (raw) => raw,
      },
      {
        ruleId: "cursor-global",
        targetPath: path.join(fakeHome, ".cursor", "rules", "prompthub.mdc"),
        baselineDraft: `# Cursor OpenFD Base\n${pad512k}\n`,
        newDraft: `# Cursor OpenFD Draft\n${pad512k}\n`,
        makeExternalRaw: (label) =>
          `---\ndescription: OpenFD ${label}\nalwaysApply: false\n---\n# Cursor OpenFD ${label}\n${pad512k}\n`,
        extractLogical: (raw) => raw,
      },
      {
        ruleId: "workbuddy-global",
        targetPath: path.join(fakeHome, ".workbuddy", "settings.json"),
        seedFile: () => {
          fs.mkdirSync(path.join(fakeHome, ".workbuddy"), { recursive: true });
          fs.writeFileSync(
            path.join(fakeHome, ".workbuddy", "settings.json"),
            JSON.stringify({ theme: "dark" }, null, 2),
            "utf8",
          );
        },
        baselineDraft: `WB OpenFD Base ${pad512k}`,
        newDraft: `WB OpenFD Draft ${pad512k}`,
        makeExternalRaw: (label) =>
          JSON.stringify(
            {
              theme: "dark",
              personalization: { customPrompt: `WB OpenFD ${label} ${pad512k}` },
            },
            null,
            2,
          ),
        extractLogical: (raw) =>
          (JSON.parse(raw) as { personalization?: { customPrompt?: string } })
            .personalization?.customPrompt ?? "",
      },
      {
        ruleId: "alma-global",
        targetPath: path.join(fakeHome, ".config", "alma", "USER.md"),
        seedFile: () => {
          fs.mkdirSync(path.join(fakeHome, ".config", "alma"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(fakeHome, ".config", "alma", "USER.md"),
            "---\nowner: alice\n---\n# Profile\n",
            "utf8",
          );
        },
        baselineDraft: `Alma OpenFD Base ${pad512k}`,
        newDraft: `Alma OpenFD Draft ${pad512k}`,
        makeExternalRaw: (label) =>
          `---\nowner: alice\n---\n# Profile\n\n${ALMA_MANAGED_RULE_BLOCK_START}\nAlma OpenFD ${label} ${pad512k}\n${ALMA_MANAGED_RULE_BLOCK_END}\n`,
        extractLogical: (raw) => {
          const start = raw.indexOf(ALMA_MANAGED_RULE_BLOCK_START);
          const end = raw.indexOf(ALMA_MANAGED_RULE_BLOCK_END);
          if (start < 0 || end < 0) return "";
          return raw
            .slice(start + ALMA_MANAGED_RULE_BLOCK_START.length, end)
            .trim();
        },
      },
    ];

    const expectedAfterReopen = new Map<
      string,
      {
        targetPath: string;
        externalLogical: string;
        draftContent: string;
        originalIno: number;
        extractLogical: (raw: string) => string;
      }
    >();

    for (const entry of carriers) {
      entry.seedFile?.();
      await service.saveRuleContent(entry.ruleId, entry.baselineDraft, {
        rejectOutOfSync: false,
      });

      // Open the existing target inode BEFORE save begins (simulating an external editor holding an open fd)
      const originalIno = fs.lstatSync(entry.targetPath).ino;
      const preOpenedFd = fs.openSync(entry.targetPath, "r+");
      try {
        const saved = await service.saveRuleContent(
          entry.ruleId,
          entry.newDraft,
          { rejectOutOfSync: true },
        );
        expect(saved.syncStatus).toBe("synced");

        // No hidden temp/prior files pollute the target directory
        expect(
          fs
            .readdirSync(path.dirname(entry.targetPath))
            .filter((name) => name.includes(".ph-")),
        ).toEqual([]);

        // External editor writes late through the pre-opened fd, fsyncs, and closes AFTER save returned
        const lateRaw = entry.makeExternalRaw("LATE-WRITE");
        const lateBuf = Buffer.from(lateRaw, "utf8");
        fs.ftruncateSync(preOpenedFd, 0);
        fs.writeSync(preOpenedFd, lateBuf, 0, lateBuf.length, 0);
        fs.fsyncSync(preOpenedFd);

        // Readonly inspect must immediately see the late write as out-of-sync without touching disk
        const readonlyView = await service.readRuleContent(entry.ruleId, {
          readonly: true,
        });
        expect(readonlyView.syncStatus).toBe("out-of-sync");
        expect(readonlyView.targetContent).toBe(entry.extractLogical(lateRaw));

        expectedAfterReopen.set(entry.ruleId, {
          targetPath: entry.targetPath,
          externalLogical: entry.extractLogical(lateRaw),
          draftContent: entry.newDraft,
          originalIno,
          extractLogical: entry.extractLogical,
        });
      } finally {
        fs.closeSync(preOpenedFd);
      }
    }

    // Close DB and reopen a brand-new workspace service instance -> all 4 late writes must recover cleanly
    closeDatabase();
    resetRuntimePaths();
    configureRuntimePaths({ userDataPath });
    const reopenedDb = initDatabase();
    const reopenedService = createRulesWorkspaceService({
      getRulesDir,
      createRuleDb: () => new RuleDB(reopenedDb),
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
      getPlatformRootDir: (platform) =>
        platform.id === "alma"
          ? path.join(fakeHome, ".config", "alma")
          : path.join(fakeHome, `.${platform.id}`),
    });

    for (const [ruleId, expected] of expectedAfterReopen.entries()) {
      const recovered = await reopenedService.readRuleContent(
        ruleId as
          | "claude-global"
          | "cursor-global"
          | "workbuddy-global"
          | "alma-global",
      );
      expect(recovered.syncStatus).toBe("out-of-sync");
      expect(recovered.content).toBe(expected.draftContent);
      expect(recovered.targetContent).toBe(expected.externalLogical);
      expect(
        expected.extractLogical(fs.readFileSync(expected.targetPath, "utf8")),
      ).toBe(expected.externalLogical);
      expect(fs.lstatSync(expected.targetPath).ino).toBe(expected.originalIno);
    }
  }, 30000);

  it("never falls into sync-error + version-write when external deletion races with save across all 4 carriers", async () => {
    const { fakeHome, service } = createWorkspace("ph-rules-delete-race-");
    const pad512k = "D".repeat(512 * 1024);

    const targets: Array<{
      ruleId:
        | "claude-global"
        | "cursor-global"
        | "workbuddy-global"
        | "alma-global";
      targetPath: string;
      seed?: () => void;
    }> = [
      {
        ruleId: "claude-global",
        targetPath: path.join(fakeHome, ".claude", "CLAUDE.md"),
      },
      {
        ruleId: "cursor-global",
        targetPath: path.join(fakeHome, ".cursor", "rules", "prompthub.mdc"),
      },
      {
        ruleId: "workbuddy-global",
        targetPath: path.join(fakeHome, ".workbuddy", "settings.json"),
        seed: () => {
          fs.mkdirSync(path.join(fakeHome, ".workbuddy"), { recursive: true });
          fs.writeFileSync(
            path.join(fakeHome, ".workbuddy", "settings.json"),
            JSON.stringify({ theme: "dark" }, null, 2),
            "utf8",
          );
        },
      },
      {
        ruleId: "alma-global",
        targetPath: path.join(fakeHome, ".config", "alma", "USER.md"),
        seed: () => {
          fs.mkdirSync(path.join(fakeHome, ".config", "alma"), {
            recursive: true,
          });
          fs.writeFileSync(
            path.join(fakeHome, ".config", "alma", "USER.md"),
            "---\nowner: alice\n---\n# Profile\n",
            "utf8",
          );
        },
      },
    ];

    for (const target of targets) {
      target.seed?.();
      for (const delayMs of [0, 0.2, 0.5, 1, 2]) {
        await service.saveRuleContent(
          target.ruleId,
          `Base ${delayMs} ${pad512k}`,
          { rejectOutOfSync: false },
        );
        const before = await service.readRuleContent(target.ruleId);

        const deleter = spawn(
          process.execPath,
          [
            "-e",
            `
            const fs = require("node:fs");
            const targetPath = process.argv[1];
            const delayMs = Number(process.argv[2]);
            process.stdout.write("READY\\n");
            const start = process.hrtime.bigint();
            const waitNs = BigInt(Math.round(delayMs * 1e6));
            while (process.hrtime.bigint() - start < waitNs) {}
            try { fs.unlinkSync(targetPath); } catch {}
            `,
            target.targetPath,
            String(delayMs),
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );

        await new Promise<void>((resolve, reject) => {
          deleter.stdout.once("data", () => resolve());
          deleter.once("error", reject);
        });

        const outcome = await service
          .saveRuleContent(target.ruleId, `Draft ${delayMs} ${pad512k}`, {
            rejectOutOfSync: true,
          })
          .then((value) => ({ ok: true as const, value }))
          .catch((error: unknown) => ({ ok: false as const, error }));

        await new Promise<void>((resolve) => {
          if (deleter.exitCode !== null) {
            resolve();
            return;
          }
          deleter.once("exit", () => resolve());
        });

        if ("error" in outcome) {
          expect(outcome.error).toBeInstanceOf(RuleOutOfSyncError);
          expect((outcome.error as RuleOutOfSyncError).targetFingerprint).toBe(
            "v1:missing",
          );
          const after = await service.readRuleContent(target.ruleId, {
            readonly: true,
          });
          expect(after.versions).toEqual(before.versions);
          expect(after.content).toBe(before.content);
        } else {
          // Never misclassify mid-save ENOENT as sync-error while writing a new version!
          expect(outcome.value.syncStatus).not.toBe("sync-error");
          if (!fs.existsSync(target.targetPath)) {
            expect(outcome.value.syncStatus).toBe("target-missing");
          }
        }
      }
    }
  }, 30000);
});
