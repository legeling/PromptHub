import { handleCommunityShareRequest } from "./community-share-routes";
import type {
  KVNamespaceLike,
  MarketEdgeCatalogName,
  MarketEdgeDomain,
  MarketEdgeEnv,
  R2ObjectBodyLike,
} from "./types";

const ALLOWED_CATALOGS = new Set<string>([
  "prompts",
  "skills",
  "mcps",
  "plugins",
  "aggregate",
]);

const ALLOWED_DOMAINS = new Set<string>([
  "prompt",
  "skill",
  "mcp",
  "plugin",
]);

const DOMAIN_TO_CATALOG: Record<MarketEdgeDomain, MarketEdgeCatalogName> = {
  prompt: "prompts",
  skill: "skills",
  mcp: "mcps",
  plugin: "plugins",
};

const ALLOWED_INSTALL_PAYLOAD_KEYS = new Set<string>([
  "domain",
  "marketId",
]);

const MARKET_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SAFE_MEDIA_EXTENSIONS = new Set<string>([
  ".png",
  ".webp",
  ".jpg",
  ".jpeg",
  ".gif",
  ".mp4",
  ".webm",
]);

const INDEX_CACHE_CONTROL =
  "public, max-age=300, stale-while-revalidate=600";
const MEDIA_CACHE_CONTROL = "public, max-age=86400, immutable";
const STATS_CACHE_CONTROL = "public, max-age=3600";
const DEFAULT_POPULAR_LIMIT = 50;
const MAX_POPULAR_LIMIT = 200;
const DEFAULT_RATE_LIMIT_MAX_PER_MINUTE = 30;
const RATE_LIMIT_WINDOW_SECONDS = 60;
const MAX_INSTALL_BODY_BYTES = 512;
const POPULAR_KEY_PREFIX = "popular:";
const ITEM_STAT_KEY_PREFIX = "stat:";
const RATE_KEY_PREFIX = "rl:";

const MEDIA_CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export interface MarketEdgeHandlerOptions {
  fetchFn?: typeof fetch;
  nowMs?: () => number;
}

/**
 * 构造统一带 CORS 与安全响应头的 JSON 响应。
 *
 * @param {unknown} payload 响应体对象
 * @param {number} status HTTP 状态码
 * @param {Record<string, string>} extraHeaders 附加响应头
 * @returns {Response} 标准 Fetch Response 实例
 * @throws {Error} 本函数不主动抛出异常
 */
function jsonResponse(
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

const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

/**
 * 逐段解码并校验静态媒体路径，阻断路径穿越、控制字符、编码斜杠、反斜杠与非媒体扩展名。
 *
 * @param {string} rawRelativePath `/v1/media/` 之后的原始未解码路径段串
 * @returns {string[] | null} 校验通过的规范化路径段数组；非法时返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
function sanitizeMediaPathSegments(rawRelativePath: string): string[] | null {
  if (
    rawRelativePath.length === 0 ||
    rawRelativePath.startsWith("/") ||
    rawRelativePath.endsWith("/")
  ) {
    return null;
  }

  const rawSegments = rawRelativePath.split("/");
  const decodedSegments: string[] = [];

  for (const rawSegment of rawSegments) {
    if (rawSegment.length === 0) {
      return null;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }

    if (
      decoded.length === 0 ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes(":") ||
      decoded.includes("?") ||
      decoded.includes("#") ||
      decoded.includes("%") ||
      CONTROL_CHAR_PATTERN.test(decoded)
    ) {
      return null;
    }

    decodedSegments.push(decoded);
  }

  const lastSegment = decodedSegments[decodedSegments.length - 1];
  const dotIndex = lastSegment.lastIndexOf(".");
  if (dotIndex <= 0) {
    return null;
  }

  const extension = lastSegment.slice(dotIndex).toLowerCase();
  if (!SAFE_MEDIA_EXTENSIONS.has(extension)) {
    return null;
  }

  return decodedSegments;
}

/**
 * 构造并强约束 GitHub Raw 回源 URL，断言解析后的 origin 不变且 pathname 严格以受控前缀开头。
 *
 * @param {string} rawBase 已验证的 https 回源基地址
 * @param {string[]} pathSegments 已通过逐段校验的对象路径段数组
 * @param {string} requiredPrefix 强制要求的相对前缀（如 `dist/media/` 或 `dist/`）
 * @returns {string | null} 安全的回源 URL；越界时返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
function buildValidatedUpstreamUrl(
  rawBase: string,
  pathSegments: string[],
  requiredPrefix: string,
): string | null {
  let parsedBase: URL;
  try {
    parsedBase = new URL(rawBase);
  } catch {
    return null;
  }

  if (parsedBase.protocol !== "https:") {
    return null;
  }

  const encodedPath = pathSegments
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const normalizedBase = parsedBase.toString().replace(/\/+$/, "");
  const normalizedBasePath = parsedBase.pathname.replace(/\/+$/, "");
  const expectedPathPrefix = `${normalizedBasePath}/${requiredPrefix}`;

  let parsedTarget: URL;
  try {
    parsedTarget = new URL(`${normalizedBase}/${encodedPath}`);
  } catch {
    return null;
  }

  if (
    parsedTarget.protocol !== "https:" ||
    parsedTarget.origin !== parsedBase.origin ||
    !parsedTarget.pathname.startsWith(expectedPathPrefix) ||
    parsedTarget.search.length > 0 ||
    parsedTarget.hash.length > 0
  ) {
    return null;
  }

  return parsedTarget.toString();
}

/**
 * 解析并校验 GitHub `dist` Raw 回退基地址（仅允许 https 公开地址）。
 *
 * @param {MarketEdgeEnv} env Worker 绑定环境变量
 * @returns {string | null} 规范化后的基地址，未配置或非法返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveGithubRawBaseUrl(env: MarketEdgeEnv): string | null {
  const rawBase = env.GITHUB_DIST_RAW_BASE_URL?.trim();
  if (!rawBase) {
    return null;
  }

  try {
    const parsed = new URL(rawBase);
    if (parsed.protocol !== "https:") {
      return null;
    }

    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * 优先从 R2 读取静态文件；R2 不可用或未命中时回退至 GitHub `dist` Raw（严禁透传客户端任何敏感头）。
 *
 * @param {string} objectKey R2 对象键与 Raw 相对路径（如 `dist/prompts-index.json`）
 * @param {MarketEdgeEnv} env Worker 环境绑定
 * @param {typeof fetch} fetchFn 网络请求函数
 * @returns {Promise<{ body: ArrayBuffer; contentType?: string; etag?: string; source: "r2" | "github-raw" } | null>} 静态资源字节与来源
 * @throws {Error} 本函数在回退链路失败时返回 null 由调用方映射为 404/502
 */
async function readStaticObjectWithFallback(
  pathSegments: string[],
  requiredPrefix: string,
  env: MarketEdgeEnv,
  fetchFn: typeof fetch,
): Promise<{
  body: ArrayBuffer;
  contentType?: string;
  etag?: string;
  source: "r2" | "github-raw";
} | null> {
  const objectKey = pathSegments.join("/");

  if (env.MARKET_BUCKET) {
    try {
      const r2Object: R2ObjectBodyLike | null = await env.MARKET_BUCKET.get(
        objectKey,
      );
      if (r2Object !== null) {
        const body = await r2Object.arrayBuffer();
        return {
          body,
          contentType: r2Object.httpMetadata?.contentType,
          etag: r2Object.etag,
          source: "r2",
        };
      }
    } catch {
      // R2 临时故障时自动降级回退 GitHub dist Raw，确保服务高可用。
    }
  }

  const rawBase = resolveGithubRawBaseUrl(env);
  if (!rawBase) {
    return null;
  }

  // 严格按编码路径段构造回源 URL 并断言 pathname 前缀，绝不向 GitHub Raw 透传入站凭据。
  const upstreamUrl = buildValidatedUpstreamUrl(
    rawBase,
    pathSegments,
    requiredPrefix,
  );
  if (upstreamUrl === null) {
    return null;
  }

  const response = await fetchFn(upstreamUrl, {
    method: "GET",
    headers: {
      Accept: "*/*",
    },
    redirect: "manual",
  });

  if (!response.ok || (response.status >= 300 && response.status < 400)) {
    return null;
  }

  return {
    body: await response.arrayBuffer(),
    contentType: response.headers.get("Content-Type") ?? undefined,
    etag: response.headers.get("ETag") ?? undefined,
    source: "github-raw",
  };
}

/**
 * 当 R2 中存在对应目录索引时，核验上报的 `marketId` 是否属于公开目录白名单。
 *
 * @param {MarketEdgeDomain} domain 市场领域
 * @param {string} marketId 待核验的公开条目 ID
 * @param {MarketEdgeEnv} env Worker 环境绑定
 * @param {typeof fetch} fetchFn 网络请求函数
 * @returns {Promise<boolean>} 是否允许计入公开热度统计
 * @throws {Error} 本函数不主动抛出异常
 */
async function isKnownPublicMarketId(
  domain: MarketEdgeDomain,
  marketId: string,
  env: MarketEdgeEnv,
  fetchFn: typeof fetch,
): Promise<boolean> {
  const catalog = DOMAIN_TO_CATALOG[domain];
  const indexObject = await readStaticObjectWithFallback(
    ["dist", `${catalog}-index.json`],
    "dist/",
    env,
    fetchFn,
  );
  if (indexObject === null) {
    return false;
  }

  try {
    const text = new TextDecoder().decode(indexObject.body);
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }

    const items = (parsed as { items?: unknown }).items;
    if (!Array.isArray(items)) {
      return false;
    }

    for (const item of items) {
      if (
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        (item as { id?: unknown }).id === marketId
      ) {
        return true;
      }
    }

    return false;
  } catch {
    return false;
  }
}

/**
 * 解析配置的每分钟频控上限。
 *
 * @param {MarketEdgeEnv} env Worker 环境变量
 * @returns {number} 正整数频控上限
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveRateLimitMax(env: MarketEdgeEnv): number {
  const rawValue = env.RATE_LIMIT_MAX_PER_MINUTE?.trim();
  if (!rawValue) {
    return DEFAULT_RATE_LIMIT_MAX_PER_MINUTE;
  }

  const parsed = Number.parseInt(rawValue, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_RATE_LIMIT_MAX_PER_MINUTE;
  }

  return parsed;
}

/**
 * 执行基于时间窗口与公开条目键的轻量匿名频控（绝不存储原始 IP 或用户标识）。
 *
 * @param {KVNamespaceLike} kv 热度统计 KV
 * @param {MarketEdgeDomain} domain 市场领域
 * @param {string} marketId 公开条目 ID
 * @param {number} maxPerMinute 单分钟允许的最大上报次数
 * @param {number} nowMs 当前时间戳（毫秒）
 * @returns {Promise<boolean>} 返回 true 表示允许通过，false 表示触发限频
 * @throws {Error} 当 KV 读写失败时向上传播
 */
async function checkAndIncrementRateLimit(
  kv: KVNamespaceLike,
  domain: MarketEdgeDomain,
  marketId: string,
  maxPerMinute: number,
  nowMs: number,
): Promise<boolean> {
  const minuteBucket = Math.floor(nowMs / (RATE_LIMIT_WINDOW_SECONDS * 1000));
  const rateKey = `${RATE_KEY_PREFIX}${domain}:${marketId}:${minuteBucket}`;
  const existingRaw = await kv.get(rateKey);
  let safeCount = 0;
  if (existingRaw !== null) {
    const existingCount = Number.parseInt(existingRaw, 10);
    if (Number.isFinite(existingCount) && existingCount > 0) {
      safeCount = existingCount;
    }
  }

  if (safeCount >= maxPerMinute) {
    return false;
  }

  await kv.put(rateKey, String(safeCount + 1), {
    expirationTtl: RATE_LIMIT_WINDOW_SECONDS * 2,
  });
  return true;
}

/**
 * 从 KV 读取指定领域的公开热门统计表。
 *
 * @param {KVNamespaceLike} kv 热度统计 KV
 * @param {MarketEdgeDomain} domain 市场领域
 * @returns {Promise<Record<string, number>>} `marketId -> count` 映射
 * @throws {Error} 本函数对损坏 KV 值容错返回空对象
 */
async function readPopularCountsMap(
  kv: KVNamespaceLike,
  domain: MarketEdgeDomain,
): Promise<Record<string, number>> {
  const raw = await kv.get(`${POPULAR_KEY_PREFIX}${domain}`);
  if (!raw) {
    return {};
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }

    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (
        MARKET_ID_PATTERN.test(key) &&
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0
      ) {
        result[key] = Math.floor(value);
      }
    }

    return result;
  } catch {
    return {};
  }
}

/**
 * 处理 `POST /v1/stats/install` 匿名安装热度上报请求。
 *
 * 严格白名单校验：仅允许 `{ domain, marketId }` 两个字段，拒绝任何额外字段（杜绝隐私误传），
 * 并核验 `marketId` 存在于对应公开目录白名单后才写入 KV。
 *
 * @param {Request} request 入站 HTTP 请求
 * @param {MarketEdgeEnv} env Worker 环境绑定
 * @param {typeof fetch} fetchFn 回退拉取函数
 * @param {number} nowMs 当前时间戳（毫秒）
 * @returns {Promise<Response>} HTTP 响应
 * @throws {Error} 本函数捕获异常并返回结构化 HTTP 错误响应
 */
async function handleStatsInstall(
  request: Request,
  env: MarketEdgeEnv,
  fetchFn: typeof fetch,
  nowMs: number,
): Promise<Response> {
  if (!env.MARKET_STATS_KV) {
    return jsonResponse(
      {
        error: "Stats KV binding is not configured",
      },
      503,
    );
  }

  const rawBody = await request.text();
  if (rawBody.length === 0 || rawBody.length > MAX_INSTALL_BODY_BYTES) {
    return jsonResponse(
      {
        error: "Invalid payload size",
      },
      400,
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return jsonResponse(
      {
        error: "Invalid JSON body",
      },
      400,
    );
  }

  if (
    !parsedBody ||
    typeof parsedBody !== "object" ||
    Array.isArray(parsedBody)
  ) {
    return jsonResponse(
      {
        error: "Payload must be a JSON object",
      },
      400,
    );
  }

  const record = parsedBody as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_INSTALL_PAYLOAD_KEYS.has(key)) {
      return jsonResponse(
        {
          error: `Disallowed field in anonymous stats payload: ${key}`,
        },
        400,
      );
    }
  }

  const domain = record.domain;
  const marketId = record.marketId;
  if (typeof domain !== "string" || !ALLOWED_DOMAINS.has(domain)) {
    return jsonResponse(
      {
        error: "Invalid market domain",
      },
      400,
    );
  }

  if (typeof marketId !== "string" || !MARKET_ID_PATTERN.test(marketId)) {
    return jsonResponse(
      {
        error: "Invalid marketId format",
      },
      400,
    );
  }

  const typedDomain = domain as MarketEdgeDomain;
  const isPublicEntry = await isKnownPublicMarketId(
    typedDomain,
    marketId,
    env,
    fetchFn,
  );
  if (!isPublicEntry) {
    return jsonResponse(
      {
        error: "Unknown marketId is not in the public catalog allowlist",
      },
      404,
    );
  }

  const maxPerMinute = resolveRateLimitMax(env);
  const allowedByRateLimit = await checkAndIncrementRateLimit(
    env.MARKET_STATS_KV,
    typedDomain,
    marketId,
    maxPerMinute,
    nowMs,
  );
  if (!allowedByRateLimit) {
    return jsonResponse(
      {
        error: "Rate limit exceeded",
      },
      429,
    );
  }

  const itemKey = `${ITEM_STAT_KEY_PREFIX}${typedDomain}:${marketId}`;
  const currentRaw = await env.MARKET_STATS_KV.get(itemKey);
  let nextCount = 1;
  if (currentRaw !== null) {
    const parsedCurrent = Number.parseInt(currentRaw, 10);
    if (Number.isFinite(parsedCurrent) && parsedCurrent > 0) {
      nextCount = parsedCurrent + 1;
    }
  }

  await env.MARKET_STATS_KV.put(itemKey, String(nextCount));

  const popularMap = await readPopularCountsMap(
    env.MARKET_STATS_KV,
    typedDomain,
  );
  popularMap[marketId] = nextCount;
  await env.MARKET_STATS_KV.put(
    `${POPULAR_KEY_PREFIX}${typedDomain}`,
    JSON.stringify(popularMap),
  );

  return jsonResponse(
    {
      ok: true,
      domain: typedDomain,
      marketId,
      count: nextCount,
    },
    200,
  );
}

/**
 * 处理 `GET /v1/stats/popular` 公开热门统计查询请求。
 *
 * @param {URL} url 解析后的请求 URL
 * @param {MarketEdgeEnv} env Worker 环境绑定
 * @param {number} nowMs 当前时间戳（毫秒）
 * @returns {Promise<Response>} 带缓存头的热门计数 JSON 响应
 * @throws {Error} 本函数不主动抛出异常
 */
async function handleStatsPopular(
  url: URL,
  env: MarketEdgeEnv,
  nowMs: number,
): Promise<Response> {
  const domainParam = url.searchParams.get("domain") ?? "prompt";
  if (!ALLOWED_DOMAINS.has(domainParam)) {
    return jsonResponse(
      {
        error: "Invalid market domain",
      },
      400,
    );
  }

  const rawLimit = url.searchParams.get("limit");
  let limit = DEFAULT_POPULAR_LIMIT;
  if (rawLimit !== null) {
    const parsedLimit = Number.parseInt(rawLimit, 10);
    if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
      limit = Math.min(parsedLimit, MAX_POPULAR_LIMIT);
    }
  }

  const typedDomain = domainParam as MarketEdgeDomain;
  let allCounts: Record<string, number> = {};
  if (env.MARKET_STATS_KV) {
    allCounts = await readPopularCountsMap(env.MARKET_STATS_KV, typedDomain);
  }

  const sortedEntries = Object.entries(allCounts)
    .sort((left, right) => {
      if (right[1] !== left[1]) {
        return right[1] - left[1];
      }

      return left[0].localeCompare(right[0]);
    })
    .slice(0, limit);

  const counts: Record<string, number> = {};
  for (const [id, count] of sortedEntries) {
    counts[id] = count;
  }

  return jsonResponse(
    {
      domain: typedDomain,
      updatedAt: new Date(nowMs).toISOString(),
      counts,
    },
    200,
    {
      "Cache-Control": STATS_CACHE_CONTROL,
    },
  );
}

/**
 * 创建 0 元 Cloudflare Worker 边缘市场处理器（支持 R2 优先 + GitHub Raw 回退 + KV 匿名热度统计）。
 *
 * @param {MarketEdgeHandlerOptions} options 可选测试注入（`fetchFn`、`nowMs`）
 * @returns {{ fetch: (request: Request, env: MarketEdgeEnv) => Promise<Response> }} Cloudflare Worker Fetch 导出对象
 * @throws {Error} 内部错误统一映射为结构化 HTTP 状态码响应
 */
export function createMarketEdgeWorker(
  options: MarketEdgeHandlerOptions = {},
): {
  fetch: (request: Request, env: MarketEdgeEnv) => Promise<Response>;
} {
  const fetchFn = options.fetchFn ?? fetch;
  const getNowMs = options.nowMs ?? (() => Date.now());

  return {
    fetch: async (request: Request, env: MarketEdgeEnv): Promise<Response> => {
      if (request.method === "OPTIONS") {
        return jsonResponse(
          {
            ok: true,
          },
          204,
        );
      }

      const url = new URL(request.url);
      const pathname = url.pathname;

      const communityShareResponse = await handleCommunityShareRequest(
        request,
        url,
        env,
        getNowMs(),
      );
      if (communityShareResponse !== null) {
        return communityShareResponse;
      }

      if (request.method === "GET" && pathname === "/health") {
        return jsonResponse(
          {
            ok: true,
            service: "prompthub-market-edge",
          },
          200,
        );
      }

      if (request.method === "GET" && pathname.startsWith("/v1/index/")) {
        const catalog = pathname.slice("/v1/index/".length).replace(/\.json$/, "");
        if (!ALLOWED_CATALOGS.has(catalog)) {
          return jsonResponse(
            {
              error: "Unknown catalog",
            },
            404,
          );
        }

        const typedCatalog = catalog as MarketEdgeCatalogName;
        const result = await readStaticObjectWithFallback(
          ["dist", `${typedCatalog}-index.json`],
          "dist/",
          env,
          fetchFn,
        );
        if (result === null) {
          return jsonResponse(
            {
              error: `Catalog not available: ${typedCatalog}`,
            },
            404,
          );
        }

        const headers: Record<string, string> = {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": INDEX_CACHE_CONTROL,
          "Access-Control-Allow-Origin": "*",
          "X-Content-Type-Options": "nosniff",
          "X-Market-Source": result.source,
        };
        if (result.etag) {
          headers.ETag = result.etag;
        }

        return new Response(result.body, {
          status: 200,
          headers,
        });
      }

      if (request.method === "GET" && pathname.startsWith("/v1/media/")) {
        const rawMediaTail = pathname.slice("/v1/media/".length);
        const safeSegments = sanitizeMediaPathSegments(rawMediaTail);
        if (safeSegments === null) {
          return jsonResponse(
            {
              error: "Unsafe or unsupported media path",
            },
            400,
          );
        }

        const result = await readStaticObjectWithFallback(
          ["dist", "media", ...safeSegments],
          "dist/media/",
          env,
          fetchFn,
        );
        if (result === null) {
          return jsonResponse(
            {
              error: "Media asset not found",
            },
            404,
          );
        }

        const lastSegment = safeSegments[safeSegments.length - 1];
        const extension = lastSegment
          .slice(lastSegment.lastIndexOf("."))
          .toLowerCase();
        const contentType =
          result.contentType ??
          MEDIA_CONTENT_TYPES[extension] ??
          "application/octet-stream";

        return new Response(result.body, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Cache-Control": MEDIA_CACHE_CONTROL,
            "Access-Control-Allow-Origin": "*",
            "X-Content-Type-Options": "nosniff",
            "X-Market-Source": result.source,
          },
        });
      }

      if (request.method === "POST" && pathname === "/v1/stats/install") {
        return handleStatsInstall(request, env, fetchFn, getNowMs());
      }

      if (request.method === "GET" && pathname === "/v1/stats/popular") {
        return handleStatsPopular(url, env, getNowMs());
      }

      return jsonResponse(
        {
          error: "Not Found",
        },
        404,
      );
    },
  };
}

export default createMarketEdgeWorker();
