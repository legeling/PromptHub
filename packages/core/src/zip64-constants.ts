import path from "node:path";

/** ZIP 本地文件头签名（PK\x03\x04）。 */
export const ZIP_SIG_LOCAL_FILE_HEADER = 0x04034b50;

/** ZIP 中央目录条目头签名（PK\x01\x02）。 */
export const ZIP_SIG_CENTRAL_DIR_HEADER = 0x02014b50;

/** ZIP64 中央目录结束记录签名（PK\x06\x06）。 */
export const ZIP_SIG_ZIP64_EOCD = 0x06064b50;

/** ZIP64 中央目录结束定位器签名（PK\x06\x07）。 */
export const ZIP_SIG_ZIP64_EOCD_LOCATOR = 0x07064b50;

/** 标准 ZIP 中央目录结束记录签名（PK\x05\x06）。 */
export const ZIP_SIG_EOCD = 0x06054b50;

/** ZIP64 扩展信息字段 Header ID。 */
export const ZIP64_EXTRA_HEADER_ID = 0x0001;

/** 32 位无符号整型上限（触发 ZIP64 哨兵值）。 */
export const ZIP32_MAX_UINT32 = 0xffffffff;

/** 32 位无符号整型上限（BigInt 形式）。 */
export const ZIP32_MAX_UINT32_BIGINT = 0xffffffffn;

/** 16 位无符号整型上限（触发 ZIP64 条目数哨兵值）。 */
export const ZIP32_MAX_UINT16 = 0xffff;

/** 16 位无符号整型上限（BigInt 形式）。 */
export const ZIP32_MAX_UINT16_BIGINT = 0xffffn;

/** Deflate 最坏情况下膨胀前预留 ZIP64 LFH 扩展字段的阈值（距离 4 GiB 留 1 MiB 安全余量）。 */
export const ZIP64_LFH_PREALLOC_THRESHOLD_BIGINT = 0xfff00000n;

/** 无压缩存储方式（Store，0 级）。 */
export const ZIP_COMPRESSION_STORE = 0;

/** DEFLATE 压缩方式（方法 8）。 */
export const ZIP_COMPRESSION_DEFLATE = 8;

/** 默认流式 DEFLATE 压缩级别（1 级兼顾速度与文本/SQLite 压缩率）。 */
export const ZIP_DEFAULT_DEFLATE_LEVEL = 1;

/** 通用位标志：加密位（Bit 0）。 */
export const ZIP_FLAG_ENCRYPTED = 0x0001;

/** 通用位标志：数据描述符位（Bit 3，本地头中 CRC/长度允许置零）。 */
export const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;

/** 通用位标志：UTF-8 文件名编码（Bit 11）。 */
export const ZIP_FLAG_UTF8 = 0x0800;

/** 标准 ZIP 所需版本（2.0）。 */
export const ZIP_VERSION_STANDARD = 20;

/** ZIP64 所需版本（4.5）。 */
export const ZIP_VERSION_ZIP64 = 45;

/** Unix 平台前缀（高字节 = 3）。 */
export const ZIP_HOST_OS_UNIX = 3;

/** 常规文件 Unix 外部属性（-rw-------，无符号 32 位）。 */
export const ZIP_UNIX_REGULAR_FILE_ATTRS = (0o100600 << 16) >>> 0;

/** Unix 文件类型掩码（S_IFMT）。 */
export const ZIP_UNIX_MODE_TYPE_MASK = 0o170000;

/** Unix 符号链接文件类型（S_IFLNK）。 */
export const ZIP_UNIX_MODE_SYMLINK = 0o120000;

/** 本地文件头固定字节长度。 */
export const ZIP_LOCAL_HEADER_SIZE = 30;

/** 中央目录条目头固定字节长度。 */
export const ZIP_CENTRAL_DIR_HEADER_SIZE = 46;

/** 标准 EOCD 固定字节长度。 */
export const ZIP_EOCD_SIZE = 22;

/** ZIP64 EOCD 固定字节长度（含 12 字节前缀与 44 字节记录体）。 */
export const ZIP64_EOCD_SIZE = 56;

/** ZIP64 EOCD 固定前缀长度（4 字节签名 + 8 字节记录体长度字段）。 */
export const ZIP64_EOCD_FIXED_PREFIX_BYTES = 12n;

/** ZIP64 EOCD 剩余记录体字节长度。 */
export const ZIP64_EOCD_BODY_SIZE = 44n;

/** ZIP64 EOCD 定位器固定字节长度。 */
export const ZIP64_EOCD_LOCATOR_SIZE = 20;

/** ZIP EOCD 注释最大长度（PKWARE 规范上限）。 */
export const ZIP_MAX_COMMENT_LENGTH = 65535;

/** 中央目录缓冲读取上限（128 MiB，防止畸形归档耗尽内存）。 */
export const ZIP_MAX_CENTRAL_DIR_BYTES = 128 * 1024 * 1024;

/** 默认流式文件读写块大小（1 MiB）。 */
export const ZIP_STREAM_CHUNK_BYTES = 1024 * 1024;

/** ZIP64 本地文件头扩展字段总长度（4 字节头 + 8 字节原始长度 + 8 字节压缩长度）。 */
export const ZIP64_LFH_EXTRA_TOTAL_SIZE = 20;

/** ZIP64 本地文件头扩展字段数据体长度。 */
export const ZIP64_LFH_EXTRA_DATA_SIZE = 16;

/** DOS 年份基准（1980）。 */
export const ZIP_DOS_MIN_YEAR = 1980;

/** DOS 年份上限（2107）。 */
export const ZIP_DOS_MAX_YEAR = 2107;

/** 已压缩媒体与归档扩展名白名单：写入 ZIP 时强制使用 Store（0 级）直通，避免无效 CPU 消耗。 */
export const ZIP_STORE_ONLY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".avif",
  ".heic",
  ".heif",
  ".mp4",
  ".mov",
  ".m4v",
  ".webm",
  ".mkv",
  ".avi",
  ".mp3",
  ".aac",
  ".ogg",
  ".opus",
  ".flac",
  ".m4a",
  ".zip",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".zst",
  ".br",
  ".woff2",
  ".pdf",
]);

/** ZIP 压缩方式枚举类型。 */
export type ZipCompressionMethod =
  | typeof ZIP_COMPRESSION_STORE
  | typeof ZIP_COMPRESSION_DEFLATE;

/**
 * 根据归档条目路径与大小决定压缩方式。
 * 对已压缩的媒体/压缩包格式以及空文件走 Store（0 级），对文本、JSON 与 SQLite 数据库走 Deflate。
 *
 * @param archivePath - 归档内 POSIX 相对路径
 * @param uncompressedSize - 文件字节数（可选）
 * @returns 选用的压缩方式常量
 * @throws {Error} 本函数不主动抛出异常
 */
export function selectZipCompressionMethod(
  archivePath: string,
  uncompressedSize?: number | bigint,
): ZipCompressionMethod {
  if (uncompressedSize === 0 || uncompressedSize === 0n) {
    return ZIP_COMPRESSION_STORE;
  }

  const extension = path.posix.extname(archivePath).toLowerCase();
  if (ZIP_STORE_ONLY_EXTENSIONS.has(extension)) {
    return ZIP_COMPRESSION_STORE;
  }

  return ZIP_COMPRESSION_DEFLATE;
}

/**
 * 将时间编码为 ZIP 规范要求的 DOS 时间与 DOS 日期（16 位无符号整型）。
 * 超出 1980–2107 范围的年份会被安全夹紧，避免合法旧时间戳触发异常。
 *
 * @param date - 待编码日期对象
 * @returns 包含 dosTime 与 dosDate 的结构化结果
 * @throws {Error} 本函数不主动抛出异常
 */
export function encodeDosDateTime(date: Date): {
  dosTime: number;
  dosDate: number;
} {
  let year = date.getUTCFullYear();
  if (year < ZIP_DOS_MIN_YEAR) {
    year = ZIP_DOS_MIN_YEAR;
  } else if (year > ZIP_DOS_MAX_YEAR) {
    year = ZIP_DOS_MAX_YEAR;
  }

  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - ZIP_DOS_MIN_YEAR) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);

  return {
    dosTime,
    dosDate,
  };
}

/**
 * 校验 BigInt 文件偏移或长度处于 JS 安全整型范围内，可安全传入 Node.js 文件偏移 API。
 *
 * @param value - BigInt 数值
 * @param label - 字段名称，用于错误定位
 * @returns 转换后的安全整型 number
 * @throws {Error} 当数值为负或超过 Number.MAX_SAFE_INTEGER 时抛出异常
 */
export function toSafeFileOffset(value: bigint, label: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`ZIP64 ${label} exceeds safe file offset range: ${value.toString()}`);
  }
  return Number(value);
}
