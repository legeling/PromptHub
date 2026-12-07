import {
  generateManagementToken,
  generateShareId,
  isAllowedShareKind,
  isValidShareId,
  sha256Hex,
} from "./community-share-crypto";
import {
  deleteShareImagesFromR2,
  extractBearerToken,
  parsePositiveLimit,
  parseStoredMedia,
  readBoundedJsonBody,
  resolveClientIpHash,
  resolvePublicBaseUrl,
  serializeShareDetail,
  shareJsonResponse,
  storeShareImagesToR2,
  verifyShareAuthorization,
} from "./community-share-http";
import {
  handleListShares,
  handleShareInteraction,
} from "./community-share-interactions";
import { renderCommunityShareHtmlPage } from "./community-share-page";
import {
  checkAndIncrementHourlyRateLimit,
  ensureCommunityShareSchema,
} from "./community-share-schema";
import {
  SHARE_MAX_BODY_BYTES,
  validateShareRequestBody,
} from "./community-share-validation";
import type {
  CommunityShareDbRow,
  CommunityShareEdgeKind,
  CommunityShareStoredMedia,
  D1DatabaseLike,
  MarketEdgeEnv,
} from "./types";

const DEFAULT_PUBLISH_LIMIT_PER_HOUR = 20;
const SAFE_MEDIA_FILENAME = /^image-[1-4]\.(?:png|jpg|webp|gif)$/;

/**
 * 处理 `POST /v1/community/shares/:kind`：服务端安全复验、上传媒体并创建新分享。
 *
 * @param request - HTTP 请求
 * @param url - 已解析 URL
 * @param env - Worker 环境变量
 * @param db - D1 数据库绑定
 * @param kind - 分享资产类型
 * @param nowMs - 当前毫秒时间戳
 * @returns 创建结果 JSON 响应
 * @throws {Error} 当 D1 写入发生非预期故障时抛出异常
 */
async function handleCreateShare(
  request: Request,
  url: URL,
  env: MarketEdgeEnv,
  db: D1DatabaseLike,
  kind: CommunityShareEdgeKind,
  nowMs: number,
): Promise<Response> {
  const ipHash = await resolveClientIpHash(request);
  const publishLimit = parsePositiveLimit(
    env.SHARE_RATE_LIMIT_PUBLISH_PER_HOUR,
    DEFAULT_PUBLISH_LIMIT_PER_HOUR,
  );
  const allowed = await checkAndIncrementHourlyRateLimit(
    db,
    "publish",
    ipHash,
    nowMs,
    publishLimit,
  );
  if (!allowed) {
    return shareJsonResponse({ error: "Rate limit exceeded" }, 429);
  }

  const parsedBody = await readBoundedJsonBody(request, SHARE_MAX_BODY_BYTES);
  if ("response" in parsedBody) {
    return parsedBody.response;
  }

  const validated = await validateShareRequestBody(kind, parsedBody.value);
  if ("reasons" in validated) {
    return shareJsonResponse(
      { error: validated.error, reasons: validated.reasons },
      validated.status,
    );
  }

  let shareId = "";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = generateShareId();
    const exists = await db
      .prepare("SELECT id FROM community_shares WHERE id = ?")
      .bind(candidate)
      .first<{ id: string }>();
    if (exists === null) {
      shareId = candidate;
      break;
    }
  }
  if (shareId.length === 0) {
    return shareJsonResponse({ error: "Failed to allocate share ID" }, 503);
  }

  let storedMedia: CommunityShareStoredMedia[];
  try {
    storedMedia = await storeShareImagesToR2(env, shareId, validated.data.images);
  } catch (error) {
    let message = "Failed to store share media";
    if (error instanceof Error) {
      message = error.message;
    }
    return shareJsonResponse({ error: message }, 503);
  }

  const managementToken = generateManagementToken();
  const tokenHash = await sha256Hex(managementToken);

  try {
    await db
      .prepare(
        `INSERT INTO community_shares (
          id, kind, title, description, author, license,
          tags_json, payload_json, media_json, visibility,
          token_hash, version, uses, likes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, ?, ?)`,
      )
      .bind(
        shareId,
        kind,
        validated.data.title,
        validated.data.description,
        validated.data.author,
        validated.data.license,
        JSON.stringify(validated.data.tags),
        validated.data.payloadJson,
        JSON.stringify(storedMedia),
        validated.data.visibility,
        tokenHash,
        nowMs,
        nowMs,
      )
      .run();
  } catch (error) {
    await deleteShareImagesFromR2(env, storedMedia);
    throw error;
  }

  const baseUrl = resolvePublicBaseUrl(url, env);
  const createdRow: CommunityShareDbRow = {
    id: shareId,
    kind,
    title: validated.data.title,
    description: validated.data.description,
    author: validated.data.author,
    license: validated.data.license,
    tags_json: JSON.stringify(validated.data.tags),
    payload_json: validated.data.payloadJson,
    media_json: JSON.stringify(storedMedia),
    visibility: validated.data.visibility,
    token_hash: tokenHash,
    version: 1,
    uses: 0,
    likes: 0,
    created_at: nowMs,
    updated_at: nowMs,
  };

  return shareJsonResponse(
    {
      ...serializeShareDetail(createdRow, baseUrl),
      token: managementToken,
    },
    201,
  );
}

/**
 * 处理 `PUT /v1/community/shares/:kind/:id`：校验作者 Token 后更新内容并递增版本。
 *
 * @param request - HTTP 请求
 * @param url - 已解析 URL
 * @param env - Worker 环境变量
 * @param db - D1 数据库绑定
 * @param kind - 分享资产类型
 * @param shareId - 12 位短 ID
 * @param nowMs - 当前毫秒时间戳
 * @returns 更新结果 JSON 响应
 * @throws {Error} 当 R2 或 D1 写入失败时抛出异常
 */
async function handleUpdateShare(
  request: Request,
  url: URL,
  env: MarketEdgeEnv,
  db: D1DatabaseLike,
  kind: CommunityShareEdgeKind,
  shareId: string,
  nowMs: number,
): Promise<Response> {
  const token = extractBearerToken(request);
  if (token === null) {
    return shareJsonResponse({ error: "Missing Bearer management token" }, 401);
  }

  const ipHash = await resolveClientIpHash(request);
  const publishLimit = parsePositiveLimit(
    env.SHARE_RATE_LIMIT_PUBLISH_PER_HOUR,
    DEFAULT_PUBLISH_LIMIT_PER_HOUR,
  );
  const allowed = await checkAndIncrementHourlyRateLimit(
    db,
    "publish",
    ipHash,
    nowMs,
    publishLimit,
  );
  if (!allowed) {
    return shareJsonResponse({ error: "Rate limit exceeded" }, 429);
  }

  const existing = await db
    .prepare("SELECT * FROM community_shares WHERE id = ? AND kind = ?")
    .bind(shareId, kind)
    .first<CommunityShareDbRow>();
  if (existing === null) {
    return shareJsonResponse({ error: "Share not found" }, 404);
  }

  const authorized = await verifyShareAuthorization(token, existing.token_hash);
  if (!authorized) {
    return shareJsonResponse({ error: "Invalid management token" }, 403);
  }

  const parsedBody = await readBoundedJsonBody(request, SHARE_MAX_BODY_BYTES);
  if ("response" in parsedBody) {
    return parsedBody.response;
  }

  const validated = await validateShareRequestBody(kind, parsedBody.value);
  if ("reasons" in validated) {
    return shareJsonResponse(
      { error: validated.error, reasons: validated.reasons },
      validated.status,
    );
  }

  const previousMedia = parseStoredMedia(existing.media_json);
  let nextMedia = previousMedia;
  if (validated.data.hasMediaUpdate) {
    nextMedia = await storeShareImagesToR2(env, shareId, validated.data.images);
    const nextKeys = new Set(nextMedia.map((item) => item.objectKey));
    const obsoleteMedia = previousMedia.filter(
      (item) => !nextKeys.has(item.objectKey),
    );
    await deleteShareImagesFromR2(env, obsoleteMedia);
  }

  const nextVersion = existing.version + 1;
  await db
    .prepare(
      `UPDATE community_shares
       SET title = ?, description = ?, author = ?, license = ?,
           tags_json = ?, payload_json = ?, media_json = ?, visibility = ?,
           version = ?, updated_at = ?
       WHERE id = ? AND kind = ?`,
    )
    .bind(
      validated.data.title,
      validated.data.description,
      validated.data.author,
      validated.data.license,
      JSON.stringify(validated.data.tags),
      validated.data.payloadJson,
      JSON.stringify(nextMedia),
      validated.data.visibility,
      nextVersion,
      nowMs,
      shareId,
      kind,
    )
    .run();

  const updatedRow: CommunityShareDbRow = {
    ...existing,
    title: validated.data.title,
    description: validated.data.description,
    author: validated.data.author,
    license: validated.data.license,
    tags_json: JSON.stringify(validated.data.tags),
    payload_json: validated.data.payloadJson,
    media_json: JSON.stringify(nextMedia),
    visibility: validated.data.visibility,
    version: nextVersion,
    updated_at: nowMs,
  };
  return shareJsonResponse(
    serializeShareDetail(updatedRow, resolvePublicBaseUrl(url, env)),
    200,
  );
}

/**
 * 处理 `DELETE /v1/community/shares/:kind/:id`：作者 Token 或管理员 Token 鉴权后下架并清理 R2 媒体。
 *
 * @param request - HTTP 请求
 * @param env - Worker 环境变量
 * @param db - D1 数据库绑定
 * @param kind - 分享资产类型
 * @param shareId - 12 位短 ID
 * @returns 删除结果 JSON 响应
 * @throws {Error} 当 D1 或 R2 删除失败时抛出异常
 */
async function handleDeleteShare(
  request: Request,
  env: MarketEdgeEnv,
  db: D1DatabaseLike,
  kind: CommunityShareEdgeKind,
  shareId: string,
): Promise<Response> {
  const token = extractBearerToken(request);
  if (token === null) {
    return shareJsonResponse({ error: "Missing Bearer management token" }, 401);
  }

  const existing = await db
    .prepare("SELECT * FROM community_shares WHERE id = ? AND kind = ?")
    .bind(shareId, kind)
    .first<CommunityShareDbRow>();
  if (existing === null) {
    return shareJsonResponse({ error: "Share not found" }, 404);
  }

  const authorized = await verifyShareAuthorization(
    token,
    existing.token_hash,
    env.SHARE_ADMIN_TOKEN,
  );
  if (!authorized) {
    return shareJsonResponse({ error: "Invalid management token" }, 403);
  }

  const storedMedia = parseStoredMedia(existing.media_json);
  await deleteShareImagesFromR2(env, storedMedia);
  await db
    .prepare("DELETE FROM community_share_likes WHERE kind = ? AND share_id = ?")
    .bind(kind, shareId)
    .run();
  await db
    .prepare("DELETE FROM community_share_uses WHERE kind = ? AND share_id = ?")
    .bind(kind, shareId)
    .run();
  await db
    .prepare("DELETE FROM community_shares WHERE id = ? AND kind = ?")
    .bind(shareId, kind)
    .run();

  return shareJsonResponse({ deleted: true, shareId, kind }, 200);
}

/**
 * 社区免登录直传分享路由总入口（处理 `/v1/community/shares/*` 与 `/s/:kind/:id`）。
 *
 * @param request - HTTP 请求
 * @param url - 已解析 URL
 * @param env - Worker 环境变量
 * @param nowMs - 当前毫秒时间戳
 * @returns 若命中社区分享路由则返回 Response，否则返回 `null` 交由原市场路由处理
 * @throws {Error} 内部异常由调用方处理或映射为 500
 */
export async function handleCommunityShareRequest(
  request: Request,
  url: URL,
  env: MarketEdgeEnv,
  nowMs: number,
): Promise<Response | null> {
  const pathname = url.pathname;

  if (request.method === "GET" && pathname.startsWith("/s/")) {
    const parts = pathname.slice(3).split("/");
    if (parts.length !== 2 || !isAllowedShareKind(parts[0]) || !isValidShareId(parts[1])) {
      return shareJsonResponse({ error: "Invalid share page link" }, 404);
    }
    if (env.SHARES_DB === undefined) {
      return shareJsonResponse({ error: "Community shares database not configured" }, 503);
    }
    await ensureCommunityShareSchema(env.SHARES_DB);
    const row = await env.SHARES_DB
      .prepare("SELECT * FROM community_shares WHERE id = ? AND kind = ?")
      .bind(parts[1], parts[0])
      .first<CommunityShareDbRow>();
    if (row === null) {
      return shareJsonResponse({ error: "Share not found" }, 404);
    }
    return renderCommunityShareHtmlPage(row);
  }
  if (!pathname.startsWith("/v1/community/shares")) {
    return null;
  }
  if (request.method === "GET" && pathname.startsWith("/v1/community/shares/media/")) {
    const tail = pathname.slice("/v1/community/shares/media/".length).split("/");
    if (tail.length !== 2 || !isValidShareId(tail[0]) || !SAFE_MEDIA_FILENAME.test(tail[1])) {
      return shareJsonResponse({ error: "Invalid share media path" }, 400);
    }
    if (env.MARKET_BUCKET === undefined) {
      return shareJsonResponse({ error: "Media bucket not configured" }, 503);
    }
    const object = await env.MARKET_BUCKET.get(`community-shares/${tail[0]}/${tail[1]}`);
    if (object === null) {
      return shareJsonResponse({ error: "Media not found" }, 404);
    }
    return new Response(await object.arrayBuffer(), {
      status: 200,
      headers: {
        "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
        "Cache-Control": "public, max-age=31536000, immutable",
        "Access-Control-Allow-Origin": "*",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (env.SHARES_DB === undefined) {
    return shareJsonResponse({ error: "Community shares database not configured" }, 503);
  }
  await ensureCommunityShareSchema(env.SHARES_DB);

  if (request.method === "POST" && pathname === "/v1/community/shares/like") {
    return handleShareInteraction(request, env, env.SHARES_DB, "like", nowMs);
  }
  if (request.method === "POST" && pathname === "/v1/community/shares/report") {
    return handleShareInteraction(request, env, env.SHARES_DB, "report", nowMs);
  }

  const segments = pathname
    .slice("/v1/community/shares/".length)
    .replace(/\/+$/, "")
    .split("/");
  const kind = segments[0] ?? "";
  if (!isAllowedShareKind(kind)) {
    return shareJsonResponse({ error: "Unsupported share kind" }, 404);
  }

  if (segments.length === 1) {
    if (request.method === "POST") {
      return handleCreateShare(request, url, env, env.SHARES_DB, kind, nowMs);
    }
    if (request.method === "GET") {
      return handleListShares(url, env, env.SHARES_DB, kind);
    }
    return shareJsonResponse({ error: "Method not allowed" }, 405);
  }

  if (segments.length === 2) {
    const shareId = segments[1] ?? "";
    if (!isValidShareId(shareId)) {
      return shareJsonResponse({ error: "Invalid share ID" }, 400);
    }
    if (request.method === "GET") {
      const row = await env.SHARES_DB
        .prepare("SELECT * FROM community_shares WHERE id = ? AND kind = ?")
        .bind(shareId, kind)
        .first<CommunityShareDbRow>();
      if (row === null) {
        return shareJsonResponse({ error: "Share not found" }, 404);
      }
      return shareJsonResponse(
        serializeShareDetail(row, resolvePublicBaseUrl(url, env)),
        200,
        { "Cache-Control": "public, max-age=30" },
      );
    }
    if (request.method === "PUT") {
      return handleUpdateShare(
        request,
        url,
        env,
        env.SHARES_DB,
        kind,
        shareId,
        nowMs,
      );
    }
    if (request.method === "DELETE") {
      return handleDeleteShare(request, env, env.SHARES_DB, kind, shareId);
    }
    return shareJsonResponse({ error: "Method not allowed" }, 405);
  }

  return shareJsonResponse({ error: "Not found" }, 404);
}
