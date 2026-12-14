import type { CommunityShareEdgeKind } from "./types";

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const SHARE_ID_PATTERN = /^[a-z2-7]{12}$/;
const ALLOWED_KINDS = new Set<string>([
  "prompt",
  "rule",
  "mcp",
  "skill",
  "plugin",
]);

/** 魔数检测得到的图片 MIME 类型与安全扩展名。 */
export interface DetectedShareImageMagic {
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  extension: string;
}

/**
 * 判断分享资产类型是否在允许白名单内（`prompt` / `rule` / `mcp`）。
 *
 * @param kind - 待校验类型
 * @returns 是否合法
 * @throws {Error} 本函数不主动抛出异常
 */
export function isAllowedShareKind(
  kind: string,
): kind is CommunityShareEdgeKind {
  return ALLOWED_KINDS.has(kind);
}

/**
 * 判断短 ID 是否符合 12 位小写 base32（`a-z2-7`）格式。
 *
 * @param id - 待校验短 ID
 * @returns 是否合法
 * @throws {Error} 本函数不主动抛出异常
 */
export function isValidShareId(id: string): boolean {
  return SHARE_ID_PATTERN.test(id);
}

/**
 * 使用 WebCrypto 生成 12 位小写 base32（`a-z2-7`）不可预测短 ID。
 *
 * @returns 12 位短 ID
 * @throws {Error} 当底层加密随机源不可用时抛出异常
 */
export function generateShareId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let output = "";
  for (let index = 0; index < bytes.length; index += 1) {
    output += BASE32_ALPHABET[bytes[index] % BASE32_ALPHABET.length];
  }
  return output;
}

/**
 * 使用 WebCrypto 生成 256-bit 随机管理 Token（仅在创建响应返回一次）。
 *
 * @returns 64 位小写十六进制随机 Token
 * @throws {Error} 当底层加密随机源不可用时抛出异常
 */
export function generateManagementToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/**
 * 计算文本或字节数组的 SHA-256 小写十六进制摘要。
 *
 * @param input - 原始字符串或字节数组
 * @returns 64 位小写十六进制摘要
 * @throws {Error} 当 SubtleCrypto 不可用时抛出异常
 */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  let bytes: Uint8Array;
  if (typeof input === "string") {
    bytes = new TextEncoder().encode(input);
  } else {
    bytes = input;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * 恒定时间比对两个字符串，防止管理 Token 哈希校验出现时序侧信道。
 *
 * @param left - 左侧字符串
 * @param right - 右侧字符串
 * @returns 是否完全一致
 * @throws {Error} 本函数不主动抛出异常
 */
export function timingSafeEqualStrings(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

/**
 * 将字节数组编码为小写十六进制字符串。
 *
 * @param bytes - 原始字节
 * @returns 十六进制字符串
 * @throws {Error} 本函数不主动抛出异常
 */
function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let index = 0; index < bytes.byteLength; index += 1) {
    hex += bytes[index].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * 根据二进制魔数检测图片真实格式及推荐扩展名。
 *
 * @param bytes - 图片字节
 * @returns MIME 与扩展名，不合法返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function detectImageMagic(
  bytes: Uint8Array,
): DetectedShareImageMagic | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: "image/png", extension: "png" };
  }
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: "image/webp", extension: "webp" };
  }
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return { mimeType: "image/gif", extension: "gif" };
  }
  return null;
}

/**
 * 将标准 Base64 字符串解码为字节数组。
 *
 * @param base64 - 原始 Base64 文本
 * @returns 解码后的字节数组，格式非法返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function decodeBase64(base64: string): Uint8Array | null {
  const cleaned = base64.replace(/\s+/g, "");
  if (cleaned.length === 0 || cleaned.length % 4 === 1) {
    return null;
  }
  try {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}
