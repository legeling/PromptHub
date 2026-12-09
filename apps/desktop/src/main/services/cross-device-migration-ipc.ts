import type { DeviceMasterKeyStore } from "@prompthub/core/device-keyring";
import type { McpMasterKeyStore } from "@prompthub/core/mcp-credentials";
import type { LegacySettingsEncryption } from "@prompthub/core/migrations/settings-sqlite-v1";
import { PromptWorkspaceRecoveryRequired } from "@prompthub/core/migrations/prompt-workspace-v2";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  CrossDeviceMigrationDiagnostic,
  CrossDeviceMigrationDiagnosticResult,
  CrossDeviceMigrationRepairResult,
} from "@prompthub/shared/types/cross-device-migration";
import { ipcMain, type IpcMainInvokeEvent } from "electron";

import type { Database } from "../database";
import {
  appendCrossDeviceMigrationLog,
  diagnoseDesktopCrossDeviceMigration,
  repairDesktopCrossDeviceMigration,
} from "./cross-device-migration-service";
import { registerPromptWorkspaceRecoveryIPC } from "./prompt-workspace-recovery";

const UNAUTHORIZED_WINDOW_ERROR_MESSAGE =
  "Cross-device migration action is not available to this window";
const SAFE_DIAGNOSE_ERROR_MESSAGE = "Cross-device migration diagnosis failed";
const SAFE_REPAIR_ERROR_MESSAGE = "Cross-device migration repair failed";
const SAFE_RESTART_ERROR_MESSAGE = "Cross-device migration restart failed";

class CrossDeviceMigrationAuthorizationError extends Error {
  public constructor() {
    super(UNAUTHORIZED_WINDOW_ERROR_MESSAGE);
    this.name = "CrossDeviceMigrationAuthorizationError";
  }
}

/** 跨机目录直搬 IPC 处理器注册选项。 */
export interface RegisterCrossDeviceMigrationIpcOptions {
  /** 返回当前活跃数据根目录（`<userData>`）。 */
  getRootPath: () => string;
  /** 返回当前主窗口的 `webContents.id`（用于严格授权校验）。 */
  windowId: () => number | undefined;
  /** 返回当前是否处于主进程早期启动恢复模式。 */
  isEarlyStartupRecoveryMode: () => boolean;
  /** 返回当前主进程是否已打开数据库连接。 */
  isDatabaseOpen: () => boolean;
  /** 关闭主进程数据库连接。 */
  closeDatabase: () => void;
  /** 重新初始化并打开主进程数据库连接。 */
  reopenDatabase: () => Database;
  /** 数据库重开后重绑业务 IPC。 */
  onDatabaseReopened?: (database: Database) => void;
  /** 触发应用重启。 */
  restart: () => void;
  /** 可选设置主密钥存储覆写（供隔离单测使用）。 */
  masterKeyStore?: DeviceMasterKeyStore;
  /** 可选 MCP 主密钥存储覆写（供隔离单测使用）。 */
  mcpMasterKeyStore?: McpMasterKeyStore;
  /** 可选旧版 v1 `vault.enc` 与 `agent-secrets.json` 解密器覆写（供隔离单测使用）。 */
  legacyEncryption?: LegacySettingsEncryption;
}

/** 主进程启动异常兜底恢复分流配置。 */
export interface StartupFailureRecoveryFallbackOptions {
  /** 捕获到的主进程启动异常。 */
  error: unknown;
  /** 当前活跃数据根目录（`<userData>`）。 */
  activeRoot: string;
  /** 数据库文件路径（仅用于 Prompt 工作区冲突恢复分支）。 */
  getDatabasePathSafe: () => string;
  /** 关闭当前数据库连接并置空引用。 */
  closeAndClearDatabase: () => void;
  /** 标记激活 Prompt 工作区冲突恢复界面。 */
  activatePromptWorkspaceRecovery: () => void;
  /** 标记激活跨机目录直搬恢复界面。 */
  activateCrossDeviceMigrationRecovery: () => void;
  /** 可选在打开恢复窗口失败时重置恢复模式标记。 */
  resetRecoveryMode?: () => void;
  /** 返回 Prompt 工作区恢复模式是否激活。 */
  isPromptWorkspaceRecoveryActive: () => boolean;
  /** 返回主窗口 `webContents.id`。 */
  windowId: () => number | undefined;
  /** 打开恢复窗口。 */
  openRecoveryWindow: () => Promise<void>;
  /** 触发应用重启。 */
  restart: () => void;
  /** 退出应用。 */
  quit: () => void;
  /** 记录启动事件。 */
  logEvent: (entry: { event: string; [key: string]: unknown }) => void;
  /** 可选设置主密钥存储覆写（供单测使用）。 */
  masterKeyStore?: DeviceMasterKeyStore;
  /** 可选 MCP 主密钥存储覆写（供单测使用）。 */
  mcpMasterKeyStore?: McpMasterKeyStore;
  /** 可选旧版 v1 解密器覆写（供单测使用）。 */
  legacyEncryption?: LegacySettingsEncryption;
}

/** 启动异常兜底处理结果。 */
export type StartupFailureFallbackOutcome =
  | "prompt-workspace-recovery"
  | "cross-device-migration-recovery"
  | "fatal";

/**
 * 校验 IPC 调用来源确为主窗口顶层 frame，防止非授权窗口或子 frame 触发敏感目录自愈。
 *
 * @param event - Electron IPC 调用事件
 * @param windowId - 获取主窗口 `webContents.id` 的回调
 * @throws {CrossDeviceMigrationAuthorizationError} 当发送者不匹配主窗口或非主 frame 时抛出拒绝异常
 */
function assertAuthorizedMainFrame(
  event: IpcMainInvokeEvent,
  windowId: () => number | undefined,
): void {
  const expectedWindowId = windowId();
  if (
    expectedWindowId === undefined ||
    event.sender.id !== expectedWindowId ||
    event.senderFrame !== event.sender.mainFrame
  ) {
    throw new CrossDeviceMigrationAuthorizationError();
  }
}

/**
 * 将 IPC 异常映射为固定安全错误摘要，严禁向渲染层透传原始异常消息、SQL 语句或本机绝对路径。
 *
 * @param error - 捕获到的异常
 * @param fallback - 固定安全兜底文案
 * @returns 固定安全错误文案
 * @throws {Error} 本函数不主动抛出异常
 */
function toFixedSafeIpcErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof CrossDeviceMigrationAuthorizationError) {
    return UNAUTHORIZED_WINDOW_ERROR_MESSAGE;
  }
  return fallback;
}

/**
 * 幂等注册跨机目录直搬只读诊断、受控自愈与重启 IPC 处理器。
 * 正常启动模式与主进程早期恢复模式共享同一套契约，所有异常严格收敛为固定安全摘要。
 *
 * @param options - 路径、窗口授权与数据库生命周期回调
 * @throws {Error} 本函数不主动抛出异常
 */
export function registerCrossDeviceMigrationIPC(
  options: RegisterCrossDeviceMigrationIpcOptions,
): void {
  ipcMain.removeHandler(IPC_CHANNELS.CROSS_DEVICE_MIGRATION_DIAGNOSE);
  ipcMain.removeHandler(IPC_CHANNELS.CROSS_DEVICE_MIGRATION_REPAIR);
  ipcMain.removeHandler(IPC_CHANNELS.CROSS_DEVICE_MIGRATION_RESTART);

  ipcMain.handle(
    IPC_CHANNELS.CROSS_DEVICE_MIGRATION_DIAGNOSE,
    (event): CrossDeviceMigrationDiagnosticResult => {
      try {
        assertAuthorizedMainFrame(event, options.windowId);
        let excludeLeasePids: readonly number[] | undefined;
        if (!options.isEarlyStartupRecoveryMode() && options.isDatabaseOpen()) {
          excludeLeasePids = [process.pid];
        }
        const diagnostic = diagnoseDesktopCrossDeviceMigration({
          activeRoot: options.getRootPath(),
          masterKeyStore: options.masterKeyStore,
          mcpMasterKeyStore: options.mcpMasterKeyStore,
          legacyEncryption: options.legacyEncryption,
          excludeLeasePids,
        });
        return { success: true, diagnostic };
      } catch (error) {
        return {
          success: false,
          error: toFixedSafeIpcErrorMessage(error, SAFE_DIAGNOSE_ERROR_MESSAGE),
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.CROSS_DEVICE_MIGRATION_REPAIR,
    (event): CrossDeviceMigrationRepairResult => {
      try {
        assertAuthorizedMainFrame(event, options.windowId);
        return repairDesktopCrossDeviceMigration({
          activeRoot: options.getRootPath(),
          earlyStartupRecoveryMode: options.isEarlyStartupRecoveryMode(),
          isDatabaseOpen: options.isDatabaseOpen,
          closeActiveDatabase: options.closeDatabase,
          reopenActiveDatabase: options.reopenDatabase,
          onDatabaseReopened: options.onDatabaseReopened,
          masterKeyStore: options.masterKeyStore,
          mcpMasterKeyStore: options.mcpMasterKeyStore,
          legacyEncryption: options.legacyEncryption,
        });
      } catch (error) {
        return {
          success: false,
          repaired: false,
          needsRestart: false,
          clearedReferenceCount: 0,
          clearedMcpSecretCount: 0,
          clearedAgentSecretCount: 0,
          vaultBackedUp: false,
          vaultBackupFileName: null,
          agentSecretsBackedUp: false,
          agentSecretsBackupFileName: null,
          reboundLayoutState: false,
          reboundAuthorityState: false,
          resolvedIssues: [],
          credentialCategoriesToReenter: [],
          errorCode: "REPAIR_FAILED",
          error: toFixedSafeIpcErrorMessage(error, SAFE_REPAIR_ERROR_MESSAGE),
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.CROSS_DEVICE_MIGRATION_RESTART, (event) => {
    try {
      assertAuthorizedMainFrame(event, options.windowId);
      appendCrossDeviceMigrationLog(options.getRootPath(), {
        event: "startup:cross_device_migration_restart",
      });
      options.restart();
    } catch (error) {
      throw new Error(
        toFixedSafeIpcErrorMessage(error, SAFE_RESTART_ERROR_MESSAGE),
      );
    }
  });
}

/**
 * 统一处理主进程 `app.whenReady()` 捕获到的启动失败：
 * 1. 若为 `PromptWorkspaceRecoveryRequired`，切入 Prompt 工作区冲突恢复界面；
 * 2. 否则执行只读跨机目录直搬诊断，只要确诊可修复（`canRepair === true`）或命中已知存储/跨机阻断
 *    （`summaryCode !== "HEALTHY"` 且存在 `blockers`），即保持零文件修改打开恢复引导窗口（`canRepair === false`
 *    时严格维持只读禁修护栏，仅向用户展示本地化处理指引与重新检测入口）；
 * 3. 仅在诊断本身失败、存储完全健康却因非存储原因启动崩溃、或恢复窗口无法打开时返回 `"fatal"` 走原错误弹窗退出兜底。
 *
 * @param options - 启动兜底分流参数
 * @returns 实际命中的兜底分流结果
 * @throws {Error} 本函数不主动抛出异常（窗口打开失败收敛为 `"fatal"`）
 */
export async function handleStartupFailureWithRecoveryFallback(
  options: StartupFailureRecoveryFallbackOptions,
): Promise<StartupFailureFallbackOutcome> {
  // 先安全关闭本进程刚打开的数据库连接并释放本进程客户端租约，
  // 避免将本进程自身租约误判为 DATABASE_IN_USE，同时严格保留对其他外部进程活跃租约的拦截。
  options.closeAndClearDatabase();

  if (options.error instanceof PromptWorkspaceRecoveryRequired) {
    options.activatePromptWorkspaceRecovery();
    registerPromptWorkspaceRecoveryIPC({
      rootPath: options.activeRoot,
      databasePath: options.getDatabasePathSafe(),
      isActive: options.isPromptWorkspaceRecoveryActive,
      windowId: options.windowId,
      restart: options.restart,
      quit: options.quit,
    });
    options.logEvent({
      event: "startup:prompt_workspace_recovery_required",
      conflictCount: options.error.review.conflicts.length,
    });
    try {
      await options.openRecoveryWindow();
    } catch {
      if (options.resetRecoveryMode) {
        options.resetRecoveryMode();
      }
      return "fatal";
    }
    return "prompt-workspace-recovery";
  }

  let diagnostic: CrossDeviceMigrationDiagnostic;
  try {
    diagnostic = diagnoseDesktopCrossDeviceMigration({
      activeRoot: options.activeRoot,
      masterKeyStore: options.masterKeyStore,
      mcpMasterKeyStore: options.mcpMasterKeyStore,
      legacyEncryption: options.legacyEncryption,
    });
  } catch {
    return "fatal";
  }

  const hasKnownStorageBlockers =
    diagnostic.summaryCode !== "HEALTHY" && diagnostic.blockers.length > 0;

  if (diagnostic.canRepair || hasKnownStorageBlockers) {
    options.activateCrossDeviceMigrationRecovery();
    appendCrossDeviceMigrationLog(options.activeRoot, {
      event: "startup:cross_device_migration_required",
      canRepair: diagnostic.canRepair,
      summaryCode: diagnostic.summaryCode,
      issues: diagnostic.issues,
      blockers: diagnostic.blockers,
      affectedRelativePaths: diagnostic.affectedRelativePaths,
      danglingReferenceCount: diagnostic.danglingReferenceCount,
      credentialCategoriesToReenter: diagnostic.credentialCategoriesToReenter,
    });
    try {
      await options.openRecoveryWindow();
    } catch {
      if (options.resetRecoveryMode) {
        options.resetRecoveryMode();
      }
      return "fatal";
    }
    return "cross-device-migration-recovery";
  }

  return "fatal";
}

/** 启动恢复模式标识。 */
export type ActiveStartupRecoveryMode =
  | "prompt-workspace"
  | "cross-device-migration";

/** 启动恢复控制器依赖配置。 */
export interface StartupRecoveryControllerOptions {
  /** 返回当前活跃数据根目录（`<userData>`）。 */
  getRootPath: () => string;
  /** 返回当前数据库文件路径（仅在 Prompt 工作区冲突分支读取）。 */
  getDatabasePathSafe: () => string;
  /** 返回当前主窗口 `webContents.id`。 */
  windowId: () => number | undefined;
  /** 返回当前是否已持有活跃数据库连接。 */
  isDatabaseOpen: () => boolean;
  /** 关闭并清空活跃数据库连接。 */
  closeAndClearDatabase: () => void;
  /** 重新初始化并打开数据库连接。 */
  reopenDatabase: () => Database;
  /** 数据库重开后重新注册绑定数据库的业务 IPC。 */
  onDatabaseReopened: (database: Database) => void;
  /** 打开恢复窗口。 */
  openRecoveryWindow: () => Promise<void>;
  /** 触发应用重启。 */
  restart: () => void;
  /** 退出应用。 */
  quit: () => void;
  /** 记录主进程启动日志事件。 */
  logEvent: (entry: { event: string; [key: string]: unknown }) => void;
  /** 可选设置主密钥存储覆写（供隔离单测使用）。 */
  masterKeyStore?: DeviceMasterKeyStore;
  /** 可选 MCP 主密钥存储覆写（供隔离单测使用）。 */
  mcpMasterKeyStore?: McpMasterKeyStore;
  /** 可选旧版 v1 解密器覆写（供隔离单测使用）。 */
  legacyEncryption?: LegacySettingsEncryption;
}

/** 统一管理主进程启动期恢复状态与跨机直搬 IPC 的控制器。 */
export interface StartupRecoveryController {
  getActiveMode: () => ActiveStartupRecoveryMode | null;
  registerIpc: () => void;
  handleStartupError: (error: unknown) => Promise<StartupFailureFallbackOutcome>;
}

/**
 * 创建统一管理 Prompt 工作区冲突恢复与跨机目录直搬自愈的启动恢复控制器。
 *
 * @param options - 路径、窗口、数据库与日志依赖
 * @returns 启动恢复控制器实例
 * @throws {Error} 本函数不主动抛出异常
 */
export function createStartupRecoveryController(
  options: StartupRecoveryControllerOptions,
): StartupRecoveryController {
  let activeMode: ActiveStartupRecoveryMode | null = null;

  return {
    getActiveMode: () => activeMode,
    registerIpc: () => {
      registerCrossDeviceMigrationIPC({
        getRootPath: options.getRootPath,
        windowId: options.windowId,
        isEarlyStartupRecoveryMode: () =>
          activeMode === "cross-device-migration",
        isDatabaseOpen: options.isDatabaseOpen,
        closeDatabase: options.closeAndClearDatabase,
        reopenDatabase: options.reopenDatabase,
        onDatabaseReopened: options.onDatabaseReopened,
        restart: options.restart,
        masterKeyStore: options.masterKeyStore,
        mcpMasterKeyStore: options.mcpMasterKeyStore,
        legacyEncryption: options.legacyEncryption,
      });
    },
    handleStartupError: (error: unknown) =>
      handleStartupFailureWithRecoveryFallback({
        error,
        activeRoot: options.getRootPath(),
        getDatabasePathSafe: options.getDatabasePathSafe,
        closeAndClearDatabase: options.closeAndClearDatabase,
        activatePromptWorkspaceRecovery: () => {
          activeMode = "prompt-workspace";
        },
        activateCrossDeviceMigrationRecovery: () => {
          activeMode = "cross-device-migration";
        },
        resetRecoveryMode: () => {
          activeMode = null;
        },
        isPromptWorkspaceRecoveryActive: () =>
          activeMode === "prompt-workspace",
        windowId: options.windowId,
        openRecoveryWindow: options.openRecoveryWindow,
        restart: options.restart,
        quit: options.quit,
        logEvent: options.logEvent,
        masterKeyStore: options.masterKeyStore,
        mcpMasterKeyStore: options.mcpMasterKeyStore,
        legacyEncryption: options.legacyEncryption,
      }),
  };
}
