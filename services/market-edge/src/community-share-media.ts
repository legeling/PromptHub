import { detectImageMagic, isValidShareId } from "./community-share-crypto";
import {
  deleteShareImagesFromR2Strict,
  extractBearerToken,
  parseStoredMedia,
  shareJsonResponse,
  verifyShareAuthorization,
} from "./community-share-http";
import {
  deleteSharePackageFromR2Strict,
  extractStoredPackageObjectKey,
} from "./community-share-package";
import type {
  CommunityShareDbRow,
  CommunityShareEdgeKind,
  D1DatabaseLike,
  MarketEdgeEnv,
} from "./types";

const SAFE_MEDIA_FILENAME = /^image-[1-4]\.(?:png|jpg|webp|gif)$/;
const SAFE_VERSION_SEGMENT = /^v[1-9]\d{0,7}$/;
const SAFE_MEDIA_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/**
 * 解析并校验媒体 GET 路径（支持版本化 `/<shareId>/v<ver>/<file>` 与旧版 `/<shareId>/<file>`），
 * 返回对应的 R2 对象键与安全扩展名。
 *
 * @param rawTail - `/v1/community/shares/media/` 之后的路径片段
 * @returns `{ objectKey, extension }`；路径非法返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function parseSafeMediaRouteTail(
  rawTail: string,
): { objectKey: string; extension: string } | null {
  const parts = rawTail.split("/");
  if (
    parts.length === 3 &&
    isValidShareId(parts[0]) &&
    SAFE_VERSION_SEGMENT.test(parts[1]) &&
    SAFE_MEDIA_FILENAME.test(parts[2])
  ) {
    const ext = parts[2].slice(parts[2].lastIndexOf(".")).toLowerCase();
    return {
      objectKey: `community-shares/${parts[0]}/${parts[1]}/${parts[2]}`,
      extension: ext,
    };
  }
  if (
    parts.length === 2 &&
    isValidShareId(parts[0]) &&
    SAFE_MEDIA_FILENAME.test(parts[1])
  ) {
    const ext = parts[1].slice(parts[1].lastIndexOf(".")).toLowerCase();
    return {
      objectKey: `community-shares/${parts[0]}/${parts[1]}`,
      extension: ext,
    };
  }
  return null;
}

/**
 * 处理 `GET /v1/community/shares/media/...`：校验版本化路径，按受控扩展名/魔数映射 `Content-Type` 并附加 `Content-Disposition: inline`。
 *
 * @param pathname - 完整请求路径
 * @param env - Worker 环境变量
 * @returns 媒体二进制响应或错误 JSON 响应
 * @throws {Error} 当 R2 读取异常时抛出
 */
export async function handleGetShareMedia(
  pathname: string,
  env: MarketEdgeEnv,
): Promise<Response> {
  const parsedMedia = parseSafeMediaRouteTail(
    pathname.slice("/v1/community/shares/media/".length),
  );
  if (parsedMedia === null) {
    return shareJsonResponse({ error: "Invalid share media path" }, 400);
  }
  if (env.MARKET_BUCKET === undefined) {
    return shareJsonResponse({ error: "Media bucket not configured" }, 503);
  }
  const object = await env.MARKET_BUCKET.get(parsedMedia.objectKey);
  if (object === null) {
    return shareJsonResponse({ error: "Media not found" }, 404);
  }
  const body = await object.arrayBuffer();
  const detected = detectImageMagic(new Uint8Array(body));
  let contentType =
    SAFE_MEDIA_MIME_BY_EXT[parsedMedia.extension] ?? "application/octet-stream";
  if (detected !== null) {
    contentType = detected.mimeType;
  }
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Disposition": "inline",
      "Cache-Control": "public, max-age=31536000, immutable",
      "Access-Control-Allow-Origin": "*",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * 处理 `DELETE /v1/community/shares/:kind/:id`：作者 Token 或管理员 Token 鉴权后先强校验清理 R2 媒体，再删除 D1 行。
 *
 * @param request - HTTP 请求
 * @param env - Worker 环境变量
 * @param db - D1 数据库绑定
 * @param kind - 分享资产类型
 * @param shareId - 12 位短 ID
 * @returns 删除结果 JSON 响应
 * @throws {Error} 当 D1 删除失败时抛出异常
 */
export async function handleDeleteShare(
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
  const storedPackageKey = extractStoredPackageObjectKey(existing.payload_json);
  try {
    await deleteShareImagesFromR2Strict(env, storedMedia);
    await deleteSharePackageFromR2Strict(env, storedPackageKey);
  } catch (error) {
    let message = "Failed to delete share media from R2";
    if (error instanceof Error) {
      message = error.message;
    }
    return shareJsonResponse({ error: message }, 503);
  }

  await db
    .prepare("DELETE FROM community_share_reports WHERE kind = ? AND share_id = ?")
    .bind(kind, shareId)
    .run();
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
