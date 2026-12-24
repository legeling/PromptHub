import type { ImageGenerationMetadataRejectReason } from "@prompthub/shared/types/image-generation-metadata";
import {
  decodeLatin1,
  decodeUtf8OrLatin1,
  IMAGE_METADATA_MAX_EXIF_IFD_CHAINS,
  IMAGE_METADATA_MAX_EXIF_IFD_ENTRIES,
  IMAGE_METADATA_MAX_JPEG_SEGMENTS,
  IMAGE_METADATA_MAX_TEXT_CHUNK_BYTES,
  IMAGE_METADATA_MAX_WEBP_CHUNKS,
  IMAGE_METADATA_REJECT_CHUNK_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
  IMAGE_METADATA_REJECT_TEXT_LIMIT_EXCEEDED,
} from "@prompthub/shared/utils/image-generation-metadata-limits";

const JPEG_SOI_LENGTH = 2;
const JPEG_MARKER_PREFIX = 0xff;
const JPEG_MARKER_FILL_ZERO = 0x00;
const JPEG_MARKER_TEM = 0x01;
const JPEG_MARKER_RST0 = 0xd0;
const JPEG_MARKER_RST7 = 0xd7;
const JPEG_MARKER_EOI = 0xd9;
const JPEG_MARKER_SOS = 0xda;
const JPEG_MARKER_APP1 = 0xe1;
const JPEG_SEGMENT_LENGTH_BYTES = 2;

const WEBP_HEADER_BYTES = 12;
const WEBP_RIFF_SIZE_OFFSET = 4;
const WEBP_RIFF_BASE_BYTES = 8;
const WEBP_MIN_RIFF_SIZE = 4;
const WEBP_CHUNK_HEADER_BYTES = 8;
const WEBP_CHUNK_FOURCC_BYTES = 4;
const WEBP_CHUNK_EXIF_FOURCC = "EXIF";
const WEBP_CHUNK_VP8X_FOURCC = "VP8X";
const WEBP_CHUNK_ANIM_FOURCC = "ANIM";
const WEBP_CHUNK_ANMF_FOURCC = "ANMF";
const WEBP_VP8X_REQUIRED_BYTES = 10;
const WEBP_VP8X_ANIMATION_FLAG_MASK = 0x02;
const WEBP_ANMF_HEADER_BYTES = 16;
const WEBP_STATIC_IMAGE_CHUNK_FOURCCS = new Set<string>([
  "VP8 ",
  "VP8L",
]);
const EVEN_PARITY_DIVISOR = 2;

const EXIF_HEADER_BYTES: readonly number[] = [
  0x45,
  0x78,
  0x69,
  0x66,
  0x00,
  0x00,
];
const TIFF_HEADER_MIN_BYTES = 8;
const TIFF_LITTLE_ENDIAN_FIRST = 0x49;
const TIFF_LITTLE_ENDIAN_SECOND = 0x49;
const TIFF_BIG_ENDIAN_FIRST = 0x4d;
const TIFF_BIG_ENDIAN_SECOND = 0x4d;
const TIFF_MAGIC_NUMBER = 0x002a;
const TIFF_MAGIC_OFFSET = 2;
const TIFF_IFD0_POINTER_OFFSET = 4;
const TIFF_IFD_COUNT_BYTES = 2;
const TIFF_IFD_ENTRY_BYTES = 12;
const TIFF_IFD_NEXT_POINTER_BYTES = 4;
const TIFF_INLINE_VALUE_MAX_BYTES = 4;
const TIFF_ENTRY_TYPE_OFFSET = 2;
const TIFF_ENTRY_COUNT_OFFSET = 4;
const TIFF_ENTRY_VALUE_OFFSET = 8;

const EXIF_TAG_IMAGE_DESCRIPTION = 0x010e;
const EXIF_TAG_EXIF_IFD_POINTER = 0x8769;
const EXIF_TAG_USER_COMMENT = 0x9286;

const TIFF_TYPE_BYTE = 1;
const TIFF_TYPE_ASCII = 2;
const TIFF_TYPE_SHORT = 3;
const TIFF_TYPE_LONG = 4;
const TIFF_TYPE_RATIONAL = 5;
const TIFF_TYPE_SBYTE = 6;
const TIFF_TYPE_UNDEFINED = 7;
const TIFF_TYPE_SSHORT = 8;
const TIFF_TYPE_SLONG = 9;
const TIFF_TYPE_SRATIONAL = 10;
const TIFF_TYPE_FLOAT = 11;
const TIFF_TYPE_DOUBLE = 12;

const TIFF_UNIT_BYTES_UNKNOWN = 0;
const TIFF_UNIT_BYTES_ONE = 1;
const TIFF_UNIT_BYTES_TWO = 2;
const TIFF_UNIT_BYTES_FOUR = 4;
const TIFF_UNIT_BYTES_EIGHT = 8;

const USER_COMMENT_PREFIX_LENGTH = 8;
const USER_COMMENT_ASCII_PREFIX: readonly number[] = [
  0x41,
  0x53,
  0x43,
  0x49,
  0x49,
  0x00,
  0x00,
  0x00,
];
const USER_COMMENT_UNICODE_PREFIX: readonly number[] = [
  0x55,
  0x4e,
  0x49,
  0x43,
  0x4f,
  0x44,
  0x45,
  0x00,
];
const USER_COMMENT_JIS_PREFIX: readonly number[] = [
  0x4a,
  0x49,
  0x53,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
];
const USER_COMMENT_UNDEFINED_PREFIX: readonly number[] = [
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
  0x00,
];
const UTF16_BOM_BYTES = 2;
const UTF16_CODE_UNIT_BYTES = 2;
const UTF16_BE_BOM_FIRST = 0xfe;
const UTF16_BE_BOM_SECOND = 0xff;
const UTF16_LE_BOM_FIRST = 0xff;
const UTF16_LE_BOM_SECOND = 0xfe;
const NULL_CODE_UNIT = 0x0000;

const WARNING_EXIF_JIS_UNSUPPORTED = "skipped_unsupported_exif_jis_comment";
const WARNING_EXIF_MALFORMED_BLOCK = "skipped_malformed_exif_block";

/** EXIF 候选文本来源标签常量：`UserComment`（Tag `0x9286`）。 */
export const EXIF_SOURCE_TAG_USER_COMMENT = "user_comment" as const;

/** EXIF 候选文本来源标签常量：`ImageDescription`（Tag `0x010E`）。 */
export const EXIF_SOURCE_TAG_IMAGE_DESCRIPTION = "image_description" as const;

/** 从 EXIF 中提取出的单条候选文本及其来源标记。 */
export interface ExifTextCandidate {
  /** 解码后的文本内容。 */
  text: string;
  /** 来源标签类型。 */
  sourceTag: "user_comment" | "image_description";
  /** 若按 TIFF 端序解码失败时可尝试的备用 UTF-16 端序文本（兼容部分 A1111 piexif 写入的反向端序）。 */
  alternateEndianText?: string;
}

/** EXIF 提取成功结果。 */
export interface ExifExtractionSuccess {
  ok: true;
  candidates: ExifTextCandidate[];
  warnings: string[];
}

/** EXIF 提取拒绝结果。 */
export interface ExifExtractionRejected {
  ok: false;
  reason: ImageGenerationMetadataRejectReason;
  warnings: string[];
}

/** JPEG/WebP EXIF 提取结果联合类型。 */
export type ExifExtractionResult =
  | ExifExtractionSuccess
  | ExifExtractionRejected;

/**
 * 校验字节切片起始位置是否匹配指定字节前缀。
 *
 * @param bytes - 待校验字节切片
 * @param prefix - 目标前缀序列
 * @returns 匹配返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function hasBytePrefix(
  bytes: Uint8Array,
  prefix: readonly number[],
): boolean {
  if (bytes.length < prefix.length) {
    return false;
  }

  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) {
      return false;
    }
  }

  return true;
}

/**
 * 返回指定 TIFF 字段类型的单元素字节长度；未知类型返回 `0`。
 *
 * @param fieldType - TIFF 字段类型编码
 * @returns 单元素字节数
 * @throws {never} 本函数不主动抛出异常
 */
function getTiffTypeByteSize(fieldType: number): number {
  if (
    fieldType === TIFF_TYPE_BYTE ||
    fieldType === TIFF_TYPE_ASCII ||
    fieldType === TIFF_TYPE_SBYTE ||
    fieldType === TIFF_TYPE_UNDEFINED
  ) {
    return TIFF_UNIT_BYTES_ONE;
  }

  if (fieldType === TIFF_TYPE_SHORT || fieldType === TIFF_TYPE_SSHORT) {
    return TIFF_UNIT_BYTES_TWO;
  }

  if (
    fieldType === TIFF_TYPE_LONG ||
    fieldType === TIFF_TYPE_SLONG ||
    fieldType === TIFF_TYPE_FLOAT
  ) {
    return TIFF_UNIT_BYTES_FOUR;
  }

  if (
    fieldType === TIFF_TYPE_RATIONAL ||
    fieldType === TIFF_TYPE_SRATIONAL ||
    fieldType === TIFF_TYPE_DOUBLE
  ) {
    return TIFF_UNIT_BYTES_EIGHT;
  }

  return TIFF_UNIT_BYTES_UNKNOWN;
}

/**
 * 使用纯 TypeScript 按指定字节序解码 UTF-16 字节切片并剔除末尾 NUL 码元，
 * 避免不同 Node.js / 浏览器 ICU 构建对 `TextDecoder("utf-16be")` 的兼容差异。
 *
 * @param bytes - UTF-16 原始字节切片
 * @param littleEndian - `true` 表示 UTF-16LE，`false` 表示 UTF-16BE
 * @returns 解码后的字符串
 * @throws {never} 本函数不主动抛出异常
 */
function decodeUtf16Bytes(bytes: Uint8Array, littleEndian: boolean): string {
  const usableLength = bytes.length - (bytes.length % UTF16_CODE_UNIT_BYTES);
  if (usableLength <= 0) {
    return "";
  }

  const dataView = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    usableLength,
  );
  const codeUnits: number[] = [];

  for (
    let offset = 0;
    offset < usableLength;
    offset += UTF16_CODE_UNIT_BYTES
  ) {
    codeUnits.push(dataView.getUint16(offset, littleEndian));
  }

  let endIndex = codeUnits.length;
  while (endIndex > 0 && codeUnits[endIndex - 1] === NULL_CODE_UNIT) {
    endIndex -= 1;
  }

  const characters: string[] = [];
  for (let index = 0; index < endIndex; index += 1) {
    characters.push(String.fromCharCode(codeUnits[index]));
  }

  return characters.join("");
}

/**
 * 解码 EXIF `UserComment`（Tag `0x9286`）字节载荷，支持 `ASCII\0\0\0` 与 `UNICODE\0`
 * （遵循 TIFF `II`/`MM` 端序，若携带 UTF-16 BOM 则以 BOM 为准），并兼容无前缀 UTF-8 文本。
 *
 * @param rawValue - `UserComment` 原始字节切片
 * @param tiffLittleEndian - TIFF 头部声明的端序（`true` 为 `II`，`false` 为 `MM`）
 * @param warnings - 收集告警的可变列表
 * @returns 解析出的候选文本条目，无法解码或为空返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function decodeExifUserComment(
  rawValue: Uint8Array,
  tiffLittleEndian: boolean,
  warnings: string[],
): ExifTextCandidate | null {
  if (rawValue.length === 0) {
    return null;
  }

  if (hasBytePrefix(rawValue, USER_COMMENT_ASCII_PREFIX)) {
    const payload = rawValue.subarray(USER_COMMENT_PREFIX_LENGTH);
    const decoded = decodeUtf8OrLatin1(payload).trim();
    if (decoded.length === 0) {
      return null;
    }

    return {
      text: decoded,
      sourceTag: EXIF_SOURCE_TAG_USER_COMMENT,
    };
  }

  if (hasBytePrefix(rawValue, USER_COMMENT_UNICODE_PREFIX)) {
    const payload = rawValue.subarray(USER_COMMENT_PREFIX_LENGTH);
    return decodeUnicodeUserCommentPayload(payload, tiffLittleEndian);
  }

  if (hasBytePrefix(rawValue, USER_COMMENT_JIS_PREFIX)) {
    warnings.push(WARNING_EXIF_JIS_UNSUPPORTED);
    return null;
  }

  if (hasBytePrefix(rawValue, USER_COMMENT_UNDEFINED_PREFIX)) {
    const payload = rawValue.subarray(USER_COMMENT_PREFIX_LENGTH);
    const decoded = decodeUtf8OrLatin1(payload).trim();
    if (decoded.length === 0) {
      return null;
    }

    return {
      text: decoded,
      sourceTag: EXIF_SOURCE_TAG_USER_COMMENT,
    };
  }

  const fallbackDecoded = decodeUtf8OrLatin1(rawValue).trim();
  if (fallbackDecoded.length === 0) {
    return null;
  }

  return {
    text: fallbackDecoded,
    sourceTag: EXIF_SOURCE_TAG_USER_COMMENT,
  };
}

/**
 * 解码 `UNICODE\0` 之后的 UTF-16 载荷，优先遵循 BOM，否则遵循 TIFF `II`/`MM` 端序。
 *
 * @param payload - 去除 8 字节 `UNICODE\0` 前缀后的字节切片
 * @param tiffLittleEndian - TIFF 头部端序
 * @returns 候选文本条目，为空返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function decodeUnicodeUserCommentPayload(
  payload: Uint8Array,
  tiffLittleEndian: boolean,
): ExifTextCandidate | null {
  if (payload.length < UTF16_CODE_UNIT_BYTES) {
    return null;
  }

  let effectiveLittleEndian = tiffLittleEndian;
  let contentSlice = payload;
  let hasExplicitBom = false;

  if (
    payload.length >= UTF16_BOM_BYTES &&
    payload[0] === UTF16_BE_BOM_FIRST &&
    payload[1] === UTF16_BE_BOM_SECOND
  ) {
    effectiveLittleEndian = false;
    contentSlice = payload.subarray(UTF16_BOM_BYTES);
    hasExplicitBom = true;
  } else if (
    payload.length >= UTF16_BOM_BYTES &&
    payload[0] === UTF16_LE_BOM_FIRST &&
    payload[1] === UTF16_LE_BOM_SECOND
  ) {
    effectiveLittleEndian = true;
    contentSlice = payload.subarray(UTF16_BOM_BYTES);
    hasExplicitBom = true;
  }

  const primaryText = decodeUtf16Bytes(contentSlice, effectiveLittleEndian).trim();
  if (primaryText.length === 0) {
    return null;
  }

  const candidate: ExifTextCandidate = {
    text: primaryText,
    sourceTag: EXIF_SOURCE_TAG_USER_COMMENT,
  };

  if (!hasExplicitBom) {
    const alternateText = decodeUtf16Bytes(
      contentSlice,
      !effectiveLittleEndian,
    ).trim();
    if (alternateText.length > 0) {
      candidate.alternateEndianText = alternateText;
    }
  }

  return candidate;
}

/**
 * 从 TIFF 目录项中安全提取指定字节长度的字段值切片（区分内联 4 字节与偏移指针）。
 *
 * @param tiffBytes - 完整 TIFF 数据块
 * @param dataView - 对应 TIFF 数据块的 `DataView`
 * @param entryOffset - 当前 IFD 目录项起始偏移
 * @param totalByteLength - 目标字段的总字节长度
 * @param littleEndian - TIFF 端序
 * @returns 提取出的字节切片，越界则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function readTiffEntryValueBytes(
  tiffBytes: Uint8Array,
  dataView: DataView,
  entryOffset: number,
  totalByteLength: number,
  littleEndian: boolean,
): Uint8Array | null {
  if (totalByteLength <= 0) {
    return null;
  }

  if (totalByteLength <= TIFF_INLINE_VALUE_MAX_BYTES) {
    const inlineStart = entryOffset + TIFF_ENTRY_VALUE_OFFSET;
    return tiffBytes.subarray(inlineStart, inlineStart + totalByteLength);
  }

  const valueOffset = dataView.getUint32(
    entryOffset + TIFF_ENTRY_VALUE_OFFSET,
    littleEndian,
  );
  if (valueOffset > tiffBytes.length) {
    return null;
  }

  if (totalByteLength > tiffBytes.length - valueOffset) {
    return null;
  }

  return tiffBytes.subarray(valueOffset, valueOffset + totalByteLength);
}

/**
 * 解析 TIFF 二进制块中的 IFD0 与 Exif SubIFD，提取 `UserComment` 与 `ImageDescription`。
 *
 * @param tiffBytes - 以 `II` 或 `MM` 开头的 TIFF 字节切片
 * @param warnings - 收集告警的可变列表
 * @returns 成功提取的候选文本列表或安全拒绝原因
 * @throws {never} 本函数不主动抛出异常
 */
function extractCandidatesFromTiffBlock(
  tiffBytes: Uint8Array,
  warnings: string[],
): ExifExtractionResult {
  const candidates: ExifTextCandidate[] = [];

  if (tiffBytes.length < TIFF_HEADER_MIN_BYTES) {
    warnings.push(WARNING_EXIF_MALFORMED_BLOCK);
    return {
      ok: true,
      candidates,
      warnings,
    };
  }

  let littleEndian: boolean;
  if (
    tiffBytes[0] === TIFF_LITTLE_ENDIAN_FIRST &&
    tiffBytes[1] === TIFF_LITTLE_ENDIAN_SECOND
  ) {
    littleEndian = true;
  } else if (
    tiffBytes[0] === TIFF_BIG_ENDIAN_FIRST &&
    tiffBytes[1] === TIFF_BIG_ENDIAN_SECOND
  ) {
    littleEndian = false;
  } else {
    warnings.push(WARNING_EXIF_MALFORMED_BLOCK);
    return {
      ok: true,
      candidates,
      warnings,
    };
  }

  const dataView = new DataView(
    tiffBytes.buffer,
    tiffBytes.byteOffset,
    tiffBytes.byteLength,
  );
  const magic = dataView.getUint16(TIFF_MAGIC_OFFSET, littleEndian);
  if (magic !== TIFF_MAGIC_NUMBER) {
    warnings.push(WARNING_EXIF_MALFORMED_BLOCK);
    return {
      ok: true,
      candidates,
      warnings,
    };
  }

  const ifd0Offset = dataView.getUint32(TIFF_IFD0_POINTER_OFFSET, littleEndian);
  const pendingIfdOffsets: number[] = [ifd0Offset];
  const visitedOffsets = new Set<number>();

  while (pendingIfdOffsets.length > 0) {
    if (visitedOffsets.size >= IMAGE_METADATA_MAX_EXIF_IFD_CHAINS) {
      break;
    }

    const currentOffset = pendingIfdOffsets.shift();
    if (currentOffset === undefined) {
      break;
    }

    if (currentOffset < TIFF_HEADER_MIN_BYTES) {
      continue;
    }

    if (visitedOffsets.has(currentOffset)) {
      continue;
    }

    if (currentOffset + TIFF_IFD_COUNT_BYTES > tiffBytes.length) {
      continue;
    }

    visitedOffsets.add(currentOffset);

    const entryCount = dataView.getUint16(currentOffset, littleEndian);
    if (entryCount > IMAGE_METADATA_MAX_EXIF_IFD_ENTRIES) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_CHUNK_LIMIT_EXCEEDED,
        warnings,
      };
    }

    const entriesByteLength = entryCount * TIFF_IFD_ENTRY_BYTES;
    const entriesStart = currentOffset + TIFF_IFD_COUNT_BYTES;
    if (entriesByteLength > tiffBytes.length - entriesStart) {
      warnings.push(WARNING_EXIF_MALFORMED_BLOCK);
      continue;
    }

    for (let entryIndex = 0; entryIndex < entryCount; entryIndex += 1) {
      const entryOffset = entriesStart + entryIndex * TIFF_IFD_ENTRY_BYTES;
      const tag = dataView.getUint16(entryOffset, littleEndian);
      const fieldType = dataView.getUint16(
        entryOffset + TIFF_ENTRY_TYPE_OFFSET,
        littleEndian,
      );
      const count = dataView.getUint32(
        entryOffset + TIFF_ENTRY_COUNT_OFFSET,
        littleEndian,
      );

      if (tag === EXIF_TAG_EXIF_IFD_POINTER) {
        const subIfdOffset = dataView.getUint32(
          entryOffset + TIFF_ENTRY_VALUE_OFFSET,
          littleEndian,
        );
        if (subIfdOffset >= TIFF_HEADER_MIN_BYTES && !visitedOffsets.has(subIfdOffset)) {
          pendingIfdOffsets.push(subIfdOffset);
        }
        continue;
      }

      if (
        tag !== EXIF_TAG_USER_COMMENT &&
        tag !== EXIF_TAG_IMAGE_DESCRIPTION
      ) {
        continue;
      }

      const unitSize = getTiffTypeByteSize(fieldType);
      if (unitSize === 0) {
        continue;
      }

      const totalByteLength = count * unitSize;
      if (totalByteLength > IMAGE_METADATA_MAX_TEXT_CHUNK_BYTES) {
        return {
          ok: false,
          reason: IMAGE_METADATA_REJECT_TEXT_LIMIT_EXCEEDED,
          warnings,
        };
      }

      const rawValue = readTiffEntryValueBytes(
        tiffBytes,
        dataView,
        entryOffset,
        totalByteLength,
        littleEndian,
      );
      if (rawValue === null) {
        continue;
      }

      if (tag === EXIF_TAG_USER_COMMENT) {
        const commentCandidate = decodeExifUserComment(
          rawValue,
          littleEndian,
          warnings,
        );
        if (commentCandidate !== null) {
          candidates.push(commentCandidate);
        }
      } else {
        const descriptionText = decodeUtf8OrLatin1(rawValue).trim();
        if (descriptionText.length > 0) {
          candidates.push({
            text: descriptionText,
            sourceTag: EXIF_SOURCE_TAG_IMAGE_DESCRIPTION,
          });
        }
      }
    }

    const nextIfdPointerOffset = entriesStart + entriesByteLength;
    if (nextIfdPointerOffset + TIFF_IFD_NEXT_POINTER_BYTES <= tiffBytes.length) {
      const nextIfdOffset = dataView.getUint32(
        nextIfdPointerOffset,
        littleEndian,
      );
      if (nextIfdOffset >= TIFF_HEADER_MIN_BYTES && !visitedOffsets.has(nextIfdOffset)) {
        pendingIfdOffsets.push(nextIfdOffset);
      }
    }
  }

  return {
    ok: true,
    candidates,
    warnings,
  };
}

/**
 * 判断 JPEG 标记字节是否为无载荷长度的独立标记。
 *
 * @param marker - JPEG 标记字节
 * @returns 独立无长度标记返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function isStandaloneJpegMarker(marker: number): boolean {
  if (marker === JPEG_MARKER_TEM) {
    return true;
  }

  if (marker >= JPEG_MARKER_RST0 && marker <= JPEG_MARKER_RST7) {
    return true;
  }

  return false;
}

/**
 * 在 JPEG 熵编码扫描流中向前跳过压缩图像数据与字节填充（`0xFF 0x00`）及重启标记（`RST0`–`RST7`），
 * 定位下一个真实段标记的 `0xFF` 起始偏移，确保截断在扫描流中或缺失 `EOI` 的文件无法蒙混过关。
 *
 * @param bytes - 完整 JPEG 字节数组
 * @param scanStartOffset - `SOS` 段头结束后的熵数据起始偏移
 * @returns 下一个真实标记的 `0xFF` 偏移，若流提前结束返回 `-1`
 * @throws {never} 本函数不主动抛出异常
 */
function advancePastJpegEntropyScan(
  bytes: Uint8Array,
  scanStartOffset: number,
): number {
  let cursor = scanStartOffset;

  while (cursor < bytes.length) {
    if (bytes[cursor] !== JPEG_MARKER_PREFIX) {
      cursor += 1;
      continue;
    }

    const markerPrefixStart = cursor;
    while (cursor < bytes.length && bytes[cursor] === JPEG_MARKER_PREFIX) {
      cursor += 1;
    }

    if (cursor >= bytes.length) {
      return -1;
    }

    const nextByte = bytes[cursor];
    if (nextByte === JPEG_MARKER_FILL_ZERO || isStandaloneJpegMarker(nextByte)) {
      cursor += 1;
      continue;
    }

    return markerPrefixStart;
  }

  return -1;
}

/**
 * 离线扫描 JPEG 容器的 `APP1` EXIF 段并提取 `UserComment` / `ImageDescription` 候选文本，
 * 同时校验容器包含合法的 `SOS` 扫描段与终止 `EOI`（`0xFF 0xD9`）标记，拒绝截断不完整的 JPEG。
 *
 * @param bytes - 已通过 JPEG 魔数校验的字节数组
 * @returns 提取结果或安全拒绝原因
 * @throws {never} 本函数不主动抛出异常
 */
export function extractJpegExifCandidates(
  bytes: Uint8Array,
): ExifExtractionResult {
  const warnings: string[] = [];
  const candidates: ExifTextCandidate[] = [];

  if (bytes.length < JPEG_SOI_LENGTH + JPEG_SEGMENT_LENGTH_BYTES) {
    return {
      ok: false,
      reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
      warnings,
    };
  }

  const dataView = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  );
  let offset = JPEG_SOI_LENGTH;
  let segmentCount = 0;
  let hasStartOfScan = false;
  let hasEndOfImage = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== JPEG_MARKER_PREFIX) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
        warnings,
      };
    }

    while (offset < bytes.length && bytes[offset] === JPEG_MARKER_PREFIX) {
      offset += 1;
    }

    if (offset >= bytes.length) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
        warnings,
      };
    }

    const marker = bytes[offset];
    offset += 1;

    if (marker === JPEG_MARKER_FILL_ZERO) {
      continue;
    }

    if (marker === JPEG_MARKER_EOI) {
      hasEndOfImage = true;
      break;
    }

    if (isStandaloneJpegMarker(marker)) {
      continue;
    }

    segmentCount += 1;
    if (segmentCount > IMAGE_METADATA_MAX_JPEG_SEGMENTS) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_CHUNK_LIMIT_EXCEEDED,
        warnings,
      };
    }

    if (offset + JPEG_SEGMENT_LENGTH_BYTES > bytes.length) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
        warnings,
      };
    }

    const segmentLength = dataView.getUint16(offset, false);
    if (segmentLength < JPEG_SEGMENT_LENGTH_BYTES) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
        warnings,
      };
    }

    if (segmentLength > bytes.length - offset) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
        warnings,
      };
    }

    if (marker === JPEG_MARKER_SOS) {
      hasStartOfScan = true;
      const nextMarkerOffset = advancePastJpegEntropyScan(
        bytes,
        offset + segmentLength,
      );
      if (nextMarkerOffset < 0) {
        return {
          ok: false,
          reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
          warnings,
        };
      }

      offset = nextMarkerOffset;
      continue;
    }

    if (marker === JPEG_MARKER_APP1) {
      const payload = bytes.subarray(
        offset + JPEG_SEGMENT_LENGTH_BYTES,
        offset + segmentLength,
      );
      if (hasBytePrefix(payload, EXIF_HEADER_BYTES)) {
        const tiffSlice = payload.subarray(EXIF_HEADER_BYTES.length);
        const tiffResult = extractCandidatesFromTiffBlock(tiffSlice, warnings);
        if (tiffResult.ok === false) {
          return tiffResult;
        }

        for (const candidate of tiffResult.candidates) {
          candidates.push(candidate);
        }
      }
    }

    offset += segmentLength;
  }

  if (!hasStartOfScan || !hasEndOfImage) {
    return {
      ok: false,
      reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
      warnings,
    };
  }

  return {
    ok: true,
    candidates,
    warnings,
  };
}

/**
 * 校验 WebP 动画帧 `ANMF` 块内部是否包含完整且非空的 `VP8 ` 或 `VP8L` 子图像码流块，
 * 避免仅携带 `VP8X` 扩展头或空 `ANMF` 壳块的畸形 WebP 绕过完整性门禁。
 *
 * @param anmfPayload - `ANMF` chunk 原始载荷字节切片
 * @returns 包含合法子图像码流返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function hasValidAnmfFrameImageData(anmfPayload: Uint8Array): boolean {
  if (anmfPayload.length <= WEBP_ANMF_HEADER_BYTES + WEBP_CHUNK_HEADER_BYTES) {
    return false;
  }

  const subView = new DataView(
    anmfPayload.buffer,
    anmfPayload.byteOffset,
    anmfPayload.byteLength,
  );
  let cursor = WEBP_ANMF_HEADER_BYTES;
  let subChunkCount = 0;

  while (cursor < anmfPayload.length) {
    subChunkCount += 1;
    if (subChunkCount > IMAGE_METADATA_MAX_WEBP_CHUNKS) {
      return false;
    }

    if (cursor + WEBP_CHUNK_HEADER_BYTES > anmfPayload.length) {
      return false;
    }

    const subFourCc = decodeLatin1(
      anmfPayload.subarray(cursor, cursor + WEBP_CHUNK_FOURCC_BYTES),
    );
    const subSize = subView.getUint32(
      cursor + WEBP_CHUNK_FOURCC_BYTES,
      true,
    );
    const subPayloadStart = cursor + WEBP_CHUNK_HEADER_BYTES;
    if (subSize > anmfPayload.length - subPayloadStart) {
      return false;
    }

    if (WEBP_STATIC_IMAGE_CHUNK_FOURCCS.has(subFourCc) && subSize > 0) {
      return true;
    }

    let subPadding = 0;
    if (subSize % EVEN_PARITY_DIVISOR !== 0) {
      subPadding = 1;
    }

    cursor = subPayloadStart + subSize + subPadding;
  }

  return false;
}

/**
 * 离线扫描 WebP RIFF 容器中的 `EXIF` chunk（兼容带或不带 `Exif\0\0` 前缀的 TIFF 头），
 * 提取 `UserComment` / `ImageDescription` 候选文本，并依据 WebP 规范校验存在真实静态图像块
 * （`VP8 ` / `VP8L`）或合法动画帧（`VP8X` 动画标志 + `ANIM` + 含码流的 `ANMF`）。
 *
 * @param bytes - 已通过 WebP RIFF 魔数校验的字节数组
 * @returns 提取结果或安全拒绝原因
 * @throws {never} 本函数不主动抛出异常
 */
export function extractWebpExifCandidates(
  bytes: Uint8Array,
): ExifExtractionResult {
  const warnings: string[] = [];
  const candidates: ExifTextCandidate[] = [];

  if (bytes.length < WEBP_HEADER_BYTES) {
    return {
      ok: false,
      reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
      warnings,
    };
  }

  const dataView = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  );
  const riffSize = dataView.getUint32(WEBP_RIFF_SIZE_OFFSET, true);
  if (riffSize < WEBP_MIN_RIFF_SIZE) {
    return {
      ok: false,
      reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
      warnings,
    };
  }

  const declaredEnd = WEBP_RIFF_BASE_BYTES + riffSize;
  if (declaredEnd > bytes.length) {
    return {
      ok: false,
      reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
      warnings,
    };
  }

  let offset = WEBP_HEADER_BYTES;
  let chunkCount = 0;
  let hasStaticImageChunk = false;
  let hasVp8xAnimationFlag = false;
  let hasAnimChunk = false;
  let hasValidAnmfFrame = false;

  while (offset < declaredEnd) {
    chunkCount += 1;
    if (chunkCount > IMAGE_METADATA_MAX_WEBP_CHUNKS) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_CHUNK_LIMIT_EXCEEDED,
        warnings,
      };
    }

    if (offset + WEBP_CHUNK_HEADER_BYTES > declaredEnd) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
        warnings,
      };
    }

    const fourCc = decodeLatin1(
      bytes.subarray(offset, offset + WEBP_CHUNK_FOURCC_BYTES),
    );
    const chunkSize = dataView.getUint32(
      offset + WEBP_CHUNK_FOURCC_BYTES,
      true,
    );
    const payloadStart = offset + WEBP_CHUNK_HEADER_BYTES;
    if (chunkSize > declaredEnd - payloadStart) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
        warnings,
      };
    }

    if (fourCc === WEBP_CHUNK_VP8X_FOURCC) {
      if (chunkSize < WEBP_VP8X_REQUIRED_BYTES) {
        return {
          ok: false,
          reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
          warnings,
        };
      }

      const vp8xFlags = bytes[payloadStart];
      if ((vp8xFlags & WEBP_VP8X_ANIMATION_FLAG_MASK) !== 0) {
        hasVp8xAnimationFlag = true;
      }
    } else if (WEBP_STATIC_IMAGE_CHUNK_FOURCCS.has(fourCc) && chunkSize > 0) {
      hasStaticImageChunk = true;
    } else if (fourCc === WEBP_CHUNK_ANIM_FOURCC && chunkSize > 0) {
      hasAnimChunk = true;
    } else if (fourCc === WEBP_CHUNK_ANMF_FOURCC) {
      const anmfPayload = bytes.subarray(payloadStart, payloadStart + chunkSize);
      if (hasValidAnmfFrameImageData(anmfPayload)) {
        hasValidAnmfFrame = true;
      }
    } else if (fourCc === WEBP_CHUNK_EXIF_FOURCC) {
      if (chunkSize > IMAGE_METADATA_MAX_TEXT_CHUNK_BYTES) {
        return {
          ok: false,
          reason: IMAGE_METADATA_REJECT_TEXT_LIMIT_EXCEEDED,
          warnings,
        };
      }

      const rawPayload = bytes.subarray(payloadStart, payloadStart + chunkSize);
      let tiffSlice = rawPayload;
      if (hasBytePrefix(rawPayload, EXIF_HEADER_BYTES)) {
        tiffSlice = rawPayload.subarray(EXIF_HEADER_BYTES.length);
      }

      const tiffResult = extractCandidatesFromTiffBlock(tiffSlice, warnings);
      if (tiffResult.ok === false) {
        return tiffResult;
      }

      for (const candidate of tiffResult.candidates) {
        candidates.push(candidate);
      }
    }

    let padding = 0;
    if (chunkSize % EVEN_PARITY_DIVISOR !== 0) {
      padding = 1;
    }

    offset = payloadStart + chunkSize + padding;
  }

  const hasValidAnimatedWebp =
    hasVp8xAnimationFlag && hasAnimChunk && hasValidAnmfFrame;
  const hasValidStaticWebp = !hasVp8xAnimationFlag && hasStaticImageChunk;

  if (!hasValidStaticWebp && !hasValidAnimatedWebp) {
    return {
      ok: false,
      reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
      warnings,
    };
  }

  return {
    ok: true,
    candidates,
    warnings,
  };
}
