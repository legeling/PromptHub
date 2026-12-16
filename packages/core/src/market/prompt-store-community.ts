import path from "node:path";

import {
  MARKET_DEFAULTS,
  type CommunityShareListItem,
  type CommunityShareListResponse,
  type CommunityShareMediaRemote,
  type CommunitySharePromptPayload,
  type PromptSafetyWarning,
  type PromptStoreEntryDetail,
  type PromptStoreEntrySummary,
  type PromptStoreMediaExample,
  type PromptType,
} from "@prompthub/shared/types";
import { isValidCommunityShareId } from "@prompthub/shared/utils/community-share-deep-link";
import { validateCommunityShareSubmission } from "@prompthub/shared/utils/community-share-sanitizer";
import {
  assertSafeMarketUrl,
  assertSafeRedirectTargetUrl,
  assertSafeRelativeMediaPath,
  assertValidSha256Hex,
  parsePromptStoreSourceRef,
  scanPromptStoreEntrySafety,
} from "@prompthub/shared/utils/market-security";

import type { MarketFetchFn, MarketHttpResponse } from "./market-fetcher";

/**
 * 兼容 `MarketHttpResponse` 与标准 Fetch `Response` 解析 JSON 文本，不依赖可选 `.json()` 方法。
 *
 * @param response - HTTP 响应对象
 * @returns 反序列化后的未知 JSON 值
 * @throws {Error} 当响应体读取或 JSON 解析失败时抛出异常
 */
async function parseMarketJsonResponse(
  response: MarketHttpResponse,
): Promise<unknown> {
  const buffer = await response.arrayBuffer();
  const text = new TextDecoder().decode(new Uint8Array(buffer));
  return JSON.parse(text) as unknown;
}

const COMMUNITY_PROMPT_ID_PREFIX = "community-";
const COMMUNITY_SHARE_PROMPT_SOURCE_PREFIX = "community-share:prompt:";
const COMMUNITY_PROMPT_LIST_PAGE_SIZE = 50;
const COMMUNITY_PROMPT_FETCH_TIMEOUT_MS = 8_000;
const COMMUNITY_SUMMARY_SUCCESS_TTL_MS = 60_000;
const COMMUNITY_SUMMARY_FAILURE_COOLDOWN_MS = 45_000;
const DEFAULT_COMMUNITY_AUTHOR = "Community";
const DEFAULT_COMMUNITY_LICENSE = "CC-BY-4.0";
const ALLOWED_PROMPT_TYPES = new Set<PromptType>(["text", "image", "video"]);

/**
 * 判断 Prompt 商店条目 ID 是否属于社区直传分享命名空间（`community-<12位shareId>`）。
 *
 * @param id - 商店条目 ID
 * @returns 若为合法社区直传 ID 则返回 `true`
 * @throws {Error} 本函数不主动抛出异常
 */
export function isCommunityPromptStoreId(id: string): boolean {
  return extractCommunityPromptShareId(id) !== null;
}

/**
 * 从 `community-<shareId>` 商店条目 ID 提取 12 位社区分享短 ID。
 *
 * @param id - 商店条目 ID
 * @returns 合法的 12 位 `shareId`；非社区直传 ID 返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function extractCommunityPromptShareId(id: string): string | null {
  if (!id.startsWith(COMMUNITY_PROMPT_ID_PREFIX)) {
    return null;
  }

  const candidate = id.slice(COMMUNITY_PROMPT_ID_PREFIX.length);
  if (!isValidCommunityShareId(candidate)) {
    return null;
  }

  return candidate;
}

/**
 * 将本地 Prompt 的 `source` 字段解析为统一的商店条目 ID（同时兼容商店直装与深链导入两种前缀）。
 *
 * @param source - 本地 `PromptSummary.source`
 * @returns 商店条目 ID（如 `community-<shareId>` 或静态精选 slug）；无匹配返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveInstalledPromptStoreId(
  source: string | null | undefined,
): string | null {
  const parsed = parsePromptStoreSourceRef(source);
  if (parsed !== null) {
    return parsed.id;
  }

  if (
    typeof source === "string" &&
    source.startsWith(COMMUNITY_SHARE_PROMPT_SOURCE_PREFIX)
  ) {
    const shareId = source
      .slice(COMMUNITY_SHARE_PROMPT_SOURCE_PREFIX.length)
      .trim();
    if (isValidCommunityShareId(shareId)) {
      return `${COMMUNITY_PROMPT_ID_PREFIX}${shareId}`;
    }
  }

  return null;
}

/**
 * 规范化社区条目中的 `promptType`，非法或缺失时回退为 `text`。
 *
 * @param rawType - 远端返回的原始类型值
 * @returns 合法的 `PromptType`
 * @throws {Error} 本函数不主动抛出异常
 */
function normalizePromptType(rawType: unknown): PromptType {
  if (
    typeof rawType === "string" &&
    ALLOWED_PROMPT_TYPES.has(rawType as PromptType)
  ) {
    return rawType as PromptType;
  }

  return "text";
}

/**
 * 将社区直传列表条目映射为 Prompt 商店列表投影（强制标记为非精选 `unreviewed`）。
 *
 * @param item - 边缘服务返回的社区公开列表项
 * @returns `PromptStoreEntrySummary`；若条目关键标识不合法则返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
export function mapCommunityShareItemToPromptSummary(
  item: CommunityShareListItem,
): PromptStoreEntrySummary | null {
  if (item.kind !== "prompt" || !isValidCommunityShareId(item.shareId)) {
    return null;
  }

  let title = item.title.trim();
  if (title.length === 0) {
    title = item.shareId;
  }

  let description = "";
  if (typeof item.description === "string") {
    description = item.description.trim();
  }

  let authorName = DEFAULT_COMMUNITY_AUTHOR;
  if (typeof item.author === "string" && item.author.trim().length > 0) {
    authorName = item.author.trim();
  }

  let license = DEFAULT_COMMUNITY_LICENSE;
  if (typeof item.license === "string" && item.license.trim().length > 0) {
    license = item.license.trim();
  }

  const tags: string[] = [];
  if (Array.isArray(item.tags)) {
    for (const tag of item.tags) {
      if (typeof tag === "string" && tag.trim().length > 0) {
        tags.push(tag.trim());
      }
    }
  }

  const recommendedModels: string[] = [];
  if (Array.isArray(item.recommendedModels)) {
    for (const model of item.recommendedModels) {
      if (typeof model === "string" && model.trim().length > 0) {
        recommendedModels.push(model.trim());
      }
    }
  }

  let safeCoverUrl: string | undefined;
  if (typeof item.coverUrl === "string" && item.coverUrl.trim().length > 0) {
    try {
      safeCoverUrl = assertSafeRedirectTargetUrl(item.coverUrl.trim());
    } catch {
      safeCoverUrl = undefined;
    }
  }

  let safeShareUrl: string | undefined;
  if (typeof item.shareUrl === "string" && item.shareUrl.trim().length > 0) {
    try {
      safeShareUrl = assertSafeRedirectTargetUrl(item.shareUrl.trim());
    } catch {
      safeShareUrl = undefined;
    }
  }

  let variableCount = 0;
  if (
    typeof item.variableCount === "number" &&
    Number.isFinite(item.variableCount) &&
    item.variableCount >= 0
  ) {
    variableCount = Math.floor(item.variableCount);
  }

  let installCount = 0;
  if (typeof item.uses === "number" && Number.isFinite(item.uses) && item.uses >= 0) {
    installCount = Math.floor(item.uses);
  }

  let likeCount = 0;
  if (
    typeof item.likes === "number" &&
    Number.isFinite(item.likes) &&
    item.likes >= 0
  ) {
    likeCount = Math.floor(item.likes);
  }

  let version = "1";
  if (typeof item.version === "number" && Number.isInteger(item.version) && item.version >= 1) {
    version = String(item.version);
  }

  const summary: PromptStoreEntrySummary = {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    id: `${COMMUNITY_PROMPT_ID_PREFIX}${item.shareId}`,
    version,
    promptType: normalizePromptType(item.promptType),
    title: {
      zh: title,
      en: title,
    },
    description: {
      zh: description,
      en: description,
    },
    tags,
    variableCount,
    recommendedModels,
    author: {
      name: authorName,
    },
    license,
    trust: "unreviewed",
    installCount,
    communityShareId: item.shareId,
    likeCount,
  };

  if (typeof item.aspectRatio === "string" && item.aspectRatio.trim().length > 0) {
    summary.aspectRatio = item.aspectRatio.trim();
  }
  if (safeCoverUrl !== undefined) {
    summary.coverUrl = safeCoverUrl;
  }
  if (safeShareUrl !== undefined) {
    summary.shareUrl = safeShareUrl;
  }

  return summary;
}

/**
 * 判断一条商店列表摘要是否命中关键词筛选（覆盖 ID、中英标题、简介、作者、标签与推荐模型）。
 *
 * @param summary - 商店列表摘要项
 * @param normalizedQuery - 已小写并去首尾空格的查询词
 * @returns 是否命中
 * @throws {Error} 本函数不主动抛出异常
 */
export function matchesPromptSummarySearch(
  summary: PromptStoreEntrySummary,
  normalizedQuery: string,
): boolean {
  if (normalizedQuery.length === 0) {
    return true;
  }

  const haystacks = [
    summary.id,
    summary.title.zh,
    summary.title.en,
    summary.description.zh,
    summary.description.en,
    summary.author.name,
    ...summary.tags,
    ...summary.recommendedModels,
  ];

  for (const field of haystacks) {
    if (field.toLowerCase().includes(normalizedQuery)) {
      return true;
    }
  }

  return false;
}

/**
 * 并发安全地从社区边缘服务拉取公开发布的 Prompt 列表；超时、离线或异常时优雅降级返回空列表。
 *
 * @param params - 边缘服务基址、自定义 `fetchFn` 与超时设置
 * @returns 社区 Prompt 列表摘要数组与降级状态
 * @throws {Error} 本函数不主动抛出异常
 */
export async function fetchCommunityPromptSummaries(params: {
  edgeBaseUrl?: string;
  fetchFn?: MarketFetchFn;
  timeoutMs?: number;
}): Promise<{ items: PromptStoreEntrySummary[]; failed: boolean }> {
  if (
    params.edgeBaseUrl === undefined ||
    params.edgeBaseUrl.trim().length === 0
  ) {
    return { items: [], failed: false };
  }

  const fetchImpl = params.fetchFn ?? fetch;
  const timeoutMs = params.timeoutMs ?? COMMUNITY_PROMPT_FETCH_TIMEOUT_MS;
  const normalizedBase = params.edgeBaseUrl.trim().replace(/\/+$/, "");
  const requestUrl = `${normalizedBase}/v1/community/shares/prompt?sort=new&page=1&pageSize=${COMMUNITY_PROMPT_LIST_PAGE_SIZE}`;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  try {
    const response = await fetchImpl(requestUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return { items: [], failed: true };
    }

    const payload = (await parseMarketJsonResponse(
      response,
    )) as Partial<CommunityShareListResponse>;
    if (!Array.isArray(payload.items)) {
      return { items: [], failed: true };
    }

    const mapped: PromptStoreEntrySummary[] = [];
    for (const rawItem of payload.items) {
      const summary = mapCommunityShareItemToPromptSummary(rawItem);
      if (summary !== null) {
        mapped.push(summary);
      }
    }

    return { items: mapped, failed: false };
  } catch {
    return { items: [], failed: true };
  } finally {
    clearTimeout(timer);
  }
}

export interface CommunityPromptSummaryLoader {
  load: (params: {
    edgeBaseUrl?: string;
    forceRefresh: boolean;
  }) => Promise<{ items: PromptStoreEntrySummary[]; failed: boolean }>;
  clear: () => void;
}

/**
 * 创建带短时内存缓存与失败冷却的社区 Prompt 列表加载器，避免切换筛选时反复重复请求远端或卡在失败超时上。
 *
 * @param params - 自定义网络函数、时钟函数与冷却时长
 * @returns 带缓存和冷却的社区列表加载器
 * @throws {Error} 本函数不主动抛出异常
 */
export function createCommunityPromptSummaryLoader(params: {
  fetchFn?: MarketFetchFn;
  nowMs: () => number;
  failureCooldownMs?: number;
}): CommunityPromptSummaryLoader {
  const failureCooldownMs =
    params.failureCooldownMs ?? COMMUNITY_SUMMARY_FAILURE_COOLDOWN_MS;
  let cachedEntry: {
    edgeBaseUrl: string;
    fetchedAtMs: number;
    items: PromptStoreEntrySummary[];
    failed: boolean;
  } | null = null;
  let inFlight: {
    edgeBaseUrl: string;
    promise: Promise<{ items: PromptStoreEntrySummary[]; failed: boolean }>;
  } | null = null;

  return {
    load: async ({ edgeBaseUrl, forceRefresh }) => {
      if (edgeBaseUrl === undefined || edgeBaseUrl.trim().length === 0) {
        return { items: [], failed: false };
      }

      const normalizedBase = edgeBaseUrl.trim().replace(/\/+$/, "");
      const nowMs = params.nowMs();

      if (
        !forceRefresh &&
        cachedEntry !== null &&
        cachedEntry.edgeBaseUrl === normalizedBase
      ) {
        const ageMs = nowMs - cachedEntry.fetchedAtMs;
        let ttlMs = COMMUNITY_SUMMARY_SUCCESS_TTL_MS;
        if (cachedEntry.failed) {
          ttlMs = failureCooldownMs;
        }
        if (ageMs >= 0 && ageMs < ttlMs) {
          return {
            items: cachedEntry.items,
            failed: cachedEntry.failed,
          };
        }
      }

      if (!forceRefresh && inFlight !== null && inFlight.edgeBaseUrl === normalizedBase) {
        return inFlight.promise;
      }

      const requestPromise = fetchCommunityPromptSummaries({
        edgeBaseUrl: normalizedBase,
        fetchFn: params.fetchFn,
      })
        .then((result) => {
          let nextItems = result.items;
          if (
            result.failed &&
            cachedEntry !== null &&
            cachedEntry.edgeBaseUrl === normalizedBase &&
            cachedEntry.items.length > 0
          ) {
            nextItems = cachedEntry.items;
          }
          cachedEntry = {
            edgeBaseUrl: normalizedBase,
            fetchedAtMs: params.nowMs(),
            items: nextItems,
            failed: result.failed,
          };
          return {
            items: nextItems,
            failed: result.failed,
          };
        })
        .finally(() => {
          if (inFlight !== null && inFlight.promise === requestPromise) {
            inFlight = null;
          }
        });

      inFlight = {
        edgeBaseUrl: normalizedBase,
        promise: requestPromise,
      };
      return requestPromise;
    },
    clear: () => {
      cachedEntry = null;
    },
  };
}

interface RemoteCommunityPromptShareResponse {
  shareId: string;
  kind: string;
  version: number;
  title: string;
  description: string;
  author: string;
  license: string;
  tags?: string[];
  shareUrl?: string;
  uses?: number;
  likes?: number;
  payload: CommunitySharePromptPayload;
  media?: CommunityShareMediaRemote[];
}

/**
 * 将远端社区 Prompt 完整详情（含安全复验与媒体 SHA-256）映射为 `PromptStoreEntryDetail`。
 *
 * @param params - 边缘服务基址、12 位 `shareId` 与可选 `fetchFn`
 * @returns 完整 `PromptStoreEntryDetail`；404 或不存在时返回 `null`
 * @throws {Error} 当边缘服务地址未配置、网络错误或远端返回格式非法时抛出异常
 */
export async function fetchCommunityPromptDetail(params: {
  edgeBaseUrl?: string;
  shareId: string;
  fetchFn?: MarketFetchFn;
  timeoutMs?: number;
}): Promise<PromptStoreEntryDetail | null> {
  if (!isValidCommunityShareId(params.shareId)) {
    return null;
  }

  if (
    params.edgeBaseUrl === undefined ||
    params.edgeBaseUrl.trim().length === 0
  ) {
    throw new Error("Community share edge service URL is not configured");
  }

  const fetchImpl = params.fetchFn ?? fetch;
  const timeoutMs = params.timeoutMs ?? COMMUNITY_PROMPT_FETCH_TIMEOUT_MS;
  const normalizedBase = params.edgeBaseUrl.trim().replace(/\/+$/, "");
  const requestUrl = `${normalizedBase}/v1/community/shares/prompt/${params.shareId}`;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);

  let response: MarketHttpResponse;
  try {
    response = await fetchImpl(requestUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch community prompt detail: HTTP ${response.status}`);
  }

  const remote = (await parseMarketJsonResponse(
    response,
  )) as Partial<RemoteCommunityPromptShareResponse>;
  if (
    remote.shareId !== params.shareId ||
    remote.kind !== "prompt" ||
    typeof remote.payload !== "object" ||
    remote.payload === null ||
    remote.payload.kind !== "prompt"
  ) {
    throw new Error("Invalid community prompt detail response");
  }

  const promptPayload = remote.payload;
  let remoteMedia: CommunityShareMediaRemote[] = [];
  if (Array.isArray(remote.media)) {
    remoteMedia = remote.media;
  }
  const examples: PromptStoreMediaExample[] = [];
  let coverUrl: string | undefined;
  let coverSha256: string | undefined;

  for (const mediaItem of remoteMedia) {
    if (
      typeof mediaItem.url !== "string" ||
      typeof mediaItem.sha256 !== "string"
    ) {
      continue;
    }
    let safeUrl: string;
    let safeSha256: string;
    try {
      safeUrl = assertSafeRedirectTargetUrl(mediaItem.url);
      safeSha256 = assertValidSha256Hex(
        mediaItem.sha256,
        `community:${params.shareId}:media`,
      );
    } catch {
      continue;
    }
    if (coverUrl === undefined) {
      coverUrl = safeUrl;
      coverSha256 = safeSha256;
    }
    examples.push({
      kind: "image",
      path: safeUrl,
      sha256: safeSha256,
      caption: mediaItem.caption,
      mimeType: mediaItem.mimeType,
    });
  }

  let title = params.shareId;
  if (typeof remote.title === "string" && remote.title.trim().length > 0) {
    title = remote.title.trim();
  }

  let description = "";
  if (typeof remote.description === "string") {
    description = remote.description.trim();
  }

  let authorName = DEFAULT_COMMUNITY_AUTHOR;
  if (typeof remote.author === "string" && remote.author.trim().length > 0) {
    authorName = remote.author.trim();
  }

  let license = DEFAULT_COMMUNITY_LICENSE;
  if (typeof remote.license === "string" && remote.license.trim().length > 0) {
    license = remote.license.trim();
  }

  let userPromptContent = "";
  if (typeof promptPayload.content === "string") {
    userPromptContent = promptPayload.content;
  }

  let systemPromptContent = "";
  if (typeof promptPayload.systemPrompt === "string") {
    systemPromptContent = promptPayload.systemPrompt;
  }

  const tags: string[] = [];
  if (Array.isArray(promptPayload.tags)) {
    for (const tag of promptPayload.tags) {
      if (typeof tag === "string" && tag.trim().length > 0) {
        tags.push(tag.trim());
      }
    }
  } else if (Array.isArray(remote.tags)) {
    for (const tag of remote.tags) {
      if (typeof tag === "string" && tag.trim().length > 0) {
        tags.push(tag.trim());
      }
    }
  }

  let variables: PromptStoreEntryDetail["variables"] = [];
  if (Array.isArray(promptPayload.variables)) {
    variables = promptPayload.variables;
  }

  const recommendedModels: string[] = [];
  if (Array.isArray(promptPayload.models)) {
    for (const item of promptPayload.models) {
      if (typeof item === "string" && item.trim().length > 0) {
        recommendedModels.push(item);
      }
    }
  }

  let safeShareUrl: string | undefined;
  if (typeof remote.shareUrl === "string" && remote.shareUrl.trim().length > 0) {
    try {
      safeShareUrl = assertSafeRedirectTargetUrl(remote.shareUrl.trim());
    } catch {
      safeShareUrl = undefined;
    }
  }

  let version = "1";
  if (typeof remote.version === "number" && Number.isInteger(remote.version) && remote.version >= 1) {
    version = String(remote.version);
  }

  let installCount = 0;
  if (typeof remote.uses === "number" && Number.isFinite(remote.uses) && remote.uses >= 0) {
    installCount = Math.floor(remote.uses);
  }

  let likeCount = 0;
  if (typeof remote.likes === "number" && Number.isFinite(remote.likes) && remote.likes >= 0) {
    likeCount = Math.floor(remote.likes);
  }

  const detail: PromptStoreEntryDetail = {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    id: `${COMMUNITY_PROMPT_ID_PREFIX}${params.shareId}`,
    version,
    promptType: normalizePromptType(promptPayload.promptType),
    title: {
      zh: title,
      en: title,
    },
    description: {
      zh: description,
      en: description,
    },
    tags,
    variableCount: variables.length,
    recommendedModels,
    author: {
      name: authorName,
    },
    license,
    trust: "unreviewed",
    installCount,
    communityShareId: params.shareId,
    likeCount,
    systemPrompt: {
      zh: systemPromptContent,
      en: systemPromptContent,
    },
    userPrompt: {
      zh: userPromptContent,
      en: userPromptContent,
    },
    variables,
    media: {
      examples,
    },
    safetyWarnings: [],
  };

  if (
    typeof promptPayload.aspectRatio === "string" &&
    promptPayload.aspectRatio.trim().length > 0
  ) {
    detail.aspectRatio = promptPayload.aspectRatio.trim();
  }
  if (coverUrl !== undefined) {
    detail.coverUrl = coverUrl;
    detail.coverSha256 = coverSha256;
  }
  if (safeShareUrl !== undefined) {
    detail.shareUrl = safeShareUrl;
  }

  const submissionCheck = validateCommunityShareSubmission({
    kind: "prompt",
    title,
    description,
    author: authorName,
    license,
    payload: promptPayload,
    mediaCount: remoteMedia.length,
  });

  const warningsByCode = new Map<string, PromptSafetyWarning>();
  for (const warning of scanPromptStoreEntrySafety({ ...detail, media: {} })) {
    warningsByCode.set(warning.code, warning);
  }
  for (const issue of submissionCheck.issues) {
    let severity: PromptSafetyWarning["severity"] = "warning";
    if (issue.severity === "error") {
      severity = "blocked";
    }
    warningsByCode.set(issue.code, {
      code: issue.code,
      severity,
      message: issue.message,
    });
  }
  detail.safetyWarnings = Array.from(warningsByCode.values());

  return detail;
}

const ALLOWED_MEDIA_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".mp4",
  ".webm",
]);

/**
 * 从相对媒体路径或安全 `http(s)://` URL 中提取受控文件扩展名。
 *
 * @param mediaPath - 相对路径或远端安全媒体 URL
 * @param fallbackExt - 兜底扩展名
 * @returns 白名单内的小写扩展名
 * @throws {Error} 当相对路径或 URL 存在非法格式时抛出异常
 */
export function resolvePromptMediaExtension(
  mediaPath: string,
  fallbackExt: string,
): string {
  const trimmed = mediaPath.trim();
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    const safeUrl = assertSafeRedirectTargetUrl(trimmed);
    const parsed = new URL(safeUrl);
    const ext = path.extname(parsed.pathname).toLowerCase();
    if (ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
      return ext;
    }
    return fallbackExt;
  }

  const safePath = assertSafeRelativeMediaPath(trimmed);
  const ext = path.extname(safePath).toLowerCase();
  if (ext.length === 0) {
    return fallbackExt;
  }
  return ext;
}

/**
 * 解析商店媒体候选下载 URL 列表：绝对 `http(s)://` 地址按安全白名单直连，相对路径拼接受控基址。
 *
 * @param mediaPath - 媒体相对路径或绝对 URL
 * @param baseUrls - 受控媒体基址列表
 * @returns 去重后的安全候选下载 URL 列表
 * @throws {Error} 当路径或 URL 违反安全约束时抛出异常
 */
export function resolvePromptMediaCandidateUrls(
  mediaPath: string,
  baseUrls: string[],
): string[] {
  const trimmed = mediaPath.trim();
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return [assertSafeRedirectTargetUrl(trimmed)];
  }

  const safeRelative = assertSafeRelativeMediaPath(trimmed);
  const urls: string[] = [];
  const seen = new Set<string>();

  for (const base of baseUrls) {
    const normalizedBase = base.replace(/\/+$/, "");
    const candidate = assertSafeMarketUrl(`${normalizedBase}/${safeRelative}`);
    if (!seen.has(candidate)) {
      seen.add(candidate);
      urls.push(candidate);
    }
  }

  return urls;
}

/**
 * 尽力向边缘服务上报一次社区 Prompt 收藏安装使用计数（失败静默降级，不阻断本地安装）。
 *
 * @param params - 边缘基址、社区 `shareId`、匿名设备哈希与可选 `fetchFn`
 * @returns 完成 Promise
 * @throws {Error} 本函数不主动抛出异常
 */
export async function reportCommunityPromptUseBestEffort(params: {
  edgeBaseUrl?: string;
  shareId: string;
  deviceHash: string;
  fetchFn?: MarketFetchFn;
}): Promise<void> {
  if (
    params.edgeBaseUrl === undefined ||
    params.edgeBaseUrl.trim().length === 0 ||
    !isValidCommunityShareId(params.shareId) ||
    params.deviceHash.trim().length < 16
  ) {
    return;
  }

  const fetchImpl = params.fetchFn ?? fetch;
  const normalizedBase = params.edgeBaseUrl.trim().replace(/\/+$/, "");
  try {
    await fetchImpl(`${normalizedBase}/v1/community/shares/report`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "prompt",
        shareId: params.shareId,
        deviceHash: params.deviceHash,
      }),
    });
  } catch {
    // 匿名计数上报失败不影响本地 Prompt 安装结果
  }
}
