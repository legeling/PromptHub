import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { hasUnsafeEnvironmentRootSymlink } from "../platform-paths";

export const AGENT_CONFIG_BACKUP_META_FILE = "backup-meta.json";
export const TEMP_FILE_SUFFIX = ".tmp";
export const STAGING_DIR_PREFIX = ".staging-";
export const ENCRYPTED_FILE_SUFFIX = ".enc";
export const DEFAULT_FILE_MODE = 0o600;
export const DEFAULT_DIR_MODE = 0o700;
export const MAX_ENTRY_ALLOCATION_ATTEMPTS = 16;

const MAX_ENTRY_SCAN_DEPTH = 16;
const MAX_ENTRY_SCAN_NODES = 1024;
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const DIGITS_ONLY_PATTERN = /^\d+$/u;
const PATH_SPLIT_PATTERN = /[\\/]/u;

export const ERR_BACKUP_PATH_INVALID = "AGENT_CONFIG_BACKUP_PATH_INVALID";
export const ERR_BACKUP_ENCODING_INVALID =
  "AGENT_CONFIG_BACKUP_ENCODING_INVALID";

export interface EntryDirectoryTopLevelFile {
  name: string;
  size: number;
}

export interface EntryDirectoryStructure {
  hasSymlink: boolean;
  hasTempFiles: boolean;
  hasUnexpectedSubdirs: boolean;
  hasNonRegularFiles: boolean;
  exceededLimits: boolean;
  topLevelFiles: EntryDirectoryTopLevelFile[];
  totalFileBytes: number;
}

/**
 * 计算原始字节缓冲区的 SHA-256 十六进制摘要，确保明文与非 UTF-8 字节逐字节一致。
 *
 * @param content - 待计算摘要的原始字节缓冲区
 * @returns 小写 64 位十六进制 SHA-256 摘要
 * @throws {never} 本函数不主动抛出异常
 */
export function sha256HexBuffer(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * 将字符串或原始字节缓冲区统一转换为 `Buffer`，避免明文路径发生二次编码转换。
 *
 * @param content - 字符串或原始字节缓冲区
 * @returns 对应的原始字节缓冲区
 * @throws {never} 本函数不主动抛出异常
 */
export function toContentBuffer(content: string | Buffer): Buffer {
  if (Buffer.isBuffer(content)) {
    return content;
  }
  return Buffer.from(content, "utf8");
}

/**
 * 严格按 UTF-8（保留 BOM 且启用 `fatal` 校验）将字节解码为字符串。
 * 加密通道底层依赖字符串加密接口，必须先确认可无损往返，否则 fail-closed 中止覆盖。
 *
 * @param content - 待解码的原始字节缓冲区
 * @returns 无损往返验证通过的 UTF-8 字符串
 * @throws {Error} 字节不是合法 UTF-8 或无法逐字节往返时抛出 `AGENT_CONFIG_BACKUP_ENCODING_INVALID`
 */
export function decodeStrictUtf8Buffer(content: Buffer): string {
  let decoded: string;
  try {
    const decoder = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    });
    decoded = decoder.decode(content);
  } catch {
    throw new Error(ERR_BACKUP_ENCODING_INVALID);
  }
  if (!Buffer.from(decoded, "utf8").equals(content)) {
    throw new Error(ERR_BACKUP_ENCODING_INVALID);
  }
  return decoded;
}

/**
 * 校验路径是否为规范绝对路径：不含 null byte、不含 `.` 或 `..` 遍历段且与 `path.resolve` 完全一致。
 *
 * @param candidate - 待校验路径字符串
 * @returns 满足全部规范要求时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isCanonicalAbsolutePath(candidate: string): boolean {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    return false;
  }
  if (candidate.includes("\0")) {
    return false;
  }
  if (!path.isAbsolute(candidate)) {
    return false;
  }
  const segments = candidate.split(PATH_SPLIT_PATTERN);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      return false;
    }
  }
  return path.resolve(candidate) === candidate;
}

/**
 * 校验并规范化外部配置源路径。
 *
 * @param sourcePath - 待备份或恢复的配置源路径
 * @returns 规范绝对路径
 * @throws {Error} 路径为空或包含 null byte 时抛出 `AGENT_CONFIG_BACKUP_PATH_INVALID`
 */
export function normalizeSourcePath(sourcePath: string): string {
  if (typeof sourcePath !== "string" || sourcePath.trim().length === 0) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  if (sourcePath.includes("\0")) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  return path.resolve(sourcePath);
}

/**
 * 计算按平台大小写规则归一化的目标路径分组键。
 *
 * @param sourcePath - 源配置文件路径
 * @returns 用于去重与裁剪分组的稳定目标键
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeTargetKey(sourcePath: string): string {
  const resolved = path.resolve(sourcePath);
  if (process.platform === "win32") {
    return resolved.toLowerCase();
  }
  return resolved;
}

/**
 * 校验 `agentId` 或 `entryId` 路径段是否符合安全白名单字符集。
 *
 * @param segment - 单级目录名
 * @returns 通过校验的目录段
 * @throws {Error} 含非法字符或路径分隔符时抛出 `AGENT_CONFIG_BACKUP_PATH_INVALID`
 */
export function assertSafeSegment(segment: string): string {
  if (!SAFE_SEGMENT_PATTERN.test(segment)) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  return segment;
}

/**
 * 判断目录段是否符合安全命名白名单。
 *
 * @param segment - 单级目录名
 * @returns 符合白名单时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isSafeSegment(segment: string): boolean {
  return SAFE_SEGMENT_PATTERN.test(segment);
}

/**
 * 判断目录名是否为并发写入阶段使用的内部 `.staging-*.tmp` 暂存目录。
 *
 * @param entryName - Agent 备份目录下的子项名称
 * @returns 属于活动暂存目录时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isStagingEntryName(entryName: string): boolean {
  return (
    entryName.startsWith(STAGING_DIR_PREFIX) &&
    entryName.endsWith(TEMP_FILE_SUFFIX)
  );
}

/**
 * 校验备份载体文件名不包含分隔符、保留名、元数据名或 `.tmp` 后缀。
 *
 * @param baseName - 载体文件名
 * @returns 合法载体文件名
 * @throws {Error} 文件名非法时抛出 `AGENT_CONFIG_BACKUP_PATH_INVALID`
 */
export function assertSafePayloadFileName(baseName: string): string {
  if (
    !baseName ||
    baseName === "." ||
    baseName === ".." ||
    baseName === AGENT_CONFIG_BACKUP_META_FILE ||
    baseName.includes("/") ||
    baseName.includes("\\") ||
    baseName.includes("\0") ||
    baseName.endsWith(TEMP_FILE_SUFFIX)
  ) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
  return baseName;
}

/**
 * 断言候选路径位于指定集中备份根目录内部，阻断目录穿越。
 *
 * @param rootPath - 集中备份根目录
 * @param candidatePath - 待访问候选路径
 * @throws {Error} 候选路径逃逸出根目录时抛出 `AGENT_CONFIG_BACKUP_PATH_INVALID`
 */
export function assertInsideBackupRoot(
  rootPath: string,
  candidatePath: string,
): void {
  const root = path.resolve(rootPath);
  const candidate = path.resolve(candidatePath);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
  }
}

/**
 * 安全执行 `fs.lstat`，路径不存在时返回 `null`，其余 I/O 异常原样上抛。
 *
 * @param targetPath - 待检测路径
 * @returns 文件状态对象或 `null`
 * @throws {Error} 非 `ENOENT` 的文件系统错误
 */
export async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * 校验备份根目录及从根到候选路径的每一级已存在路径段均无符号链接逃逸。
 *
 * @param backupRoot - 集中备份根目录
 * @param candidatePath - 根目录内的候选路径
 * @throws {Error} 越界或存在符号链接段时抛出 `AGENT_CONFIG_BACKUP_PATH_INVALID`
 */
export async function assertBackupRootAndSegmentsSafe(
  backupRoot: string,
  candidatePath: string,
): Promise<void> {
  const resolvedRoot = path.resolve(backupRoot);
  const resolvedCandidate = path.resolve(candidatePath);
  assertInsideBackupRoot(resolvedRoot, resolvedCandidate);
  if (hasUnsafeEnvironmentRootSymlink(resolvedRoot)) {
    throw new Error(ERR_BACKUP_PATH_INVALID);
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
      throw new Error(ERR_BACKUP_PATH_INVALID);
    }
  }
}

/**
 * 以受限权限原子写入文件（支持原始 `Buffer` 与 UTF-8 字符串），失败时自动清理临时文件。
 *
 * @param targetPath - 最终目标文件路径
 * @param content - 待落盘的原始字节缓冲区或字符串
 * @param mode - POSIX 文件权限位，默认 `0o600`
 * @throws {Error} 写入或原子重命名失败时抛出底层文件系统错误
 */
export async function atomicWriteRestricted(
  targetPath: string,
  content: string | Buffer,
  mode = DEFAULT_FILE_MODE,
): Promise<void> {
  const tempPath = `${targetPath}.${process.pid}.${randomUUID()}${TEMP_FILE_SUFFIX}`;
  try {
    if (Buffer.isBuffer(content)) {
      await fs.writeFile(tempPath, content, { mode });
    } else {
      await fs.writeFile(tempPath, content, {
        encoding: "utf8",
        mode,
      });
    }
    await fs.rename(tempPath, targetPath);
    if (process.platform !== "win32") {
      await fs.chmod(targetPath, mode).catch(() => undefined);
    }
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * 以固定权限直接将文件写入尚未对外发布的独占 `.staging-*.tmp` 目录内。
 * 因为暂存目录本身不对外可见，直写后整目录单步 `rename` 即可保证整体原子性。
 *
 * @param targetPath - 暂存目录内的文件路径
 * @param content - 待落盘的原始字节缓冲区或字符串
 * @param mode - POSIX 文件权限位，默认 `0o600`
 * @throws {Error} 文件写入失败时抛出底层文件系统错误
 */
export async function writeRestrictedFile(
  targetPath: string,
  content: string | Buffer,
  mode = DEFAULT_FILE_MODE,
): Promise<void> {
  if (Buffer.isBuffer(content)) {
    await fs.writeFile(targetPath, content, { mode });
  } else {
    await fs.writeFile(targetPath, content, {
      encoding: "utf8",
      mode,
    });
  }
  if (process.platform !== "win32") {
    await fs.chmod(targetPath, mode).catch(() => undefined);
  }
}

/**
 * 递归安全检查单个备份条目目录的完整结构：
 * 统一识别符号链接、顶层或嵌套 `.tmp` 活动文件、异常子目录、非常规文件及扫描超限，
 * 供只读扫描、去重、裁剪保护与直接删除共用同一安全基线。
 *
 * @param entryDir - 单个备份条目目录绝对路径
 * @returns 目录结构检查摘要
 * @throws {never} 内部 I/O 不可读时按异常标记 fail-closed 返回
 */
export async function inspectEntryDirectoryStructure(
  entryDir: string,
): Promise<EntryDirectoryStructure> {
  const result: EntryDirectoryStructure = {
    hasSymlink: false,
    hasTempFiles: false,
    hasUnexpectedSubdirs: false,
    hasNonRegularFiles: false,
    exceededLimits: false,
    topLevelFiles: [],
    totalFileBytes: 0,
  };

  let visitedNodes = 0;

  const visit = async (currentDir: string, depth: number): Promise<void> => {
    if (depth > MAX_ENTRY_SCAN_DEPTH) {
      result.exceededLimits = true;
      return;
    }
    let children: string[];
    try {
      children = await fs.readdir(currentDir);
    } catch {
      result.hasNonRegularFiles = true;
      return;
    }

    for (const child of children) {
      visitedNodes += 1;
      if (visitedNodes > MAX_ENTRY_SCAN_NODES) {
        result.exceededLimits = true;
        return;
      }

      const isTempName = child.endsWith(TEMP_FILE_SUFFIX);
      if (isTempName) {
        result.hasTempFiles = true;
      }

      const childPath = path.join(currentDir, child);
      let stat: Stats | null;
      try {
        stat = await lstatOrNull(childPath);
      } catch {
        result.hasNonRegularFiles = true;
        return;
      }
      if (!stat) {
        continue;
      }
      if (stat.isSymbolicLink()) {
        result.hasSymlink = true;
        return;
      }
      if (stat.isDirectory()) {
        if (!isTempName) {
          result.hasUnexpectedSubdirs = true;
        }
        await visit(childPath, depth + 1);
        if (result.hasSymlink || result.exceededLimits) {
          return;
        }
        continue;
      }
      if (!stat.isFile()) {
        result.hasNonRegularFiles = true;
        continue;
      }

      result.totalFileBytes += stat.size;
      if (depth === 0 && !isTempName) {
        result.topLevelFiles.push({
          name: child,
          size: stat.size,
        });
      }
    }
  };

  await visit(entryDir, 0);
  return result;
}

/**
 * 递归检测备份条目目录（含所有嵌套子目录）中是否存在正在写入的 `.tmp` 活动文件或目录。
 *
 * @param entryDir - 单个备份条目目录绝对路径
 * @returns 存在任一顶层或嵌套 `.tmp` 项时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export async function hasActiveBackupTempFiles(
  entryDir: string,
): Promise<boolean> {
  const dirStat = await lstatOrNull(entryDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return false;
  }
  const structure = await inspectEntryDirectoryStructure(entryDir);
  return structure.hasTempFiles;
}

/**
 * 从存量无元数据旧目录名或文件 `mtimeMs` 推导合法 ISO 创建时间：
 * - 若目录名前缀为纯数字，严格校验 `Number.isSafeInteger`、`> 0` 且处于合法 JS `Date` 范围；
 * - 超界数字时间戳返回 `null`（交由调用方单条跳过并计入损坏计数，绝不抛 `Invalid time value` 阻断整体流程）；
 * - 非数字前缀旧目录回退至校验后的 `mtimeMs`。
 *
 * @param entryId - 旧备份目录名
 * @param mtimeMs - 载体文件修改时间毫秒数
 * @returns 合法 ISO 时间字符串，或在时间戳非法时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function deriveLegacyCreatedAt(
  entryId: string,
  mtimeMs: number,
): string | null {
  const prefix = entryId.split("-")[0] ?? "";
  if (DIGITS_ONLY_PATTERN.test(prefix)) {
    const parsed = Number(prefix);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return null;
    }
    const parsedDate = new Date(parsed);
    if (Number.isNaN(parsedDate.getTime())) {
      return null;
    }
    return parsedDate.toISOString();
  }

  if (!Number.isFinite(mtimeMs)) {
    return null;
  }
  const fallbackDate = new Date(mtimeMs);
  if (Number.isNaN(fallbackDate.getTime())) {
    return null;
  }
  return fallbackDate.toISOString();
}
