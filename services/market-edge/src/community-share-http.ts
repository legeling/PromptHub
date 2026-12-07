import { sha256Hex, timingSafeEqualStrings } from "./community-share-crypto";
import type { DecodedShareImage } from "./community-share-validation";
import type {
  CommunityShareDbRow,
  CommunityShareStoredMedia,
  MarketEdgeEnv,
} from "./types";

/**
 * 构造社区分享接口统一带 CORS 与安全响应头的 JSON 响应。
 *
 * @param payload - 响应数据
 * @param status - HTTP 状态码
 * @param extraHeaders - 可选附加响应头
 * @returns 标准 Fetch Response
 * @throws {Error} 本函数不主动抛出异常
 */
export function shareJsonResponse(
  payload: unknown,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

/**
 * 解析正整数环境变量配置，缺省或非法时回落到默认值。
 *
 * @param rawValue - 环境变量字符串
 * @param fallback - 默认上限值
 * @returns 合法正整数
 * @throws {Error} 本函数不主动抛出异常
 */
export function parsePositiveLimit(
  rawValue: string | undefined,
  fallback: number,
): number {
  if (rawValue === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(rawValue, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

/**
 * 提取请求来源 IP 并转换为不可逆 SHA-256 哈希，避免在 D1 存储明文 IP。
 *
 * @param request - HTTP 请求
 * @returns 64 位十六进制来源哈希
 * @throws {Error} 当 SubtleCrypto 不可用时抛出异常
 */
export async function resolveClientIpHash(request: Request): Promise<string> {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp !== null && cfIp.trim().length > 0) {
    return sha256Hex(`ip:${cfIp.trim()}`);
  }
  const forwarded = request.headers.get("X-Forwarded-For");
  if (forwarded !== null && forwarded.trim().length > 0) {
    const first = forwarded.split(",")[0];
    if (first !== undefined && first.trim().length > 0) {
      return sha256Hex(`ip:${first.trim()}`);
    }
  }
  return sha256Hex("ip:anonymous");
}

/**
 * 提取 `Authorization: Bearer <token>` 请求头中的令牌值。
 *
 * @param request - HTTP 请求
 * @returns 提取到的令牌；缺失或格式不匹配返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (header === null) {
    return null;
  }
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) {
    return null;
  }
  const token = trimmed.slice(7).trim();
  if (token.length === 0) {
    return null;
  }
  return token;
}

/**
 * 计算对外公开根地址（优先 `SHARE_PUBLIC_BASE_URL`，缺省回落当前请求 `url.origin`）。
 *
 * @param url - 当前请求 URL
 * @param env - Worker 环境变量
 * @returns 去除尾斜杠的公开根 URL
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolvePublicBaseUrl(url: URL, env: MarketEdgeEnv): string {
  if (
    typeof env.SHARE_PUBLIC_BASE_URL === "string" &&
    env.SHARE_PUBLIC_BASE_URL.trim().length > 0
  ) {
    return env.SHARE_PUBLIC_BASE_URL.trim().replace(/\/+$/, "");
  }
  return url.origin.replace(/\/+$/, "");
}

/**
 * 以体积上限读取 JSON 请求体，防止超大报文耗尽 Worker 内存。
 *
 * @param request - HTTP 请求
 * @param maxBytes - 允许的最大字节数
 * @returns 解析结果或错误响应
 * @throws {Error} 本函数不主动抛出异常
 */
export async function readBoundedJsonBody(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength !== null) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return {
        ok: false,
        response: shareJsonResponse({ error: "Request payload too large" }, 413),
      };
    }
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return {
      ok: false,
      response: shareJsonResponse({ error: "Request payload too large" }, 413),
    };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return {
      ok: false,
      response: shareJsonResponse({ error: "Invalid JSON body" }, 400),
    };
  }
}

/**
 * 解析存储在 D1 中的图片元数据 JSON。
 *
 * @param mediaJson - D1 中的 `media_json` 字段
 * @returns 结构化媒体元数据数组
 * @throws {Error} 本函数不主动抛出异常
 */
export function parseStoredMedia(
  mediaJson: string,
): CommunityShareStoredMedia[] {
  try {
    const parsed = JSON.parse(mediaJson);
    if (Array.isArray(parsed)) {
      return parsed as CommunityShareStoredMedia[];
    }
  } catch {
    return [];
  }
  return [];
}

/**
 * 解析存储在 D1 中的标签数组 JSON。
 *
 * @param tagsJson - D1 中的 `tags_json` 字段
 * @returns 字符串标签数组
 * @throws {Error} 本函数不主动抛出异常
 */
function parseStoredTags(tagsJson: string): string[] {
  try {
    const parsedTags = JSON.parse(tagsJson);
    if (Array.isArray(parsedTags)) {
      return parsedTags.filter((item): item is string => typeof item === "string");
    }
  } catch {
    return [];
  }
  return [];
}

/**
 * 将 D1 分享记录转换为对外公开详情 JSON（绝不包含 `token_hash`）。
 *
 * @param row - D1 分享记录
 * @param baseUrl - 公开根 URL
 * @returns 完整脱敏分享对象
 * @throws {Error} 本函数不主动抛出异常
 */
export function serializeShareDetail(
  row: CommunityShareDbRow,
  baseUrl: string,
): Record<string, unknown> {
  const storedMedia = parseStoredMedia(row.media_json);
  const media = storedMedia.map((item) => ({
    filename: item.filename,
    mimeType: item.mimeType,
    sha256: item.sha256,
    sizeBytes: item.sizeBytes,
    url: `${baseUrl}/v1/community/shares/media/${row.id}/${item.filename}`,
    caption: item.caption,
  }));

  let payload: unknown = {};
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = {};
  }

  return {
    shareId: row.id,
    kind: row.kind,
    version: row.version,
    title: row.title,
    description: row.description,
    author: row.author,
    license: row.license,
    visibility: row.visibility,
    tags: parseStoredTags(row.tags_json),
    trust: "unreviewed",
    shareUrl: `${baseUrl}/s/${row.kind}/${row.id}`,
    deepLinkUrl: `prompthub://share/${row.kind}/${row.id}`,
    payload,
    media,
    uses: row.uses,
    likes: row.likes,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/**
 * 将 D1 分享记录转换为目录列表摘要项（不含完整大载荷与 `token_hash`）。
 *
 * @param row - D1 分享记录
 * @param baseUrl - 公开根 URL
 * @returns 列表摘要对象
 * @throws {Error} 本函数不主动抛出异常
 */
export function serializeShareListItem(
  row: CommunityShareDbRow,
  baseUrl: string,
): Record<string, unknown> {
  const storedMedia = parseStoredMedia(row.media_json);
  let coverUrl: string | undefined;
  if (storedMedia.length > 0 && storedMedia[0] !== undefined) {
    coverUrl = `${baseUrl}/v1/community/shares/media/${row.id}/${storedMedia[0].filename}`;
  }

  return {
    shareId: row.id,
    kind: row.kind,
    version: row.version,
    title: row.title,
    description: row.description,
    author: row.author,
    license: row.license,
    tags: parseStoredTags(row.tags_json),
    trust: "unreviewed",
    uses: row.uses,
    likes: row.likes,
    coverUrl,
    shareUrl: `${baseUrl}/s/${row.kind}/${row.id}`,
    deepLinkUrl: `prompthub://share/${row.kind}/${row.id}`,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/**
 * 将样例图片批量写入 R2，失败时抛出错误。
 *
 * @param env - Worker 环境变量
 * @param shareId - 12 位分享短 ID
 * @param images - 已解码校验的图片列表
 * @returns 写入后的存储元数据列表
 * @throws {Error} 当未绑定可写 R2 或写入失败时抛出异常
 */
export async function storeShareImagesToR2(
  env: MarketEdgeEnv,
  shareId: string,
  images: DecodedShareImage[],
): Promise<CommunityShareStoredMedia[]> {
  if (images.length === 0) {
    return [];
  }
  if (env.MARKET_BUCKET === undefined || env.MARKET_BUCKET.put === undefined) {
    throw new Error("R2 bucket write binding is required to store share media");
  }
  const stored: CommunityShareStoredMedia[] = [];
  for (const image of images) {
    const objectKey = `community-shares/${shareId}/${image.filename}`;
    await env.MARKET_BUCKET.put(objectKey, image.bytes, {
      httpMetadata: {
        contentType: image.mimeType,
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
    stored.push({
      filename: image.filename,
      objectKey,
      mimeType: image.mimeType,
      sha256: image.sha256,
      sizeBytes: image.bytes.byteLength,
      caption: image.caption,
    });
  }
  return stored;
}

/**
 * 清理一组 R2 样例图片对象。
 *
 * @param env - Worker 环境变量
 * @param media - 待删除的图片元数据列表
 * @returns 清理完成 Promise
 * @throws {Error} 本函数不主动抛出异常
 */
export async function deleteShareImagesFromR2(
  env: MarketEdgeEnv,
  media: CommunityShareStoredMedia[],
): Promise<void> {
  if (
    media.length === 0 ||
    env.MARKET_BUCKET === undefined ||
    env.MARKET_BUCKET.delete === undefined
  ) {
    return;
  }
  const keys = media.map((item) => item.objectKey);
  await env.MARKET_BUCKET.delete(keys);
}

/**
 * 校验 `Bearer` Token 是否匹配作者 `token_hash` 或（可选允许）管理员令牌。
 *
 * @param token - 请求头中的明文令牌
 * @param storedTokenHash - D1 中存储的作者 Token SHA-256 哈希
 * @param adminToken - 环境变量中的管理员令牌（仅下架删除接口允许）
 * @returns 是否通过鉴权
 * @throws {Error} 当摘要计算不可用时抛出异常
 */
export async function verifyShareAuthorization(
  token: string,
  storedTokenHash: string,
  adminToken?: string,
): Promise<boolean> {
  const tokenHash = await sha256Hex(token);
  if (timingSafeEqualStrings(tokenHash, storedTokenHash)) {
    return true;
  }
  if (typeof adminToken === "string" && adminToken.trim().length > 0) {
    const expectedAdminHash = await sha256Hex(adminToken.trim());
    if (timingSafeEqualStrings(tokenHash, expectedAdminHash)) {
      return true;
    }
  }
  return false;
}
