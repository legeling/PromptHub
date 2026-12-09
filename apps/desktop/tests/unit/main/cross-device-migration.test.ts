/**
 * @vitest-environment node
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  writeCanonicalStorageAuthority,
  writeRuntimeLayoutState,
} from "@prompthub/core";
import type { DeviceMasterKeyStore } from "@prompthub/core/device-keyring";
import { CoreSettingsStore } from "@prompthub/core/settings-store";
import { migrateWorkspaceData } from "@prompthub/core/workspace-data-migrations";
import { closeDatabase, initDatabase, PromptDB } from "@prompthub/db";
import { acquireDatabaseClientLease } from "@prompthub/db/database-client-lock";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  CrossDeviceMigrationDiagnosticResult,
  CrossDeviceMigrationRepairResult,
} from "@prompthub/shared/types/cross-device-migration";
import { afterEach, describe, expect, it, vi } from "vitest";

const ipcHandlers = new Map<
  string,
  (event: unknown, ...args: unknown[]) => unknown
>();

vi.mock("electron", () => ({
  app: {
    getVersion: () => "0.6.5-beta.1",
  },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
        ipcHandlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => "",
  },
}));

import {
  configureRuntimePaths,
  getDatabasePath,
  resetRuntimePaths,
} from "../../../src/main/runtime-paths";
import { initDatabase as initDesktopDatabase } from "../../../src/main/database";
import {
  createStartupRecoveryController,
  registerCrossDeviceMigrationIPC,
} from "../../../src/main/services/cross-device-migration-ipc";
import {
  appendCrossDeviceMigrationLog,
  diagnoseDesktopCrossDeviceMigration,
  repairDesktopCrossDeviceMigration,
} from "../../../src/main/services/cross-device-migration-service";

const AUTHORIZED_WINDOW_ID = 42;
const UNAUTHORIZED_WINDOW_ID = 99;
const SAMPLE_CONSISTENCY_ID = "b".repeat(64);
const SAMPLE_IMAGE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
const SECRET_API_KEY = "sk-desktop-cross-device-fixture-7788";

/**
 * 构造隔离内存主密钥存储，模拟跨设备 OS 钥匙串。
 *
 * @returns 内存实现的 `DeviceMasterKeyStore`
 * @throws {Error} 本函数不主动抛出异常
 */
function createMemoryKeyStore(): DeviceMasterKeyStore {
  const keys = new Map<string, Buffer>();
  return {
    read(keyId) {
      const value = keys.get(keyId);
      if (!value) {
        return null;
      }
      return Buffer.from(value);
    },
    write(keyId, key) {
      keys.set(keyId, Buffer.from(key));
    },
  };
}

/**
 * 构造已模拟跨机直搬（同时触发 3 道门槛）的桌面端隔离工作区夹具。
 *
 * @param roots - 用于 afterEach 统一清理的根目录集合
 * @returns 新设备路径、新设备空白钥匙串与源机器路径
 * @throws {Error} 夹具初始化失败时抛出异常
 */
function createMigratedDesktopFixture(roots: string[]): {
  parentDir: string;
  sourceRoot: string;
  targetRoot: string;
  targetKeyStore: DeviceMasterKeyStore;
} {
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-desktop-mig-"));
  roots.push(parentDir);

  const sourceRoot = path.join(parentDir, "old-pc-appdata");
  const targetRoot = path.join(parentDir, "new-pc-appdata");
  fs.mkdirSync(path.join(sourceRoot, "data", "assets", "images"), {
    recursive: true,
  });
  writeRuntimeLayoutState(sourceRoot);

  const db = initDatabase(path.join(sourceRoot, "data", "prompthub.db"));
  // 与真实 v0.6.4 桌面工作区一致，先完成数据库工作区迁移再发布权威标记。
  migrateWorkspaceData(db, sourceRoot, path.join(sourceRoot, "data", "skills"));
  const promptDb = new PromptDB(db);
  promptDb.insertPromptDirect({
    id: "desktop-prompt-1",
    title: "桌面端跨机保留提示词",
    userPrompt: "Survive directory copy across machines",
    variables: [],
    tags: ["desktop"],
    images: ["cover.png"],
    videos: [],
    isFavorite: false,
    isPinned: true,
    version: 1,
    currentVersion: 1,
    usageCount: 2,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  });

  const sourceKeyStore = createMemoryKeyStore();
  const settingsStore = new CoreSettingsStore({
    database: db,
    rootPath: sourceRoot,
    masterKeyStore: sourceKeyStore,
  });
  settingsStore.replaceRendererSettings({
    themeMode: "dark",
    aiApiKey: SECRET_API_KEY,
    aiProviders: [
      {
        id: "provider-a",
        name: "Provider A",
        baseUrl: "https://example.invalid/v1",
        apiKey: SECRET_API_KEY,
      },
    ],
  });
  closeDatabase();

  writeCanonicalStorageAuthority(sourceRoot, {
    consistencyId: SAMPLE_CONSISTENCY_ID,
    operationId: "op-old-pc",
  });

  fs.writeFileSync(
    path.join(sourceRoot, "data", "assets", "images", "cover.png"),
    SAMPLE_IMAGE_BYTES,
  );
  fs.cpSync(sourceRoot, targetRoot, { recursive: true });

  return {
    parentDir,
    sourceRoot,
    targetRoot,
    targetKeyStore: createMemoryKeyStore(),
  };
}

/**
 * 构造模拟主窗口 IPC 事件对象。
 *
 * @param senderId - 发送方窗口 ID
 * @param isMainFrame - 是否为主 frame
 * @returns 供 IPC handler 使用的事件对象
 * @throws {Error} 本函数不主动抛出异常
 */
function createMockIpcEvent(senderId: number, isMainFrame = true): unknown {
  const mainFrame = { routingId: 1 };
  let senderFrame = mainFrame;
  if (!isMainFrame) {
    senderFrame = { routingId: 2 };
  }
  return {
    sender: {
      id: senderId,
      mainFrame,
    },
    senderFrame,
  };
}

describe("desktop cross-device migration service and IPC (BACKLOG-20 Slice 2A)", () => {
  const roots: string[] = [];

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    ipcHandlers.clear();
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces main-window authorization, repairs all 3 migration gates via IPC, logs scrubbed audit entries, and boots cleanly afterwards", async () => {
    const fixture = createMigratedDesktopFixture(roots);
    configureRuntimePaths({ userDataPath: fixture.targetRoot });

    const restartSpy = vi.fn();
    const openRecoveryWindowSpy = vi.fn(async () => undefined);
    const controller = createStartupRecoveryController({
      getRootPath: () => fixture.targetRoot,
      getDatabasePathSafe: () => path.join(fixture.targetRoot, "data", "prompthub.db"),
      windowId: () => AUTHORIZED_WINDOW_ID,
      isDatabaseOpen: () => false,
      closeAndClearDatabase: () => closeDatabase(),
      reopenDatabase: () => initDesktopDatabase(),
      onDatabaseReopened: () => undefined,
      openRecoveryWindow: openRecoveryWindowSpy,
      restart: restartSpy,
      quit: () => undefined,
      logEvent: () => undefined,
      masterKeyStore: fixture.targetKeyStore,
    });

    controller.registerIpc();

    // 1. 主进程早期启动因 rootIdentity 不匹配失败 -> 自动进入跨机恢复模式而非直接退出，且零静默改文件
    const outcome = await controller.handleStartupError(
      new Error("PromptHub storage layout root identity mismatch"),
    );
    expect(outcome).toBe("cross-device-migration-recovery");
    expect(controller.getActiveMode()).toBe("cross-device-migration");
    expect(openRecoveryWindowSpy).toHaveBeenCalledTimes(1);

    const diagnoseHandler = ipcHandlers.get(
      IPC_CHANNELS.CROSS_DEVICE_MIGRATION_DIAGNOSE,
    );
    const diagHandler = ipcHandlers.get(
      IPC_CHANNELS.CROSS_DEVICE_MIGRATION_DIAGNOSE,
    );
    const normalDiag = diagHandler?.(
      createMockIpcEvent(AUTHORIZED_WINDOW_ID, true),
    ) as CrossDeviceMigrationDiagnosticResult;
    expect(normalDiag.success).toBe(true);
    if (!normalDiag.success) {
      throw new Error("Expected successful normal-mode diagnosis");
    }
    expect(normalDiag.diagnostic.canRepair).toBe(true);
    expect(normalDiag.diagnostic.blockers).toEqual([]);

    const repairHandler = ipcHandlers.get(
      IPC_CHANNELS.CROSS_DEVICE_MIGRATION_REPAIR,
    );
    const restartHandler = ipcHandlers.get(
      IPC_CHANNELS.CROSS_DEVICE_MIGRATION_RESTART,
    );
    expect(diagnoseHandler).toBeDefined();
    expect(repairHandler).toBeDefined();
    expect(restartHandler).toBeDefined();

    // 2. 非授权窗口或子 frame 调用必须被拒绝
    const unauthorizedResult = diagnoseHandler?.(
      createMockIpcEvent(UNAUTHORIZED_WINDOW_ID, true),
    ) as CrossDeviceMigrationDiagnosticResult;
    expect(unauthorizedResult.success).toBe(false);

    const subframeResult = repairHandler?.(
      createMockIpcEvent(AUTHORIZED_WINDOW_ID, false),
    ) as CrossDeviceMigrationRepairResult;
    expect(subframeResult.success).toBe(false);

    // 3. 主窗口调用诊断与一键受控自愈
    const diagResult = diagnoseHandler?.(
      createMockIpcEvent(AUTHORIZED_WINDOW_ID, true),
    ) as CrossDeviceMigrationDiagnosticResult;
    expect(diagResult.success).toBe(true);
    if (!diagResult.success) {
      throw new Error("Expected successful diagnosis");
    }
    expect(diagResult.diagnostic.canRepair).toBe(true);
    expect(diagResult.diagnostic.issues).toEqual([
      "LAYOUT_ROOT_IDENTITY_MISMATCH",
      "AUTHORITY_ROOT_IDENTITY_MISMATCH",
      "VAULT_UNREADABLE",
      "DANGLING_SECRET_REFERENCES",
    ]);

    const repairResult = repairHandler?.(
      createMockIpcEvent(AUTHORIZED_WINDOW_ID, true),
    ) as CrossDeviceMigrationRepairResult;
    expect(repairResult.success).toBe(true);
    expect(repairResult.repaired).toBe(true);
    expect(repairResult.needsRestart).toBe(true);
    expect(repairResult.vaultBackedUp).toBe(true);
    expect(repairResult.vaultBackupFileName).toMatch(
      /^vault\.enc\.unreadable-\d{8}T\d{6}Z(?:-[a-f0-9]{8})?\.bak$/u,
    );
    expect(repairResult.clearedReferenceCount).toBe(2);
    expect(repairResult.reboundLayoutState).toBe(true);
    expect(repairResult.reboundAuthorityState).toBe(true);
    expect(repairResult.credentialCategoriesToReenter).toEqual([
      "ai_provider_keys",
    ]);

    // 4. 验证脱敏日志写入 <activeRoot>/logs/startup.log 且绝不含本机路径与凭据明文
    const startupLogPath = path.join(fixture.targetRoot, "logs", "startup.log");
    const logText = fs.readFileSync(startupLogPath, "utf8");
    expect(logText).not.toContain("startup:cross_device_migration_diagnosed");
    expect(logText).toContain("startup:cross_device_migration_required");
    expect(logText).toContain("startup:cross_device_migration_repair");
    expect(logText).not.toContain(fixture.targetRoot);
    expect(logText).not.toContain(fixture.sourceRoot);
    expect(logText).not.toContain(SECRET_API_KEY);

    // 5. 触发重启 IPC 后，模拟新一次完整桌面启动：initDesktopDatabase + CoreSettingsStore 全部正常通过
    restartHandler?.(createMockIpcEvent(AUTHORIZED_WINDOW_ID, true));
    expect(restartSpy).toHaveBeenCalledTimes(1);

    const bootedDb = initDesktopDatabase();
    expect(getDatabasePath()).toBe(
      path.join(fixture.targetRoot, "data", "prompthub.db"),
    );
    expect(new PromptDB(bootedDb).getById("desktop-prompt-1")?.title).toBe(
      "桌面端跨机保留提示词",
    );
    const settingsAfterBoot = new CoreSettingsStore({
      database: bootedDb,
      rootPath: fixture.targetRoot,
      masterKeyStore: fixture.targetKeyStore,
    }).read();
    expect(settingsAfterBoot.themeMode).toBe("dark");
    expect(settingsAfterBoot.aiApiKey).toBeUndefined();
    expect(settingsAfterBoot.aiProviders).toEqual([
      {
        id: "provider-a",
        name: "Provider A",
        baseUrl: "https://example.invalid/v1",
      },
    ]);
    expect(
      fs.readFileSync(
        path.join(fixture.targetRoot, "data", "assets", "images", "cover.png"),
      ),
    ).toEqual(SAMPLE_IMAGE_BYTES);
  });

  it("opens read-only recovery guidance window for genuinely corrupt database while strictly refusing repair", async () => {
    const fixture = createMigratedDesktopFixture(roots);
    const corruptDbPath = path.join(fixture.targetRoot, "data", "prompthub.db");
    const corruptBytes = crypto.randomBytes(4096);
    fs.writeFileSync(corruptDbPath, corruptBytes);

    const openRecoveryWindowSpy = vi.fn(async () => undefined);
    const controller = createStartupRecoveryController({
      getRootPath: () => fixture.targetRoot,
      getDatabasePathSafe: () => corruptDbPath,
      windowId: () => AUTHORIZED_WINDOW_ID,
      isDatabaseOpen: () => false,
      closeAndClearDatabase: () => closeDatabase(),
      reopenDatabase: () => initDesktopDatabase(),
      onDatabaseReopened: () => undefined,
      openRecoveryWindow: openRecoveryWindowSpy,
      restart: () => undefined,
      quit: () => undefined,
      logEvent: () => undefined,
      masterKeyStore: fixture.targetKeyStore,
    });

    const outcome = await controller.handleStartupError(
      new Error("SQLITE_NOTADB: file is not a database"),
    );
    expect(outcome).toBe("cross-device-migration-recovery");
    expect(controller.getActiveMode()).toBe("cross-device-migration");
    expect(openRecoveryWindowSpy).toHaveBeenCalledTimes(1);

    const diag = diagnoseDesktopCrossDeviceMigration({
      activeRoot: fixture.targetRoot,
      masterKeyStore: fixture.targetKeyStore,
    });
    expect(diag.canRepair).toBe(false);
    expect(diag.blockers).toContain("DATABASE_CORRUPT");

    const repair = repairDesktopCrossDeviceMigration({
      activeRoot: fixture.targetRoot,
      earlyStartupRecoveryMode: true,
      masterKeyStore: fixture.targetKeyStore,
    });
    expect(repair.success).toBe(false);
    expect(repair.repaired).toBe(false);
    expect(repair.errorCode).toBe("DATABASE_CORRUPT");
    expect(fs.readFileSync(corruptDbPath)).toEqual(corruptBytes);
  });

  it("safely closes and reopens active database when repairing during normal-mode StartupErrorPage flow", () => {
    const fixture = createMigratedDesktopFixture(roots);
    // 先把 rootIdentity 设为匹配，仅保留不可解 vault.enc + 悬空引用（模拟门槛 2/3 在渲染页触发）
    writeRuntimeLayoutState(fixture.targetRoot);
    writeCanonicalStorageAuthority(fixture.targetRoot, {
      consistencyId: SAMPLE_CONSISTENCY_ID,
      operationId: "op-already-rebound",
    });
    configureRuntimePaths({ userDataPath: fixture.targetRoot });

    const openedDb = initDesktopDatabase();
    let databaseOpen = openedDb !== null;
    const reopenedSpy = vi.fn();

    registerCrossDeviceMigrationIPC({
      getRootPath: () => fixture.targetRoot,
      windowId: () => AUTHORIZED_WINDOW_ID,
      isEarlyStartupRecoveryMode: () => false,
      isDatabaseOpen: () => databaseOpen,
      closeDatabase: () => {
        closeDatabase();
        databaseOpen = false;
      },
      reopenDatabase: () => {
        const nextDb = initDesktopDatabase();
        databaseOpen = true;
        return nextDb;
      },
      onDatabaseReopened: reopenedSpy,
      restart: () => undefined,
      masterKeyStore: fixture.targetKeyStore,
    });

    const diagHandler = ipcHandlers.get(
      IPC_CHANNELS.CROSS_DEVICE_MIGRATION_DIAGNOSE,
    );
    const normalDiag = diagHandler?.(
      createMockIpcEvent(AUTHORIZED_WINDOW_ID, true),
    ) as CrossDeviceMigrationDiagnosticResult;
    expect(normalDiag.success).toBe(true);
    if (!normalDiag.success) {
      throw new Error("Expected successful normal-mode diagnosis");
    }
    expect(normalDiag.diagnostic.canRepair).toBe(true);
    expect(normalDiag.diagnostic.blockers).toEqual([]);

    const repairHandler = ipcHandlers.get(
      IPC_CHANNELS.CROSS_DEVICE_MIGRATION_REPAIR,
    );
    const result = repairHandler?.(
      createMockIpcEvent(AUTHORIZED_WINDOW_ID, true),
    ) as CrossDeviceMigrationRepairResult;

    expect(result.success).toBe(true);
    expect(result.repaired).toBe(true);
    expect(result.vaultBackedUp).toBe(true);
    expect(result.clearedReferenceCount).toBe(2);
    expect(reopenedSpy).toHaveBeenCalledTimes(1);
    expect(databaseOpen).toBe(true);
  });

  it("keeps diagnose strictly read-only, blocks log symlinks, surfaces rebind failures, and returns fixed scrubbed IPC errors", () => {
    const fixture = createMigratedDesktopFixture(roots);
    const logPath = path.join(fixture.targetRoot, "logs", "startup.log");

    // 1. diagnose 严格只读，绝不创建 logs/ 目录或写入 startup.log
    const diag = diagnoseDesktopCrossDeviceMigration({
      activeRoot: fixture.targetRoot,
      masterKeyStore: fixture.targetKeyStore,
    });
    expect(diag.detected).toBe(true);
    expect(fs.existsSync(path.join(fixture.targetRoot, "logs"))).toBe(false);
    expect(fs.existsSync(logPath)).toBe(false);

    // 2. 日志软链防护：若 logs/startup.log 或 logs/ 是符号链接，绝不跟随写入
    const outsideDecoy = path.join(fixture.parentDir, "outside-log-target.txt");
    fs.writeFileSync(outsideDecoy, "untouched-outside-content", "utf8");
    fs.mkdirSync(path.join(fixture.targetRoot, "logs"), { recursive: true });
    fs.symlinkSync(outsideDecoy, logPath);
    appendCrossDeviceMigrationLog(fixture.targetRoot, {
      event: "startup:should_not_write_symlink",
    });
    expect(fs.readFileSync(outsideDecoy, "utf8")).toBe(
      "untouched-outside-content",
    );
    fs.rmSync(logPath, { force: true });

    // 3. 正常模式重绑业务 IPC 抛错时必须返回 success=false 与固定安全摘要（不谎报成功、不泄露路径）
    writeRuntimeLayoutState(fixture.targetRoot);
    writeCanonicalStorageAuthority(fixture.targetRoot, {
      consistencyId: SAMPLE_CONSISTENCY_ID,
      operationId: "op-rebind-fail-test",
    });
    configureRuntimePaths({ userDataPath: fixture.targetRoot });
    initDesktopDatabase();

    const rebindFailed = repairDesktopCrossDeviceMigration({
      activeRoot: fixture.targetRoot,
      earlyStartupRecoveryMode: false,
      isDatabaseOpen: () => true,
      closeActiveDatabase: () => closeDatabase(),
      reopenActiveDatabase: () => initDesktopDatabase(),
      onDatabaseReopened: () => {
        throw new Error(
          `Sensitive IPC rebind failure at ${fixture.targetRoot}/secret-internal`,
        );
      },
      masterKeyStore: fixture.targetKeyStore,
    });
    expect(rebindFailed.success).toBe(false);
    expect(rebindFailed.errorCode).toBe("REPAIR_FAILED");
    expect(rebindFailed.error).toBe(
      "Failed to rebind database after cross-device migration repair",
    );
    expect(rebindFailed.error).not.toContain(fixture.targetRoot);

    // 4. IPC handler 内部抛带绝对路径异常时返回固定安全摘要，不泄露原始路径
    registerCrossDeviceMigrationIPC({
      getRootPath: () => {
        throw new Error(`Leaked path ${fixture.targetRoot}/private`);
      },
      windowId: () => AUTHORIZED_WINDOW_ID,
      isEarlyStartupRecoveryMode: () => false,
      isDatabaseOpen: () => false,
      closeDatabase: () => undefined,
      reopenDatabase: () => initDesktopDatabase(),
      restart: () => undefined,
    });
    const diagHandler = ipcHandlers.get(
      IPC_CHANNELS.CROSS_DEVICE_MIGRATION_DIAGNOSE,
    );
    const ipcFail = diagHandler?.(
      createMockIpcEvent(AUTHORIZED_WINDOW_ID, true),
    ) as CrossDeviceMigrationDiagnosticResult | undefined;
    expect(ipcFail?.success).toBe(false);
    if (!ipcFail || !("error" in ipcFail)) {
      throw new Error("Expected failed IPC response");
    }
    expect(ipcFail.error).toBe("Cross-device migration diagnosis failed");
    expect(ipcFail.error).not.toContain(fixture.targetRoot);

    // 5. restart IPC 异常严格脱敏（固定安全摘要，绝不泄露本机绝对路径），非授权窗口明确拒绝
    registerCrossDeviceMigrationIPC({
      getRootPath: () => fixture.targetRoot,
      windowId: () => AUTHORIZED_WINDOW_ID,
      isEarlyStartupRecoveryMode: () => false,
      isDatabaseOpen: () => false,
      closeDatabase: () => undefined,
      reopenDatabase: () => initDesktopDatabase(),
      restart: () => {
        throw new Error(`Sensitive restart path ${fixture.targetRoot}/internal-secret`);
      },
    });
    const restartHandler = ipcHandlers.get(
      IPC_CHANNELS.CROSS_DEVICE_MIGRATION_RESTART,
    );
    expect(() =>
      restartHandler?.(createMockIpcEvent(AUTHORIZED_WINDOW_ID, true)),
    ).toThrow("Cross-device migration restart failed");
    expect(() =>
      restartHandler?.(createMockIpcEvent(UNAUTHORIZED_WINDOW_ID, true)),
    ).toThrow("Cross-device migration action is not available to this window");
  });

  it("releases current process lease before startup recovery diagnosis while still blocking live external process leases", async () => {
    const fixture = createMigratedDesktopFixture(roots);
    // 典型跨机路径：rootIdentity 已匹配，initDatabase() 已成功开库并登记本进程租约，
    // 紧接着读设置因不可解 vault.enc / 悬空 secretRef 失败触发启动恢复控制器。
    writeRuntimeLayoutState(fixture.targetRoot);
    writeCanonicalStorageAuthority(fixture.targetRoot, {
      consistencyId: SAMPLE_CONSISTENCY_ID,
      operationId: "op-self-lease-repro",
    });
    configureRuntimePaths({ userDataPath: fixture.targetRoot });

    const openedDb = initDesktopDatabase();
    let databaseOpen = openedDb !== null;
    const dbPath = path.join(fixture.targetRoot, "data", "prompthub.db");
    const selfLeaseFile = path.join(`${dbPath}.clients`, `${process.pid}.json`);
    expect(fs.existsSync(selfLeaseFile)).toBe(true);

    // 模拟主进程在开库后读取设置撞上不可解凭据报错
    let startupSettingsError: unknown = null;
    try {
      new CoreSettingsStore({
        database: openedDb,
        rootPath: fixture.targetRoot,
        masterKeyStore: fixture.targetKeyStore,
      }).read();
    } catch (error) {
      startupSettingsError = error;
    }
    expect(startupSettingsError).not.toBeNull();

    const openRecoveryWindowSpy = vi.fn(async () => undefined);
    const controller = createStartupRecoveryController({
      getRootPath: () => fixture.targetRoot,
      getDatabasePathSafe: () => dbPath,
      windowId: () => AUTHORIZED_WINDOW_ID,
      isDatabaseOpen: () => databaseOpen,
      closeAndClearDatabase: () => {
        closeDatabase();
        databaseOpen = false;
      },
      reopenDatabase: () => {
        const nextDb = initDesktopDatabase();
        databaseOpen = true;
        return nextDb;
      },
      onDatabaseReopened: () => undefined,
      openRecoveryWindow: openRecoveryWindowSpy,
      restart: () => undefined,
      quit: () => undefined,
      logEvent: () => undefined,
      masterKeyStore: fixture.targetKeyStore,
    });
    controller.registerIpc();

    // 1. 仅有本进程自身租约：恢复控制器先释放本进程自身连接/租约 -> 恢复窗口成功打开 1 次且可一键修复
    const selfOutcome = await controller.handleStartupError(startupSettingsError);
    expect(selfOutcome).toBe("cross-device-migration-recovery");
    expect(controller.getActiveMode()).toBe("cross-device-migration");
    expect(openRecoveryWindowSpy).toHaveBeenCalledTimes(1);
    expect(databaseOpen).toBe(false);
    expect(fs.existsSync(selfLeaseFile)).toBe(false);

    const diagHandler = ipcHandlers.get(
      IPC_CHANNELS.CROSS_DEVICE_MIGRATION_DIAGNOSE,
    );
    const repairHandler = ipcHandlers.get(
      IPC_CHANNELS.CROSS_DEVICE_MIGRATION_REPAIR,
    );
    const diagResult = diagHandler?.(
      createMockIpcEvent(AUTHORIZED_WINDOW_ID, true),
    ) as CrossDeviceMigrationDiagnosticResult;
    expect(diagResult.success).toBe(true);
    if (!diagResult.success) {
      throw new Error("Expected successful diagnosis after self-lease release");
    }
    expect(diagResult.diagnostic.canRepair).toBe(true);
    expect(diagResult.diagnostic.blockers).toEqual([]);

    const repairResult = repairHandler?.(
      createMockIpcEvent(AUTHORIZED_WINDOW_ID, true),
    ) as CrossDeviceMigrationRepairResult;
    expect(repairResult.success).toBe(true);
    expect(repairResult.repaired).toBe(true);
    expect(repairResult.clearedReferenceCount).toBe(2);

    // 2. 存在其他外部活跃进程租约（使用必定存活的父进程 PID != process.pid）：
    //    打开只读恢复引导窗口（1 次）展示「关闭其他实例并重新检测」指引，同时诊断 canRepair=false 且修复严格拒绝。
    const externalFixture = createMigratedDesktopFixture(roots);
    writeRuntimeLayoutState(externalFixture.targetRoot);
    writeCanonicalStorageAuthority(externalFixture.targetRoot, {
      consistencyId: SAMPLE_CONSISTENCY_ID,
      operationId: "op-external-lease-repro",
    });
    configureRuntimePaths({ userDataPath: externalFixture.targetRoot });

    const externalDbPath = path.join(
      externalFixture.targetRoot,
      "data",
      "prompthub.db",
    );
    initDesktopDatabase();
    let externalDbOpen = true;
    const externalPid = process.ppid;
    expect(externalPid).not.toBe(process.pid);
    const externalLease = acquireDatabaseClientLease(externalDbPath, {
      pid: externalPid,
      registerExitHandler: false,
    });
    try {
      const blockedWindowSpy = vi.fn(async () => undefined);
      const externalController = createStartupRecoveryController({
        getRootPath: () => externalFixture.targetRoot,
        getDatabasePathSafe: () => externalDbPath,
        windowId: () => AUTHORIZED_WINDOW_ID,
        isDatabaseOpen: () => externalDbOpen,
        closeAndClearDatabase: () => {
          closeDatabase();
          externalDbOpen = false;
        },
        reopenDatabase: () => initDesktopDatabase(),
        onDatabaseReopened: () => undefined,
        openRecoveryWindow: blockedWindowSpy,
        restart: () => undefined,
        quit: () => undefined,
        logEvent: () => undefined,
        masterKeyStore: externalFixture.targetKeyStore,
      });

      const blockedOutcome = await externalController.handleStartupError(
        new Error("Simulated settings credential read failure"),
      );
      expect(blockedOutcome).toBe("cross-device-migration-recovery");
      expect(externalController.getActiveMode()).toBe("cross-device-migration");
      expect(blockedWindowSpy).toHaveBeenCalledTimes(1);

      const blockedDiag = diagnoseDesktopCrossDeviceMigration({
        activeRoot: externalFixture.targetRoot,
        masterKeyStore: externalFixture.targetKeyStore,
      });
      expect(blockedDiag.canRepair).toBe(false);
      expect(blockedDiag.blockers).toContain("DATABASE_IN_USE");

      const blockedRepair = repairDesktopCrossDeviceMigration({
        activeRoot: externalFixture.targetRoot,
        earlyStartupRecoveryMode: true,
        masterKeyStore: externalFixture.targetKeyStore,
      });
      expect(blockedRepair.success).toBe(false);
      expect(blockedRepair.repaired).toBe(false);
      expect(blockedRepair.errorCode).toBe("DATABASE_IN_USE");
    } finally {
      externalLease.release();
    }

    // 3. 存储完全健康但因非存储原因崩溃，或恢复窗口本身无法打开时，保持原 fatal 兜底
    const healthyWindowSpy = vi.fn(async () => undefined);
    const healthyController = createStartupRecoveryController({
      getRootPath: () => fixture.targetRoot,
      getDatabasePathSafe: () => dbPath,
      windowId: () => AUTHORIZED_WINDOW_ID,
      isDatabaseOpen: () => false,
      closeAndClearDatabase: () => closeDatabase(),
      reopenDatabase: () => initDesktopDatabase(),
      onDatabaseReopened: () => undefined,
      openRecoveryWindow: healthyWindowSpy,
      restart: () => undefined,
      quit: () => undefined,
      logEvent: () => undefined,
      masterKeyStore: fixture.targetKeyStore,
    });
    const healthyOutcome = await healthyController.handleStartupError(
      new Error("Unrelated non-storage startup crash"),
    );
    expect(healthyOutcome).toBe("fatal");
    expect(healthyController.getActiveMode()).toBeNull();
    expect(healthyWindowSpy).not.toHaveBeenCalled();

    const brokenWindowFixture = createMigratedDesktopFixture(roots);
    const failingWindowController = createStartupRecoveryController({
      getRootPath: () => brokenWindowFixture.targetRoot,
      getDatabasePathSafe: () =>
        path.join(brokenWindowFixture.targetRoot, "data", "prompthub.db"),
      windowId: () => AUTHORIZED_WINDOW_ID,
      isDatabaseOpen: () => false,
      closeAndClearDatabase: () => closeDatabase(),
      reopenDatabase: () => initDesktopDatabase(),
      onDatabaseReopened: () => undefined,
      openRecoveryWindow: async () => {
        throw new Error("Simulated BrowserWindow creation failure");
      },
      restart: () => undefined,
      quit: () => undefined,
      logEvent: () => undefined,
      masterKeyStore: brokenWindowFixture.targetKeyStore,
    });
    const windowFailOutcome = await failingWindowController.handleStartupError(
      new Error("Storage layout mismatch"),
    );
    expect(windowFailOutcome).toBe("fatal");
    expect(failingWindowController.getActiveMode()).toBeNull();
  });
});
