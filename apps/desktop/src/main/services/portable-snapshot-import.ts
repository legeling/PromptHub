import fs from "node:fs";
import path from "node:path";

import { migrateLegacyPortableSnapshot } from "@prompthub/core/legacy-portable-snapshot";
import {
  extractZip64Archive,
  extractZip64Sync,
  PORTABLE_SNAPSHOT_MANIFEST_FILE_NAME,
  PORTABLE_SNAPSHOT_MAX_BYTES,
  PORTABLE_SNAPSHOT_MAX_DEPTH,
  PORTABLE_SNAPSHOT_MAX_ENTRIES,
  PORTABLE_SNAPSHOT_MAX_FILE_BYTES,
  readPortableSnapshot,
  type PortableSnapshotLimits,
  type PortableSnapshotResult,
} from "@prompthub/core";

const DEFAULT_MAX_ENTRIES = PORTABLE_SNAPSHOT_MAX_ENTRIES;
const DEFAULT_MAX_BYTES = PORTABLE_SNAPSHOT_MAX_BYTES;
const DEFAULT_MAX_FILE_BYTES = PORTABLE_SNAPSHOT_MAX_FILE_BYTES;
const DEFAULT_MAX_DEPTH = PORTABLE_SNAPSHOT_MAX_DEPTH;
const ZIP_OVERHEAD_BYTES = 64 * 1024 * 1024;
const PORTABLE_MANIFEST_FILE_NAME = PORTABLE_SNAPSHOT_MANIFEST_FILE_NAME;

/** 解压便携快照 ZIP / ZIP64 归档的参数。 */
export interface ExtractPortableSnapshotZipOptions {
  sourcePath: string;
  destinationPath: string;
  limits?: PortableSnapshotLimits;
}

/**
 * 校验正安全整型上限参数。
 *
 * @param value - 待校验数值
 * @param name - 参数名称
 * @returns 校验通过的正整数
 * @throws {Error} 当数值不是正安全整数时抛出异常
 */
function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

/**
 * 合并默认与调用方传入的解压容量与安全上限。
 *
 * @param limits - 可选上限覆写
 * @returns 完整上限配置对象
 * @throws {Error} 当任一上限参数非法时抛出异常
 */
function resolveLimits(
  limits: PortableSnapshotLimits = {},
): Required<PortableSnapshotLimits> {
  return {
    maxEntries: positiveInteger(
      limits.maxEntries ?? DEFAULT_MAX_ENTRIES,
      "maxEntries",
    ),
    maxBytes: positiveInteger(limits.maxBytes ?? DEFAULT_MAX_BYTES, "maxBytes"),
    maxFileBytes: positiveInteger(
      limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      "maxFileBytes",
    ),
    maxDepth: positiveInteger(limits.maxDepth ?? DEFAULT_MAX_DEPTH, "maxDepth"),
  };
}

/**
 * 校验归档源文件为常规文件且未超出归档体积上限。
 *
 * @param sourcePath - 归档文件路径
 * @param maxBytes - 解压体积上限
 * @throws {Error} 当源文件为符号链接、非常规文件或体积越界时抛出异常
 */
function assertRegularSource(sourcePath: string, maxBytes: number): void {
  const stats = fs.lstatSync(sourcePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Portable ZIP source is not a regular file: ${sourcePath}`);
  }
  if (stats.size > maxBytes + ZIP_OVERHEAD_BYTES) {
    throw new Error(`Portable ZIP exceeds compressed size limit: ${sourcePath}`);
  }
}

/**
 * 解压后按清单校验快照完整性（兼容旧版无 manifest 的便携快照迁移）。
 *
 * @param destinationPath - 已解压的目标目录
 * @param limits - 校验上限
 * @returns 已校验的便携快照结果
 * @throws {Error} 当清单或条目 SHA-256 校验失败时抛出异常
 */
function finalizeExtractedSnapshot(
  destinationPath: string,
  limits: Required<PortableSnapshotLimits>,
): PortableSnapshotResult {
  if (fs.existsSync(path.join(destinationPath, PORTABLE_MANIFEST_FILE_NAME))) {
    return readPortableSnapshot(destinationPath, limits);
  }
  return migrateLegacyPortableSnapshot(destinationPath, limits);
}

/**
 * 同步流式解压并校验便携快照归档（同时兼容 >4 GiB ZIP64 与 v0.6.4 及更早经典 ZIP）。
 *
 * @param options - 源归档路径、目标目录与安全上限
 * @returns 已通过 SHA-256 与一致性校验的便携快照结果
 * @throws {Error} 当归档损坏、路径越界、超限或清单校验失败时抛出异常并清理目标目录
 */
export function extractPortableSnapshotZip(
  options: ExtractPortableSnapshotZipOptions,
): PortableSnapshotResult {
  const limits = resolveLimits(options.limits);
  const sourcePath = path.resolve(options.sourcePath);
  const destinationPath = path.resolve(options.destinationPath);
  assertRegularSource(sourcePath, limits.maxBytes);
  if (fs.existsSync(destinationPath)) {
    throw new Error(
      `Portable ZIP extraction destination already exists: ${destinationPath}`,
    );
  }

  let extracted = false;
  try {
    extractZip64Sync(sourcePath, destinationPath, {
      maxEntries: limits.maxEntries,
      maxBytes: limits.maxBytes,
      maxFileBytes: limits.maxFileBytes,
      maxDepth: limits.maxDepth,
    });
    extracted = true;
    return finalizeExtractedSnapshot(destinationPath, limits);
  } catch (error) {
    if (extracted) {
      fs.rmSync(destinationPath, { recursive: true, force: true });
    }
    throw error;
  }
}

/**
 * 异步流式解压并校验便携快照归档（供异步恢复流程使用，支持 >4 GiB ZIP64 且不阻塞主进程事件循环）。
 *
 * @param options - 源归档路径、目标目录与安全上限
 * @returns 已通过 SHA-256 与一致性校验的便携快照结果
 * @throws {Error} 当归档损坏、路径越界、超限或清单校验失败时抛出异常并清理目标目录
 */
export async function extractPortableSnapshotZipAsync(
  options: ExtractPortableSnapshotZipOptions,
): Promise<PortableSnapshotResult> {
  const limits = resolveLimits(options.limits);
  const sourcePath = path.resolve(options.sourcePath);
  const destinationPath = path.resolve(options.destinationPath);
  assertRegularSource(sourcePath, limits.maxBytes);
  if (fs.existsSync(destinationPath)) {
    throw new Error(
      `Portable ZIP extraction destination already exists: ${destinationPath}`,
    );
  }

  let extracted = false;
  try {
    await extractZip64Archive(sourcePath, destinationPath, {
      maxEntries: limits.maxEntries,
      maxBytes: limits.maxBytes,
      maxFileBytes: limits.maxFileBytes,
      maxDepth: limits.maxDepth,
    });
    extracted = true;
    return finalizeExtractedSnapshot(destinationPath, limits);
  } catch (error) {
    if (extracted) {
      await fs.promises.rm(destinationPath, { recursive: true, force: true });
    }
    throw error;
  }
}
