import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase } from "@prompthub/db";

import { RuleDB, initDatabase } from "../src/database";
import {
  ALMA_MANAGED_RULE_BLOCK_END,
  ALMA_MANAGED_RULE_BLOCK_START,
} from "../src/rules-alma-profile";
import { getRulePriorQuarantineDir } from "../src/rules-prior-quarantine";
import {
  RuleOutOfSyncError,
  RuleRollbackIncompleteError,
  createRulesWorkspaceService,
} from "../src/rules-workspace";
import {
  configureRuntimePaths,
  getRulesDir,
  resetRuntimePaths,
} from "../src/runtime-paths";

const tempDirs: string[] = [];

type CarrierRuleId =
  | "claude-global"
  | "cursor-global"
  | "workbuddy-global"
  | "alma-global";

interface CarrierFixture {
  ruleId: CarrierRuleId;
  targetPath: string;
  seedFile?: () => void;
  makeManaged: (label: string, pad: string) => string;
  makeExternalRaw: (label: string, pad: string) => string;
  extractLogical: (raw: string) => string;
}

function buildWorkspaceService(fakeHome: string, db: ReturnType<typeof initDatabase>) {
  return createRulesWorkspaceService({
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
    getPlatformRootDir: (platform) =>
      platform.id === "alma"
        ? path.join(fakeHome, ".config", "alma")
        : path.join(fakeHome, `.${platform.id}`),
  });
}

function createWorkspace(prefix: string) {
  closeDatabase();
  resetRuntimePaths();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);
  const userDataPath = path.join(root, "user-data");
  const fakeHome = path.join(root, "home");
  fs.mkdirSync(userDataPath, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  configureRuntimePaths({ userDataPath });
  const db = initDatabase();
  return {
    root,
    userDataPath,
    fakeHome,
    db,
    service: buildWorkspaceService(fakeHome, db),
  };
}

function reopenWorkspace(userDataPath: string, fakeHome: string) {
  closeDatabase();
  resetRuntimePaths();
  configureRuntimePaths({ userDataPath });
  const db = initDatabase();
  return { db, service: buildWorkspaceService(fakeHome, db) };
}

function buildCarriers(fakeHome: string): CarrierFixture[] {
  return [
    {
      ruleId: "claude-global",
      targetPath: path.join(fakeHome, ".claude", "CLAUDE.md"),
      makeManaged: (label, pad) => `# Claude ${label}\n${pad}\n`,
      makeExternalRaw: (label, pad) => `# Claude EXT ${label}\n${pad}\n`,
      extractLogical: (raw) => raw,
    },
    {
      ruleId: "cursor-global",
      targetPath: path.join(fakeHome, ".cursor", "rules", "prompthub.mdc"),
      makeManaged: (label, pad) => `# Cursor ${label}\n${pad}\n`,
      makeExternalRaw: (label, pad) =>
        `---\ndescription: EXT ${label}\nalwaysApply: false\n---\n# Cursor EXT ${label}\n${pad}\n`,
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
      makeManaged: (label, pad) => `WB ${label} ${pad}`,
      makeExternalRaw: (label, pad) =>
        JSON.stringify(
          {
            theme: "dark",
            personalization: { customPrompt: `WB EXT ${label} ${pad}` },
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
      makeManaged: (label, pad) => `Alma ${label} ${pad}`,
      makeExternalRaw: (label, pad) =>
        `---\nowner: alice\n---\n# Profile\n\n${ALMA_MANAGED_RULE_BLOCK_START}\nAlma EXT ${label} ${pad}\n${ALMA_MANAGED_RULE_BLOCK_END}\n`,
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
}

function writeAndReadBackThroughFd(fd: number, raw: string): { nlink: number; readBack: string } {
  const buf = Buffer.from(raw, "utf8");
  fs.ftruncateSync(fd, 0);
  fs.writeSync(fd, buf, 0, buf.length, 0);
  fs.fsyncSync(fd);
  const readBuf = Buffer.alloc(buf.length);
  fs.readSync(fd, readBuf, 0, buf.length, 0);
  const stat = fs.fstatSync(fd);
  return { nlink: stat.nlink, readBack: readBuf.toString("utf8") };
}

function readRecoveredPriorContents(
  rulesDir: string,
  ruleId: CarrierRuleId,
): string[] {
  const recoveredDir = path.join(getRulePriorQuarantineDir(rulesDir), "recovered");
  if (!fs.existsSync(recoveredDir)) {
    return [];
  }
  const contents: string[] = [];
  for (const name of fs.readdirSync(recoveredDir)) {
    if (!name.endsWith(".meta.json")) {
      continue;
    }
    const meta = JSON.parse(
      fs.readFileSync(path.join(recoveredDir, name), "utf8"),
    ) as { ruleId?: string; priorFileName?: string };
    if (meta.ruleId !== ruleId || !meta.priorFileName) {
      continue;
    }
    const priorPath = path.join(recoveredDir, meta.priorFileName);
    if (fs.existsSync(priorPath)) {
      contents.push(fs.readFileSync(priorPath, "utf8"));
    }
  }
  return contents;
}

afterEach(() => {
  closeDatabase();
  resetRuntimePaths();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("rules prior quarantine dual-editor and retention protection", () => {
  it("preserves both Editor A and Editor B late writes across all 4 carriers (small and 512 KiB) without unlinking B", async () => {
    for (const pad of ["small", "B".repeat(512 * 1024)]) {
      const { userDataPath, fakeHome, service } = createWorkspace(
        "ph-rules-dual-editor-",
      );
      let activeService = service;
      const carriers = buildCarriers(fakeHome);

      for (const carrier of carriers) {
        carrier.seedFile?.();
        await activeService.saveRuleContent(
          carrier.ruleId,
          carrier.makeManaged("v1", pad),
          { rejectOutOfSync: false },
        );

        // Editor A opens original file before PromptHub saves v2
        const fdA = fs.openSync(carrier.targetPath, "r+");
        let fdB: number | null = null;
        try {
          const savedV2 = await activeService.saveRuleContent(
            carrier.ruleId,
            carrier.makeManaged("v2", pad),
            { rejectOutOfSync: true },
          );
          expect(savedV2.syncStatus).toBe("synced");

          // Editor B opens the newly placed v2 file
          fdB = fs.openSync(carrier.targetPath, "r+");

          // Editor A writes late, fsyncs, verifies nlink >= 1, and closes
          const rawA = carrier.makeExternalRaw("EDITOR-A", pad);
          const resultA = writeAndReadBackThroughFd(fdA, rawA);
          expect(resultA.readBack).toBe(rawA);
          expect(resultA.nlink).toBeGreaterThanOrEqual(1);
          fs.closeSync(fdA);

          // Reopen workspace and read -> restores Editor A onto targetPath while quarantining B's inode
          const reopened1 = reopenWorkspace(userDataPath, fakeHome);
          activeService = reopened1.service;
          const afterA = await activeService.readRuleContent(carrier.ruleId);
          expect(afterA.syncStatus).toBe("out-of-sync");
          expect(afterA.targetContent).toBe(carrier.extractLogical(rawA));

          // Editor B now writes late, fsyncs, reads back, and MUST still have nlink >= 1
          const rawB = carrier.makeExternalRaw("EDITOR-B", pad);
          const resultB = writeAndReadBackThroughFd(fdB, rawB);
          expect(resultB.readBack).toBe(rawB);
          expect(resultB.nlink).toBeGreaterThanOrEqual(1);
          fs.closeSync(fdB);
          fdB = null;

          // Reopen again -> Editor A stays on targetPath and Editor B is archived in recovered/
          const reopened2 = reopenWorkspace(userDataPath, fakeHome);
          activeService = reopened2.service;
          const afterB = await activeService.readRuleContent(carrier.ruleId);
          expect(afterB.syncStatus).toBe("out-of-sync");
          expect(
            carrier.extractLogical(fs.readFileSync(carrier.targetPath, "utf8")),
          ).toBe(carrier.extractLogical(rawA));

          const recoveredContents = readRecoveredPriorContents(getRulesDir(), carrier.ruleId);
          expect(
            recoveredContents.some(
              (item) =>
                carrier.extractLogical(item) === carrier.extractLogical(rawB),
            ),
          ).toBe(true);
        } finally {
          if (fdB !== null) {
            try {
              fs.closeSync(fdB);
            } catch {
              // ignore already closed
            }
          }
          try {
            fs.closeSync(fdA);
          } catch {
            // ignore already closed
          }
        }
      }
    }
  }, 60000);

  it("keeps grace-period priors intact across 9+ consecutive saves within 10 minutes for all 4 carriers", async () => {
    const pad512k = "R".repeat(512 * 1024);
    const { userDataPath, fakeHome, service } = createWorkspace(
      "ph-rules-9-saves-",
    );
    let activeService = service;
    const carriers = buildCarriers(fakeHome);

    for (const carrier of carriers) {
      carrier.seedFile?.();
      await activeService.saveRuleContent(
        carrier.ruleId,
        carrier.makeManaged("initial", pad512k),
        { rejectOutOfSync: false },
      );

      // External editor opens initial file and holds it across 9 consecutive PromptHub saves
      const fdInitial = fs.openSync(carrier.targetPath, "r+");
      try {
        for (let round = 1; round <= 9; round += 1) {
          const saved = await activeService.saveRuleContent(
            carrier.ruleId,
            carrier.makeManaged(`save-${round}`, pad512k),
            { rejectOutOfSync: true },
          );
          expect(saved.syncStatus).toBe("synced");
        }

        // Initial prior must STILL have nlink >= 1 (never prematurely pruned inside grace period)
        const lateRaw = carrier.makeExternalRaw("AFTER-9-SAVES", pad512k);
        const writeRes = writeAndReadBackThroughFd(fdInitial, lateRaw);
        expect(writeRes.readBack).toBe(lateRaw);
        expect(writeRes.nlink).toBeGreaterThanOrEqual(1);
      } finally {
        fs.closeSync(fdInitial);
      }

      const reopened = reopenWorkspace(userDataPath, fakeHome);
      activeService = reopened.service;
      await activeService.readRuleContent(carrier.ruleId);

      const recoveredContents = readRecoveredPriorContents(getRulesDir(), carrier.ruleId);
      expect(
        recoveredContents.some(
          (item) =>
            carrier.extractLogical(item) ===
            carrier.extractLogical(
              carrier.makeExternalRaw("AFTER-9-SAVES", pad512k),
            ),
        ),
      ).toBe(true);
    }
  }, 60000);

  it("retains Editor A prior across EEXIST placement conflict and across SQLite failure when Editor B replaces target", async () => {
    const { userDataPath, fakeHome, db, service } = createWorkspace(
      "ph-rules-eexist-and-rollback-",
    );
    let activeDb = db;
    let activeService = service;
    const carriers = buildCarriers(fakeHome);

    for (const carrier of carriers) {
      carrier.seedFile?.();
      await activeService.saveRuleContent(
        carrier.ruleId,
        carrier.makeManaged("base", "small"),
        { rejectOutOfSync: false },
      );
      const beforeEexist = await activeService.readRuleContent(carrier.ruleId);

      // 1. EEXIST conflict: A holds original fd; B places a brand-new file at targetPath right after renameSync moves A to quarantine
      const fdA1 = fs.openSync(carrier.targetPath, "r+");
      const rawB1 = carrier.makeExternalRaw("EEXIST-B", "small");
      const rawA1 = carrier.makeExternalRaw("EEXIST-A-LATE", "small");
      const origRenameSync = fs.renameSync;
      let injectedB1 = false;
      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((
        oldPath: fs.PathLike,
        newPath: fs.PathLike,
      ) => {
        origRenameSync(oldPath, newPath);
        if (
          !injectedB1 &&
          path.resolve(String(oldPath)) === path.resolve(carrier.targetPath)
        ) {
          injectedB1 = true;
          fs.writeFileSync(carrier.targetPath, rawB1, "utf8");
        }
      }) as typeof fs.renameSync;

      try {
        const conflictErr = await activeService
          .saveRuleContent(carrier.ruleId, carrier.makeManaged("draft-eexist", "small"), {
            rejectOutOfSync: true,
          })
          .catch((error: unknown) => error);
        expect(injectedB1).toBe(true);
        expect(conflictErr).toBeInstanceOf(RuleOutOfSyncError);
      } finally {
        (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync =
          origRenameSync;
      }

      // Target keeps B, versions unchanged, and A's pre-opened fd MUST still have nlink >= 1
      expect(
        carrier.extractLogical(fs.readFileSync(carrier.targetPath, "utf8")),
      ).toBe(carrier.extractLogical(rawB1));
      try {
        const writeA1 = writeAndReadBackThroughFd(fdA1, rawA1);
        expect(writeA1.readBack).toBe(rawA1);
        expect(writeA1.nlink).toBeGreaterThanOrEqual(1);
      } finally {
        fs.closeSync(fdA1);
      }

      const reopened1 = reopenWorkspace(userDataPath, fakeHome);
      activeDb = reopened1.db;
      activeService = reopened1.service;
      const readAfterEexist = await activeService.readRuleContent(carrier.ruleId);
      expect(readAfterEexist.versions).toEqual(beforeEexist.versions);
      expect(
        carrier.extractLogical(fs.readFileSync(carrier.targetPath, "utf8")),
      ).toBe(carrier.extractLogical(rawB1));
      expect(
        readRecoveredPriorContents(getRulesDir(), carrier.ruleId).some(
          (item) =>
            carrier.extractLogical(item) === carrier.extractLogical(rawA1),
        ),
      ).toBe(true);

      // 2. Existing file + SQLite publish failure while B replaces target before rollback
      await activeService.saveRuleContent(
        carrier.ruleId,
        carrier.makeManaged("base-rb", "small"),
        { rejectOutOfSync: false },
      );
      const beforeRollback = await activeService.readRuleContent(carrier.ruleId);
      const fdA2 = fs.openSync(carrier.targetPath, "r+");
      const rawB2 = carrier.makeExternalRaw("ROLLBACK-B", "small");
      const rawA2 = carrier.makeExternalRaw("ROLLBACK-A-LATE", "small");

      activeDb.exec(`
        CREATE TRIGGER fail_rule_version_for_quarantine_test
        BEFORE INSERT ON rule_versions
        BEGIN
          SELECT RAISE(ABORT, 'simulated sqlite rollback failure');
        END;
      `);

      const origLinkSync = fs.linkSync;
      let replacedWithB2 = false;
      (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = ((
        existingPath: fs.PathLike,
        newPath: fs.PathLike,
      ) => {
        origLinkSync(existingPath, newPath);
        if (
          !replacedWithB2 &&
          path.resolve(String(newPath)) === path.resolve(carrier.targetPath)
        ) {
          replacedWithB2 = true;
          fs.writeFileSync(carrier.targetPath, rawB2, "utf8");
        }
      }) as typeof fs.linkSync;

      try {
        await expect(
          activeService.saveRuleContent(
            carrier.ruleId,
            carrier.makeManaged("draft-rb", "small"),
            { rejectOutOfSync: true },
          ),
        ).rejects.toThrow("simulated sqlite rollback failure");
        expect(replacedWithB2).toBe(true);
      } finally {
        (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync =
          origLinkSync;
        activeDb.exec(
          "DROP TRIGGER IF EXISTS fail_rule_version_for_quarantine_test;",
        );
      }

      try {
        const writeA2 = writeAndReadBackThroughFd(fdA2, rawA2);
        expect(writeA2.readBack).toBe(rawA2);
        expect(writeA2.nlink).toBeGreaterThanOrEqual(1);
      } finally {
        fs.closeSync(fdA2);
      }

      const reopened2 = reopenWorkspace(userDataPath, fakeHome);
      activeDb = reopened2.db;
      activeService = reopened2.service;
      const readAfterRollback = await activeService.readRuleContent(
        carrier.ruleId,
      );
      expect(readAfterRollback.versions).toEqual(beforeRollback.versions);
      expect(
        carrier.extractLogical(fs.readFileSync(carrier.targetPath, "utf8")),
      ).toBe(carrier.extractLogical(rawB2));
      expect(
        readRecoveredPriorContents(getRulesDir(), carrier.ruleId).some(
          (item) =>
            carrier.extractLogical(item) === carrier.extractLogical(rawA2),
        ),
      ).toBe(true);
    }
  }, 60000);

  it("retains newly placed file in quarantine when first-create or missing-recreate SQLite publish fails", async () => {
    for (const mode of ["first-create", "missing-recreate"] as const) {
      const { userDataPath, fakeHome, db, service } = createWorkspace(
        `ph-rules-${mode}-rb-`,
      );
      let activeDb = db;
      let activeService = service;
      const carriers = buildCarriers(fakeHome);

      for (const carrier of carriers) {
        if (mode === "missing-recreate") {
          carrier.seedFile?.();
          await activeService.saveRuleContent(
            carrier.ruleId,
            carrier.makeManaged("old-base", "small"),
            { rejectOutOfSync: false },
          );
          fs.rmSync(carrier.targetPath, { force: true });
        }

        activeDb.exec(`
          CREATE TRIGGER fail_missing_publish
          BEFORE INSERT ON rule_versions
          BEGIN
            SELECT RAISE(ABORT, 'simulated missing publish failure');
          END;
        `);

        let openedNewFd: number | null = null;
        const origLinkSync = fs.linkSync;
        (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = ((
          existingPath: fs.PathLike,
          newPath: fs.PathLike,
        ) => {
          origLinkSync(existingPath, newPath);
          if (
            openedNewFd === null &&
            path.resolve(String(newPath)) === path.resolve(carrier.targetPath)
          ) {
            openedNewFd = fs.openSync(carrier.targetPath, "r+");
          }
        }) as typeof fs.linkSync;

        try {
          await expect(
            activeService.saveRuleContent(
              carrier.ruleId,
              carrier.makeManaged(`draft-${mode}`, "small"),
              { rejectOutOfSync: true },
            ),
          ).rejects.toThrow("simulated missing publish failure");
        } finally {
          (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync =
            origLinkSync;
          activeDb.exec("DROP TRIGGER IF EXISTS fail_missing_publish;");
        }

        // Target path cleanly rolled back to missing, while external fd MUST stay linked (nlink >= 1)
        expect(fs.existsSync(carrier.targetPath)).toBe(false);
        expect(openedNewFd).not.toBeNull();
        const rawLate = carrier.makeExternalRaw(`LATE-${mode}`, "small");
        try {
          const writeRes = writeAndReadBackThroughFd(openedNewFd!, rawLate);
          expect(writeRes.readBack).toBe(rawLate);
          expect(writeRes.nlink).toBeGreaterThanOrEqual(1);
        } finally {
          fs.closeSync(openedNewFd!);
        }

        const reopened = reopenWorkspace(userDataPath, fakeHome);
        activeDb = reopened.db;
        activeService = reopened.service;
        await activeService.readRuleContent(carrier.ruleId);
        expect(fs.existsSync(carrier.targetPath)).toBe(false);
        expect(
          readRecoveredPriorContents(getRulesDir(), carrier.ruleId).some(
            (item) =>
              carrier.extractLogical(item) === carrier.extractLogical(rawLate),
          ),
        ).toBe(true);
      }
    }
  }, 60000);

  it("rejects non-fallback quarantine directory errors (such as regular-file EEXIST) before displacing target or writing DB", async () => {
    const { fakeHome, service } = createWorkspace("ph-rules-bad-quarantine-");
    const carriers = buildCarriers(fakeHome);

    for (const carrier of carriers) {
      carrier.seedFile?.();
      await service.saveRuleContent(
        carrier.ruleId,
        carrier.makeManaged("v1", "small"),
        { rejectOutOfSync: false },
      );
    }

    // Replace .prior-quarantine with a regular file to trigger EEXIST/ENOTDIR on directory prep
    const quarantinePath = getRulePriorQuarantineDir(getRulesDir());
    fs.rmSync(quarantinePath, { recursive: true, force: true });
    fs.writeFileSync(quarantinePath, "blocking-regular-file", "utf8");

    for (const carrier of carriers) {
      const before = await service.readRuleContent(carrier.ruleId, {
        readonly: true,
      });
      const beforeRaw = fs.readFileSync(carrier.targetPath, "utf8");
      const fd = fs.openSync(carrier.targetPath, "r");
      try {
        await expect(
          service.saveRuleContent(
            carrier.ruleId,
            carrier.makeManaged("v2-blocked", "small"),
            { rejectOutOfSync: true },
          ),
        ).rejects.toThrow();

        // Original file was never displaced, never fell back to .ph-prior, nlink remains >= 1, versions unchanged
        expect(fs.fstatSync(fd).nlink).toBeGreaterThanOrEqual(1);
        expect(fs.readFileSync(carrier.targetPath, "utf8")).toBe(beforeRaw);
        expect(
          fs
            .readdirSync(path.dirname(carrier.targetPath))
            .filter((name) => name.includes(".ph-")),
        ).toEqual([]);
        const after = await service.readRuleContent(carrier.ruleId, {
          readonly: true,
        });
        expect(after.versions).toEqual(before.versions);
        expect(after.content).toBe(before.content);
      } finally {
        fs.closeSync(fd);
      }
    }
  }, 30000);

  it("preserves all four copies (A, B, C, and managed draft) when B writes and C occupies target during normal read recovery", async () => {
    const pad512k = "C".repeat(512 * 1024);
    const { userDataPath, fakeHome, service } = createWorkspace(
      "ph-rules-abc-recovery-",
    );
    let activeService = service;
    const carriers = buildCarriers(fakeHome);

    for (const carrier of carriers) {
      carrier.seedFile?.();
      await activeService.saveRuleContent(
        carrier.ruleId,
        carrier.makeManaged("v1", pad512k),
        { rejectOutOfSync: false },
      );

      // Editor A opens original file before PromptHub saves v2
      const fdA = fs.openSync(carrier.targetPath, "r+");
      let fdB: number | null = null;
      const managedDraftV2 = carrier.makeManaged("v2-draft", pad512k);
      const rawA = carrier.makeExternalRaw("RECOVER-A", pad512k);
      const rawB = carrier.makeExternalRaw("RECOVER-B", pad512k);
      const rawC = carrier.makeExternalRaw("RECOVER-C", pad512k);

      try {
        const savedV2 = await activeService.saveRuleContent(
          carrier.ruleId,
          managedDraftV2,
          { rejectOutOfSync: true },
        );
        expect(savedV2.syncStatus).toBe("synced");

        // Editor B opens the newly placed v2 file
        fdB = fs.openSync(carrier.targetPath, "r+");

        // Editor A writes late and closes
        const writeA = writeAndReadBackThroughFd(fdA, rawA);
        expect(writeA.readBack).toBe(rawA);
        expect(writeA.nlink).toBeGreaterThanOrEqual(1);
        fs.closeSync(fdA);

        // Readonly inspect detects A without mutating disk
        const readonlyCheck = await activeService.readRuleContent(
          carrier.ruleId,
          { readonly: true },
        );
        expect(readonlyCheck.syncStatus).toBe("out-of-sync");
        expect(readonlyCheck.targetContent).toBe(carrier.extractLogical(rawA));

        // During normal read recovery of A: right after target (B) is moved into quarantine,
        // B writes through its open fd AND process C places a new file at targetPath.
        const origRenameSync = fs.renameSync;
        let injectedBC = false;
        let bWriteResult: { nlink: number; readBack: string } | null = null;
        (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((
          oldPath: fs.PathLike,
          newPath: fs.PathLike,
        ) => {
          origRenameSync(oldPath, newPath);
          if (
            !injectedBC &&
            path.resolve(String(oldPath)) === path.resolve(carrier.targetPath)
          ) {
            injectedBC = true;
            bWriteResult = writeAndReadBackThroughFd(fdB!, rawB);
            fs.writeFileSync(carrier.targetPath, rawC, "utf8");
          }
        }) as typeof fs.renameSync;

        try {
          await activeService.readRuleContent(carrier.ruleId);
        } finally {
          (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync =
            origRenameSync;
        }

        expect(injectedBC).toBe(true);
        expect(bWriteResult?.readBack).toBe(rawB);
        expect(bWriteResult?.nlink).toBeGreaterThanOrEqual(1);
        // After recovery finishes, B's open fd MUST STILL have nlink >= 1 (never unlinked!)
        expect(fs.fstatSync(fdB).nlink).toBeGreaterThanOrEqual(1);
        fs.closeSync(fdB);
        fdB = null;

        // Reopen SQLite and assert destinations of A, B, C, and managed draft
        const reopened = reopenWorkspace(userDataPath, fakeHome);
        activeService = reopened.service;
        const finalRead = await activeService.readRuleContent(carrier.ruleId);

        // 1. Target path keeps C
        expect(
          carrier.extractLogical(fs.readFileSync(carrier.targetPath, "utf8")),
        ).toBe(carrier.extractLogical(rawC));
        expect(finalRead.targetContent).toBe(carrier.extractLogical(rawC));

        // 2. Managed draft v2 stays intact
        expect(finalRead.content).toBe(managedDraftV2);

        // 3 & 4. Both A and B are preserved in recovered/ with metadata
        const recoveredContents = readRecoveredPriorContents(
          getRulesDir(),
          carrier.ruleId,
        );
        expect(
          recoveredContents.some(
            (item) =>
              carrier.extractLogical(item) === carrier.extractLogical(rawA),
          ),
        ).toBe(true);
        expect(
          recoveredContents.some(
            (item) =>
              carrier.extractLogical(item) === carrier.extractLogical(rawB),
          ),
        ).toBe(true);
      } finally {
        if (fdB !== null) {
          try {
            fs.closeSync(fdB);
          } catch {
            // ignore already closed
          }
        }
        try {
          fs.closeSync(fdA);
        } catch {
          // ignore already closed
        }
      }
    }
  }, 60000);

  it("preserves B in recovered/ and C at target when first-create SQLite publish fails during concurrent B+C writes", async () => {
    const { userDataPath, fakeHome, db, service } = createWorkspace(
      "ph-rules-first-create-bc-",
    );
    let activeDb = db;
    let activeService = service;
    const carriers = buildCarriers(fakeHome);

    for (const carrier of carriers) {
      activeDb.exec(`
        CREATE TRIGGER fail_first_create_bc
        BEFORE INSERT ON rule_versions
        BEGIN
          SELECT RAISE(ABORT, 'simulated first-create bc failure');
        END;
      `);

      let fdB: number | null = null;
      const rawB = carrier.makeExternalRaw("FIRST-CREATE-B", "small");
      const rawC = carrier.makeExternalRaw("FIRST-CREATE-C", "small");
      const origLinkSync = fs.linkSync;
      const origRenameSync = fs.renameSync;
      let injectedBC = false;

      (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = ((
        existingPath: fs.PathLike,
        newPath: fs.PathLike,
      ) => {
        origLinkSync(existingPath, newPath);
        if (
          fdB === null &&
          path.resolve(String(newPath)) === path.resolve(carrier.targetPath)
        ) {
          fdB = fs.openSync(carrier.targetPath, "r+");
        }
      }) as typeof fs.linkSync;

      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((
        oldPath: fs.PathLike,
        newPath: fs.PathLike,
      ) => {
        origRenameSync(oldPath, newPath);
        if (
          !injectedBC &&
          fdB !== null &&
          path.resolve(String(oldPath)) === path.resolve(carrier.targetPath)
        ) {
          injectedBC = true;
          const resB = writeAndReadBackThroughFd(fdB, rawB);
          expect(resB.readBack).toBe(rawB);
          expect(resB.nlink).toBeGreaterThanOrEqual(1);
          fs.writeFileSync(carrier.targetPath, rawC, "utf8");
        }
      }) as typeof fs.renameSync;

      try {
        await expect(
          activeService.saveRuleContent(
            carrier.ruleId,
            carrier.makeManaged("first-draft", "small"),
            { rejectOutOfSync: true },
          ),
        ).rejects.toThrow("simulated first-create bc failure");
      } finally {
        (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync =
          origLinkSync;
        (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync =
          origRenameSync;
        activeDb.exec("DROP TRIGGER IF EXISTS fail_first_create_bc;");
      }

      expect(injectedBC).toBe(true);
      expect(fdB).not.toBeNull();
      expect(fs.fstatSync(fdB!).nlink).toBeGreaterThanOrEqual(1);
      fs.closeSync(fdB!);

      // Verify SQLite rules & versions tables stayed empty right after failed publish
      const ruleDbBeforeReopen = new RuleDB(activeDb);
      expect(ruleDbBeforeReopen.getById(carrier.ruleId)).toBeNull();
      expect(ruleDbBeforeReopen.readVersions(carrier.ruleId)).toEqual([]);

      // Target keeps C, DB stays empty before bootstrap, and B is archived in recovered/
      const reopened = reopenWorkspace(userDataPath, fakeHome);
      activeDb = reopened.db;
      activeService = reopened.service;
      expect(new RuleDB(activeDb).getById(carrier.ruleId)).toBeNull();
      expect(new RuleDB(activeDb).readVersions(carrier.ruleId)).toEqual([]);
      expect(
        carrier.extractLogical(fs.readFileSync(carrier.targetPath, "utf8")),
      ).toBe(carrier.extractLogical(rawC));
      const readonlyBack = await activeService.readRuleContent(carrier.ruleId, {
        readonly: true,
      });
      expect(readonlyBack.versions).toEqual([]);
      expect(readonlyBack.managedExists).toBe(false);
      expect(readonlyBack.targetContent).toBe(carrier.extractLogical(rawC));
      expect(
        readRecoveredPriorContents(getRulesDir(), carrier.ruleId).some(
          (item) =>
            carrier.extractLogical(item) === carrier.extractLogical(rawB),
        ),
      ).toBe(true);
    }
  }, 60000);

  it("preserves target file without .ph-rollback deletion and reports incomplete rollback when quarantine dir becomes blocked before rollback", async () => {
    const { userDataPath, fakeHome, db, service } = createWorkspace(
      "ph-rules-rollback-quarantine-blocked-",
    );
    let activeDb = db;
    let activeService = service;
    const carriers = buildCarriers(fakeHome);

    for (const carrier of carriers) {
      const quarantinePath = getRulePriorQuarantineDir(getRulesDir());
      // Ensure clean quarantine directory before preflight
      fs.rmSync(quarantinePath, { recursive: true, force: true });

      activeDb.exec(`
        CREATE TRIGGER fail_dual_fault_publish
        BEFORE INSERT ON rule_versions
        BEGIN
          SELECT RAISE(ABORT, 'simulated dual-fault sqlite failure');
        END;
      `);

      let fdB: number | null = null;
      const origLinkSync = fs.linkSync;
      (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = ((
        existingPath: fs.PathLike,
        newPath: fs.PathLike,
      ) => {
        origLinkSync(existingPath, newPath);
        if (
          fdB === null &&
          path.resolve(String(newPath)) === path.resolve(carrier.targetPath)
        ) {
          fdB = fs.openSync(carrier.targetPath, "r+");
          // Block the empty quarantine directory with a regular file after target placement
          fs.rmSync(quarantinePath, { recursive: true, force: true });
          fs.writeFileSync(quarantinePath, "blocking-file-before-rollback", "utf8");
        }
      }) as typeof fs.linkSync;

      try {
        await expect(
          activeService.saveRuleContent(
            carrier.ruleId,
            carrier.makeManaged("dual-fault-draft", "small"),
            { rejectOutOfSync: true },
          ),
        ).rejects.toThrow(/rollback incomplete/i);
      } finally {
        (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync =
          origLinkSync;
        activeDb.exec("DROP TRIGGER IF EXISTS fail_dual_fault_publish;");
      }

      // No .ph-rollback fallback file created; target preserved in place and fdB still linked
      expect(
        fs
          .readdirSync(path.dirname(carrier.targetPath))
          .filter((name) => name.includes(".ph-")),
      ).toEqual([]);
      expect(fdB).not.toBeNull();
      const rawLateB = carrier.makeExternalRaw("DUAL-FAULT-LATE-B", "small");
      try {
        const writeB = writeAndReadBackThroughFd(fdB!, rawLateB);
        expect(writeB.readBack).toBe(rawLateB);
        expect(writeB.nlink).toBeGreaterThanOrEqual(1);
      } finally {
        fs.closeSync(fdB!);
      }

      // Rules and history tables stayed empty after failed publish
      expect(new RuleDB(activeDb).getById(carrier.ruleId)).toBeNull();
      expect(new RuleDB(activeDb).readVersions(carrier.ruleId)).toEqual([]);

      // Restore quarantine directory, reopen DB, and verify B's late write is still recoverable
      fs.rmSync(quarantinePath, { recursive: true, force: true });
      const reopened = reopenWorkspace(userDataPath, fakeHome);
      activeDb = reopened.db;
      activeService = reopened.service;
      expect(new RuleDB(activeDb).getById(carrier.ruleId)).toBeNull();
      expect(new RuleDB(activeDb).readVersions(carrier.ruleId)).toEqual([]);
      const readonlyRecovered = await activeService.readRuleContent(
        carrier.ruleId,
        { readonly: true },
      );
      expect(readonlyRecovered.versions).toEqual([]);
      expect(readonlyRecovered.managedExists).toBe(false);
      expect(readonlyRecovered.targetContent).toBe(
        carrier.extractLogical(rawLateB),
      );
      const recoveredRead = await activeService.readRuleContent(carrier.ruleId);
      expect(recoveredRead.content).toBe(carrier.extractLogical(rawLateB));
      expect(
        carrier.extractLogical(fs.readFileSync(carrier.targetPath, "utf8")),
      ).toBe(carrier.extractLogical(rawLateB));
    }
  }, 60000);

  it("reports RuleRollbackIncompleteError with EACCES and target path when target becomes unreadable before rollback (first-create and existing)", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      return;
    }

    for (const mode of ["first-create", "existing"] as const) {
      const { userDataPath, fakeHome, db, service } = createWorkspace(
        `ph-rules-unreadable-rb-${mode}-`,
      );
      let activeDb = db;
      let activeService = service;
      const carriers = buildCarriers(fakeHome);

      for (const carrier of carriers) {
        if (mode === "existing") {
          carrier.seedFile?.();
          await activeService.saveRuleContent(
            carrier.ruleId,
            carrier.makeManaged("v1-base", "small"),
            { rejectOutOfSync: false },
          );
        }

        const beforeVersions = new RuleDB(activeDb).readVersions(carrier.ruleId);
        activeDb.exec(`
          CREATE TRIGGER fail_unreadable_rollback
          BEFORE INSERT ON rule_versions
          BEGIN
            SELECT RAISE(ABORT, 'qa-db-failure');
          END;
        `);

        const origLinkSync = fs.linkSync;
        const origChmodSync = fs.chmodSync;
        let madeUnreadable = false;
        if (mode === "first-create") {
          (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync = ((
            existingPath: fs.PathLike,
            newPath: fs.PathLike,
          ) => {
            origLinkSync(existingPath, newPath);
            if (
              !madeUnreadable &&
              path.resolve(String(newPath)) === path.resolve(carrier.targetPath)
            ) {
              madeUnreadable = true;
              // Make placed target write-only so rollback readFileSync hits real EACCES
              origChmodSync(carrier.targetPath, 0o200);
            }
          }) as typeof fs.linkSync;
        } else {
          (fs as unknown as { chmodSync: typeof fs.chmodSync }).chmodSync = ((
            target: fs.PathLike,
            fileMode: fs.Mode,
          ) => {
            origChmodSync(target, fileMode);
            if (
              !madeUnreadable &&
              path.resolve(String(target)) === path.resolve(carrier.targetPath)
            ) {
              madeUnreadable = true;
              // Flip target to write-only right after commit mode restore, before SQLite failure & rollback
              origChmodSync(carrier.targetPath, 0o200);
            }
          }) as typeof fs.chmodSync;
        }

        const unsavedDraft = carrier.makeManaged(`unreadable-draft-${mode}`, "small");
        let caught: unknown;
        try {
          await activeService.saveRuleContent(carrier.ruleId, unsavedDraft, {
            rejectOutOfSync: true,
          });
        } catch (error) {
          caught = error;
        } finally {
          (fs as unknown as { linkSync: typeof fs.linkSync }).linkSync =
            origLinkSync;
          (fs as unknown as { chmodSync: typeof fs.chmodSync }).chmodSync =
            origChmodSync;
          activeDb.exec("DROP TRIGGER IF EXISTS fail_unreadable_rollback;");
        }

        expect(madeUnreadable).toBe(true);
        expect(caught).toBeInstanceOf(RuleRollbackIncompleteError);
        const incompleteErr = caught as RuleRollbackIncompleteError;
        expect(incompleteErr.code).toBe("RULE_ROLLBACK_INCOMPLETE");
        expect(incompleteErr.rollbackIncomplete).toBe(true);
        expect(incompleteErr.rollbackCode).toBe("EACCES");
        expect(incompleteErr.targetPath).toBe(path.resolve(carrier.targetPath));
        expect(incompleteErr.message).toContain("qa-db-failure");
        expect(incompleteErr.message).toContain("rollback incomplete");
        expect(incompleteErr.message).toContain("EACCES");
        expect(incompleteErr.message).toContain(path.resolve(carrier.targetPath));

        // While unreadable, readonly inspection reports sync-error without clobbering DB
        const whileUnreadable = await activeService.readRuleContent(
          carrier.ruleId,
          { readonly: true },
        );
        expect(whileUnreadable.syncStatus).toBe("sync-error");

        // Restore read permission and reopen DB: disk holds unsaved draft, DB kept prior versions -> out-of-sync
        fs.chmodSync(carrier.targetPath, 0o644);
        const reopened = reopenWorkspace(userDataPath, fakeHome);
        activeDb = reopened.db;
        activeService = reopened.service;

        const afterRestorePerm = await activeService.readRuleContent(
          carrier.ruleId,
          { readonly: true },
        );
        expect(afterRestorePerm.syncStatus).toBe("out-of-sync");
        expect(afterRestorePerm.versions).toEqual(beforeVersions);
        expect(
          carrier.extractLogical(fs.readFileSync(carrier.targetPath, "utf8")),
        ).toContain(`unreadable-draft-${mode}`);
      }
    }
  }, 60000);
});
