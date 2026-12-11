/** 识别 PNG/JPEG/WebP/GIF 文件头魔数所需的最小头部字节长度。 */
export const IMAGE_MAGIC_HEADER_BYTES = 12;

/** 严格 Base64 字符集与末尾填充格式（需配合 `length > 0 && length % 4 === 0` 使用，避免大载荷下分组量词触发正则栈溢出）。 */
export const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]*(?:==|=)?$/;

const DATA_IMAGE_HEADER_PATTERN =
  /^data:image\/(png|jpeg|jpg|webp|gif);base64$/i;

const PNG_MAGIC_BYTES: readonly number[] = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
];
const JPEG_MAGIC_BYTES: readonly number[] = [0xff, 0xd8, 0xff];
const RIFF_MAGIC_BYTES: readonly number[] = [0x52, 0x49, 0x46, 0x46];
const WEBP_MAGIC_BYTES: readonly number[] = [0x57, 0x45, 0x42, 0x50];
const GIF87A_MAGIC_BYTES: readonly number[] = [
  0x47, 0x49, 0x46, 0x38, 0x37, 0x61,
];
const GIF89A_MAGIC_BYTES: readonly number[] = [
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
];

const EXTENSION_TO_IMAGE_MIME_MAP: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/** 经严格校验的 `data:image/*;base64,...` 解析结果。 */
export interface ParsedStrictDataImageUrl {
  /** 声明的图片子类型（小写，如 `"png"` / `"jpeg"` / `"webp"` / `"gif"`）。 */
  declaredSubtype: string;
  /** 经严格长度与填充规则校验的 Base64 载荷字符串。 */
  base64Payload: string;
  /** 解码后的精确字节长度（用于在分配解码缓冲前拦截超限载荷）。 */
  decodedLength: number;
}

/**
 * 判断字节数组在指定偏移处是否完全匹配目标签名序列。
 *
 * @param bytes - 待检测字节序列
 * @param offset - 起始偏移量
 * @param signature - 目标魔数字节序列
 * @returns 完全匹配返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function matchesByteSequence(
  bytes: Uint8Array,
  offset: number,
  signature: readonly number[],
): boolean {
  if (bytes.length < offset + signature.length) {
    return false;
  }
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[offset + index] !== signature[index]) {
      return false;
    }
  }
  return true;
}

/**
 * 通过文件头魔数字节检测真实图片格式扩展名（纯 TS 实现，供主进程与渲染进程共享复用）。
 * 防止伪造扩展名、伪造 `image/*` 响应头或非图片文本字节绕过导出安全校验。
 *
 * @param bytes - 待校验的图片原始字节或头部切片（至少 12 字节可覆盖全部受支持格式）
 * @returns 检测到的标准扩展名（`.png` / `.jpg` / `.webp` / `.gif`），非受支持图片返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function detectImageBytesExtension(bytes: Uint8Array): string | null {
  if (matchesByteSequence(bytes, 0, PNG_MAGIC_BYTES)) {
    return ".png";
  }
  if (matchesByteSequence(bytes, 0, JPEG_MAGIC_BYTES)) {
    return ".jpg";
  }
  if (
    matchesByteSequence(bytes, 0, RIFF_MAGIC_BYTES) &&
    matchesByteSequence(bytes, 8, WEBP_MAGIC_BYTES)
  ) {
    return ".webp";
  }
  if (
    matchesByteSequence(bytes, 0, GIF87A_MAGIC_BYTES) ||
    matchesByteSequence(bytes, 0, GIF89A_MAGIC_BYTES)
  ) {
    return ".gif";
  }
  return null;
}

/**
 * 将已验证的图片扩展名映射为对应的标准 MIME 类型。
 *
 * @param extension - 受支持的图片扩展名（如 `.png` / `.jpg` / `.jpeg` / `.webp` / `.gif`）
 * @returns 标准图片 MIME 类型，不在白名单内返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function getImageMimeFromExtension(extension: string): string | null {
  const normalized = extension.trim().toLowerCase();
  if (normalized in EXTENSION_TO_IMAGE_MIME_MAP) {
    return EXTENSION_TO_IMAGE_MIME_MAP[normalized];
  }
  return null;
}

/**
 * 计算经严格校验的 Base64 字符串解码后的精确字节长度。
 *
 * @param base64Payload - 已通过 `STRICT_BASE64_PATTERN` 校验的非空 Base64 载荷
 * @returns 解码后的精确字节数
 * @throws {never} 本函数不主动抛出异常
 */
export function calculateDecodedBase64Bytes(base64Payload: string): number {
  let padding = 0;
  if (base64Payload.endsWith("==")) {
    padding = 2;
  } else if (base64Payload.endsWith("=")) {
    padding = 1;
  }
  return (base64Payload.length / 4) * 3 - padding;
}

/**
 * 解析并严格校验 `data:image/(png|jpeg|jpg|webp|gif);base64,...` 载荷：
 * 拒绝空载荷、非 4 倍数长度、非法中间/多余 `=` 填充以及不受支持的图片子类型。
 *
 * @param source - 原始 Data URL 字符串
 * @returns 校验通过返回解析结果，不合法返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function parseStrictDataImageUrl(
  source: string,
): ParsedStrictDataImageUrl | null {
  const commaIndex = source.indexOf(",");
  if (commaIndex <= 0) {
    return null;
  }
  const headerMatch = DATA_IMAGE_HEADER_PATTERN.exec(
    source.slice(0, commaIndex),
  );
  if (!headerMatch) {
    return null;
  }
  const declaredSubtype = headerMatch[1]?.toLowerCase() ?? "";
  const base64Payload = source.slice(commaIndex + 1);
  if (base64Payload.length === 0 || base64Payload.length % 4 !== 0) {
    return null;
  }
  if (!STRICT_BASE64_PATTERN.test(base64Payload)) {
    return null;
  }
  return {
    declaredSubtype,
    base64Payload,
    decodedLength: calculateDecodedBase64Bytes(base64Payload),
  };
}
