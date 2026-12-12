/**
 * @vitest-environment node
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_STALE_TEMP_AGE_MS,
  ERR_LEGACY_ARTIFACT_PATH_INVALID,
  listManagedAgentConfigBackups,
  restoreManagedAgentConfigBackup,
} from "@prompthub/core";
import {
  executeDesktopLegacyPromptHubArtifactPlan,
  previewDesktopLegacyPromptHubArtifacts,
} from "../../../src/main/services/agent-legacy-artifact-service";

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

async function writeWithMtime(
  filePath: string,
  content: string,
  mtime: Date,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, "utf8");
  await fs.utimes(filePath, mtime, mtime);
}

describe("desktop legacy *.prompthub-* artifact preview & execution service (issue #203 slice 2)", () => {
  it("previews, dry-runs, migrates into <userData>/agent-config-backups, cleans stale temps, and enforces allowlist boundaries", async () => {
    const sandbox = await createTempDir("desktop-legacy-artifacts-");
    const userDataPath = path.join(sandbox, "userData");
    const fakeHome = path.join(sandbox, "home");
    const claudeRoot = path.join(fakeHome, ".claude");
    const externalMcpPath = path.join(fakeHome, ".claude.json");
    const projectDir = path.join(sandbox, "project-a");
    const outsideFile = path.join(sandbox, "outside.prompthub-tmp-1-2");
    const now = new Date("2026-12-12T12:00:00.000Z");
    const staleTime = new Date(now.getTime() - DEFAULT_STALE_TEMP_AGE_MS - 120_000);

    const legacyMcpBackup = path.join(
      fakeHome,
      ".claude.json.prompthub-mcp-backup-1700000000123",
    );
    const staleTemp = path.join(claudeRoot, "settings.json.prompthub-tmp-1-2");
    const marker = path.join(claudeRoot, ".prompthub-managed.json");
    const projectTemp = path.join(projectDir, ".prompthub-skills-lock-77");

    await writeWithMtime(legacyMcpBackup, '{"mcpServers":{"demo":{}}}\n', staleTime);
    await writeWithMtime(staleTemp, "orphan", staleTime);
    await writeWithMtime(marker, '{"managed":true}\n', staleTime);
    await writeWithMtime(projectTemp, "lock", staleTime);
    await writeWithMtime(outsideFile, "outside", staleTime);

    const agentRoots = [
      {
        agentId: "claude",
        rootPath: claudeRoot,
        externalMcpPaths: [externalMcpPath],
      },
    ];

    const preview = await previewDesktopLegacyPromptHubArtifacts({
      agentRoots,
      projectDirs: [projectDir],
      now,
    });
    expect(preview.summary.byCategory["protected-marker"].count).toBe(1);
    expect(preview.summary.byCategory["migrate-to-central"].count).toBe(1);
    expect(preview.summary.byCategory["cleanup-stale-temp"].count).toBe(2);

    const dryRun = await executeDesktopLegacyPromptHubArtifactPlan({
      userDataPath,
      preview,
      agentRoots,
      projectDirs: [projectDir],
      dryRun: true,
      now,
    });
    expect(dryRun.plannedCount).toBe(3);
    expect(dryRun.migratedCount).toBe(0);
    expect(dryRun.deletedCount).toBe(0);

    // Tampered preview entry pointing outside allowlisted roots must be rejected.
    const tamperedOutside = {
      ...preview.entries[0],
      entryId: "outside-tampered",
      filePath: outsideFile,
      scanRoot: sandbox,
      fileName: path.basename(outsideFile),
      category: "cleanup-stale-temp" as const,
      recommendedAction: "delete" as const,
      actionable: true,
    };
    const rejected = await executeDesktopLegacyPromptHubArtifactPlan({
      userDataPath,
      preview: {
        ...preview,
        entries: [...preview.entries, tamperedOutside],
      },
      selectedEntryIds: ["outside-tampered"],
      agentRoots,
      projectDirs: [projectDir],
      now,
    });
    expect(rejected.rejectedCount).toBe(1);
    expect(rejected.results[0].errorCode).toBe(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    await expect(fs.stat(outsideFile)).resolves.toBeDefined();

    // Real execution migrates into <userData>/agent-config-backups and cleans stale temps.
    const applied = await executeDesktopLegacyPromptHubArtifactPlan({
      userDataPath,
      preview,
      agentRoots,
      projectDirs: [projectDir],
      now,
    });
    expect(applied.migratedCount).toBe(1);
    expect(applied.deletedCount).toBe(2);
    expect(applied.failedCount).toBe(0);
    expect(applied.rejectedCount).toBe(0);

    await expect(fs.stat(legacyMcpBackup)).rejects.toThrow();
    await expect(fs.stat(staleTemp)).rejects.toThrow();
    await expect(fs.stat(projectTemp)).rejects.toThrow();
    await expect(fs.stat(marker)).resolves.toBeDefined();

    const backupRoot = path.join(userDataPath, "agent-config-backups");
    const listedBackups = await listManagedAgentConfigBackups({
      backupRoot,
      agentId: "claude",
    });
    expect(listedBackups.totalCount).toBe(1);
    expect(listedBackups.entries[0].sourcePath).toBe(externalMcpPath);

    // Restoring with explicit allowlist restores the migrated MCP config intact.
    await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: listedBackups.entries[0].backupId,
      allowedTargetPaths: [externalMcpPath],
    });
    expect(await fs.readFile(externalMcpPath, "utf8")).toBe(
      '{"mcpServers":{"demo":{}}}\n',
    );
  });
});
