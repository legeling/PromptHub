import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { hasUnsafeEnvironmentRootSymlink } from "../platform-paths";
import {
  AGENT_CONFIG_BACKUP_META_FILE,
  assertBackupRootAndSegmentsSafe,
  assertInsideBackupRoot,
  assertSafePayloadFileName,
  assertSafeSegment,
  atomicWriteRestricted,
  decodeStrictUtf8Buffer,
  DEFAULT_DIR_MODE,
  DEFAULT_FILE_MODE,
  deriveLegacyCreatedAt,
  ENCRYPTED_FILE_SUFFIX,
  ERR_BACKUP_PATH_INVALID,
  hasActiveBackupTempFiles,
  inspectEntryDirectoryStructure,
  isCanonicalAbsolutePath,
  isSafeSegment,
  isStagingEntryName,
  lstatOrNull,
  MAX_ENTRY_ALLOCATION_ATTEMPTS,
  normalizeSourcePath,
  normalizeTargetKey,
  sha256HexBuffer,
  STAGING_DIR_PREFIX,
  TEMP_FILE_SUFFIX,
  toContentBuffer,
  writeRestrictedFile,
} from "./agent-config-backup-fs";

export {
  AGENT_CONFIG_BACKUP_META_FILE,
  assertInsideBackupRoot,
  assertSafePayloadFileName,
  ENCRYPTED_FILE_SUFFIX,
  hasActiveBackupTempFiles,
  isCanonicalAbsolutePath,
  isSafeSegment,
};

export const AGENT_CONFIG_BACKUP_VERSION = 1;
export const MAX_BACKUP_CONTENT_BYTES = 2 * 1024 * 1024;
export const MAX_ENCRYPTED_BACKUP_BYTES = 4 * 1024 * 1024;

const MAX_BACKUP_META_BYTES = 64 * 1024;
const ENTRY_SUFFIX_BYTES = 6;
const STAGING_UUID_PREFIX_LENGTH = 8;
const FILE_MODE_MASK = 0o777;
const JSON_INDENT_SPACES = 2;
const MANAGED_ENTRY_EXPECTED_TOP_FILES = 2;
const LEGACY_ENTRY_EXPECTED_TOP_FILES = 1;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;

const ERR_BACKUP_INVALID = "AGENT_CONFIG_BACKUP_INVALID";
const ERR_BACKUP_SIZE_INVALID = "AGENT_CONFIG_BACKUP_SIZE_INVALID";
const ERR_BACKUP_IN_PROGRESS = "AGENT_CONFIG_BACKUP_IN_PROGRESS";
const ERR_BACKUP_TARGET_REQUIRED = "AGENT_CONFIG_BACKUP_TARGET_REQUIRED";
const ERR_BACKUP_ENCRYPTION_UNAVAILABLE =
  "AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE";
const ERR_BACKUP_ENTRY_COLLISION = "AGENT_CONFIG_BACKUP_ENTRY_COLLISION";

const COLLISION_ERRNO_CODES = new Set([
  "EEXIST",
  "ENOTEMPTY",
  "EPERM",
  "EACCES",
]);

export interface AgentConfigEncryption {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

interface PersistedEncryptedBackup {
  version: 1;
  payload: string;
}

interface PersistedBackupMetadata {
  version: 1;
  kind: "agent-config-backup";
  backupId: string;
  agentId: string;
  entryId: string;
  sourcePath: string;
  fileName: string;
  encrypted: boolean;
  sha256: string;
  contentBytes: number;
  createdAt: string;
}

export interface ManagedAgentConfigBackupEntry {
  backupId: string;
  agentId: string;
  entryId: string;
  backupPath: string;
  entryDir: string;
  sourcePath: string | null;
  fileName: string;
  encrypted: boolean;
  sha256: string | null;
  contentBytes: number | null;
  sizeBytes: number;
  createdAt: string;
  legacy: boolean;
  targetKey: string;
}

export interface ManagedAgentConfigBackupWriteResult
  extends ManagedAgentConfigBackupEntry {
  deduplicated: boolean;
}

export interface ManagedAgentConfigBackupListResult {
  entries: ManagedAgentConfigBackupEntry[];
  totalCount: number;
  totalBytes: number;
  skippedCorruptCount: number;
}

export interface CreateManagedAgentConfigBackupOptions {
  backupRoot: string;
  agentId: string;
  sourcePath: string;
  content: string | Buffer | null;
  mode: "encrypted" | "plain";
  encryption?: AgentConfigEncryption;
  allowLegacyDeduplication?: boolean;
  now?: Date;
}

export interface CreatePlainConfigBackupFromFileOptions {
  backupRoot: string;
  agentId: string;
  sourcePath: string;
  now?: Date;
}

export interface DeleteManagedAgentConfigBackupResult {
  deleted: boolean;
  freedBytes: number;
}

export interface RestoreManagedAgentConfigBackupOptions {
  backupRoot: string;
  backupId: string;
  targetPath?: string;
  allowedTargetPaths?: string[];
  encryption?: AgentConfigEncryption;
  now?: Date;
}

export interface RestoreManagedAgentConfigBackupResult {
  restoredPath: string;
  restoredBackupId: string;
  safetyBackupId: string | null;
  safetyBackupPath: string | null;
  safetyBackupDeduplicated: boolean;
  contentBytes: number;
  sha256: string;
}

export type BackupEntryIntegrityStatus =
  | "valid"
  | "corrupt"
  | "unverifiable"
  | "in_progress";

type EntryInspectionResult =
  | {
      status: "entry";
      entry: ManagedAgentConfigBackupEntry;
    }
  | {
      status: "corrupt";
    }
  | {
      status: "skip";
    };

function requireEncryption(
  encryption: AgentConfigEncryption | undefined,
): AgentConfigEncryption {
  if (!encryption || !encryption.isEncryptionAvailable()) {
    throw new Error(ERR_BACKUP_ENCRYPTION_UNAVAILABLE);
  }
  return encryption;
}

function isRetryableCollisionError(error: unknown): boolean {
  if (error instanceof Error && error.message === ERR_BACKUP_ENTRY_COLLISION) {
    return true;
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === "string" && COLLISION_ERRNO_CODES.has(code)) {
    return true;
  }
  return false;
}

/**
 * 读取并解密集中备份目录内的加密配置文件。
 *
 * @param options - 备份根目录、备份文件路径与加密器
 * @returns 解密后的原始配置正文
 * @throws {Error} 路径越界、软链、损坏或无法解密时抛出对应错误码
 */
export async function readEncryptedConfigBackup(options: {
  backupRoot: string;
  backupRef: string;
  encryption: AgentConfigEncryption;
}): Promise<string> {
  assertInsideBackupRoot(options.backupRoot, options.backupRef);
  await assertBackupRootAndSegmentsSafe(
    options.backupRoot,
    path.dirname(path.resolve(options.backupRef)),
  );
  const encryption = requireEncryption(options.encryption);
  const stat = await fs.lstat(options.backupRef);
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size > MAX_ENCRYPTED_BACKUP_BYTES
  ) {
    throw new Error(ERR_BACKUP_INVALID);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(options.backupRef, "utf8"));
  } catch {
    throw new Error(ERR_BACKUP_INVALID);
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).version !==
      AGENT_CONFIG_BACKUP_VERSION ||
    typeof (parsed as Record<string, unknown>).payload !== "string"
  ) {
    throw new Error(ERR_BACKUP_INVALID);
  }

  try {
    return encryption.decryptString(
      Buffer.from((parsed as PersistedEncryptedBackup).payload, "base64"),
    );
  } catch {
    throw new Error(ERR_BACKUP_INVALID);
  }
}

/**
 * 以原始字节（`Buffer`）读取集中备份目录中的明文载体文件，防止非 UTF-8 内容被解码破坏。
 *
 * @param backupRoot - 集中备份根目录
 * @param backupRef - 备份载体文件绝对路径
 * @returns 载体原始字节缓冲区
 * @throws {Error} 路径非法、软链或体积超限时抛出对应错误码
 */
async function readPlainConfigBackupBuffer(
  backupRoot: string,
  backupRef: string,
): Promise<Buffer> {
  await assertBackupRootAndSegmentsSafe(backupRoot, backupRef);
  const stat = await fs.lstat(backupRef);
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size > MAX_BACKUP_CONTENT_BYTES
  ) {
    throw new Error(ERR_BACKUP_INVALID);
  }
  return fs.readFile(backupRef);
}

/**
 * 严格解析并校验持久化元数据：
 * 要求 `sourcePath` 必须是无 `.` / `..` 遍历段的规范绝对路径，且 `fileName` 必须与
 * `path.basename(sourcePath)`（加密模式附带 `.enc` 后缀）完全一致，阻断篡改元数据导向无关文件。
 *
 * @param raw - JSON 解析后的原始对象
 * @param expectedAgentId - 目录路径对应的 Agent ID
 * @param expectedEntryId - 目录路径对应的条目 ID
 * @returns 通过全部一致性校验的元数据对象，不合规则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function parsePersistedMetadata(
  raw: unknown,
  expectedAgentId: string,
  expectedEntryId: string,
): PersistedBackupMetadata | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    record.version !== AGENT_CONFIG_BACKUP_VERSION ||
    record.kind !== "agent-config-backup" ||
    record.agentId !== expectedAgentId ||
    record.entryId !== expectedEntryId ||
    record.backupId !== `${expectedAgentId}/${expectedEntryId}` ||
    typeof record.sourcePath !== "string" ||
    !isCanonicalAbsolutePath(record.sourcePath) ||
    typeof record.fileName !== "string" ||
    typeof record.encrypted !== "boolean" ||
    typeof record.sha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(record.sha256) ||
    typeof record.contentBytes !== "number" ||
    !Number.isSafeInteger(record.contentBytes) ||
    record.contentBytes < 0 ||
    record.contentBytes > MAX_BACKUP_CONTENT_BYTES ||
    typeof record.createdAt !== "string" ||
    !Number.isFinite(Date.parse(record.createdAt))
  ) {
    return null;
  }

  let expectedBaseName: string;
  try {
    assertSafePayloadFileName(record.fileName);
    expectedBaseName = assertSafePayloadFileName(
      path.basename(record.sourcePath),
    );
  } catch {
    return null;
  }

  let expectedFileName = expectedBaseName;
  if (record.encrypted) {
    expectedFileName = `${expectedBaseName}${ENCRYPTED_FILE_SUFFIX}`;
  }
  if (record.fileName !== expectedFileName) {
    return null;
  }

  return {
    version: AGENT_CONFIG_BACKUP_VERSION,
    kind: "agent-config-backup",
    backupId: record.backupId,
    agentId: record.agentId,
    entryId: record.entryId,
    sourcePath: record.sourcePath,
    fileName: record.fileName,
    encrypted: record.encrypted,
    sha256: record.sha256,
    contentBytes: record.contentBytes,
    createdAt: record.createdAt,
  };
}

/**
 * 统一检查单个备份条目目录的合法性与完整性元数据：
 * 含顶层或嵌套 `.tmp` 的活动目录统一判为 `skip`，含软链/异常子项/损坏元数据的目录判为 `corrupt`。
 *
 * @param backupRoot - 集中备份根目录
 * @param agentId - Agent ID
 * @param entryId - 条目 ID
 * @param entryDir - 条目目录绝对路径
 * @returns 检查结果（有效条目、`corrupt` 或 `skip`）
 * @throws {never} 异常情况全部 fail-closed 映射为 `corrupt`
 */
async function inspectEntryDirectory(
  backupRoot: string,
  agentId: string,
  entryId: string,
  entryDir: string,
): Promise<EntryInspectionResult> {
  const dirStat = await lstatOrNull(entryDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { status: "corrupt" };
  }

  const structure = await inspectEntryDirectoryStructure(entryDir);
  if (
    structure.hasSymlink ||
    structure.hasNonRegularFiles ||
    structure.exceededLimits
  ) {
    return { status: "corrupt" };
  }
  if (structure.hasTempFiles) {
    return { status: "skip" };
  }
  if (structure.hasUnexpectedSubdirs) {
    return { status: "corrupt" };
  }

  const metaPath = path.join(entryDir, AGENT_CONFIG_BACKUP_META_FILE);
  const metaStat = await lstatOrNull(metaPath);
  if (metaStat) {
    if (
      metaStat.isSymbolicLink() ||
      !metaStat.isFile() ||
      metaStat.size > MAX_BACKUP_META_BYTES ||
      structure.topLevelFiles.length !== MANAGED_ENTRY_EXPECTED_TOP_FILES
    ) {
      return { status: "corrupt" };
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(await fs.readFile(metaPath, "utf8"));
    } catch {
      return { status: "corrupt" };
    }

    const meta = parsePersistedMetadata(parsedRaw, agentId, entryId);
    if (!meta) {
      return { status: "corrupt" };
    }

    const payloadPath = path.join(entryDir, meta.fileName);
    try {
      assertInsideBackupRoot(backupRoot, payloadPath);
    } catch {
      return { status: "corrupt" };
    }

    const payloadStat = await lstatOrNull(payloadPath);
    let maxPayloadBytes = MAX_BACKUP_CONTENT_BYTES;
    if (meta.encrypted) {
      maxPayloadBytes = MAX_ENCRYPTED_BACKUP_BYTES;
    }
    if (
      !payloadStat ||
      payloadStat.isSymbolicLink() ||
      !payloadStat.isFile() ||
      payloadStat.size > maxPayloadBytes
    ) {
      return { status: "corrupt" };
    }
    if (!meta.encrypted && payloadStat.size !== meta.contentBytes) {
      return { status: "corrupt" };
    }

    return {
      status: "entry",
      entry: {
        backupId: meta.backupId,
        agentId: meta.agentId,
        entryId: meta.entryId,
        backupPath: payloadPath,
        entryDir,
        sourcePath: meta.sourcePath,
        fileName: meta.fileName,
        encrypted: meta.encrypted,
        sha256: meta.sha256,
        contentBytes: meta.contentBytes,
        sizeBytes: payloadStat.size + metaStat.size,
        createdAt: meta.createdAt,
        legacy: false,
        targetKey: normalizeTargetKey(meta.sourcePath),
      },
    };
  }

  if (structure.topLevelFiles.length !== LEGACY_ENTRY_EXPECTED_TOP_FILES) {
    return { status: "corrupt" };
  }

  const fileName = structure.topLevelFiles[0].name;
  try {
    assertSafePayloadFileName(fileName);
  } catch {
    return { status: "corrupt" };
  }

  const payloadPath = path.join(entryDir, fileName);
  const payloadStat = await lstatOrNull(payloadPath);
  const encrypted = fileName.endsWith(ENCRYPTED_FILE_SUFFIX);
  let maxPayloadBytes = MAX_BACKUP_CONTENT_BYTES;
  if (encrypted) {
    maxPayloadBytes = MAX_ENCRYPTED_BACKUP_BYTES;
  }
  if (
    !payloadStat ||
    payloadStat.isSymbolicLink() ||
    !payloadStat.isFile() ||
    payloadStat.size > maxPayloadBytes
  ) {
    return { status: "corrupt" };
  }

  const createdAt = deriveLegacyCreatedAt(entryId, payloadStat.mtimeMs);
  if (!createdAt) {
    return { status: "corrupt" };
  }

  let legacyContentBytes: number | null = payloadStat.size;
  if (encrypted) {
    legacyContentBytes = null;
  }

  return {
    status: "entry",
    entry: {
      backupId: `${agentId}/${entryId}`,
      agentId,
      entryId,
      backupPath: payloadPath,
      entryDir,
      sourcePath: null,
      fileName,
      encrypted,
      sha256: null,
      contentBytes: legacyContentBytes,
      sizeBytes: payloadStat.size,
      createdAt,
      legacy: true,
      targetKey: `legacy:${fileName}`,
    },
  };
}

/**
 * 实读验证单个集中备份条目的磁盘载体完整性，供保留裁剪在选定最新安全点前调用：
 * - 明文备份逐字节核对 `sha256` 与 `contentBytes`；无元数据/无摘要（`sha256 === null`）的旧版明文备份返回 `unverifiable` 交由裁剪器保守保留；
 * - 加密备份在提供可用加密器时真实解密并核对 `sha256` 与 `contentBytes`，无可用加密器时返回 `unverifiable`；
 * - 存在顶层或嵌套 `.tmp` 文件时返回 `in_progress`。
 *
 * @param options - 备份根目录、待校验条目与可选加密器
 * @returns 完整性状态（`valid` / `corrupt` / `unverifiable` / `in_progress`）
 * @throws {never} 读盘与解密失败统一收敛为状态枚举
 */
export async function verifyManagedAgentConfigBackupIntegrity(options: {
  backupRoot: string;
  entry: ManagedAgentConfigBackupEntry;
  encryption?: AgentConfigEncryption;
}): Promise<BackupEntryIntegrityStatus> {
  const { backupRoot, entry, encryption } = options;
  try {
    await assertBackupRootAndSegmentsSafe(backupRoot, entry.entryDir);
  } catch {
    return "corrupt";
  }

  const dirStat = await lstatOrNull(entry.entryDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return "corrupt";
  }

  const structure = await inspectEntryDirectoryStructure(entry.entryDir);
  if (
    structure.hasSymlink ||
    structure.hasNonRegularFiles ||
    structure.exceededLimits
  ) {
    return "corrupt";
  }
  if (structure.hasTempFiles) {
    return "in_progress";
  }
  if (structure.hasUnexpectedSubdirs) {
    return "corrupt";
  }

  if (entry.encrypted) {
    if (!encryption || !encryption.isEncryptionAvailable()) {
      return "unverifiable";
    }
    try {
      const decrypted = await readEncryptedConfigBackup({
        backupRoot,
        backupRef: entry.backupPath,
        encryption,
      });
      const decryptedBuffer = Buffer.from(decrypted, "utf8");
      if (
        entry.sha256 !== null &&
        sha256HexBuffer(decryptedBuffer) !== entry.sha256
      ) {
        return "corrupt";
      }
      if (
        entry.contentBytes !== null &&
        decryptedBuffer.length !== entry.contentBytes
      ) {
        return "corrupt";
      }
      return "valid";
    } catch {
      return "corrupt";
    }
  }

  try {
    const rawBuffer = await readPlainConfigBackupBuffer(
      backupRoot,
      entry.backupPath,
    );
    // 无元数据摘要的旧版明文备份无法区分原件是否被截断或置空，返回 unverifiable 触发保守保留
    if (entry.legacy || entry.sha256 === null) {
      return "unverifiable";
    }
    if (
      entry.contentBytes !== null &&
      rawBuffer.length !== entry.contentBytes
    ) {
      return "corrupt";
    }
    if (sha256HexBuffer(rawBuffer) !== entry.sha256) {
      return "corrupt";
    }
    return "valid";
  } catch {
    return "corrupt";
  }
}

function compareEntriesNewestFirst(
  left: ManagedAgentConfigBackupEntry,
  right: ManagedAgentConfigBackupEntry,
): number {
  const diff = Date.parse(right.createdAt) - Date.parse(left.createdAt);
  if (diff !== 0) {
    return diff;
  }
  return right.backupId.localeCompare(left.backupId);
}

/**
 * 只读扫描并列出集中备份目录中的所有或指定 Agent 备份条目，坏元数据与超界旧时间戳单条跳过而不崩溃。
 *
 * @param options - 备份根目录与可选 Agent ID 过滤条件
 * @returns 排序后的备份清单、总条数、总字节数与已跳过的损坏条目计数
 * @throws {Error} 根目录非法、符号链接或 `agentId` 非法时抛出 `AGENT_CONFIG_BACKUP_PATH_INVALID`
 */
export async function listManagedAgentConfigBackups(options: {
  backupRoot: string;
  agentId?: string;
}): Promise<ManagedAgentConfigBackupListResult> {
  const resolvedRoot = path.resolve(options.backupRoot);
  if (options.agentId !== undefined) {
    assertSafeSegment(options.agentId);
  }
  if (hasUnsafeEnvironmentRootSymlink(resolvedRoot)) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  const rootStat = await lstatOrNull(resolvedRoot);
  if (!rootStat) {
    return {
      entries: [],
      totalCount: 0,
      totalBytes: 0,
      skippedCorruptCount: 0,
    };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }

  let agentIds: string[];
  if (options.agentId !== undefined) {
    agentIds = [options.agentId];
  } else {
    agentIds = await fs.readdir(resolvedRoot);
  }

  const entries: ManagedAgentConfigBackupEntry[] = [];
  let skippedCorruptCount = 0;

  for (const agentId of agentIds) {
    if (!isSafeSegment(agentId)) {
      skippedCorruptCount += 1;
      continue;
    }
    const agentDir = path.join(resolvedRoot, agentId);
    const agentStat = await lstatOrNull(agentDir);
    if (!agentStat) {
      continue;
    }
    if (agentStat.isSymbolicLink() || !agentStat.isDirectory()) {
      skippedCorruptCount += 1;
      continue;
    }

    const entryIds = await fs.readdir(agentDir);
    for (const entryId of entryIds) {
      // 跳过并发写入期间尚未发布的内部暂存目录，避免误报损坏或暴露半成品
      if (isStagingEntryName(entryId)) {
        continue;
      }
      if (!isSafeSegment(entryId)) {
        skippedCorruptCount += 1;
        continue;
      }
      const entryDir = path.join(agentDir, entryId);
      const inspected = await inspectEntryDirectory(
        resolvedRoot,
        agentId,
        entryId,
        entryDir,
      );
      if (inspected.status === "entry") {
        entries.push(inspected.entry);
      } else if (inspected.status === "corrupt") {
        skippedCorruptCount += 1;
      }
    }
  }

  entries.sort(compareEntriesNewestFirst);
  let totalBytes = 0;
  for (const entry of entries) {
    totalBytes += entry.sizeBytes;
  }
  return {
    entries,
    totalCount: entries.length,
    totalBytes,
    skippedCorruptCount,
  };
}

async function verifyEntryMatchesContent(
  backupRoot: string,
  entry: ManagedAgentConfigBackupEntry,
  expectedSha256: string,
  expectedBytes: number,
  encryption: AgentConfigEncryption | undefined,
): Promise<boolean> {
  if (entry.sha256 !== null && entry.sha256 !== expectedSha256) {
    return false;
  }
  if (entry.contentBytes !== null && entry.contentBytes !== expectedBytes) {
    return false;
  }
  if (await hasActiveBackupTempFiles(entry.entryDir)) {
    return false;
  }

  try {
    let actualBuffer: Buffer;
    if (entry.encrypted) {
      if (!encryption) {
        return false;
      }
      const decrypted = await readEncryptedConfigBackup({
        backupRoot,
        backupRef: entry.backupPath,
        encryption,
      });
      actualBuffer = Buffer.from(decrypted, "utf8");
    } else {
      actualBuffer = await readPlainConfigBackupBuffer(
        backupRoot,
        entry.backupPath,
      );
    }
    return (
      actualBuffer.length === expectedBytes &&
      sha256HexBuffer(actualBuffer) === expectedSha256
    );
  } catch {
    return false;
  }
}

/**
 * 在同级独占 `.staging-*.tmp` 目录内完成载体与元数据落盘，再以单步 `fs.rename` 原子发布到
 * 唯一 `<timestamp>-<random>` 目录；遇并发碰撞自动清理并重试，彻底消除并发撞目录与半成品暴露。
 *
 * @param params - 发布参数与待落盘载荷
 * @returns 已原子发布的目录、路径与元数据标识
 * @throws {Error} 多次分配仍碰撞或文件系统写入失败时抛出异常
 */
async function publishEntryAtomically(params: {
  resolvedRoot: string;
  agentDir: string;
  agentId: string;
  resolvedSourcePath: string;
  payloadFileName: string;
  payloadData: string | Buffer;
  isEncrypted: boolean;
  digest: string;
  contentBytes: number;
  now: Date;
}): Promise<{
  entryId: string;
  entryDir: string;
  backupId: string;
  payloadPath: string;
  metaPath: string;
  createdAt: string;
}> {
  const nowMs = params.now.getTime();
  if (!Number.isSafeInteger(nowMs) || Number.isNaN(nowMs)) {
    throw new Error(ERR_BACKUP_INVALID);
  }
  const createdAt = params.now.toISOString();

  for (let attempt = 0; attempt < MAX_ENTRY_ALLOCATION_ATTEMPTS; attempt += 1) {
    const suffix = randomBytes(ENTRY_SUFFIX_BYTES).toString("hex");
    const entryId = `${nowMs}-${suffix}`;
    const entryDir = path.join(params.agentDir, entryId);
    await assertBackupRootAndSegmentsSafe(params.resolvedRoot, entryDir);
    if (await lstatOrNull(entryDir)) {
      continue;
    }

    const stagingName = `${STAGING_DIR_PREFIX}${entryId}-${process.pid}-${randomUUID().slice(0, STAGING_UUID_PREFIX_LENGTH)}${TEMP_FILE_SUFFIX}`;
    const stagingDir = path.join(params.agentDir, stagingName);
    const stagingPayloadPath = path.join(stagingDir, params.payloadFileName);
    const stagingMetaPath = path.join(
      stagingDir,
      AGENT_CONFIG_BACKUP_META_FILE,
    );
    const backupId = `${params.agentId}/${entryId}`;
    const metadata: PersistedBackupMetadata = {
      version: AGENT_CONFIG_BACKUP_VERSION,
      kind: "agent-config-backup",
      backupId,
      agentId: params.agentId,
      entryId,
      sourcePath: params.resolvedSourcePath,
      fileName: params.payloadFileName,
      encrypted: params.isEncrypted,
      sha256: params.digest,
      contentBytes: params.contentBytes,
      createdAt,
    };

    let published = false;
    try {
      await fs.mkdir(stagingDir, { mode: DEFAULT_DIR_MODE });
      await writeRestrictedFile(
        stagingPayloadPath,
        params.payloadData,
        DEFAULT_FILE_MODE,
      );
      await writeRestrictedFile(
        stagingMetaPath,
        JSON.stringify(metadata, null, JSON_INDENT_SPACES),
        DEFAULT_FILE_MODE,
      );
      if (await lstatOrNull(entryDir)) {
        throw new Error(ERR_BACKUP_ENTRY_COLLISION);
      }
      await fs.rename(stagingDir, entryDir);
      published = true;
      return {
        entryId,
        entryDir,
        backupId,
        payloadPath: path.join(entryDir, params.payloadFileName),
        metaPath: path.join(entryDir, AGENT_CONFIG_BACKUP_META_FILE),
        createdAt,
      };
    } catch (error) {
      if (
        isRetryableCollisionError(error) &&
        attempt + 1 < MAX_ENTRY_ALLOCATION_ATTEMPTS
      ) {
        continue;
      }
      throw error;
    } finally {
      if (!published) {
        await fs
          .rm(stagingDir, {
            recursive: true,
            force: true,
          })
          .catch(() => undefined);
      }
    }
  }

  throw new Error(ERR_BACKUP_ENTRY_COLLISION);
}

/**
 * 统一创建集中 Agent 配置备份（支持加密与明文模式，明文支持原始 `Buffer` 逐字节无损落盘）：
 * - 对同一 `(agentId, sourcePath)` 最近一条有效同模式备份执行 `sha256` 去重并核验磁盘载体完整可读；
 * - 命中去重直接复用并返回 `deduplicated: true`，不再新建冗余目录；
 * - 未命中时在独占暂存目录落盘载体与 `backup-meta.json`，再单步原子发布到唯一 `entryId` 目录。
 *
 * @param options - 备份写入配置
 * @returns 备份写入结果（含 `deduplicated` 标识），`content` 为 `null` 时返回 `null`
 * @throws {Error} 体积超限、路径非法、加密不可用、非 UTF-8 加密输入或写入失败时抛出对应错误码
 */
export async function createManagedAgentConfigBackup(
  options: CreateManagedAgentConfigBackupOptions,
): Promise<ManagedAgentConfigBackupWriteResult | null> {
  if (options.content === null) {
    return null;
  }

  const contentBuffer = toContentBuffer(options.content);
  const contentBytes = contentBuffer.length;
  if (contentBytes > MAX_BACKUP_CONTENT_BYTES) {
    throw new Error(ERR_BACKUP_SIZE_INVALID);
  }

  const agentId = assertSafeSegment(options.agentId);
  const resolvedSourcePath = normalizeSourcePath(options.sourcePath);
  const baseName = assertSafePayloadFileName(path.basename(resolvedSourcePath));
  const isEncrypted = options.mode === "encrypted";

  let payloadFileName = baseName;
  let encryption: AgentConfigEncryption | undefined;
  let encryptedSourceText: string | undefined;
  if (isEncrypted) {
    encryption = requireEncryption(options.encryption);
    payloadFileName = `${baseName}${ENCRYPTED_FILE_SUFFIX}`;
    if (Buffer.isBuffer(options.content)) {
      encryptedSourceText = decodeStrictUtf8Buffer(contentBuffer);
    } else {
      encryptedSourceText = options.content;
    }
  }

  const resolvedRoot = path.resolve(options.backupRoot);
  await assertBackupRootAndSegmentsSafe(
    resolvedRoot,
    path.join(resolvedRoot, agentId),
  );

  const digest = sha256HexBuffer(contentBuffer);
  const targetKey = normalizeTargetKey(resolvedSourcePath);
  const allowLegacyDeduplication = options.allowLegacyDeduplication !== false;
  const existing = await listManagedAgentConfigBackups({
    backupRoot: resolvedRoot,
    agentId,
  });
  const latestSameTarget = existing.entries.find((entry) => {
    if (entry.encrypted !== isEncrypted) {
      return false;
    }
    if (!entry.legacy) {
      return entry.targetKey === targetKey;
    }
    if (!allowLegacyDeduplication) {
      return false;
    }
    return entry.fileName === payloadFileName;
  });

  if (
    latestSameTarget &&
    (await verifyEntryMatchesContent(
      resolvedRoot,
      latestSameTarget,
      digest,
      contentBytes,
      encryption,
    ))
  ) {
    return {
      ...latestSameTarget,
      sha256: digest,
      contentBytes,
      deduplicated: true,
    };
  }

  const now = options.now ?? new Date();
  const agentDir = path.join(resolvedRoot, agentId);
  await fs.mkdir(agentDir, {
    recursive: true,
    mode: DEFAULT_DIR_MODE,
  });
  await assertBackupRootAndSegmentsSafe(resolvedRoot, agentDir);

  let payloadData: string | Buffer = contentBuffer;
  if (isEncrypted && encryption && encryptedSourceText !== undefined) {
    const persisted: PersistedEncryptedBackup = {
      version: AGENT_CONFIG_BACKUP_VERSION,
      payload: encryption.encryptString(encryptedSourceText).toString("base64"),
    };
    payloadData = JSON.stringify(persisted);
  }

  const published = await publishEntryAtomically({
    resolvedRoot,
    agentDir,
    agentId,
    resolvedSourcePath,
    payloadFileName,
    payloadData,
    isEncrypted,
    digest,
    contentBytes,
    now,
  });

  const payloadStat = await fs.lstat(published.payloadPath);
  const metaStat = await fs.lstat(published.metaPath);
  return {
    backupId: published.backupId,
    agentId,
    entryId: published.entryId,
    backupPath: published.payloadPath,
    entryDir: published.entryDir,
    sourcePath: resolvedSourcePath,
    fileName: payloadFileName,
    encrypted: isEncrypted,
    sha256: digest,
    contentBytes,
    sizeBytes: payloadStat.size + metaStat.size,
    createdAt: published.createdAt,
    legacy: false,
    targetKey,
    deduplicated: false,
  };
}

/**
 * 从磁盘源文件以原始字节（`Buffer`）读取内容并创建统一明文集中备份，无损保留非 UTF-8 编码与 BOM。
 * 拒绝符号链接源文件，文件不存在时返回 `null`。
 *
 * @param options - 集中备份根目录、Agent ID 与源文件路径
 * @returns 备份写入结果或 `null`
 * @throws {Error} 路径非法、符号链接、非常规文件或体积超限时抛出对应错误码
 */
export async function createPlainConfigBackupFromFile(
  options: CreatePlainConfigBackupFromFileOptions,
): Promise<ManagedAgentConfigBackupWriteResult | null> {
  const resolvedSourcePath = normalizeSourcePath(options.sourcePath);
  if (hasUnsafeEnvironmentRootSymlink(resolvedSourcePath)) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  const sourceStat = await lstatOrNull(resolvedSourcePath);
  if (!sourceStat) {
    return null;
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  if (sourceStat.size > MAX_BACKUP_CONTENT_BYTES) {
    throw new Error(ERR_BACKUP_SIZE_INVALID);
  }
  const content = await fs.readFile(resolvedSourcePath);
  return createManagedAgentConfigBackup({
    backupRoot: options.backupRoot,
    agentId: options.agentId,
    sourcePath: resolvedSourcePath,
    content,
    mode: "plain",
    now: options.now,
  });
}

function parseBackupId(backupId: string): { agentId: string; entryId: string } {
  if (typeof backupId !== "string") {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  const parts = backupId.split("/");
  if (parts.length !== 2) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  return {
    agentId: assertSafeSegment(parts[0]),
    entryId: assertSafeSegment(parts[1]),
  };
}

/**
 * 删除指定 `backupId` 的集中备份条目：
 * 删除前复用完整目录安全检查，发现顶层/嵌套 `.tmp`、符号链接载体或异常子项时拒绝删除并报错。
 *
 * @param options - 备份根目录与目标 `backupId`
 * @returns 删除结果及释放字节数
 * @throws {Error} 路径越界、软链、异常子项或活动事务目录时抛出对应错误码
 */
export async function deleteManagedAgentConfigBackup(options: {
  backupRoot: string;
  backupId: string;
}): Promise<DeleteManagedAgentConfigBackupResult> {
  const { agentId, entryId } = parseBackupId(options.backupId);
  const resolvedRoot = path.resolve(options.backupRoot);
  const entryDir = path.join(resolvedRoot, agentId, entryId);
  await assertBackupRootAndSegmentsSafe(resolvedRoot, entryDir);

  const stat = await lstatOrNull(entryDir);
  if (!stat) {
    return {
      deleted: false,
      freedBytes: 0,
    };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }

  const structure = await inspectEntryDirectoryStructure(entryDir);
  if (
    structure.hasSymlink ||
    structure.hasNonRegularFiles ||
    structure.exceededLimits
  ) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  if (structure.hasTempFiles) {
    throw new Error(ERR_BACKUP_IN_PROGRESS);
  }
  if (structure.hasUnexpectedSubdirs) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }

  const inspected = await inspectEntryDirectory(
    resolvedRoot,
    agentId,
    entryId,
    entryDir,
  );
  if (inspected.status === "skip") {
    throw new Error(ERR_BACKUP_IN_PROGRESS);
  }
  if (inspected.status !== "entry") {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }

  await fs.rm(entryDir, {
    recursive: true,
    force: true,
  });
  return {
    deleted: true,
    freedBytes: structure.totalFileBytes,
  };
}

function resolveExpectedTargetBaseName(
  entry: ManagedAgentConfigBackupEntry,
): string {
  if (!entry.encrypted) {
    return entry.fileName;
  }
  if (!entry.fileName.endsWith(ENCRYPTED_FILE_SUFFIX)) {
    throw new Error(ERR_BACKUP_INVALID);
  }
  const stripped = entry.fileName.slice(0, -ENCRYPTED_FILE_SUFFIX.length);
  return assertSafePayloadFileName(stripped);
}

function assertAllowedTargetPaths(
  resolvedTarget: string,
  allowedTargetPaths: string[] | undefined,
): void {
  if (allowedTargetPaths === undefined) {
    return;
  }
  const allowedKeys = new Set<string>();
  for (const candidate of allowedTargetPaths) {
    if (!isCanonicalAbsolutePath(candidate)) {
      throw new Error(ERR_BACKUP_PATH_INVALID);
    }
    allowedKeys.add(normalizeTargetKey(candidate));
  }
  if (!allowedKeys.has(normalizeTargetKey(resolvedTarget))) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
}

/**
 * 受控恢复指定集中备份到目标配置文件：
 * 1. 先校验备份完整性、强制要求调用方提供独立可信 `targetPath` 或非空 `allowedTargetPaths` 白名单，
 *    并核验规范路径（无穿越/无软链）与文件名/元数据一致性；
 * 2. 若目标文件当前存在，以原始 `Buffer` 读取并自动创建同模式最新安全点备份，失败即中止覆盖；
 * 3. 以原始 `Buffer` 原子写回目标文件并保留既有文件权限。
 *
 * @param options - 恢复参数、显式目标路径或非空允许目标白名单（至少提供其一）与可选加密器
 * @returns 恢复结果及自动创建的安全点信息
 * @throws {Error} 缺少可信目标或白名单、备份损坏、路径非法/不一致、软链逃逸、非 UTF-8 加密安全点失败或加密不可用时抛出错误码
 */
export async function restoreManagedAgentConfigBackup(
  options: RestoreManagedAgentConfigBackupOptions,
): Promise<RestoreManagedAgentConfigBackupResult> {
  const { agentId, entryId } = parseBackupId(options.backupId);
  const resolvedRoot = path.resolve(options.backupRoot);
  const entryDir = path.join(resolvedRoot, agentId, entryId);
  await assertBackupRootAndSegmentsSafe(resolvedRoot, entryDir);

  const inspected = await inspectEntryDirectory(
    resolvedRoot,
    agentId,
    entryId,
    entryDir,
  );
  if (inspected.status === "skip") {
    throw new Error(ERR_BACKUP_IN_PROGRESS);
  }
  if (inspected.status !== "entry") {
    throw new Error(ERR_BACKUP_INVALID);
  }
  const entry = inspected.entry;

  let rawTargetPath = options.targetPath;
  if (rawTargetPath === undefined && entry.sourcePath !== null) {
    rawTargetPath = entry.sourcePath;
  }
  if (rawTargetPath === undefined) {
    throw new Error(ERR_BACKUP_TARGET_REQUIRED);
  }

  // 禁止仅凭元数据 sourcePath 自动写回，必须由调用方提供独立可信 targetPath 或非空 allowedTargetPaths
  const hasExplicitTarget = options.targetPath !== undefined;
  const hasNonEmptyAllowlist =
    Array.isArray(options.allowedTargetPaths) &&
    options.allowedTargetPaths.length > 0;
  if (!hasExplicitTarget && !hasNonEmptyAllowlist) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }

  if (!isCanonicalAbsolutePath(rawTargetPath)) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }

  const expectedTargetBaseName = resolveExpectedTargetBaseName(entry);
  if (path.basename(rawTargetPath) !== expectedTargetBaseName) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  if (
    entry.sourcePath !== null &&
    normalizeTargetKey(rawTargetPath) !== normalizeTargetKey(entry.sourcePath)
  ) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  assertAllowedTargetPaths(rawTargetPath, options.allowedTargetPaths);

  if (hasUnsafeEnvironmentRootSymlink(rawTargetPath)) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }

  let restoredBuffer: Buffer;
  if (entry.encrypted) {
    const decryptedText = await readEncryptedConfigBackup({
      backupRoot: resolvedRoot,
      backupRef: entry.backupPath,
      encryption: requireEncryption(options.encryption),
    });
    restoredBuffer = Buffer.from(decryptedText, "utf8");
  } else {
    restoredBuffer = await readPlainConfigBackupBuffer(
      resolvedRoot,
      entry.backupPath,
    );
  }

  const restoredSha256 = sha256HexBuffer(restoredBuffer);
  if (entry.sha256 !== null && restoredSha256 !== entry.sha256) {
    throw new Error(ERR_BACKUP_INVALID);
  }
  if (
    entry.contentBytes !== null &&
    restoredBuffer.length !== entry.contentBytes
  ) {
    throw new Error(ERR_BACKUP_INVALID);
  }

  let safetyBackupId: string | null = null;
  let safetyBackupPath: string | null = null;
  let safetyBackupDeduplicated = false;
  let existingMode = DEFAULT_FILE_MODE;

  const targetStat = await lstatOrNull(rawTargetPath);
  if (targetStat) {
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      throw new Error(ERR_BACKUP_PATH_INVALID);
    }
    if (targetStat.size > MAX_BACKUP_CONTENT_BYTES) {
      throw new Error(ERR_BACKUP_SIZE_INVALID);
    }
    existingMode = targetStat.mode & FILE_MODE_MASK;
    const currentBuffer = await fs.readFile(rawTargetPath);
    let backupMode: "encrypted" | "plain" = "plain";
    if (entry.encrypted) {
      backupMode = "encrypted";
    }
    const safety = await createManagedAgentConfigBackup({
      backupRoot: resolvedRoot,
      agentId,
      sourcePath: rawTargetPath,
      content: currentBuffer,
      mode: backupMode,
      encryption: options.encryption,
      now: options.now,
    });
    if (safety) {
      safetyBackupId = safety.backupId;
      safetyBackupPath = safety.backupPath;
      safetyBackupDeduplicated = safety.deduplicated;
    }
  }

  await fs.mkdir(path.dirname(rawTargetPath), { recursive: true });
  if (hasUnsafeEnvironmentRootSymlink(rawTargetPath)) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  await atomicWriteRestricted(rawTargetPath, restoredBuffer, existingMode);

  return {
    restoredPath: rawTargetPath,
    restoredBackupId: entry.backupId,
    safetyBackupId,
    safetyBackupPath,
    safetyBackupDeduplicated,
    contentBytes: restoredBuffer.length,
    sha256: restoredSha256,
  };
}
