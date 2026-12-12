/**
 * @vitest-environment node
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createManagedAgentConfigBackup,
  DEFAULT_STALE_TEMP_AGE_MS,
  ERR_LEGACY_ARTIFACT_PATH_INVALID,
  ERR_LEGACY_ARTIFACT_SIZE_INVALID,
  MAX_MIGRATABLE_ARTIFACT_BYTES,
  type AgentConfigEncryption,
} from "@prompthub/core";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  AgentConfigBackupDeleteResponse,
  AgentConfigBackupListResponse,
  AgentConfigBackupRestoreResponse,
  AgentLegacyArtifactExecuteResponse,
  AgentLegacyArtifactPreviewResponse,
} from "@prompthub/shared/types";

const handleMock = vi.fn();

vi.mock("electron", () => ({
  ipcMain: {
    handle: handleMock,
  },
}));

const ENCRYPTED_PREFIX = "enc:v1:";
const TEMP_DIR_PREFIX = "prompthub-agent-backup-ipc-";
const TEST_SECRET_VALUE = "sk-test-secret-credential-do-not-leak";
const TEST_FIXED_NOW = new Date("2026-12-12T12:00:00.000Z");

type IpcHandler = (_event: unknown, ...args: unknown[]) => Promise<unknown>;

const temporaryRoots: string[] = [];

async function createTempDir(prefix = TEMP_DIR_PREFIX): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(dir);
  return dir;
}

function createFakeEncryption(available = true): AgentConfigEncryption {
  return {
    isEncryptionAvailable(): boolean {
      return available;
    },
    encryptString(value: string): Buffer {
      return Buffer.from(`${ENCRYPTED_PREFIX}${value}`, "utf8");
    },
    decryptString(value: Buffer): string {
      const decoded = value.toString("utf8");
      if (!decoded.startsWith(ENCRYPTED_PREFIX)) {
        throw new Error("bad ciphertext");
      }
      return decoded.slice(ENCRYPTED_PREFIX.length);
    },
  };
}

async function writeWithMtime(
  filePath: string,
  content: string | Buffer,
  mtime: Date,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content);
  await fs.utimes(filePath, mtime, mtime);
}

afterEach(async () => {
  handleMock.mockReset();
  const { clearDesktopLegacyArtifactPreviewCache } = await import(
    "../../../src/main/services/agent-legacy-artifact-service"
  );
  clearDesktopLegacyArtifactPreviewCache();
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

async function registerWithService(options: {
  userDataPath: string;
  homeDir: string;
  encryption?: AgentConfigEncryption;
  rootDirOverrides?: Record<string, string>;
  agentRoots?: Array<{
    agentId: string;
    rootPath: string;
    externalMcpPaths?: string[];
  }>;
  now?: () => Date;
}): Promise<Record<string, IpcHandler>> {
  handleMock.mockReset();
  const [{ createDesktopAgentConfigBackupService }, { registerAgentConfigBackupIPC }] =
    await Promise.all([
      import("../../../src/main/services/agent-config-backup-service"),
      import("../../../src/main/ipc/agent-config-backup.ipc"),
    ]);

  const service = createDesktopAgentConfigBackupService({
    userDataPath: options.userDataPath,
    homeDir: options.homeDir,
    encryption: options.encryption,
    rootDirOverrides: options.rootDirOverrides,
    agentRoots: options.agentRoots,
    overrideLookup: () => undefined,
    now: options.now,
  });
  registerAgentConfigBackupIPC(service);

  const handlers: Record<string, IpcHandler> = {};
  for (const [channel, handler] of handleMock.mock.calls) {
    handlers[String(channel)] = handler as IpcHandler;
  }
  return handlers;
}

describe("Agent config backup & legacy artifact IPC", () => {
  it("independently derives non-empty builtin target allowlists and rejects custom/unknown agents", async () => {
    const {
      ERR_AGENT_CONFIG_BACKUP_AGENT_UNSUPPORTED,
      resolveAllowedAgentBackupRestoreTargets,
    } = await import(
      "../../../src/main/services/agent-config-backup-service"
    );
    const sandbox = await createTempDir();
    const fakeHome = path.join(sandbox, "home");

    const codexTargets = resolveAllowedAgentBackupRestoreTargets("codex", {
      homeDir: fakeHome,
      targetPlatform: "darwin",
      environment: {},
      overrideLookup: () => undefined,
    });
    expect(codexTargets).toContain(path.join(fakeHome, ".codex", "config.toml"));
    expect(codexTargets).toContain(path.join(fakeHome, ".codex", "AGENTS.md"));

    const claudeTargets = resolveAllowedAgentBackupRestoreTargets("claude", {
      homeDir: fakeHome,
      targetPlatform: "darwin",
      environment: {},
      overrideLookup: () => undefined,
    });
    expect(claudeTargets).toContain(
      path.join(fakeHome, ".claude", "settings.json"),
    );
    expect(claudeTargets).toContain(path.join(fakeHome, ".claude.json"));

    const piTargets = resolveAllowedAgentBackupRestoreTargets("pi", {
      homeDir: fakeHome,
      targetPlatform: "darwin",
      environment: {},
      overrideLookup: () => undefined,
    });
    expect(piTargets).toContain(
      path.join(fakeHome, ".pi", "agent", "models.json"),
    );
    expect(piTargets).toContain(
      path.join(fakeHome, ".pi", "agent", "auth.json"),
    );

    expect(() =>
      resolveAllowedAgentBackupRestoreTargets("custom-user-agent", {
        homeDir: fakeHome,
        overrideLookup: () => undefined,
      }),
    ).toThrow(ERR_AGENT_CONFIG_BACKUP_AGENT_UNSUPPORTED);
  });

  it("lists sanitized centralized backups without leaking ciphertext, credentials, or internal paths", async () => {
    const sandbox = await createTempDir();
    const fakeHome = path.join(sandbox, "home");
    const userDataPath = path.join(sandbox, "userData");
    const backupRoot = path.join(userDataPath, "agent-config-backups");
    const codexRoot = path.join(fakeHome, ".codex");
    const claudeRoot = path.join(fakeHome, ".claude");
    const codexConfig = path.join(codexRoot, "config.toml");
    const claudeMcp = path.join(fakeHome, ".claude.json");
    const encryption = createFakeEncryption(true);

    const olderCodex = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: codexConfig,
      content: `api_key = "${TEST_SECRET_VALUE}"\nmodel = "gpt-5"\n`,
      mode: "encrypted",
      encryption,
      now: new Date(TEST_FIXED_NOW.getTime() - 60_000),
    });
    const newerCodex = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: codexConfig,
      content: `api_key = "${TEST_SECRET_VALUE}"\nmodel = "gpt-5.1"\n`,
      mode: "encrypted",
      encryption,
      now: TEST_FIXED_NOW,
    });
    const claudeBackup = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath: claudeMcp,
      content: JSON.stringify({ mcpServers: { demo: { token: TEST_SECRET_VALUE } } }),
      mode: "plain",
      now: TEST_FIXED_NOW,
    });

    // Plant a corrupt backup directory to verify skippedCorruptCount reporting.
    const corruptDir = path.join(backupRoot, "codex", "1700000000000-corrupt");
    await fs.mkdir(corruptDir, { recursive: true });
    await fs.writeFile(
      path.join(corruptDir, "backup-meta.json"),
      "{not-json",
      "utf8",
    );

    const handlers = await registerWithService({
      userDataPath,
      homeDir: fakeHome,
      encryption,
      rootDirOverrides: {
        codex: codexRoot,
        claude: claudeRoot,
      },
    });

    const allListed = (await handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUPS_LIST](
      {},
      undefined,
    )) as AgentConfigBackupListResponse;

    expect(allListed.totalCount).toBe(3);
    expect(allListed.skippedCorruptCount).toBe(1);
    expect(allListed.totalBytes).toBeGreaterThan(0);

    const serialized = JSON.stringify(allListed);
    expect(serialized).not.toContain(TEST_SECRET_VALUE);
    expect(serialized).not.toContain(ENCRYPTED_PREFIX);
    expect(serialized).not.toContain("backupPath");
    expect(serialized).not.toContain("entryDir");

    const newerEntry = allListed.entries.find(
      (entry) => entry.backupId === newerCodex?.backupId,
    );
    const olderEntry = allListed.entries.find(
      (entry) => entry.backupId === olderCodex?.backupId,
    );
    const claudeEntry = allListed.entries.find(
      (entry) => entry.backupId === claudeBackup?.backupId,
    );
    expect(newerEntry?.targetFileName).toBe("config.toml");
    expect(newerEntry?.restorable).toBe(true);
    expect(newerEntry?.isLatestForTarget).toBe(true);
    expect(olderEntry?.isLatestForTarget).toBe(false);
    expect(claudeEntry?.restorable).toBe(true);

    const codexOnly = (await handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUPS_LIST](
      {},
      { agentId: "codex" },
    )) as AgentConfigBackupListResponse;
    expect(codexOnly.totalCount).toBe(2);
    expect(codexOnly.entries.every((entry) => entry.agentId === "codex")).toBe(
      true,
    );
  });

  it("restores allowlisted encrypted/plain backups with pre-restore safety point and rejects unallowlisted or tampered targets", async () => {
    const sandbox = await createTempDir();
    const fakeHome = path.join(sandbox, "home");
    const userDataPath = path.join(sandbox, "userData");
    const backupRoot = path.join(userDataPath, "agent-config-backups");
    const codexRoot = path.join(fakeHome, ".codex");
    const codexConfig = path.join(codexRoot, "config.toml");
    const outsideTarget = path.join(sandbox, "outside", "config.toml");
    const encryption = createFakeEncryption(true);

    await fs.mkdir(codexRoot, { recursive: true });
    await fs.mkdir(path.dirname(outsideTarget), { recursive: true });
    await fs.writeFile(codexConfig, 'model = "current-live"\n', "utf8");
    await fs.writeFile(outsideTarget, 'model = "do-not-overwrite"\n', "utf8");

    const encryptedBackup = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: codexConfig,
      content: 'model = "restored-from-encrypted"\n',
      mode: "encrypted",
      encryption,
      now: new Date(TEST_FIXED_NOW.getTime() - 120_000),
    });

    // Craft a backup pointing outside the builtin codex allowlist.
    const unallowlistedBackup = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: outsideTarget,
      content: 'model = "malicious-overwrite"\n',
      mode: "plain",
      now: new Date(TEST_FIXED_NOW.getTime() - 60_000),
    });

    const handlers = await registerWithService({
      userDataPath,
      homeDir: fakeHome,
      encryption,
      rootDirOverrides: {
        codex: codexRoot,
      },
      now: () => TEST_FIXED_NOW,
    });

    // 1) Reject renderer attempt to pass targetPath or allowedTargetPaths.
    await expect(
      handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_RESTORE](
        {},
        {
          backupId: encryptedBackup!.backupId,
          targetPath: outsideTarget,
        },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_INPUT_INVALID");

    // 2) Reject backup whose metadata sourcePath is outside builtin platform allowlist.
    await expect(
      handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_RESTORE](
        {},
        { backupId: unallowlistedBackup!.backupId },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");
    expect(await fs.readFile(outsideTarget, "utf8")).toBe(
      'model = "do-not-overwrite"\n',
    );

    // 3) Valid encrypted restore succeeds, writes restored content, and creates pre-restore safety point.
    const receipt = (await handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_RESTORE](
      {},
      { backupId: encryptedBackup!.backupId },
    )) as AgentConfigBackupRestoreResponse;

    expect(receipt.restoredBackupId).toBe(encryptedBackup!.backupId);
    expect(receipt.agentId).toBe("codex");
    expect(receipt.restoredFileName).toBe("config.toml");
    expect(receipt.restoredPath).toBe(codexConfig);
    expect(receipt.safetyBackupCreated).toBe(true);
    expect(receipt.safetyBackupId).toMatch(/^codex\//u);
    expect(JSON.stringify(receipt)).not.toContain("safetyBackupPath");
    expect(await fs.readFile(codexConfig, "utf8")).toBe(
      'model = "restored-from-encrypted"\n',
    );

    // 4) Encrypted restore fails cleanly when encryption service is unavailable.
    const unavailableHandlers = await registerWithService({
      userDataPath,
      homeDir: fakeHome,
      encryption: createFakeEncryption(false),
      rootDirOverrides: {
        codex: codexRoot,
      },
    });
    await expect(
      unavailableHandlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_RESTORE](
        {},
        { backupId: encryptedBackup!.backupId },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE");
  });

  it("protects the latest safety point by default on delete and enforces safe deletion rules", async () => {
    const sandbox = await createTempDir();
    const fakeHome = path.join(sandbox, "home");
    const userDataPath = path.join(sandbox, "userData");
    const backupRoot = path.join(userDataPath, "agent-config-backups");
    const codexRoot = path.join(fakeHome, ".codex");
    const codexConfig = path.join(codexRoot, "config.toml");

    const older = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: codexConfig,
      content: 'model = "v1"\n',
      mode: "plain",
      now: new Date(TEST_FIXED_NOW.getTime() - 120_000),
    });
    const latest = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: codexConfig,
      content: 'model = "v2"\n',
      mode: "plain",
      now: TEST_FIXED_NOW,
    });

    const handlers = await registerWithService({
      userDataPath,
      homeDir: fakeHome,
      rootDirOverrides: {
        codex: codexRoot,
      },
    });

    // 1) Reject malformed backupId traversal.
    await expect(
      handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE](
        {},
        { backupId: "../codex/123" },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_INPUT_INVALID");

    // 2) Protect latest safety point by default.
    await expect(
      handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE](
        {},
        { backupId: latest!.backupId },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_LATEST_PROTECTED");
    await expect(fs.stat(latest!.entryDir)).resolves.toBeDefined();

    // 3) Deleting historical backup succeeds cleanly.
    const deletedOlder = (await handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE](
      {},
      { backupId: older!.backupId },
    )) as AgentConfigBackupDeleteResponse;
    expect(deletedOlder.deleted).toBe(true);
    expect(deletedOlder.freedBytes).toBeGreaterThan(0);
    await expect(fs.stat(older!.entryDir)).rejects.toThrow();

    // 4) Explicit allowDeleteLatest: true removes the latest safety point when confirmed.
    const deletedLatest = (await handlers[
      IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE
    ](
      {},
      {
        backupId: latest!.backupId,
        allowDeleteLatest: true,
      },
    )) as AgentConfigBackupDeleteResponse;
    expect(deletedLatest.deleted).toBe(true);
    await expect(fs.stat(latest!.entryDir)).rejects.toThrow();
  });

  it("previews and executes legacy artifacts strictly by previewId, blocks HOME projectDirs, rejects oversize temps, and sanitizes errors", async () => {
    const sandbox = await createTempDir();
    const fakeHome = path.join(sandbox, "home");
    const userDataPath = path.join(sandbox, "userData");
    const claudeRoot = path.join(fakeHome, ".claude");
    const projectDir = path.join(fakeHome, "workspace", "demo-app");
    const staleTime = new Date(
      TEST_FIXED_NOW.getTime() - DEFAULT_STALE_TEMP_AGE_MS - 60_000,
    );

    const legacyMcpBackup = path.join(
      claudeRoot,
      "mcp.json.prompthub-mcp-backup-1700000001",
    );
    const staleTemp = path.join(projectDir, "draft.prompthub-tmp-1-a");
    const oversizeTemp = path.join(projectDir, "huge.prompthub-tmp-2-b");
    const protectedMarker = path.join(claudeRoot, ".prompthub-managed.json");

    await writeWithMtime(
      legacyMcpBackup,
      JSON.stringify({ mcpServers: { demo: { command: "npx" } } }),
      staleTime,
    );
    await writeWithMtime(staleTemp, "stale-temp-payload", staleTime);
    await writeWithMtime(
      oversizeTemp,
      Buffer.alloc(MAX_MIGRATABLE_ARTIFACT_BYTES + 1, 0x63),
      staleTime,
    );
    await writeWithMtime(protectedMarker, '{"managed":true}', staleTime);

    const handlers = await registerWithService({
      userDataPath,
      homeDir: fakeHome,
      agentRoots: [
        {
          agentId: "claude",
          rootPath: claudeRoot,
        },
      ],
      now: () => TEST_FIXED_NOW,
    });

    // 1) Reject HOME and HOME ancestor as projectDirs, and reject extra keys on preview.
    await expect(
      handlers[IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_PREVIEW](
        {},
        { projectDirs: [fakeHome] },
      ),
    ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    await expect(
      handlers[IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_PREVIEW](
        {},
        { projectDirs: [sandbox] },
      ),
    ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);
    await expect(
      handlers[IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_PREVIEW](
        {},
        { staleTempAgeMs: 0 },
      ),
    ).rejects.toThrow("LEGACY_ARTIFACT_INPUT_INVALID");

    // 2) Valid preview returns previewId and strips internal inode/digest fields.
    const preview = (await handlers[
      IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_PREVIEW
    ](
      {},
      { projectDirs: [projectDir] },
    )) as AgentLegacyArtifactPreviewResponse;

    expect(preview.previewId).toBeTruthy();
    expect(JSON.stringify(preview)).not.toContain("fileDev");
    expect(JSON.stringify(preview)).not.toContain("fileIno");
    expect(JSON.stringify(preview)).not.toContain("sha256");

    const migrateEntry = preview.entries.find(
      (entry) => entry.filePath === legacyMcpBackup,
    );
    const staleEntry = preview.entries.find(
      (entry) => entry.filePath === staleTemp,
    );
    const oversizeEntry = preview.entries.find(
      (entry) => entry.filePath === oversizeTemp,
    );
    const markerEntry = preview.entries.find(
      (entry) => entry.filePath === protectedMarker,
    );

    expect(migrateEntry?.actionable).toBe(true);
    expect(staleEntry?.actionable).toBe(true);
    expect(oversizeEntry?.actionable).toBe(false);
    expect(oversizeEntry?.reason).toBe("exceeds_size_limit");
    expect(markerEntry?.actionable).toBe(false);

    // 3) Execute strictly rejects renderer attempts to pass paths, thresholds, or digests.
    await expect(
      handlers[IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_EXECUTE](
        {},
        {
          previewId: preview.previewId,
          selectedItemIds: [staleEntry!.entryId],
          staleTempAgeMs: 0,
        },
      ),
    ).rejects.toThrow("LEGACY_ARTIFACT_INPUT_INVALID");
    await expect(
      handlers[IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_EXECUTE](
        {},
        {
          previewId: preview.previewId,
          selectedItemIds: [staleEntry!.entryId],
          filePath: staleTemp,
        },
      ),
    ).rejects.toThrow("LEGACY_ARTIFACT_INPUT_INVALID");

    // 4) Dry-run leaves all files untouched and rejects oversize temp + protected marker.
    const dryRunResult = (await handlers[
      IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_EXECUTE
    ](
      {},
      {
        previewId: preview.previewId,
        selectedItemIds: [
          migrateEntry!.entryId,
          staleEntry!.entryId,
          oversizeEntry!.entryId,
          markerEntry!.entryId,
        ],
        dryRun: true,
      },
    )) as AgentLegacyArtifactExecuteResponse;

    expect(dryRunResult.dryRun).toBe(true);
    expect(dryRunResult.plannedCount).toBe(2);
    expect(dryRunResult.rejectedCount).toBe(2);
    expect(
      dryRunResult.results.find((item) => item.entryId === oversizeEntry!.entryId)
        ?.errorCode,
    ).toBe(ERR_LEGACY_ARTIFACT_SIZE_INVALID);
    await expect(fs.stat(legacyMcpBackup)).resolves.toBeDefined();
    await expect(fs.stat(staleTemp)).resolves.toBeDefined();
    await expect(fs.stat(oversizeTemp)).resolves.toBeDefined();
    await expect(fs.stat(protectedMarker)).resolves.toBeDefined();

    // 5) Real execute migrates legacy backup, deletes <=2 MiB stale temp, and preserves oversize temp + protected marker.
    const realResult = (await handlers[
      IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_EXECUTE
    ](
      {},
      {
        previewId: preview.previewId,
        selectedItemIds: [
          migrateEntry!.entryId,
          staleEntry!.entryId,
          oversizeEntry!.entryId,
          markerEntry!.entryId,
        ],
        dryRun: false,
      },
    )) as AgentLegacyArtifactExecuteResponse;

    expect(realResult.dryRun).toBe(false);
    expect(realResult.migratedCount).toBe(1);
    expect(realResult.deletedCount).toBe(1);
    expect(realResult.rejectedCount).toBe(2);
    expect(JSON.stringify(realResult)).not.toContain("centralBackupPath");
    await expect(fs.stat(legacyMcpBackup)).rejects.toThrow();
    await expect(fs.stat(staleTemp)).rejects.toThrow();
    await expect(fs.stat(oversizeTemp)).resolves.toBeDefined();
    await expect(fs.stat(protectedMarker)).resolves.toBeDefined();
  });

  it("masks unexpected internal errors so IPC never leaks stack traces or credential strings", async () => {
    handleMock.mockReset();
    const { registerAgentConfigBackupIPC } = await import(
      "../../../src/main/ipc/agent-config-backup.ipc"
    );
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    registerAgentConfigBackupIPC({
      listBackups: vi.fn(async () => {
        throw new Error(`boom ${TEST_SECRET_VALUE}`);
      }),
      restoreBackup: vi.fn(async () => {
        throw new Error(`secret-path ${TEST_SECRET_VALUE}`);
      }),
      deleteBackup: vi.fn(async () => {
        throw new Error(`internal-stack ${TEST_SECRET_VALUE}`);
      }),
      previewLegacyArtifacts: vi.fn(async () => {
        throw new Error(`preview-secret ${TEST_SECRET_VALUE}`);
      }),
      executeLegacyArtifacts: vi.fn(async () => {
        throw new Error(`execute-secret ${TEST_SECRET_VALUE}`);
      }),
    });

    const handlers: Record<string, IpcHandler> = {};
    for (const [channel, handler] of handleMock.mock.calls) {
      handlers[String(channel)] = handler as IpcHandler;
    }

    await expect(
      handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUPS_LIST]({}, undefined),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_OPERATION_FAILED");
    await expect(
      handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_RESTORE](
        {},
        { backupId: "codex/1700000000000-abcdef123456" },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_OPERATION_FAILED");
    await expect(
      handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE](
        {},
        { backupId: "codex/1700000000000-abcdef123456" },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_OPERATION_FAILED");
    await expect(
      handlers[IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_PREVIEW]({}, undefined),
    ).rejects.toThrow("LEGACY_ARTIFACT_OPERATION_FAILED");
    await expect(
      handlers[IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_EXECUTE](
        {},
        {
          previewId: "12345678-1234-1234-1234-1234567890ab",
          selectedItemIds: [],
          dryRun: true,
        },
      ),
    ).rejects.toThrow("LEGACY_ARTIFACT_OPERATION_FAILED");

    consoleErrorSpy.mockRestore();
  });

  it("verifies real payload integrity on list and delete across tampered plain/encrypted backups, post-restore corrupt safety points, and unavailable encryption", async () => {
    const sandbox = await createTempDir();
    const fakeHome = path.join(sandbox, "home");
    const userDataPath = path.join(sandbox, "userData");
    const backupRoot = path.join(userDataPath, "agent-config-backups");
    const codexRoot = path.join(fakeHome, ".codex");
    const claudeRoot = path.join(fakeHome, ".claude");
    const codexConfig = path.join(codexRoot, "config.toml");
    const claudeSettings = path.join(claudeRoot, "settings.json");
    const encryption = createFakeEncryption(true);

    await fs.mkdir(codexRoot, { recursive: true });
    await fs.mkdir(claudeRoot, { recursive: true });

    // Scenario 1: Equal-length tamper on newest plain backup must NOT displace older valid plain backup.
    const olderPlain = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: codexConfig,
      content: 'model = "good-v1"\n',
      mode: "plain",
      now: new Date(TEST_FIXED_NOW.getTime() - 120_000),
    });
    const newerPlain = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: codexConfig,
      content: 'model = "good-v2"\n',
      mode: "plain",
      now: new Date(TEST_FIXED_NOW.getTime() - 60_000),
    });
    // Rewrite newest plain payload with identical byte length.
    await fs.writeFile(newerPlain!.backupPath, 'model = "bad!-v2"\n', "utf8");

    const handlers = await registerWithService({
      userDataPath,
      homeDir: fakeHome,
      encryption,
      rootDirOverrides: {
        codex: codexRoot,
        claude: claudeRoot,
      },
      now: () => TEST_FIXED_NOW,
    });

    const plainList = (await handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUPS_LIST](
      {},
      { agentId: "codex" },
    )) as AgentConfigBackupListResponse;
    expect(plainList.skippedCorruptCount).toBe(1);
    expect(plainList.totalCount).toBe(1);
    expect(plainList.entries[0].backupId).toBe(olderPlain!.backupId);
    expect(plainList.entries[0].isLatestForTarget).toBe(true);
    expect(plainList.entries[0].restorable).toBe(true);

    // Default delete on the sole remaining valid backup must be refused.
    await expect(
      handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE](
        {},
        { backupId: olderPlain!.backupId },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_LATEST_PROTECTED");
    await expect(fs.stat(olderPlain!.entryDir)).resolves.toBeDefined();

    // Corrupt newest entry itself can be cleaned up without allowDeleteLatest.
    const cleanedCorruptPlain = (await handlers[
      IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE
    ](
      {},
      { backupId: newerPlain!.backupId },
    )) as AgentConfigBackupDeleteResponse;
    expect(cleanedCorruptPlain.deleted).toBe(true);
    await expect(fs.stat(olderPlain!.entryDir)).resolves.toBeDefined();

    // Scenario 2: Flipping 1 byte inside newest encrypted backup must NOT displace older valid encrypted backup.
    const olderEnc = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath: claudeSettings,
      content: '{"model":"claude-v1"}\n',
      mode: "encrypted",
      encryption,
      now: new Date(TEST_FIXED_NOW.getTime() - 120_000),
    });
    const newerEnc = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "claude",
      sourcePath: claudeSettings,
      content: '{"model":"claude-v2"}\n',
      mode: "encrypted",
      encryption,
      now: new Date(TEST_FIXED_NOW.getTime() - 60_000),
    });
    const parsedEncJson = JSON.parse(
      await fs.readFile(newerEnc!.backupPath, "utf8"),
    ) as { version: number; payload: string };
    const decodedBytes = Buffer.from(parsedEncJson.payload, "base64");
    decodedBytes[decodedBytes.length - 1] =
      decodedBytes[decodedBytes.length - 1] ^ 0x01;
    await fs.writeFile(
      newerEnc!.backupPath,
      JSON.stringify({
        version: parsedEncJson.version,
        payload: decodedBytes.toString("base64"),
      }),
      "utf8",
    );

    const encList = (await handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUPS_LIST](
      {},
      { agentId: "claude" },
    )) as AgentConfigBackupListResponse;
    expect(encList.skippedCorruptCount).toBe(1);
    expect(encList.totalCount).toBe(1);
    expect(encList.entries[0].backupId).toBe(olderEnc!.backupId);
    expect(encList.entries[0].isLatestForTarget).toBe(true);
    expect(encList.entries[0].restorable).toBe(true);

    await expect(
      handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE](
        {},
        { backupId: olderEnc!.backupId },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_LATEST_PROTECTED");
    await expect(fs.stat(olderEnc!.entryDir)).resolves.toBeDefined();

    // Clean up corrupt encrypted entry before Scenario 3.
    await handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE](
      {},
      { backupId: newerEnc!.backupId },
    );

    // Scenario 3: Restore encrypted backup creates a fresh safety point; list is opened while safety point is valid,
    // then safety point becomes corrupt before user attempts default delete of older valid backup.
    await fs.writeFile(claudeSettings, '{"model":"live-before-restore"}\n', "utf8");
    const restoreReceipt = (await handlers[
      IPC_CHANNELS.AGENT_CONFIG_BACKUP_RESTORE
    ](
      {},
      { backupId: olderEnc!.backupId },
    )) as AgentConfigBackupRestoreResponse;
    expect(restoreReceipt.safetyBackupCreated).toBe(true);
    expect(restoreReceipt.safetyBackupId).toBeTruthy();

    // Open list BEFORE safety point is corrupted: olderEnc is currently not latest.
    const preCorruptionList = (await handlers[
      IPC_CHANNELS.AGENT_CONFIG_BACKUPS_LIST
    ](
      {},
      { agentId: "claude" },
    )) as AgentConfigBackupListResponse;
    const preOlderEntry = preCorruptionList.entries.find(
      (entry) => entry.backupId === olderEnc!.backupId,
    );
    const preSafetyEntry = preCorruptionList.entries.find(
      (entry) => entry.backupId === restoreReceipt.safetyBackupId,
    );
    expect(preSafetyEntry?.isLatestForTarget).toBe(true);
    expect(preOlderEntry?.isLatestForTarget).toBe(false);

    // Corrupt the newly generated safety point on disk after list was opened.
    const safetyParts = restoreReceipt.safetyBackupId!.split("/");
    const safetyPayloadPath = path.join(
      backupRoot,
      safetyParts[0],
      safetyParts[1],
      "settings.json.enc",
    );
    const safetyJson = JSON.parse(
      await fs.readFile(safetyPayloadPath, "utf8"),
    ) as { version: number; payload: string };
    const safetyBytes = Buffer.from(safetyJson.payload, "base64");
    safetyBytes[0] = safetyBytes[0] ^ 0x01;
    await fs.writeFile(
      safetyPayloadPath,
      JSON.stringify({
        version: safetyJson.version,
        payload: safetyBytes.toString("base64"),
      }),
      "utf8",
    );

    // Real-time re-verification on delete must block deleting olderEnc!
    await expect(
      handlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE](
        {},
        { backupId: olderEnc!.backupId },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_LATEST_PROTECTED");
    await expect(fs.stat(olderEnc!.entryDir)).resolves.toBeDefined();

    // Scenario 4: Older valid plain backup + newer encrypted backup while encryption is unavailable.
    const newerEncOnCodex = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: codexConfig,
      content: 'model = "enc-v3"\n',
      mode: "encrypted",
      encryption,
      now: new Date(TEST_FIXED_NOW.getTime() + 60_000),
    });

    const lockedHandlers = await registerWithService({
      userDataPath,
      homeDir: fakeHome,
      encryption: createFakeEncryption(false),
      rootDirOverrides: {
        codex: codexRoot,
        claude: claudeRoot,
      },
      now: () => TEST_FIXED_NOW,
    });

    const lockedList = (await lockedHandlers[
      IPC_CHANNELS.AGENT_CONFIG_BACKUPS_LIST
    ](
      {},
      { agentId: "codex" },
    )) as AgentConfigBackupListResponse;
    expect(lockedList.skippedCorruptCount).toBe(0);
    expect(lockedList.totalCount).toBe(2);

    const lockedEncEntry = lockedList.entries.find(
      (entry) => entry.backupId === newerEncOnCodex!.backupId,
    );
    const lockedPlainEntry = lockedList.entries.find(
      (entry) => entry.backupId === olderPlain!.backupId,
    );
    expect(lockedEncEntry?.restorable).toBe(false);
    expect(lockedEncEntry?.isLatestForTarget).toBe(false);
    expect(lockedPlainEntry?.restorable).toBe(true);
    expect(lockedPlainEntry?.isLatestForTarget).toBe(true);

    // Default delete on the older plain backup must be blocked because the newer encrypted backup is unverifiable.
    await expect(
      lockedHandlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE](
        {},
        { backupId: olderPlain!.backupId },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_LATEST_PROTECTED");
    await expect(fs.stat(olderPlain!.entryDir)).resolves.toBeDefined();

    // Default delete on the unverifiable encrypted backup is also conservatively protected unless explicitly confirmed.
    await expect(
      lockedHandlers[IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE](
        {},
        { backupId: newerEncOnCodex!.backupId },
      ),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_LATEST_PROTECTED");
    await expect(fs.stat(newerEncOnCodex!.entryDir)).resolves.toBeDefined();
  });
});
