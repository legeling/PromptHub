import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_STALE_TEMP_AGE_MS,
  ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS,
  ERR_LEGACY_ARTIFACT_MODIFIED,
  ERR_LEGACY_ARTIFACT_NOT_FOUND,
  ERR_LEGACY_ARTIFACT_PATH_INVALID,
  ERR_LEGACY_ARTIFACT_PROTECTED,
  ERR_LEGACY_ARTIFACT_SIZE_INVALID,
  executeLegacyPromptHubArtifactPlan,
  listManagedAgentConfigBackups,
  MAX_MIGRATABLE_ARTIFACT_BYTES,
  previewLegacyPromptHubArtifacts,
  readEncryptedConfigBackup,
  restoreManagedAgentConfigBackup,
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
      Buffer.from(
        `enc:${Buffer.from(value, "utf8").toString("base64")}`,
        "utf8",
      ),
    decryptString: (value: Buffer) => {
      const text = value.toString("utf8");
      if (!text.startsWith("enc:")) {
        throw new Error("corrupt ciphertext");
      }
      return Buffer.from(text.slice(4), "base64").toString("utf8");
    },
  };
}

async function writeFileWithMtime(
  filePath: string,
  content: string | Buffer,
  mtime: Date,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
  await fs.utimes(filePath, mtime, mtime);
}

describe("legacy *.prompthub-* residual scanner & safe migration preview engine (issue #203 slice 2)", () => {
  it("classifies all 4 artifact categories accurately, skips node_modules/.git, and performs zero writes during preview", async () => {
    const sandbox = await createTempDir("legacy-artifact-preview-");
    const claudeRoot = path.join(sandbox, ".claude");
    const projectDir = path.join(sandbox, "workspace-project");
    const now = new Date("2026-12-12T12:00:00.000Z");
    const staleTime = new Date(now.getTime() - DEFAULT_STALE_TEMP_AGE_MS - 60_000);
    const activeTime = new Date(now.getTime() - 60_000);
    const futureTime = new Date(now.getTime() + 60_000);

    // 1) Protected in-use markers (must NEVER be actionable)
    const marker1 = path.join(claudeRoot, ".prompthub-platform-activations.json");
    const marker2 = path.join(claudeRoot, "skills", ".prompthub-managed.json");
    const marker3 = path.join(claudeRoot, "plugins", ".prompthub-plugin-target.json");
    const marker4 = path.join(claudeRoot, "plugins", ".prompthub-shared-plugin.json");
    await writeFileWithMtime(marker1, '{"active":[]}\n', staleTime);
    await writeFileWithMtime(marker2, '{"managed":true}\n', staleTime);
    await writeFileWithMtime(marker3, '{"plugin":"demo"}\n', staleTime);
    await writeFileWithMtime(marker4, '{"owner":"prompthub"}\n', staleTime);

    // 2) Legacy config backups (migrate-to-central)
    const legacyMcp = path.join(
      claudeRoot,
      "mcp.json.prompthub-mcp-backup-1700000000000",
    );
    const legacyConfig = path.join(
      projectDir,
      "settings.json.prompthub-backup-1700000000001",
    );
    await writeFileWithMtime(legacyMcp, '{"mcpServers":{}}\n', staleTime);
    await writeFileWithMtime(legacyConfig, '{"model":"v1"}\n', staleTime);

    // 3) Stale orphan temps (cleanup-stale-temp)
    const staleTmp1 = path.join(claudeRoot, "mcp.json.prompthub-tmp-123-abc");
    const staleTmp2 = path.join(claudeRoot, ".prompthub-pi-desktop-uuid1.tmp");
    const staleTmp3 = path.join(claudeRoot, "config.json.prompthub-stage-99");
    const staleTmp4 = path.join(claudeRoot, ".prompthub-skill-edit-uuid2.tmp");
    const staleTmp5 = path.join(claudeRoot, ".prompthub-skills-lock-42");
    await writeFileWithMtime(staleTmp1, "stale-1", staleTime);
    await writeFileWithMtime(staleTmp2, "stale-2", staleTime);
    await writeFileWithMtime(staleTmp3, "stale-3", staleTime);
    await writeFileWithMtime(staleTmp4, "stale-4", staleTime);
    await writeFileWithMtime(staleTmp5, "stale-5", staleTime);

    // 4) Active recent temps + future clock skew (active-in-progress)
    const activeTmp = path.join(claudeRoot, "mcp.json.prompthub-tmp-456-def");
    const futureTmp = path.join(claudeRoot, ".prompthub-skill-edit-future.tmp");
    await writeFileWithMtime(activeTmp, "busy", activeTime);
    await writeFileWithMtime(futureTmp, "future", futureTime);

    // Ignored files: ordinary user files, node_modules, .git
    await writeFileWithMtime(
      path.join(claudeRoot, "settings.json"),
      '{"ok":true}\n',
      staleTime,
    );
    await writeFileWithMtime(
      path.join(projectDir, "node_modules", "pkg", "a.prompthub-tmp-1"),
      "ignored",
      staleTime,
    );
    await writeFileWithMtime(
      path.join(projectDir, ".git", "info", "exclude.prompthub-1-2.tmp"),
      "ignored",
      staleTime,
    );

    const preview = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "claude",
          rootPath: claudeRoot,
        },
      ],
      projectDirs: [projectDir],
      now,
    });

    expect(preview.truncated).toBe(false);
    expect(preview.summary.byCategory["protected-marker"].count).toBe(4);
    expect(preview.summary.byCategory["protected-marker"].actionableCount).toBe(
      0,
    );
    expect(preview.summary.byCategory["migrate-to-central"].count).toBe(2);
    expect(
      preview.summary.byCategory["migrate-to-central"].actionableCount,
    ).toBe(2);
    expect(preview.summary.byCategory["cleanup-stale-temp"].count).toBe(5);
    expect(
      preview.summary.byCategory["cleanup-stale-temp"].actionableCount,
    ).toBe(5);
    expect(preview.summary.byCategory["active-in-progress"].count).toBe(2);
    expect(
      preview.summary.byCategory["active-in-progress"].actionableCount,
    ).toBe(0);
    expect(preview.summary.totalCount).toBe(13);

    const migratedEntry = preview.entries.find(
      (entry) => entry.filePath === legacyMcp,
    );
    expect(migratedEntry?.derivedSourcePath).toBe(
      path.join(claudeRoot, "mcp.json"),
    );
    expect(migratedEntry?.sha256).toMatch(/^[a-f0-9]{64}$/u);

    // Preview must never modify or delete any file on disk.
    await expect(fs.stat(legacyMcp)).resolves.toBeDefined();
    await expect(fs.stat(staleTmp1)).resolves.toBeDefined();
    await expect(fs.stat(marker1)).resolves.toBeDefined();
  });

  it("hard-rejects protected markers and active temps even when forced via selectedEntryIds or tampered preview", async () => {
    const sandbox = await createTempDir("legacy-artifact-hard-reject-");
    const codexRoot = path.join(sandbox, ".codex");
    const backupRoot = path.join(sandbox, "agent-config-backups");
    const now = new Date("2026-12-12T12:00:00.000Z");
    const staleTime = new Date(now.getTime() - DEFAULT_STALE_TEMP_AGE_MS - 60_000);
    const activeTime = new Date(now.getTime() - 30_000);

    const markerPath = path.join(codexRoot, ".prompthub-managed.json");
    const activePath = path.join(codexRoot, "config.toml.prompthub-tmp-1-2");
    await writeFileWithMtime(markerPath, '{"managed":true}\n', staleTime);
    await writeFileWithMtime(activePath, "writing", activeTime);

    const preview = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "codex",
          rootPath: codexRoot,
        },
      ],
      now,
    });

    const markerEntry = preview.entries.find(
      (entry) => entry.filePath === markerPath,
    )!;
    const activeEntry = preview.entries.find(
      (entry) => entry.filePath === activePath,
    )!;

    // Even if a malicious caller tampers preview fields AND forces both IDs, live re-classification blocks deletion.
    const tamperedPreview = {
      ...preview,
      entries: preview.entries.map((entry) => ({
        ...entry,
        category: "cleanup-stale-temp" as const,
        recommendedAction: "delete" as const,
        actionable: true,
      })),
    };

    const executed = await executeLegacyPromptHubArtifactPlan({
      preview: tamperedPreview,
      backupRoot,
      selectedEntryIds: [
        markerEntry.entryId,
        activeEntry.entryId,
        "nonexistent-id",
      ],
      allowedScanRoots: [codexRoot],
      now,
    });

    expect(executed.deletedCount).toBe(0);
    expect(executed.migratedCount).toBe(0);
    expect(executed.rejectedCount).toBe(3);
    expect(executed.results.map((r) => r.errorCode)).toEqual([
      ERR_LEGACY_ARTIFACT_PROTECTED,
      ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS,
      ERR_LEGACY_ARTIFACT_NOT_FOUND,
    ]);
    expect(await fs.readFile(markerPath, "utf8")).toBe('{"managed":true}\n');
    expect(await fs.readFile(activePath, "utf8")).toBe("writing");
  });

  it("migrates legacy backups (including UTF-16LE BOM & encrypted), verifies central backup before deleting source, supports dryRun, and rescans idempotently", async () => {
    const sandbox = await createTempDir("legacy-artifact-migrate-");
    const claudeRoot = path.join(sandbox, ".claude");
    const codexRoot = path.join(sandbox, ".codex");
    const backupRoot = path.join(sandbox, "agent-config-backups");
    const now = new Date("2026-12-12T12:00:00.000Z");
    const staleTime = new Date(now.getTime() - DEFAULT_STALE_TEMP_AGE_MS - 60_000);
    const activeTime = new Date(now.getTime() - 30_000);

    const utf16Legacy = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('{"mcp":"ok"}\n', "utf16le"),
    ]);
    const legacyMcpPath = path.join(
      claudeRoot,
      "mcp.json.prompthub-mcp-backup-1700000000000",
    );
    const staleTempPath = path.join(
      claudeRoot,
      "mcp.json.prompthub-tmp-100-old",
    );
    const activeTempPath = path.join(
      claudeRoot,
      "mcp.json.prompthub-tmp-200-new",
    );
    const markerPath = path.join(
      claudeRoot,
      ".prompthub-platform-activations.json",
    );
    await writeFileWithMtime(legacyMcpPath, utf16Legacy, staleTime);
    await writeFileWithMtime(staleTempPath, "stale", staleTime);
    await writeFileWithMtime(activeTempPath, "active", activeTime);
    await writeFileWithMtime(markerPath, '{"ok":true}\n', staleTime);

    const preview = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "claude",
          rootPath: claudeRoot,
        },
      ],
      now,
    });

    // 1) dryRun: true makes zero writes to backupRoot and deletes zero files.
    const dryResult = await executeLegacyPromptHubArtifactPlan({
      preview,
      backupRoot,
      allowedScanRoots: [claudeRoot],
      dryRun: true,
      now,
    });
    expect(dryResult.dryRun).toBe(true);
    expect(dryResult.plannedCount).toBe(2);
    expect(dryResult.migratedCount).toBe(0);
    expect(dryResult.deletedCount).toBe(0);
    expect(
      (await listManagedAgentConfigBackups({ backupRoot })).totalCount,
    ).toBe(0);
    await expect(fs.stat(legacyMcpPath)).resolves.toBeDefined();
    await expect(fs.stat(staleTempPath)).resolves.toBeDefined();

    // 2) Real execution migrates UTF-16LE legacy backup losslessly, verifies hash, then deletes legacy source & stale temp.
    const applied = await executeLegacyPromptHubArtifactPlan({
      preview,
      backupRoot,
      allowedScanRoots: [claudeRoot],
      now,
    });
    expect(applied.dryRun).toBe(false);
    expect(applied.migratedCount).toBe(1);
    expect(applied.deletedCount).toBe(1);
    expect(applied.failedCount).toBe(0);
    expect(applied.rejectedCount).toBe(0);

    await expect(fs.stat(legacyMcpPath)).rejects.toThrow();
    await expect(fs.stat(staleTempPath)).rejects.toThrow();
    await expect(fs.stat(activeTempPath)).resolves.toBeDefined();
    await expect(fs.stat(markerPath)).resolves.toBeDefined();

    const migratedItem = applied.results.find((r) => r.status === "migrated")!;
    expect(migratedItem.centralBackupId).not.toBeNull();
    expect(
      (await fs.readFile(migratedItem.centralBackupPath!)).equals(utf16Legacy),
    ).toBe(true);

    // Restoring from the centralized backup restores the exact UTF-16LE BOM bytes.
    const expectedRestoredPath = path.join(claudeRoot, "mcp.json");
    await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: migratedItem.centralBackupId!,
      targetPath: expectedRestoredPath,
    });
    expect((await fs.readFile(expectedRestoredPath)).equals(utf16Legacy)).toBe(
      true,
    );

    // 3) Rescan after execution is idempotent (0 actionable items remaining).
    const rescan = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "claude",
          rootPath: claudeRoot,
        },
      ],
      now,
    });
    expect(rescan.summary.byCategory["migrate-to-central"].count).toBe(0);
    expect(rescan.summary.byCategory["cleanup-stale-temp"].count).toBe(0);
    expect(rescan.summary.byCategory["protected-marker"].count).toBe(1);
    expect(rescan.summary.byCategory["active-in-progress"].count).toBe(1);

    // 4) Encrypted migration mode stores ciphertext with zero secret leakage.
    const secretLegacy = path.join(
      codexRoot,
      "config.toml.prompthub-mcp-backup-1700000000099",
    );
    const secretText = 'bearer_token = "top-secret-token"\n';
    await writeFileWithMtime(secretLegacy, secretText, staleTime);
    const encPreview = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "codex",
          rootPath: codexRoot,
        },
      ],
      now,
    });
    const encryption = createMockEncryption(true);
    const encApplied = await executeLegacyPromptHubArtifactPlan({
      preview: encPreview,
      backupRoot,
      allowedScanRoots: [codexRoot],
      migrationBackupMode: "encrypted",
      encryption,
      now,
    });
    expect(encApplied.migratedCount).toBe(1);
    await expect(fs.stat(secretLegacy)).rejects.toThrow();
    const encItem = encApplied.results[0];
    expect(await fs.readFile(encItem.centralBackupPath!, "utf8")).not.toContain(
      "top-secret-token",
    );
    await expect(
      readEncryptedConfigBackup({
        backupRoot,
        backupRef: encItem.centralBackupPath!,
        encryption,
      }),
    ).resolves.toBe(secretText);
  });

  it("preserves source files when migration fails or when a file is modified externally after preview", async () => {
    const sandbox = await createTempDir("legacy-artifact-failures-");
    const codexRoot = path.join(sandbox, ".codex");
    const backupRoot = path.join(sandbox, "agent-config-backups");
    const now = new Date("2026-12-12T12:00:00.000Z");
    const staleTime = new Date(now.getTime() - DEFAULT_STALE_TEMP_AGE_MS - 60_000);

    const legacy1 = path.join(
      codexRoot,
      "a.toml.prompthub-mcp-backup-1700000000001",
    );
    const legacy2 = path.join(
      codexRoot,
      "b.toml.prompthub-mcp-backup-1700000000002",
    );
    const staleTemp = path.join(codexRoot, "c.toml.prompthub-tmp-1-old");
    await writeFileWithMtime(legacy1, 'model = "v1"\n', staleTime);
    await writeFileWithMtime(legacy2, 'model = "v2"\n', staleTime);
    await writeFileWithMtime(staleTemp, "old-temp", staleTime);

    const preview = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "codex",
          rootPath: codexRoot,
        },
      ],
      now,
    });

    // 1) Encryption unavailable -> migration fails closed, source preserved, stale temp still deleted.
    const failedEnc = await executeLegacyPromptHubArtifactPlan({
      preview,
      backupRoot,
      allowedScanRoots: [codexRoot],
      migrationBackupMode: "encrypted",
      encryption: createMockEncryption(false),
      now,
    });
    expect(failedEnc.failedCount).toBe(2);
    expect(failedEnc.deletedCount).toBe(1);
    expect(await fs.readFile(legacy1, "utf8")).toBe('model = "v1"\n');
    expect(await fs.readFile(legacy2, "utf8")).toBe('model = "v2"\n');
    await expect(fs.stat(staleTemp)).rejects.toThrow();

    // 2) Modify legacy1 externally (same size AND same mtime) after preview -> TOCTOU catches sha256 mismatch and preserves file.
    const preview2 = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "codex",
          rootPath: codexRoot,
        },
      ],
      now,
    });
    await writeFileWithMtime(legacy1, 'model = "X1"\n', staleTime);

    const afterExternalEdit = await executeLegacyPromptHubArtifactPlan({
      preview: preview2,
      backupRoot,
      allowedScanRoots: [codexRoot],
      now,
    });
    expect(afterExternalEdit.failedCount).toBe(1);
    expect(afterExternalEdit.migratedCount).toBe(1);
    const failedItem = afterExternalEdit.results.find(
      (r) => r.filePath === legacy1,
    );
    expect(failedItem?.errorCode).toBe(ERR_LEGACY_ARTIFACT_MODIFIED);
    expect(await fs.readFile(legacy1, "utf8")).toBe('model = "X1"\n');
    await expect(fs.stat(legacy2)).rejects.toThrow();
  });

  it("blocks symlinks, path traversal, filesystem roots, and enforces sibling-only external MCP scopes and scan limits", async () => {
    const sandbox = await createTempDir("legacy-artifact-security-");
    const fakeHome = path.join(sandbox, "home");
    const claudeRoot = path.join(fakeHome, ".claude");
    const unrelatedHomeDir = path.join(fakeHome, "Documents");
    const backupRoot = path.join(sandbox, "agent-config-backups");
    const outsideTarget = path.join(sandbox, "outside.json");
    const now = new Date("2026-12-12T12:00:00.000Z");
    const staleTime = new Date(now.getTime() - DEFAULT_STALE_TEMP_AGE_MS - 60_000);

    await writeFileWithMtime(outsideTarget, '{"outside":true}\n', staleTime);
    await writeFileWithMtime(
      path.join(fakeHome, ".claude.json.prompthub-mcp-backup-1700000000010"),
      '{"mcpServers":{}}\n',
      staleTime,
    );
    await writeFileWithMtime(
      path.join(unrelatedHomeDir, "secret.prompthub-tmp-999"),
      "must-not-scan",
      staleTime,
    );
    await fs.mkdir(claudeRoot, { recursive: true });

    // Reject traversal and filesystem root in projectDirs.
    await expect(
      previewLegacyPromptHubArtifacts({
        agentRoots: [],
        projectDirs: [path.join(sandbox, "a") + "/../b"],
        now,
      }),
    ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    await expect(
      previewLegacyPromptHubArtifacts({
        agentRoots: [],
        projectDirs: [path.parse(sandbox).root],
        now,
      }),
    ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);

    // External MCP sibling scan picks up ~/.claude.json.prompthub-* WITHOUT recursing into ~/Documents.
    const externalMcpPath = path.join(fakeHome, ".claude.json");
    const preview = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "claude",
          rootPath: claudeRoot,
          externalMcpPaths: [externalMcpPath],
        },
      ],
      now,
    });
    expect(preview.entries).toHaveLength(1);
    expect(preview.entries[0].fileName).toBe(
      ".claude.json.prompthub-mcp-backup-1700000000010",
    );

    // Tampered preview entry trying to delete ~/Documents/secret.prompthub-tmp-999 must be rejected by allowedExternalMcpPaths.
    const tamperedHomeEntry = {
      ...preview.entries[0],
      entryId: "tampered-home",
      filePath: path.join(unrelatedHomeDir, "secret.prompthub-tmp-999"),
      fileName: "secret.prompthub-tmp-999",
      scanRoot: fakeHome,
      category: "cleanup-stale-temp" as const,
      recommendedAction: "delete" as const,
      actionable: true,
    };
    const rejectedTampered = await executeLegacyPromptHubArtifactPlan({
      preview: {
        ...preview,
        entries: [...preview.entries, tamperedHomeEntry],
      },
      backupRoot,
      selectedEntryIds: ["tampered-home"],
      allowedScanRoots: [claudeRoot],
      allowedExternalMcpPaths: [externalMcpPath],
      now,
    });
    expect(rejectedTampered.rejectedCount).toBe(1);
    expect(rejectedTampered.results[0].errorCode).toBe(
      ERR_LEGACY_ARTIFACT_PATH_INVALID,
    );
    await expect(
      fs.stat(path.join(unrelatedHomeDir, "secret.prompthub-tmp-999")),
    ).resolves.toBeDefined();

    // Legitimate external MCP backup migrates cleanly under allowedExternalMcpPaths.
    const migratedExternal = await executeLegacyPromptHubArtifactPlan({
      preview,
      backupRoot,
      allowedScanRoots: [claudeRoot],
      allowedExternalMcpPaths: [externalMcpPath],
      now,
    });
    expect(migratedExternal.migratedCount).toBe(1);

    // Symlinked artifact & symlinked subdirectory are ignored and never deleted (non-win32).
    if (process.platform !== "win32") {
      const symlinkFile = path.join(
        claudeRoot,
        "mcp.json.prompthub-mcp-backup-symlink",
      );
      await fs.symlink(outsideTarget, symlinkFile);
      const symlinkPreview = await previewLegacyPromptHubArtifacts({
        agentRoots: [
          {
            agentId: "claude",
            rootPath: claudeRoot,
          },
        ],
        now,
      });
      expect(symlinkPreview.entries).toHaveLength(0);
      expect(symlinkPreview.skippedUnsafeCount).toBeGreaterThanOrEqual(1);
      expect(await fs.readFile(outsideTarget, "utf8")).toBe(
        '{"outside":true}\n',
      );

      // File replaced with symlink between preview and execute is rejected without touching target.
      const normalTemp = path.join(claudeRoot, "swap.prompthub-tmp-1-2");
      await writeFileWithMtime(normalTemp, "temp", staleTime);
      const beforeSwap = await previewLegacyPromptHubArtifacts({
        agentRoots: [
          {
            agentId: "claude",
            rootPath: claudeRoot,
          },
        ],
        now,
      });
      await fs.rm(normalTemp);
      await fs.symlink(outsideTarget, normalTemp);
      const afterSwap = await executeLegacyPromptHubArtifactPlan({
        preview: beforeSwap,
        backupRoot,
        allowedScanRoots: [claudeRoot],
        now,
      });
      expect(afterSwap.rejectedCount).toBe(1);
      expect(afterSwap.results[0].errorCode).toBe(
        ERR_LEGACY_ARTIFACT_PATH_INVALID,
      );
      expect(await fs.readFile(outsideTarget, "utf8")).toBe(
        '{"outside":true}\n',
      );
    }

    // Bounded maxEntries truncation works cleanly without hanging.
    const boundedDir = path.join(sandbox, "bounded");
    for (let index = 0; index < 5; index += 1) {
      await writeFileWithMtime(
        path.join(boundedDir, `file-${index}.prompthub-tmp-${index}`),
        "x",
        staleTime,
      );
    }
    const truncatedPreview = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "codex",
          rootPath: boundedDir,
        },
      ],
      maxEntries: 2,
      now,
    });
    expect(truncatedPreview.truncated).toBe(true);
    expect(truncatedPreview.scannedEntryCount).toBe(2);
  });

  it("enforces mandatory allowlist, ignores tampered preview thresholds, rejects path/excluded-dir tampering, and guards mid-migration rewrites", async () => {
    const sandbox = await createTempDir("legacy-artifact-hardening-");
    const fakeHome = path.join(sandbox, "fake-home");
    const claudeRoot = path.join(fakeHome, ".claude");
    const backupRoot = path.join(sandbox, "agent-config-backups");
    const now = new Date("2026-12-12T12:00:00.000Z");
    const staleTime = new Date(
      now.getTime() - DEFAULT_STALE_TEMP_AGE_MS - 60_000,
    );
    const activeTime = new Date(now.getTime() - 30_000);

    const fileA = path.join(claudeRoot, "subA", "x.prompthub-tmp-1-a");
    const fileB = path.join(claudeRoot, "subB", "x.prompthub-tmp-1-a");
    const gitTemp = path.join(claudeRoot, ".git", "x.prompthub-tmp-1-a");
    const nodeModulesTemp = path.join(
      claudeRoot,
      "node_modules",
      "x.prompthub-tmp-1-a",
    );
    const activeTemp = path.join(claudeRoot, "active.prompthub-tmp-9-z");
    const staleTemp = path.join(claudeRoot, "stale.prompthub-tmp-2-b");
    const legacyBackup = path.join(
      claudeRoot,
      "mcp.json.prompthub-mcp-backup-1700000000777",
    );

    await writeFileWithMtime(fileA, "same-len-a", staleTime);
    await writeFileWithMtime(fileB, "same-len-b", staleTime);
    await writeFileWithMtime(gitTemp, "same-len-g", staleTime);
    await writeFileWithMtime(nodeModulesTemp, "same-len-n", staleTime);
    await writeFileWithMtime(activeTemp, "busy-now", activeTime);
    await writeFileWithMtime(staleTemp, "temp-v1", staleTime);
    await writeFileWithMtime(legacyBackup, '{"val":"first"}\n', staleTime);

    // 1) Reject HOME and ancestor of HOME as projectDirs or recursive agentRoots.
    await expect(
      previewLegacyPromptHubArtifacts({
        agentRoots: [],
        projectDirs: [fakeHome],
        homeDir: fakeHome,
        now,
      }),
    ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    await expect(
      previewLegacyPromptHubArtifacts({
        agentRoots: [],
        projectDirs: [sandbox],
        homeDir: fakeHome,
        now,
      }),
    ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    await expect(
      previewLegacyPromptHubArtifacts({
        agentRoots: [
          {
            agentId: "claude",
            rootPath: fakeHome,
          },
        ],
        homeDir: fakeHome,
        now,
      }),
    ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);

    const preview = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "claude",
          rootPath: claudeRoot,
        },
      ],
      homeDir: fakeHome,
      now,
    });

    // 2) Core execute rejects missing or empty allowedScanRoots.
    await expect(
      executeLegacyPromptHubArtifactPlan({
        preview,
        backupRoot,
        now,
      }),
    ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    await expect(
      executeLegacyPromptHubArtifactPlan({
        preview,
        backupRoot,
        allowedScanRoots: [],
        now,
      }),
    ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);

    // 3) Tampering preview.staleTempAgeMs = 0 must NOT unlock active-in-progress deletion.
    const activeEntry = preview.entries.find(
      (entry) => entry.filePath === activeTemp,
    )!;
    const tamperedThresholdRes = await executeLegacyPromptHubArtifactPlan({
      preview: {
        ...preview,
        staleTempAgeMs: 0,
      },
      backupRoot,
      selectedEntryIds: [activeEntry.entryId],
      allowedScanRoots: [claudeRoot],
      now,
    });
    expect(tamperedThresholdRes.deletedCount).toBe(0);
    expect(tamperedThresholdRes.rejectedCount).toBe(1);
    expect(tamperedThresholdRes.results[0].errorCode).toBe(
      ERR_LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS,
    );
    await expect(fs.stat(activeTemp)).resolves.toBeDefined();

    // 4) Keeping A's entryId while swapping filePath to B / .git / node_modules is rejected.
    const entryA = preview.entries.find((entry) => entry.filePath === fileA)!;
    for (const swappedPath of [fileB, gitTemp, nodeModulesTemp]) {
      const swappedRes = await executeLegacyPromptHubArtifactPlan({
        preview: {
          ...preview,
          entries: [
            {
              ...entryA,
              filePath: swappedPath,
            },
          ],
        },
        backupRoot,
        selectedEntryIds: [entryA.entryId],
        allowedScanRoots: [claudeRoot],
        now,
      });
      expect(swappedRes.deletedCount).toBe(0);
      expect(swappedRes.rejectedCount).toBe(1);
      expect(swappedRes.results[0].errorCode).toBe(
        ERR_LEGACY_ARTIFACT_PATH_INVALID,
      );
      await expect(fs.stat(swappedPath)).resolves.toBeDefined();
    }
    await expect(fs.stat(fileA)).resolves.toBeDefined();

    // 5) Tampering migrate-to-central entry.sha256 to null is refused; equal-length same-mtime rewrite on staleTemp is refused.
    const legacyEntry = preview.entries.find(
      (entry) => entry.filePath === legacyBackup,
    )!;
    const nullHashRes = await executeLegacyPromptHubArtifactPlan({
      preview: {
        ...preview,
        entries: [
          {
            ...legacyEntry,
            sha256: null,
          },
        ],
      },
      backupRoot,
      selectedEntryIds: [legacyEntry.entryId],
      allowedScanRoots: [claudeRoot],
      now,
    });
    expect(nullHashRes.migratedCount).toBe(0);
    expect(nullHashRes.failedCount).toBe(1);
    expect(nullHashRes.results[0].errorCode).toBe(ERR_LEGACY_ARTIFACT_MODIFIED);

    const staleEntry = preview.entries.find(
      (entry) => entry.filePath === staleTemp,
    )!;
    await writeFileWithMtime(staleTemp, "temp-v2", staleTime);
    const modifiedTempRes = await executeLegacyPromptHubArtifactPlan({
      preview,
      backupRoot,
      selectedEntryIds: [staleEntry.entryId],
      allowedScanRoots: [claudeRoot],
      now,
    });
    expect(modifiedTempRes.deletedCount).toBe(0);
    expect(modifiedTempRes.failedCount).toBe(1);
    expect(modifiedTempRes.results[0].errorCode).toBe(
      ERR_LEGACY_ARTIFACT_MODIFIED,
    );
    expect(await fs.readFile(staleTemp, "utf8")).toBe("temp-v2");

    // 6) Mid-migration window equal-length same-mtime rewrite (first -> later during decrypt verification) preserves source!
    const baseEnc = createMockEncryption(true);
    let mutatedMidWindow = false;
    const syncRacingEncryption: AgentConfigEncryption = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => baseEnc.encryptString(value),
      decryptString: (value: Buffer) => {
        const plain = baseEnc.decryptString(value);
        if (!mutatedMidWindow) {
          mutatedMidWindow = true;
          fsSync.writeFileSync(legacyBackup, '{"val":"later"}\n', "utf8");
          fsSync.utimesSync(legacyBackup, staleTime, staleTime);
        }
        return plain;
      },
    };
    const midWindowRes = await executeLegacyPromptHubArtifactPlan({
      preview,
      backupRoot,
      selectedEntryIds: [legacyEntry.entryId],
      allowedScanRoots: [claudeRoot],
      migrationBackupMode: "encrypted",
      encryption: syncRacingEncryption,
      now,
    });
    expect(midWindowRes.migratedCount).toBe(0);
    expect(midWindowRes.failedCount).toBe(1);
    expect(midWindowRes.results[0].errorCode).toBe(
      ERR_LEGACY_ARTIFACT_MODIFIED,
    );
    expect(await fs.readFile(legacyBackup, "utf8")).toBe('{"val":"later"}\n');
  });

  it("skips legacy metadata-less plain deduplication during migration and sets truncated=true when maxDepth is reached", async () => {
    const sandbox = await createTempDir("legacy-artifact-compat-depth-");
    const claudeRoot = path.join(sandbox, ".claude");
    const backupRoot = path.join(sandbox, "agent-config-backups");
    const now = new Date("2026-12-12T12:00:00.000Z");
    const staleTime = new Date(
      now.getTime() - DEFAULT_STALE_TEMP_AGE_MS - 60_000,
    );

    const payload = '{"mcpServers":{"legacy":true}}\n';
    const legacyResidual = path.join(
      claudeRoot,
      "mcp.json.prompthub-mcp-backup-1700000000500",
    );
    const deepFile = path.join(
      claudeRoot,
      "level1",
      "level2",
      "deep.prompthub-tmp-1-2",
    );
    await writeFileWithMtime(legacyResidual, payload, staleTime);
    await writeFileWithMtime(deepFile, "deep-temp", staleTime);

    // Pre-seed a metadata-less legacy plain backup with identical content in central backupRoot.
    const existingLegacyDir = path.join(backupRoot, "claude", "1700000000100");
    await fs.mkdir(existingLegacyDir, { recursive: true });
    await fs.writeFile(
      path.join(existingLegacyDir, "mcp.json"),
      payload,
      "utf8",
    );

    // 1) Depth limit hit sets truncated: true while still returning depth-0 sibling entries.
    const depthPreview = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "claude",
          rootPath: claudeRoot,
        },
      ],
      maxDepth: 0,
      now,
    });
    expect(depthPreview.truncated).toBe(true);
    expect(depthPreview.entries.map((e) => e.filePath)).toEqual([
      legacyResidual,
    ]);

    // 2) Migration bypasses the unverifiable legacy plain backup, creates a new verified entry with sha256, and unlinks source.
    const migrated = await executeLegacyPromptHubArtifactPlan({
      preview: depthPreview,
      backupRoot,
      allowedScanRoots: [claudeRoot],
      now,
    });
    expect(migrated.migratedCount).toBe(1);
    expect(migrated.failedCount).toBe(0);
    expect(migrated.results[0].centralBackupDeduplicated).toBe(false);
    await expect(fs.stat(legacyResidual)).rejects.toThrow();

    const listed = await listManagedAgentConfigBackups({
      backupRoot,
      agentId: "claude",
    });
    expect(listed.totalCount).toBe(2);
    expect(listed.entries.some((entry) => !entry.legacy && entry.sha256 !== null)).toBe(
      true,
    );
  });

  it("marks >2 MiB stale temp files non-actionable and hard-refuses deleting temp files without a valid digest", async () => {
    const sandbox = await createTempDir("prompthub-legacy-oversize-temp-");
    const claudeRoot = path.join(sandbox, ".claude");
    const backupRoot = path.join(sandbox, "agent-config-backups");
    const now = new Date("2026-12-12T12:00:00.000Z");
    const staleTime = new Date(now.getTime() - DEFAULT_STALE_TEMP_AGE_MS - 60_000);

    const exactLimitTemp = path.join(claudeRoot, "exact.prompthub-tmp-1-a");
    const oversizeTemp = path.join(claudeRoot, "oversize.prompthub-tmp-2-b");
    await fs.mkdir(claudeRoot, { recursive: true });
    await fs.writeFile(
      exactLimitTemp,
      Buffer.alloc(MAX_MIGRATABLE_ARTIFACT_BYTES, 0x61),
    );
    await fs.utimes(exactLimitTemp, staleTime, staleTime);
    await fs.writeFile(
      oversizeTemp,
      Buffer.alloc(MAX_MIGRATABLE_ARTIFACT_BYTES + 1, 0x62),
    );
    await fs.utimes(oversizeTemp, staleTime, staleTime);

    const preview = await previewLegacyPromptHubArtifacts({
      agentRoots: [
        {
          agentId: "claude",
          rootPath: claudeRoot,
        },
      ],
      now,
    });

    const exactEntry = preview.entries.find(
      (entry) => entry.filePath === exactLimitTemp,
    );
    const oversizeEntry = preview.entries.find(
      (entry) => entry.filePath === oversizeTemp,
    );
    expect(exactEntry?.actionable).toBe(true);
    expect(exactEntry?.sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(oversizeEntry?.category).toBe("cleanup-stale-temp");
    expect(oversizeEntry?.actionable).toBe(false);
    expect(oversizeEntry?.recommendedAction).toBe("skip");
    expect(oversizeEntry?.reason).toBe("exceeds_size_limit");
    expect(oversizeEntry?.sha256).toBeNull();
    expect(preview.summary.byCategory["cleanup-stale-temp"].count).toBe(2);
    expect(preview.summary.byCategory["cleanup-stale-temp"].actionableCount).toBe(
      1,
    );

    // 1) Force-selecting oversize entry is rejected and preserves the file.
    const forceOversize = await executeLegacyPromptHubArtifactPlan({
      preview,
      backupRoot,
      selectedEntryIds: [oversizeEntry!.entryId],
      allowedScanRoots: [claudeRoot],
      now,
    });
    expect(forceOversize.deletedCount).toBe(0);
    expect(forceOversize.rejectedCount).toBe(1);
    expect(forceOversize.results[0].errorCode).toBe(
      ERR_LEGACY_ARTIFACT_SIZE_INVALID,
    );
    await expect(fs.stat(oversizeTemp)).resolves.toBeDefined();

    // 2) Tampering oversize entry to actionable: true still refuses deletion.
    const tamperedOversize = await executeLegacyPromptHubArtifactPlan({
      preview: {
        ...preview,
        entries: preview.entries.map((entry) => {
          if (entry.entryId === oversizeEntry!.entryId) {
            return {
              ...entry,
              actionable: true,
              recommendedAction: "delete" as const,
            };
          }
          return entry;
        }),
      },
      backupRoot,
      selectedEntryIds: [oversizeEntry!.entryId],
      allowedScanRoots: [claudeRoot],
      now,
    });
    expect(tamperedOversize.deletedCount).toBe(0);
    expect(tamperedOversize.rejectedCount).toBe(1);
    expect(tamperedOversize.results[0].errorCode).toBe(
      ERR_LEGACY_ARTIFACT_SIZE_INVALID,
    );
    await expect(fs.stat(oversizeTemp)).resolves.toBeDefined();

    // 3) Tampering <=2 MiB stale temp entry to sha256: null is also hard-refused.
    const nullDigestTemp = await executeLegacyPromptHubArtifactPlan({
      preview: {
        ...preview,
        entries: preview.entries.map((entry) => {
          if (entry.entryId === exactEntry!.entryId) {
            return {
              ...entry,
              sha256: null,
            };
          }
          return entry;
        }),
      },
      backupRoot,
      selectedEntryIds: [exactEntry!.entryId],
      allowedScanRoots: [claudeRoot],
      now,
    });
    expect(nullDigestTemp.deletedCount).toBe(0);
    expect(nullDigestTemp.rejectedCount).toBe(1);
    expect(nullDigestTemp.results[0].errorCode).toBe(
      ERR_LEGACY_ARTIFACT_MODIFIED,
    );
    await expect(fs.stat(exactLimitTemp)).resolves.toBeDefined();
  });
});
