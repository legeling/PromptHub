import fs from "node:fs";
import path from "node:path";

import {
  diagnoseCrossDeviceMigration,
  refreshRuntimeStorageContext,
  repairCrossDeviceMigration,
} from "@prompthub/core";
import type { DeviceMasterKeyStore } from "@prompthub/core/device-keyring";
import type { LegacySettingsEncryption } from "@prompthub/core/migrations/settings-sqlite-v1";
import type {
  CrossDeviceMigrationDiagnostic,
  CrossDeviceMigrationRepairResult,
} from "@prompthub/shared/types/cross-device-migration";
import { safeStorage } from "electron";

import { closeDatabase, initDatabase, type Database } from "../database";

const STARTUP_LOG_DIR_NAME = "logs";
const STARTUP_LOG_FILE_NAME = "startup.log";
const MAX_STARTUP_LOG_BYTES = 512 * 1024;
const NEWLINE_BYTE = 0x0a;
const PRIVATE_DIR_MODE = 0o700;

/** 跨机目录直搬主进程服务基础配置。 */
export interface DesktopCrossDeviceMigrationBaseOptions {
  /** 活跃数据根目录（即 `<userData>`）。 */
  activeRoot: string;
  /** 可选主密钥存储覆写（测试注入隔离钥匙串）。 */
  masterKeyStore?: DeviceMasterKeyStore;
  /** 可选旧版 v1 `vault.enc` 解密器（默认使用 Electron `safeStorage`）。 */
  legacyEncryption?: LegacySettingsEncryption;
}

/** 跨机目录直搬受控自愈主进程编排配置。 */
export interface DesktopCrossDeviceMigrationRepairOptions
  extends DesktopCrossDeviceMigrationBaseOptions {
  /** 当前进程是否处于主进程早期启动恢复模式（为 true 时修复后不原地重开业务 DB，交由重启进入正常流程）。 */
  earlyStartupRecoveryMode?: boolean;
  /** 可选检测当前主进程是否持有已打开数据库的函数。 */
  isDatabaseOpen?: () => boolean;
  /** 可选关闭主进程数据库回调（默认调用 `closeDatabase`）。 */
  closeActiveDatabase?: () => void;
  /** 可选重开主进程数据库回调（默认调用 `initDatabase`）。 */
  reopenActiveDatabase?: () => Database;
  /** 可选数据库重开后的 IPC 重绑回调。 */
  onDatabaseReopened?: (database: Database) => void;
  /** 可选刷新运行时存储上下文回调（默认调用 `refreshRuntimeStorageContext`）。 */
  refreshRuntimeContext?: () => void;
  /** 可选当前时间覆写（供确定性测试使用）。 */
  now?: Date;
  /** 可选操作 ID 覆写。 */
  operationId?: string;
}

/**
 * 直接向 `<activeRoot>/logs/startup.log` 追加脱敏诊断或修复日志。
 * 不依赖 `getLogsDir()`，确保在 `data/.layout-state.json` 尚未重绑定时也能安全留痕且不触发路径身份异常。
 *
 * @param activeRoot - 活跃数据根目录
 * @param entry - 白名单脱敏结构化日志负载（禁止包含本机绝对路径或凭据明文）
 * @throws {Error} 本函数不主动抛出异常（日志落盘失败绝不阻断诊断或自愈流程）
 */
export function appendCrossDeviceMigrationLog(
  activeRoot: string,
  entry: Record<string, unknown>,
): void {
  try {
    const resolvedRoot = path.resolve(activeRoot);
    const logsDir = path.join(resolvedRoot, STARTUP_LOG_DIR_NAME);
    const logFilePath = path.join(logsDir, STARTUP_LOG_FILE_NAME);
    fs.mkdirSync(logsDir, { recursive: true, mode: PRIVATE_DIR_MODE });

    if (fs.existsSync(logFilePath)) {
      const stat = fs.statSync(logFilePath);
      if (stat.size > MAX_STARTUP_LOG_BYTES) {
        const buffer = fs.readFileSync(logFilePath);
        const halfStart = Math.floor(buffer.length / 2);
        const newlineOffset = buffer.indexOf(NEWLINE_BYTE, halfStart);
        let sliceStart = halfStart;
        if (newlineOffset >= 0) {
          sliceStart = newlineOffset + 1;
        }
        fs.writeFileSync(logFilePath, buffer.subarray(sliceStart));
      }
    }

    const payload = {
      ts: new Date().toISOString(),
      pid: process.pid,
      platform: process.platform,
      ...entry,
    };
    fs.appendFileSync(logFilePath, `${JSON.stringify(payload)}\n`, "utf8");
  } catch {
    // 诊断日志写入失败不影响主流程或故障回报。
  }
}

/**
 * 解析旧版 v1 `vault.enc` 解密器：若调用方未显式覆写则使用 Electron `safeStorage`。
 *
 * @param override - 可选外部注入的解密器
 * @returns 可用的解密器实例
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveLegacyEncryption(
  override?: LegacySettingsEncryption,
): LegacySettingsEncryption | undefined {
  if (override) {
    return override;
  }
  if (safeStorage && typeof safeStorage.isEncryptionAvailable === "function") {
    return safeStorage;
  }
  return undefined;
}

/**
 * 只读诊断当前桌面端数据目录是否存在跨机目录直搬引发的三道启动卡死故障，
 * 并在命中故障或安全护栏时向 `<activeRoot>/logs/startup.log` 记录脱敏事件。
 *
 * @param options - 活跃目录与可选密钥存储配置
 * @returns 结构化脱敏诊断报告
 * @throws {Error} 本函数不主动抛出异常
 */
export function diagnoseDesktopCrossDeviceMigration(
  options: DesktopCrossDeviceMigrationBaseOptions,
): CrossDeviceMigrationDiagnostic {
  const diagnostic = diagnoseCrossDeviceMigration({
    activeRoot: options.activeRoot,
    masterKeyStore: options.masterKeyStore,
    legacyEncryption: resolveLegacyEncryption(options.legacyEncryption),
  });

  if (diagnostic.detected || diagnostic.blockers.length > 0) {
    appendCrossDeviceMigrationLog(options.activeRoot, {
      event: "startup:cross_device_migration_diagnosed",
      detected: diagnostic.detected,
      canRepair: diagnostic.canRepair,
      summaryCode: diagnostic.summaryCode,
      issues: diagnostic.issues,
      blockers: diagnostic.blockers,
      affectedRelativePaths: diagnostic.affectedRelativePaths,
      danglingReferenceCount: diagnostic.danglingReferenceCount,
      credentialCategoriesToReenter: diagnostic.credentialCategoriesToReenter,
      databaseHealthy: diagnostic.databaseHealthy,
      databaseSchemaVersion: diagnostic.databaseSchemaVersion,
      vaultPresent: diagnostic.vaultPresent,
      vaultReadable: diagnostic.vaultReadable,
    });
  }

  return diagnostic;
}

/**
 * 在主进程安全编排跨机目录直搬受控自愈：
 * 1. 先安全关闭已打开的业务数据库连接，避免客户端锁阻拦或句柄冲突；
 * 2. 调用 Core 引擎执行可逆备份 `vault.enc`、事务清理悬空引用、DB 完整性复核与 `rootIdentity` 重绑定；
 * 3. 修复后刷新运行时存储上下文，并在非早期恢复模式下安全重开并重绑数据库；
 * 4. 向 `<activeRoot>/logs/startup.log` 追加脱敏修复结果摘要。
 *
 * @param options - 活跃目录、数据库生命周期钩子与可选密钥存储配置
 * @returns 脱敏受控自愈结果摘要
 * @throws {Error} 预期故障收敛至返回对象的 `errorCode`/`error`，避免泄露内部敏感路径
 */
export function repairDesktopCrossDeviceMigration(
  options: DesktopCrossDeviceMigrationRepairOptions,
): CrossDeviceMigrationRepairResult {
  const earlyRecovery = options.earlyStartupRecoveryMode === true;
  const closeActive = options.closeActiveDatabase ?? closeDatabase;
  const reopenActive = options.reopenActiveDatabase ?? initDatabase;
  const refreshContext =
    options.refreshRuntimeContext ?? refreshRuntimeStorageContext;
  let databaseCurrentlyOpen = true;
  if (options.isDatabaseOpen) {
    databaseCurrentlyOpen = options.isDatabaseOpen();
  }
  const shouldManageDatabase = !earlyRecovery && databaseCurrentlyOpen;

  if (shouldManageDatabase) {
    closeActive();
  }

  let result: CrossDeviceMigrationRepairResult;
  try {
    result = repairCrossDeviceMigration({
      activeRoot: options.activeRoot,
      masterKeyStore: options.masterKeyStore,
      legacyEncryption: resolveLegacyEncryption(options.legacyEncryption),
      now: options.now,
      operationId: options.operationId,
    });
  } finally {
    if (shouldManageDatabase) {
      try {
        refreshContext();
      } catch {
        // 刷新上下文失败时不阻塞数据库恢复，交由后续启动链路报告。
      }
      try {
        const reopened = reopenActive();
        if (options.onDatabaseReopened) {
          options.onDatabaseReopened(reopened);
        }
      } catch {
        // 若本身为损坏数据库且修复被拒绝，保留原结构化拒绝结果而非掩盖错误。
      }
    }
  }

  if (earlyRecovery && result.success && result.repaired) {
    try {
      refreshContext();
    } catch {
      // 早期启动恢复模式将在用户重启后重新构建运行时上下文。
    }
  }

  appendCrossDeviceMigrationLog(options.activeRoot, {
    event: "startup:cross_device_migration_repair",
    success: result.success,
    repaired: result.repaired,
    needsRestart: result.needsRestart,
    clearedReferenceCount: result.clearedReferenceCount,
    vaultBackedUp: result.vaultBackedUp,
    vaultBackupFileName: result.vaultBackupFileName,
    reboundLayoutState: result.reboundLayoutState,
    reboundAuthorityState: result.reboundAuthorityState,
    resolvedIssues: result.resolvedIssues,
    credentialCategoriesToReenter: result.credentialCategoriesToReenter,
    errorCode: result.errorCode ?? null,
  });

  return result;
}
