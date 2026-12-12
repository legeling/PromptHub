import { createHash } from "node:crypto";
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
  hasActiveBackupTempFiles,
  listManagedAgentConfigBackups,
  listSkillConflictBackups,
  pruneManagedAgentConfigBackups,
  pruneSkillConflictBackups,
  readEncryptedConfigBackup,
  restoreManagedAgentConfigBackup,
  SKILL_CONFLICT_BACKUPS_DIR_NAME,
  verifyManagedAgentConfigBackupIntegrity,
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
        targetPath,
        encryption: createMockEncryption(false),
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE");
    expect(await fs.readFile(targetPath, "utf8")).toBe(modified);

    // Controlled restore creates safety backup of modified file, then writes original back.
    const restored = await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: initialBackup!.backupId,
      allowedTargetPaths: [targetPath],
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
    expect(
      (await listSkillConflictBackups(backupsDir)).map((e) => e.id).sort(),
    ).toEqual([newWrite, onlyReview].sort());
  });

  it("protects the oldest intact plain and encrypted safety points when the newest backup is corrupted (P1-1)", async () => {
    const workspace = await createTempDir("agent-backup-corrupt-newest-");
    const backupRoot = path.join(workspace, "agent-config-backups");
    const plainSource = path.join(workspace, "plain-config.json");
    const encSource = path.join(workspace, "secret-config.toml");
    const encryption = createMockEncryption(true);

    const oldPlain = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath: plainSource,
      content: '{"model":"old-ok"}\n',
      mode: "plain",
      now: new Date("2026-07-01T00:00:00.000Z"),
    });
    const newPlain = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath: plainSource,
      content: '{"model":"new-v2"}\n',
      mode: "plain",
      now: new Date("2026-08-24T00:00:00.000Z"),
    });
    // Equal-length tamper on newest plain backup so file size still matches contentBytes.
    await fs.writeFile(newPlain!.backupPath, '{"model":"BAD-v2"}\n', "utf8");

    const oldEnc = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: encSource,
      content: 'token = "old-secret"\n',
      mode: "encrypted",
      encryption,
      now: new Date("2026-07-01T00:00:00.000Z"),
    });
    const newEnc = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: encSource,
      content: 'token = "new-secret"\n',
      mode: "encrypted",
      encryption,
      now: new Date("2026-08-24T00:00:00.000Z"),
    });
    // Flip a byte inside the base64 ciphertext payload so JSON stays valid but decryption fails.
    const rawEncJson = JSON.parse(
      await fs.readFile(newEnc!.backupPath, "utf8"),
    ) as { version: 1; payload: string };
    const tamperedBytes = Buffer.from(rawEncJson.payload, "base64");
    tamperedBytes[0] = tamperedBytes[0] ^ 0xff;
    await fs.writeFile(
      newEnc!.backupPath,
      JSON.stringify({
        version: 1,
        payload: tamperedBytes.toString("base64"),
      }),
      "utf8",
    );

    // 1) Without encryption: plain corrupt newest is skipped and old plain is protected;
    //    encrypted target is conservatively skipped from pruning altogether.
    const prunedWithoutEncryption = await pruneManagedAgentConfigBackups(
      backupRoot,
      {
        now: new Date("2026-08-25T00:00:00.000Z"),
      },
    );
    expect(prunedWithoutEncryption.removedIds).toEqual([]);
    expect(prunedWithoutEncryption.skippedCorruptCount).toBe(1);
    expect(prunedWithoutEncryption.keptIds).toContain(oldPlain!.backupId);
    expect(prunedWithoutEncryption.keptIds).toContain(oldEnc!.backupId);
    expect(prunedWithoutEncryption.keptIds).toContain(newEnc!.backupId);

    // 2) With unavailable encryption: still conservatively skips encrypted target.
    const prunedUnavailableEncryption = await pruneManagedAgentConfigBackups(
      backupRoot,
      {
        now: new Date("2026-08-25T00:00:00.000Z"),
        maxPerTarget: 1,
        maxTotalBytes: 1,
        encryption: createMockEncryption(false),
      },
    );
    expect(prunedUnavailableEncryption.removedIds).toEqual([]);
    expect(prunedUnavailableEncryption.keptIds).toContain(oldPlain!.backupId);
    expect(prunedUnavailableEncryption.keptIds).toContain(oldEnc!.backupId);

    // 3) With working encryption: detects flipped ciphertext as corrupt and protects old encrypted safety point.
    const prunedWithEncryption = await pruneManagedAgentConfigBackups(
      backupRoot,
      {
        now: new Date("2026-08-25T00:00:00.000Z"),
        encryption,
      },
    );
    expect(prunedWithEncryption.removedIds).toEqual([]);
    expect(prunedWithEncryption.skippedCorruptCount).toBe(2);
    expect(prunedWithEncryption.keptIds.sort()).toEqual(
      [oldPlain!.backupId, oldEnc!.backupId].sort(),
    );

    // Both preserved older safety points remain fully restorable.
    const restoredPlain = await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: oldPlain!.backupId,
      targetPath: plainSource,
    });
    expect(restoredPlain.restoredPath).toBe(path.resolve(plainSource));
    expect(await fs.readFile(plainSource, "utf8")).toBe('{"model":"old-ok"}\n');

    const restoredEnc = await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: oldEnc!.backupId,
      allowedTargetPaths: [encSource],
      encryption,
    });
    expect(restoredEnc.restoredPath).toBe(path.resolve(encSource));
    expect(await fs.readFile(encSource, "utf8")).toBe('token = "old-secret"\n');
  });

  it("never lets empty or .tmp skill conflict directories displace the sole valid SKILL.md safety point (P1-1)", async () => {
    const backupsDir = await createTempDir("skill-conflict-safety-");
    const conflictRoot = path.join(
      backupsDir,
      SKILL_CONFLICT_BACKUPS_DIR_NAME,
      "codex",
    );

    const oldValidDir = path.join(
      conflictRoot,
      "write-2026-06-01T00-00-00-000Z",
    );
    const emptyNewDir = path.join(
      conflictRoot,
      "write-2026-08-24T00-00-00-000Z",
    );
    const tmpOnlyNewDir = path.join(
      conflictRoot,
      "write-2026-08-24T12-00-00-000Z",
    );
    const nestedTmpDir = path.join(
      conflictRoot,
      "write-2026-08-24T18-00-00-000Z",
    );

    await fs.mkdir(oldValidDir, { recursive: true });
    await fs.writeFile(
      path.join(oldValidDir, "SKILL.md"),
      "# Valid Skill Backup\n",
      "utf8",
    );

    await fs.mkdir(emptyNewDir, { recursive: true });

    await fs.mkdir(tmpOnlyNewDir, { recursive: true });
    await fs.writeFile(
      path.join(tmpOnlyNewDir, "SKILL.md.tmp"),
      "partial",
      "utf8",
    );

    await fs.mkdir(path.join(nestedTmpDir, "assets"), { recursive: true });
    await fs.writeFile(path.join(nestedTmpDir, "SKILL.md"), "# Partial\n");
    await fs.writeFile(
      path.join(nestedTmpDir, "assets", "part.tmp"),
      "writing",
      "utf8",
    );

    const pruned = await pruneSkillConflictBackups(backupsDir, {
      now: new Date("2026-08-25T00:00:00.000Z"),
    });
    expect(pruned.errors).toEqual([]);
    expect(pruned.removedIds).toEqual([]);
    expect(pruned.keptIds).toContain("codex/write-2026-06-01T00-00-00-000Z");
    expect(await fs.readFile(path.join(oldValidDir, "SKILL.md"), "utf8")).toBe(
      "# Valid Skill Backup\n",
    );
  });

  it("handles concurrent writes for the same target and different files with exclusive atomic publishing (P1-2)", async () => {
    const workspace = await createTempDir("agent-backup-concurrent-");
    const backupRoot = path.join(workspace, "agent-config-backups");
    const sameTarget = path.join(workspace, "config.json");

    const seenIds = new Set<string>();
    for (let round = 0; round < 10; round += 1) {
      const contentA = JSON.stringify({
        round,
        variant: "A",
      });
      const contentB = JSON.stringify({
        round,
        variant: "B",
      });
      const [resultA, resultB] = await Promise.all([
        createManagedAgentConfigBackup({
          backupRoot,
          agentId: "codex",
          sourcePath: sameTarget,
          content: contentA,
          mode: "plain",
        }),
        createManagedAgentConfigBackup({
          backupRoot,
          agentId: "codex",
          sourcePath: sameTarget,
          content: contentB,
          mode: "plain",
        }),
      ]);
      expect(resultA).not.toBeNull();
      expect(resultB).not.toBeNull();
      expect(resultA!.backupId).not.toBe(resultB!.backupId);
      seenIds.add(resultA!.backupId);
      seenIds.add(resultB!.backupId);

      const diskA = await fs.readFile(resultA!.backupPath);
      const diskB = await fs.readFile(resultB!.backupPath);
      expect(createHash("sha256").update(diskA).digest("hex")).toBe(
        resultA!.sha256,
      );
      expect(createHash("sha256").update(diskB).digest("hex")).toBe(
        resultB!.sha256,
      );
    }
    expect(seenIds.size).toBe(20);

    // Concurrent writes for two different files with identical timestamp must stay isolated.
    const fixedNow = new Date("2026-12-03T00:00:00.000Z");
    const [fileA, fileB] = await Promise.all([
      createManagedAgentConfigBackup({
        backupRoot,
        agentId: "cursor",
        sourcePath: path.join(workspace, "a.json"),
        content: '{"file":"a"}\n',
        mode: "plain",
        now: fixedNow,
      }),
      createManagedAgentConfigBackup({
        backupRoot,
        agentId: "cursor",
        sourcePath: path.join(workspace, "b.json"),
        content: '{"file":"b"}\n',
        mode: "plain",
        now: fixedNow,
      }),
    ]);
    expect(fileA!.entryDir).not.toBe(fileB!.entryDir);

    const listedCursor = await listManagedAgentConfigBackups({
      backupRoot,
      agentId: "cursor",
    });
    expect(listedCursor.totalCount).toBe(2);
    expect(listedCursor.skippedCorruptCount).toBe(0);

    // No leftover .staging-*.tmp directories.
    const rawCursorEntries = await fs.readdir(path.join(backupRoot, "cursor"));
    expect(rawCursorEntries.some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("rejects tampered sourcePath traversal, basename/mode mismatch, and untrusted restore targets (P1-3)", async () => {
    const workspace = await createTempDir("agent-backup-source-guard-");
    const backupRoot = path.join(workspace, "agent-config-backups");
    const realConfig = path.join(workspace, "external", "config.json");
    const unrelatedFile = path.join(workspace, "unrelated", "other.json");
    const unrelatedSameName = path.join(workspace, "unrelated", "config.json");

    await fs.mkdir(path.dirname(realConfig), { recursive: true });
    await fs.mkdir(path.dirname(unrelatedFile), { recursive: true });
    await fs.writeFile(unrelatedFile, '{"keep":"unrelated"}\n', "utf8");
    await fs.writeFile(unrelatedSameName, '{"keep":"same-name"}\n', "utf8");

    const created = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath: realConfig,
      content: '{"model":"safe"}\n',
      mode: "plain",
      now: new Date("2026-12-01T00:00:00.000Z"),
    });

    // 1) Tamper metadata sourcePath with traversal + mismatched basename.
    const metaPath = path.join(
      created!.entryDir,
      AGENT_CONFIG_BACKUP_META_FILE,
    );
    const originalMeta = JSON.parse(
      await fs.readFile(metaPath, "utf8"),
    ) as Record<string, unknown>;
    await fs.writeFile(
      metaPath,
      JSON.stringify({
        ...originalMeta,
        sourcePath: path.join(workspace, "external") + "/../unrelated/other.json",
      }),
      "utf8",
    );

    const listedTraversal = await listManagedAgentConfigBackups({ backupRoot });
    expect(listedTraversal.totalCount).toBe(0);
    expect(listedTraversal.skippedCorruptCount).toBe(1);
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: created!.backupId,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_INVALID");
    expect(await fs.readFile(unrelatedFile, "utf8")).toBe(
      '{"keep":"unrelated"}\n',
    );

    // 2) Tamper metadata sourcePath to canonical path whose basename differs from fileName.
    await fs.writeFile(
      metaPath,
      JSON.stringify({
        ...originalMeta,
        sourcePath: unrelatedFile,
      }),
      "utf8",
    );
    expect(
      (await listManagedAgentConfigBackups({ backupRoot })).skippedCorruptCount,
    ).toBe(1);
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: created!.backupId,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_INVALID");

    // 3) Restore valid metadata, then test targetPath mismatch and allowedTargetPaths allowlist.
    await fs.writeFile(metaPath, JSON.stringify(originalMeta), "utf8");
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: created!.backupId,
        targetPath: unrelatedSameName,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: created!.backupId,
        allowedTargetPaths: [unrelatedSameName],
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
    expect(await fs.readFile(unrelatedSameName, "utf8")).toBe(
      '{"keep":"same-name"}\n',
    );

    const allowedRestore = await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: created!.backupId,
      allowedTargetPaths: [realConfig],
    });
    expect(allowedRestore.restoredPath).toBe(path.resolve(realConfig));
    expect(await fs.readFile(realConfig, "utf8")).toBe('{"model":"safe"}\n');
  });

  it("preserves UTF-16LE BOM bytes losslessly across plain backup, deduplication, and restore safety points (P1-5)", async () => {
    const workspace = await createTempDir("agent-backup-utf16-");
    const backupRoot = path.join(workspace, "agent-config-backups");
    const targetPath = path.join(workspace, "settings.json");

    const utf16Original = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('{"model":"a"}\n', "utf16le"),
    ]);
    const utf16Modified = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('{"model":"bb"}\n', "utf16le"),
    ]);
    expect(utf16Original.length).toBe(30);

    await fs.writeFile(targetPath, utf16Original);
    const first = await createPlainConfigBackupFromFile({
      backupRoot,
      agentId: "cursor",
      sourcePath: targetPath,
      now: new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(first).not.toBeNull();
    expect(first!.contentBytes).toBe(30);
    expect((await fs.readFile(first!.backupPath)).equals(utf16Original)).toBe(
      true,
    );

    const deduped = await createPlainConfigBackupFromFile({
      backupRoot,
      agentId: "cursor",
      sourcePath: targetPath,
      now: new Date("2026-12-01T01:00:00.000Z"),
    });
    expect(deduped?.deduplicated).toBe(true);
    expect(deduped?.backupId).toBe(first!.backupId);

    // Overwrite target with different UTF-16LE BOM bytes, then restore original.
    await fs.writeFile(targetPath, utf16Modified);
    const restored = await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: first!.backupId,
      targetPath,
      now: new Date("2026-12-02T00:00:00.000Z"),
    });
    expect(restored.contentBytes).toBe(30);
    expect((await fs.readFile(targetPath)).equals(utf16Original)).toBe(true);
    expect(restored.safetyBackupPath).not.toBeNull();
    expect(
      (await fs.readFile(restored.safetyBackupPath!)).equals(utf16Modified),
    ).toBe(true);

    // Encrypted restore refuses to silently corrupt a non-UTF-8 target during safety backup.
    const encryption = createMockEncryption(true);
    const encBackup = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: targetPath,
      content: '{"model":"utf8"}\n',
      mode: "encrypted",
      encryption,
      now: new Date("2026-12-02T01:00:00.000Z"),
    });
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: encBackup!.backupId,
        targetPath,
        encryption,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_ENCODING_INVALID");
    expect((await fs.readFile(targetPath)).equals(utf16Original)).toBe(true);
  });

  it("skips incomplete .tmp entries (top-level and nested) and rejects deleting symlinked or abnormal backup dirs (P2-1)", async () => {
    const workspace = await createTempDir("agent-backup-p2-1-");
    const backupRoot = path.join(workspace, "agent-config-backups");
    const sourcePath = path.join(workspace, "config.json");
    const content = '{"model":"v1"}\n';

    // 1) Payload written while backup-meta.json.123.tmp is still present must NOT be reused as legacy.
    const inProgressDir = path.join(backupRoot, "claude", "1700000000100");
    await fs.mkdir(inProgressDir, { recursive: true });
    await fs.writeFile(path.join(inProgressDir, "config.json"), content);
    await fs.writeFile(
      path.join(inProgressDir, "backup-meta.json.123.tmp"),
      "writing",
    );

    const listedInProgress = await listManagedAgentConfigBackups({
      backupRoot,
      agentId: "claude",
    });
    expect(listedInProgress.totalCount).toBe(0);
    expect(listedInProgress.skippedCorruptCount).toBe(0);

    const written = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath,
      content,
      mode: "plain",
      now: new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(written?.deduplicated).toBe(false);
    expect(written?.legacy).toBe(false);

    // 2) Nested .tmp inside backup dir must be detected, skipped by pruning, and refused on delete.
    const older = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath,
      content: '{"model":"v0"}\n',
      mode: "plain",
      now: new Date("2026-06-01T00:00:00.000Z"),
    });
    await fs.mkdir(path.join(older!.entryDir, "nested"), { recursive: true });
    await fs.writeFile(
      path.join(older!.entryDir, "nested", "chunk.tmp"),
      "busy",
    );

    expect(await hasActiveBackupTempFiles(older!.entryDir)).toBe(true);
    const pruned = await pruneManagedAgentConfigBackups(backupRoot, {
      now: new Date("2026-12-02T00:00:00.000Z"),
      maxPerTarget: 1,
      maxTotalBytes: 1,
    });
    expect(pruned.removedIds).not.toContain(older!.backupId);
    await expect(fs.stat(older!.entryDir)).resolves.toBeDefined();
    await expect(
      deleteManagedAgentConfigBackup({
        backupRoot,
        backupId: older!.backupId,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_IN_PROGRESS");

    // 3) Abnormal extra file inside backup dir must be refused on direct delete.
    await fs.rm(path.join(older!.entryDir, "nested"), {
      recursive: true,
      force: true,
    });
    await fs.writeFile(path.join(older!.entryDir, "stray.txt"), "extra");
    await expect(
      deleteManagedAgentConfigBackup({
        backupRoot,
        backupId: older!.backupId,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
    await expect(fs.stat(older!.entryDir)).resolves.toBeDefined();

    // 4) Payload replaced with symlink must be refused on direct delete (non-win32).
    if (process.platform !== "win32") {
      const outside = path.join(workspace, "outside-secret.json");
      await fs.writeFile(outside, "untouched", "utf8");
      await fs.rm(written!.backupPath);
      await fs.symlink(outside, written!.backupPath);

      await expect(
        deleteManagedAgentConfigBackup({
          backupRoot,
          backupId: written!.backupId,
        }),
      ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
      await expect(fs.lstat(written!.backupPath)).resolves.toBeDefined();
      expect(await fs.readFile(outside, "utf8")).toBe("untouched");
    }
  });

  it("skips legacy directories with out-of-range numeric timestamps without blocking listing or new writes (P2-2)", async () => {
    const workspace = await createTempDir("agent-backup-p2-2-");
    const backupRoot = path.join(workspace, "agent-config-backups");
    const sourcePath = path.join(workspace, "config.toml");

    const overflowDir = path.join(backupRoot, "codex", "99999999999999999999");
    const dateLimitDir = path.join(backupRoot, "codex", "8640000000000001");
    await fs.mkdir(overflowDir, { recursive: true });
    await fs.mkdir(dateLimitDir, { recursive: true });
    await fs.writeFile(path.join(overflowDir, "config.toml"), "a = 1\n");
    await fs.writeFile(path.join(dateLimitDir, "config.toml"), "b = 2\n");

    const listedBefore = await listManagedAgentConfigBackups({
      backupRoot,
      agentId: "codex",
    });
    expect(listedBefore.totalCount).toBe(0);
    expect(listedBefore.skippedCorruptCount).toBe(2);

    const created = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath,
      content: 'model = "gpt-5"\n',
      mode: "plain",
      now: new Date("2026-12-01T00:00:00.000Z"),
    });
    expect(created).not.toBeNull();
    expect(created?.deduplicated).toBe(false);

    const listedAfter = await listManagedAgentConfigBackups({
      backupRoot,
      agentId: "codex",
    });
    expect(listedAfter.entries.map((entry) => entry.backupId)).toEqual([
      created!.backupId,
    ]);
    expect(listedAfter.skippedCorruptCount).toBe(2);
  });

  it("conservatively skips legacy metadata-less plain backups without sha256 during retention while keeping listing, dedup, and manual restore", async () => {
    const workspace = await createTempDir("agent-backup-legacy-plain-");
    const backupRoot = path.join(workspace, "agent-config-backups");
    const restoreTarget = path.join(workspace, "settings.json");

    const oldMs = Date.parse("2026-07-01T00:00:00.000Z");
    const newMs = Date.parse("2026-08-24T00:00:00.000Z");
    const oldValidDir = path.join(backupRoot, "claude", String(oldMs));
    const newEmptyDir = path.join(backupRoot, "claude", String(newMs));
    const truncatedOldDir = path.join(backupRoot, "cursor", String(oldMs));
    const truncatedNewDir = path.join(backupRoot, "cursor", String(newMs));

    await fs.mkdir(oldValidDir, { recursive: true });
    await fs.mkdir(newEmptyDir, { recursive: true });
    await fs.mkdir(truncatedOldDir, { recursive: true });
    await fs.mkdir(truncatedNewDir, { recursive: true });

    await fs.writeFile(
      path.join(oldValidDir, "settings.json"),
      '{"model":"good"}\n',
      "utf8",
    );
    await fs.writeFile(path.join(newEmptyDir, "settings.json"), "", "utf8");
    await fs.writeFile(
      path.join(truncatedOldDir, "config.json"),
      '{"model":"v1"}\n',
      "utf8",
    );
    await fs.writeFile(
      path.join(truncatedNewDir, "config.json"),
      '{"model":',
      "utf8",
    );

    const listed = await listManagedAgentConfigBackups({ backupRoot });
    expect(listed.totalCount).toBe(4);
    for (const entry of listed.entries) {
      expect(entry.legacy).toBe(true);
      expect(entry.sha256).toBeNull();
      const integrity = await verifyManagedAgentConfigBackupIntegrity({
        backupRoot,
        entry,
      });
      expect(integrity).toBe("unverifiable");
    }

    // Both default and aggressive retention must conservatively skip legacy plain backups without sha256.
    const pruned = await pruneManagedAgentConfigBackups(backupRoot, {
      now: new Date("2026-08-25T00:00:00.000Z"),
      maxPerTarget: 1,
      maxTotalBytes: 1,
    });
    expect(pruned.errors).toEqual([]);
    expect(pruned.removedIds).toEqual([]);
    expect(pruned.keptIds).toHaveLength(4);

    // Manual restore with explicit targetPath still restores the intact legacy backup.
    const restored = await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: `claude/${oldMs}`,
      targetPath: restoreTarget,
    });
    expect(restored.restoredPath).toBe(path.resolve(restoreTarget));
    expect(await fs.readFile(restoreTarget, "utf8")).toBe('{"model":"good"}\n');

    // Content deduplication against a matching intact legacy plain backup still works.
    const dedupSource = path.join(workspace, "dedup", "config.json");
    await fs.mkdir(path.dirname(dedupSource), { recursive: true });
    await fs.writeFile(dedupSource, '{"model":"v1"}\n', "utf8");
    await fs.rm(truncatedNewDir, {
      recursive: true,
      force: true,
    });
    const deduped = await createPlainConfigBackupFromFile({
      backupRoot,
      agentId: "cursor",
      sourcePath: dedupSource,
      now: new Date("2026-08-25T00:00:00.000Z"),
    });
    expect(deduped?.deduplicated).toBe(true);
    expect(deduped?.legacy).toBe(true);
  });

  it("requires a readable non-empty UTF-8 root SKILL.md for skill conflict safety points", async () => {
    const backupsDir = await createTempDir("skill-conflict-root-manifest-");
    const conflictRoot = path.join(
      backupsDir,
      SKILL_CONFLICT_BACKUPS_DIR_NAME,
      "codex",
    );

    const oldValidDir = path.join(
      conflictRoot,
      "write-2026-06-01T00-00-00-000Z",
    );
    const nestedOnlyDir = path.join(
      conflictRoot,
      "write-2026-08-20T00-00-00-000Z",
    );
    const emptyRootWithNestedDir = path.join(
      conflictRoot,
      "write-2026-08-21T00-00-00-000Z",
    );
    const invalidUtf8RootDir = path.join(
      conflictRoot,
      "write-2026-08-22T00-00-00-000Z",
    );
    const brokenFrontmatterDir = path.join(
      conflictRoot,
      "write-2026-08-23T00-00-00-000Z",
    );
    const brokenSymlinkRecordDir = path.join(
      conflictRoot,
      "write-2026-08-24T00-00-00-000Z",
    );

    await fs.mkdir(oldValidDir, { recursive: true });
    await fs.writeFile(
      path.join(oldValidDir, "SKILL.md"),
      "---\nname: write\ndescription: valid skill\n---\n# Write\n",
      "utf8",
    );

    await fs.mkdir(path.join(nestedOnlyDir, "examples"), { recursive: true });
    await fs.writeFile(
      path.join(nestedOnlyDir, "examples", "SKILL.md"),
      "# Nested Only\n",
      "utf8",
    );

    await fs.mkdir(path.join(emptyRootWithNestedDir, "examples"), {
      recursive: true,
    });
    await fs.writeFile(path.join(emptyRootWithNestedDir, "SKILL.md"), "");
    await fs.writeFile(
      path.join(emptyRootWithNestedDir, "examples", "SKILL.md"),
      "# Nested Fallback\n",
      "utf8",
    );

    await fs.mkdir(invalidUtf8RootDir, { recursive: true });
    await fs.writeFile(
      path.join(invalidUtf8RootDir, "SKILL.md"),
      Buffer.from([0xff, 0xfe, 0x80, 0x81]),
    );

    await fs.mkdir(brokenFrontmatterDir, { recursive: true });
    await fs.writeFile(
      path.join(brokenFrontmatterDir, "SKILL.md"),
      "---\nname: unclosed\n",
      "utf8",
    );

    await fs.mkdir(brokenSymlinkRecordDir, { recursive: true });
    await fs.writeFile(
      path.join(brokenSymlinkRecordDir, "symlink-target.txt"),
      "/missing/target\n",
      "utf8",
    );

    const listed = await listSkillConflictBackups(backupsDir);
    const validIds = listed
      .filter((entry) => entry.hasValidSkillPayload)
      .map((entry) => entry.id);
    expect(validIds).toEqual(["codex/write-2026-06-01T00-00-00-000Z"]);

    const pruned = await pruneSkillConflictBackups(backupsDir, {
      now: new Date("2026-08-25T00:00:00.000Z"),
    });
    expect(pruned.errors).toEqual([]);
    expect(pruned.removedIds).toEqual([]);
    expect(pruned.keptIds).toContain("codex/write-2026-06-01T00-00-00-000Z");
    expect(await fs.readFile(path.join(oldValidDir, "SKILL.md"), "utf8")).toContain(
      "name: write",
    );
  });

  it("refuses automatic restore when caller omits both targetPath and a non-empty allowedTargetPaths allowlist", async () => {
    const workspace = await createTempDir("agent-backup-restore-trust-");
    const backupRoot = path.join(workspace, "agent-config-backups");
    const realPlain = path.join(workspace, "external", "config.json");
    const otherPlain = path.join(workspace, "other", "config.json");
    const realEnc = path.join(workspace, "external", "secret.toml");
    const otherEnc = path.join(workspace, "other", "secret.toml");
    const encryption = createMockEncryption(true);

    await fs.mkdir(path.dirname(realPlain), { recursive: true });
    await fs.mkdir(path.dirname(otherPlain), { recursive: true });
    await fs.writeFile(otherPlain, '{"keep":"other-plain"}\n', "utf8");
    await fs.writeFile(otherEnc, 'keep = "other-enc"\n', "utf8");

    const plainBackup = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath: realPlain,
      content: '{"model":"plain"}\n',
      mode: "plain",
    });
    const encBackup = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: realEnc,
      content: 'model = "enc"\n',
      mode: "encrypted",
      encryption,
    });

    // Even with untampered metadata, omitting both targetPath and allowedTargetPaths (or passing []) must fail closed.
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: plainBackup!.backupId,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: plainBackup!.backupId,
        allowedTargetPaths: [],
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: encBackup!.backupId,
        encryption,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");

    // Tamper metadata sourcePath to canonical other/config.json (same filename) and verify blind restore is blocked.
    const plainMetaPath = path.join(
      plainBackup!.entryDir,
      AGENT_CONFIG_BACKUP_META_FILE,
    );
    const plainMeta = JSON.parse(
      await fs.readFile(plainMetaPath, "utf8"),
    ) as Record<string, unknown>;
    await fs.writeFile(
      plainMetaPath,
      JSON.stringify({
        ...plainMeta,
        sourcePath: otherPlain,
      }),
      "utf8",
    );
    const encMetaPath = path.join(
      encBackup!.entryDir,
      AGENT_CONFIG_BACKUP_META_FILE,
    );
    const encMeta = JSON.parse(
      await fs.readFile(encMetaPath, "utf8"),
    ) as Record<string, unknown>;
    await fs.writeFile(
      encMetaPath,
      JSON.stringify({
        ...encMeta,
        sourcePath: otherEnc,
      }),
      "utf8",
    );

    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: plainBackup!.backupId,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
    await expect(
      restoreManagedAgentConfigBackup({
        backupRoot,
        backupId: encBackup!.backupId,
        encryption,
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
    expect(await fs.readFile(otherPlain, "utf8")).toBe(
      '{"keep":"other-plain"}\n',
    );
    expect(await fs.readFile(otherEnc, "utf8")).toBe('keep = "other-enc"\n');
  });
});
