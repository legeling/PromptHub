/**
 * 跨安全与非安全上下文的 RFC 4122 v4 UUID 生成工具。
 *
 * 在局域网 HTTP 部署（非 HTTPS、非 localhost）下，浏览器仅暴露 `crypto.getRandomValues`
 * 而不会暴露 `crypto.randomUUID`；统一收口到本模块可避免渲染端散落裸调用导致崩溃。
 */

const UUID_BYTE_LENGTH = 16;
const UUID_VERSION_BYTE_INDEX = 6;
const UUID_VARIANT_BYTE_INDEX = 8;
const UUID_VERSION_MASK = 0x0f;
const UUID_VERSION_4_BITS = 0x40;
const UUID_VARIANT_MASK = 0x3f;
const UUID_VARIANT_RFC4122_BITS = 0x80;
const BYTE_VALUE_RANGE = 256;
const HEX_RADIX = 16;
const HEX_BYTE_WIDTH = 2;
const HEX_PAD_CHAR = "0";

const UUID_GROUP_BOUNDARIES = [
  [0, 4],
  [4, 6],
  [6, 8],
  [8, 10],
  [10, 16],
] as const;

/**
 * 将 16 字节随机数组按 RFC 4122 v4 规则写入版本位与变体位并格式化为标准 UUID 字符串。
 *
 * @param bytes - 长度至少为 16 的随机字节数组（会就地写入版本与变体掩码）
 * @returns 小写连字符分隔的 RFC 4122 v4 UUID 字符串
 * @throws {never} 本函数仅执行位运算与十六进制拼接，不抛出异常
 */
export function formatUuidV4FromBytes(bytes: Uint8Array): string {
  bytes[UUID_VERSION_BYTE_INDEX] =
    (bytes[UUID_VERSION_BYTE_INDEX] & UUID_VERSION_MASK) | UUID_VERSION_4_BITS;
  bytes[UUID_VARIANT_BYTE_INDEX] =
    (bytes[UUID_VARIANT_BYTE_INDEX] & UUID_VARIANT_MASK) |
    UUID_VARIANT_RFC4122_BITS;

  const groups: string[] = [];

  for (const [start, end] of UUID_GROUP_BOUNDARIES) {
    let segment = "";

    for (let index = start; index < end; index += 1) {
      segment += bytes[index]
        .toString(HEX_RADIX)
        .padStart(HEX_BYTE_WIDTH, HEX_PAD_CHAR);
    }

    groups.push(segment);
  }

  return groups.join("-");
}

/**
 * 生成不依赖浏览器安全上下文的 RFC 4122 v4 UUID。
 *
 * 优先调用 `globalThis.crypto.randomUUID()`；若在局域网 HTTP 等非安全上下文下不可用，
 * 则通过 `globalThis.crypto.getRandomValues()` 组装加密安全的 v4 UUID；
 * 若运行环境完全缺失 Web Crypto，则使用 `Math.random` 填充字节作为最后兜底，确保不抛异常。
 *
 * @returns 合法的 RFC 4122 v4 UUID 字符串
 * @throws {never} 本函数在任意上下文均安全返回，不抛出异常
 */
export function createRandomUuid(): string {
  const cryptoApi = globalThis.crypto;

  if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }

  const bytes = new Uint8Array(UUID_BYTE_LENGTH);

  if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
    cryptoApi.getRandomValues(bytes);
    return formatUuidV4FromBytes(bytes);
  }

  for (let index = 0; index < UUID_BYTE_LENGTH; index += 1) {
    bytes[index] = Math.floor(Math.random() * BYTE_VALUE_RANGE);
  }

  return formatUuidV4FromBytes(bytes);
}
