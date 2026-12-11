import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { DatabaseAdapter, McpDB, SettingsDB } from "@prompthub/db";
import type {
  CrossDeviceCredentialCategory,
  CrossDeviceMigrationBlockerCode,
} from "@prompthub/shared/types/cross-device-migration";
import type {
  McpSecretReferences,
  McpStoredSecret,
} from "@prompthub/shared/types/mcp-storage";

import type { DeviceMasterKeyStore } from "./device-keyring";
import {
  decryptMcpSecret,
  type McpMasterKeyStore,
} from "./mcp-credentials";
import { mcpHistoryPath } from "./mcp-history-files";
import {
  computeMcpSemanticDigest,
  MCP_RESOURCE_MAX_DOCUMENT_BYTES,
  parseMcpVersionDocument,
  type McpServerVersionResourceDocument,
} from "./mcp-resource-schema";
import type { LegacySettingsEncryption } from "./migrations/settings-sqlite-v1";
import { FLAT_SECRET_FIELDS } from "./renderer-persistence-policy";
import { assertStoragePathComponentsSafe } from "./runtime-storage-context";
import { SETTINGS_PRIVATE_KEYS } from "./settings-storage";
import {
  decryptSettingsVault,
  parseSettingsVault,
  type SettingsVaultDocument,
} from "./settings-vault";
import { deriveLocalResourceDeviceId } from "./storage-root-identity";

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/u;
const LEGACY_VAULT_KIND = "prompthub-device-secret-vault";
const LEGACY_VAULT_VERSION = 1;
const CURRENT_VAULT_VERSION = 2;
const AGENT_SECRETS_SUPPORTED_VERSION = 1;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const RANDOM_SUFFIX_BYTES = 4;

const AI_COLLECTION_DOMAINS = ["aiProviders", "aiModels"] as const;
const CONNECTION_DOMAINS = ["networkProxy", "sync"] as const;
const CONNECTION_SECRET_REF_FIELDS = ["usernameRef", "passwordRef"] as const;
const MCP_HISTORY_DIR_NAME = "mcp";
const DATA_DIR_NAME = "data";
const JSON_INDENT_SPACES = 2;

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
  gitlabToken: "gitlab_token",
};

const CONNECTION_DOMAIN_CATEGORY_MAP: Readonly<
  Record<(typeof CONNECTION_DOMAINS)[number], CrossDeviceCredentialCategory>
> = {
  networkProxy: "network_proxy",
  sync: "sync_connection",
};

/** 单个凭据文件（`vault.enc` 或 `agent-secrets.json`）只读检测结果。 */
export interface SecretFileInspection {
  present: boolean;
  readable: boolean;
  availableSecretRefs: Set<string>;
  blocker: CrossDeviceMigrationBlockerCode | null;
}

/** SQLite `settings` 表悬空引用扫描结果与清理计划。 */
export interface SettingsDanglingPlan {
  danglingCount: number;
  categories: Set<CrossDeviceCredentialCategory>;
  flatKeysToDelete: string[];
  updatedSettings: Record<string, unknown>;
  schemaCorrupt: boolean;
}

/** SQLite MCP 加密凭据检测与清理计划。 */
export interface McpSecretsInspectionPlan {
  brokenRefs: Set<string>;
  brokenCount: number;
  shouldRebindDeviceState: boolean;
  blocker: CrossDeviceMigrationBlockerCode | null;
  schemaCorrupt: boolean;
}

/** SQLite Agent Provider 失效凭据引用检测与清理计划。 */
export interface AgentProfilesDanglingPlan {
  profileIdsToClear: string[];
  danglingCount: number;
  schemaCorrupt: boolean;
}

/** 磁盘文件原始字节快照（用于整次修复失败时逐字节精确回滚）。 */
export interface FileBytesSnapshot {
  targetPath: string;
  existed: boolean;
  bytes: Buffer | null;
}

/**
 * 判断值是否为非数组普通对象。
 *
 * @param value - 待检测值
 * @returns 是否为键值对记录对象
 * @throws {Error} 本函数不主动抛出异常
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 判断捕获的异常是否为文件系统缺失错误（`ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 是否为 `ENOENT`
 * @throws {Error} 本函数不主动抛出异常
 */
function isNotFoundErrno(error: unknown): boolean {
  return isPlainRecord(error) && "code" in error && error.code === "ENOENT";
}

/**
 * 格式化 UTC 紧凑时间戳（`YYYYMMDDTHHMMSSZ`），用于不可读凭据备份文件名。
 *
 * @param date - 时间对象
 * @returns 仅含字母与数字的 UTC 时间戳字符串
 * @throws {Error} 本函数不主动抛出异常
 */
export function formatUnreadableBackupTimestamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/gu, "")
    .replace(/\.\d{3}Z$/u, "Z");
}

/**
 * 为不可解密的凭据文件分配同目录独占 `.bak` 文件名，严禁覆盖既有备份。
 *
 * @param directory - 目标目录绝对路径
 * @param baseFileName - 原始文件名（如 `vault.enc` 或 `agent-secrets.json`）
 * @param now - 当前时间戳
 * @returns 唯一备份文件名与绝对路径
 * @throws {Error} 本函数不主动抛出异常
 */
export function allocateUnreadableBackupPath(
  directory: string,
  baseFileName: string,
  now: Date,
): { fileName: string; fullPath: string } {
  const stamp = formatUnreadableBackupTimestamp(now);
  const candidateName = `${baseFileName}.unreadable-${stamp}.bak`;
  const candidatePath = path.join(directory, candidateName);
  if (!fs.existsSync(candidatePath)) {
    return { fileName: candidateName, fullPath: candidatePath };
  }

  const suffix = crypto.randomBytes(RANDOM_SUFFIX_BYTES).toString("hex");
  const uniqueName = `${baseFileName}.unreadable-${stamp}-${suffix}.bak`;
  return {
    fileName: uniqueName,
    fullPath: path.join(directory, uniqueName),
  };
}

/**
 * 读取指定文件的原始字节快照（用于全原子回滚）。
 *
 * @param targetPath - 文件绝对路径
 * @returns 包含是否存在与原始字节的快照对象
 * @throws {Error} 当存在文件但读取失败时抛出异常
 */
export function captureFileBytesSnapshot(targetPath: string): FileBytesSnapshot {
  if (!fs.existsSync(targetPath)) {
    return {
      targetPath,
      existed: false,
      bytes: null,
    };
  }
  return {
    targetPath,
    existed: true,
    bytes: fs.readFileSync(targetPath),
  };
}

/**
 * 原子写入字节内容到目标路径（临时文件 + `fsync` + `rename`）。
 *
 * @param targetPath - 目标文件绝对路径
 * @param bytes - 待写入原始字节
 * @throws {Error} 写入或重命名失败时抛出异常并清理临时文件
 */
export function writeFileBytesAtomically(
  targetPath: string,
  bytes: Buffer,
): void {
  fs.mkdirSync(path.dirname(targetPath), {
    recursive: true,
    mode: PRIVATE_DIR_MODE,
  });
  const temporaryPath = `${targetPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(temporaryPath, "wx", PRIVATE_FILE_MODE);
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = null;
    fs.renameSync(temporaryPath, targetPath);
  } catch (error) {
    if (descriptor !== null) {
      fs.closeSync(descriptor);
    }
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

/**
 * 将磁盘文件恢复至修复前的原始字节快照状态。
 *
 * @param snapshot - 修复前保存的文件快照
 * @throws {Error} 恢复写入失败时抛出异常
 */
export function restoreFileBytesSnapshot(snapshot: FileBytesSnapshot): void {
  if (snapshot.existed && snapshot.bytes !== null) {
    writeFileBytesAtomically(snapshot.targetPath, snapshot.bytes);
    return;
  }
  if (fs.existsSync(snapshot.targetPath)) {
    fs.rmSync(snapshot.targetPath, { force: true });
  }
}

/**
 * 原子写出空白 v2 本机 `secrets/vault.enc` 文档（`payload: null`），不触碰 OS 钥匙串。
 *
 * @param activeRoot - 活跃根目录
 * @param vaultPath - `secrets/vault.enc` 绝对路径
 * @throws {Error} 落盘或原子重命名失败时抛出异常
 */
export function writeEmptyLocalSettingsVault(
  activeRoot: string,
  vaultPath: string,
): void {
  const document: SettingsVaultDocument = {
    kind: LEGACY_VAULT_KIND,
    version: CURRENT_VAULT_VERSION,
    keyId: `settings:${deriveLocalResourceDeviceId(activeRoot)}`,
    payload: null,
  };
  writeFileBytesAtomically(
    vaultPath,
    Buffer.from(`${JSON.stringify(document, null, 2)}\n`, "utf8"),
  );
}

/**
 * 原子写出空白 v1 本机 `agent-secrets.json` 文档。
 *
 * @param agentSecretsPath - `agent-secrets.json` 绝对路径
 * @throws {Error} 落盘或原子重命名失败时抛出异常
 */
export function writeEmptyLocalAgentSecrets(agentSecretsPath: string): void {
  const payload = {
    version: AGENT_SECRETS_SUPPORTED_VERSION,
    secrets: {},
  };
  writeFileBytesAtomically(
    agentSecretsPath,
    Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8"),
  );
}

/**
 * 只读探测 `secrets/vault.enc`，严格区分：
 * - 文件系统读权限或 I/O 失败（`EACCES`/`EPERM`/`EBUSY`/`EISDIR` 等，除 `ENOENT` 外）→ 阻断 `SECRET_FILE_UNREADABLE`；
 * - 未知更高版本（`version > 2`）→ 阻断 `UNSUPPORTED_VAULT_VERSION`；
 * - 钥匙串暂时拒绝访问 / `safeStorage` 不可用 → 阻断 `ENCRYPTION_UNAVAILABLE`；
 * - 钥匙串可用但缺源机 `keyId` 或 AES-GCM / DPAPI 解密失败 → 真实跨机不可解（`readable: false, blocker: null`）。
 *
 * @param vaultPath - `secrets/vault.enc` 绝对路径
 * @param keyStore - 本机主密钥存储
 * @param legacyEncryption - 可选旧版 v1 解密器
 * @returns 凭据库存在性、可读性、可用引用键名集合与可选安全阻断码
 * @throws {Error} 本函数不主动抛出异常
 */
export function inspectSettingsVaultStrict(
  vaultPath: string,
  keyStore: DeviceMasterKeyStore,
  legacyEncryption?: LegacySettingsEncryption,
): SecretFileInspection {
  let rawText: string;
  try {
    rawText = fs.readFileSync(vaultPath, "utf8");
  } catch (error) {
    if (isNotFoundErrno(error)) {
      return {
        present: false,
        readable: true,
        availableSecretRefs: new Set<string>(),
        blocker: null,
      };
    }
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: "SECRET_FILE_UNREADABLE",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: null,
    };
  }

  if (
    isPlainRecord(parsed) &&
    parsed.kind === LEGACY_VAULT_KIND &&
    typeof parsed.version === "number" &&
    parsed.version > CURRENT_VAULT_VERSION
  ) {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: "UNSUPPORTED_VAULT_VERSION",
    };
  }

  // 旧版 v1（Electron safeStorage / Windows DPAPI）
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
        blocker: null,
      };
    }

    let encryptionAvailable = false;
    try {
      encryptionAvailable = Boolean(
        legacyEncryption && legacyEncryption.isEncryptionAvailable(),
      );
    } catch {
      encryptionAvailable = false;
    }

    if (!encryptionAvailable || !legacyEncryption) {
      return {
        present: true,
        readable: false,
        availableSecretRefs: new Set<string>(),
        blocker: "ENCRYPTION_UNAVAILABLE",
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
            blocker: null,
          };
        }
        legacyEncryption.decryptString(Buffer.from(encodedValue, "base64"));
        availableRefs.add(ref);
      }
      return {
        present: true,
        readable: true,
        availableSecretRefs: availableRefs,
        blocker: null,
      };
    } catch {
      return {
        present: true,
        readable: false,
        availableSecretRefs: new Set<string>(),
        blocker: null,
      };
    }
  }

  // 当前 v2（OS 钥匙串主密钥 + AES-256-GCM）
  let document: SettingsVaultDocument;
  try {
    document = parseSettingsVault(parsed);
  } catch {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: null,
    };
  }

  if (document.payload === null) {
    return {
      present: true,
      readable: true,
      availableSecretRefs: new Set<string>(),
      blocker: null,
    };
  }

  let keyBytes: Buffer | null;
  try {
    keyBytes = keyStore.read(document.keyId);
  } catch {
    // 钥匙串抛出访问/锁定异常属于本机加密后端暂时不可用，严禁误判跨机清空用户凭据。
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: "ENCRYPTION_UNAVAILABLE",
    };
  }

  if (keyBytes === null) {
    // 钥匙串正常可用但缺少源机 keyId -> 典型跨机目录直搬。
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: null,
    };
  }

  try {
    const decrypted = decryptSettingsVault(document, {
      read: () => keyBytes,
      write: () => undefined,
    });
    return {
      present: true,
      readable: true,
      availableSecretRefs: new Set<string>(Object.keys(decrypted)),
      blocker: null,
    };
  } catch {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: null,
    };
  }
}

/**
 * 只读探测 `<activeRoot>/agent-secrets.json`，严格区分文件读权限/I/O 错误、未知更高版本、安全存储不可用与真实跨机不可解密。
 *
 * @param agentSecretsPath - `agent-secrets.json` 绝对路径
 * @param encryption - 本机 `safeStorage` 解密器
 * @returns 存在性、可读性、可用引用集合与可选安全阻断码
 * @throws {Error} 本函数不主动抛出异常
 */
export function inspectAgentSecretsFileStrict(
  agentSecretsPath: string,
  encryption?: LegacySettingsEncryption,
): SecretFileInspection {
  let rawText: string;
  try {
    rawText = fs.readFileSync(agentSecretsPath, "utf8");
  } catch (error) {
    if (isNotFoundErrno(error)) {
      return {
        present: false,
        readable: true,
        availableSecretRefs: new Set<string>(),
        blocker: null,
      };
    }
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: "SECRET_FILE_UNREADABLE",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: null,
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: null,
    };
  }

  if (
    typeof parsed.version === "number" &&
    parsed.version > AGENT_SECRETS_SUPPORTED_VERSION
  ) {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: "UNSUPPORTED_VAULT_VERSION",
    };
  }

  if (
    parsed.version !== AGENT_SECRETS_SUPPORTED_VERSION ||
    !isPlainRecord(parsed.secrets)
  ) {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: null,
    };
  }

  const entries = Object.entries(parsed.secrets);
  if (entries.length === 0) {
    return {
      present: true,
      readable: true,
      availableSecretRefs: new Set<string>(),
      blocker: null,
    };
  }

  let encryptionAvailable = false;
  try {
    encryptionAvailable = Boolean(
      encryption && encryption.isEncryptionAvailable(),
    );
  } catch {
    encryptionAvailable = false;
  }

  if (!encryptionAvailable || !encryption) {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: "ENCRYPTION_UNAVAILABLE",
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
          blocker: null,
        };
      }
      const decrypted = encryption.decryptString(
        Buffer.from(encodedValue, "base64"),
      );
      if (typeof decrypted !== "string" || decrypted.length === 0) {
        return {
          present: true,
          readable: false,
          availableSecretRefs: new Set<string>(),
          blocker: null,
        };
      }
      availableRefs.add(ref);
    }
    return {
      present: true,
      readable: true,
      availableSecretRefs: availableRefs,
      blocker: null,
    };
  } catch {
    return {
      present: true,
      readable: false,
      availableSecretRefs: new Set<string>(),
      blocker: null,
    };
  }
}

/**
 * 判断一条设置凭据引用是否悬空或因 `vault.enc` 不可解密而失效。
 *
 * @param ref - 存储的引用字符串
 * @param vault - `vault.enc` 检测摘要
 * @returns 该引用是否已失效
 * @throws {Error} 本函数不主动抛出异常
 */
function isSettingSecretBroken(
  ref: unknown,
  vault: SecretFileInspection,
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
 * 安全扫描 SQLite `settings` 表中的悬空凭据引用；若遇缺列或 SQL 结构异常，收敛为 `schemaCorrupt: true` 而绝不抛未捕获异常。
 *
 * @param database - 只读 SQLite 连接
 * @param vault - `vault.enc` 检测摘要
 * @returns 悬空引用清理计划或结构损坏标记
 * @throws {Error} 本函数不主动抛出异常
 */
export function scanSettingsDanglingReferences(
  database: DatabaseAdapter.Database,
  vault: SecretFileInspection,
): SettingsDanglingPlan {
  const plan: SettingsDanglingPlan = {
    danglingCount: 0,
    categories: new Set<CrossDeviceCredentialCategory>(),
    flatKeysToDelete: [],
    updatedSettings: {},
    schemaCorrupt: false,
  };

  try {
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
        // 跳过历史非 JSON 自由字符串，避免破坏非密钥数据。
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
      if (isSettingSecretBroken(value.secretRef, vault)) {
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
        if (isSettingSecretBroken(item.apiKeyRef, vault)) {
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
        if (isSettingSecretBroken(nextConnection[refField], vault)) {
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
  } catch {
    return {
      ...plan,
      schemaCorrupt: true,
    };
  }
}

/**
 * 检查 SQLite 中指定的多个表是否全部存在。
 *
 * @param database - SQLite 连接
 * @param tableNames - 表名数组
 * @returns 是否全部存在
 * @throws {Error} 仅底层查询失败时向上抛出
 */
function hasTables(
  database: DatabaseAdapter.Database,
  tableNames: readonly string[],
): boolean {
  for (const name of tableNames) {
    const row = database.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      name,
    ) as { name?: string } | null;
    if (!row) {
      return false;
    }
  }
  return true;
}

/**
 * 只读读取并严格校验单个 SQLite 已登记的 MCP 历史版本磁盘文件（路径安全、常规文件、体积上限、SHA-256 与版本文档元数据）。
 *
 * @param activeRoot - 活跃数据根目录
 * @param mcpHistoryRoot - MCP 历史目录（`<activeRoot>/data/mcp`）
 * @param serverId - MCP 服务 ID
 * @param version - MCP 历史版本号
 * @param contentPath - 历史文件相对路径
 * @param expectedContentSha256 - SQLite 记录的原历史文件 SHA-256
 * @returns 原字节快照与解析校验后的版本文档
 * @throws {Error} 当文件缺失、路径含软链、校验和不匹配或文档损坏时抛出异常
 */
function readAndValidateMcpHistoricalFile(
  activeRoot: string,
  mcpHistoryRoot: string,
  serverId: string,
  version: number,
  contentPath: string,
  expectedContentSha256: string,
): {
  historyFilePath: string;
  snapshot: FileBytesSnapshot;
  document: McpServerVersionResourceDocument;
} {
  const historyFilePath = mcpHistoryPath(contentPath, mcpHistoryRoot);
  assertStoragePathComponentsSafe(activeRoot, historyFilePath);

  const fileStat = fs.lstatSync(historyFilePath);
  if (
    fileStat.isSymbolicLink() ||
    !fileStat.isFile() ||
    fileStat.size > MCP_RESOURCE_MAX_DOCUMENT_BYTES
  ) {
    throw new Error("MCP historical content size or file type is invalid");
  }

  const snapshot = captureFileBytesSnapshot(historyFilePath);
  if (snapshot.bytes === null) {
    throw new Error("MCP historical content snapshot is missing");
  }

  const currentSha256 = crypto
    .createHash("sha256")
    .update(snapshot.bytes)
    .digest("hex");
  if (currentSha256 !== expectedContentSha256) {
    throw new Error("MCP historical content integrity check failed");
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(snapshot.bytes.toString("utf8"));
  } catch {
    throw new Error("MCP historical content JSON is invalid");
  }
  if (!isPlainRecord(parsedRaw)) {
    throw new Error("MCP historical content is invalid");
  }

  const document = parseMcpVersionDocument(parsedRaw);
  if (document.server.id !== serverId || document.version !== version) {
    throw new Error("MCP historical content does not match SQLite metadata");
  }

  return {
    historyFilePath,
    snapshot,
    document,
  };
}

/**
 * 只读扫描 SQLite MCP 加密凭据表（`mcp_secrets` / `mcp_version_secrets`），
 * 区分钥匙串暂时不可用（`ENCRYPTION_UNAVAILABLE`）、受影响历史文件缺失或损坏（`MCP_HISTORY_INCOMPLETE`）
 * 与真实跨机不可解密/缺失凭据引用。
 *
 * @param database - 只读 SQLite 连接
 * @param activeRoot - 活跃数据根目录
 * @param mcpKeyStore - MCP 主密钥存储
 * @returns MCP 失效凭据清单与可选阻断码
 * @throws {Error} 本函数不主动抛出异常
 */
export function scanMcpUnreadableSecrets(
  database: DatabaseAdapter.Database,
  activeRoot: string,
  mcpKeyStore: McpMasterKeyStore,
): McpSecretsInspectionPlan {
  const brokenRefs = new Set<string>();
  try {
    if (
      !hasTables(database, [
        "mcp_storage_state",
        "mcp_servers",
        "mcp_versions",
        "mcp_version_secrets",
        "mcp_secrets",
      ])
    ) {
      return {
        brokenRefs,
        brokenCount: 0,
        shouldRebindDeviceState: false,
        blocker: null,
        schemaCorrupt: false,
      };
    }

    const refRows = database.all(
      "SELECT DISTINCT secret_ref FROM mcp_version_secrets",
    ) as Array<{ secret_ref: string }>;
    const secretRows = database.all(
      "SELECT ref, server_id, availability, key_id, iv, ciphertext, auth_tag FROM mcp_secrets",
    ) as Array<{
      ref: string;
      server_id: string;
      availability: "available" | "unavailable";
      key_id: string | null;
      iv: string | null;
      ciphertext: string | null;
      auth_tag: string | null;
    }>;

    const secretMap = new Map<string, (typeof secretRows)[number]>();
    for (const row of secretRows) {
      secretMap.set(row.ref, row);
    }

    const keyCache = new Map<string, Buffer | null>();
    const readKeyStrict = (
      keyId: string,
    ): { ok: true; key: Buffer | null } | { ok: false } => {
      if (keyCache.has(keyId)) {
        return { ok: true, key: keyCache.get(keyId) ?? null };
      }
      try {
        const key = mcpKeyStore.read(keyId);
        keyCache.set(keyId, key);
        return { ok: true, key };
      } catch {
        return { ok: false };
      }
    };

    const allRefsToCheck = new Set<string>();
    for (const row of refRows) {
      allRefsToCheck.add(row.secret_ref);
    }
    for (const row of secretRows) {
      allRefsToCheck.add(row.ref);
    }

    for (const ref of allRefsToCheck) {
      const record = secretMap.get(ref);
      if (!record) {
        brokenRefs.add(ref);
        continue;
      }
      if (record.availability !== "available") {
        brokenRefs.add(ref);
        continue;
      }
      if (
        typeof record.key_id !== "string" ||
        typeof record.iv !== "string" ||
        typeof record.ciphertext !== "string" ||
        typeof record.auth_tag !== "string"
      ) {
        brokenRefs.add(ref);
        continue;
      }

      const keyLookup = readKeyStrict(record.key_id);
      if (!keyLookup.ok) {
        return {
          brokenRefs: new Set<string>(),
          brokenCount: 0,
          shouldRebindDeviceState: false,
          blocker: "ENCRYPTION_UNAVAILABLE",
          schemaCorrupt: false,
        };
      }
      if (keyLookup.key === null) {
        brokenRefs.add(ref);
        continue;
      }

      const stored: McpStoredSecret = {
        ref: record.ref,
        serverId: record.server_id,
        availability: "available",
        keyId: record.key_id,
        iv: record.iv,
        ciphertext: record.ciphertext,
        authTag: record.auth_tag,
      };
      try {
        const cachedKey = keyLookup.key;
        decryptMcpSecret(stored, {
          read: () => cachedKey,
          write: () => undefined,
        });
      } catch {
        brokenRefs.add(ref);
      }
    }

    if (brokenRefs.size > 0) {
      const mcpHistoryRoot = path.join(
        activeRoot,
        DATA_DIR_NAME,
        MCP_HISTORY_DIR_NAME,
      );
      const lookupAffectedStmt = database.prepare(
        `SELECT DISTINCT v.server_id, v.version, v.content_path, v.content_sha256
         FROM mcp_version_secrets s
         INNER JOIN mcp_versions v
           ON v.server_id = s.server_id AND v.version = s.version
         WHERE s.secret_ref = ?`,
      );
      const checkedVersions = new Set<string>();
      for (const ref of brokenRefs) {
        const versionRows = lookupAffectedStmt.all(ref) as Array<{
          server_id: string;
          version: number;
          content_path: string;
          content_sha256: string;
        }>;
        for (const row of versionRows) {
          const key = `${row.server_id}#${row.version}`;
          if (checkedVersions.has(key)) {
            continue;
          }
          checkedVersions.add(key);
          try {
            readAndValidateMcpHistoricalFile(
              activeRoot,
              mcpHistoryRoot,
              row.server_id,
              row.version,
              row.content_path,
              row.content_sha256,
            );
          } catch {
            return {
              brokenRefs: new Set<string>(),
              brokenCount: 0,
              shouldRebindDeviceState: false,
              blocker: "MCP_HISTORY_INCOMPLETE",
              schemaCorrupt: false,
            };
          }
        }
      }
    }

    return {
      brokenRefs,
      brokenCount: brokenRefs.size,
      shouldRebindDeviceState: brokenRefs.size > 0,
      blocker: null,
      schemaCorrupt: false,
    };
  } catch {
    return {
      brokenRefs: new Set<string>(),
      brokenCount: 0,
      shouldRebindDeviceState: false,
      blocker: null,
      schemaCorrupt: true,
    };
  }
}

/**
 * 严格同步重写单个受影响的 MCP 历史版本磁盘文件（先快照原字节纳入回滚），并返回最新 `semanticDigest` 与 `contentSha256`。
 * 若已登记的磁盘历史文件缺失、不可读或校验失败，严格 fail-closed 抛出异常触发完整回滚，绝不用当前版本覆盖旧版本摘要。
 *
 * @param activeRoot - 活跃数据根目录
 * @param mcpHistoryRoot - MCP 历史目录（`<activeRoot>/data/mcp`）
 * @param serverId - MCP 服务 ID
 * @param version - MCP 历史版本号
 * @param contentPath - 历史文件相对路径
 * @param expectedContentSha256 - SQLite 记录的原历史文件 SHA-256
 * @param remainingSecretReferences - 清理失效引用后的剩余凭据引用
 * @param rollbackSnapshots - 回滚快照收集列表（写前推入原字节快照）
 * @param injectFailure - 可选故障注入回调（供原子回滚测试使用）
 * @returns 同步后的摘要与文件哈希
 * @throws {Error} 文件缺失、路径不安全、历史文件损坏或写入失败时抛出异常触发外层回滚
 */
function syncMcpHistoricalFileWithSnapshot(
  activeRoot: string,
  mcpHistoryRoot: string,
  serverId: string,
  version: number,
  contentPath: string,
  expectedContentSha256: string,
  remainingSecretReferences: McpSecretReferences,
  rollbackSnapshots: FileBytesSnapshot[],
  injectFailure?: (stage: "mcp-history-sync") => void,
): { semanticDigest: string; contentSha256: string } {
  if (injectFailure) {
    injectFailure("mcp-history-sync");
  }

  const { historyFilePath, snapshot, document: existingDocument } =
    readAndValidateMcpHistoricalFile(
      activeRoot,
      mcpHistoryRoot,
      serverId,
      version,
      contentPath,
      expectedContentSha256,
    );

  const nextDigest = computeMcpSemanticDigest(
    existingDocument.server,
    remainingSecretReferences,
  );
  const nextDocument: McpServerVersionResourceDocument = {
    ...existingDocument,
    semanticDigest: nextDigest,
    secretReferences: remainingSecretReferences,
  };
  const nextContent = `${JSON.stringify(nextDocument, null, JSON_INDENT_SPACES)}\n`;
  const nextBytes = Buffer.from(nextContent, "utf8");
  if (nextBytes.length > MCP_RESOURCE_MAX_DOCUMENT_BYTES) {
    throw new Error("MCP historical content exceeds size limit");
  }
  const nextSha256 = crypto.createHash("sha256").update(nextBytes).digest("hex");

  rollbackSnapshots.push(snapshot);
  writeFileBytesAtomically(historyFilePath, nextBytes);

  return {
    semanticDigest: nextDigest,
    contentSha256: nextSha256,
  };
}

/**
 * 在 SQLite 事务内清理 MCP 失效凭据与悬空 `mcp_version_secrets` 引用，
 * 同步更新受影响 `mcp_versions` 对应的磁盘历史版本文件、`semantic_digest` 与 `content_sha256`（写前快照纳入全原子回滚），
 * 并重绑定 `mcp_storage_state` 到当前设备，严格保留全部 MCP 服务配置结构、非密钥字段与目标绑定。
 *
 * @param database - 已开启事务的可写 SQLite 连接
 * @param activeRoot - 活跃数据根目录
 * @param plan - MCP 失效凭据清理计划
 * @param rollbackSnapshots - 回滚快照收集数组（所有被改写的历史文件原字节均提前登记）
 * @param injectFailure - 可选故障注入回调
 * @returns 实际清理的失效凭据引用条数
 * @throws {Error} 清理、历史文件同步或摘要重算失败时抛出异常以触发外层 SQLite 事务与文件回滚
 */
export function applyMcpSecretCleanupInTransaction(
  database: DatabaseAdapter.Database,
  activeRoot: string,
  plan: McpSecretsInspectionPlan,
  rollbackSnapshots: FileBytesSnapshot[],
  injectFailure?: (stage: "mcp-history-sync") => void,
): number {
  if (plan.brokenCount === 0) {
    return 0;
  }

  const brokenList = Array.from(plan.brokenRefs);
  const affectedVersions = new Map<string, Set<number>>();
  const lookupVersionStmt = database.prepare(
    "SELECT server_id, version FROM mcp_version_secrets WHERE secret_ref = ?",
  );
  const deleteVersionRefStmt = database.prepare(
    "DELETE FROM mcp_version_secrets WHERE secret_ref = ?",
  );
  const deleteSecretStmt = database.prepare(
    "DELETE FROM mcp_secrets WHERE ref = ?",
  );

  for (const ref of brokenList) {
    const rows = lookupVersionStmt.all(ref) as Array<{
      server_id: string;
      version: number;
    }>;
    for (const row of rows) {
      let versionSet = affectedVersions.get(row.server_id);
      if (!versionSet) {
        versionSet = new Set<number>();
        affectedVersions.set(row.server_id, versionSet);
      }
      versionSet.add(row.version);
    }
    deleteVersionRefStmt.run(ref);
    deleteSecretStmt.run(ref);
  }

  const mcpDb = new McpDB(database);
  mcpDb.pruneSecrets();

  const mcpHistoryRoot = path.join(
    activeRoot,
    DATA_DIR_NAME,
    MCP_HISTORY_DIR_NAME,
  );
  const updateVersionStmt = database.prepare(
    "UPDATE mcp_versions SET semantic_digest = ?, content_sha256 = ? WHERE server_id = ? AND version = ?",
  );

  for (const [serverId, versionSet] of affectedVersions) {
    for (const version of versionSet) {
      const versionMeta = mcpDb.version(serverId, version);
      if (!versionMeta) {
        throw new Error("MCP version metadata row is missing during repair");
      }

      const syncedFile = syncMcpHistoricalFileWithSnapshot(
        activeRoot,
        mcpHistoryRoot,
        serverId,
        version,
        versionMeta.contentPath,
        versionMeta.contentSha256,
        versionMeta.secretReferences,
        rollbackSnapshots,
        injectFailure,
      );

      updateVersionStmt.run(
        syncedFile.semanticDigest,
        syncedFile.contentSha256,
        serverId,
        version,
      );
    }
  }

  if (plan.shouldRebindDeviceState) {
    const currentState = mcpDb.state();
    if (currentState) {
      const nextDeviceId = deriveLocalResourceDeviceId(activeRoot);
      mcpDb.putState({
        ...currentState,
        deviceId: nextDeviceId,
        keyId: `mcp:${nextDeviceId}`,
      });
    }
  }

  return brokenList.length;
}

/**
 * 只读扫描 SQLite `agent_provider_profiles` 表中指向失效/缺失 `agent-secrets.json` 条目的 `secret_ref`。
 *
 * @param database - 只读 SQLite 连接
 * @param agentSecrets - `agent-secrets.json` 检测摘要
 * @returns 需清理 `secret_ref` 的 Agent Provider ID 列表
 * @throws {Error} 本函数不主动抛出异常
 */
export function scanAgentProfilesDanglingReferences(
  database: DatabaseAdapter.Database,
  agentSecrets: SecretFileInspection,
): AgentProfilesDanglingPlan {
  const profileIdsToClear: string[] = [];
  try {
    if (!hasTables(database, ["agent_provider_profiles"])) {
      return {
        profileIdsToClear,
        danglingCount: 0,
        schemaCorrupt: false,
      };
    }

    const rows = database.all(
      "SELECT id, secret_ref FROM agent_provider_profiles WHERE secret_ref IS NOT NULL",
    ) as Array<{ id: string; secret_ref: string }>;

    for (const row of rows) {
      if (
        !agentSecrets.readable ||
        typeof row.secret_ref !== "string" ||
        row.secret_ref.length === 0 ||
        !agentSecrets.availableSecretRefs.has(row.secret_ref)
      ) {
        profileIdsToClear.push(row.id);
      }
    }

    return {
      profileIdsToClear,
      danglingCount: profileIdsToClear.length,
      schemaCorrupt: false,
    };
  } catch {
    return {
      profileIdsToClear: [],
      danglingCount: 0,
      schemaCorrupt: true,
    };
  }
}
