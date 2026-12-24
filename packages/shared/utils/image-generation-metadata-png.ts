import type { ImageGenerationMetadataRejectReason } from "@prompthub/shared/types/image-generation-metadata";
import {
  decodeLatin1,
  decodeUtf8Lenient,
  decodeUtf8OrLatin1,
  IMAGE_METADATA_MAX_PNG_CHUNKS,
  IMAGE_METADATA_MAX_TEXT_CHUNK_BYTES,
  IMAGE_METADATA_REJECT_CHUNK_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
  IMAGE_METADATA_REJECT_TEXT_LIMIT_EXCEEDED,
} from "@prompthub/shared/utils/image-generation-metadata-limits";

const PNG_SIGNATURE_LENGTH = 8;
const PNG_CHUNK_LENGTH_FIELD_BYTES = 4;
const PNG_CHUNK_TYPE_FIELD_BYTES = 4;
const PNG_CHUNK_CRC_FIELD_BYTES = 4;
const PNG_CHUNK_OVERHEAD_BYTES =
  PNG_CHUNK_LENGTH_FIELD_BYTES +
  PNG_CHUNK_TYPE_FIELD_BYTES +
  PNG_CHUNK_CRC_FIELD_BYTES;
const PNG_MAX_SPEC_CHUNK_LENGTH = 0x7fffffff;
const PNG_IHDR_REQUIRED_LENGTH = 13;
const PNG_IEND_REQUIRED_LENGTH = 0;
const PNG_FIRST_CHUNK_INDEX = 1;
const PNG_NULL_SEPARATOR = 0x00;
const PNG_ITXT_UNCOMPRESSED_FLAG = 0;
const PNG_ITXT_COMPRESSED_FLAG = 1;
const PNG_ITXT_FLAGS_BYTES = 2;
const PNG_ZTXT_METHOD_BYTES = 1;

const CHUNK_TYPE_IHDR = "IHDR";
const CHUNK_TYPE_IDAT = "IDAT";
const CHUNK_TYPE_TEXT = "tEXt";
const CHUNK_TYPE_ITXT = "iTXt";
const CHUNK_TYPE_ZTXT = "zTXt";
const CHUNK_TYPE_IEND = "IEND";

const WARNING_PREFIX_COMPRESSED_ITXT = "skipped_compressed_itxt:";
const WARNING_PREFIX_COMPRESSED_ZTXT = "skipped_compressed_ztxt:";
const WARNING_PREFIX_MALFORMED_TEXT_CHUNK = "skipped_malformed_png_text_chunk:";
const UNKNOWN_KEYWORD_FALLBACK = "unknown";

/** 从 PNG 文本块中提取的单条键值对。 */
export interface PngTextEntry {
  /** 文本块关键字（如 `parameters`、`prompt`、`sui_image_params`）。 */
  keyword: string;
  /** 解码后的文本内容。 */
  text: string;
  /** 来源 chunk 类型。 */
  chunkType: "tEXt" | "iTXt";
}

/** PNG 文本块解析成功结果。 */
export interface PngTextExtractionSuccess {
  ok: true;
  entries: PngTextEntry[];
  warnings: string[];
}

/** PNG 文本块解析拒绝结果。 */
export interface PngTextExtractionRejected {
  ok: false;
  reason: ImageGenerationMetadataRejectReason;
  warnings: string[];
}

/** PNG 容器文本块解析结果联合类型。 */
export type PngTextExtractionResult =
  | PngTextExtractionSuccess
  | PngTextExtractionRejected;

/**
 * 在字节切片的指定范围内查找首个 `0x00` 分隔字节索引。
 *
 * @param bytes - 目标字节切片
 * @param startOffset - 起始搜索偏移
 * @returns 找到返回索引，否则返回 `-1`
 * @throws {never} 本函数不主动抛出异常
 */
function findNullByteIndex(bytes: Uint8Array, startOffset: number): number {
  for (let index = startOffset; index < bytes.length; index += 1) {
    if (bytes[index] === PNG_NULL_SEPARATOR) {
      return index;
    }
  }

  return -1;
}

/**
 * 解析单个 PNG `tEXt` 块（`keyword \0 text`）。
 *
 * @param payload - `tEXt` 块原始数据切片
 * @returns 解析成功返回文本条目，结构畸形返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function parsePngTextChunk(payload: Uint8Array): PngTextEntry | null {
  const nullIndex = findNullByteIndex(payload, 0);
  if (nullIndex <= 0) {
    return null;
  }

  const keyword = decodeLatin1(payload.subarray(0, nullIndex)).trim();
  if (keyword.length === 0) {
    return null;
  }

  const textBytes = payload.subarray(nullIndex + 1);
  const text = decodeUtf8OrLatin1(textBytes);

  return {
    keyword,
    text,
    chunkType: CHUNK_TYPE_TEXT,
  };
}

/**
 * 解析单个 PNG `iTXt` 块。
 * 遇到压缩块（`compressionFlag === 1`）时记录告警并安全跳过，避免引入 Node 专属原生依赖或导致浏览器端崩溃。
 *
 * @param payload - `iTXt` 块原始数据切片
 * @param warnings - 收集解析告警的可变列表
 * @returns 未压缩且合法时返回文本条目，跳过或畸形时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function parsePngInternationalTextChunk(
  payload: Uint8Array,
  warnings: string[],
): PngTextEntry | null {
  const keywordEnd = findNullByteIndex(payload, 0);
  if (keywordEnd <= 0) {
    warnings.push(`${WARNING_PREFIX_MALFORMED_TEXT_CHUNK}${CHUNK_TYPE_ITXT}`);
    return null;
  }

  const keyword = decodeLatin1(payload.subarray(0, keywordEnd)).trim();
  const flagsStart = keywordEnd + 1;
  if (flagsStart + PNG_ITXT_FLAGS_BYTES > payload.length) {
    warnings.push(`${WARNING_PREFIX_MALFORMED_TEXT_CHUNK}${CHUNK_TYPE_ITXT}`);
    return null;
  }

  const compressionFlag = payload[flagsStart];
  const languageTagStart = flagsStart + PNG_ITXT_FLAGS_BYTES;
  const languageTagEnd = findNullByteIndex(payload, languageTagStart);
  if (languageTagEnd < 0) {
    warnings.push(`${WARNING_PREFIX_MALFORMED_TEXT_CHUNK}${CHUNK_TYPE_ITXT}`);
    return null;
  }

  const translatedKeywordStart = languageTagEnd + 1;
  const translatedKeywordEnd = findNullByteIndex(
    payload,
    translatedKeywordStart,
  );
  if (translatedKeywordEnd < 0) {
    warnings.push(`${WARNING_PREFIX_MALFORMED_TEXT_CHUNK}${CHUNK_TYPE_ITXT}`);
    return null;
  }

  if (compressionFlag === PNG_ITXT_COMPRESSED_FLAG) {
    const safeKeyword = resolveWarningKeyword(keyword);
    warnings.push(`${WARNING_PREFIX_COMPRESSED_ITXT}${safeKeyword}`);
    return null;
  }

  if (compressionFlag !== PNG_ITXT_UNCOMPRESSED_FLAG) {
    warnings.push(`${WARNING_PREFIX_MALFORMED_TEXT_CHUNK}${CHUNK_TYPE_ITXT}`);
    return null;
  }

  if (keyword.length === 0) {
    return null;
  }

  const textStart = translatedKeywordEnd + 1;
  const text = decodeUtf8Lenient(payload.subarray(textStart));

  return {
    keyword,
    text,
    chunkType: CHUNK_TYPE_ITXT,
  };
}

/**
 * 识别 PNG `zTXt` 压缩块并安全记录跳过告警，不执行原生解压以避免跨端风险。
 *
 * @param payload - `zTXt` 块原始数据切片
 * @param warnings - 收集解析告警的可变列表
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function handlePngCompressedTextChunk(
  payload: Uint8Array,
  warnings: string[],
): void {
  const keywordEnd = findNullByteIndex(payload, 0);
  if (keywordEnd <= 0 || keywordEnd + 1 + PNG_ZTXT_METHOD_BYTES > payload.length) {
    warnings.push(`${WARNING_PREFIX_MALFORMED_TEXT_CHUNK}${CHUNK_TYPE_ZTXT}`);
    return;
  }

  const keyword = decodeLatin1(payload.subarray(0, keywordEnd)).trim();
  const safeKeyword = resolveWarningKeyword(keyword);
  warnings.push(`${WARNING_PREFIX_COMPRESSED_ZTXT}${safeKeyword}`);
}

/**
 * 为告警消息规范化关键字，空关键字统一回退为占位标识。
 *
 * @param keyword - 原始块关键字
 * @returns 非空告警关键字
 * @throws {never} 本函数不主动抛出异常
 */
function resolveWarningKeyword(keyword: string): string {
  if (keyword.length > 0) {
    return keyword;
  }

  return UNKNOWN_KEYWORD_FALLBACK;
}

/**
 * 判断 PNG chunk 类型是否属于需要检查文本字节上限的文本元数据块。
 *
 * @param chunkType - 4 字节 ASCII 块类型
 * @returns 属于文本块返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function isPngTextChunkType(chunkType: string): boolean {
  if (chunkType === CHUNK_TYPE_TEXT) {
    return true;
  }

  if (chunkType === CHUNK_TYPE_ITXT) {
    return true;
  }

  if (chunkType === CHUNK_TYPE_ZTXT) {
    return true;
  }

  return false;
}

/**
 * 离线遍历 PNG 容器中的所有 chunk，提取 `tEXt` 与未压缩 `iTXt` 文本元数据，
 * 并对压缩块（`iTXt` compressionFlag=1、`zTXt`）、截断 chunk、超长文本块与 chunk 数量上限做严格边界保护。
 *
 * @param bytes - 已通过 PNG 文件头魔数校验的字节数组
 * @returns 提取出的文本块列表或安全拒绝原因
 * @throws {never} 本函数不主动抛出异常
 */
export function extractPngTextChunks(
  bytes: Uint8Array,
): PngTextExtractionResult {
  const warnings: string[] = [];
  const entries: PngTextEntry[] = [];

  if (bytes.length < PNG_SIGNATURE_LENGTH + PNG_CHUNK_OVERHEAD_BYTES) {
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
  let offset = PNG_SIGNATURE_LENGTH;
  let chunkCount = 0;
  let hasIhdr = false;
  let hasIdat = false;
  let hasIend = false;

  while (offset < bytes.length) {
    chunkCount += 1;
    if (chunkCount > IMAGE_METADATA_MAX_PNG_CHUNKS) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_CHUNK_LIMIT_EXCEEDED,
        warnings,
      };
    }

    if (offset + PNG_CHUNK_OVERHEAD_BYTES > bytes.length) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
        warnings,
      };
    }

    const chunkLength = dataView.getUint32(offset, false);
    if (chunkLength > PNG_MAX_SPEC_CHUNK_LENGTH) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
        warnings,
      };
    }

    const payloadStart =
      offset + PNG_CHUNK_LENGTH_FIELD_BYTES + PNG_CHUNK_TYPE_FIELD_BYTES;
    const remainingForPayloadAndCrc = bytes.length - payloadStart;
    if (chunkLength + PNG_CHUNK_CRC_FIELD_BYTES > remainingForPayloadAndCrc) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
        warnings,
      };
    }

    const chunkType = decodeLatin1(
      bytes.subarray(
        offset + PNG_CHUNK_LENGTH_FIELD_BYTES,
        payloadStart,
      ),
    );

    if (chunkCount === PNG_FIRST_CHUNK_INDEX) {
      if (
        chunkType !== CHUNK_TYPE_IHDR ||
        chunkLength !== PNG_IHDR_REQUIRED_LENGTH
      ) {
        return {
          ok: false,
          reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
          warnings,
        };
      }

      hasIhdr = true;
    }

    if (chunkType === CHUNK_TYPE_IDAT) {
      hasIdat = true;
    }

    if (
      isPngTextChunkType(chunkType) &&
      chunkLength > IMAGE_METADATA_MAX_TEXT_CHUNK_BYTES
    ) {
      return {
        ok: false,
        reason: IMAGE_METADATA_REJECT_TEXT_LIMIT_EXCEEDED,
        warnings,
      };
    }

    const payload = bytes.subarray(payloadStart, payloadStart + chunkLength);

    if (chunkType === CHUNK_TYPE_TEXT) {
      const parsedEntry = parsePngTextChunk(payload);
      if (parsedEntry !== null) {
        entries.push(parsedEntry);
      } else {
        warnings.push(`${WARNING_PREFIX_MALFORMED_TEXT_CHUNK}${CHUNK_TYPE_TEXT}`);
      }
    } else if (chunkType === CHUNK_TYPE_ITXT) {
      const parsedEntry = parsePngInternationalTextChunk(payload, warnings);
      if (parsedEntry !== null) {
        entries.push(parsedEntry);
      }
    } else if (chunkType === CHUNK_TYPE_ZTXT) {
      handlePngCompressedTextChunk(payload, warnings);
    }

    offset = payloadStart + chunkLength + PNG_CHUNK_CRC_FIELD_BYTES;

    if (chunkType === CHUNK_TYPE_IEND) {
      if (chunkLength !== PNG_IEND_REQUIRED_LENGTH) {
        return {
          ok: false,
          reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
          warnings,
        };
      }

      hasIend = true;
      break;
    }
  }

  if (!hasIhdr || !hasIdat || !hasIend) {
    return {
      ok: false,
      reason: IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
      warnings,
    };
  }

  return {
    ok: true,
    entries,
    warnings,
  };
}
