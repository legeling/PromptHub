import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AGENT_CONFIG_BACKUP_META_FILE,
  createEncryptedConfigBackup,
  createManagedAgentConfigBackup,
  createPlainConfigBackupFromFile,
  deleteManagedAgentConfigBackup,
  listManagedAgentConfigBackups,
  listSkillConflictBackups,
  pruneManagedAgentConfigBackups,
  pruneSkillConflictBackups,
  readEncryptedConfigBackup,
  restoreManagedAgentConfigBackup,
  SKILL_CONFLICT_BACKUPS_DIR_NAME,
  type AgentConfigEncryption,
} from "../src/index";

const temporaryRoots: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

function createMockEncryption(available = true): AgentConfigEncryption {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value: string) =>
      Buffer.from(`enc:${Buffer.from(value, "utf8").toString("base64")}`, "utf8"),
    decryptString: (value: Buffer) => {
      const text = value.toString("utf8");
      if (!text.startsWith("enc:")) {
        throw new Error("corrupt ciphertext");
      }
      return Buffer.from(text.slice(4), "base64").toString("utf8");
    },
  };
}

describe("unified agent config backup store (issue #203 slice 1)", () => {
  it("deduplicates identical encrypted backups per target while writing metadata without secrets", async () => {
    const backupRoot = await createTempDir("agent-backup-store-");
    const sourcePath = path.join(backupRoot, "..", "codex-config.toml");
    const encryption = createMockEncryption();
    const secretContent = 'api_key = "super-secret-value"\nmodel = "gpt-5"\n';

    const first = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath,
      content: secretContent,
      mode: "encrypted",
      encryption,
      now: new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(first).not.toBeNull();
    expect(first?.deduplicated).toBe(false);
    expect(first?.encrypted).toBe(true);

    const metaRaw = await fs.readFile(
      path.join(first!.entryDir, AGENT_CONFIG_BACKUP_META_FILE),
      "utf8",
    );
    expect(metaRaw).not.toContain("super-secret-value");
    expect(JSON.parse(metaRaw).sha256).toBe(first!.sha256);

    const second = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath,
      content: secretContent,
      mode: "encrypted",
      encryption,
      now: new Date("2026-12-01T00:05:00.000Z"),
    });
    expect(second?.deduplicated).toBe(true);
    expect(second?.backupId).toBe(first?.backupId);
    expect(second?.backupPath).toBe(first?.backupPath);

    // Existing createEncryptedConfigBackup wrapper also deduplicates transparently.
    const wrapperRef = await createEncryptedConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath,
      content: secretContent,
      encryption,
      now: new Date("2026-12-01T00:10:00.000Z"),
    });
    expect(wrapperRef).toBe(first?.backupPath);

    const listed = await listManagedAgentConfigBackups({
      backupRoot,
      agentId: "codex",
    });
    expect(listed.totalCount).toBe(1);
    await expect(
      readEncryptedConfigBackup({
        backupRoot,
        backupRef: first!.backupPath,
        encryption,
      }),
    ).resolves.toBe(secretContent);

    // Different content creates a new entry rather than overwriting.
    const third = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath,
      content: 'model = "gpt-5.2"\n',
      mode: "encrypted",
      encryption,
      now: new Date("2026-12-01T00:15:00.000Z"),
    });
    expect(third?.deduplicated).toBe(false);
    expect(third?.backupId).not.toBe(first?.backupId);
  });

  it("never reuses a corrupted backup payload during deduplication", async () => {
    const backupRoot = await createTempDir("agent-backup-corrupt-dedup-");
    const sourcePath = path.join(backupRoot, "..", "settings.json");
    const content = '{"model":"claude-sonnet"}\n';

    const first = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath,
      content,
      mode: "plain",
      now: new Date("2026-12-01T00:00:00.000Z"),
    });
    // Tamper with payload on disk while leaving metadata sha256 intact.
    await fs.writeFile(first!.backupPath, '{"model":"tampered"}\n', "utf8");

    const second = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath,
      content,
      mode: "plain",
      now: new Date("2026-12-01T00:01:00.000Z"),
    });
    expect(second?.deduplicated).toBe(false);
    expect(second?.backupId).not.toBe(first?.backupId);
    expect(await fs.readFile(second!.backupPath, "utf8")).toBe(content);
  });

  it("supports plain file backups with deduplication and legacy metadata-less directory compatibility", async () => {
    const workspace = await createTempDir("agent-backup-plain-");
    const backupRoot = path.join(workspace, "agent-config-backups");
    const configPath = path.join(workspace, "config.json");
    await fs.writeFile(configPath, '{"model":"v1"}\n', "utf8");

    // Pre-seed a legacy metadata-less backup matching current file content.
    const legacyDir = path.join(backupRoot, "cursor", "1700000000000");
    await fs.mkdir(legacyDir, { recursive: true });
    const legacyFile = path.join(legacyDir, "config.json");
    await fs.writeFile(legacyFile, '{"model":"v1"}\n', "utf8");

    const dedupAgainstLegacy = await createPlainConfigBackupFromFile({
      backupRoot,
      agentId: "cursor",
      sourcePath: configPath,
      now: new Date("2026-12-02T00:00:00.000Z"),
    });
    expect(dedupAgainstLegacy?.deduplicated).toBe(true);
    expect(dedupAgainstLegacy?.legacy).toBe(true);
    expect(dedupAgainstLegacy?.backupPath).toBe(legacyFile);

    // Update file -> new managed entry with metadata.
    await fs.writeFile(configPath, '{"model":"v2"}\n', "utf8");
    const created = await createPlainConfigBackupFromFile({
      backupRoot,
      agentId: "cursor",
      sourcePath: configPath,
      now: new Date("2026-12-02T01:00:00.000Z"),
    });
    expect(created?.deduplicated).toBe(false);
    expect(created?.legacy).toBe(false);

    const listed = await listManagedAgentConfigBackups({ backupRoot });
    expect(listed.totalCount).toBe(2);
    expect(listed.entries.map((item) => item.legacy)).toEqual([false, true]);
  });

  it("skips corrupt metadata entries fail-closed without crashing listing", async () => {
    const backupRoot = await createTempDir("agent-backup-bad-meta-");
    const valid = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: "/tmp/codex.toml",
      content: "a = 1\n",
      mode: "plain",
      now: new Date("2026-12-02T00:00:00.000Z"),
    });

    const corruptJsonDir = path.join(backupRoot, "codex", "corrupt-json");
    await fs.mkdir(corruptJsonDir, { recursive: true });
    await fs.writeFile(
      path.join(corruptJsonDir, AGENT_CONFIG_BACKUP_META_FILE),
      "{bad-json",
    );

    const traversalMetaDir = path.join(backupRoot, "codex", "traversal-meta");
    await fs.mkdir(traversalMetaDir, { recursive: true });
    await fs.writeFile(
      path.join(traversalMetaDir, AGENT_CONFIG_BACKUP_META_FILE),
      JSON.stringify({
        version: 1,
        kind: "agent-config-backup",
        backupId: "codex/traversal-meta",
        agentId: "codex",
        entryId: "traversal-meta",
        sourcePath: "/tmp/a.toml",
        fileName: "../escape.toml",
        encrypted: false,
        sha256: "a".repeat(64),
        contentBytes: 1,
        createdAt: "2026-12-02T00:00:00.000Z",
      }),
    );

    const listed = await listManagedAgentConfigBackups({ backupRoot });
    expect(listed.entries.map((entry) => entry.backupId)).toEqual([
      valid!.backupId,
    ]);
    expect(listed.skippedCorruptCount).toBe(2);
  });

  it("creates an automatic safety backup before controlled restore and rejects unsafe paths", async () => {
    const workspace = await createTempDir("agent-backup-restore-");
    const backupRoot = path.join(workspace, "agent-config-backups");
    const targetPath = path.join(workspace, "agent.toml");
    const encryption = createMockEncryption();

    const original = 'model = "gpt-5"\n';
    const modified = 'model = "broken-model"\n';
    const initialBackup = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: targetPath,
      content: original,
      mode: "encrypted",
      encryption,
      now: new Date("2026-12-01T00:00:00.000Z"),
    });
    await fs.writeFile(targetPath, modified, "utf8");

    // Failing encryption must abort before modifying target file.
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: initialBackup!.backupId,
        encryption: createMockEncryption(false),
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE");
    expect(await fs.readFile(targetPath, "utf8")).toBe(modified);

    // Controlled restore creates safety backup of modified file, then writes original back.
    const restored = await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: initialBackup!.backupId,
      encryption,
      now: new Date("2026-12-02T00:00:00.000Z"),
    });
    expect(restored.restoredPath).toBe(path.resolve(targetPath));
    expect(restored.safetyBackupId).not.toBeNull();
    expect(restored.safetyBackupDeduplicated).toBe(false);
    expect(await fs.readFile(targetPath, "utf8")).toBe(original);
    await expect(
      readEncryptedConfigBackup({
        backupRoot,
        backupRef: restored.safetyBackupPath!,
        encryption,
      }),
    ).resolves.toBe(modified);

    // Reject path traversal & symlink delete/restore.
    await expect(
      deleteManagedAgentConfigBackup({
        backupRoot,
        backupId: "../outside/123",
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");

    // Reject deleting an entry with active .tmp transaction file.
    await fs.writeFile(
      path.join(initialBackup!.entryDir, "writing.tmp"),
      "in-progress",
    );
    await expect(
      deleteManagedAgentConfigBackup({
        backupRoot,
        backupId: initialBackup!.backupId,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_IN_PROGRESS");
    await fs.rm(path.join(initialBackup!.entryDir, "writing.tmp"));

    const deleted = await deleteManagedAgentConfigBackup({
      backupRoot,
      backupId: initialBackup!.backupId,
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.freedBytes).toBeGreaterThan(0);

    // Legacy backup requires explicit targetPath when restoring.
    const legacyDir = path.join(backupRoot, "codex", "1700000000001");
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, "agent.toml"), "legacy = true\n");
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: "codex/1700000000001",
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_TARGET_REQUIRED");
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlink targets on plain backup and controlled restore",
    async () => {
      const workspace = await createTempDir("agent-backup-symlink-");
      const backupRoot = path.join(workspace, "agent-config-backups");
      const outsideFile = path.join(workspace, "outside.txt");
      const linkPath = path.join(workspace, "config-link.json");
      await fs.writeFile(outsideFile, "do-not-touch", "utf8");
      await fs.symlink(outsideFile, linkPath);

      await expect(
        createPlainConfigBackupFromFile({
          backupRoot,
          agentId: "cursor",
          sourcePath: linkPath,
        }),
      ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");

      const valid = await createManagedAgentConfigBackup({
        backupRoot,
        agentId: "cursor",
        sourcePath: path.join(workspace, "real.json"),
        content: '{"ok":true}',
        mode: "plain",
      });
      await expect(
        restoreManagedAgentConfigBackup({
          backupRoot,
          backupId: valid!.backupId,
          targetPath: linkPath,
        }),
      ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
      expect(await fs.readFile(outsideFile, "utf8")).toBe("do-not-touch");

      // Intermediate directory symlink inside backupRoot must also be rejected on read.
      const outsideDir = await createTempDir("agent-backup-outside-dir-");
      const outsideEnc = path.join(outsideDir, "secret.enc");
      await fs.writeFile(outsideEnc, JSON.stringify({ version: 1, payload: "ZW5jOg==" }));
      await fs.symlink(outsideDir, path.join(backupRoot, "symlink-agent"));
      await expect(
        readEncryptedConfigBackup({
          backupRoot,
          backupRef: path.join(backupRoot, "symlink-agent", "secret.enc"),
          encryption: createMockEncryption(),
        }),
      ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
    },
  );
});

describe("centralized agent config & skill conflict retention (issue #203 slice 1)", () => {
  it("prunes agent config backups by per-target count, age, and total bytes while always preserving newest per target", async () => {
    const backupRoot = await createTempDir("agent-backup-retention-");
    const targetA = path.join(backupRoot, "..", "a.json");
    const targetB = path.join(backupRoot, "..", "b.json");

    const aOldExpired = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: targetA,
      content: "a-expired-" + "x".repeat(400),
      mode: "plain",
      now: new Date("2026-06-01T00:00:00.000Z"),
    });
    const aMid = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: targetA,
      content: "a-mid-" + "x".repeat(400),
      mode: "plain",
      now: new Date("2026-08-20T00:00:00.000Z"),
    });
    const aNewest = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: targetA,
      content: "a-new-" + "x".repeat(400),
      mode: "plain",
      now: new Date("2026-08-24T00:00:00.000Z"),
    });
    const bOnlyExpired = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: targetB,
      content: "b-only-" + "y".repeat(400),
      mode: "plain",
      now: new Date("2026-01-01T00:00:00.000Z"),
    });

    // 1) Dry run reports removals without touching disk.
    const dry = await pruneManagedAgentConfigBackups(backupRoot, {
      now: new Date("2026-08-25T00:00:00.000Z"),
      maxPerTarget: 2,
      maxAgeMs: 30 * 24 * 60 * 60 * 1000,
      maxTotalBytes: 1,
      dryRun: true,
    });
    expect(dry.keptIds).toEqual(
      expect.arrayContaining([aNewest!.backupId, bOnlyExpired!.backupId]),
    );
    expect(dry.keptIds).toHaveLength(2);
    expect(dry.removedIds).toEqual(
      expect.arrayContaining([aOldExpired!.backupId, aMid!.backupId]),
    );
    expect((await listManagedAgentConfigBackups({ backupRoot })).totalCount).toBe(
      4,
    );

    // 2) Real run removes expired & over-budget optional entries but ALWAYS preserves newest per target (even expired bOnlyExpired).
    const applied = await pruneManagedAgentConfigBackups(backupRoot, {
      now: new Date("2026-08-25T00:00:00.000Z"),
      maxPerTarget: 2,
      maxAgeMs: 30 * 24 * 60 * 60 * 1000,
      maxTotalBytes: 1,
    });
    expect(applied.errors).toEqual([]);
    expect(applied.keptIds.sort()).toEqual(
      [aNewest!.backupId, bOnlyExpired!.backupId].sort(),
    );
    expect(applied.removedIds.sort()).toEqual(
      [aOldExpired!.backupId, aMid!.backupId].sort(),
    );
    expect(
      (await listManagedAgentConfigBackups({ backupRoot })).entries
        .map((entry) => entry.backupId)
        .sort(),
    ).toEqual([aNewest!.backupId, bOnlyExpired!.backupId].sort());
  });

  it("prunes skill-conflicts backups by per-target count, age, and total bytes while always keeping newest per skill", async () => {
    const backupsDir = await createTempDir("skill-conflict-retention-");
    const conflictRoot = path.join(backupsDir, SKILL_CONFLICT_BACKUPS_DIR_NAME);

    const makeConflict = async (
      platform: string,
      name: string,
      payloadSize: number,
    ) => {
      const dir = path.join(conflictRoot, platform, name);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "SKILL.md"),
        "s".repeat(payloadSize),
        "utf8",
      );
      return `${platform}/${name}`;
    };

    const oldWrite = await makeConflict(
      "codex",
      "write-2026-06-01T00-00-00-000Z",
      300,
    );
    const midWrite = await makeConflict(
      "codex",
      "write-2026-08-20T00-00-00-000Z",
      300,
    );
    const newWrite = await makeConflict(
      "codex",
      "write-2026-08-24T00-00-00-000Z",
      300,
    );
    const onlyReview = await makeConflict(
      "claude",
      "review-2026-01-01T00-00-00-000Z",
      300,
    );

    const pruned = await pruneSkillConflictBackups(backupsDir, {
      now: new Date("2026-08-25T00:00:00.000Z"),
      maxPerTarget: 2,
      maxAgeMs: 30 * 24 * 60 * 60 * 1000,
      maxTotalBytes: 1,
    });
    expect(pruned.errors).toEqual([]);
    expect(pruned.keptIds.sort()).toEqual([newWrite, onlyReview].sort());
    expect(pruned.removedIds.sort()).toEqual([midWrite, oldWrite].sort());
    expect((await listSkillConflictBackups(backupsDir)).map((e) => e.id).sort()).toEqual(
      [newWrite, onlyReview].sort(),
    );
  });
});
