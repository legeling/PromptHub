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
import { createRulesWorkspaceService } from "../src/rules-workspace";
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
});
