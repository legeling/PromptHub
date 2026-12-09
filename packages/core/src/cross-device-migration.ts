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
import type { DeviceMasterKeyStore } from "./device-keyring";
import type { LegacySettingsEncryption } from "./migrations/settings-sqlite-v1";
import { FLAT_SECRET_FIELDS } from "./renderer-persistence-policy";
import {
  assertStoragePathComponentsSafe,
  CURRENT_LAYOUT_EPOCH,
  LAYOUT_STATE_FILE_NAME,
  LEGACY_LAYOUT_EPOCH,
  readRuntimeLayoutState,
  type RuntimeLayoutEpoch,
  writeRuntimeLayoutState,
} from "./runtime-storage-context";
import { SETTINGS_PRIVATE_KEYS, SETTINGS_VAULT_PATH } from "./settings-storage";
import {
  createSettingsMasterKeyStore,
  decryptSettingsVault,
  parseSettingsVault,
  type SettingsVaultDocument,
} from "./settings-vault";
import {
  acquireStorageMaintenanceIntent,
  StorageMaintenanceBusyError,
  type StorageMaintenanceIntent,
} from "./storage-maintenance-intent";
import {
  deriveLocalResourceDeviceId,
  deriveStorageRootIdentity,
} from "./storage-root-identity";

const SQLITE_HEADER_MAGIC = "SQLite format 3\x00";
const SQLITE_HEADER_BYTES = 16;
const AUTHORITY_CONSISTENCY_ID_PATTERN = /^[a-f0-9]{64}$/u;
const AUTHORITY_OPERATION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/u;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u;
const LEGACY_VAULT_KIND = "prompthub-device-secret-vault";
const LEGACY_VAULT_VERSION = 1;
const CURRENT_VAULT_VERSION = 2;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const RANDOM_SUFFIX_BYTES = 4;

const RELATIVE_DATABASE_PATH = "data/prompthub.db";
const RELATIVE_LAYOUT_STATE_PATH = `data/${LAYOUT_STATE_FILE_NAME}`;
const RELATIVE_AUTHORITY_STATE_PATH = `data/${CANONICAL_STORAGE_AUTHORITY_FILE_NAME}`;
const RELATIVE_VAULT_PATH = SETTINGS_VAULT_PATH;

const AI_COLLECTION_DOMAINS = ["aiProviders", "aiModels"] as const;
const CONNECTION_DOMAINS = ["networkProxy", "sync"] as const;
const CONNECTION_SECRET_REF_FIELDS = ["usernameRef", "passwordRef"] as const;

const FLAT_FIELD_CATEGORY_MAP: Readonly<
  Record<string, CrossDeviceCredentialCategory>
> = {
  webdavUsername: "webdav_sync",
  webdavPassword: "webdav_sync",
  webdavEncryptionPassword: "webdav_sync",
  selfHostedSyncUsername: "self_hosted_sync",
  selfHostedSyncPassword: "self_hosted_sync",
  s3AccessKeyId: "s3_sync",
  s3SecretAccessKey: "s3_sync",
  s3EncryptionPassword: "s3_sync",
  aiApiKey: "ai_provider_keys",
  githubToken: "github_token",
};

const CONNECTION_DOMAIN_CATEGORY_MAP: Readonly<
  Record<(typeof CONNECTION_DOMAINS)[number], CrossDeviceCredentialCategory>
> = {
  networkProxy: "network_proxy",
  sync: "sync_connection",
};

const DATABASE_BLOCKER_SET: ReadonlySet<CrossDeviceMigrationBlockerCode> =
  new Set([
    "DATABASE_MISSING",
    "DATABASE_CORRUPT",
    "DATABASE_NEWER_SCHEMA",
    "DATABASE_IN_USE",
  ]);

/** 跨机目录直搬诊断选项。 */
export interface DiagnoseCrossDeviceMigrationOptions {
  /** 活跃数据根目录（即 `<userData>`）。 */
  activeRoot: string;
  /** 可选主密钥存储覆写（未传时使用系统钥匙串 `PromptHub.Settings`）。 */
  masterKeyStore?: DeviceMasterKeyStore;
  /** 可选旧版 v1 `vault.enc` 解密器（Desktop 主进程传入 Electron `safeStorage`）。 */
  legacyEncryption?: LegacySettingsEncryption;
}

/** 跨机目录直搬受控自愈选项。 */
export interface RepairCrossDeviceMigrationOptions
  extends DiagnoseCrossDeviceMigrationOptions {
  /** 可选当前时间覆写（便于稳定生成备份时间戳与测试断言）。 */
  now?: Date;
  /** 可选操作 ID 覆写。 */
  operationId?: string;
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

interface VaultInspectionSummary {
  present: boolean;
  readable: boolean;
  availableSecretRefs: Set<string>;
}

interface DatabaseInspectionSummary {
  healthy: boolean;
  schemaVersion: number | null;
  blocker: CrossDeviceMigrationBlockerCode | null;
}

interface DanglingReferencesPlan {
  danglingCount: number;
  categories: Set<CrossDeviceCredentialCategory>;
  flatKeysToDelete: string[];
  updatedSettings: Record<string, unknown>;
}

interface InternalInspection {
  activeRoot: string;
  databasePath: string;
  vaultPath: string;
  layout: ParsedLayoutSummary;
  authority: ParsedAuthoritySummary;
  vault: VaultInspectionSummary;
  database: DatabaseInspectionSummary;
  danglingPlan: DanglingReferencesPlan;
  diagnostic: CrossDeviceMigrationDiagnostic;
}

/**
 * 判断值是否为非数组普通对象。
 *
 * @param value - 待判断值
 * @returns 是否为键值对记录对象
 * @throws {Error} 本函数不主动抛出异常
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
 * 格式化 UTC 紧凑时间戳（`YYYYMMDDTHHMMSSZ`），用于不可读 `vault.enc` 备份文件名。
 *
 * @param date - 时间对象
 * @returns 仅含字母与数字的 UTC 时间戳字符串
 * @throws {Error} 本函数不主动抛出异常
 */
function formatBackupTimestamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z");
}

/**
 * 安全校验单个目标路径是否位于 `activeRoot` 内且路径链无符号链接，并检查文件形态。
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
 * 对打开的 SQLite 数据库执行 `PRAGMA integrity_check` 与 `PRAGMA foreign_key_check`。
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
 * 以只读模式校验 SQLite 数据库存在性、魔数、schema 版本上限、`integrity_check` 与 `foreign_key_check`。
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
 * 探测 `secrets/vault.enc`（兼容 v2 钥匙串加密与 v1 历史 DPAPI/safeStorage 格式）在本机是否可解密；
 * 仅提取可用凭据引用的键名集合，绝不暴露任何凭据明文。
 *
 * @param vaultPath - `secrets/vault.enc` 绝对路径
 * @param keyStore - 本机主密钥存储
 * @param legacyEncryption - 可选 v1 历史解密器
 * @returns 凭据库存在性、可读性与可用引用键名集合
 * @throws {Error} 本函数不主动抛出异常
 */
function inspectSettingsVault(
  vaultPath: string,
  keyStore: DeviceMasterKeyStore,
  legacyEncryption?: LegacySettingsEncryption,
): VaultInspectionSummary {
  if (!fs.existsSync(vaultPath)) {
    return {
      present: false,
      readable: true,
      availableSecretRefs: new Set<string>(),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(vaultPath, "utf8"));
  } catch {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
    };
  }

  if (
    isPlainRecord(parsed) &&
    parsed.kind === LEGACY_VAULT_KIND &&
    parsed.version === LEGACY_VAULT_VERSION &&
    isPlainRecord(parsed.secrets)
  ) {
    const entries = Object.entries(parsed.secrets);
    if (entries.length === 0) {
      return {
        present: true,
        readable: true,
        availableSecretRefs: new Set<string>(),
      };
    }
    if (!legacyEncryption || !legacyEncryption.isEncryptionAvailable()) {
      return {
        present: true,
        readable: false,
        availableSecretRefs: new Set<string>(),
      };
    }

    const availableRefs = new Set<string>();
    try {
      for (const [ref, encodedValue] of entries) {
        if (
          typeof encodedValue !== "string" ||
          encodedValue.length === 0 ||
          !BASE64_PATTERN.test(encodedValue)
        ) {
          return {
            present: true,
            readable: false,
            availableSecretRefs: new Set<string>(),
          };
        }
        legacyEncryption.decryptString(Buffer.from(encodedValue, "base64"));
        availableRefs.add(ref);
      }
      return {
        present: true,
        readable: true,
        availableSecretRefs: availableRefs,
      };
    } catch {
      return {
        present: true,
        readable: false,
        availableSecretRefs: new Set<string>(),
      };
    }
  }

  try {
    const document = parseSettingsVault(parsed);
    const decrypted = decryptSettingsVault(document, keyStore);
    return {
      present: true,
      readable: true,
      availableSecretRefs: new Set<string>(Object.keys(decrypted)),
    };
  } catch {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
    };
  }
}

/**
 * 判断一条凭据引用是否已悬空或因 `vault.enc` 不可解密而失效。
 *
 * @param ref - 存储在设置中的引用值
 * @param vault - 当前 `vault.enc` 检测摘要
 * @returns 该引用是否已失效
 * @throws {Error} 本函数不主动抛出异常
 */
function isSecretReferenceBroken(
  ref: unknown,
  vault: VaultInspectionSummary,
): boolean {
  if (!vault.readable) {
    return true;
  }
  if (typeof ref !== "string" || ref.length === 0) {
    return true;
  }
  return !vault.availableSecretRefs.has(ref);
}

/**
 * 扫描 SQLite `settings` 表中所有失效或悬空的 `secretRef`、`apiKeyRef`、`usernameRef`、`passwordRef`，
 * 生成精准最小化清理计划，严格保留其余业务设置与非密钥结构。
 *
 * @param databasePath - SQLite 数据库绝对路径
 * @param vault - `vault.enc` 检测摘要
 * @returns 悬空引用统计与待清理变更计划
 * @throws {Error} 本函数不主动抛出异常
 */
function scanDanglingSettingsReferences(
  databasePath: string,
  vault: VaultInspectionSummary,
): DanglingReferencesPlan {
  const plan: DanglingReferencesPlan = {
    danglingCount: 0,
    categories: new Set<CrossDeviceCredentialCategory>(),
    flatKeysToDelete: [],
    updatedSettings: {},
  };

  let database: DatabaseAdapter.Database | null = null;
  try {
    database = new DatabaseAdapter(databasePath, { readOnly: true });
    const tableRow = database.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'",
    ) as { name?: string } | null;
    if (!tableRow) {
      return plan;
    }

    const rawEntries = new SettingsDB(database).rawEntries();
    const parsedByKey = new Map<string, unknown>();
    for (const entry of rawEntries) {
      if (SETTINGS_PRIVATE_KEYS.has(entry.key)) {
        continue;
      }
      try {
        parsedByKey.set(entry.key, JSON.parse(entry.value));
      } catch {
        // 跳过无法解析为 JSON 的历史自由字符串，保持非破坏性诊断。
      }
    }

    for (const field of FLAT_SECRET_FIELDS) {
      if (!parsedByKey.has(field)) {
        continue;
      }
      const value = parsedByKey.get(field);
      if (!isPlainRecord(value) || !("secretRef" in value)) {
        continue;
      }
      if (isSecretReferenceBroken(value.secretRef, vault)) {
        plan.danglingCount += 1;
        plan.flatKeysToDelete.push(field);
        const category = FLAT_FIELD_CATEGORY_MAP[field];
        if (category) {
          plan.categories.add(category);
        }
      }
    }

    for (const domain of AI_COLLECTION_DOMAINS) {
      const value = parsedByKey.get(domain);
      if (!Array.isArray(value)) {
        continue;
      }
      let domainMutated = false;
      const cleanedItems: unknown[] = [];
      for (const item of value) {
        if (!isPlainRecord(item) || !("apiKeyRef" in item)) {
          cleanedItems.push(item);
          continue;
        }
        if (isSecretReferenceBroken(item.apiKeyRef, vault)) {
          plan.danglingCount += 1;
          plan.categories.add("ai_provider_keys");
          const nextItem: Record<string, unknown> = { ...item };
          delete nextItem.apiKeyRef;
          cleanedItems.push(nextItem);
          domainMutated = true;
        } else {
          cleanedItems.push(item);
        }
      }
      if (domainMutated) {
        plan.updatedSettings[domain] = cleanedItems;
      }
    }

    for (const domain of CONNECTION_DOMAINS) {
      const value = parsedByKey.get(domain);
      if (!isPlainRecord(value)) {
        continue;
      }
      let domainMutated = false;
      const nextConnection: Record<string, unknown> = { ...value };
      for (const refField of CONNECTION_SECRET_REF_FIELDS) {
        if (!(refField in nextConnection)) {
          continue;
        }
        if (isSecretReferenceBroken(nextConnection[refField], vault)) {
          plan.danglingCount += 1;
          plan.categories.add(CONNECTION_DOMAIN_CATEGORY_MAP[domain]);
          delete nextConnection[refField];
          domainMutated = true;
        }
      }
      if (domainMutated) {
        plan.updatedSettings[domain] = nextConnection;
      }
    }

    return plan;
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
  const databasePath = path.join(activeRoot, "data", "prompthub.db");
  const vaultPath = path.join(activeRoot, "secrets", "vault.enc");
  const expectedRootIdentity = deriveStorageRootIdentity(activeRoot);
  const keyStore = options.masterKeyStore ?? createSettingsMasterKeyStore();

  const issues: CrossDeviceMigrationIssueCode[] = [];
  const blockers: CrossDeviceMigrationBlockerCode[] = [];
  const affectedRelativePaths: string[] = [];

  const pathChecks: Array<{ targetPath: string; kind: "file" | "directory" }> = [
    { targetPath: activeRoot, kind: "directory" },
    { targetPath: path.join(activeRoot, "data"), kind: "directory" },
    { targetPath: databasePath, kind: "file" },
    {
      targetPath: path.join(activeRoot, "data", LAYOUT_STATE_FILE_NAME),
      kind: "file",
    },
    {
      targetPath: getCanonicalStorageAuthorityPath(activeRoot),
      kind: "file",
    },
    { targetPath: path.join(activeRoot, "secrets"), kind: "directory" },
    { targetPath: vaultPath, kind: "file" },
  ];

  for (const check of pathChecks) {
    const result = inspectSafePath(activeRoot, check.targetPath, check.kind);
    if (!result.safe) {
      pushUnique(blockers, "UNSAFE_STORAGE_PATH");
    }
  }

  let database: DatabaseInspectionSummary = {
    healthy: false,
    schemaVersion: null,
    blocker: "UNSAFE_STORAGE_PATH",
  };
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
  let vault: VaultInspectionSummary = {
    present: false,
    readable: true,
    availableSecretRefs: new Set<string>(),
  };
  let danglingPlan: DanglingReferencesPlan = {
    danglingCount: 0,
    categories: new Set<CrossDeviceCredentialCategory>(),
    flatKeysToDelete: [],
    updatedSettings: {},
  };

  if (!blockers.includes("UNSAFE_STORAGE_PATH")) {
    database = inspectDatabaseHealth(databasePath);
    if (database.blocker !== null) {
      pushUnique(blockers, database.blocker);
    }

    layout = inspectLayoutState(activeRoot, expectedRootIdentity);
    if (layout.unsupportedOrInvalid) {
      pushUnique(blockers, "UNSUPPORTED_STORAGE_METADATA");
    } else if (layout.present && !layout.rootIdentityMatches) {
      pushUnique(issues, "LAYOUT_ROOT_IDENTITY_MISMATCH");
      pushUnique(affectedRelativePaths, RELATIVE_LAYOUT_STATE_PATH);
    }

    authority = inspectAuthorityState(activeRoot, expectedRootIdentity);
    if (authority.unsupportedOrInvalid) {
      pushUnique(blockers, "UNSUPPORTED_STORAGE_METADATA");
    } else if (authority.present && !authority.rootIdentityMatches) {
      pushUnique(issues, "AUTHORITY_ROOT_IDENTITY_MISMATCH");
      pushUnique(affectedRelativePaths, RELATIVE_AUTHORITY_STATE_PATH);
    }

    vault = inspectSettingsVault(vaultPath, keyStore, options.legacyEncryption);
    if (vault.present && !vault.readable) {
      pushUnique(issues, "VAULT_UNREADABLE");
      pushUnique(affectedRelativePaths, RELATIVE_VAULT_PATH);
    }

    if (database.healthy) {
      danglingPlan = scanDanglingSettingsReferences(databasePath, vault);
      if (danglingPlan.danglingCount > 0) {
        pushUnique(issues, "DANGLING_SECRET_REFERENCES");
        pushUnique(affectedRelativePaths, RELATIVE_DATABASE_PATH);
      }
    }
  }

  const detected = issues.length > 0;
  const canRepair = detected && blockers.length === 0;
  const credentialCategoriesToReenter = Array.from(
    danglingPlan.categories,
  ).sort();

  const diagnostic: CrossDeviceMigrationDiagnostic = {
    detected,
    canRepair,
    summaryCode: resolveSummaryCode(detected, blockers),
    issues,
    blockers,
    affectedRelativePaths,
    danglingReferenceCount: danglingPlan.danglingCount,
    credentialCategoriesToReenter,
    databaseHealthy: database.healthy,
    databaseSchemaVersion: database.schemaVersion,
    vaultPresent: vault.present,
    vaultReadable: vault.readable,
  };

  return {
    activeRoot,
    databasePath,
    vaultPath,
    layout,
    authority,
    vault,
    database,
    danglingPlan,
    diagnostic,
  };
}

/**
 * 原子写出空白 v2 本机凭据库文档（`payload: null`），不触碰 OS 钥匙串且可直接被新设备读取。
 *
 * @param activeRoot - 活跃根目录
 * @param vaultPath - `secrets/vault.enc` 绝对路径
 * @throws {Error} 当目录创建、落盘或原子重命名失败时抛出异常
 */
function writeEmptyLocalSettingsVault(
  activeRoot: string,
  vaultPath: string,
): void {
  const secretsDir = path.dirname(vaultPath);
  fs.mkdirSync(secretsDir, { recursive: true, mode: PRIVATE_DIR_MODE });

  const document: SettingsVaultDocument = {
    kind: LEGACY_VAULT_KIND,
    version: CURRENT_VAULT_VERSION,
    keyId: `settings:${deriveLocalResourceDeviceId(activeRoot)}`,
    payload: null,
  };

  const temporaryPath = `${vaultPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(temporaryPath, "wx", PRIVATE_FILE_MODE);
    fs.writeFileSync(descriptor, `${JSON.stringify(document, null, 2)}\n`, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    fs.renameSync(temporaryPath, vaultPath);
  } catch (error) {
    if (descriptor !== null) {
      fs.closeSync(descriptor);
    }
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

/**
 * 为不可解密的旧 `secrets/vault.enc` 分配同目录独占 `.bak` 文件名，严禁覆盖既有备份。
 *
 * @param secretsDir - `secrets/` 目录绝对路径
 * @param now - 当前时间戳
 * @returns 唯一备份文件名与绝对路径
 * @throws {Error} 本函数不主动抛出异常
 */
function allocateVaultBackupPath(
  secretsDir: string,
  now: Date,
): { fileName: string; fullPath: string } {
  const stamp = formatBackupTimestamp(now);
  const baseName = `vault.enc.unreadable-${stamp}.bak`;
  const basePath = path.join(secretsDir, baseName);
  if (!fs.existsSync(basePath)) {
    return { fileName: baseName, fullPath: basePath };
  }

  const suffix = crypto.randomBytes(RANDOM_SUFFIX_BYTES).toString("hex");
  const uniqueName = `vault.enc.unreadable-${stamp}-${suffix}.bak`;
  return {
    fileName: uniqueName,
    fullPath: path.join(secretsDir, uniqueName),
  };
}

/**
 * 生成安全阻塞码对应的可读错误信息（不含本机路径或敏感数据）。
 *
 * @param blocker - 安全阻塞护栏码
 * @returns 可读错误说明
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
  return "Another PromptHub process is currently holding the database; close other instances before repairing";
}

/**
 * 只读诊断当前数据目录是否存在跨机目录直搬引发的三道启动卡死故障
 *（`rootIdentity` 不匹配、不可解密 `vault.enc`、悬空 `secretRef`/`apiKeyRef`/`usernameRef`/`passwordRef`）。
 * 本函数严格只读，绝不修改任何文件或数据库记录。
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
 * 执行用户显式触发的跨机目录直搬受控自愈（安全、可逆、零业务数据丢失）：
 * 1. 先检查活跃客户端锁、数据库完整性（`integrity_check` + `foreign_key_check`）与 schema 版本上限；
 * 2. 若 `secrets/vault.enc` 无法解密，先原子改名备份为 `vault.enc.unreadable-<timestamp>.bak`，再初始化空白本机凭据库；
 * 3. 在 SQLite 单个事务内精准清理 `settings` 表中的悬空凭据引用，严格保留全部业务数据；
 * 4. 复核数据库完整性通过后，将 `.layout-state.json` 与 `.authority-state.json` 的 `rootIdentity` 合法重绑定至当前目录。
 *
 * @param options - 活跃目录、可选密钥存储与时间戳参数
 * @returns 脱敏修复结果摘要与修复后复诊状态
 * @throws {Error} 内部预期故障均收敛为结构化返回对象；仅在维护锁严重异常时可能抛出
 */
export function repairCrossDeviceMigration(
  options: RepairCrossDeviceMigrationOptions,
): CrossDeviceMigrationRepairResult {
  const activeRoot = path.resolve(options.activeRoot);
  const now = options.now ?? new Date();
  const operationId =
    options.operationId ?? `cross-device-repair-${crypto.randomUUID()}`;

  const preCheck = runInternalInspection(options);
  if (preCheck.diagnostic.blockers.length > 0) {
    const primaryBlocker = preCheck.diagnostic.blockers[0];
    return {
      success: false,
      repaired: false,
      needsRestart: false,
      clearedReferenceCount: 0,
      vaultBackedUp: false,
      vaultBackupFileName: null,
      reboundLayoutState: false,
      reboundAuthorityState: false,
      resolvedIssues: [],
      credentialCategoriesToReenter:
        preCheck.diagnostic.credentialCategoriesToReenter,
      diagnosticAfter: preCheck.diagnostic,
      errorCode: primaryBlocker,
      error: describeBlocker(primaryBlocker),
    };
  }

  if (!preCheck.diagnostic.detected) {
    return {
      success: true,
      repaired: false,
      needsRestart: false,
      clearedReferenceCount: 0,
      vaultBackedUp: false,
      vaultBackupFileName: null,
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
      return {
        success: false,
        repaired: false,
        needsRestart: false,
        clearedReferenceCount: 0,
        vaultBackedUp: false,
        vaultBackupFileName: null,
        reboundLayoutState: false,
        reboundAuthorityState: false,
        resolvedIssues: [],
        credentialCategoriesToReenter:
          preCheck.diagnostic.credentialCategoriesToReenter,
        diagnosticAfter: preCheck.diagnostic,
        errorCode: "DATABASE_IN_USE",
        error: describeBlocker("DATABASE_IN_USE"),
      };
    }
    throw error;
  }

  let vaultBackupFullPath: string | null = null;
  let vaultBackupFileName: string | null = null;
  let createdFreshVault = false;

  try {
    const leases = inspectDatabaseClientLeases(preCheck.databasePath);
    if (leases.livePids.length > 0 || leases.unknownEntries.length > 0) {
      return {
        success: false,
        repaired: false,
        needsRestart: false,
        clearedReferenceCount: 0,
        vaultBackedUp: false,
        vaultBackupFileName: null,
        reboundLayoutState: false,
        reboundAuthorityState: false,
        resolvedIssues: [],
        credentialCategoriesToReenter:
          preCheck.diagnostic.credentialCategoriesToReenter,
        errorCode: "DATABASE_IN_USE",
        error: describeBlocker("DATABASE_IN_USE"),
      };
    }

    const inspection = runInternalInspection(options);
    if (inspection.diagnostic.blockers.length > 0) {
      const primaryBlocker = inspection.diagnostic.blockers[0];
      return {
        success: false,
        repaired: false,
        needsRestart: false,
        clearedReferenceCount: 0,
        vaultBackedUp: false,
        vaultBackupFileName: null,
        reboundLayoutState: false,
        reboundAuthorityState: false,
        resolvedIssues: [],
        credentialCategoriesToReenter:
          inspection.diagnostic.credentialCategoriesToReenter,
        diagnosticAfter: inspection.diagnostic,
        errorCode: primaryBlocker,
        error: describeBlocker(primaryBlocker),
      };
    }

    if (!inspection.diagnostic.detected) {
      return {
        success: true,
        repaired: false,
        needsRestart: false,
        clearedReferenceCount: 0,
        vaultBackedUp: false,
        vaultBackupFileName: null,
        reboundLayoutState: false,
        reboundAuthorityState: false,
        resolvedIssues: [],
        credentialCategoriesToReenter: [],
        diagnosticAfter: inspection.diagnostic,
        errorCode: "NOTHING_TO_REPAIR",
      };
    }

    const resolvedIssues: CrossDeviceMigrationIssueCode[] = [];
    let vaultBackedUp = false;
    let clearedReferenceCount = 0;
    let reboundLayoutState = false;
    let reboundAuthorityState = false;

    // 步骤 1：若旧 secrets/vault.enc 无法解密，先原子改名保留 .bak 证据，再初始化空白本机凭据库。
    if (inspection.vault.present && !inspection.vault.readable) {
      const backupTarget = allocateVaultBackupPath(
        path.dirname(inspection.vaultPath),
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

    // 步骤 2：在 SQLite 单事务内精准清理悬空凭据引用，严格保留业务数据，并复核 integrity_check + foreign_key_check。
    if (inspection.danglingPlan.danglingCount > 0) {
      const database = new DatabaseAdapter(inspection.databasePath);
      try {
        database.pragma("foreign_keys = ON");
        const settingsDb = new SettingsDB(database);
        database.transaction(() => {
          if (inspection.danglingPlan.flatKeysToDelete.length > 0) {
            settingsDb.deleteKeys(inspection.danglingPlan.flatKeysToDelete);
          }
          if (Object.keys(inspection.danglingPlan.updatedSettings).length > 0) {
            settingsDb.set(inspection.danglingPlan.updatedSettings);
          }
        })();

        if (!verifySqliteIntegrityAndForeignKeys(database)) {
          throw new Error(
            "Database integrity verification failed after cleaning dangling secret references",
          );
        }
        clearedReferenceCount = inspection.danglingPlan.danglingCount;
        pushUnique(resolvedIssues, "DANGLING_SECRET_REFERENCES");
      } finally {
        database.close();
      }
    } else {
      // 未修改数据库时仍强制复核 integrity_check 与 foreign_key_check，通过后才允许重绑定 rootIdentity。
      const verifiedDatabase = inspectDatabaseHealth(inspection.databasePath);
      if (!verifiedDatabase.healthy) {
        throw new Error(
          "Database integrity verification failed before rebinding rootIdentity",
        );
      }
    }

    // 步骤 3：仅在数据库完整性校验通过后，将 .layout-state.json 与 .authority-state.json 合法重绑定至当前目录。
    if (inspection.layout.present && !inspection.layout.rootIdentityMatches) {
      writeRuntimeLayoutState(activeRoot, {
        layoutEpoch: inspection.layout.layoutEpoch ?? CURRENT_LAYOUT_EPOCH,
        lastVerifiedOperation: operationId,
        now,
      });
      reboundLayoutState = true;
      pushUnique(resolvedIssues, "LAYOUT_ROOT_IDENTITY_MISMATCH");
    }

    if (
      inspection.authority.present &&
      !inspection.authority.rootIdentityMatches &&
      inspection.authority.consistencyId !== null
    ) {
      writeCanonicalStorageAuthority(activeRoot, {
        consistencyId: inspection.authority.consistencyId,
        operationId,
        now,
      });
      reboundAuthorityState = true;
      pushUnique(resolvedIssues, "AUTHORITY_ROOT_IDENTITY_MISMATCH");
    }

    const diagnosticAfter = runInternalInspection(options).diagnostic;
    return {
      success: true,
      repaired: true,
      needsRestart: true,
      clearedReferenceCount,
      vaultBackedUp,
      vaultBackupFileName,
      reboundLayoutState,
      reboundAuthorityState,
      resolvedIssues,
      credentialCategoriesToReenter:
        inspection.diagnostic.credentialCategoriesToReenter,
      diagnosticAfter,
    };
  } catch (error) {
    // 若数据库事务或后续步骤失败，自动将已改名备份的旧 vault.enc 还原，保持可逆。
    if (vaultBackupFullPath !== null && fs.existsSync(vaultBackupFullPath)) {
      try {
        if (createdFreshVault) {
          fs.rmSync(preCheck.vaultPath, { force: true });
        }
        fs.renameSync(vaultBackupFullPath, preCheck.vaultPath);
      } catch {
        // 保留原始异常，不掩盖根因。
      }
    }

    let message = "Cross-device migration repair failed";
    if (error instanceof Error && error.message.length > 0) {
      message = error.message;
    }

    return {
      success: false,
      repaired: false,
      needsRestart: false,
      clearedReferenceCount: 0,
      vaultBackedUp: false,
      vaultBackupFileName: null,
      reboundLayoutState: false,
      reboundAuthorityState: false,
      resolvedIssues: [],
      credentialCategoriesToReenter:
        preCheck.diagnostic.credentialCategoriesToReenter,
      errorCode: "REPAIR_FAILED",
      error: message,
    };
  } finally {
    maintenance.release();
  }
}
