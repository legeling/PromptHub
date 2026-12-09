import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  CURRENT_DATABASE_SCHEMA_VERSION,
  DatabaseAdapter,
  inspectDatabaseClientLeases,
  SettingsDB,
} from "@prompthub/db";
import type {
  CrossDeviceCredentialCategory,
  CrossDeviceMigrationBlockerCode,
  CrossDeviceMigrationDiagnostic,
  CrossDeviceMigrationIssueCode,
  CrossDeviceMigrationRepairResult,
  CrossDeviceMigrationSummaryCode,
} from "@prompthub/shared/types/cross-device-migration";

import {
  CANONICAL_STORAGE_AUTHORITY_FILE_NAME,
  CANONICAL_STORAGE_AUTHORITY_VERSION,
  getCanonicalStorageAuthorityPath,
  writeCanonicalStorageAuthority,
} from "./canonical-storage-authority";
import {
  allocateUnreadableBackupPath,
  applyMcpSecretCleanupInTransaction,
  captureFileBytesSnapshot,
  inspectAgentSecretsFileStrict,
  inspectSettingsVaultStrict,
  isPlainRecord,
  restoreFileBytesSnapshot,
  scanAgentProfilesDanglingReferences,
  scanMcpUnreadableSecrets,
  scanSettingsDanglingReferences,
  writeEmptyLocalAgentSecrets,
  writeEmptyLocalSettingsVault,
  type AgentProfilesDanglingPlan,
  type FileBytesSnapshot,
  type McpSecretsInspectionPlan,
  type SecretFileInspection,
  type SettingsDanglingPlan,
} from "./cross-device-migration-secrets";
import type { DeviceMasterKeyStore } from "./device-keyring";
import {
  createMcpMasterKeyStore,
  type McpMasterKeyStore,
} from "./mcp-credentials";
import type { LegacySettingsEncryption } from "./migrations/settings-sqlite-v1";
import {
  assertStoragePathComponentsSafe,
  CURRENT_LAYOUT_EPOCH,
  LAYOUT_STATE_FILE_NAME,
  LEGACY_LAYOUT_EPOCH,
  readRuntimeLayoutState,
  type RuntimeLayoutEpoch,
  writeRuntimeLayoutState,
} from "./runtime-storage-context";
import { SETTINGS_VAULT_PATH } from "./settings-storage";
import { createSettingsMasterKeyStore } from "./settings-vault";
import {
  acquireStorageMaintenanceIntent,
  StorageMaintenanceBusyError,
  type StorageMaintenanceIntent,
} from "./storage-maintenance-intent";
import { deriveStorageRootIdentity } from "./storage-root-identity";

const SQLITE_HEADER_MAGIC = "SQLite format 3\x00";
const SQLITE_HEADER_BYTES = 16;
const AUTHORITY_CONSISTENCY_ID_PATTERN = /^[a-f0-9]{64}$/u;
const AUTHORITY_OPERATION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/u;

const RELATIVE_CANONICAL_DATABASE_PATH = "data/prompthub.db";
const RELATIVE_LEGACY_DATABASE_PATH = "prompthub.db";
const RELATIVE_LAYOUT_STATE_PATH = `data/${LAYOUT_STATE_FILE_NAME}`;
const RELATIVE_AUTHORITY_STATE_PATH = `data/${CANONICAL_STORAGE_AUTHORITY_FILE_NAME}`;
const RELATIVE_VAULT_PATH = SETTINGS_VAULT_PATH;
const RELATIVE_AGENT_SECRETS_PATH = "agent-secrets.json";

const DATABASE_BLOCKER_SET: ReadonlySet<CrossDeviceMigrationBlockerCode> =
  new Set([
    "DATABASE_MISSING",
    "DATABASE_CORRUPT",
    "DATABASE_NEWER_SCHEMA",
    "DATABASE_IN_USE",
  ]);

/** 修复阶段标识（供单测注入精确故障点验证全原子回滚）。 */
export type CrossDeviceMigrationRepairStage =
  | "mcp-history-sync"
  | "vault-backup"
  | "agent-secrets-backup"
  | "layout-rebind"
  | "authority-rebind";

/** 跨机目录直搬诊断选项。 */
export interface DiagnoseCrossDeviceMigrationOptions {
  /** 活跃数据根目录（即 `<userData>`）。 */
  activeRoot: string;
  /** 可选设置主密钥存储覆写（未传时使用系统钥匙串 `PromptHub.Settings`）。 */
  masterKeyStore?: DeviceMasterKeyStore;
  /** 可选 MCP 主密钥存储覆写（未传时使用系统钥匙串 `PromptHub.MCP`）。 */
  mcpMasterKeyStore?: McpMasterKeyStore;
  /** 可选旧版 v1 `vault.enc` 与 `agent-secrets.json` 解密器（Desktop 主进程传入 Electron `safeStorage`）。 */
  legacyEncryption?: LegacySettingsEncryption;
  /** 可选在只读诊断阶段忽略的客户端租约 PID 列表（仅桌面正常模式排查自身已开库时传入本进程 PID，修复阶段严禁忽略）。 */
  excludeLeasePids?: readonly number[];
}

/** 跨机目录直搬受控自愈选项。 */
export interface RepairCrossDeviceMigrationOptions
  extends DiagnoseCrossDeviceMigrationOptions {
  /** 可选当前时间覆写（便于稳定生成备份时间戳与测试断言）。 */
  now?: Date;
  /** 可选操作 ID 覆写。 */
  operationId?: string;
  /** 仅用于测试故障注入，验证任意阶段失败时 SQLite 与全部磁盘文件 100% 原子回滚。 */
  injectFailure?: (stage: CrossDeviceMigrationRepairStage) => void;
}

interface ParsedAuthoritySummary {
  present: boolean;
  rootIdentityMatches: boolean;
  consistencyId: string | null;
  unsupportedOrInvalid: boolean;
}

interface ParsedLayoutSummary {
  present: boolean;
  rootIdentityMatches: boolean;
  layoutEpoch: RuntimeLayoutEpoch | null;
  unsupportedOrInvalid: boolean;
}

interface DatabaseInspectionSummary {
  healthy: boolean;
  schemaVersion: number | null;
  blocker: CrossDeviceMigrationBlockerCode | null;
}

interface InternalInspection {
  activeRoot: string;
  databasePath: string;
  databaseRelativePath: string;
  vaultPath: string;
  agentSecretsPath: string;
  layoutStatePath: string;
  authorityStatePath: string;
  layout: ParsedLayoutSummary;
  authority: ParsedAuthoritySummary;
  vault: SecretFileInspection;
  agentSecrets: SecretFileInspection;
  database: DatabaseInspectionSummary;
  settingsPlan: SettingsDanglingPlan;
  mcpPlan: McpSecretsInspectionPlan;
  agentProfilesPlan: AgentProfilesDanglingPlan;
  diagnostic: CrossDeviceMigrationDiagnostic;
}

/**
 * 向目标数组追加去重项。
 *
 * @param list - 目标数组
 * @param item - 待追加项
 * @throws {Error} 本函数不主动抛出异常
 */
function pushUnique<T>(list: T[], item: T): void {
  if (!list.includes(item)) {
    list.push(item);
  }
}

/**
 * 检查错误是否为文件缺失（`ENOENT`）。
 *
 * @param error - 捕获到的异常
 * @returns 是否为 `ENOENT`
 * @throws {Error} 本函数不主动抛出异常
 */
function isNotFoundError(error: unknown): boolean {
  return (
    isPlainRecord(error) &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

/**
 * 安全校验单个目标路径是否位于 `activeRoot` 内且路径链无符号链接，并校验文件形态。
 *
 * @param activeRoot - 活跃根目录
 * @param targetPath - 目标绝对路径
 * @param expectedKind - 期望类型（`"file"` 或 `"directory"`）
 * @returns 存在与安全状态
 * @throws {Error} 本函数不主动抛出异常
 */
function inspectSafePath(
  activeRoot: string,
  targetPath: string,
  expectedKind: "file" | "directory",
): { exists: boolean; safe: boolean } {
  try {
    assertStoragePathComponentsSafe(activeRoot, targetPath);
  } catch {
    return { exists: true, safe: false };
  }

  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(targetPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return { exists: false, safe: true };
    }
    return { exists: true, safe: false };
  }

  if (stats.isSymbolicLink()) {
    return { exists: true, safe: false };
  }

  if (expectedKind === "file") {
    return { exists: true, safe: stats.isFile() };
  }
  return { exists: true, safe: stats.isDirectory() };
}

/**
 * 读取并校验 `data/.layout-state.json`，区分单纯 `rootIdentity` 路径漂移与元数据损坏/未来版本。
 *
 * @param activeRoot - 活跃根目录
 * @param expectedRootIdentity - 当前目录对应的 `rootIdentity`
 * @returns 布局状态检查摘要
 * @throws {Error} 本函数不主动抛出异常
 */
function inspectLayoutState(
  activeRoot: string,
  expectedRootIdentity: string,
): ParsedLayoutSummary {
  const statePath = path.join(activeRoot, "data", LAYOUT_STATE_FILE_NAME);
  if (!fs.existsSync(statePath)) {
    return {
      present: false,
      rootIdentityMatches: true,
      layoutEpoch: null,
      unsupportedOrInvalid: false,
    };
  }

  try {
    const state = readRuntimeLayoutState(activeRoot);
    if (!state) {
      return {
        present: false,
        rootIdentityMatches: true,
        layoutEpoch: null,
        unsupportedOrInvalid: false,
      };
    }

    let layoutEpoch: RuntimeLayoutEpoch = CURRENT_LAYOUT_EPOCH;
    if (state.layoutEpoch === LEGACY_LAYOUT_EPOCH) {
      layoutEpoch = LEGACY_LAYOUT_EPOCH;
    } else if (state.layoutEpoch !== CURRENT_LAYOUT_EPOCH) {
      return {
        present: true,
        rootIdentityMatches: false,
        layoutEpoch: null,
        unsupportedOrInvalid: true,
      };
    }

    return {
      present: true,
      rootIdentityMatches: state.rootIdentity === expectedRootIdentity,
      layoutEpoch,
      unsupportedOrInvalid: false,
    };
  } catch {
    return {
      present: true,
      rootIdentityMatches: false,
      layoutEpoch: null,
      unsupportedOrInvalid: true,
    };
  }
}

/**
 * 读取并校验 `data/.authority-state.json`，严格区分单纯 `rootIdentity` 不匹配与未来版本/结构损坏。
 *
 * @param activeRoot - 活跃根目录
 * @param expectedRootIdentity - 当前目录对应的 `rootIdentity`
 * @returns 权威标记检查摘要
 * @throws {Error} 本函数不主动抛出异常
 */
function inspectAuthorityState(
  activeRoot: string,
  expectedRootIdentity: string,
): ParsedAuthoritySummary {
  const markerPath = getCanonicalStorageAuthorityPath(activeRoot);
  if (!fs.existsSync(markerPath)) {
    return {
      present: false,
      rootIdentityMatches: true,
      consistencyId: null,
      unsupportedOrInvalid: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    return {
      present: true,
      rootIdentityMatches: false,
      consistencyId: null,
      unsupportedOrInvalid: true,
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      present: true,
      rootIdentityMatches: false,
      consistencyId: null,
      unsupportedOrInvalid: true,
    };
  }

  const validShape =
    parsed.kind === "prompthub-canonical-storage-authority" &&
    parsed.version === CANONICAL_STORAGE_AUTHORITY_VERSION &&
    parsed.authority === "canonical-files" &&
    parsed.catalogRole === "rebuildable" &&
    typeof parsed.rootIdentity === "string" &&
    parsed.rootIdentity.length > 0 &&
    typeof parsed.consistencyId === "string" &&
    AUTHORITY_CONSISTENCY_ID_PATTERN.test(parsed.consistencyId) &&
    typeof parsed.operationId === "string" &&
    AUTHORITY_OPERATION_ID_PATTERN.test(parsed.operationId) &&
    typeof parsed.publishedAt === "string" &&
    Number.isFinite(Date.parse(parsed.publishedAt));

  if (!validShape) {
    return {
      present: true,
      rootIdentityMatches: false,
      consistencyId: null,
      unsupportedOrInvalid: true,
    };
  }

  const consistencyId = parsed.consistencyId as string;
  return {
    present: true,
    rootIdentityMatches: parsed.rootIdentity === expectedRootIdentity,
    consistencyId,
    unsupportedOrInvalid: false,
  };
}

/**
 * 对齐 `runtime-storage-context.ts` 的布局约定解析数据库路径：
 * 支持标准 epoch 1（`data/prompthub.db`）及受支持的 epoch 0 根目录数据库（`prompthub.db`）。
 *
 * @param activeRoot - 活跃根目录
 * @param layout - 布局状态摘要
 * @returns 解析出的数据库绝对路径与相对路径
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveDatabaseLocation(
  activeRoot: string,
  layout: ParsedLayoutSummary,
): { databasePath: string; relativePath: string } {
  const canonicalPath = path.join(activeRoot, "data", "prompthub.db");
  const legacyPath = path.join(activeRoot, "prompthub.db");

  if (layout.present && layout.layoutEpoch === LEGACY_LAYOUT_EPOCH) {
    return {
      databasePath: legacyPath,
      relativePath: RELATIVE_LEGACY_DATABASE_PATH,
    };
  }

  if (!layout.present && !fs.existsSync(canonicalPath) && fs.existsSync(legacyPath)) {
    return {
      databasePath: legacyPath,
      relativePath: RELATIVE_LEGACY_DATABASE_PATH,
    };
  }

  return {
    databasePath: canonicalPath,
    relativePath: RELATIVE_CANONICAL_DATABASE_PATH,
  };
}

/**
 * 校验 SQLite 文件头魔数，提前拦截截断或非 SQLite 文件。
 *
 * @param databasePath - SQLite 数据库绝对路径
 * @returns 文件头是否匹配 SQLite 3 魔数
 * @throws {Error} 本函数不主动抛出异常
 */
function hasValidSqliteHeader(databasePath: string): boolean {
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(databasePath, fs.constants.O_RDONLY);
    const header = Buffer.alloc(SQLITE_HEADER_BYTES);
    const bytesRead = fs.readSync(
      descriptor,
      header,
      0,
      SQLITE_HEADER_BYTES,
      0,
    );
    if (bytesRead < SQLITE_HEADER_BYTES) {
      return false;
    }
    return header.toString("utf8", 0, SQLITE_HEADER_BYTES) === SQLITE_HEADER_MAGIC;
  } catch {
    return false;
  } finally {
    if (descriptor !== null) {
      fs.closeSync(descriptor);
    }
  }
}

/**
 * 对已打开的 SQLite 数据库执行 `PRAGMA integrity_check` 与 `PRAGMA foreign_key_check`。
 *
 * @param database - 已打开的数据库连接
 * @returns 完整性与外键检查是否全部通过
 * @throws {Error} 本函数不主动抛出异常
 */
function verifySqliteIntegrityAndForeignKeys(
  database: DatabaseAdapter.Database,
): boolean {
  try {
    const integrityRows = database.pragma("integrity_check") as Array<{
      integrity_check?: unknown;
    }>;
    if (
      integrityRows.length !== 1 ||
      integrityRows[0]?.integrity_check !== "ok"
    ) {
      return false;
    }

    const foreignKeyViolations = database.pragma(
      "foreign_key_check",
    ) as unknown[];
    return foreignKeyViolations.length === 0;
  } catch {
    return false;
  }
}

/**
 * 以只读模式校验 SQLite 存在性、魔数、schema 版本上限、`integrity_check` 与 `foreign_key_check`。
 *
 * @param databasePath - 数据库绝对路径
 * @returns 数据库健康检查摘要
 * @throws {Error} 本函数不主动抛出异常
 */
function inspectDatabaseHealth(databasePath: string): DatabaseInspectionSummary {
  if (!fs.existsSync(databasePath)) {
    return {
      healthy: false,
      schemaVersion: null,
      blocker: "DATABASE_MISSING",
    };
  }

  if (!hasValidSqliteHeader(databasePath)) {
    return {
      healthy: false,
      schemaVersion: null,
      blocker: "DATABASE_CORRUPT",
    };
  }

  let database: DatabaseAdapter.Database | null = null;
  try {
    database = new DatabaseAdapter(databasePath, { readOnly: true });
    const versionRows = database.pragma("user_version") as Array<{
      user_version?: unknown;
    }>;
    const rawVersion = versionRows[0]?.user_version;
    if (typeof rawVersion !== "number" || !Number.isInteger(rawVersion)) {
      return {
        healthy: false,
        schemaVersion: null,
        blocker: "DATABASE_CORRUPT",
      };
    }

    if (rawVersion > CURRENT_DATABASE_SCHEMA_VERSION) {
      return {
        healthy: false,
        schemaVersion: rawVersion,
        blocker: "DATABASE_NEWER_SCHEMA",
      };
    }

    if (!verifySqliteIntegrityAndForeignKeys(database)) {
      return {
        healthy: false,
        schemaVersion: rawVersion,
        blocker: "DATABASE_CORRUPT",
      };
    }

    return {
      healthy: true,
      schemaVersion: rawVersion,
      blocker: null,
    };
  } catch {
    return {
      healthy: false,
      schemaVersion: null,
      blocker: "DATABASE_CORRUPT",
    };
  } finally {
    if (database !== null) {
      database.close();
    }
  }
}

/**
 * 推导跨机直搬诊断汇总结论码。
 *
 * @param detected - 是否检测到跨机直搬故障
 * @param blockers - 安全阻塞护栏列表
 * @returns 汇总结论码
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveSummaryCode(
  detected: boolean,
  blockers: readonly CrossDeviceMigrationBlockerCode[],
): CrossDeviceMigrationSummaryCode {
  if (blockers.length > 0) {
    for (const blocker of blockers) {
      if (DATABASE_BLOCKER_SET.has(blocker)) {
        return "BLOCKED_DATABASE_ERROR";
      }
    }
    return "BLOCKED_STORAGE_ERROR";
  }

  if (detected) {
    return "REPAIRABLE_CROSS_DEVICE_MIGRATION";
  }
  return "HEALTHY";
}

/**
 * 构造拒绝修复时的统一失败结果对象。
 *
 * @param errorCode - 结构化错误码
 * @param error - 固定安全错误文案
 * @param categories - 需要重填的凭据类别列表
 * @param diagnosticAfter - 可选诊断状态
 * @returns 失败响应对象
 * @throws {Error} 本函数不主动抛出异常
 */
function buildBlockedRepairResult(
  errorCode: CrossDeviceMigrationRepairResult["errorCode"],
  error: string,
  categories: CrossDeviceCredentialCategory[],
  diagnosticAfter?: CrossDeviceMigrationDiagnostic,
): CrossDeviceMigrationRepairResult {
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
    credentialCategoriesToReenter: categories,
    diagnosticAfter,
    errorCode,
    error,
  };
}

/**
 * 生成安全阻塞码对应的固定可读错误说明（不含本机路径或敏感数据）。
 *
 * @param blocker - 安全阻塞护栏码
 * @returns 固定安全错误说明
 * @throws {Error} 本函数不主动抛出异常
 */
function describeBlocker(blocker: CrossDeviceMigrationBlockerCode): string {
  if (blocker === "DATABASE_MISSING") {
    return "Database file is missing; cross-device migration repair is unavailable";
  }
  if (blocker === "DATABASE_CORRUPT") {
    return "Database integrity check failed; refusing cross-device migration repair to avoid damaging corrupt data";
  }
  if (blocker === "DATABASE_NEWER_SCHEMA") {
    return "Database uses a newer schema version; upgrade PromptHub instead of running cross-device repair";
  }
  if (blocker === "UNSAFE_STORAGE_PATH") {
    return "Storage directory contains unsafe symbolic links or non-regular files";
  }
  if (blocker === "UNSUPPORTED_STORAGE_METADATA") {
    return "Storage layout or authority metadata is corrupted or uses an unsupported newer version";
  }
  if (blocker === "ENCRYPTION_UNAVAILABLE") {
    return "Device keychain or secure storage is currently unavailable; unlock the keychain and try again";
  }
  if (blocker === "SECRET_FILE_UNREADABLE") {
    return "Credential file cannot be read due to file system permissions or I/O error; fix permissions and try again";
  }
  if (blocker === "MCP_HISTORY_INCOMPLETE") {
    return "Required MCP historical version file is missing or corrupted; restore the missing data/mcp history files and try again";
  }
  if (blocker === "UNSUPPORTED_VAULT_VERSION") {
    return "Credential vault uses a newer unsupported format version; upgrade PromptHub before retrying";
  }
  return "Another PromptHub process is currently holding the database; close other instances before repairing";
}

/**
 * 执行完整的只读内部检查，供诊断与受控自愈共享同一事实源。
 *
 * @param options - 诊断参数
 * @returns 完整内部检查状态与对外脱敏诊断结果
 * @throws {Error} 本函数不主动抛出异常
 */
function runInternalInspection(
  options: DiagnoseCrossDeviceMigrationOptions,
): InternalInspection {
  const activeRoot = path.resolve(options.activeRoot);
  const layoutStatePath = path.join(activeRoot, "data", LAYOUT_STATE_FILE_NAME);
  const authorityStatePath = getCanonicalStorageAuthorityPath(activeRoot);
  const vaultPath = path.join(activeRoot, "secrets", "vault.enc");
  const agentSecretsPath = path.join(activeRoot, RELATIVE_AGENT_SECRETS_PATH);
  const expectedRootIdentity = deriveStorageRootIdentity(activeRoot);
  const settingsKeyStore =
    options.masterKeyStore ?? createSettingsMasterKeyStore();
  const mcpKeyStore = options.mcpMasterKeyStore ?? createMcpMasterKeyStore();

  const issues: CrossDeviceMigrationIssueCode[] = [];
  const blockers: CrossDeviceMigrationBlockerCode[] = [];
  const affectedRelativePaths: string[] = [];
  const categories = new Set<CrossDeviceCredentialCategory>();

  const preliminaryChecks: Array<{
    targetPath: string;
    kind: "file" | "directory";
  }> = [
    { targetPath: activeRoot, kind: "directory" },
    { targetPath: path.join(activeRoot, "data"), kind: "directory" },
    { targetPath: path.join(activeRoot, "data", "mcp"), kind: "directory" },
    { targetPath: layoutStatePath, kind: "file" },
    { targetPath: authorityStatePath, kind: "file" },
    { targetPath: path.join(activeRoot, "secrets"), kind: "directory" },
    { targetPath: vaultPath, kind: "file" },
    { targetPath: agentSecretsPath, kind: "file" },
  ];

  for (const check of preliminaryChecks) {
    const result = inspectSafePath(activeRoot, check.targetPath, check.kind);
    if (!result.safe) {
      pushUnique(blockers, "UNSAFE_STORAGE_PATH");
    }
  }

  let layout: ParsedLayoutSummary = {
    present: false,
    rootIdentityMatches: true,
    layoutEpoch: null,
    unsupportedOrInvalid: false,
  };
  let authority: ParsedAuthoritySummary = {
    present: false,
    rootIdentityMatches: true,
    consistencyId: null,
    unsupportedOrInvalid: false,
  };
  let databasePath = path.join(activeRoot, "data", "prompthub.db");
  let databaseRelativePath = RELATIVE_CANONICAL_DATABASE_PATH;
  let database: DatabaseInspectionSummary = {
    healthy: false,
    schemaVersion: null,
    blocker: "UNSAFE_STORAGE_PATH",
  };
  let vault: SecretFileInspection = {
    present: false,
    readable: true,
    availableSecretRefs: new Set<string>(),
    blocker: null,
  };
  let agentSecrets: SecretFileInspection = {
    present: false,
    readable: true,
    availableSecretRefs: new Set<string>(),
    blocker: null,
  };
  let settingsPlan: SettingsDanglingPlan = {
    danglingCount: 0,
    categories: new Set<CrossDeviceCredentialCategory>(),
    flatKeysToDelete: [],
    updatedSettings: {},
    schemaCorrupt: false,
  };
  let mcpPlan: McpSecretsInspectionPlan = {
    brokenRefs: new Set<string>(),
    brokenCount: 0,
    shouldRebindDeviceState: false,
    blocker: null,
    schemaCorrupt: false,
  };
  let agentProfilesPlan: AgentProfilesDanglingPlan = {
    profileIdsToClear: [],
    danglingCount: 0,
    schemaCorrupt: false,
  };

  if (!blockers.includes("UNSAFE_STORAGE_PATH")) {
    layout = inspectLayoutState(activeRoot, expectedRootIdentity);
    if (layout.unsupportedOrInvalid) {
      pushUnique(blockers, "UNSUPPORTED_STORAGE_METADATA");
    } else if (layout.present && !layout.rootIdentityMatches) {
      pushUnique(issues, "LAYOUT_ROOT_IDENTITY_MISMATCH");
      pushUnique(affectedRelativePaths, RELATIVE_LAYOUT_STATE_PATH);
    }

    const dbLocation = resolveDatabaseLocation(activeRoot, layout);
    databasePath = dbLocation.databasePath;
    databaseRelativePath = dbLocation.relativePath;

    const dbPathCheck = inspectSafePath(activeRoot, databasePath, "file");
    if (!dbPathCheck.safe) {
      pushUnique(blockers, "UNSAFE_STORAGE_PATH");
    } else {
      database = inspectDatabaseHealth(databasePath);
      if (database.blocker !== null) {
        pushUnique(blockers, database.blocker);
      }

      if (dbPathCheck.exists) {
        try {
          const leases = inspectDatabaseClientLeases(databasePath, {
            excludePids: options.excludeLeasePids,
          });
          if (leases.livePids.length > 0 || leases.unknownEntries.length > 0) {
            pushUnique(blockers, "DATABASE_IN_USE");
          }
        } catch {
          pushUnique(blockers, "DATABASE_IN_USE");
        }
      }
    }

    authority = inspectAuthorityState(activeRoot, expectedRootIdentity);
    if (authority.unsupportedOrInvalid) {
      pushUnique(blockers, "UNSUPPORTED_STORAGE_METADATA");
    } else if (authority.present && !authority.rootIdentityMatches) {
      pushUnique(issues, "AUTHORITY_ROOT_IDENTITY_MISMATCH");
      pushUnique(affectedRelativePaths, RELATIVE_AUTHORITY_STATE_PATH);
    }

    vault = inspectSettingsVaultStrict(
      vaultPath,
      settingsKeyStore,
      options.legacyEncryption,
    );
    if (vault.blocker !== null) {
      pushUnique(blockers, vault.blocker);
    } else if (vault.present && !vault.readable) {
      pushUnique(issues, "VAULT_UNREADABLE");
      pushUnique(affectedRelativePaths, RELATIVE_VAULT_PATH);
    }

    agentSecrets = inspectAgentSecretsFileStrict(
      agentSecretsPath,
      options.legacyEncryption,
    );
    if (agentSecrets.blocker !== null) {
      pushUnique(blockers, agentSecrets.blocker);
    } else if (agentSecrets.present && !agentSecrets.readable) {
      pushUnique(issues, "AGENT_SECRETS_UNREADABLE");
      pushUnique(affectedRelativePaths, RELATIVE_AGENT_SECRETS_PATH);
      categories.add("agent_provider_keys");
    }

    if (database.healthy && !blockers.includes("UNSAFE_STORAGE_PATH")) {
      let readOnlyDb: DatabaseAdapter.Database | null = null;
      try {
        readOnlyDb = new DatabaseAdapter(databasePath, { readOnly: true });

        if (vault.blocker === null) {
          settingsPlan = scanSettingsDanglingReferences(readOnlyDb, vault);
          if (settingsPlan.schemaCorrupt) {
            database = { ...database, healthy: false, blocker: "DATABASE_CORRUPT" };
            pushUnique(blockers, "DATABASE_CORRUPT");
          } else if (settingsPlan.danglingCount > 0) {
            pushUnique(issues, "DANGLING_SECRET_REFERENCES");
            pushUnique(affectedRelativePaths, databaseRelativePath);
            for (const category of settingsPlan.categories) {
              categories.add(category);
            }
          }
        }

        mcpPlan = scanMcpUnreadableSecrets(readOnlyDb, activeRoot, mcpKeyStore);
        if (mcpPlan.schemaCorrupt) {
          database = { ...database, healthy: false, blocker: "DATABASE_CORRUPT" };
          pushUnique(blockers, "DATABASE_CORRUPT");
        } else if (mcpPlan.blocker !== null) {
          pushUnique(blockers, mcpPlan.blocker);
        } else if (mcpPlan.brokenCount > 0) {
          pushUnique(issues, "MCP_SECRETS_UNREADABLE");
          pushUnique(affectedRelativePaths, databaseRelativePath);
          categories.add("mcp_secrets");
        }

        if (agentSecrets.blocker === null) {
          agentProfilesPlan = scanAgentProfilesDanglingReferences(
            readOnlyDb,
            agentSecrets,
          );
          if (agentProfilesPlan.schemaCorrupt) {
            database = { ...database, healthy: false, blocker: "DATABASE_CORRUPT" };
            pushUnique(blockers, "DATABASE_CORRUPT");
          } else if (agentProfilesPlan.danglingCount > 0) {
            pushUnique(issues, "AGENT_SECRETS_UNREADABLE");
            pushUnique(affectedRelativePaths, databaseRelativePath);
            categories.add("agent_provider_keys");
          }
        }
      } catch {
        database = { ...database, healthy: false, blocker: "DATABASE_CORRUPT" };
        pushUnique(blockers, "DATABASE_CORRUPT");
      } finally {
        if (readOnlyDb !== null) {
          readOnlyDb.close();
        }
      }
    }
  }

  const totalDanglingCount =
    settingsPlan.danglingCount +
    mcpPlan.brokenCount +
    agentProfilesPlan.danglingCount;
  const detected = issues.length > 0;
  const canRepair = detected && blockers.length === 0;
  const credentialCategoriesToReenter = Array.from(categories).sort();

  const diagnostic: CrossDeviceMigrationDiagnostic = {
    detected,
    canRepair,
    summaryCode: resolveSummaryCode(detected, blockers),
    issues,
    blockers,
    affectedRelativePaths,
    danglingReferenceCount: totalDanglingCount,
    credentialCategoriesToReenter,
    databaseHealthy: database.healthy,
    databaseSchemaVersion: database.schemaVersion,
    vaultPresent: vault.present,
    vaultReadable: vault.readable,
  };

  return {
    activeRoot,
    databasePath,
    databaseRelativePath,
    vaultPath,
    agentSecretsPath,
    layoutStatePath,
    authorityStatePath,
    layout,
    authority,
    vault,
    agentSecrets,
    database,
    settingsPlan,
    mcpPlan,
    agentProfilesPlan,
    diagnostic,
  };
}

/**
 * 只读诊断当前数据目录是否存在跨机目录直搬引发的启动与凭据故障
 *（`rootIdentity` 不匹配、不可解密 `vault.enc` / `agent-secrets.json` / MCP 加密凭据及悬空引用）。
 * 本函数严格只读，绝不修改任何文件、日志或数据库记录。
 *
 * @param options - 活跃目录与可选密钥存储配置
 * @returns 结构化脱敏诊断报告
 * @throws {Error} 本函数不主动抛出异常
 */
export function diagnoseCrossDeviceMigration(
  options: DiagnoseCrossDeviceMigrationOptions,
): CrossDeviceMigrationDiagnostic {
  return runInternalInspection(options).diagnostic;
}

/**
 * 执行用户显式触发的跨机目录直搬受控自愈（全原子、可逆、零业务数据丢失）：
 * 1. 先检查活跃客户端锁、数据库完整性（`integrity_check` + `foreign_key_check`）、schema 版本上限、钥匙串可用性与 vault 版本护栏；
 * 2. 在 SQLite 单个未提交事务内执行 settings、MCP 凭据（含摘要重算）与 Agent Provider 引用清理并复核完整性；
 * 3. 在 SQLite 事务 `COMMIT` 之前完成不可解 `vault.enc` / `agent-secrets.json` 的 `.bak` 原子备份重建与 `.layout-state.json` / `.authority-state.json` 重绑定；
 * 4. 全部落盘通过后再 `COMMIT` SQLite 事务；任一步失败立即 `ROLLBACK` SQLite 并按逆序将所有磁盘文件还原至修复前逐字节原状。
 *
 * @param options - 活跃目录、可选密钥存储与时间戳参数
 * @returns 脱敏修复结果摘要与修复后复诊状态
 * @throws {Error} 预期故障均收敛为结构化返回对象
 */
export function repairCrossDeviceMigration(
  options: RepairCrossDeviceMigrationOptions,
): CrossDeviceMigrationRepairResult {
  const activeRoot = path.resolve(options.activeRoot);
  const now = options.now ?? new Date();
  const operationId =
    options.operationId ?? `cross-device-repair-${crypto.randomUUID()}`;

  // 修复阶段严禁忽略任何客户端租约（调用方必须先释放自身数据库连接再触发修复）。
  const strictInspectionOptions: DiagnoseCrossDeviceMigrationOptions = {
    activeRoot: options.activeRoot,
    masterKeyStore: options.masterKeyStore,
    mcpMasterKeyStore: options.mcpMasterKeyStore,
    legacyEncryption: options.legacyEncryption,
  };

  const preCheck = runInternalInspection(strictInspectionOptions);
  if (preCheck.diagnostic.blockers.length > 0) {
    const primaryBlocker = preCheck.diagnostic.blockers[0];
    return buildBlockedRepairResult(
      primaryBlocker,
      describeBlocker(primaryBlocker),
      preCheck.diagnostic.credentialCategoriesToReenter,
      preCheck.diagnostic,
    );
  }

  if (!preCheck.diagnostic.detected) {
    return {
      success: true,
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
      diagnosticAfter: preCheck.diagnostic,
      errorCode: "NOTHING_TO_REPAIR",
    };
  }

  let maintenance: StorageMaintenanceIntent;
  try {
    maintenance = acquireStorageMaintenanceIntent(activeRoot, {
      operationId,
      operationKind: "cross-device-migration-repair",
    });
  } catch (error) {
    if (error instanceof StorageMaintenanceBusyError) {
      return buildBlockedRepairResult(
        "DATABASE_IN_USE",
        describeBlocker("DATABASE_IN_USE"),
        preCheck.diagnostic.credentialCategoriesToReenter,
        preCheck.diagnostic,
      );
    }
    return buildBlockedRepairResult(
      "REPAIR_FAILED",
      "Failed to acquire storage maintenance lock for cross-device repair",
      preCheck.diagnostic.credentialCategoriesToReenter,
      preCheck.diagnostic,
    );
  }

  let vaultBackupFullPath: string | null = null;
  let vaultBackupFileName: string | null = null;
  let createdFreshVault = false;
  let agentBackupFullPath: string | null = null;
  let agentBackupFileName: string | null = null;
  let createdFreshAgentSecrets = false;
  let layoutSnapshot: FileBytesSnapshot | null = null;
  let authoritySnapshot: FileBytesSnapshot | null = null;
  const mcpHistorySnapshots: FileBytesSnapshot[] = [];
  let wroteLayoutState = false;
  let wroteAuthorityState = false;

  try {
    const inspection = runInternalInspection(strictInspectionOptions);
    if (inspection.diagnostic.blockers.length > 0) {
      const primaryBlocker = inspection.diagnostic.blockers[0];
      return buildBlockedRepairResult(
        primaryBlocker,
        describeBlocker(primaryBlocker),
        inspection.diagnostic.credentialCategoriesToReenter,
        inspection.diagnostic,
      );
    }

    if (!inspection.diagnostic.detected) {
      return {
        success: true,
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
        diagnosticAfter: inspection.diagnostic,
        errorCode: "NOTHING_TO_REPAIR",
      };
    }

    layoutSnapshot = captureFileBytesSnapshot(inspection.layoutStatePath);
    authoritySnapshot = captureFileBytesSnapshot(inspection.authorityStatePath);

    const resolvedIssues: CrossDeviceMigrationIssueCode[] = [];
    let clearedSettingsCount = 0;
    let clearedMcpSecretCount = 0;
    let clearedAgentSecretCount = 0;
    let vaultBackedUp = false;
    let agentSecretsBackedUp = false;
    let reboundLayoutState = false;
    let reboundAuthorityState = false;

    // 在单个 SQLite 事务提交之前完成全部磁盘文件备份/写入与标记重绑定，
    // 确保任何一步失败时 SQLite 自动 ROLLBACK 且所有磁盘文件逆序 100% 逐字节还原。
    const database = new DatabaseAdapter(inspection.databasePath);
    try {
      database.pragma("foreign_keys = ON");
      const settingsDb = new SettingsDB(database);
      const executeAtomicRepair = database.transaction(() => {
        if (inspection.settingsPlan.danglingCount > 0) {
          if (inspection.settingsPlan.flatKeysToDelete.length > 0) {
            settingsDb.deleteKeys(inspection.settingsPlan.flatKeysToDelete);
          }
          if (Object.keys(inspection.settingsPlan.updatedSettings).length > 0) {
            settingsDb.set(inspection.settingsPlan.updatedSettings);
          }
          clearedSettingsCount = inspection.settingsPlan.danglingCount;
          pushUnique(resolvedIssues, "DANGLING_SECRET_REFERENCES");
        }

        if (inspection.mcpPlan.brokenCount > 0) {
          clearedMcpSecretCount = applyMcpSecretCleanupInTransaction(
            database,
            activeRoot,
            inspection.mcpPlan,
            mcpHistorySnapshots,
            options.injectFailure,
          );
          pushUnique(resolvedIssues, "MCP_SECRETS_UNREADABLE");
        }

        if (inspection.agentProfilesPlan.danglingCount > 0) {
          const clearProfileSecretStmt = database.prepare(
            "UPDATE agent_provider_profiles SET secret_ref = NULL WHERE id = ?",
          );
          for (const profileId of inspection.agentProfilesPlan.profileIdsToClear) {
            clearProfileSecretStmt.run(profileId);
          }
          clearedAgentSecretCount = inspection.agentProfilesPlan.danglingCount;
          pushUnique(resolvedIssues, "AGENT_SECRETS_UNREADABLE");
        }

        if (!verifySqliteIntegrityAndForeignKeys(database)) {
          throw new Error(
            "Database integrity verification failed before committing cross-device repair",
          );
        }

        // 文件阶段 1：不可解密的 secrets/vault.enc 原子备份为 .bak 并重建空白本机 v2 凭据库。
        if (inspection.vault.present && !inspection.vault.readable) {
          if (options.injectFailure) {
            options.injectFailure("vault-backup");
          }
          const backupTarget = allocateUnreadableBackupPath(
            path.dirname(inspection.vaultPath),
            "vault.enc",
            now,
          );
          fs.renameSync(inspection.vaultPath, backupTarget.fullPath);
          vaultBackupFullPath = backupTarget.fullPath;
          vaultBackupFileName = backupTarget.fileName;
          vaultBackedUp = true;

          writeEmptyLocalSettingsVault(activeRoot, inspection.vaultPath);
          createdFreshVault = true;
          pushUnique(resolvedIssues, "VAULT_UNREADABLE");
        }

        // 文件阶段 2：不可解密的 agent-secrets.json 原子备份为 .bak 并重建空白本机 v1 凭据文件。
        if (inspection.agentSecrets.present && !inspection.agentSecrets.readable) {
          if (options.injectFailure) {
            options.injectFailure("agent-secrets-backup");
          }
          const backupTarget = allocateUnreadableBackupPath(
            path.dirname(inspection.agentSecretsPath),
            RELATIVE_AGENT_SECRETS_PATH,
            now,
          );
          fs.renameSync(inspection.agentSecretsPath, backupTarget.fullPath);
          agentBackupFullPath = backupTarget.fullPath;
          agentBackupFileName = backupTarget.fileName;
          agentSecretsBackedUp = true;

          writeEmptyLocalAgentSecrets(inspection.agentSecretsPath);
          createdFreshAgentSecrets = true;
          pushUnique(resolvedIssues, "AGENT_SECRETS_UNREADABLE");
        }

        // 文件阶段 3：重绑定 .layout-state.json。
        if (inspection.layout.present && !inspection.layout.rootIdentityMatches) {
          if (options.injectFailure) {
            options.injectFailure("layout-rebind");
          }
          writeRuntimeLayoutState(activeRoot, {
            layoutEpoch: inspection.layout.layoutEpoch ?? CURRENT_LAYOUT_EPOCH,
            lastVerifiedOperation: operationId,
            now,
          });
          wroteLayoutState = true;
          reboundLayoutState = true;
          pushUnique(resolvedIssues, "LAYOUT_ROOT_IDENTITY_MISMATCH");
        }

        // 文件阶段 4：重绑定 .authority-state.json。
        if (
          inspection.authority.present &&
          !inspection.authority.rootIdentityMatches &&
          inspection.authority.consistencyId !== null
        ) {
          if (options.injectFailure) {
            options.injectFailure("authority-rebind");
          }
          writeCanonicalStorageAuthority(activeRoot, {
            consistencyId: inspection.authority.consistencyId,
            operationId,
            now,
          });
          wroteAuthorityState = true;
          reboundAuthorityState = true;
          pushUnique(resolvedIssues, "AUTHORITY_ROOT_IDENTITY_MISMATCH");
        }
      });

      executeAtomicRepair();
    } finally {
      database.close();
    }

    const diagnosticAfter = runInternalInspection(
      strictInspectionOptions,
    ).diagnostic;
    const clearedReferenceCount =
      clearedSettingsCount + clearedMcpSecretCount + clearedAgentSecretCount;

    return {
      success: true,
      repaired: true,
      needsRestart: true,
      clearedReferenceCount,
      clearedMcpSecretCount,
      clearedAgentSecretCount,
      vaultBackedUp,
      vaultBackupFileName,
      agentSecretsBackedUp,
      agentSecretsBackupFileName: agentBackupFileName,
      reboundLayoutState,
      reboundAuthorityState,
      resolvedIssues,
      credentialCategoriesToReenter:
        inspection.diagnostic.credentialCategoriesToReenter,
      diagnosticAfter,
    };
  } catch {
    // 逆序还原全部已改动的磁盘文件，确保与 SQLite ROLLBACK 保持严格一致。
    if (wroteAuthorityState && authoritySnapshot !== null) {
      try {
        restoreFileBytesSnapshot(authoritySnapshot);
      } catch {
        // 尽力还原其余文件，不中断回滚链。
      }
    }
    if (wroteLayoutState && layoutSnapshot !== null) {
      try {
        restoreFileBytesSnapshot(layoutSnapshot);
      } catch {
        // 尽力还原其余文件，不中断回滚链。
      }
    }
    if (agentBackupFullPath !== null && fs.existsSync(agentBackupFullPath)) {
      try {
        if (createdFreshAgentSecrets) {
          fs.rmSync(preCheck.agentSecretsPath, { force: true });
        }
        fs.renameSync(agentBackupFullPath, preCheck.agentSecretsPath);
      } catch {
        // 尽力还原其余文件，不中断回滚链。
      }
    }
    if (vaultBackupFullPath !== null && fs.existsSync(vaultBackupFullPath)) {
      try {
        if (createdFreshVault) {
          fs.rmSync(preCheck.vaultPath, { force: true });
        }
        fs.renameSync(vaultBackupFullPath, preCheck.vaultPath);
      } catch {
        // 尽力还原其余文件，不中断回滚链。
      }
    }
    for (let idx = mcpHistorySnapshots.length - 1; idx >= 0; idx -= 1) {
      const snapshot = mcpHistorySnapshots[idx];
      if (!snapshot) {
        continue;
      }
      try {
        restoreFileBytesSnapshot(snapshot);
      } catch {
        // 尽力还原其余 MCP 历史文件，不中断回滚链。
      }
    }

    return buildBlockedRepairResult(
      "REPAIR_FAILED",
      "Cross-device migration repair failed and all changes were rolled back",
      preCheck.diagnostic.credentialCategoriesToReenter,
      runInternalInspection(strictInspectionOptions).diagnostic,
    );
  } finally {
    maintenance.release();
  }
}
