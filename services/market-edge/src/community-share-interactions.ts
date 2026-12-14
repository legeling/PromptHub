import {
  isAllowedShareKind,
  isValidShareId,
  sha256Hex,
} from "./community-share-crypto";
import {
  parsePositiveLimit,
  readBoundedJsonBody,
  resolveClientIpHash,
  resolvePublicBaseUrl,
  serializeShareListItem,
  shareJsonResponse,
} from "./community-share-http";
import { checkAndIncrementHourlyRateLimit } from "./community-share-schema";
import type {
  CommunityShareDbRow,
  CommunityShareEdgeKind,
  D1DatabaseLike,
  MarketEdgeEnv,
} from "./types";

const DEFAULT_INTERACT_LIMIT_PER_HOUR = 60;
const DEFAULT_PAGE_SIZE = 24;
const MAX_PAGE_SIZE = 50;
const MAX_BATCH_IDS = 50;
const ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REPORT_REASON_LENGTH = 200;
const MAX_REPORT_DETAILS_LENGTH = 1000;

/**
 * 处理 `GET /v1/community/shares/:kind`：支持 `ids=` 批量版本查询与 `sort/q/page` 公开目录检索。
 *
 * @param url - 已解析请求 URL
 * @param env - Worker 环境变量
 * @param db - D1 数据库绑定
 * @param kind - 分享资产类型
 * @returns JSON 响应
 * @throws {Error} 当 D1 查询失败时抛出异常
 */
export async function handleListShares(
  url: URL,
  env: MarketEdgeEnv,
  db: D1DatabaseLike,
  kind: CommunityShareEdgeKind,
): Promise<Response> {
  const baseUrl = resolvePublicBaseUrl(url, env);
  const rawIds = url.searchParams.get("ids");
  if (rawIds !== null && rawIds.trim().length > 0) {
    const requestedIds = rawIds
      .split(",")
      .map((item) => item.trim())
      .filter((item) => isValidShareId(item))
      .slice(0, MAX_BATCH_IDS);
    if (requestedIds.length === 0) {
      return shareJsonResponse({ kind, items: [] }, 200);
    }
    const placeholders = requestedIds.map(() => "?").join(", ");
    const result = await db
      .prepare(
        `SELECT * FROM community_shares WHERE kind = ? AND id IN (${placeholders})`,
      )
      .bind(kind, ...requestedIds)
      .all<CommunityShareDbRow>();
    const rows = result.results ?? [];
    return shareJsonResponse(
      {
        kind,
        items: rows.map((row) => ({
          shareId: row.id,
          kind: row.kind,
          version: row.version,
          title: row.title,
          visibility: row.visibility,
          uses: row.uses,
          likes: row.likes,
          updatedAt: new Date(row.updated_at).toISOString(),
        })),
      },
      200,
    );
  }

  const sort = url.searchParams.get("sort") ?? "top";
  const query = (url.searchParams.get("q") ?? "").trim().toLowerCase();
  const parsedPage = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
  let page = 1;
  if (Number.isFinite(parsedPage) && parsedPage > 0) {
    page = parsedPage;
  }
  const parsedPageSize = Number.parseInt(
    url.searchParams.get("pageSize") ?? String(DEFAULT_PAGE_SIZE),
    10,
  );
  let pageSize = DEFAULT_PAGE_SIZE;
  if (Number.isFinite(parsedPageSize) && parsedPageSize > 0) {
    pageSize = Math.min(parsedPageSize, MAX_PAGE_SIZE);
  }

  let orderBy = "uses DESC, likes DESC, updated_at DESC";
  if (sort === "hot") {
    orderBy = "(uses + likes * 2) DESC, updated_at DESC";
  } else if (sort === "liked") {
    orderBy = "likes DESC, uses DESC, updated_at DESC";
  } else if (sort === "new") {
    orderBy = "created_at DESC";
  }

  const allPublic = await db
    .prepare(
      `SELECT * FROM community_shares WHERE kind = ? AND visibility = 'public' ORDER BY ${orderBy}`,
    )
    .bind(kind)
    .all<CommunityShareDbRow>();
  let rows = allPublic.results ?? [];

  if (query.length > 0) {
    rows = rows.filter((row) => {
      const haystack = `${row.title} ${row.description} ${row.author} ${row.tags_json}`.toLowerCase();
      return haystack.includes(query);
    });
  }

  const total = rows.length;
  const start = (page - 1) * pageSize;
  const paged = rows.slice(start, start + pageSize);

  return shareJsonResponse(
    {
      kind,
      items: paged.map((row) => serializeShareListItem(row, baseUrl)),
      page,
      pageSize,
      total,
      hasMore: start + paged.length < total,
    },
    200,
    { "Cache-Control": "public, max-age=30" },
  );
}

/**
 * 处理 `POST /v1/community/shares/like` 与 `POST /v1/community/shares/report` 匿名去重互动。
 *
 * @param request - HTTP 请求
 * @param env - Worker 环境变量
 * @param db - D1 数据库绑定
 * @param action - 互动类型（`like` 或 `report`）
 * @param nowMs - 当前毫秒时间戳
 * @returns JSON 响应
 * @throws {Error} 当 D1 写入失败时抛出异常
 */
export async function handleShareInteraction(
  request: Request,
  env: MarketEdgeEnv,
  db: D1DatabaseLike,
  action: "like" | "report",
  nowMs: number,
): Promise<Response> {
  const ipHash = await resolveClientIpHash(request);
  const limit = parsePositiveLimit(
    env.SHARE_RATE_LIMIT_INTERACTION_PER_HOUR,
    DEFAULT_INTERACT_LIMIT_PER_HOUR,
  );
  const allowed = await checkAndIncrementHourlyRateLimit(
    db,
    "interact",
    ipHash,
    nowMs,
    limit,
  );
  if (!allowed) {
    return shareJsonResponse({ error: "Rate limit exceeded" }, 429);
  }

  const parsedBody = await readBoundedJsonBody(request, 8192);
  if ("response" in parsedBody) {
    return parsedBody.response;
  }
  if (
    typeof parsedBody.value !== "object" ||
    parsedBody.value === null ||
    Array.isArray(parsedBody.value)
  ) {
    return shareJsonResponse({ error: "Body must be a JSON object" }, 400);
  }
  const body = parsedBody.value as Record<string, unknown>;
  let kind = "";
  if (typeof body.kind === "string") {
    kind = body.kind;
  }
  let shareId = "";
  if (typeof body.shareId === "string") {
    shareId = body.shareId;
  }
  let deviceHashRaw = "";
  if (typeof body.deviceHash === "string") {
    deviceHashRaw = body.deviceHash.trim();
  }

  if (!isAllowedShareKind(kind) || !isValidShareId(shareId)) {
    return shareJsonResponse({ error: "Invalid kind or shareId" }, 400);
  }
  if (deviceHashRaw.length < 16 || deviceHashRaw.length > 128) {
    return shareJsonResponse({ error: "Valid anonymous deviceHash required" }, 400);
  }

  const target = await db
    .prepare("SELECT id, likes, uses FROM community_shares WHERE id = ? AND kind = ?")
    .bind(shareId, kind)
    .first<{ id: string; likes: number; uses: number }>();
  if (target === null) {
    return shareJsonResponse({ error: "Share not found" }, 404);
  }

  const userHash = await sha256Hex(`device:${deviceHashRaw}`);
  if (action === "like") {
    const existingLike = await db
      .prepare(
        "SELECT share_id FROM community_share_likes WHERE kind = ? AND share_id = ? AND user_hash = ?",
      )
      .bind(kind, shareId, userHash)
      .first<{ share_id: string }>();
    let liked = true;
    if (existingLike !== null && body.unlike === true) {
      await db
        .prepare(
          "DELETE FROM community_share_likes WHERE kind = ? AND share_id = ? AND user_hash = ?",
        )
        .bind(kind, shareId, userHash)
        .run();
      liked = false;
    } else if (existingLike === null && body.unlike !== true) {
      await db
        .prepare(
          "INSERT INTO community_share_likes (kind, share_id, user_hash, created_at) VALUES (?, ?, ?, ?)",
        )
        .bind(kind, shareId, userHash, nowMs)
        .run();
    } else if (existingLike === null && body.unlike === true) {
      liked = false;
    }

    const countRow = await db
      .prepare(
        "SELECT COUNT(*) AS count FROM community_share_likes WHERE kind = ? AND share_id = ?",
      )
      .bind(kind, shareId)
      .first<{ count: number }>();
    let likes = 0;
    if (countRow !== null) {
      likes = Number(countRow.count);
    }
    await db
      .prepare("UPDATE community_shares SET likes = ? WHERE id = ? AND kind = ?")
      .bind(likes, shareId, kind)
      .run();

    return shareJsonResponse({ ok: true, shareId, kind, liked, likes }, 200);
  }

  if (body.reason !== undefined) {
    if (typeof body.reason !== "string") {
      return shareJsonResponse({ error: "Report reason must be a string" }, 400);
    }
    const reason = body.reason.trim();
    if (reason.length === 0 || reason.length > MAX_REPORT_REASON_LENGTH) {
      return shareJsonResponse(
        {
          error: `Report reason must be 1-${MAX_REPORT_REASON_LENGTH} characters`,
        },
        400,
      );
    }

    let details = "";
    if (body.details !== undefined) {
      if (typeof body.details !== "string") {
        return shareJsonResponse(
          { error: "Report details must be a string" },
          400,
        );
      }
      details = body.details.trim();
      if (details.length > MAX_REPORT_DETAILS_LENGTH) {
        return shareJsonResponse(
          {
            error: `Report details must be at most ${MAX_REPORT_DETAILS_LENGTH} characters`,
          },
          400,
        );
      }
    }

    await db
      .prepare(
        `INSERT INTO community_share_reports (kind, share_id, user_hash, reason, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(kind, share_id, user_hash)
         DO UPDATE SET reason = excluded.reason, details = excluded.details, created_at = excluded.created_at`,
      )
      .bind(kind, shareId, userHash, reason, details, nowMs)
      .run();

    const reportCountRow = await db
      .prepare(
        "SELECT COUNT(*) AS count FROM community_share_reports WHERE kind = ? AND share_id = ?",
      )
      .bind(kind, shareId)
      .first<{ count: number }>();
    let reports = 0;
    if (reportCountRow !== null) {
      reports = Number(reportCountRow.count);
    }

    return shareJsonResponse(
      {
        ok: true,
        shareId,
        kind,
        reported: true,
        reports,
        uses: target.uses,
      },
      200,
    );
  }

  const existingUse = await db
    .prepare(
      "SELECT share_id FROM community_share_uses WHERE kind = ? AND share_id = ? AND user_hash = ?",
    )
    .bind(kind, shareId, userHash)
    .first<{ share_id: string }>();
  if (existingUse === null) {
    await db
      .prepare(
        "INSERT INTO community_share_uses (kind, share_id, user_hash, last_seen) VALUES (?, ?, ?, ?)",
      )
      .bind(kind, shareId, userHash, nowMs)
      .run();
  } else {
    await db
      .prepare(
        "UPDATE community_share_uses SET last_seen = ? WHERE kind = ? AND share_id = ? AND user_hash = ?",
      )
      .bind(nowMs, kind, shareId, userHash)
      .run();
  }

  const cutoff = nowMs - ACTIVE_WINDOW_MS;
  const activeRow = await db
    .prepare(
      "SELECT COUNT(*) AS count FROM community_share_uses WHERE kind = ? AND share_id = ? AND last_seen >= ?",
    )
    .bind(kind, shareId, cutoff)
    .first<{ count: number }>();
  let uses = 0;
  if (activeRow !== null) {
    uses = Number(activeRow.count);
  }
  await db
    .prepare("UPDATE community_shares SET uses = ? WHERE id = ? AND kind = ?")
    .bind(uses, shareId, kind)
    .run();

  return shareJsonResponse({ ok: true, shareId, kind, uses }, 200);
}
