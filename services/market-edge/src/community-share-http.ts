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
 * 以流式字节计数上限读取 JSON 请求体（含未知 `Content-Length` 的 chunked 请求），
 * 一旦累计字节超过 `maxBytes` 立即取消流并返回 `413`。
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

  let bodyBytes: Uint8Array;
  if (request.body !== null) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const step = await reader.read();
        if (step.done) {
          break;
        }
        const chunk = step.value;
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          return {
            ok: false,
            response: shareJsonResponse(
              { error: "Request payload too large" },
              413,
            ),
          };
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    bodyBytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bodyBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } else {
    const buffer = await request.arrayBuffer();
    if (buffer.byteLength > maxBytes) {
      return {
        ok: false,
        response: shareJsonResponse({ error: "Request payload too large" }, 413),
      };
    }
    bodyBytes = new Uint8Array(buffer);
  }

  const text = new TextDecoder().decode(bodyBytes);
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
 * 根据 R2 存储对象键构建对外公开媒体 URL（支持 `v<version>/` 版本化路径与旧路径兼容）。
 *
 * @param baseUrl - 公开根 URL
 * @param shareId - 12 位短 ID
 * @param item - R2 存储媒体元数据
 * @returns 完整媒体访问 URL
 * @throws {Error} 本函数不主动抛出异常
 */
function buildMediaPublicUrl(
  baseUrl: string,
  shareId: string,
  item: CommunityShareStoredMedia,
): string {
  const prefix = `community-shares/${shareId}/`;
  if (item.objectKey.startsWith(prefix)) {
    const relative = item.objectKey.slice(prefix.length);
    return `${baseUrl}/v1/community/shares/media/${shareId}/${relative}`;
  }
  return `${baseUrl}/v1/community/shares/media/${shareId}/${item.filename}`;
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
    url: buildMediaPublicUrl(baseUrl, row.id, item),
    caption: item.caption,
  }));

  let payload: unknown = {};
  let packageSha256: string | undefined;
  let packageBytes: number | undefined;
  let downloadUrl: string | undefined;
  try {
    const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const { _archiveObjectKey: _internalKey, ...publicPayload } = parsed;
      payload = publicPayload;
      if (
        (row.kind === "skill" || row.kind === "plugin") &&
        publicPayload.sourceMode === "zip" &&
        typeof publicPayload.packageArchive === "object" &&
        publicPayload.packageArchive !== null
      ) {
        const archiveMeta = publicPayload.packageArchive as Record<string, unknown>;
        if (typeof archiveMeta.sha256 === "string") {
          packageSha256 = archiveMeta.sha256;
        }
        if (typeof archiveMeta.byteSize === "number") {
          packageBytes = archiveMeta.byteSize;
        }
        downloadUrl = `${baseUrl}/v1/community/shares/package/${row.kind}/${row.id}`;
      }
    } else {
      payload = parsed;
    }
  } catch {
    payload = {};
  }

  const detail: Record<string, unknown> = {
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
  if (packageSha256 !== undefined) {
    detail.packageSha256 = packageSha256;
  }
  if (packageBytes !== undefined) {
    detail.packageBytes = packageBytes;
  }
  if (downloadUrl !== undefined) {
    detail.downloadUrl = downloadUrl;
  }
  return detail;
}

const ALLOWED_SUMMARY_PROMPT_TYPES = new Set(["text", "image", "video"]);
const ALLOWED_SUMMARY_MCP_TRANSPORTS = new Set(["stdio", "http", "sse"]);
const MAX_SUMMARY_RECOMMENDED_MODELS = 8;

/**
 * 从 `payload_json` 中安全提取目录卡片所需的轻量元数据（绝不包含 Prompt 正文与系统提示词）。
 *
 * @param kind - 分享资产类型
 * @param payloadJson - D1 中存储的 JSON 载荷字符串
 * @returns 可直接合并进列表摘要项的附加元数据字段
 * @throws {Error} 本函数不主动抛出异常
 */
function extractShareListSummaryMetadata(
  kind: string,
  payloadJson: string,
  shareId: string,
  baseUrl: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    return {};
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }

  const record = parsed as Record<string, unknown>;

  if (kind === "prompt") {
    const metadata: Record<string, unknown> = {};
    if (
      typeof record.promptType === "string" &&
      ALLOWED_SUMMARY_PROMPT_TYPES.has(record.promptType)
    ) {
      metadata.promptType = record.promptType;
    } else {
      metadata.promptType = "text";
    }

    if (Array.isArray(record.variables)) {
      metadata.variableCount = record.variables.length;
    } else {
      metadata.variableCount = 0;
    }

    if (Array.isArray(record.models)) {
      const models = record.models
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .slice(0, MAX_SUMMARY_RECOMMENDED_MODELS);
      if (models.length > 0) {
        metadata.recommendedModels = models;
      }
    }

    if (typeof record.aspectRatio === "string" && record.aspectRatio.trim().length > 0) {
      metadata.aspectRatio = record.aspectRatio.trim();
    }

    return metadata;
  }

  if (kind === "mcp") {
    const metadata: Record<string, unknown> = {};
    if (typeof record.name === "string" && record.name.trim().length > 0) {
      metadata.mcpName = record.name.trim();
    }
    if (
      typeof record.transport === "string" &&
      ALLOWED_SUMMARY_MCP_TRANSPORTS.has(record.transport)
    ) {
      metadata.mcpTransport = record.transport;
    }
    if (typeof record.command === "string" && record.command.trim().length > 0) {
      metadata.mcpCommand = record.command.trim();
    }
    if (Array.isArray(record.args)) {
      metadata.mcpArgs = record.args.filter(
        (item): item is string => typeof item === "string",
      );
    }
    if (typeof record.url === "string" && record.url.trim().length > 0) {
      metadata.mcpUrl = record.url.trim();
    }
    if (Array.isArray(record.inputSpecs)) {
      metadata.mcpInputCount = record.inputSpecs.length;
      metadata.mcpInputSpecs = record.inputSpecs;
    } else {
      metadata.mcpInputCount = 0;
    }
    return metadata;
  }

  if (kind === "rule") {
    const metadata: Record<string, unknown> = {};
    if (
      typeof record.targetFormat === "string" &&
      record.targetFormat.trim().length > 0
    ) {
      metadata.ruleTargetFormat = record.targetFormat.trim();
    }
    if (
      typeof record.fileName === "string" &&
      record.fileName.trim().length > 0
    ) {
      metadata.ruleFileName = record.fileName.trim();
    }
    if (typeof record.content === "string") {
      metadata.ruleContentLength = record.content.length;
    }
    return metadata;
  }

  if (kind === "skill" || kind === "plugin") {
    const metadata: Record<string, unknown> = {};
    if (typeof record.name === "string" && record.name.trim().length > 0) {
      metadata.packageName = record.name.trim();
    }
    if (record.sourceMode === "github" || record.sourceMode === "zip") {
      metadata.packageSourceMode = record.sourceMode;
    }
    if (typeof record.fileCount === "number" && Number.isFinite(record.fileCount)) {
      metadata.packageFileCount = record.fileCount;
    }
    if (typeof record.totalBytes === "number" && Number.isFinite(record.totalBytes)) {
      metadata.packageTotalBytes = record.totalBytes;
    }
    if (
      typeof record.safetySummary === "string" &&
      record.safetySummary.trim().length > 0
    ) {
      metadata.packageSafetySummary = record.safetySummary.trim();
    }
    if (
      typeof record.readmeExcerpt === "string" &&
      record.readmeExcerpt.trim().length > 0
    ) {
      metadata.packageReadmeExcerpt = record.readmeExcerpt.trim();
    }
    if (
      record.sourceMode === "github" &&
      typeof record.github === "object" &&
      record.github !== null
    ) {
      const gh = record.github as Record<string, unknown>;
      if (typeof gh.repoUrl === "string") {
        metadata.packageGithubRepoUrl = gh.repoUrl;
      }
      if (typeof gh.ref === "string") {
        metadata.packageGithubRef = gh.ref;
      }
      if (typeof gh.commit === "string") {
        metadata.packageGithubCommit = gh.commit;
      }
      if (typeof gh.packagePath === "string") {
        metadata.packageGithubPath = gh.packagePath;
      }
    }
    if (
      record.sourceMode === "zip" &&
      typeof record.packageArchive === "object" &&
      record.packageArchive !== null
    ) {
      const archive = record.packageArchive as Record<string, unknown>;
      if (typeof archive.sha256 === "string") {
        metadata.packageSha256 = archive.sha256;
      }
      if (typeof archive.byteSize === "number") {
        metadata.packageBytes = archive.byteSize;
      }
      metadata.packageDownloadUrl = `${baseUrl}/v1/community/shares/package/${kind}/${shareId}`;
    }
    return metadata;
  }

  return {};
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
    coverUrl = buildMediaPublicUrl(baseUrl, row.id, storedMedia[0]);
  }
  const summaryMetadata = extractShareListSummaryMetadata(
    row.kind,
    row.payload_json,
    row.id,
    baseUrl,
  );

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
    ...summaryMetadata,
  };
}

/**
 * 将样例图片按版本号批量写入 R2（`community-shares/<shareId>/v<version>/<file>`）。
 * 多图写入途中任一失败时立即回滚本次已写入的新版本对象。
 *
 * @param env - Worker 环境变量
 * @param shareId - 12 位分享短 ID
 * @param version - 目标版本号（从 1 起递增）
 * @param images - 已解码校验的图片列表
 * @returns 写入后的存储元数据列表
 * @throws {Error} 当未绑定可写 R2 或写入失败时抛出异常
 */
export async function storeShareImagesToR2(
  env: MarketEdgeEnv,
  shareId: string,
  version: number,
  images: DecodedShareImage[],
): Promise<CommunityShareStoredMedia[]> {
  if (images.length === 0) {
    return [];
  }
  if (env.MARKET_BUCKET === undefined || env.MARKET_BUCKET.put === undefined) {
    throw new Error("R2 bucket write binding is required to store share media");
  }
  const stored: CommunityShareStoredMedia[] = [];
  try {
    for (const image of images) {
      const objectKey = `community-shares/${shareId}/v${version}/${image.filename}`;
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
  } catch (error) {
    await deleteShareImagesFromR2BestEffort(env, stored);
    throw error;
  }
}

/**
 * 强一致清理一组 R2 样例图片对象（供 DELETE 与回滚使用；若存在待删媒体但缺少删除绑定则报错）。
 *
 * @param env - Worker 环境变量
 * @param media - 待删除的图片元数据列表
 * @returns 清理完成 Promise
 * @throws {Error} 当存在媒体但 R2 删除绑定不可用或删除失败时抛出异常
 */
export async function deleteShareImagesFromR2Strict(
  env: MarketEdgeEnv,
  media: CommunityShareStoredMedia[],
): Promise<void> {
  if (media.length === 0) {
    return;
  }
  if (env.MARKET_BUCKET === undefined || env.MARKET_BUCKET.delete === undefined) {
    throw new Error(
      "R2 bucket delete binding is unavailable; refusing partial delete with orphaned media",
    );
  }
  const keys = media.map((item) => item.objectKey);
  await env.MARKET_BUCKET.delete(keys);
}

/**
 * 尽力清理一组 R2 旧版本样例图片对象（吞掉清理异常以免中断已提交的更新或掩盖原始写入错误）。
 *
 * @param env - Worker 环境变量
 * @param media - 待清理的图片元数据列表
 * @returns 清理完成 Promise
 * @throws {Error} 本函数不主动抛出异常
 */
export async function deleteShareImagesFromR2BestEffort(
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
  try {
    const keys = media.map((item) => item.objectKey);
    await env.MARKET_BUCKET.delete(keys);
  } catch {
    // 旧版本媒体清理失败不阻断已成功提交的 D1 版本切换
  }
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
