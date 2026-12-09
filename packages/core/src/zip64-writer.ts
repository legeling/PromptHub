import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

import {
  encodeDosDateTime,
  selectZipCompressionMethod,
  toSafeFileOffset,
  ZIP32_MAX_UINT16,
  ZIP32_MAX_UINT16_BIGINT,
  ZIP32_MAX_UINT32,
  ZIP32_MAX_UINT32_BIGINT,
  ZIP64_EOCD_BODY_SIZE,
  ZIP64_EOCD_LOCATOR_SIZE,
  ZIP64_EOCD_SIZE,
  ZIP64_EXTRA_HEADER_ID,
  ZIP64_LFH_EXTRA_DATA_SIZE,
  ZIP64_LFH_EXTRA_TOTAL_SIZE,
  ZIP64_LFH_PREALLOC_THRESHOLD_BIGINT,
  ZIP_CENTRAL_DIR_HEADER_SIZE,
  ZIP_COMPRESSION_DEFLATE,
  ZIP_COMPRESSION_STORE,
  ZIP_DEFAULT_DEFLATE_LEVEL,
  ZIP_EOCD_SIZE,
  ZIP_FLAG_UTF8,
  ZIP_HOST_OS_UNIX,
  ZIP_LOCAL_HEADER_SIZE,
  ZIP_SIG_CENTRAL_DIR_HEADER,
  ZIP_SIG_EOCD,
  ZIP_SIG_LOCAL_FILE_HEADER,
  ZIP_SIG_ZIP64_EOCD,
  ZIP_SIG_ZIP64_EOCD_LOCATOR,
  ZIP_STREAM_CHUNK_BYTES,
  ZIP_UNIX_REGULAR_FILE_ATTRS,
  ZIP_VERSION_STANDARD,
  ZIP_VERSION_ZIP64,
  type ZipCompressionMethod,
} from "./zip64-constants";

/** 源文件在备份规划与流式写入期间被并发修改、替换或删除时返回的错误码。 */
export const ZIP64_ERROR_SOURCE_MODIFIED = "SNAPSHOT_CONCURRENT_MODIFICATION";

/** 规划期冻结的源文件元数据指纹（用于流式写入前后的并发篡改防护）。 */
export interface Zip64SourceFileStat {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

/**
 * 源文件在 DB 快照与归档流式写入之间发生修改、替换或删除时抛出的结构化错误。
 */
export class Zip64SourceModifiedError extends Error {
  public readonly code = ZIP64_ERROR_SOURCE_MODIFIED;
  public readonly sourcePath: string;

  /**
   * 构造源文件并发修改错误。
   *
   * @param sourcePath - 发生变化的源文件路径
   * @param reason - 具体变化阶段或原因描述
   * @throws {Error} 本构造函数不主动抛出异常
   */
  public constructor(sourcePath: string, reason: string) {
    super(
      `Snapshot source file was modified concurrently (${reason}): ${sourcePath}`,
    );
    this.name = "Zip64SourceModifiedError";
    this.sourcePath = sourcePath;
  }
}

/** 写入单个归档条目时的可选参数。 */
export interface Zip64EntryOptions {
  /** 显式指定压缩方式；未指定时按路径扩展名自动选择。 */
  compressionMethod?: ZipCompressionMethod;
  /** 文件修改时间；未指定时使用当前时间或源文件 mtime。 */
  modifiedAt?: Date;
  /** 每写出源数据块后的增量字节回调（用于平滑推送进度）。 */
  onChunkRead?: (bytesDelta: number) => void;
  /** 是否在写入文件前后执行元数据一致性校验（防止备份中途源文件被篡改）。 */
  verifySourceUnchanged?: boolean;
  /** 规划期冻结的源文件元数据指纹；传入时在打开句柄后与读取结束前双重核对 `fstat` 与 `lstat`。 */
  expectedSourceStat?: Zip64SourceFileStat;
  /** 仅用于流式生成器场景：预估原始字节数以决定是否预留 LFH ZIP64 扩展区。 */
  expectedSizeBytes?: bigint;
}

/** 单个归档条目写入完成后的摘要。 */
export interface Zip64WrittenEntrySummary {
  archivePath: string;
  compressionMethod: ZipCompressionMethod;
  compressedSize: bigint;
  uncompressedSize: bigint;
  crc32: number;
  sha256: string;
  localHeaderOffset: bigint;
  usedZip64: boolean;
}

/** 整个 ZIP64 归档完成后的摘要。 */
export interface Zip64FinalizeResult {
  entryCount: number;
  archiveSizeBytes: bigint;
  centralDirOffset: bigint;
  centralDirSize: bigint;
  usedZip64: boolean;
}

/** 创建 ZIP64 写入器时的配置项。 */
export interface Zip64FileWriterOptions {
  /** 强制所有记录按 ZIP64 格式输出（用于边界测试与兼容验证）。 */
  forceZip64?: boolean;
  /** DEFLATE 压缩等级（默认 1 级）。 */
  deflateLevel?: number;
  /** 流式读取块大小（默认 1 MiB）。 */
  chunkBytes?: number;
}

interface CentralDirEntryRecord {
  nameBuffer: Buffer;
  compressionMethod: ZipCompressionMethod;
  dosTime: number;
  dosDate: number;
  crc32: number;
  compressedSize: bigint;
  uncompressedSize: bigint;
  localHeaderOffset: bigint;
  hasZip64LfhExtra: boolean;
}

/**
 * 校验归档内条目路径为合法的 POSIX 相对路径，防止目录穿越与控制字符污染。
 *
 * @param archivePath - 归档内相对路径
 * @returns UTF-8 编码后的文件名缓冲
 * @throws {Error} 当路径为空、包含非法字符或越出归档根目录时抛出异常
 */
function encodeValidatedEntryName(archivePath: string): Buffer {
  if (
    typeof archivePath !== "string" ||
    archivePath.length === 0 ||
    archivePath.includes("\\") ||
    archivePath.includes("\0") ||
    /[\u0000-\u001f\u007f]/u.test(archivePath) ||
    path.posix.isAbsolute(archivePath)
  ) {
    throw new Error(`Invalid ZIP64 archive entry path: ${archivePath}`);
  }

  const normalized = path.posix.normalize(archivePath);
  if (
    normalized !== archivePath ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    throw new Error(`Unsafe ZIP64 archive entry path: ${archivePath}`);
  }

  const encoded = Buffer.from(archivePath, "utf8");
  if (encoded.length > ZIP32_MAX_UINT16) {
    throw new Error(`ZIP64 archive entry path exceeds 65535 bytes: ${archivePath}`);
  }

  return encoded;
}

/**
 * 提取文件 `fs.Stats` 中用于并发篡改校验的不可变元数据指纹。
 *
 * @param stats - 文件状态对象
 * @returns 包含大小、修改时间、状态变更时间与 inode 的指纹对象
 * @throws {Error} 本函数不主动抛出异常
 */
export function extractZip64SourceFileStat(
  stats: fs.Stats,
): Zip64SourceFileStat {
  return {
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    ino: stats.ino,
  };
}

/**
 * 判断实际文件状态是否与规划期冻结的元数据指纹完全一致。
 *
 * @param actual - 当前 `fstat` 或 `lstat` 获取的状态对象
 * @param expected - 规划期冻结的元数据指纹
 * @returns 是否完全一致
 * @throws {Error} 本函数不主动抛出异常
 */
function isSourceStatMatching(
  actual: fs.Stats,
  expected: Zip64SourceFileStat,
): boolean {
  return (
    actual.size === expected.size &&
    actual.mtimeMs === expected.mtimeMs &&
    actual.ctimeMs === expected.ctimeMs &&
    actual.ino === expected.ino
  );
}

/**
 * 判断异常是否为文件不存在错误（ENOENT）。
 *
 * @param error - 捕获到的异常对象
 * @returns 是否为 ENOENT
 * @throws {Error} 本函数不主动抛出异常
 */
function isNotFoundError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/**
 * 将整个缓冲完整写入文件句柄指定偏移，处理底层可能出现的短写（partial write）。
 *
 * @param handle - 已打开的可写文件句柄
 * @param buffer - 待写入字节缓冲
 * @param position - 目标文件起始偏移（BigInt）
 * @throws {Error} 当文件偏移越界或底层写入失败时抛出异常
 */
async function writeAllAt(
  handle: fs.promises.FileHandle,
  buffer: Uint8Array,
  position: bigint,
): Promise<void> {
  let writtenTotal = 0;
  while (writtenTotal < buffer.byteLength) {
    const targetOffset = toSafeFileOffset(
      position + BigInt(writtenTotal),
      "write position",
    );
    const result = await handle.write(
      buffer,
      writtenTotal,
      buffer.byteLength - writtenTotal,
      targetOffset,
    );
    if (result.bytesWritten <= 0) {
      throw new Error("Unexpected zero-byte write while generating ZIP64 archive");
    }
    writtenTotal += result.bytesWritten;
  }
}

/**
 * 构造本地文件头（LFH）及可选的 20 字节 ZIP64 扩展区。
 *
 * @param params - 本地文件头构造参数
 * @returns 完整的本地文件头缓冲
 * @throws {Error} 本函数不主动抛出异常
 */
function buildLocalFileHeader(params: {
  nameBuffer: Buffer;
  compressionMethod: ZipCompressionMethod;
  dosTime: number;
  dosDate: number;
  hasZip64Extra: boolean;
}): Buffer {
  let extraLength = 0;
  let versionNeeded = ZIP_VERSION_STANDARD;
  if (params.hasZip64Extra) {
    extraLength = ZIP64_LFH_EXTRA_TOTAL_SIZE;
    versionNeeded = ZIP_VERSION_ZIP64;
  }

  const header = Buffer.alloc(
    ZIP_LOCAL_HEADER_SIZE + params.nameBuffer.length + extraLength,
  );
  header.writeUInt32LE(ZIP_SIG_LOCAL_FILE_HEADER, 0);
  header.writeUInt16LE(versionNeeded, 4);
  header.writeUInt16LE(ZIP_FLAG_UTF8, 6);
  header.writeUInt16LE(params.compressionMethod, 8);
  header.writeUInt16LE(params.dosTime, 10);
  header.writeUInt16LE(params.dosDate, 12);
  header.writeUInt32LE(0, 14);
  if (params.hasZip64Extra) {
    header.writeUInt32LE(ZIP32_MAX_UINT32, 18);
    header.writeUInt32LE(ZIP32_MAX_UINT32, 22);
  } else {
    header.writeUInt32LE(0, 18);
    header.writeUInt32LE(0, 22);
  }
  header.writeUInt16LE(params.nameBuffer.length, 26);
  header.writeUInt16LE(extraLength, 28);
  params.nameBuffer.copy(header, ZIP_LOCAL_HEADER_SIZE);

  if (params.hasZip64Extra) {
    const extraOffset = ZIP_LOCAL_HEADER_SIZE + params.nameBuffer.length;
    header.writeUInt16LE(ZIP64_EXTRA_HEADER_ID, extraOffset);
    header.writeUInt16LE(ZIP64_LFH_EXTRA_DATA_SIZE, extraOffset + 2);
    header.writeBigUInt64LE(0n, extraOffset + 4);
    header.writeBigUInt64LE(0n, extraOffset + 12);
  }

  return header;
}

/**
 * 按 PKWARE APPNOTE 4.5.3 规范构造中央目录条目头（CDH）及其 ZIP64 扩展字段。
 *
 * @param record - 已写入条目的中央目录元数据
 * @param forceZip64 - 是否强制输出 ZIP64 扩展字段
 * @returns 中央目录条目头缓冲与是否启用了 ZIP64 标记
 * @throws {Error} 本函数不主动抛出异常
 */
function buildCentralDirectoryHeader(
  record: CentralDirEntryRecord,
  forceZip64: boolean,
): { buffer: Buffer; usedZip64: boolean } {
  const needZip64Uncompressed =
    forceZip64 || record.uncompressedSize >= ZIP32_MAX_UINT32_BIGINT;
  const needZip64Compressed =
    forceZip64 || record.compressedSize >= ZIP32_MAX_UINT32_BIGINT;
  const needZip64Offset =
    forceZip64 || record.localHeaderOffset >= ZIP32_MAX_UINT32_BIGINT;

  let extraDataSize = 0;
  if (needZip64Uncompressed) {
    extraDataSize += 8;
  }
  if (needZip64Compressed) {
    extraDataSize += 8;
  }
  if (needZip64Offset) {
    extraDataSize += 8;
  }

  let extraBuffer = Buffer.alloc(0);
  if (extraDataSize > 0) {
    extraBuffer = Buffer.alloc(4 + extraDataSize);
    extraBuffer.writeUInt16LE(ZIP64_EXTRA_HEADER_ID, 0);
    extraBuffer.writeUInt16LE(extraDataSize, 2);
    let cursor = 4;
    if (needZip64Uncompressed) {
      extraBuffer.writeBigUInt64LE(record.uncompressedSize, cursor);
      cursor += 8;
    }
    if (needZip64Compressed) {
      extraBuffer.writeBigUInt64LE(record.compressedSize, cursor);
      cursor += 8;
    }
    if (needZip64Offset) {
      extraBuffer.writeBigUInt64LE(record.localHeaderOffset, cursor);
    }
  }

  const usedZip64 = extraDataSize > 0 || record.hasZip64LfhExtra;
  let versionNeeded = ZIP_VERSION_STANDARD;
  if (usedZip64) {
    versionNeeded = ZIP_VERSION_ZIP64;
  }
  const versionMadeBy = (ZIP_HOST_OS_UNIX << 8) | versionNeeded;

  let compressed32 = Number(record.compressedSize);
  if (needZip64Compressed) {
    compressed32 = ZIP32_MAX_UINT32;
  }

  let uncompressed32 = Number(record.uncompressedSize);
  if (needZip64Uncompressed) {
    uncompressed32 = ZIP32_MAX_UINT32;
  }

  let localOffset32 = Number(record.localHeaderOffset);
  if (needZip64Offset) {
    localOffset32 = ZIP32_MAX_UINT32;
  }

  const buffer = Buffer.alloc(
    ZIP_CENTRAL_DIR_HEADER_SIZE + record.nameBuffer.length + extraBuffer.length,
  );
  buffer.writeUInt32LE(ZIP_SIG_CENTRAL_DIR_HEADER, 0);
  buffer.writeUInt16LE(versionMadeBy, 4);
  buffer.writeUInt16LE(versionNeeded, 6);
  buffer.writeUInt16LE(ZIP_FLAG_UTF8, 8);
  buffer.writeUInt16LE(record.compressionMethod, 10);
  buffer.writeUInt16LE(record.dosTime, 12);
  buffer.writeUInt16LE(record.dosDate, 14);
  buffer.writeUInt32LE(record.crc32 >>> 0, 16);
  buffer.writeUInt32LE(compressed32, 20);
  buffer.writeUInt32LE(uncompressed32, 24);
  buffer.writeUInt16LE(record.nameBuffer.length, 28);
  buffer.writeUInt16LE(extraBuffer.length, 30);
  buffer.writeUInt16LE(0, 32);
  buffer.writeUInt16LE(0, 34);
  buffer.writeUInt16LE(0, 36);
  buffer.writeUInt32LE(ZIP_UNIX_REGULAR_FILE_ATTRS, 38);
  buffer.writeUInt32LE(localOffset32, 42);
  record.nameBuffer.copy(buffer, ZIP_CENTRAL_DIR_HEADER_SIZE);
  if (extraBuffer.length > 0) {
    extraBuffer.copy(buffer, ZIP_CENTRAL_DIR_HEADER_SIZE + record.nameBuffer.length);
  }

  return {
    buffer,
    usedZip64,
  };
}

/**
 * 构造 ZIP64 结尾记录块（ZIP64 EOCD + ZIP64 EOCD 定位器 + 标准 EOCD）。
 * 当归档未触及任何 32 位/16 位上限且未强制 ZIP64 时，仅输出标准 22 字节 EOCD 以保持老版工具兼容。
 *
 * @param params - 结尾记录构造参数
 * @returns 待追加到归档末尾的字节缓冲
 * @throws {Error} 本函数不主动抛出异常
 */
function buildEndOfCentralDirectoryBlock(params: {
  entryCount: bigint;
  centralDirSize: bigint;
  centralDirOffset: bigint;
  zip64EocdOffset: bigint;
  useZip64: boolean;
  forceZip64: boolean;
}): Buffer {
  const eocd = Buffer.alloc(ZIP_EOCD_SIZE);
  eocd.writeUInt32LE(ZIP_SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);

  let eocdCount = Number(params.entryCount);
  if (params.forceZip64 || params.entryCount >= ZIP32_MAX_UINT16_BIGINT) {
    eocdCount = ZIP32_MAX_UINT16;
  }

  let eocdCdSize = Number(params.centralDirSize);
  if (params.forceZip64 || params.centralDirSize >= ZIP32_MAX_UINT32_BIGINT) {
    eocdCdSize = ZIP32_MAX_UINT32;
  }

  let eocdCdOffset = Number(params.centralDirOffset);
  if (params.forceZip64 || params.centralDirOffset >= ZIP32_MAX_UINT32_BIGINT) {
    eocdCdOffset = ZIP32_MAX_UINT32;
  }

  eocd.writeUInt16LE(eocdCount, 8);
  eocd.writeUInt16LE(eocdCount, 10);
  eocd.writeUInt32LE(eocdCdSize, 12);
  eocd.writeUInt32LE(eocdCdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  if (!params.useZip64) {
    return eocd;
  }

  const zip64Eocd = Buffer.alloc(ZIP64_EOCD_SIZE);
  const versionMadeByZip64 = (ZIP_HOST_OS_UNIX << 8) | ZIP_VERSION_ZIP64;
  zip64Eocd.writeUInt32LE(ZIP_SIG_ZIP64_EOCD, 0);
  zip64Eocd.writeBigUInt64LE(ZIP64_EOCD_BODY_SIZE, 4);
  zip64Eocd.writeUInt16LE(versionMadeByZip64, 12);
  zip64Eocd.writeUInt16LE(ZIP_VERSION_ZIP64, 14);
  zip64Eocd.writeUInt32LE(0, 16);
  zip64Eocd.writeUInt32LE(0, 20);
  zip64Eocd.writeBigUInt64LE(params.entryCount, 24);
  zip64Eocd.writeBigUInt64LE(params.entryCount, 32);
  zip64Eocd.writeBigUInt64LE(params.centralDirSize, 40);
  zip64Eocd.writeBigUInt64LE(params.centralDirOffset, 48);

  const locator = Buffer.alloc(ZIP64_EOCD_LOCATOR_SIZE);
  locator.writeUInt32LE(ZIP_SIG_ZIP64_EOCD_LOCATOR, 0);
  locator.writeUInt32LE(0, 4);
  locator.writeBigUInt64LE(params.zip64EocdOffset, 8);
  locator.writeUInt32LE(1, 16);

  return Buffer.concat([zip64Eocd, locator, eocd]);
}

/**
 * 异步流式 ZIP64 文件写入器。
 * 支持 >4 GiB 归档体积、>4 GiB 单文件、>65535 条目，通过 LFH 回填避免 Data Descriptor 歧义，
 * 并对已压缩媒体自动采用 Store（0 级）分块直写，保持 O(1) 内存占用且不阻塞事件循环。
 */
export class Zip64FileWriter {
  private readonly handle: fs.promises.FileHandle;
  private readonly forceZip64: boolean;
  private readonly deflateLevel: number;
  private readonly chunkBytes: number;
  private readonly entries: CentralDirEntryRecord[] = [];
  private cursor: bigint = 0n;
  private closed = false;
  private finalized = false;

  private constructor(
    handle: fs.promises.FileHandle,
    options: Zip64FileWriterOptions,
  ) {
    this.handle = handle;
    this.forceZip64 = Boolean(options.forceZip64);
    this.deflateLevel = options.deflateLevel ?? ZIP_DEFAULT_DEFLATE_LEVEL;
    this.chunkBytes = options.chunkBytes ?? ZIP_STREAM_CHUNK_BYTES;
  }

  /**
   * 以独占创建方式打开一个新的 ZIP64 目标文件并返回写入器实例。
   *
   * @param filePath - 目标文件路径（调用方通常传入临时 `.tmp` 路径再原子重命名）
   * @param options - 可选写入配置
   * @returns 初始化完成的 ZIP64 写入器
   * @throws {Error} 当父目录创建失败、文件已存在或打开句柄失败时抛出异常
   */
  public static async open(
    filePath: string,
    options: Zip64FileWriterOptions = {},
  ): Promise<Zip64FileWriter> {
    const resolved = path.resolve(filePath);
    await fs.promises.mkdir(path.dirname(resolved), { recursive: true });
    const handle = await fs.promises.open(resolved, "wx+", 0o600);
    return new Zip64FileWriter(handle, options);
  }

  /**
   * 仅用于测试与受控偏移构造：将写入游标推进到指定位置并按稀疏扩展文件。
   * 用于在不消耗数 GiB 物理磁盘的情况下真实验证 >4 GiB ZIP64 偏移边界。
   *
   * @param targetOffset - 目标写入偏移（必须大于等于当前游标）
   * @throws {Error} 当写入器已关闭、目标偏移回退或截断失败时抛出异常
   */
  public async advanceOffsetForSparseTest(targetOffset: bigint): Promise<void> {
    this.assertWritable();
    if (targetOffset < this.cursor) {
      throw new Error("Cannot rewind ZIP64 writer offset");
    }
    if (targetOffset === this.cursor) {
      return;
    }
    await this.handle.truncate(toSafeFileOffset(targetOffset, "sparse offset"));
    this.cursor = targetOffset;
  }

  /**
   * 将内存缓冲作为单个归档条目异步写入 ZIP64 文件。
   *
   * @param archivePath - 归档内 POSIX 相对路径
   * @param content - 原始字节数据
   * @param options - 可选条目写入配置
   * @returns 条目写入摘要（含 SHA-256 与 CRC-32）
   * @throws {Error} 当路径非法、写入器已关闭或磁盘写入失败时抛出异常
   */
  public async addBuffer(
    archivePath: string,
    content: Uint8Array,
    options: Zip64EntryOptions = {},
  ): Promise<Zip64WrittenEntrySummary> {
    const expectedSize = BigInt(content.byteLength);
    async function* singleChunk(): AsyncIterable<Uint8Array> {
      if (content.byteLength > 0) {
        yield content;
      }
    }

    return this.addStream(archivePath, singleChunk(), {
      ...options,
      expectedSizeBytes: expectedSize,
    });
  }

  /**
   * 将磁盘上的常规文件以异步分块方式流式写入 ZIP64 归档，并在单遍读取中同步计算 SHA-256 与 CRC-32。
   * 当提供规划期冻结元数据 `expectedSourceStat`（或开启 `verifySourceUnchanged`）时，在打开句柄后与读取结束前
   * 分别核对 `fstat` 与 `lstat`（`size`/`mtimeMs`/`ctimeMs`/`ino`），检测到并发修改/替换/删除立即 fail-closed。
   *
   * @param archivePath - 归档内 POSIX 相对路径
   * @param sourcePath - 磁盘源文件路径
   * @param options - 可选条目写入配置
   * @returns 条目写入摘要（含 SHA-256 与 CRC-32）
   * @throws {Zip64SourceModifiedError} 当源文件在规划后或写入途中被修改、替换或删除时抛出异常
   * @throws {Error} 当源文件为符号链接、非常规文件或读写失败时抛出异常
   */
  public async addFile(
    archivePath: string,
    sourcePath: string,
    options: Zip64EntryOptions = {},
  ): Promise<Zip64WrittenEntrySummary> {
    this.assertWritable();

    let beforeLstat: fs.Stats;
    try {
      beforeLstat = await fs.promises.lstat(sourcePath);
    } catch (error) {
      if (options.expectedSourceStat && isNotFoundError(error)) {
        throw new Zip64SourceModifiedError(sourcePath, "deleted before open");
      }
      throw error;
    }

    if (beforeLstat.isSymbolicLink() || !beforeLstat.isFile()) {
      throw new Error(`ZIP64 source is not a regular file: ${sourcePath}`);
    }

    if (
      options.expectedSourceStat &&
      !isSourceStatMatching(beforeLstat, options.expectedSourceStat)
    ) {
      throw new Zip64SourceModifiedError(sourcePath, "changed before open");
    }

    const baselineStat =
      options.expectedSourceStat ?? extractZip64SourceFileStat(beforeLstat);
    const expectedSize = BigInt(baselineStat.size);
    const modifiedAt = options.modifiedAt ?? beforeLstat.mtime;
    const chunkBytes = this.chunkBytes;

    let sourceHandle: fs.promises.FileHandle;
    try {
      sourceHandle = await fs.promises.open(sourcePath, "r");
    } catch (error) {
      if (options.expectedSourceStat && isNotFoundError(error)) {
        throw new Zip64SourceModifiedError(sourcePath, "deleted on open");
      }
      throw error;
    }

    try {
      const openedFstat = await sourceHandle.stat();
      if (!openedFstat.isFile() || !isSourceStatMatching(openedFstat, baselineStat)) {
        throw new Zip64SourceModifiedError(sourcePath, "fstat mismatch on open");
      }

      async function* readFileChunks(): AsyncIterable<Uint8Array> {
        const buffer = Buffer.allocUnsafe(chunkBytes);
        while (true) {
          const readResult = await sourceHandle.read(
            buffer,
            0,
            buffer.length,
            null,
          );
          if (readResult.bytesRead <= 0) {
            break;
          }
          // 必须复制切片，避免下游异步管道（如 Deflate）消费时被下一轮读取覆盖。
          yield Uint8Array.from(buffer.subarray(0, readResult.bytesRead));
        }
      }

      const summary = await this.addStream(archivePath, readFileChunks(), {
        ...options,
        modifiedAt,
        expectedSizeBytes: expectedSize,
      });

      if (options.verifySourceUnchanged !== false) {
        const afterFstat = await sourceHandle.stat();
        if (
          !afterFstat.isFile() ||
          BigInt(afterFstat.size) !== summary.uncompressedSize ||
          !isSourceStatMatching(afterFstat, baselineStat)
        ) {
          throw new Zip64SourceModifiedError(
            sourcePath,
            "fstat mismatch after read",
          );
        }

        let afterLstat: fs.Stats;
        try {
          afterLstat = await fs.promises.lstat(sourcePath);
        } catch (error) {
          if (isNotFoundError(error)) {
            throw new Zip64SourceModifiedError(
              sourcePath,
              "deleted during read",
            );
          }
          throw error;
        }

        if (
          afterLstat.isSymbolicLink() ||
          !afterLstat.isFile() ||
          !isSourceStatMatching(afterLstat, baselineStat)
        ) {
          throw new Zip64SourceModifiedError(
            sourcePath,
            "path replaced during read",
          );
        }
      }

      return summary;
    } finally {
      await sourceHandle.close();
    }
  }

  /**
   * 将任意异步字节流写入 ZIP64 归档条目，并在单遍流式处理中同步计算 SHA-256、CRC-32 与字节数。
   *
   * @param archivePath - 归档内 POSIX 相对路径
   * @param chunks - 异步分块字节迭代器
   * @param options - 可选条目写入配置
   * @returns 条目写入摘要
   * @throws {Error} 当路径非法、流长度越界、压缩失败或底层写盘失败时抛出异常
   */
  public async addStream(
    archivePath: string,
    chunks: AsyncIterable<Uint8Array>,
    options: Zip64EntryOptions = {},
  ): Promise<Zip64WrittenEntrySummary> {
    this.assertWritable();
    const nameBuffer = encodeValidatedEntryName(archivePath);
    const expectedSize = options.expectedSizeBytes;
    const compressionMethod =
      options.compressionMethod ?? selectZipCompressionMethod(archivePath, expectedSize);
    const modifiedAt = options.modifiedAt ?? new Date();
    const { dosTime, dosDate } = encodeDosDateTime(modifiedAt);

    // 若源文件已接近或超过 4 GiB、或长度未知、或显式强制 ZIP64，则在 LFH 中预先保留 20 字节 ZIP64 扩展区，
    // 确保条目写完回填时绝不会发生 32 位截断。
    const hasZip64LfhExtra =
      this.forceZip64 ||
      expectedSize === undefined ||
      expectedSize >= ZIP64_LFH_PREALLOC_THRESHOLD_BIGINT;

    const localHeaderOffset = this.cursor;
    const localHeader = buildLocalFileHeader({
      nameBuffer,
      compressionMethod,
      dosTime,
      dosDate,
      hasZip64Extra: hasZip64LfhExtra,
    });
    await this.appendBytes(localHeader);

    const payloadStartOffset = this.cursor;
    const sha256 = crypto.createHash("sha256");
    let crc = 0;
    let uncompressedSize = 0n;

    if (compressionMethod === ZIP_COMPRESSION_STORE) {
      for await (const chunk of chunks) {
        if (chunk.byteLength === 0) {
          continue;
        }
        crc = zlib.crc32(chunk, crc);
        sha256.update(chunk);
        uncompressedSize += BigInt(chunk.byteLength);
        await this.appendBytes(chunk);
        if (options.onChunkRead) {
          options.onChunkRead(chunk.byteLength);
        }
      }
    } else {
      const appendBytes = async (compressedChunk: Uint8Array): Promise<void> => {
        await this.appendBytes(compressedChunk);
      };

      async function* meteredSource(): AsyncIterable<Uint8Array> {
        for await (const chunk of chunks) {
          if (chunk.byteLength === 0) {
            continue;
          }
          crc = zlib.crc32(chunk, crc);
          sha256.update(chunk);
          uncompressedSize += BigInt(chunk.byteLength);
          if (options.onChunkRead) {
            options.onChunkRead(chunk.byteLength);
          }
          yield chunk;
        }
      }

      const deflate = zlib.createDeflateRaw({
        level: this.deflateLevel,
      });
      const sink = new Writable({
        write(
          compressedChunk: Buffer,
          _encoding: BufferEncoding,
          callback: (error?: Error | null) => void,
        ): void {
          appendBytes(compressedChunk)
            .then(() => {
              callback();
            })
            .catch((error: unknown) => {
              if (error instanceof Error) {
                callback(error);
              } else {
                callback(new Error(String(error)));
              }
            });
        },
      });
      await pipeline(meteredSource(), deflate, sink);
    }

    const compressedSize = this.cursor - payloadStartOffset;
    await this.patchLocalFileHeader({
      localHeaderOffset,
      nameLength: nameBuffer.length,
      crc32: crc >>> 0,
      compressedSize,
      uncompressedSize,
      hasZip64LfhExtra,
    });

    const record: CentralDirEntryRecord = {
      nameBuffer,
      compressionMethod,
      dosTime,
      dosDate,
      crc32: crc >>> 0,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      hasZip64LfhExtra,
    };
    this.entries.push(record);

    const usedZip64 =
      hasZip64LfhExtra ||
      localHeaderOffset >= ZIP32_MAX_UINT32_BIGINT ||
      compressedSize >= ZIP32_MAX_UINT32_BIGINT ||
      uncompressedSize >= ZIP32_MAX_UINT32_BIGINT;

    return {
      archivePath,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      crc32: crc >>> 0,
      sha256: sha256.digest("hex"),
      localHeaderOffset,
      usedZip64,
    };
  }

  /**
   * 写入中央目录、ZIP64 结尾记录块与标准 EOCD，刷盘（fsync）并关闭底层句柄。
   *
   * @returns 归档完成统计信息
   * @throws {Error} 当写入器已关闭、写入失败或刷盘失败时抛出异常
   */
  public async finalize(): Promise<Zip64FinalizeResult> {
    this.assertWritable();
    const centralDirOffset = this.cursor;
    let anyEntryUsedZip64 = false;

    for (const record of this.entries) {
      const built = buildCentralDirectoryHeader(record, this.forceZip64);
      if (built.usedZip64) {
        anyEntryUsedZip64 = true;
      }
      await this.appendBytes(built.buffer);
    }

    const centralDirSize = this.cursor - centralDirOffset;
    const entryCount = BigInt(this.entries.length);
    const useZip64 =
      this.forceZip64 ||
      anyEntryUsedZip64 ||
      entryCount >= ZIP32_MAX_UINT16_BIGINT ||
      centralDirSize >= ZIP32_MAX_UINT32_BIGINT ||
      centralDirOffset >= ZIP32_MAX_UINT32_BIGINT;

    const endBlock = buildEndOfCentralDirectoryBlock({
      entryCount,
      centralDirSize,
      centralDirOffset,
      zip64EocdOffset: this.cursor,
      useZip64,
      forceZip64: this.forceZip64,
    });
    await this.appendBytes(endBlock);
    await this.handle.sync();

    this.finalized = true;
    this.closed = true;
    await this.handle.close();

    return {
      entryCount: this.entries.length,
      archiveSizeBytes: this.cursor,
      centralDirOffset,
      centralDirSize,
      usedZip64: useZip64,
    };
  }

  /**
   * 中止写入并安全关闭底层文件句柄（可重复调用，幂等）。
   *
   * @throws {Error} 当关闭句柄失败时抛出异常
   */
  public async abort(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    await this.handle.close();
  }

  /**
   * 返回当前写入器是否已正常完成 finalize。
   *
   * @returns 是否已完成 finalize
   * @throws {Error} 本函数不主动抛出异常
   */
  public isFinalized(): boolean {
    return this.finalized;
  }

  private assertWritable(): void {
    if (this.closed) {
      throw new Error("ZIP64 writer is already closed");
    }
  }

  private async appendBytes(chunk: Uint8Array): Promise<void> {
    if (chunk.byteLength === 0) {
      return;
    }
    await writeAllAt(this.handle, chunk, this.cursor);
    this.cursor += BigInt(chunk.byteLength);
  }

  private async patchLocalFileHeader(params: {
    localHeaderOffset: bigint;
    nameLength: number;
    crc32: number;
    compressedSize: bigint;
    uncompressedSize: bigint;
    hasZip64LfhExtra: boolean;
  }): Promise<void> {
    if (
      !params.hasZip64LfhExtra &&
      (params.compressedSize >= ZIP32_MAX_UINT32_BIGINT ||
        params.uncompressedSize >= ZIP32_MAX_UINT32_BIGINT)
    ) {
      throw new Error(
        "ZIP64 entry unexpectedly exceeded 4 GiB without preallocated ZIP64 local header",
      );
    }

    const patchBase = Buffer.alloc(12);
    patchBase.writeUInt32LE(params.crc32 >>> 0, 0);
    if (params.hasZip64LfhExtra) {
      patchBase.writeUInt32LE(ZIP32_MAX_UINT32, 4);
      patchBase.writeUInt32LE(ZIP32_MAX_UINT32, 8);
    } else {
      patchBase.writeUInt32LE(Number(params.compressedSize), 4);
      patchBase.writeUInt32LE(Number(params.uncompressedSize), 8);
    }
    await writeAllAt(this.handle, patchBase, params.localHeaderOffset + 14n);

    if (params.hasZip64LfhExtra) {
      const zip64Sizes = Buffer.alloc(16);
      zip64Sizes.writeBigUInt64LE(params.uncompressedSize, 0);
      zip64Sizes.writeBigUInt64LE(params.compressedSize, 8);
      const extraDataOffset =
        params.localHeaderOffset +
        BigInt(ZIP_LOCAL_HEADER_SIZE) +
        BigInt(params.nameLength) +
        4n;
      await writeAllAt(this.handle, zip64Sizes, extraDataOffset);
    }
  }
}
