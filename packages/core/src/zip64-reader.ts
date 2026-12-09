import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";

import { Inflate } from "fflate";

import {
  toSafeFileOffset,
  ZIP32_MAX_UINT16,
  ZIP32_MAX_UINT32,
  ZIP64_EOCD_BODY_SIZE,
  ZIP64_EOCD_LOCATOR_SIZE,
  ZIP64_EOCD_SIZE,
  ZIP64_EXTRA_HEADER_ID,
  ZIP_CENTRAL_DIR_HEADER_SIZE,
  ZIP_COMPRESSION_DEFLATE,
  ZIP_COMPRESSION_STORE,
  ZIP_EOCD_SIZE,
  ZIP_FLAG_ENCRYPTED,
  ZIP_FLAG_UTF8,
  ZIP_HOST_OS_UNIX,
  ZIP_LOCAL_HEADER_SIZE,
  ZIP_MAX_CENTRAL_DIR_BYTES,
  ZIP_MAX_COMMENT_LENGTH,
  ZIP_SIG_CENTRAL_DIR_HEADER,
  ZIP_SIG_EOCD,
  ZIP_SIG_LOCAL_FILE_HEADER,
  ZIP_SIG_ZIP64_EOCD,
  ZIP_SIG_ZIP64_EOCD_LOCATOR,
  ZIP_STREAM_CHUNK_BYTES,
  ZIP_UNIX_MODE_SYMLINK,
  ZIP_UNIX_MODE_TYPE_MASK,
  type ZipCompressionMethod,
} from "./zip64-constants";

/** ZIP64 中央目录中解析出的单条归档元数据。 */
export interface Zip64EntryMetadata {
  name: string;
  isDirectory: boolean;
  compressionMethod: ZipCompressionMethod;
  crc32: number;
  compressedSize: bigint;
  uncompressedSize: bigint;
  localHeaderOffset: bigint;
  usedZip64: boolean;
}

/** ZIP64 归档中央目录解析结果。 */
export interface Zip64DirectoryListing {
  archiveSizeBytes: bigint;
  centralDirOffset: bigint;
  centralDirSize: bigint;
  usedZip64: boolean;
  entries: Zip64EntryMetadata[];
}

/** 解压 ZIP64 归档的选项。 */
export interface Zip64ExtractOptions {
  /** 最大允许条目数量。 */
  maxEntries: number;
  /** 最大允许解压总字节数。 */
  maxBytes: number;
  /** 最大允许单文件解压字节数。 */
  maxFileBytes: number;
  /** 最大允许目录层级深度。 */
  maxDepth: number;
  /** 可选分块读取大小（默认 1 MiB）。 */
  chunkBytes?: number;
}

interface ParsedEocdHeader {
  eocdOffset: bigint;
  entryCount32: number;
  cdSize32: number;
  cdOffset32: number;
  needsZip64: boolean;
}

interface ResolvedCentralDirectory {
  entryCount: bigint;
  cdSize: bigint;
  cdOffset: bigint;
  usedZip64: boolean;
}

/**
 * 校验并规范化归档内相对路径，拦截目录穿越、绝对路径、Windows 盘符与控制字符。
 *
 * @param rawName - ZIP 条目原始文件名
 * @param maxDepth - 最大允许路径深度
 * @returns 常规文件返回规范化 POSIX 相对路径；目录条目返回 null
 * @throws {Error} 当条目路径不安全或超出深度限制时抛出异常
 */
export function normalizeZipEntryPath(
  rawName: string,
  maxDepth: number,
): string | null {
  if (
    typeof rawName !== "string" ||
    rawName.length === 0 ||
    rawName.includes("\\") ||
    rawName.includes("\0") ||
    /[\u0000-\u001f\u007f]/u.test(rawName) ||
    path.posix.isAbsolute(rawName) ||
    /^[a-zA-Z]:/u.test(rawName)
  ) {
    throw new Error(`Portable ZIP contains an unsafe path: ${rawName}`);
  }

  const isDirectoryEntry = rawName.endsWith("/");
  let withoutTrailingSlash = rawName;
  if (isDirectoryEntry) {
    withoutTrailingSlash = rawName.slice(0, -1);
  }
  if (withoutTrailingSlash.length === 0) {
    return null;
  }

  const normalized = path.posix.normalize(withoutTrailingSlash);
  if (
    normalized !== withoutTrailingSlash ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    throw new Error(`Portable ZIP contains an unsafe path: ${rawName}`);
  }

  if (normalized.split("/").length > maxDepth) {
    throw new Error(`Portable ZIP entry exceeds depth limit: ${rawName}`);
  }

  if (isDirectoryEntry) {
    return null;
  }
  return normalized;
}

/**
 * 从归档尾部缓冲中反向定位标准 EOCD 记录并校验注释长度匹配。
 *
 * @param tailBuffer - 从归档末尾读出的尾部字节缓冲
 * @param tailStartOffset - tailBuffer 对应归档文件的起始偏移
 * @returns 解析出的 EOCD 关键字段
 * @throws {Error} 当找不到合法 EOCD 或多卷分片归档不受支持时抛出异常
 */
function parseEocdFromTail(
  tailBuffer: Buffer,
  tailStartOffset: bigint,
): ParsedEocdHeader {
  if (tailBuffer.length < ZIP_EOCD_SIZE) {
    throw new Error("Portable ZIP is too small to contain an EOCD record");
  }

  const startScan = tailBuffer.length - ZIP_EOCD_SIZE;
  for (let offset = startScan; offset >= 0; offset -= 1) {
    if (tailBuffer.readUInt32LE(offset) !== ZIP_SIG_EOCD) {
      continue;
    }

    const commentLength = tailBuffer.readUInt16LE(offset + 20);
    if (offset + ZIP_EOCD_SIZE + commentLength !== tailBuffer.length) {
      continue;
    }

    const diskNumber = tailBuffer.readUInt16LE(offset + 4);
    const cdStartDisk = tailBuffer.readUInt16LE(offset + 6);
    const entriesOnDisk = tailBuffer.readUInt16LE(offset + 8);
    const entryCount32 = tailBuffer.readUInt16LE(offset + 10);
    const cdSize32 = tailBuffer.readUInt32LE(offset + 12);
    const cdOffset32 = tailBuffer.readUInt32LE(offset + 16);

    const needsZip64 =
      diskNumber === ZIP32_MAX_UINT16 ||
      cdStartDisk === ZIP32_MAX_UINT16 ||
      entriesOnDisk === ZIP32_MAX_UINT16 ||
      entryCount32 === ZIP32_MAX_UINT16 ||
      cdSize32 === ZIP32_MAX_UINT32 ||
      cdOffset32 === ZIP32_MAX_UINT32;

    if (!needsZip64 && (diskNumber !== 0 || cdStartDisk !== 0)) {
      throw new Error("Multi-disk ZIP archives are not supported");
    }

    return {
      eocdOffset: tailStartOffset + BigInt(offset),
      entryCount32,
      cdSize32,
      cdOffset32,
      needsZip64,
    };
  }

  throw new Error("Portable ZIP is missing a valid EOCD record");
}

/**
 * 解析 ZIP64 扩展信息 Extra Field（Header ID 0x0001），严格按照 PKWARE APPNOTE 4.5.3 字段顺序读取。
 *
 * @param extraBuffer - 条目 Extra Field 原始字节
 * @param needUncompressed - 是否需要读取 64 位原始大小
 * @param needCompressed - 是否需要读取 64 位压缩大小
 * @param needLocalOffset - 是否需要读取 64 位本地头偏移
 * @returns 解析出的 64 位字段值
 * @throws {Error} 当缺少 ZIP64 扩展字段或长度截断时抛出异常
 */
function parseZip64ExtraField(
  extraBuffer: Buffer,
  needUncompressed: boolean,
  needCompressed: boolean,
  needLocalOffset: boolean,
): {
  uncompressedSize?: bigint;
  compressedSize?: bigint;
  localHeaderOffset?: bigint;
} {
  let cursor = 0;
  while (cursor + 4 <= extraBuffer.length) {
    const headerId = extraBuffer.readUInt16LE(cursor);
    const dataSize = extraBuffer.readUInt16LE(cursor + 2);
    const dataStart = cursor + 4;
    const dataEnd = dataStart + dataSize;
    if (dataEnd > extraBuffer.length) {
      throw new Error("ZIP64 extra field is truncated");
    }

    if (headerId === ZIP64_EXTRA_HEADER_ID) {
      let fieldOffset = dataStart;
      let uncompressedSize: bigint | undefined;
      let compressedSize: bigint | undefined;
      let localHeaderOffset: bigint | undefined;

      if (needUncompressed) {
        if (fieldOffset + 8 > dataEnd) {
          throw new Error("ZIP64 extra field is missing uncompressed size");
        }
        uncompressedSize = extraBuffer.readBigUInt64LE(fieldOffset);
        fieldOffset += 8;
      }

      if (needCompressed) {
        if (fieldOffset + 8 > dataEnd) {
          throw new Error("ZIP64 extra field is missing compressed size");
        }
        compressedSize = extraBuffer.readBigUInt64LE(fieldOffset);
        fieldOffset += 8;
      }

      if (needLocalOffset) {
        if (fieldOffset + 8 > dataEnd) {
          throw new Error("ZIP64 extra field is missing local header offset");
        }
        localHeaderOffset = extraBuffer.readBigUInt64LE(fieldOffset);
      }

      return {
        uncompressedSize,
        compressedSize,
        localHeaderOffset,
      };
    }

    cursor = dataEnd;
  }

  throw new Error("ZIP64 sentinel field requires a ZIP64 extra block");
}

/**
 * 解析中央目录缓冲中的所有条目元数据，同时执行加密、符号链接与压缩方式白名单校验。
 *
 * @param cdBuffer - 中央目录完整字节缓冲
 * @param expectedEntryCount - 预期条目数量
 * @param cdOffset - 中央目录在归档文件中的起始偏移
 * @returns 解析出的条目元数据列表
 * @throws {Error} 当中央目录结构损坏、加密、含符号链接或压缩方式不受支持时抛出异常
 */
function parseCentralDirectoryEntries(
  cdBuffer: Buffer,
  expectedEntryCount: bigint,
  cdOffset: bigint,
): Zip64EntryMetadata[] {
  const safeExpectedCount = toSafeFileOffset(expectedEntryCount, "entry count");
  const entries: Zip64EntryMetadata[] = [];
  let cursor = 0;

  for (let index = 0; index < safeExpectedCount; index += 1) {
    if (cursor + ZIP_CENTRAL_DIR_HEADER_SIZE > cdBuffer.length) {
      throw new Error("Portable ZIP central directory is truncated");
    }
    if (cdBuffer.readUInt32LE(cursor) !== ZIP_SIG_CENTRAL_DIR_HEADER) {
      throw new Error("Portable ZIP central directory header signature is invalid");
    }

    const versionMadeBy = cdBuffer.readUInt16LE(cursor + 4);
    const flags = cdBuffer.readUInt16LE(cursor + 8);
    const compressionRaw = cdBuffer.readUInt16LE(cursor + 10);
    const crc32 = cdBuffer.readUInt32LE(cursor + 16);
    const compSize32 = cdBuffer.readUInt32LE(cursor + 20);
    const uncompSize32 = cdBuffer.readUInt32LE(cursor + 24);
    const nameLength = cdBuffer.readUInt16LE(cursor + 28);
    const extraLength = cdBuffer.readUInt16LE(cursor + 30);
    const commentLength = cdBuffer.readUInt16LE(cursor + 32);
    const externalAttrs = cdBuffer.readUInt32LE(cursor + 38);
    const localOffset32 = cdBuffer.readUInt32LE(cursor + 42);

    if ((flags & ZIP_FLAG_ENCRYPTED) !== 0) {
      throw new Error("Encrypted ZIP archives are not supported");
    }

    if (
      compressionRaw !== ZIP_COMPRESSION_STORE &&
      compressionRaw !== ZIP_COMPRESSION_DEFLATE
    ) {
      throw new Error(`Unsupported ZIP compression method: ${compressionRaw}`);
    }

    const hostOs = versionMadeBy >> 8;
    const unixMode = (externalAttrs >>> 16) & ZIP_UNIX_MODE_TYPE_MASK;
    if (hostOs === ZIP_HOST_OS_UNIX && unixMode === ZIP_UNIX_MODE_SYMLINK) {
      throw new Error("Portable ZIP contains a symbolic link entry");
    }

    const nameStart = cursor + ZIP_CENTRAL_DIR_HEADER_SIZE;
    const extraStart = nameStart + nameLength;
    const nextCursor = extraStart + extraLength + commentLength;
    if (nextCursor > cdBuffer.length) {
      throw new Error("Portable ZIP central directory entry exceeds buffer bounds");
    }

    let nameEncoding: BufferEncoding = "latin1";
    if ((flags & ZIP_FLAG_UTF8) !== 0) {
      nameEncoding = "utf8";
    }
    const name = cdBuffer.subarray(nameStart, extraStart).toString(nameEncoding);

    const needUncomp64 = uncompSize32 === ZIP32_MAX_UINT32;
    const needComp64 = compSize32 === ZIP32_MAX_UINT32;
    const needOffset64 = localOffset32 === ZIP32_MAX_UINT32;
    const usedZip64 = needUncomp64 || needComp64 || needOffset64;

    let uncompressedSize = BigInt(uncompSize32);
    let compressedSize = BigInt(compSize32);
    let localHeaderOffset = BigInt(localOffset32);

    if (usedZip64) {
      const extraBuffer = cdBuffer.subarray(extraStart, extraStart + extraLength);
      const parsedExtra = parseZip64ExtraField(
        extraBuffer,
        needUncomp64,
        needComp64,
        needOffset64,
      );
      if (parsedExtra.uncompressedSize !== undefined) {
        uncompressedSize = parsedExtra.uncompressedSize;
      }
      if (parsedExtra.compressedSize !== undefined) {
        compressedSize = parsedExtra.compressedSize;
      }
      if (parsedExtra.localHeaderOffset !== undefined) {
        localHeaderOffset = parsedExtra.localHeaderOffset;
      }
    }

    if (localHeaderOffset > cdOffset) {
      throw new Error(`Portable ZIP entry local header offset is invalid: ${name}`);
    }

    entries.push({
      name,
      isDirectory: name.endsWith("/"),
      compressionMethod: compressionRaw,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      usedZip64,
    });

    cursor = nextCursor;
  }

  return entries;
}

/**
 * 校验 ZIP64 EOCD 记录并提取 64 位中央目录定位信息。
 *
 * @param zip64EocdBuffer - 56 字节 ZIP64 EOCD 缓冲
 * @returns 64 位条目数、中央目录大小与偏移
 * @throws {Error} 当 ZIP64 EOCD 签名、长度或多卷字段非法时抛出异常
 */
function parseZip64EocdRecord(zip64EocdBuffer: Buffer): ResolvedCentralDirectory {
  if (zip64EocdBuffer.length < ZIP64_EOCD_SIZE) {
    throw new Error("ZIP64 EOCD record is truncated");
  }
  if (zip64EocdBuffer.readUInt32LE(0) !== ZIP_SIG_ZIP64_EOCD) {
    throw new Error("ZIP64 EOCD record signature is invalid");
  }

  const recordBodySize = zip64EocdBuffer.readBigUInt64LE(4);
  if (recordBodySize < ZIP64_EOCD_BODY_SIZE) {
    throw new Error("ZIP64 EOCD record size is invalid");
  }

  const diskNumber = zip64EocdBuffer.readUInt32LE(16);
  const cdStartDisk = zip64EocdBuffer.readUInt32LE(20);
  if (diskNumber !== 0 || cdStartDisk !== 0) {
    throw new Error("Multi-disk ZIP64 archives are not supported");
  }

  const entryCount = zip64EocdBuffer.readBigUInt64LE(32);
  const cdSize = zip64EocdBuffer.readBigUInt64LE(40);
  const cdOffset = zip64EocdBuffer.readBigUInt64LE(48);

  return {
    entryCount,
    cdSize,
    cdOffset,
    usedZip64: true,
  };
}

/**
 * 将整个缓冲完整写入同步文件描述符（处理潜在短写）。
 *
 * @param fd - 目标可写文件描述符
 * @param buffer - 待写入字节缓冲
 * @throws {Error} 当底层返回零字节写入或写盘失败时抛出异常
 */
function writeAllFdSync(fd: number, buffer: Uint8Array): void {
  let writtenTotal = 0;
  while (writtenTotal < buffer.byteLength) {
    const written = fs.writeSync(
      fd,
      buffer,
      writtenTotal,
      buffer.byteLength - writtenTotal,
    );
    if (written <= 0) {
      throw new Error("Unexpected zero-byte write while extracting ZIP64 archive");
    }
    writtenTotal += written;
  }
}

/**
 * 将整个缓冲完整写入异步 FileHandle（处理潜在短写）。
 *
 * @param handle - 目标可写 FileHandle
 * @param buffer - 待写入字节缓冲
 * @throws {Error} 当底层返回零字节写入或写盘失败时抛出异常
 */
async function writeAllHandleAsync(
  handle: fs.promises.FileHandle,
  buffer: Uint8Array,
): Promise<void> {
  let writtenTotal = 0;
  while (writtenTotal < buffer.byteLength) {
    const result = await handle.write(
      buffer,
      writtenTotal,
      buffer.byteLength - writtenTotal,
    );
    if (result.bytesWritten <= 0) {
      throw new Error("Unexpected zero-byte write while extracting ZIP64 archive");
    }
    writtenTotal += result.bytesWritten;
  }
}

/**
 * 从已打开文件描述符的指定 64 位偏移同步读取精确长度的字节。
 *
 * @param fd - 文件描述符
 * @param position - 起始偏移（BigInt）
 * @param length - 需要读取的字节数
 * @returns 精确长度的缓冲
 * @throws {Error} 当文件提前结束或底层读取失败时抛出异常
 */
function readExactSync(fd: number, position: bigint, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const offsetPosition = position + BigInt(totalRead);
    const bytesRead = fs.readSync(
      fd,
      buffer,
      totalRead,
      length - totalRead,
      offsetPosition,
    );
    if (bytesRead <= 0) {
      throw new Error("Unexpected EOF while reading ZIP64 archive");
    }
    totalRead += bytesRead;
  }
  return buffer;
}

/**
 * 从已打开 FileHandle 的指定 64 位偏移异步读取精确长度的字节。
 *
 * @param handle - 异步文件句柄
 * @param position - 起始偏移（BigInt）
 * @param length - 需要读取的字节数
 * @returns 精确长度的缓冲
 * @throws {Error} 当文件提前结束或底层读取失败时抛出异常
 */
async function readExactAsync(
  handle: fs.promises.FileHandle,
  position: bigint,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const safeOffset = toSafeFileOffset(position + BigInt(totalRead), "read position");
    const result = await handle.read(
      buffer,
      totalRead,
      length - totalRead,
      safeOffset,
    );
    if (result.bytesRead <= 0) {
      throw new Error("Unexpected EOF while reading ZIP64 archive");
    }
    totalRead += result.bytesRead;
  }
  return buffer;
}

/**
 * 校验本地文件头签名并计算条目载荷在归档中的起始偏移。
 *
 * @param lfhBuffer - 30 字节本地文件头缓冲
 * @param entry - 中央目录条目元数据
 * @param centralDirOffset - 中央目录起始偏移
 * @returns 条目载荷起始偏移（BigInt）
 * @throws {Error} 当本地文件头损坏或载荷越界覆盖中央目录时抛出异常
 */
function resolveEntryDataOffset(
  lfhBuffer: Buffer,
  entry: Zip64EntryMetadata,
  centralDirOffset: bigint,
): bigint {
  if (
    lfhBuffer.length < ZIP_LOCAL_HEADER_SIZE ||
    lfhBuffer.readUInt32LE(0) !== ZIP_SIG_LOCAL_FILE_HEADER
  ) {
    throw new Error(`Portable ZIP local file header is invalid: ${entry.name}`);
  }

  const lfhNameLength = lfhBuffer.readUInt16LE(26);
  const lfhExtraLength = lfhBuffer.readUInt16LE(28);
  const dataOffset =
    entry.localHeaderOffset +
    BigInt(ZIP_LOCAL_HEADER_SIZE) +
    BigInt(lfhNameLength) +
    BigInt(lfhExtraLength);

  if (dataOffset + entry.compressedSize > centralDirOffset) {
    throw new Error(`Portable ZIP entry payload exceeds archive bounds: ${entry.name}`);
  }

  return dataOffset;
}

/**
 * 同步读取 ZIP / ZIP64 归档的中央目录清单（不解压载荷）。
 *
 * @param fd - 已打开的只读文件描述符
 * @param archiveSizeBytes - 归档文件总字节数（BigInt）
 * @returns 完整中央目录解析结果
 * @throws {Error} 当归档格式损坏、超出中央目录大小上限或不支持特性时抛出异常
 */
function readDirectoryFromFdSync(
  fd: number,
  archiveSizeBytes: bigint,
): Zip64DirectoryListing {
  if (archiveSizeBytes === 0n) {
    throw new Error("Portable ZIP is empty");
  }

  const maxTailSize = BigInt(ZIP_EOCD_SIZE + ZIP_MAX_COMMENT_LENGTH);
  let tailLengthBig = archiveSizeBytes;
  if (tailLengthBig > maxTailSize) {
    tailLengthBig = maxTailSize;
  }
  const tailStartOffset = archiveSizeBytes - tailLengthBig;
  const tailBuffer = readExactSync(fd, tailStartOffset, Number(tailLengthBig));
  const eocd = parseEocdFromTail(tailBuffer, tailStartOffset);

  let resolved: ResolvedCentralDirectory = {
    entryCount: BigInt(eocd.entryCount32),
    cdSize: BigInt(eocd.cdSize32),
    cdOffset: BigInt(eocd.cdOffset32),
    usedZip64: false,
  };

  const locatorOffset = eocd.eocdOffset - BigInt(ZIP64_EOCD_LOCATOR_SIZE);
  let foundZip64Locator = false;
  if (locatorOffset >= 0n) {
    const locatorBuf = readExactSync(fd, locatorOffset, ZIP64_EOCD_LOCATOR_SIZE);
    if (locatorBuf.readUInt32LE(0) === ZIP_SIG_ZIP64_EOCD_LOCATOR) {
      foundZip64Locator = true;
      const zip64EocdOffset = locatorBuf.readBigUInt64LE(8);
      if (zip64EocdOffset + BigInt(ZIP64_EOCD_SIZE) > locatorOffset) {
        throw new Error("ZIP64 EOCD locator points outside archive bounds");
      }
      const zip64EocdBuf = readExactSync(fd, zip64EocdOffset, ZIP64_EOCD_SIZE);
      resolved = parseZip64EocdRecord(zip64EocdBuf);
    }
  }

  if (eocd.needsZip64 && !foundZip64Locator) {
    throw new Error("ZIP64 archive is missing its ZIP64 EOCD locator");
  }

  if (resolved.cdSize > BigInt(ZIP_MAX_CENTRAL_DIR_BYTES)) {
    throw new Error("Portable ZIP central directory exceeds maximum allowed size");
  }
  if (resolved.cdOffset + resolved.cdSize > eocd.eocdOffset) {
    throw new Error("Portable ZIP central directory exceeds archive bounds");
  }

  const cdBuffer = readExactSync(fd, resolved.cdOffset, Number(resolved.cdSize));
  const entries = parseCentralDirectoryEntries(
    cdBuffer,
    resolved.entryCount,
    resolved.cdOffset,
  );
  const anyEntryZip64 = entries.some((entry) => entry.usedZip64);

  return {
    archiveSizeBytes,
    centralDirOffset: resolved.cdOffset,
    centralDirSize: resolved.cdSize,
    usedZip64: resolved.usedZip64 || anyEntryZip64,
    entries,
  };
}

/**
 * 异步读取 ZIP / ZIP64 归档的中央目录清单（不解压载荷）。
 *
 * @param handle - 已打开的只读 FileHandle
 * @param archiveSizeBytes - 归档文件总字节数（BigInt）
 * @returns 完整中央目录解析结果
 * @throws {Error} 当归档格式损坏、超出中央目录大小上限或不支持特性时抛出异常
 */
async function readDirectoryFromHandleAsync(
  handle: fs.promises.FileHandle,
  archiveSizeBytes: bigint,
): Promise<Zip64DirectoryListing> {
  if (archiveSizeBytes === 0n) {
    throw new Error("Portable ZIP is empty");
  }

  const maxTailSize = BigInt(ZIP_EOCD_SIZE + ZIP_MAX_COMMENT_LENGTH);
  let tailLengthBig = archiveSizeBytes;
  if (tailLengthBig > maxTailSize) {
    tailLengthBig = maxTailSize;
  }
  const tailStartOffset = archiveSizeBytes - tailLengthBig;
  const tailBuffer = await readExactAsync(
    handle,
    tailStartOffset,
    Number(tailLengthBig),
  );
  const eocd = parseEocdFromTail(tailBuffer, tailStartOffset);

  let resolved: ResolvedCentralDirectory = {
    entryCount: BigInt(eocd.entryCount32),
    cdSize: BigInt(eocd.cdSize32),
    cdOffset: BigInt(eocd.cdOffset32),
    usedZip64: false,
  };

  const locatorOffset = eocd.eocdOffset - BigInt(ZIP64_EOCD_LOCATOR_SIZE);
  let foundZip64Locator = false;
  if (locatorOffset >= 0n) {
    const locatorBuf = await readExactAsync(
      handle,
      locatorOffset,
      ZIP64_EOCD_LOCATOR_SIZE,
    );
    if (locatorBuf.readUInt32LE(0) === ZIP_SIG_ZIP64_EOCD_LOCATOR) {
      foundZip64Locator = true;
      const zip64EocdOffset = locatorBuf.readBigUInt64LE(8);
      if (zip64EocdOffset + BigInt(ZIP64_EOCD_SIZE) > locatorOffset) {
        throw new Error("ZIP64 EOCD locator points outside archive bounds");
      }
      const zip64EocdBuf = await readExactAsync(
        handle,
        zip64EocdOffset,
        ZIP64_EOCD_SIZE,
      );
      resolved = parseZip64EocdRecord(zip64EocdBuf);
    }
  }

  if (eocd.needsZip64 && !foundZip64Locator) {
    throw new Error("ZIP64 archive is missing its ZIP64 EOCD locator");
  }

  if (resolved.cdSize > BigInt(ZIP_MAX_CENTRAL_DIR_BYTES)) {
    throw new Error("Portable ZIP central directory exceeds maximum allowed size");
  }
  if (resolved.cdOffset + resolved.cdSize > eocd.eocdOffset) {
    throw new Error("Portable ZIP central directory exceeds archive bounds");
  }

  const cdBuffer = await readExactAsync(
    handle,
    resolved.cdOffset,
    Number(resolved.cdSize),
  );
  const entries = parseCentralDirectoryEntries(
    cdBuffer,
    resolved.entryCount,
    resolved.cdOffset,
  );
  const anyEntryZip64 = entries.some((entry) => entry.usedZip64);

  return {
    archiveSizeBytes,
    centralDirOffset: resolved.cdOffset,
    centralDirSize: resolved.cdSize,
    usedZip64: resolved.usedZip64 || anyEntryZip64,
    entries,
  };
}

/**
 * 异步列出 ZIP / ZIP64 归档中的所有条目元数据（不解压载荷）。
 *
 * @param archivePath - ZIP 归档文件路径
 * @returns 中央目录清单
 * @throws {Error} 当文件不存在或归档格式损坏时抛出异常
 */
export async function listZip64Entries(
  archivePath: string,
): Promise<Zip64DirectoryListing> {
  const resolvedPath = path.resolve(archivePath);
  const stats = await fs.promises.stat(resolvedPath, { bigint: true });
  const handle = await fs.promises.open(resolvedPath, "r");
  try {
    return await readDirectoryFromHandleAsync(handle, stats.size);
  } finally {
    await handle.close();
  }
}

/**
 * 同步流式解压 ZIP / ZIP64 归档到空目标目录，严格校验路径安全、大小上限与 CRC-32 完整性。
 * 兼容经典 32 位 ZIP 与 >4 GiB ZIP64 归档，Store 与 Deflate 均按块流式落盘保持有界内存。
 *
 * @param sourcePath - 源 ZIP / ZIP64 归档路径
 * @param destinationPath - 目标解压目录（调用方需保证目标目录尚不存在）
 * @param options - 安全与容量上限配置
 * @returns 已解压目录清单摘要
 * @throws {Error} 当归档损坏、路径非法、超限或 CRC-32 不匹配时抛出异常并清理目标目录
 */
export function extractZip64Sync(
  sourcePath: string,
  destinationPath: string,
  options: Zip64ExtractOptions,
): Zip64DirectoryListing {
  const chunkBytes = options.chunkBytes ?? ZIP_STREAM_CHUNK_BYTES;
  const resolvedSource = path.resolve(sourcePath);
  const resolvedDest = path.resolve(destinationPath);
  const stats = fs.statSync(resolvedSource, { bigint: true });

  fs.mkdirSync(resolvedDest, { recursive: true, mode: 0o700 });
  const sourceFd = fs.openSync(resolvedSource, "r");
  const entryPaths = new Set<string>();
  const caseFoldedPaths = new Set<string>();
  let extractedCount = 0;
  let extractedTotalBytes = 0n;
  const maxBytesBig = BigInt(options.maxBytes);
  const maxFileBytesBig = BigInt(options.maxFileBytes);

  try {
    const listing = readDirectoryFromFdSync(sourceFd, stats.size);
    const readBuffer = Buffer.allocUnsafe(chunkBytes);

    for (const entry of listing.entries) {
      const normalizedPath = normalizeZipEntryPath(entry.name, options.maxDepth);
      if (normalizedPath === null) {
        continue;
      }

      const foldedPath = normalizedPath.normalize("NFC").toLocaleLowerCase("en-US");
      if (
        entryPaths.has(normalizedPath) ||
        caseFoldedPaths.has(foldedPath) ||
        extractedCount >= options.maxEntries ||
        entry.uncompressedSize > maxFileBytesBig
      ) {
        throw new Error(`Portable ZIP contains an invalid entry: ${normalizedPath}`);
      }
      entryPaths.add(normalizedPath);
      caseFoldedPaths.add(foldedPath);
      extractedCount += 1;

      const lfhBuffer = readExactSync(
        sourceFd,
        entry.localHeaderOffset,
        ZIP_LOCAL_HEADER_SIZE,
      );
      const dataOffset = resolveEntryDataOffset(
        lfhBuffer,
        entry,
        listing.centralDirOffset,
      );

      const targetPath = path.join(resolvedDest, ...normalizedPath.split("/"));
      fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
      const targetFd = fs.openSync(targetPath, "wx", 0o600);
      let fileBytes = 0n;
      let crc = 0;

      try {
        if (entry.compressionMethod === ZIP_COMPRESSION_STORE) {
          let remaining = entry.compressedSize;
          let readPosition = dataOffset;
          while (remaining > 0n) {
            let toRead = chunkBytes;
            if (remaining < BigInt(toRead)) {
              toRead = Number(remaining);
            }
            const bytesRead = fs.readSync(
              sourceFd,
              readBuffer,
              0,
              toRead,
              readPosition,
            );
            if (bytesRead <= 0) {
              throw new Error(`Portable ZIP entry truncated: ${normalizedPath}`);
            }
            const slice = readBuffer.subarray(0, bytesRead);
            fileBytes += BigInt(bytesRead);
            extractedTotalBytes += BigInt(bytesRead);
            if (fileBytes > maxFileBytesBig || extractedTotalBytes > maxBytesBig) {
              throw new Error(
                `Portable ZIP exceeds extraction limits at ${normalizedPath}`,
              );
            }
            crc = zlib.crc32(slice, crc);
            writeAllFdSync(targetFd, slice);
            readPosition += BigInt(bytesRead);
            remaining -= BigInt(bytesRead);
          }
        } else {
          let inflateError: Error | null = null;
          let inflateDone = false;
          const inflater = new Inflate((chunk, final) => {
            if (inflateError) {
              return;
            }
            try {
              if (chunk.byteLength > 0) {
                fileBytes += BigInt(chunk.byteLength);
                extractedTotalBytes += BigInt(chunk.byteLength);
                if (fileBytes > maxFileBytesBig || extractedTotalBytes > maxBytesBig) {
                  throw new Error(
                    `Portable ZIP exceeds extraction limits at ${normalizedPath}`,
                  );
                }
                crc = zlib.crc32(chunk, crc);
                writeAllFdSync(targetFd, chunk);
              }
              if (final) {
                inflateDone = true;
              }
            } catch (error) {
              if (error instanceof Error) {
                inflateError = error;
              } else {
                inflateError = new Error(String(error));
              }
            }
          });

          let remaining = entry.compressedSize;
          let readPosition = dataOffset;
          if (remaining === 0n) {
            inflater.push(new Uint8Array(0), true);
          } else {
            while (remaining > 0n) {
              let toRead = chunkBytes;
              if (remaining < BigInt(toRead)) {
                toRead = Number(remaining);
              }
              const bytesRead = fs.readSync(
                sourceFd,
                readBuffer,
                0,
                toRead,
                readPosition,
              );
              if (bytesRead <= 0) {
                throw new Error(`Portable ZIP entry truncated: ${normalizedPath}`);
              }
              remaining -= BigInt(bytesRead);
              readPosition += BigInt(bytesRead);
              inflater.push(readBuffer.subarray(0, bytesRead), remaining === 0n);
              if (inflateError) {
                throw inflateError;
              }
            }
          }

          if (inflateError) {
            throw inflateError;
          }
          if (!inflateDone) {
            throw new Error(
              `Portable ZIP deflate stream ended prematurely: ${normalizedPath}`,
            );
          }
        }

        if (fileBytes !== entry.uncompressedSize) {
          throw new Error(
            `Portable ZIP entry size mismatch: ${normalizedPath}`,
          );
        }
        if ((crc >>> 0) !== entry.crc32) {
          throw new Error(
            `Portable ZIP entry CRC32 verification failed: ${normalizedPath}`,
          );
        }
        fs.fsyncSync(targetFd);
      } finally {
        fs.closeSync(targetFd);
      }
    }

    return listing;
  } catch (error) {
    fs.rmSync(resolvedDest, { recursive: true, force: true });
    throw error;
  } finally {
    fs.closeSync(sourceFd);
  }
}

/**
 * 异步流式解压 ZIP / ZIP64 归档到空目标目录，不阻塞 Electron 主进程事件循环。
 * 使用原生 C++ `zlib.createInflateRaw()` 与异步分块落盘，支持 >4 GiB 归档与旧版经典 ZIP。
 *
 * @param sourcePath - 源 ZIP / ZIP64 归档路径
 * @param destinationPath - 目标解压目录（调用方需保证目标目录尚不存在）
 * @param options - 安全与容量上限配置
 * @returns 已解压目录清单摘要
 * @throws {Error} 当归档损坏、路径非法、超限或 CRC-32 不匹配时抛出异常并清理目标目录
 */
export async function extractZip64Archive(
  sourcePath: string,
  destinationPath: string,
  options: Zip64ExtractOptions,
): Promise<Zip64DirectoryListing> {
  const chunkBytes = options.chunkBytes ?? ZIP_STREAM_CHUNK_BYTES;
  const resolvedSource = path.resolve(sourcePath);
  const resolvedDest = path.resolve(destinationPath);
  const stats = await fs.promises.stat(resolvedSource, { bigint: true });

  await fs.promises.mkdir(resolvedDest, { recursive: true, mode: 0o700 });
  const sourceHandle = await fs.promises.open(resolvedSource, "r");
  const entryPaths = new Set<string>();
  const caseFoldedPaths = new Set<string>();
  let extractedCount = 0;
  let extractedTotalBytes = 0n;
  const maxBytesBig = BigInt(options.maxBytes);
  const maxFileBytesBig = BigInt(options.maxFileBytes);

  try {
    const listing = await readDirectoryFromHandleAsync(sourceHandle, stats.size);

    for (const entry of listing.entries) {
      const normalizedPath = normalizeZipEntryPath(entry.name, options.maxDepth);
      if (normalizedPath === null) {
        continue;
      }

      const foldedPath = normalizedPath.normalize("NFC").toLocaleLowerCase("en-US");
      if (
        entryPaths.has(normalizedPath) ||
        caseFoldedPaths.has(foldedPath) ||
        extractedCount >= options.maxEntries ||
        entry.uncompressedSize > maxFileBytesBig
      ) {
        throw new Error(`Portable ZIP contains an invalid entry: ${normalizedPath}`);
      }
      entryPaths.add(normalizedPath);
      caseFoldedPaths.add(foldedPath);
      extractedCount += 1;

      const lfhBuffer = await readExactAsync(
        sourceHandle,
        entry.localHeaderOffset,
        ZIP_LOCAL_HEADER_SIZE,
      );
      const dataOffset = resolveEntryDataOffset(
        lfhBuffer,
        entry,
        listing.centralDirOffset,
      );

      const targetPath = path.join(resolvedDest, ...normalizedPath.split("/"));
      await fs.promises.mkdir(path.dirname(targetPath), {
        recursive: true,
        mode: 0o700,
      });
      const targetHandle = await fs.promises.open(targetPath, "wx", 0o600);
      let fileBytes = 0n;
      let crc = 0;

      try {
        if (entry.compressionMethod === ZIP_COMPRESSION_STORE) {
          const readBuffer = Buffer.allocUnsafe(chunkBytes);
          let remaining = entry.compressedSize;
          let readPosition = dataOffset;
          while (remaining > 0n) {
            let toRead = chunkBytes;
            if (remaining < BigInt(toRead)) {
              toRead = Number(remaining);
            }
            const safePosition = toSafeFileOffset(readPosition, "entry read offset");
            const readResult = await sourceHandle.read(
              readBuffer,
              0,
              toRead,
              safePosition,
            );
            if (readResult.bytesRead <= 0) {
              throw new Error(`Portable ZIP entry truncated: ${normalizedPath}`);
            }
            const slice = readBuffer.subarray(0, readResult.bytesRead);
            fileBytes += BigInt(readResult.bytesRead);
            extractedTotalBytes += BigInt(readResult.bytesRead);
            if (fileBytes > maxFileBytesBig || extractedTotalBytes > maxBytesBig) {
              throw new Error(
                `Portable ZIP exceeds extraction limits at ${normalizedPath}`,
              );
            }
            crc = zlib.crc32(slice, crc);
            await writeAllHandleAsync(targetHandle, slice);
            readPosition += BigInt(readResult.bytesRead);
            remaining -= BigInt(readResult.bytesRead);
          }
        } else {
          async function* readCompressedChunks(): AsyncIterable<Buffer> {
            const readBuffer = Buffer.allocUnsafe(chunkBytes);
            let remaining = entry.compressedSize;
            let readPosition = dataOffset;
            while (remaining > 0n) {
              let toRead = chunkBytes;
              if (remaining < BigInt(toRead)) {
                toRead = Number(remaining);
              }
              const safePosition = toSafeFileOffset(readPosition, "entry read offset");
              const readResult = await sourceHandle.read(
                readBuffer,
                0,
                toRead,
                safePosition,
              );
              if (readResult.bytesRead <= 0) {
                throw new Error(`Portable ZIP entry truncated: ${normalizedPath}`);
              }
              remaining -= BigInt(readResult.bytesRead);
              readPosition += BigInt(readResult.bytesRead);
              yield Buffer.from(readBuffer.subarray(0, readResult.bytesRead));
            }
          }

          const inflate = zlib.createInflateRaw();
          const sink = new Writable({
            write(
              chunk: Buffer,
              _encoding: BufferEncoding,
              callback: (error?: Error | null) => void,
            ): void {
              fileBytes += BigInt(chunk.byteLength);
              extractedTotalBytes += BigInt(chunk.byteLength);
              if (fileBytes > maxFileBytesBig || extractedTotalBytes > maxBytesBig) {
                callback(
                  new Error(
                    `Portable ZIP exceeds extraction limits at ${normalizedPath}`,
                  ),
                );
                return;
              }
              crc = zlib.crc32(chunk, crc);
              writeAllHandleAsync(targetHandle, chunk)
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

          await pipeline(readCompressedChunks(), inflate, sink);
        }

        if (fileBytes !== entry.uncompressedSize) {
          throw new Error(
            `Portable ZIP entry size mismatch: ${normalizedPath}`,
          );
        }
        if ((crc >>> 0) !== entry.crc32) {
          throw new Error(
            `Portable ZIP entry CRC32 verification failed: ${normalizedPath}`,
          );
        }
        await targetHandle.sync();
      } finally {
        await targetHandle.close();
      }
    }

    return listing;
  } catch (error) {
    await fs.promises.rm(resolvedDest, { recursive: true, force: true });
    throw error;
  } finally {
    await sourceHandle.close();
  }
}
