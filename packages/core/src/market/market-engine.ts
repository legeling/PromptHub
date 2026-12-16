import {
  MARKET_DEFAULTS,
  type MarketDomain,
  type MarketFetchStatus,
  type MarketMirrorMode,
  type MarketPopularityResponse,
} from "@prompthub/shared/types";
import {
  assertSafeRedirectTargetUrl,
  assertValidMarketSlug,
  buildPublicMarketHeaders,
} from "@prompthub/shared/utils/market-security";
import {
  createSingleFlightRunner,
  readMarketDiskCache,
  writeMarketDiskCache,
  type SingleFlightRunner,
} from "./market-cache";
import {
  fetchWithMirrorRace,
  type MarketFetchFn,
} from "./market-fetcher";

const FALLBACK_L0_FETCHED_AT = "1970-01-01T00:00:00.000Z";
const DEFAULT_STATS_LIMIT = 50;
const DEFAULT_MAX_INDEX_BYTES = 4 * 1024 * 1024;
const MAX_STATS_RESPONSE_BYTES = 512 * 1024;
export const DEFAULT_FAILURE_COOLDOWN_MS = 45_000;
export const DEFAULT_POPULARITY_TIMEOUT_MS = 3_000;

export interface MarketFailureRecord {
  failedAtMs: number;
  warning: string;
}

export interface MarketFailureCooldownStore {
  get: (
    key: string,
    nowMs: number,
    cooldownMs: number,
  ) => MarketFailureRecord | null;
  hasFailure?: (key: string) => boolean;
  recordFailure: (key: string, failedAtMs: number, warning: string) => void;
  clearKey: (key: string) => void;
  clearAll: () => void;
}

/**
 * 创建进程内短时失败冷却状态表，避免远端持续不可用时反复触发完整超时竞速。
 *
 * 冷却过期后不立即静默清除失败标记，待后续远端拉取成功调用 `clearKey` 时再正式解除，
 * 确保强刷失败后在冷却期内保留告警、冷却过期后触发一次远端自愈校验。
 *
 * @returns {MarketFailureCooldownStore} 失败冷却状态读写器
 * @throws {Error} 本函数不主动抛出异常
 */
export function createMarketFailureCooldownStore(): MarketFailureCooldownStore {
  const records = new Map<string, MarketFailureRecord>();

  return {
    get: (key, nowMs, cooldownMs) => {
      if (cooldownMs <= 0) {
        return null;
      }

      const record = records.get(key);
      if (record === undefined) {
        return null;
      }

      const elapsedMs = nowMs - record.failedAtMs;
      if (elapsedMs < 0 || elapsedMs >= cooldownMs) {
        return null;
      }

      return record;
    },
    hasFailure: (key) => {
      return records.has(key);
    },
    recordFailure: (key, failedAtMs, warning) => {
      records.set(key, {
        failedAtMs,
        warning,
      });
    },
    clearKey: (key) => {
      records.delete(key);
    },
    clearAll: () => {
      records.clear();
    },
  };
}

export interface StaticMarketEngineOptions<TData> {
  cacheKey: string;
  cacheDir: string;
  ttlMs?: number;
  maxBytes?: number;
  officialUrl?: string;
  mirrorUrls?: string[];
  mirrorMode?: MarketMirrorMode;
  graceMs?: number;
  timeoutMs?: number;
  failureCooldownMs?: number;
  failureStore?: MarketFailureCooldownStore;
  memoryCache?: Map<string, StaticMarketLoadResult<TData>>;
  headers?: Record<string, string>;
  loadBuiltinSnapshot: () => TData;
  parseRemotePayload: (rawJson: unknown) => TData;
  fetchFn?: MarketFetchFn;
  nowMs?: () => number;
  singleFlight?: SingleFlightRunner;
}

export interface StaticMarketLoadOptions {
  forceRefresh?: boolean;
  preferCachedSnapshot?: boolean;
  mirrorMode?: MarketMirrorMode;
  officialUrl?: string;
  mirrorUrls?: string[];
}

export interface StaticMarketLoadResult<TData> {
  data: TData;
  status: MarketFetchStatus;
}

export interface StaticMarketEngine<TData> {
  load: (
    options?: StaticMarketLoadOptions,
  ) => Promise<StaticMarketLoadResult<TData>>;
  getInFlightCount: () => number;
}

export interface PopularityStatsFetchOptions {
  edgeBaseUrl?: string;
  domain: MarketDomain;
  cacheDir: string;
  limit?: number;
  ttlMs?: number;
  timeoutMs?: number;
  failureCooldownMs?: number;
  failureStore?: MarketFailureCooldownStore;
  forceRefresh?: boolean;
  fetchFn?: MarketFetchFn;
  nowMs?: () => number;
  singleFlight?: SingleFlightRunner;
}

export interface ReportInstallEventOptions {
  edgeBaseUrl?: string;
  domain: MarketDomain;
  marketId: string;
  timeoutMs?: number;
  fetchFn?: MarketFetchFn;
}

/**
 * 将未知异常安全转换为错误提示字符串。
 *
 * @param {unknown} error 捕获到的异常
 * @returns {string} 错误消息文本
 * @throws {Error} 本函数不主动抛出异常
 */
function formatEngineError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

/**
 * 根据逻辑缓存键、镜像模式及远端源地址构造源隔离的磁盘缓存键，避免切源后误读旧源缓存。
 *
 * @param {string} baseKey 逻辑缓存键
 * @param {MarketMirrorMode} mirrorMode 镜像路由模式
 * @param {string | undefined} officialUrl 官方或边缘索引地址
 * @param {string[]} mirrorUrls 镜像地址列表
 * @returns {string} 源隔离后的完整磁盘缓存键
 * @throws {Error} 本函数不主动抛出异常
 */
function buildScopedCacheKey(
  baseKey: string,
  mirrorMode: MarketMirrorMode,
  officialUrl: string | undefined,
  mirrorUrls: string[],
): string {
  const normalizedOfficial = officialUrl ?? "none";
  const normalizedMirrors = mirrorUrls.join(",");
  return `${baseKey}|mode=${mirrorMode}|official=${normalizedOfficial}|mirrors=${normalizedMirrors}`;
}

/**
 * 创建统一零后端静态市场加载引擎（L0 离线快照 + 磁盘 SWR 缓存 + 进程内单飞去重 + 5s 镜像竞速）。
 *
 * 加载优先级与降级契约：
 * 1. 非强制刷新且命中未过期的磁盘缓存时零网络秒返；
 * 2. 需要网络拉取时通过单飞去重合并并发请求，并执行官方 + 可信镜像 5s 竞速；
 * 3. 远端不可用或未配置远端地址时，优先降级返回已有磁盘缓存（标记 `stale: true`），
 *    否则无缝回退至 L0 内置离线快照（`sourceLayer: "l0"`），确保断网与首开永远可用。
 *
 * @param {StaticMarketEngineOptions<TData>} options 引擎配置参数
 * @returns {StaticMarketEngine<TData>} 静态市场加载引擎实例
 * @throws {Error} 仅当内置 L0 快照加载本身抛出异常时向外传播
 */
export function createStaticMarketEngine<TData>(
  options: StaticMarketEngineOptions<TData>,
): StaticMarketEngine<TData> {
  const ttlMs = options.ttlMs ?? MARKET_DEFAULTS.CATALOG_TTL_MS;
  const failureCooldownMs =
    options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS;
  const failureStore =
    options.failureStore ?? createMarketFailureCooldownStore();
  const memoryCache = options.memoryCache;
  const singleFlight = options.singleFlight ?? createSingleFlightRunner();
  const getNowMs = options.nowMs ?? (() => Date.now());

  const rememberResult = (
    key: string,
    result: StaticMarketLoadResult<TData>,
  ): StaticMarketLoadResult<TData> => {
    if (memoryCache !== undefined) {
      memoryCache.set(key, result);
    }
    return result;
  };

  const load = async (
    loadOptions: StaticMarketLoadOptions = {},
  ): Promise<StaticMarketLoadResult<TData>> => {
    const nowMs = getNowMs();
    const forceRefresh = loadOptions.forceRefresh === true;
    const preferCachedSnapshot = loadOptions.preferCachedSnapshot === true;
    const officialUrl = loadOptions.officialUrl ?? options.officialUrl;
    const mirrorUrls = loadOptions.mirrorUrls ?? options.mirrorUrls ?? [];
    const mirrorMode = loadOptions.mirrorMode ?? options.mirrorMode ?? "auto";
    const scopedCacheKey = buildScopedCacheKey(
      options.cacheKey,
      mirrorMode,
      officialUrl,
      mirrorUrls,
    );

    const hasUnresolvedFailure =
      !forceRefresh && failureStore.hasFailure?.(scopedCacheKey) === true;
    const cooldownRecord = !forceRefresh
      ? failureStore.get(scopedCacheKey, nowMs, failureCooldownMs)
      : null;

    if (!forceRefresh && preferCachedSnapshot && memoryCache !== undefined) {
      const remembered = memoryCache.get(scopedCacheKey);
      if (remembered !== undefined) {
        if (cooldownRecord !== null) {
          return {
            data: remembered.data,
            status: {
              ...remembered.status,
              stale: true,
              warning: cooldownRecord.warning,
            },
          };
        }
        return remembered;
      }
    }

    const cached = readMarketDiskCache<TData>(
      options.cacheDir,
      scopedCacheKey,
      ttlMs,
      nowMs,
      options.parseRemotePayload,
    );

    if (!forceRefresh && cached !== null) {
      if (cooldownRecord !== null) {
        return rememberResult(scopedCacheKey, {
          data: cached.envelope.data,
          status: {
            sourceLayer: "cache",
            fetchedAt: cached.envelope.fetchedAt,
            stale: true,
            mirrorUsed: cached.envelope.mirrorUsed,
            warning: cooldownRecord.warning,
          },
        });
      }

      if (preferCachedSnapshot || (cached.isFresh && !hasUnresolvedFailure)) {
        return rememberResult(scopedCacheKey, {
          data: cached.envelope.data,
          status: {
            sourceLayer: "cache",
            fetchedAt: cached.envelope.fetchedAt,
            stale: !cached.isFresh,
            mirrorUsed: cached.envelope.mirrorUsed,
          },
        });
      }
    }

    if (!officialUrl && mirrorUrls.length === 0) {
      if (cached !== null) {
        return rememberResult(scopedCacheKey, {
          data: cached.envelope.data,
          status: {
            sourceLayer: "cache",
            fetchedAt: cached.envelope.fetchedAt,
            stale: true,
            mirrorUsed: cached.envelope.mirrorUsed,
          },
        });
      }

      return rememberResult(scopedCacheKey, {
        data: options.loadBuiltinSnapshot(),
        status: {
          sourceLayer: "l0",
          fetchedAt: FALLBACK_L0_FETCHED_AT,
          stale: false,
          mirrorUsed: false,
        },
      });
    }

    if (!forceRefresh && cooldownRecord !== null) {
      return rememberResult(scopedCacheKey, {
        data: options.loadBuiltinSnapshot(),
        status: {
          sourceLayer: "l0",
          fetchedAt: FALLBACK_L0_FETCHED_AT,
          stale: true,
          mirrorUsed: false,
          warning: cooldownRecord.warning,
        },
      });
    }

    let effectiveOfficialUrl = mirrorUrls[0]!;
    let effectiveMirrorUrls = mirrorUrls.slice(1);
    if (officialUrl) {
      effectiveOfficialUrl = officialUrl;
      effectiveMirrorUrls = mirrorUrls;
    }
    const flightKey = scopedCacheKey;

    return singleFlight.run(flightKey, async () => {
      try {
        const fetched = await fetchWithMirrorRace({
          officialUrl: effectiveOfficialUrl,
          mirrorUrls: effectiveMirrorUrls,
          mirrorMode,
          headers: options.headers,
          graceMs: options.graceMs,
          timeoutMs: options.timeoutMs,
          maxBytes: options.maxBytes ?? DEFAULT_MAX_INDEX_BYTES,
          fetchFn: options.fetchFn,
        });

        const parsedJson: unknown = JSON.parse(fetched.buffer.toString("utf8"));
        const validatedData = options.parseRemotePayload(parsedJson);
        const completedAtMs = getNowMs();
        const completedAtIso = new Date(completedAtMs).toISOString();

        failureStore.clearKey(scopedCacheKey);

        try {
          writeMarketDiskCache(options.cacheDir, scopedCacheKey, {
            fetchedAtMs: completedAtMs,
            fetchedAt: completedAtIso,
            sourceLayer: fetched.sourceLayer,
            mirrorUsed: fetched.mirrorUsed,
            data: validatedData,
          });
        } catch {
          // 缓存目录不可写时保留本次成功结果，不因缓存 I/O 阻断正常展示。
        }

        return rememberResult(scopedCacheKey, {
          data: validatedData,
          status: {
            sourceLayer: fetched.sourceLayer,
            fetchedAt: completedAtIso,
            stale: false,
            mirrorUsed: fetched.mirrorUsed,
          },
        });
      } catch (error) {
        const warning = formatEngineError(error);
        failureStore.recordFailure(scopedCacheKey, getNowMs(), warning);

        if (cached !== null) {
          return rememberResult(scopedCacheKey, {
            data: cached.envelope.data,
            status: {
              sourceLayer: "cache",
              fetchedAt: cached.envelope.fetchedAt,
              stale: true,
              mirrorUsed: cached.envelope.mirrorUsed,
              warning,
            },
          });
        }

        return rememberResult(scopedCacheKey, {
          data: options.loadBuiltinSnapshot(),
          status: {
            sourceLayer: "l0",
            fetchedAt: FALLBACK_L0_FETCHED_AT,
            stale: true,
            mirrorUsed: false,
            warning,
          },
        });
      }
    });
  };

  return {
    load,
    getInFlightCount: () => {
      return singleFlight.getInFlightCount();
    },
  };
}

/**
 * 解析并校验匿名热度统计返回载荷，过滤非法的负值或非数字条目。
 *
 * @param {unknown} rawJson 边缘服务返回的 JSON 对象
 * @param {MarketDomain} expectedDomain 期望的市场领域
 * @returns {MarketPopularityResponse} 规范化后的热度计数映射
 * @throws {Error} 当返回体结构非法时抛出异常
 */
function parsePopularityPayload(
  rawJson: unknown,
  expectedDomain: MarketDomain,
): MarketPopularityResponse {
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
    throw new Error("Invalid popularity stats response payload");
  }

  const record = rawJson as Record<string, unknown>;
  const rawCounts = record.counts;
  if (!rawCounts || typeof rawCounts !== "object" || Array.isArray(rawCounts)) {
    throw new Error("Invalid popularity stats counts object");
  }

  const sanitizedCounts: Record<string, number> = {};
  for (const [id, rawCount] of Object.entries(
    rawCounts as Record<string, unknown>,
  )) {
    if (
      typeof rawCount === "number" &&
      Number.isFinite(rawCount) &&
      rawCount >= 0
    ) {
      sanitizedCounts[id] = Math.floor(rawCount);
    }
  }

  let updatedAt = new Date().toISOString();
  if (typeof record.updatedAt === "string" && record.updatedAt.trim().length > 0) {
    updatedAt = record.updatedAt;
  }

  return {
    domain: expectedDomain,
    updatedAt,
    counts: sanitizedCounts,
  };
}

/**
 * 拉取边缘 KV 匿名热门安装统计（默认 60 分钟 SWR 磁盘缓存 + 单飞去重）。
 *
 * @param {PopularityStatsFetchOptions} options 统计拉取配置
 * @returns {Promise<Record<string, number>>} 公开 `market_id -> installCount` 映射（离线时安全返回空对象）
 * @throws {Error} 本函数在远端不可用时安全降级返回空对象，不中断主浏览流程
 */
export async function fetchMarketPopularityStats(
  options: PopularityStatsFetchOptions,
): Promise<Record<string, number>> {
  const edgeBaseUrl = options.edgeBaseUrl?.trim();
  if (!edgeBaseUrl) {
    return {};
  }

  const normalizedBase = assertSafeRedirectTargetUrl(edgeBaseUrl).replace(
    /\/+$/,
    "",
  );
  const limit = options.limit ?? DEFAULT_STATS_LIMIT;
  const statsUrl = `${normalizedBase}/v1/stats/popular?domain=${encodeURIComponent(options.domain)}&limit=${limit}`;

  const engine = createStaticMarketEngine<MarketPopularityResponse>({
    cacheKey: `stats:${options.domain}:${normalizedBase}:limit=${limit}`,
    cacheDir: options.cacheDir,
    ttlMs: options.ttlMs ?? MARKET_DEFAULTS.STATS_TTL_MS,
    maxBytes: MAX_STATS_RESPONSE_BYTES,
    officialUrl: statsUrl,
    mirrorMode: "official",
    timeoutMs: options.timeoutMs ?? DEFAULT_POPULARITY_TIMEOUT_MS,
    failureCooldownMs: options.failureCooldownMs,
    failureStore: options.failureStore,
    fetchFn: options.fetchFn,
    nowMs: options.nowMs,
    singleFlight: options.singleFlight,
    loadBuiltinSnapshot: () => {
      return {
        domain: options.domain,
        updatedAt: FALLBACK_L0_FETCHED_AT,
        counts: {},
      };
    },
    parseRemotePayload: (rawJson) => {
      return parsePopularityPayload(rawJson, options.domain);
    },
  });

  const loaded = await engine.load({
    forceRefresh: options.forceRefresh,
  });
  return loaded.data.counts;
}

/**
 * 向边缘 Worker 上报匿名安装热度计数（仅发送公开 `domain` 与 `marketId`，严禁携带任何用户隐私或 Token）。
 *
 * @param {ReportInstallEventOptions} options 上报参数
 * @returns {Promise<boolean>} 是否成功上报
 * @throws {Error} 本函数对网络故障做非阻塞降级返回 false，不阻断本地收藏/安装成功
 */
export async function reportMarketInstallEvent(
  options: ReportInstallEventOptions,
): Promise<boolean> {
  const edgeBaseUrl = options.edgeBaseUrl?.trim();
  if (!edgeBaseUrl) {
    return false;
  }

  try {
    const safeBase = assertSafeRedirectTargetUrl(edgeBaseUrl).replace(
      /\/+$/,
      "",
    );
    const safeMarketId = assertValidMarketSlug(options.marketId);
    const endpoint = `${safeBase}/v1/stats/install`;
    const timeoutMs = options.timeoutMs ?? MARKET_DEFAULTS.OFFICIAL_GRACE_MS;

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    try {
      const publicHeaders = buildPublicMarketHeaders();
      const headers: Record<string, string> = {
        ...publicHeaders,
        "Content-Type": "application/json",
      };
      const body = JSON.stringify({
        domain: options.domain,
        marketId: safeMarketId,
      });

      if (options.fetchFn) {
        const response = await options.fetchFn(endpoint, {
          method: "POST",
          headers,
          redirect: "manual",
          signal: controller.signal,
        });
        return response.ok;
      }

      const response = await fetch(endpoint, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
      });
      return response.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return false;
  }
}
