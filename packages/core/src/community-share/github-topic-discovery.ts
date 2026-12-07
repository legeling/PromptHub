import fs from "node:fs";
import path from "node:path";

import {
  COMMUNITY_SHARE_GITHUB_TOPICS,
  type CommunityPackageShareKind,
  type GitHubTopicDiscoveryResult,
  type GitHubTopicMarketItem,
} from "@prompthub/shared/types";
import { getCacheDir } from "../runtime-paths";

const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_PER_PAGE = 30;
const GITHUB_SEARCH_API_BASE = "https://api.github.com/search/repositories";

interface CachedTopicSnapshot {
  fetchedAtMs: number;
  items: GitHubTopicMarketItem[];
}

interface GitHubRepositoryApiItem {
  id?: number;
  name?: string;
  full_name?: string;
  html_url?: string;
  description?: string | null;
  default_branch?: string;
  stargazers_count?: number;
  topics?: string[];
  updated_at?: string;
  owner?: {
    login?: string;
  };
  license?: {
    spdx_id?: string | null;
  } | null;
}

/** GitHub Topic 自动发现服务配置项。 */
export interface GitHubTopicDiscoveryOptions {
  cacheDir?: string;
  ttlMs?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  nowMs?: () => number;
}

/** GitHub Topic 自动发现服务接口。 */
export interface GitHubTopicDiscoveryService {
  discover: (
    kind: CommunityPackageShareKind,
    options?: { query?: string; forceRefresh?: boolean },
  ) => Promise<GitHubTopicDiscoveryResult>;
}

/**
 * 校验并强制覆写磁盘缓存中每条记录的 `trust: "unreviewed"`，防止缓存篡改提权。
 *
 * @param rawItems - 从磁盘 JSON 读取的原始条目数组
 * @param kind - 目标资产类型
 * @returns 校验并通过信任强制覆写后的条目列表
 * @throws {Error} 本函数不主动抛出异常
 */
function sanitizeCachedTopicItems(
  rawItems: unknown[],
  kind: CommunityPackageShareKind,
): GitHubTopicMarketItem[] {
  const output: GitHubTopicMarketItem[] = [];
  for (const entry of rawItems) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      continue;
    }
    const item = entry as Partial<GitHubTopicMarketItem>;
    if (
      typeof item.id !== "string" ||
      typeof item.name !== "string" ||
      typeof item.fullName !== "string" ||
      typeof item.repoUrl !== "string" ||
      !item.repoUrl.startsWith("https://github.com/")
    ) {
      continue;
    }
    let owner = "";
    if (typeof item.owner === "string") {
      owner = item.owner;
    }
    let description = "";
    if (typeof item.description === "string") {
      description = item.description;
    }
    let defaultBranch = "main";
    if (typeof item.defaultBranch === "string" && item.defaultBranch.length > 0) {
      defaultBranch = item.defaultBranch;
    }
    let stars = 0;
    if (typeof item.stars === "number") {
      stars = item.stars;
    }
    let topics: string[] = [];
    if (Array.isArray(item.topics)) {
      topics = item.topics.filter((t): t is string => typeof t === "string");
    }
    let license: string | undefined;
    if (typeof item.license === "string") {
      license = item.license;
    }
    let updatedAt = new Date(0).toISOString();
    if (typeof item.updatedAt === "string") {
      updatedAt = item.updatedAt;
    }
    output.push({
      id: item.id,
      kind,
      trust: "unreviewed",
      name: item.name,
      fullName: item.fullName,
      owner,
      description,
      repoUrl: item.repoUrl,
      defaultBranch,
      stars,
      topics,
      license,
      updatedAt,
      sourceTopic: COMMUNITY_SHARE_GITHUB_TOPICS[kind],
    });
  }
  return output;
}

/**
 * 读取磁盘 TTL 缓存（不存在或格式损坏时返回 `null`，并强制校验覆写 `trust: "unreviewed"`）。
 *
 * @param cachePath - 缓存文件路径
 * @param kind - 目标资产类型
 * @returns 缓存快照或 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function readDiskCache(
  cachePath: string,
  kind: CommunityPackageShareKind,
): CachedTopicSnapshot | null {
  if (!fs.existsSync(cachePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(
      fs.readFileSync(cachePath, "utf8"),
    ) as Partial<CachedTopicSnapshot>;
    if (
      typeof parsed.fetchedAtMs === "number" &&
      Array.isArray(parsed.items)
    ) {
      return {
        fetchedAtMs: parsed.fetchedAtMs,
        items: sanitizeCachedTopicItems(parsed.items, kind),
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 写入磁盘 TTL 缓存（写入失败不阻断已成功获取的远端数据）。
 *
 * @param cachePath - 缓存文件路径
 * @param snapshot - 缓存快照
 * @throws {Error} 本函数不主动抛出异常
 */
function writeDiskCache(
  cachePath: string,
  snapshot: CachedTopicSnapshot,
): void {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(snapshot, null, 2), "utf8");
  } catch {
    // 磁盘缓存写入失败时不掩盖已拿到的远端结果
  }
}

/**
 * 将 GitHub Search API 仓库条目归一化为强制标记 `trust: "unreviewed"` 的社区未审条目。
 *
 * @param kind - 资产类型（`skill` 或 `plugin`）
 * @param topic - 匹配的 GitHub Topic
 * @param raw - GitHub API 返回的仓库对象
 * @returns 归一化条目；缺失关键字段时返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function normalizeGitHubRepoItem(
  kind: CommunityPackageShareKind,
  topic: string,
  raw: GitHubRepositoryApiItem,
): GitHubTopicMarketItem | null {
  if (
    typeof raw.full_name !== "string" ||
    typeof raw.name !== "string" ||
    typeof raw.html_url !== "string" ||
    !raw.html_url.startsWith("https://github.com/")
  ) {
    return null;
  }
  let owner = "";
  if (typeof raw.owner?.login === "string") {
    owner = raw.owner.login;
  } else {
    owner = raw.full_name.split("/")[0] ?? "";
  }
  let description = "";
  if (typeof raw.description === "string") {
    description = raw.description;
  }
  let defaultBranch = "main";
  if (typeof raw.default_branch === "string" && raw.default_branch.length > 0) {
    defaultBranch = raw.default_branch;
  }
  let stars = 0;
  if (typeof raw.stargazers_count === "number") {
    stars = raw.stargazers_count;
  }
  let topics: string[] = [];
  if (Array.isArray(raw.topics)) {
    topics = raw.topics.filter((item): item is string => typeof item === "string");
  }
  let license: string | undefined;
  if (
    typeof raw.license?.spdx_id === "string" &&
    raw.license.spdx_id.length > 0 &&
    raw.license.spdx_id !== "NOASSERTION"
  ) {
    license = raw.license.spdx_id;
  }
  let updatedAt = new Date(0).toISOString();
  if (typeof raw.updated_at === "string" && raw.updated_at.length > 0) {
    updatedAt = raw.updated_at;
  }

  return {
    id: `gh-topic:${kind}:${raw.full_name.toLowerCase()}`,
    kind,
    trust: "unreviewed",
    name: raw.name,
    fullName: raw.full_name,
    owner,
    description,
    repoUrl: raw.html_url,
    defaultBranch,
    stars,
    topics,
    license,
    updatedAt,
    sourceTopic: topic,
  };
}

/**
 * 按关键字过滤社区未审条目。
 *
 * @param items - 原始条目数组
 * @param query - 可选搜索词
 * @returns 过滤后的条目数组
 * @throws {Error} 本函数不主动抛出异常
 */
function filterItemsByQuery(
  items: GitHubTopicMarketItem[],
  query: string | undefined,
): GitHubTopicMarketItem[] {
  if (query === undefined || query.trim().length === 0) {
    return items;
  }
  const needle = query.trim().toLowerCase();
  return items.filter((item) => {
    const haystack = `${item.name} ${item.fullName} ${item.description} ${item.topics.join(" ")}`.toLowerCase();
    return haystack.includes(needle);
  });
}

/**
 * 解析 GitHub 限流重置时间头（`X-RateLimit-Reset` Unix 秒）。
 *
 * @param response - HTTP 响应
 * @returns ISO 时间字符串或 `undefined`
 * @throws {Error} 本函数不主动抛出异常
 */
function parseRateLimitResetIso(response: Response): string | undefined {
  const raw = response.headers.get("X-RateLimit-Reset");
  if (raw === null) {
    return undefined;
  }
  const seconds = Number.parseInt(raw, 10);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return undefined;
  }
  return new Date(seconds * 1000).toISOString();
}

/**
 * 创建 GitHub Topic（`prompthub-skill` / `prompthub-plugin`）自动发现服务。
 * 所有发现结果强制标记为 `trust: "unreviewed"`，支持内存+磁盘 TTL 缓存，并在限流/失败时诚实透出状态。
 *
 * @param options - 缓存目录、TTL、超时与自定义 `fetchFn`
 * @returns `GitHubTopicDiscoveryService` 实例
 * @throws {Error} 本函数不主动抛出异常
 */
export function createGitHubTopicDiscoveryService(
  options: GitHubTopicDiscoveryOptions = {},
): GitHubTopicDiscoveryService {
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;
  const getNowMs = options.nowMs ?? (() => Date.now());
  const memoryCache = new Map<CommunityPackageShareKind, CachedTopicSnapshot>();

  const resolveCachePath = (kind: CommunityPackageShareKind): string => {
    const baseDir = options.cacheDir ?? getCacheDir();
    return path.join(path.resolve(baseDir), `community-github-topic-${kind}.json`);
  };

  return {
    discover: async (kind, queryOptions = {}) => {
      const topic = COMMUNITY_SHARE_GITHUB_TOPICS[kind];
      const nowMs = getNowMs();
      const cachePath = resolveCachePath(kind);

      let cached = memoryCache.get(kind) ?? readDiskCache(cachePath, kind);
      if (cached !== null) {
        memoryCache.set(kind, cached);
      }

      if (
        !queryOptions.forceRefresh &&
        cached !== null &&
        nowMs - cached.fetchedAtMs < ttlMs
      ) {
        return {
          kind,
          topic,
          items: filterItemsByQuery(cached.items, queryOptions.query),
          fetchedAt: new Date(cached.fetchedAtMs).toISOString(),
          fromCache: true,
          stale: false,
          rateLimited: false,
        };
      }

      const params = new URLSearchParams({
        q: `topic:${topic} is:public archived:false`,
        sort: "stars",
        order: "desc",
        per_page: String(DEFAULT_PER_PAGE),
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchFn(
          `${GITHUB_SEARCH_API_BASE}?${params.toString()}`,
          {
            method: "GET",
            headers: {
              Accept: "application/vnd.github+json",
              "User-Agent": "PromptHub-Community-Discovery",
            },
            signal: controller.signal,
          },
        );

        if (response.status === 403 || response.status === 429) {
          const resetAt = parseRateLimitResetIso(response);
          let staleItems: GitHubTopicMarketItem[] = [];
          let fetchedAt = new Date(nowMs).toISOString();
          if (cached !== null) {
            staleItems = filterItemsByQuery(cached.items, queryOptions.query);
            fetchedAt = new Date(cached.fetchedAtMs).toISOString();
          }
          return {
            kind,
            topic,
            items: staleItems,
            fetchedAt,
            fromCache: cached !== null,
            stale: true,
            rateLimited: true,
            rateLimitResetAt: resetAt,
            error: "GitHub API rate limit reached; showing cached data if available",
          };
        }

        if (!response.ok) {
          throw new Error(`GitHub Search API failed with HTTP ${response.status}`);
        }

        const body = (await response.json()) as {
          items?: unknown;
        };
        if (!Array.isArray(body.items)) {
          throw new Error(
            "Malformed GitHub Search API response: missing items array",
          );
        }
        const rawItems = body.items as GitHubRepositoryApiItem[];
        const normalized: GitHubTopicMarketItem[] = [];
        for (const item of rawItems) {
          const parsed = normalizeGitHubRepoItem(kind, topic, item);
          if (parsed !== null) {
            normalized.push(parsed);
          }
        }

        const snapshot: CachedTopicSnapshot = {
          fetchedAtMs: nowMs,
          items: normalized,
        };
        memoryCache.set(kind, snapshot);
        writeDiskCache(cachePath, snapshot);

        return {
          kind,
          topic,
          items: filterItemsByQuery(normalized, queryOptions.query),
          fetchedAt: new Date(nowMs).toISOString(),
          fromCache: false,
          stale: false,
          rateLimited: false,
        };
      } catch (error) {
        let message = "Failed to query GitHub Topic discovery";
        if (error instanceof Error) {
          message = error.message;
        }
        let staleItems: GitHubTopicMarketItem[] = [];
        let fetchedAt = new Date(nowMs).toISOString();
        if (cached !== null) {
          staleItems = filterItemsByQuery(cached.items, queryOptions.query);
          fetchedAt = new Date(cached.fetchedAtMs).toISOString();
        }
        return {
          kind,
          topic,
          items: staleItems,
          fetchedAt,
          fromCache: cached !== null,
          stale: true,
          rateLimited: false,
          error: message,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
