import fs from "node:fs";
import path from "node:path";

import {
  diagnoseCrossDeviceMigration,
  refreshRuntimeStorageContext,
  repairCrossDeviceMigration,
  type CrossDeviceMigrationRepairStage,
} from "@prompthub/core";
import type { DeviceMasterKeyStore } from "@prompthub/core/device-keyring";
import type { McpMasterKeyStore } from "@prompthub/core/mcp-credentials";
import type { LegacySettingsEncryption } from "@prompthub/core/migrations/settings-sqlite-v1";
import { assertStoragePathComponentsSafe } from "@prompthub/core/runtime-storage-context";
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
const REBIND_DATABASE_ERROR_MESSAGE =
  "Failed to rebind database after cross-device migration repair";

/** 跨机目录直搬主进程服务基础配置。 */
export interface DesktopCrossDeviceMigrationBaseOptions {
  /** 活跃数据根目录（即 `<userData>`）。 */
  activeRoot: string;
  /** 可选设置主密钥存储覆写（测试注入隔离钥匙串）。 */
  masterKeyStore?: DeviceMasterKeyStore;
  /** 可选 MCP 主密钥存储覆写（测试注入隔离钥匙串）。 */
  mcpMasterKeyStore?: McpMasterKeyStore;
  /** 可选旧版 v1 `vault.enc` 与 `agent-secrets.json` 解密器（默认使用 Electron `safeStorage`）。 */
  legacyEncryption?: LegacySettingsEncryption;
  /** 可选在只读诊断阶段忽略的本进程客户端租约 PID（仅正常模式主进程自持打开库时传入，修复阶段严禁忽略）。 */
  excludeLeasePids?: readonly number[];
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
  /** 仅用于测试故障注入，验证全原子回滚。 */
  injectFailure?: (stage: CrossDeviceMigrationRepairStage) => void;
}

/**
 * 校验日志目录与目标日志文件严格位于 `activeRoot` 内且均非符号链接/非常规文件，防止日志越界写穿软链。
 *
 * @param resolvedRoot - 已规范化的活跃数据根目录
 * @param logsDir - 日志目录绝对路径
 * @param logFilePath - 日志文件绝对路径
 * @returns 是否允许安全写入
 * @throws {Error} 本函数不主动抛出异常
 */
function isStartupLogTargetSafe(
  resolvedRoot: string,
  logsDir: string,
  logFilePath: string,
): boolean {
  try {
    assertStoragePathComponentsSafe(resolvedRoot, logFilePath);
  } catch {
    return false;
  }

  try {
    const dirStat = fs.lstatSync(logsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return false;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      return false;
    }
  }

  try {
    const fileStat = fs.lstatSync(logFilePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return false;
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      return false;
    }
  }

  return true;
}

/**
 * 直接向 `<activeRoot>/logs/startup.log` 追加脱敏修复或恢复状态变更日志。
 * 不依赖 `getLogsDir()`（兼容 `.layout-state.json` 未重绑定状态），且在建目录、轮转与追加前均做 `lstat` 软链校验。
 *
 * @param activeRoot - 活跃数据根目录
 * @param entry - 白名单脱敏结构化日志负载（禁止包含本机绝对路径或凭据明文）
 * @throws {Error} 本函数不主动抛出异常（日志落盘失败或发现软链时安全放弃，绝不阻断主流程）
 */
export function appendCrossDeviceMigrationLog(
  activeRoot: string,
  entry: Record<string, unknown>,
): void {
  try {
    const resolvedRoot = path.resolve(activeRoot);
    const logsDir = path.join(resolvedRoot, STARTUP_LOG_DIR_NAME);
    const logFilePath = path.join(logsDir, STARTUP_LOG_FILE_NAME);

    if (!isStartupLogTargetSafe(resolvedRoot, logsDir, logFilePath)) {
      return;
    }

    fs.mkdirSync(logsDir, { recursive: true, mode: PRIVATE_DIR_MODE });

    // 建目录后再次确认目录与目标文件仍无软链替换（缩小 TOCTOU 窗口）。
    if (!isStartupLogTargetSafe(resolvedRoot, logsDir, logFilePath)) {
      return;
    }

    if (fs.existsSync(logFilePath)) {
      const stat = fs.lstatSync(logFilePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return;
      }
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
 * 解析旧版 v1 `vault.enc` 与 `agent-secrets.json` 解密器：未显式覆写时使用 Electron `safeStorage`。
 *
 * @param override - 可选外部注入解密器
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
 * 严格只读诊断当前桌面端数据目录是否存在跨机目录直搬引发的启动与凭据故障。
 * 本函数严禁创建任何目录或写入任何日志文件（`startup.log` 仅由显式状态变更操作写入）。
 *
 * @param options - 活跃目录与可选密钥存储配置
 * @returns 结构化脱敏诊断报告
 * @throws {Error} 本函数不主动抛出异常
 */
export function diagnoseDesktopCrossDeviceMigration(
  options: DesktopCrossDeviceMigrationBaseOptions,
): CrossDeviceMigrationDiagnostic {
  return diagnoseCrossDeviceMigration({
    activeRoot: options.activeRoot,
    masterKeyStore: options.masterKeyStore,
    mcpMasterKeyStore: options.mcpMasterKeyStore,
    legacyEncryption: resolveLegacyEncryption(options.legacyEncryption),
    excludeLeasePids: options.excludeLeasePids,
  });
}

/**
 * 在主进程安全编排跨机目录直搬受控自愈：
 * 1. 先安全关闭已打开的业务数据库连接，避免客户端锁阻拦或句柄冲突；
 * 2. 调用 Core 引擎执行全原子可逆修复；
 * 3. 修复后刷新运行时存储上下文，并在非早期恢复模式下安全重开并重绑业务 IPC；
 *    若重开或重绑失败，明确返回 `success: false` 与固定安全错误摘要（绝不谎报成功）；
 * 4. 向 `<activeRoot>/logs/startup.log` 追加脱敏修复结果摘要（带软链防护）。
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

  if (shouldManageDatabase || databaseCurrentlyOpen) {
    closeActive();
  }

  let result: CrossDeviceMigrationRepairResult;
  let rebindFailed = false;
  try {
    result = repairCrossDeviceMigration({
      activeRoot: options.activeRoot,
      masterKeyStore: options.masterKeyStore,
      mcpMasterKeyStore: options.mcpMasterKeyStore,
      legacyEncryption: resolveLegacyEncryption(options.legacyEncryption),
      now: options.now,
      operationId: options.operationId,
      injectFailure: options.injectFailure,
    });
  } finally {
    if (shouldManageDatabase) {
      try {
        refreshContext();
      } catch {
        // 上下文刷新失败由后续重开数据库显式暴露。
      }
      try {
        const reopened = reopenActive();
        if (options.onDatabaseReopened) {
          options.onDatabaseReopened(reopened);
        }
      } catch {
        rebindFailed = true;
      }
    }
  }

  if (rebindFailed && result.success) {
    result = {
      ...result,
      success: false,
      needsRestart: true,
      errorCode: "REPAIR_FAILED",
      error: REBIND_DATABASE_ERROR_MESSAGE,
    };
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
    clearedMcpSecretCount: result.clearedMcpSecretCount,
    clearedAgentSecretCount: result.clearedAgentSecretCount,
    vaultBackedUp: result.vaultBackedUp,
    vaultBackupFileName: result.vaultBackupFileName,
    agentSecretsBackedUp: result.agentSecretsBackedUp,
    agentSecretsBackupFileName: result.agentSecretsBackupFileName,
    reboundLayoutState: result.reboundLayoutState,
    reboundAuthorityState: result.reboundAuthorityState,
    resolvedIssues: result.resolvedIssues,
    credentialCategoriesToReenter: result.credentialCategoriesToReenter,
    errorCode: result.errorCode ?? null,
  });

  return result;
}
