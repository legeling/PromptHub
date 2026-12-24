import { MEDIA_SAVE_MAX_BYTES } from "@prompthub/shared/constants/media-limits";
import type { ParsedImageGenerationLora } from "@prompthub/shared/types/image-generation-metadata";

/** 解析来源常量：Automatic1111 / Forge / SD WebUI。 */
export const IMAGE_METADATA_SOURCE_A1111 = "a1111" as const;

/** 解析来源常量：ComfyUI。 */
export const IMAGE_METADATA_SOURCE_COMFYUI = "comfyui" as const;

/** 解析来源常量：SwarmUI。 */
export const IMAGE_METADATA_SOURCE_SWARMUI = "swarmui" as const;

/** 容器格式常量：PNG。 */
export const IMAGE_METADATA_FORMAT_PNG = "png" as const;

/** 容器格式常量：JPEG。 */
export const IMAGE_METADATA_FORMAT_JPEG = "jpeg" as const;

/** 容器格式常量：WebP。 */
export const IMAGE_METADATA_FORMAT_WEBP = "webp" as const;

/** 解析结果状态常量：成功解析出 AI 生图元数据。 */
export const IMAGE_METADATA_STATUS_PARSED = "parsed" as const;

/** 解析结果状态常量：合法图片但未包含可识别 AI 元数据。 */
export const IMAGE_METADATA_STATUS_NO_METADATA = "no_metadata" as const;

/** 解析结果状态常量：畸形、截断、不支持或超限输入被安全拒绝。 */
export const IMAGE_METADATA_STATUS_REJECTED = "rejected" as const;

/** 拒绝原因常量：空输入或无效字节对象。 */
export const IMAGE_METADATA_REJECT_EMPTY_INPUT = "empty_input" as const;

/** 拒绝原因常量：输入超过最大字节上限。 */
export const IMAGE_METADATA_REJECT_INPUT_TOO_LARGE =
  "input_too_large" as const;

/** 拒绝原因常量：不受支持的图片或非图片格式。 */
export const IMAGE_METADATA_REJECT_UNSUPPORTED_FORMAT =
  "unsupported_format" as const;

/** 拒绝原因常量：容器结构截断、缺失结束标记或长度非法。 */
export const IMAGE_METADATA_REJECT_MALFORMED_CONTAINER =
  "malformed_container" as const;

/** 拒绝原因常量：容器块/段或 IFD 项数量超过安全上限。 */
export const IMAGE_METADATA_REJECT_CHUNK_LIMIT_EXCEEDED =
  "chunk_limit_exceeded" as const;

/** 拒绝原因常量：单个文本元数据块或 EXIF 字段字节数超限。 */
export const IMAGE_METADATA_REJECT_TEXT_LIMIT_EXCEEDED =
  "text_limit_exceeded" as const;

/** 拒绝原因常量：JSON 元数据字节数超过上限。 */
export const IMAGE_METADATA_REJECT_JSON_LIMIT_EXCEEDED =
  "json_limit_exceeded" as const;

/** 拒绝原因常量：ComfyUI 节点图规模超过安全上限。 */
export const IMAGE_METADATA_REJECT_GRAPH_LIMIT_EXCEEDED =
  "graph_limit_exceeded" as const;

/** 离线元数据解析允许的最大输入字节数（与本地媒体保存上限保持同源：20 MB）。 */
export const IMAGE_METADATA_MAX_INPUT_BYTES = MEDIA_SAVE_MAX_BYTES;

/** PNG 容器允许遍历的最大 chunk 数量上限，防止畸形文件造成长时间循环。 */
export const IMAGE_METADATA_MAX_PNG_CHUNKS = 4_096;

/** 单个文本元数据块或 EXIF 载荷允许的最大字节数（2 MB）。 */
export const IMAGE_METADATA_MAX_TEXT_CHUNK_BYTES = 2 * 1024 * 1024;

/** JSON 类元数据（ComfyUI / SwarmUI）允许的最大字节数（2 MB）。 */
export const IMAGE_METADATA_MAX_JSON_BYTES = 2 * 1024 * 1024;

/** ComfyUI 节点图允许的最大节点数量上限。 */
export const IMAGE_METADATA_MAX_COMFYUI_NODES = 2_048;

/** ComfyUI 节点链路追踪的最大递归跳数深度。 */
export const IMAGE_METADATA_MAX_COMFYUI_TRAVERSAL_DEPTH = 32;

/** ComfyUI 单次链路追踪允许访问的最大节点数上限。 */
export const IMAGE_METADATA_MAX_COMFYUI_VISITED_NODES = 256;

/** JPEG 容器允许扫描的最大段数量上限。 */
export const IMAGE_METADATA_MAX_JPEG_SEGMENTS = 1_024;

/** WebP RIFF 容器允许扫描的最大 chunk 数量上限。 */
export const IMAGE_METADATA_MAX_WEBP_CHUNKS = 1_024;

/** EXIF 单个 IFD 允许读取的最大目录项数量上限。 */
export const IMAGE_METADATA_MAX_EXIF_IFD_ENTRIES = 512;

/** EXIF IFD 链式跳转的最大层级上限，防止环形偏移死循环。 */
export const IMAGE_METADATA_MAX_EXIF_IFD_CHAINS = 16;

/** A1111 参数行允许解析的最大键值对数量上限。 */
export const IMAGE_METADATA_MAX_A1111_PARAM_PAIRS = 128;

/** 单张图片允许提取的最大 LoRA 数量上限。 */
export const IMAGE_METADATA_MAX_LORAS = 64;

const UTF8_DECODER_FATAL = new TextDecoder("utf-8", {
  fatal: true,
});
const UTF8_DECODER_LENIENT = new TextDecoder("utf-8", {
  fatal: false,
});
const UTF8_ENCODER = new TextEncoder();

const ZERO_BYTE = 0x00;
const MINIMUM_VALID_DIMENSION = 1;
const MAXIMUM_VALID_DIMENSION = 65_536;
const SIZE_SEPARATOR = "x";
const INLINE_LORA_PATTERN = /<(?:lora|lyco):([^:>]+):([^:>]+)(?::([^:>]+))?>/gi;
const UNIX_ABSOLUTE_PATH_PATTERN = /^\/(?:Users|home|var|tmp|private|opt|etc|mnt|Volumes|root|srv|usr)\//i;
const WINDOWS_ABSOLUTE_PATH_PATTERN = /^[a-zA-Z]:[\\/]/;
const UNC_PATH_PATTERN = /^\\\\/;
const PATH_SPLIT_PATTERN = /[\\/]+/;
const CRLF_OR_CR_PATTERN = /\r\n?/g;
const JSON_DOUBLE_QUOTE = "\"";
const JSON_BACKSLASH = "\\";
const JSON_MINUS_SIGN = "-";
const JSON_PURE_INTEGER_PATTERN = /^-?(?:0|[1-9]\d*)$/;
const JSON_NUMBER_BODY_CHAR_PATTERN = /[0-9eE.+-]/;
const JSON_VALUE_PREFIX_CHARS = new Set<string>([
  ":",
  "[",
  ",",
  " ",
  "\t",
  "\r",
  "\n",
]);
const JSON_VALUE_SUFFIX_CHARS = new Set<string>([
  ",",
  "}",
  "]",
  " ",
  "\t",
  "\r",
  "\n",
]);
const MIN_UNSAFE_INTEGER_DIGITS = 16;

/**
 * 优先按严格 UTF-8 解码字节切片；若字节为真实 Latin-1（如旧版 PNG `tEXt`），则安全回退按单字节码位解码。
 *
 * @param bytes - 待解码的原始字节切片
 * @returns 解码后的字符串（保留非空字符并剔除尾部 NUL 填充）
 * @throws {never} 本函数不主动抛出异常
 */
export function decodeUtf8OrLatin1(bytes: Uint8Array): string {
  const trimmedBytes = trimTrailingNullBytes(bytes);

  try {
    return UTF8_DECODER_FATAL.decode(trimmedBytes);
  } catch {
    return decodeLatin1(trimmedBytes);
  }
}

/**
 * 按宽松 UTF-8 解码字节切片并剔除尾部 NUL 填充。
 *
 * @param bytes - 待解码的原始字节切片
 * @returns 解码后的 UTF-8 字符串
 * @throws {never} 本函数不主动抛出异常
 */
export function decodeUtf8Lenient(bytes: Uint8Array): string {
  const trimmedBytes = trimTrailingNullBytes(bytes);
  return UTF8_DECODER_LENIENT.decode(trimmedBytes);
}

/**
 * 按 ISO-8859-1（单字节码位）解码字节序列，适用于 PNG 关键字与 ASCII 块标识。
 *
 * @param bytes - 待解码字节序列
 * @returns 对应的单字节码位字符串
 * @throws {never} 本函数不主动抛出异常
 */
export function decodeLatin1(bytes: Uint8Array): string {
  const characters: string[] = [];

  for (let index = 0; index < bytes.length; index += 1) {
    characters.push(String.fromCharCode(bytes[index]));
  }

  return characters.join("");
}

/**
 * 计算字符串的 UTF-8 编码字节长度，用于解析 JSON 前做字节容量门禁。
 *
 * @param value - 待测字符串
 * @returns UTF-8 编码后的精确字节数
 * @throws {never} 本函数不主动抛出异常
 */
export function measureUtf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

/**
 * 裁剪字节切片末尾连续的 `0x00` 填充字节，避免 EXIF/PNG 尾部 NUL 污染文本结果。
 *
 * @param bytes - 原始字节切片
 * @returns 去掉末尾 NUL 后的子切片视图
 * @throws {never} 本函数不主动抛出异常
 */
export function trimTrailingNullBytes(bytes: Uint8Array): Uint8Array {
  let endIndex = bytes.length;

  while (endIndex > 0 && bytes[endIndex - 1] === ZERO_BYTE) {
    endIndex -= 1;
  }

  return bytes.subarray(0, endIndex);
}

/**
 * 将不同平台的换行符统一规范为 `\n`。
 *
 * @param value - 原始文本
 * @returns 统一使用 `\n` 换行的文本
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeLineEndings(value: string): string {
  return value.replace(CRLF_OR_CR_PATTERN, "\n");
}

/**
 * 判断未知值是否为可安全按字段访问的普通对象（排除 `null` 与数组）。
 *
 * @param value - 待校验未知值
 * @returns 是普通对象返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== "object") {
    return false;
  }

  if (value === null) {
    return false;
  }

  if (Array.isArray(value)) {
    return false;
  }

  return true;
}

/**
 * 安全解析有限浮点数；非数字、空串或非有限值返回 `undefined`。
 *
 * @param value - 原始数值或数字字符串
 * @returns 有限数值或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function parseFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    if (Number.isFinite(value)) {
      return value;
    }

    return undefined;
  }

  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }

  return parsed;
}

/**
 * 安全解析正整数（用于步数、宽高、CLIP Skip 等非负整数参数）。
 *
 * @param value - 原始数值或整数字符串
 * @returns 正整数或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function parsePositiveInteger(value: unknown): number | undefined {
  const parsed = parseFiniteNumber(value);
  if (parsed === undefined) {
    return undefined;
  }

  if (!Number.isInteger(parsed)) {
    return undefined;
  }

  if (parsed < MINIMUM_VALID_DIMENSION) {
    return undefined;
  }

  return parsed;
}

/**
 * 校验并规范化图片宽高尺寸，仅接受合理正整数区间。
 *
 * @param value - 原始宽高值
 * @returns 合法像素值或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function parseValidDimension(value: unknown): number | undefined {
  const parsed = parsePositiveInteger(value);
  if (parsed === undefined) {
    return undefined;
  }

  if (parsed > MAXIMUM_VALID_DIMENSION) {
    return undefined;
  }

  return parsed;
}

/**
 * 根据合法宽高拼接标准尺寸文本（如 `1024x1536`）。
 *
 * @param width - 合法像素宽度
 * @param height - 合法像素高度
 * @returns 标准尺寸文本，任一维度无效返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function buildSizeLabel(
  width: number | undefined,
  height: number | undefined,
): string | undefined {
  if (width === undefined) {
    return undefined;
  }

  if (height === undefined) {
    return undefined;
  }

  return `${width}${SIZE_SEPARATOR}${height}`;
}

/**
 * 将种子值规范化为字符串（保留大整数数字位，避免 JS 浮点精度丢失）。
 *
 * @param value - 原始种子值
 * @returns 规范化种子字符串，无效返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeSeedValue(value: unknown): string | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return undefined;
    }

    return String(Math.trunc(value));
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return undefined;
    }

    return trimmed;
  }

  return undefined;
}

/**
 * 清理模型或 LoRA 名称中可能携带的宿主机绝对路径，仅保留安全文件名或相对模型标识，
 * 确保离线解析与备注输出绝不泄露本机目录路径。
 *
 * @param rawName - 原始模型或 LoRA 名称
 * @returns 脱敏后的安全名称，空值返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function sanitizeMetadataAssetName(
  rawName: string | undefined,
): string | undefined {
  if (rawName === undefined) {
    return undefined;
  }

  const trimmed = rawName.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const isAbsolutePath =
    UNIX_ABSOLUTE_PATH_PATTERN.test(trimmed) ||
    WINDOWS_ABSOLUTE_PATH_PATTERN.test(trimmed) ||
    UNC_PATH_PATTERN.test(trimmed) ||
    trimmed.startsWith("/");

  if (!isAbsolutePath) {
    return trimmed;
  }

  const segments = trimmed
    .split(PATH_SPLIT_PATTERN)
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return undefined;
  }

  return segments[segments.length - 1];
}

/**
 * 判断字符是否为 ASCII 十进制数字（`0`–`9`）。
 *
 * @param ch - 单个字符
 * @returns 是数字字符返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

/**
 * 扫描并仅对 JSON 字符串字面量之外、超出 `Number.MAX_SAFE_INTEGER` 精度的纯整数字面量加引号，
 * 避免 `JSON.parse` 将 64 位随机种子（如 `9007199254740993`）静默舍入为 IEEE 754 近似值。
 *
 * @param rawJsonText - 原始 JSON 文本
 * @returns 已对不安全整数加引号的等价 JSON 文本
 * @throws {never} 本函数不主动抛出异常
 */
function quoteUnsafeJsonIntegerTokens(rawJsonText: string): string {
  const output: string[] = [];
  let inString = false;
  let escaping = false;
  let index = 0;

  while (index < rawJsonText.length) {
    const ch = rawJsonText[index];

    if (inString) {
      output.push(ch);
      if (escaping) {
        escaping = false;
      } else if (ch === JSON_BACKSLASH) {
        escaping = true;
      } else if (ch === JSON_DOUBLE_QUOTE) {
        inString = false;
      }

      index += 1;
      continue;
    }

    if (ch === JSON_DOUBLE_QUOTE) {
      inString = true;
      output.push(ch);
      index += 1;
      continue;
    }

    const startsNumber = ch === JSON_MINUS_SIGN || isAsciiDigit(ch);
    const hasValidPrefix =
      index === 0 || JSON_VALUE_PREFIX_CHARS.has(rawJsonText[index - 1]);

    if (startsNumber && hasValidPrefix) {
      let endIndex = index + 1;
      while (
        endIndex < rawJsonText.length &&
        JSON_NUMBER_BODY_CHAR_PATTERN.test(rawJsonText[endIndex])
      ) {
        endIndex += 1;
      }

      const token = rawJsonText.slice(index, endIndex);
      const hasValidSuffix =
        endIndex === rawJsonText.length ||
        JSON_VALUE_SUFFIX_CHARS.has(rawJsonText[endIndex]);

      if (
        hasValidSuffix &&
        token.length >= MIN_UNSAFE_INTEGER_DIGITS &&
        JSON_PURE_INTEGER_PATTERN.test(token) &&
        !Number.isSafeInteger(Number(token))
      ) {
        output.push(`${JSON_DOUBLE_QUOTE}${token}${JSON_DOUBLE_QUOTE}`);
      } else {
        output.push(token);
      }

      index = endIndex;
      continue;
    }

    output.push(ch);
    index += 1;
  }

  return output.join("");
}

/**
 * 解析 JSON 文本并完整保留超出 JS 安全整数范围（`> 2^53 - 1`）的纯整数字面量原始数字位。
 *
 * @param rawJsonText - 原始 JSON 文本
 * @returns 解析后的 JSON 值，语法非法时返回 `undefined`
 * @throws {never} 本函数捕获 `JSON.parse` 语法错误并返回 `undefined`，不主动抛错
 */
export function parseJsonPreservingUnsafeIntegers(rawJsonText: string): unknown {
  const safeJsonText = quoteUnsafeJsonIntegerTokens(rawJsonText);

  try {
    return JSON.parse(safeJsonText);
  } catch {
    return undefined;
  }
}

/**
 * 从提示词文本中提取内联 `<lora:name:weight[:clipWeight]>` / `<lyco:...>` 引用并去重。
 *
 * @param promptText - 提示词正文
 * @returns 去重且受上限约束的 LoRA 列表
 * @throws {never} 本函数不主动抛出异常
 */
export function extractInlineLorasFromPrompt(
  promptText: string,
): ParsedImageGenerationLora[] {
  const results: ParsedImageGenerationLora[] = [];
  const seenNames = new Set<string>();
  const matcher = new RegExp(
    INLINE_LORA_PATTERN.source,
    INLINE_LORA_PATTERN.flags,
  );

  let match = matcher.exec(promptText);
  while (match !== null) {
    if (results.length >= IMAGE_METADATA_MAX_LORAS) {
      break;
    }

    const sanitizedName = sanitizeMetadataAssetName(match[1]);
    if (sanitizedName !== undefined) {
      const normalizedKey = sanitizedName.toLowerCase();
      if (!seenNames.has(normalizedKey)) {
        seenNames.add(normalizedKey);

        const loraItem: ParsedImageGenerationLora = {
          name: sanitizedName,
        };
        const parsedWeight = parseFiniteNumber(match[2]);
        if (parsedWeight !== undefined) {
          loraItem.weight = parsedWeight;
        }

        const parsedClipWeight = parseFiniteNumber(match[3]);
        if (parsedClipWeight !== undefined) {
          loraItem.clipWeight = parsedClipWeight;
        }

        results.push(loraItem);
      }
    }

    match = matcher.exec(promptText);
  }

  return results;
}
