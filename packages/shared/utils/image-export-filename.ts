/** 支持原图导出的图片扩展名白名单（与本地媒体协议和魔数检测一致）。 */
export const SUPPORTED_IMAGE_EXPORT_EXTENSIONS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
] as const;

/** 导出文件名基础段最大字符长度（不含扩展名），避免超长标题导致跨平台路径受限。 */
export const IMAGE_EXPORT_FILENAME_MAX_BASE_LENGTH = 80;

/** 建议文件名为空或净化后无有效字符时使用的默认基础文件名。 */
export const DEFAULT_IMAGE_EXPORT_BASE_NAME = "prompt-image";

const SUPPORTED_EXTENSION_SET: ReadonlySet<string> = new Set(
  SUPPORTED_IMAGE_EXPORT_EXTENSIONS,
);

const MIME_TO_EXTENSION_MAP: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

const ILLEGAL_FILENAME_CHARS_PATTERN = /[<>:"/\\|?*\u0000-\u001F\u007F]+/g;
const MULTI_WHITESPACE_PATTERN = /\s+/g;
const LEADING_TRAILING_DOTS_AND_SPACES_PATTERN = /^[.\s]+|[.\s]+$/g;
const WINDOWS_RESERVED_NAME_PATTERN =
  /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i;
const TRAILING_SUPPORTED_EXTENSION_PATTERN = /\.(?:png|jpe?g|webp|gif)$/i;

/**
 * 规范化受支持的图片扩展名（小写且带前导 `.`）；不在白名单内时返回 `null`。
 *
 * @param extension - 原始扩展名（如 `".PNG"` 或 `"webp"`）
 * @returns 规范化后的扩展名或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeImageExportExtension(
  extension: string | undefined | null,
): string | null {
  if (typeof extension !== "string") {
    return null;
  }
  const trimmed = extension.trim().toLowerCase();
  if (trimmed.length === 0) {
    return null;
  }
  let candidate = trimmed;
  if (!candidate.startsWith(".")) {
    candidate = `.${candidate}`;
  }
  if (!SUPPORTED_EXTENSION_SET.has(candidate)) {
    return null;
  }
  return candidate;
}

/**
 * 根据图片 MIME 类型推断受支持的扩展名（自动剥离 `; charset=...` 等参数）。
 *
 * @param mimeType - 原始 MIME 字符串
 * @returns 匹配的扩展名或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function inferImageExtensionFromMime(
  mimeType: string | undefined | null,
): string | null {
  if (typeof mimeType !== "string") {
    return null;
  }
  const normalizedMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalizedMime in MIME_TO_EXTENSION_MAP) {
    return MIME_TO_EXTENSION_MAP[normalizedMime];
  }
  return null;
}

/**
 * 净化基础文件名片段：移除跨平台非法路径字符与控制字符、压缩空白、截断超长标题并规避 Windows 保留设备名。
 *
 * @param rawName - 原始建议文件名或来源基础名
 * @returns 净化后的安全基础名（可能为空字符串）
 * @throws {never} 本函数不主动抛出异常
 */
function sanitizeBaseNameSegment(rawName: string | undefined): string {
  if (typeof rawName !== "string") {
    return "";
  }
  const withoutExt = rawName
    .trim()
    .replace(TRAILING_SUPPORTED_EXTENSION_PATTERN, "");
  const replaced = withoutExt
    .replace(ILLEGAL_FILENAME_CHARS_PATTERN, "-")
    .replace(MULTI_WHITESPACE_PATTERN, " ")
    .replace(LEADING_TRAILING_DOTS_AND_SPACES_PATTERN, "");
  if (replaced.length === 0) {
    return "";
  }
  let bounded = replaced;
  if (bounded.length > IMAGE_EXPORT_FILENAME_MAX_BASE_LENGTH) {
    bounded = bounded
      .slice(0, IMAGE_EXPORT_FILENAME_MAX_BASE_LENGTH)
      .replace(LEADING_TRAILING_DOTS_AND_SPACES_PATTERN, "");
  }
  if (bounded.length === 0) {
    return "";
  }
  const firstDotIndex = bounded.indexOf(".");
  let firstSegment = bounded;
  if (firstDotIndex !== -1) {
    firstSegment = bounded.slice(0, firstDotIndex).trim();
  }
  if (WINDOWS_RESERVED_NAME_PATTERN.test(firstSegment)) {
    const prefixed = `_${bounded}`;
    if (prefixed.length > IMAGE_EXPORT_FILENAME_MAX_BASE_LENGTH) {
      return prefixed
        .slice(0, IMAGE_EXPORT_FILENAME_MAX_BASE_LENGTH)
        .replace(LEADING_TRAILING_DOTS_AND_SPACES_PATTERN, "");
    }
    return prefixed;
  }
  return bounded;
}

/**
 * 基于用户建议名、来源兜底名与真实检测扩展名构造安全跨平台默认导出文件名。
 * 真实扩展名始终以传入的 `detectedExtension` 为准，避免用户建议名中的错误后缀与原图实际编码不符。
 *
 * @param suggestedName - 用户或调用方建议文件名（如 Prompt 标题与序号）
 * @param detectedExtension - 按魔数或受控 MIME 检测得到的真实图片扩展名
 * @param fallbackBaseName - 建议名无效时可选使用的来源文件基础名
 * @returns 净化后带真实扩展名的安全文件名
 * @throws {never} 本函数不主动抛出异常
 */
export function sanitizeImageExportFileName(
  suggestedName: string | undefined,
  detectedExtension: string,
  fallbackBaseName?: string,
): string {
  const normalizedExtension =
    normalizeImageExportExtension(detectedExtension) ?? ".png";
  let baseName = sanitizeBaseNameSegment(suggestedName);
  if (baseName.length === 0) {
    baseName = sanitizeBaseNameSegment(fallbackBaseName);
  }
  if (baseName.length === 0) {
    baseName = DEFAULT_IMAGE_EXPORT_BASE_NAME;
  }
  return `${baseName}${normalizedExtension}`;
}
