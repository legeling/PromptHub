import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { hasUnsafeEnvironmentRootSymlink } from "../platform-paths";

export const AGENT_CONFIG_BACKUP_VERSION = 1;
export const AGENT_CONFIG_BACKUP_META_FILE = "backup-meta.json";
export const MAX_BACKUP_CONTENT_BYTES = 2 * 1024 * 1024;
export const MAX_ENCRYPTED_BACKUP_BYTES = 4 * 1024 * 1024;
const MAX_BACKUP_META_BYTES = 64 * 1024;
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/u;
const DIGITS_ONLY_PATTERN = /^\d+$/u;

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
  content: string | null;
  mode: "encrypted" | "plain";
  encryption?: AgentConfigEncryption;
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

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function normalizeSourcePath(sourcePath: string): string {
  if (typeof sourcePath !== "string" || sourcePath.trim().length === 0) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  if (sourcePath.includes("\0")) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  return path.resolve(sourcePath);
}

function normalizeTargetKey(sourcePath: string): string {
  const resolved = path.resolve(sourcePath);
  if (process.platform === "win32") {
    return resolved.toLowerCase();
  }
  return resolved;
}

function assertSafeSegment(segment: string): string {
  if (!SAFE_SEGMENT_PATTERN.test(segment)) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  return segment;
}

function assertSafePayloadFileName(baseName: string): string {
  if (
    !baseName ||
    baseName === "." ||
    baseName === ".." ||
    baseName === AGENT_CONFIG_BACKUP_META_FILE ||
    baseName.includes("/") ||
    baseName.includes("\\") ||
    baseName.includes("\0") ||
    baseName.endsWith(".tmp")
  ) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  return baseName;
}

export function assertInsideBackupRoot(
  rootPath: string,
  candidatePath: string,
): void {
  const root = path.resolve(rootPath);
  const candidate = path.resolve(candidatePath);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function assertBackupRootAndSegmentsSafe(
  backupRoot: string,
  candidatePath: string,
): Promise<void> {
  const resolvedRoot = path.resolve(backupRoot);
  const resolvedCandidate = path.resolve(candidatePath);
  assertInsideBackupRoot(resolvedRoot, resolvedCandidate);
  if (hasUnsafeEnvironmentRootSymlink(resolvedRoot)) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  if (!relative) {
    return;
  }
  const parts = relative.split(path.sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    const stat = await lstatOrNull(cursor);
    if (!stat) {
      return;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
    }
  }
}

function requireEncryption(
  encryption: AgentConfigEncryption | undefined,
): AgentConfigEncryption {
  if (!encryption || !encryption.isEncryptionAvailable()) {
    throw new Error("AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE");
  }
  return encryption;
}

async function atomicWriteRestricted(
  targetPath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, content, { encoding: "utf8", mode });
    await fs.rename(tempPath, targetPath);
    if (process.platform !== "win32") {
      await fs.chmod(targetPath, mode).catch(() => undefined);
    }
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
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
    throw new Error("AGENT_CONFIG_BACKUP_INVALID");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(options.backupRef, "utf8"));
  } catch {
    throw new Error("AGENT_CONFIG_BACKUP_INVALID");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).version !== AGENT_CONFIG_BACKUP_VERSION ||
    typeof (parsed as Record<string, unknown>).payload !== "string"
  ) {
    throw new Error("AGENT_CONFIG_BACKUP_INVALID");
  }
  try {
    return encryption.decryptString(
      Buffer.from((parsed as PersistedEncryptedBackup).payload, "base64"),
    );
  } catch {
    throw new Error("AGENT_CONFIG_BACKUP_INVALID");
  }
}

async function readPlainConfigBackupFile(
  backupRoot: string,
  backupRef: string,
): Promise<string> {
  await assertBackupRootAndSegmentsSafe(backupRoot, backupRef);
  const stat = await fs.lstat(backupRef);
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size > MAX_BACKUP_CONTENT_BYTES
  ) {
    throw new Error("AGENT_CONFIG_BACKUP_INVALID");
  }
  return fs.readFile(backupRef, "utf8");
}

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
    record.sourcePath.trim().length === 0 ||
    record.sourcePath.includes("\0") ||
    typeof record.fileName !== "string" ||
    typeof record.encrypted !== "boolean" ||
    typeof record.sha256 !== "string" ||
    !SHA256_HEX_PATTERN.test(record.sha256) ||
    typeof record.contentBytes !== "number" ||
    !Number.isSafeInteger(record.contentBytes) ||
    record.contentBytes < 0 ||
    typeof record.createdAt !== "string" ||
    !Number.isFinite(Date.parse(record.createdAt))
  ) {
    return null;
  }
  try {
    assertSafePayloadFileName(record.fileName);
  } catch {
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

function deriveLegacyCreatedAt(entryId: string, mtimeMs: number): string {
  const prefix = entryId.split("-")[0] ?? "";
  if (DIGITS_ONLY_PATTERN.test(prefix)) {
    const parsed = Number(prefix);
    if (Number.isFinite(parsed) && parsed > 0) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(mtimeMs).toISOString();
}

export async function hasActiveBackupTempFiles(
  entryDir: string,
): Promise<boolean> {
  try {
    const children = await fs.readdir(entryDir);
    for (const child of children) {
      if (child.endsWith(".tmp")) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

async function inspectEntryDirectory(
  backupRoot: string,
  agentId: string,
  entryId: string,
  entryDir: string,
): Promise<
  | { status: "entry"; entry: ManagedAgentConfigBackupEntry }
  | { status: "corrupt" }
  | { status: "skip" }
> {
  const dirStat = await lstatOrNull(entryDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { status: "corrupt" };
  }
  const metaPath = path.join(entryDir, AGENT_CONFIG_BACKUP_META_FILE);
  const metaStat = await lstatOrNull(metaPath);
  if (metaStat) {
    if (
      metaStat.isSymbolicLink() ||
      !metaStat.isFile() ||
      metaStat.size > MAX_BACKUP_META_BYTES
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

  let children: string[];
  try {
    children = await fs.readdir(entryDir);
  } catch {
    return { status: "corrupt" };
  }
  const payloadCandidates = children.filter(
    (name) => !name.endsWith(".tmp") && name !== AGENT_CONFIG_BACKUP_META_FILE,
  );
  if (payloadCandidates.length === 0) {
    if (children.length > 0) {
      return { status: "skip" };
    }
    return { status: "corrupt" };
  }
  if (payloadCandidates.length !== 1) {
    return { status: "corrupt" };
  }
  const fileName = payloadCandidates[0];
  try {
    assertSafePayloadFileName(fileName);
  } catch {
    return { status: "corrupt" };
  }
  const payloadPath = path.join(entryDir, fileName);
  const payloadStat = await lstatOrNull(payloadPath);
  const encrypted = fileName.endsWith(".enc");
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
      createdAt: deriveLegacyCreatedAt(entryId, payloadStat.mtimeMs),
      legacy: true,
      targetKey: `legacy:${fileName}`,
    },
  };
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
 * 只读扫描并列出集中备份目录中的所有或指定 Agent 备份条目，坏元数据安全降级跳过而不崩溃。
 *
 * @param options - 备份根目录与可选 Agent ID 过滤条件
 * @returns 排序后的备份清单、总条数、总字节数与已跳过的损坏条目计数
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
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  const rootStat = await lstatOrNull(resolvedRoot);
  if (!rootStat) {
    return { entries: [], totalCount: 0, totalBytes: 0, skippedCorruptCount: 0 };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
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
    if (!SAFE_SEGMENT_PATTERN.test(agentId)) {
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
      if (!SAFE_SEGMENT_PATTERN.test(entryId)) {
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
  encryption: AgentConfigEncryption | undefined,
): Promise<boolean> {
  if (entry.sha256 !== null && entry.sha256 !== expectedSha256) {
    return false;
  }
  try {
    let actualContent: string;
    if (entry.encrypted) {
      if (!encryption) {
        return false;
      }
      actualContent = await readEncryptedConfigBackup({
        backupRoot,
        backupRef: entry.backupPath,
        encryption,
      });
    } else {
      actualContent = await readPlainConfigBackupFile(
        backupRoot,
        entry.backupPath,
      );
    }
    return sha256Hex(actualContent) === expectedSha256;
  } catch {
    return false;
  }
}

async function allocateUniqueEntryDir(
  agentDir: string,
  nowMs: number,
): Promise<{ entryId: string; entryDir: string }> {
  const baseId = String(nowMs);
  const candidate = path.join(agentDir, baseId);
  if (!(await lstatOrNull(candidate))) {
    return { entryId: baseId, entryDir: candidate };
  }
  const uniqueId = `${baseId}-${randomUUID().slice(0, 8)}`;
  return { entryId: uniqueId, entryDir: path.join(agentDir, uniqueId) };
}

/**
 * 统一创建集中 Agent 配置备份（支持加密与明文模式）：
 * - 对同一 `(agentId, sourcePath)` 最近一条有效同模式备份执行 `sha256` 去重并核验磁盘文件完整可读；
 * - 命中去重直接复用并返回 `deduplicated: true`，不再新建冗余目录；
 * - 未命中时原子写入载体文件与标准化 `backup-meta.json` 元数据清单。
 *
 * @param options - 备份写入配置
 * @returns 备份写入结果（含 `deduplicated` 标识），`content` 为 `null` 时返回 `null`
 */
export async function createManagedAgentConfigBackup(
  options: CreateManagedAgentConfigBackupOptions,
): Promise<ManagedAgentConfigBackupWriteResult | null> {
  if (options.content === null) {
    return null;
  }
  const contentBytes = Buffer.byteLength(options.content, "utf8");
  if (contentBytes > MAX_BACKUP_CONTENT_BYTES) {
    throw new Error("AGENT_CONFIG_BACKUP_SIZE_INVALID");
  }
  const agentId = assertSafeSegment(options.agentId);
  const resolvedSourcePath = normalizeSourcePath(options.sourcePath);
  const baseName = assertSafePayloadFileName(path.basename(resolvedSourcePath));
  const isEncrypted = options.mode === "encrypted";
  let payloadFileName = baseName;
  let encryption: AgentConfigEncryption | undefined;
  if (isEncrypted) {
    encryption = requireEncryption(options.encryption);
    payloadFileName = `${baseName}.enc`;
  }
  const resolvedRoot = path.resolve(options.backupRoot);
  await assertBackupRootAndSegmentsSafe(
    resolvedRoot,
    path.join(resolvedRoot, agentId),
  );

  const digest = sha256Hex(options.content);
  const targetKey = normalizeTargetKey(resolvedSourcePath);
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
    return entry.fileName === payloadFileName;
  });

  if (
    latestSameTarget &&
    (await verifyEntryMatchesContent(
      resolvedRoot,
      latestSameTarget,
      digest,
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
  await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
  const { entryId, entryDir } = await allocateUniqueEntryDir(
    agentDir,
    now.getTime(),
  );
  const payloadPath = path.join(entryDir, payloadFileName);
  const metaPath = path.join(entryDir, AGENT_CONFIG_BACKUP_META_FILE);
  await assertBackupRootAndSegmentsSafe(resolvedRoot, payloadPath);
  await fs.mkdir(entryDir, { recursive: true, mode: 0o700 });

  let payloadText = options.content;
  if (isEncrypted && encryption) {
    const persisted: PersistedEncryptedBackup = {
      version: AGENT_CONFIG_BACKUP_VERSION,
      payload: encryption.encryptString(options.content).toString("base64"),
    };
    payloadText = JSON.stringify(persisted);
  }

  const createdAt = now.toISOString();
  const backupId = `${agentId}/${entryId}`;
  const metadata: PersistedBackupMetadata = {
    version: AGENT_CONFIG_BACKUP_VERSION,
    kind: "agent-config-backup",
    backupId,
    agentId,
    entryId,
    sourcePath: resolvedSourcePath,
    fileName: payloadFileName,
    encrypted: isEncrypted,
    sha256: digest,
    contentBytes,
    createdAt,
  };

  try {
    await atomicWriteRestricted(payloadPath, payloadText, 0o600);
    await atomicWriteRestricted(metaPath, JSON.stringify(metadata, null, 2), 0o600);
  } catch (error) {
    await fs.rm(entryDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  const payloadStat = await fs.lstat(payloadPath);
  const metaStat = await fs.lstat(metaPath);
  return {
    backupId,
    agentId,
    entryId,
    backupPath: payloadPath,
    entryDir,
    sourcePath: resolvedSourcePath,
    fileName: payloadFileName,
    encrypted: isEncrypted,
    sha256: digest,
    contentBytes,
    sizeBytes: payloadStat.size + metaStat.size,
    createdAt,
    legacy: false,
    targetKey,
    deduplicated: false,
  };
}

/**
 * 从磁盘源文件读取正文并创建统一明文集中备份（拒绝符号链接源文件，不存在时返回 `null`）。
 *
 * @param options - 集中备份根目录、Agent ID 与源文件路径
 * @returns 备份写入结果或 `null`
 */
export async function createPlainConfigBackupFromFile(
  options: CreatePlainConfigBackupFromFileOptions,
): Promise<ManagedAgentConfigBackupWriteResult | null> {
  const resolvedSourcePath = normalizeSourcePath(options.sourcePath);
  if (hasUnsafeEnvironmentRootSymlink(resolvedSourcePath)) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  const sourceStat = await lstatOrNull(resolvedSourcePath);
  if (!sourceStat) {
    return null;
  }
  if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  if (sourceStat.size > MAX_BACKUP_CONTENT_BYTES) {
    throw new Error("AGENT_CONFIG_BACKUP_SIZE_INVALID");
  }
  const content = await fs.readFile(resolvedSourcePath, "utf8");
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
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  const parts = backupId.split("/");
  if (parts.length !== 2) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  return {
    agentId: assertSafeSegment(parts[0]),
    entryId: assertSafeSegment(parts[1]),
  };
}

/**
 * 删除指定 `backupId` 的集中备份条目，严格拒绝越界、软链与正在写入中的活跃事务目录。
 *
 * @param options - 备份根目录与目标 `backupId`
 * @returns 删除结果及释放字节数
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
    return { deleted: false, freedBytes: 0 };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  if (await hasActiveBackupTempFiles(entryDir)) {
    throw new Error("AGENT_CONFIG_BACKUP_IN_PROGRESS");
  }
  let freedBytes = 0;
  const children = await fs.readdir(entryDir);
  for (const child of children) {
    const childStat = await lstatOrNull(path.join(entryDir, child));
    if (childStat && childStat.isFile()) {
      freedBytes += childStat.size;
    }
  }
  await fs.rm(entryDir, { recursive: true, force: true });
  return { deleted: true, freedBytes };
}

/**
 * 受控恢复指定集中备份到目标配置文件：
 * 1. 先校验备份完整性与目标路径安全（拒软链逃逸）；
 * 2. 若目标文件当前存在，先自动创建同模式最新安全点备份，安全点失败即中止覆盖；
 * 3. 原子写回目标文件并保留既有文件权限。
 *
 * @param options - 恢复参数、目标路径（存量旧目录必传）与可选加密器
 * @returns 恢复结果及自动创建的安全点信息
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
  if (inspected.status !== "entry") {
    throw new Error("AGENT_CONFIG_BACKUP_INVALID");
  }
  const entry = inspected.entry;

  let rawTargetPath = options.targetPath;
  if (!rawTargetPath && entry.sourcePath) {
    rawTargetPath = entry.sourcePath;
  }
  if (!rawTargetPath) {
    throw new Error("AGENT_CONFIG_BACKUP_TARGET_REQUIRED");
  }
  const resolvedTarget = normalizeSourcePath(rawTargetPath);
  if (hasUnsafeEnvironmentRootSymlink(resolvedTarget)) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }

  let restoredContent: string;
  if (entry.encrypted) {
    restoredContent = await readEncryptedConfigBackup({
      backupRoot: resolvedRoot,
      backupRef: entry.backupPath,
      encryption: requireEncryption(options.encryption),
    });
  } else {
    restoredContent = await readPlainConfigBackupFile(
      resolvedRoot,
      entry.backupPath,
    );
  }
  const restoredSha256 = sha256Hex(restoredContent);
  if (entry.sha256 !== null && restoredSha256 !== entry.sha256) {
    throw new Error("AGENT_CONFIG_BACKUP_INVALID");
  }

  let safetyBackupId: string | null = null;
  let safetyBackupPath: string | null = null;
  let safetyBackupDeduplicated = false;
  let existingMode = 0o600;
  const targetStat = await lstatOrNull(resolvedTarget);
  if (targetStat) {
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
    }
    existingMode = targetStat.mode & 0o777;
    const currentContent = await fs.readFile(resolvedTarget, "utf8");
    let backupMode: "encrypted" | "plain" = "plain";
    if (entry.encrypted) {
      backupMode = "encrypted";
    }
    const safety = await createManagedAgentConfigBackup({
      backupRoot: resolvedRoot,
      agentId,
      sourcePath: resolvedTarget,
      content: currentContent,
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

  await fs.mkdir(path.dirname(resolvedTarget), { recursive: true });
  if (hasUnsafeEnvironmentRootSymlink(resolvedTarget)) {
    throw new Error("AGENT_CONFIG_BACKUP_PATH_INVALID");
  }
  await atomicWriteRestricted(resolvedTarget, restoredContent, existingMode);

  return {
    restoredPath: resolvedTarget,
    restoredBackupId: entry.backupId,
    safetyBackupId,
    safetyBackupPath,
    safetyBackupDeduplicated,
    contentBytes: Buffer.byteLength(restoredContent, "utf8"),
    sha256: restoredSha256,
  };
}
