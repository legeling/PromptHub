import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  MARKET_DEFAULTS,
  type CreatePromptDTO,
  type MarketAggregateIndexDocument,
  type MarketAggregateItem,
  type MarketMirrorMode,
  type MarketMirrorPreferences,
  type MarketSourceDescriptor,
  type MarketUpstreamListResponse,
  type MarketUpstreamQuery,
  type Prompt,
  type PromptSafetyWarning,
  type PromptStoreEntryDetail,
  type PromptStoreIndexDocument,
  type PromptStoreInstallRequest,
  type PromptStoreInstallResult,
  type PromptStoreListQuery,
  type PromptStoreListResponse,
  type PromptStoreVariable,
  type PromptSummary,
  type Variable,
} from "@prompthub/shared/types";
import {
  assertSafeMarketUrl,
  assertSafeRedirectTargetUrl,
  assertSafeRelativeMediaPath,
  assertValidMarketSlug,
  assertValidSha256Hex,
  buildPromptStoreSourceRef,
  scanPromptStoreEntrySafety,
} from "@prompthub/shared/utils/market-security";

import {
  getCacheDir,
  getConfigDir,
  getImagesDir,
  getVideosDir,
} from "../runtime-paths";
import { createSingleFlightRunner } from "./market-cache";
import {
  createStaticMarketEngine,
  fetchMarketPopularityStats,
  reportMarketInstallEvent,
} from "./market-engine";
import {
  assertSha256Match,
  downloadVerifiedAsset,
  type MarketFetchFn,
} from "./market-fetcher";
import {
  extractCommunityPromptShareId,
  fetchCommunityPromptDetail,
  fetchCommunityPromptSummaries,
  matchesPromptSummarySearch,
  reportCommunityPromptUseBestEffort,
  resolveInstalledPromptStoreId,
  resolvePromptMediaCandidateUrls,
  resolvePromptMediaExtension,
} from "./prompt-store-community";
import {
  buildBuiltInPromptStoreIndex,
  toPromptStoreSummary,
} from "./prompt-store-seeds";

const PREFERENCES_FILE_NAME = "market-preferences.json";
const PROMPT_INDEX_CACHE_KEY = "prompts-index";
const AGGREGATE_INDEX_CACHE_KEY = "aggregate-index";
const DEFAULT_MARKET_CACHE_SUBDIR = "market";
const EMPTY_AGGREGATE_GENERATED_AT = "1970-01-01T00:00:00.000Z";
const DATA_IMAGE_URI_PATTERN =
  /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i;
const VALID_MIRROR_MODES = new Set<MarketMirrorMode>([
  "auto",
  "official",
  "mirror",
]);

/** Prompt Store 核心服务所需的最小本地 Prompt 仓储接口。 */
export interface PromptStorePromptRepository {
  getAllMeta: () => PromptSummary[];
  getById: (id: string) => Prompt | null;
  create: (data: CreatePromptDTO) => Prompt;
}

/** 创建 Prompt Store 核心服务的可选配置与依赖注入项。 */
export interface PromptStoreServiceOptions {
  promptDb: PromptStorePromptRepository;
  cacheDir?: string;
  configDir?: string;
  imagesDir?: string;
  videosDir?: string;
  fetchFn?: MarketFetchFn;
  nowMs?: () => number;
  promptSource?: MarketSourceDescriptor;
  aggregateSource?: MarketSourceDescriptor;
  mediaBaseUrls?: string[];
  builtInIndex?: PromptStoreIndexDocument;
  builtInAggregateIndex?: MarketAggregateIndexDocument;
  defaultEdgeBaseUrl?: string;
  defaultStaticDistRawBaseUrl?: string;
  resolveCommunityDeviceHash?: () => string;
  onCommunityPromptInstalled?: (record: {
    shareId: string;
    assetId: string;
    importedVersion: number;
  }) => void;
}

/** Prompt Store 与四合一市场共享核心服务接口。 */
export interface PromptStoreService {
  list: (query?: PromptStoreListQuery) => Promise<PromptStoreListResponse>;
  getDetail: (id: string) => Promise<PromptStoreEntryDetail | null>;
  install: (
    request: PromptStoreInstallRequest,
  ) => Promise<PromptStoreInstallResult>;
  listInstalledIds: () => string[];
  getPreferences: () => MarketMirrorPreferences;
  setPreferences: (
    patch: Partial<MarketMirrorPreferences>,
  ) => MarketMirrorPreferences;
  listUpstream: (
    query?: MarketUpstreamQuery,
  ) => Promise<MarketUpstreamListResponse>;
}

/**
 * 原子写入字节数据到目标文件路径（临时文件写入后重命名），避免半写脏文件。
 *
 * @param targetPath - 最终落盘路径
 * @param payload - 待写入字节或 UTF-8 文本
 * @throws {Error} 当目录创建或文件系统写入失败时抛出错误
 */
function writeFileAtomically(
  targetPath: string,
  payload: Buffer | string,
): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;

  try {
    fs.writeFileSync(tempPath, payload);
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    if (fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
    throw error;
  }
}

/**
 * 将已校验通过的媒体字节写入本次安装专属临时文件，便于全量校验通过后再统一原子落盘。
 *
 * @param targetDir - 目标图片或视频目录
 * @param finalFileName - 目标落盘文件名
 * @param payload - 已通过 SHA-256 校验的字节内容
 * @returns 本次暂存文件与最终目标路径记录
 * @throws {Error} 当目录创建或临时文件写入失败时抛出错误
 */
function stageVerifiedMediaTempFile(
  targetDir: string,
  finalFileName: string,
  payload: Buffer,
): { tempPath: string; finalPath: string } {
  fs.mkdirSync(targetDir, { recursive: true });
  const finalPath = path.join(targetDir, finalFileName);
  const tempPath = path.join(
    targetDir,
    `.${finalFileName}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  fs.writeFileSync(tempPath, payload);
  return {
    tempPath,
    finalPath,
  };
}

/**
 * 解析并校验远端 `prompts-index.json` 载荷结构。
 *
 * @param rawJson - 远端响应反序列化结果
 * @returns 合法的 `PromptStoreIndexDocument`
 * @throws {Error} 当索引缺少 `schemaVersion` 或 `items` 数组时抛出错误
 */
function parseRemotePromptIndex(rawJson: unknown): PromptStoreIndexDocument {
  if (typeof rawJson !== "object" || rawJson === null) {
    throw new Error("Invalid prompt store index payload: expected object");
  }

  const candidate = rawJson as Partial<PromptStoreIndexDocument>;
  if (candidate.schemaVersion !== MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported prompt store schemaVersion: ${String(candidate.schemaVersion)}`,
    );
  }

  if (!Array.isArray(candidate.items)) {
    throw new Error("Invalid prompt store index payload: items must be array");
  }

  let generatedAt = new Date().toISOString();
  if (
    typeof candidate.generatedAt === "string" &&
    candidate.generatedAt.trim().length > 0
  ) {
    generatedAt = candidate.generatedAt;
  }

  let version = "remote";
  if (
    typeof candidate.version === "string" &&
    candidate.version.trim().length > 0
  ) {
    version = candidate.version;
  }

  return {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    generatedAt,
    version,
    items: candidate.items,
  };
}

/**
 * 解析并校验远端四合一聚合索引 `aggregate-index.json`。
 *
 * @param rawJson - 远端响应反序列化结果
 * @returns 合法的 `MarketAggregateIndexDocument`
 * @throws {Error} 当聚合索引结构不合法时抛出错误
 */
function parseRemoteAggregateIndex(
  rawJson: unknown,
): MarketAggregateIndexDocument {
  if (typeof rawJson !== "object" || rawJson === null) {
    throw new Error("Invalid aggregate market index payload: expected object");
  }

  const candidate = rawJson as Partial<MarketAggregateIndexDocument>;
  if (candidate.schemaVersion !== MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported aggregate index schemaVersion: ${String(candidate.schemaVersion)}`,
    );
  }

  if (!Array.isArray(candidate.items)) {
    throw new Error(
      "Invalid aggregate market index payload: items must be array",
    );
  }

  let generatedAt = new Date().toISOString();
  if (
    typeof candidate.generatedAt === "string" &&
    candidate.generatedAt.trim().length > 0
  ) {
    generatedAt = candidate.generatedAt;
  }

  return {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    generatedAt,
    items: candidate.items,
  };
}

/**
 * 合并静态声明与实时安全预检告警，并按 `code` 去重。
 *
 * @param entry - 商店 Prompt 详情条目
 * @returns 合并去重后的安全告警列表
 */
function mergeSafetyWarnings(
  entry: PromptStoreEntryDetail,
): PromptSafetyWarning[] {
  const scanned = scanPromptStoreEntrySafety(entry);
  const byCode = new Map<string, PromptSafetyWarning>();

  for (const warning of entry.safetyWarnings) {
    byCode.set(warning.code, warning);
  }
  for (const warning of scanned) {
    byCode.set(warning.code, warning);
  }

  return Array.from(byCode.values());
}

/**
 * 判断四合一聚合条目是否命中搜索词。
 *
 * @param item - 聚合索引条目
 * @param normalizedQuery - 已小写查询词
 * @returns 是否匹配
 */
function matchesUpstreamQuery(
  item: MarketAggregateItem,
  normalizedQuery: string,
): boolean {
  if (normalizedQuery.length === 0) {
    return true;
  }

  const haystacks = [
    item.id,
    item.name,
    item.description,
    item.upstreamSource,
    ...item.tags,
  ];

  for (const field of haystacks) {
    if (field.toLowerCase().includes(normalizedQuery)) {
      return true;
    }
  }

  return false;
}

/**
 * 将商店变量声明转换为本地 SQLite `Prompt.variables` 结构。
 *
 * @param storeVariables - 商店条目变量声明列表
 * @returns 标准本地 `Variable[]`
 */
function mapStoreVariablesToLocal(
  storeVariables: PromptStoreVariable[],
): Variable[] {
  const result: Variable[] = [];

  for (const item of storeVariables) {
    const mapped: Variable = {
      name: item.name,
      type: item.type ?? "text",
      required: item.required === true,
    };

    if (item.description !== undefined) {
      mapped.label = item.description;
    }
    if (item.defaultValue !== undefined) {
      mapped.defaultValue = item.defaultValue;
    }
    if (item.options !== undefined && item.options.length > 0) {
      mapped.options = [...item.options];
    }

    result.push(mapped);
  }

  return result;
}

/**
 * 将商店条目的推荐模型、画幅、运镜与署名信息拼装为本地 Prompt 备注。
 *
 * @param entry - 商店条目详情
 * @returns 多行结构化备注文本
 */
function buildInstalledPromptNotes(entry: PromptStoreEntryDetail): string {
  const lines: string[] = [
    `Store ID: ${entry.id}@${entry.version}`,
    `Author: ${entry.author.name}`,
    `License: ${entry.license}`,
  ];

  if (entry.recommendedModels.length > 0) {
    lines.push(`Recommended Models: ${entry.recommendedModels.join(", ")}`);
  }
  if (entry.aspectRatio !== undefined) {
    lines.push(`Aspect Ratio: ${entry.aspectRatio}`);
  }
  if (entry.cameraMotion !== undefined) {
    lines.push(`Camera Motion: ${entry.cameraMotion}`);
  }
  if (entry.durationSec !== undefined) {
    lines.push(`Duration: ${entry.durationSec}s`);
  }

  return lines.join("\n");
}

/**
 * 从 `data:image/...;base64,...` 内联字符串解码字节并校验上限与 SHA-256。
 *
 * @param dataUri - 内联图片 Data URI
 * @param expectedSha256 - 期望 64 位 SHA-256
 * @param maxBytes - 允许的最大字节数
 * @param label - 错误上下文标识
 * @returns 校验通过后的原始图片字节
 * @throws {Error} 当 Data URI 非法、体积超限或 SHA-256 不匹配时抛出错误
 */
function decodeVerifiedDataImage(
  dataUri: string,
  expectedSha256: string,
  maxBytes: number,
  label: string,
): Buffer {
  const match = DATA_IMAGE_URI_PATTERN.exec(dataUri.trim());
  if (match === null) {
    throw new Error(`Invalid inline image data URI for ${label}`);
  }

  const buffer = Buffer.from(match[2], "base64");
  if (buffer.byteLength > maxBytes) {
    throw new Error(
      `Inline media exceeds byte limit for ${label}: ${buffer.byteLength} > ${maxBytes}`,
    );
  }

  assertSha256Match(buffer, expectedSha256, label);
  return buffer;
}

/**
 * 将条目中的相对或绝对媒体路径安全解析为前端可直接渲染的预览 URL（`https://` 或可选 `data:image/*`）。
 *
 * 若路径非法、命中不可信代理/私网，或相对路径缺少受控媒体基址，则安全返回 `undefined` 且不抛出未捕获异常。
 *
 * @param rawValue - 原始媒体路径或 URL（如 `prompts/<slug>/media/cover.png`、`https://...` 或 `data:image/...`）
 * @param primaryMediaBaseUrl - 当前生效的首选受控媒体基址（如 `https://market.example.com/v1/media`）
 * @param allowDataImage - 是否允许内联 `data:image/*;base64`
 * @returns 可安全透传给前端渲染的 URL；无法解析或非法时返回 `undefined`
 */
function resolveSafeMediaPreviewUrl(
  rawValue: string | undefined,
  primaryMediaBaseUrl: string | undefined,
  allowDataImage: boolean,
): string | undefined {
  if (rawValue === undefined) {
    return undefined;
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  if (trimmed.startsWith("data:")) {
    if (!allowDataImage) {
      return undefined;
    }

    try {
      return assertSafeMarketUrl(trimmed, {
        allowDataImage: true,
      });
    } catch {
      return undefined;
    }
  }

  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    try {
      return assertSafeRedirectTargetUrl(trimmed);
    } catch {
      return undefined;
    }
  }

  if (primaryMediaBaseUrl === undefined || primaryMediaBaseUrl.trim().length === 0) {
    return undefined;
  }

  try {
    const safeRelative = assertSafeRelativeMediaPath(trimmed);
    const safeBase = assertSafeRedirectTargetUrl(primaryMediaBaseUrl).replace(
      /\/+$/,
      "",
    );
    const encodedRelative = safeRelative
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return assertSafeRedirectTargetUrl(`${safeBase}/${encodedRelative}`);
  } catch {
    return undefined;
  }
}

/**
 * 将商店条目中的封面与样例媒体路径解析为前端可直接展示的安全 URL 投影，不修改原始目录对象。
 *
 * @param entry - 原始商店条目详情
 * @param primaryMediaBaseUrl - 当前生效的首选受控媒体基址
 * @returns 媒体字段已规范化解析的详情副本
 */
function resolveEntryMediaForDisplay(
  entry: PromptStoreEntryDetail,
  primaryMediaBaseUrl: string | undefined,
): PromptStoreEntryDetail {
  const rawCoverCandidate = entry.media.coverDataUri ?? entry.coverUrl ?? entry.media.cover;
  const resolvedCoverUrl = resolveSafeMediaPreviewUrl(
    rawCoverCandidate,
    primaryMediaBaseUrl,
    true,
  );
  const resolvedCoverDataUri = resolveSafeMediaPreviewUrl(
    entry.media.coverDataUri,
    primaryMediaBaseUrl,
    true,
  );

  const resolvedExamples = [];
  for (const example of entry.media.examples ?? []) {
    const resolvedExampleUrl = resolveSafeMediaPreviewUrl(
      example.path,
      primaryMediaBaseUrl,
      false,
    );
    const resolvedPosterUrl = resolveSafeMediaPreviewUrl(
      example.poster,
      primaryMediaBaseUrl,
      false,
    );
    const resolvedDataUri = resolveSafeMediaPreviewUrl(
      example.dataUri,
      primaryMediaBaseUrl,
      true,
    );

    const nextExample = {
      ...example,
      path: resolvedExampleUrl ?? "",
    };
    if (resolvedPosterUrl !== undefined) {
      nextExample.poster = resolvedPosterUrl;
    } else {
      delete nextExample.poster;
    }
    if (resolvedDataUri !== undefined) {
      nextExample.dataUri = resolvedDataUri;
    } else {
      delete nextExample.dataUri;
    }
    resolvedExamples.push(nextExample);
  }

  const nextMedia = {
    ...entry.media,
  };
  if (resolvedCoverDataUri !== undefined) {
    nextMedia.coverDataUri = resolvedCoverDataUri;
  } else {
    delete nextMedia.coverDataUri;
  }
  if (entry.media.cover !== undefined) {
    const resolvedMediaCover = resolveSafeMediaPreviewUrl(
      entry.media.cover,
      primaryMediaBaseUrl,
      false,
    );
    if (resolvedMediaCover !== undefined) {
      nextMedia.cover = resolvedMediaCover;
    } else {
      delete nextMedia.cover;
    }
  }
  if (entry.media.examples !== undefined) {
    nextMedia.examples = resolvedExamples;
  }

  const nextDetail: PromptStoreEntryDetail = {
    ...entry,
    media: nextMedia,
    safetyWarnings: mergeSafetyWarnings(entry),
  };
  if (resolvedCoverUrl !== undefined) {
    nextDetail.coverUrl = resolvedCoverUrl;
  } else {
    delete nextDetail.coverUrl;
  }

  return nextDetail;
}

/**
 * 规范化并校验可选的 Edge Worker 根地址（移除尾部斜杠）。
 *
 * @param rawUrl - 原始 URL 字符串
 * @returns 规范化后的 URL；若为空则返回 `undefined`
 * @throws {Error} 当 URL 非法或命中不可信代理域名时抛出错误
 */
function normalizeOptionalEdgeBaseUrl(
  rawUrl: string | undefined,
): string | undefined {
  if (rawUrl === undefined) {
    return undefined;
  }

  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const validated = assertSafeMarketUrl(trimmed);
  return validated.replace(/\/+$/, "");
}

/**
 * 创建 Prompt Store 与四合一零后端市场共享核心服务（供 Desktop Main IPC 与 CLI 复用）。
 *
 * @param options - 本地 Prompt 仓储、运行时目录及可选网络/时钟注入项
 * @returns 完整的 `PromptStoreService` 实例
 * @throws {Error} 本工厂函数不主动抛出异常；各操作方法在输入非法或校验失败时抛出明确错误
 */
export function createPromptStoreService(
  options: PromptStoreServiceOptions,
): PromptStoreService {
  const resolveCacheDir = (): string => {
    if (options.cacheDir !== undefined) {
      return options.cacheDir;
    }
    return path.join(getCacheDir(), DEFAULT_MARKET_CACHE_SUBDIR);
  };

  const resolveConfigDir = (): string => {
    if (options.configDir !== undefined) {
      return options.configDir;
    }
    return getConfigDir();
  };

  const resolveImagesDir = (): string => {
    if (options.imagesDir !== undefined) {
      return options.imagesDir;
    }
    return getImagesDir();
  };

  const resolveVideosDir = (): string => {
    if (options.videosDir !== undefined) {
      return options.videosDir;
    }
    return getVideosDir();
  };

  const singleFlight = createSingleFlightRunner();
  const inFlightInstalls = new Map<string, Promise<PromptStoreInstallResult>>();
  const getNowMs = options.nowMs ?? (() => Date.now());
  const builtInPromptIndex =
    options.builtInIndex ?? buildBuiltInPromptStoreIndex();
  const builtInAggregateIndex: MarketAggregateIndexDocument =
    options.builtInAggregateIndex ?? {
      schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
      generatedAt: EMPTY_AGGREGATE_GENERATED_AT,
      items: [],
    };

  const getPreferencesPath = (): string => {
    return path.join(resolveConfigDir(), PREFERENCES_FILE_NAME);
  };

  const resolveDefaultStaticDistBaseUrl = (): string | undefined => {
    const rawFallback =
      options.defaultStaticDistRawBaseUrl ??
      MARKET_DEFAULTS.DEFAULT_STATIC_DIST_RAW_BASE_URL;
    if (rawFallback.trim().length === 0) {
      return undefined;
    }
    try {
      return normalizeOptionalEdgeBaseUrl(rawFallback);
    } catch {
      return undefined;
    }
  };

  const getDefaultPreferences = (): MarketMirrorPreferences => {
    let envEdge: string | undefined;
    if (options.defaultEdgeBaseUrl !== undefined) {
      envEdge = options.defaultEdgeBaseUrl;
    } else if (process.env.PROMPTHUB_MARKET_EDGE_URL !== undefined) {
      envEdge = process.env.PROMPTHUB_MARKET_EDGE_URL;
    } else {
      envEdge = MARKET_DEFAULTS.DEFAULT_EDGE_BASE_URL;
    }

    let edgeBaseUrl: string | undefined;

    if (envEdge !== undefined && envEdge.trim().length > 0) {
      try {
        edgeBaseUrl = normalizeOptionalEdgeBaseUrl(envEdge);
      } catch {
        edgeBaseUrl = undefined;
      }
    }

    const prefs: MarketMirrorPreferences = {
      mirrorMode: "auto",
      upstreamAggregationEnabled: true,
    };
    if (edgeBaseUrl !== undefined) {
      prefs.edgeBaseUrl = edgeBaseUrl;
    }
    return prefs;
  };

  const getPreferences = (): MarketMirrorPreferences => {
    const fallback = getDefaultPreferences();
    const prefsPath = getPreferencesPath();

    if (!fs.existsSync(prefsPath)) {
      return fallback;
    }

    try {
      const parsed = JSON.parse(
        fs.readFileSync(prefsPath, "utf8"),
      ) as Partial<MarketMirrorPreferences>;

      let mirrorMode: MarketMirrorMode = fallback.mirrorMode;
      if (
        typeof parsed.mirrorMode === "string" &&
        VALID_MIRROR_MODES.has(parsed.mirrorMode as MarketMirrorMode)
      ) {
        mirrorMode = parsed.mirrorMode as MarketMirrorMode;
      }

      let upstreamAggregationEnabled = fallback.upstreamAggregationEnabled;
      if (typeof parsed.upstreamAggregationEnabled === "boolean") {
        upstreamAggregationEnabled = parsed.upstreamAggregationEnabled;
      }

      const next: MarketMirrorPreferences = {
        mirrorMode,
        upstreamAggregationEnabled,
      };

      if (typeof parsed.edgeBaseUrl === "string") {
        const normalized = normalizeOptionalEdgeBaseUrl(parsed.edgeBaseUrl);
        if (normalized !== undefined) {
          next.edgeBaseUrl = normalized;
        }
      } else if (fallback.edgeBaseUrl !== undefined) {
        next.edgeBaseUrl = fallback.edgeBaseUrl;
      }

      return next;
    } catch {
      return fallback;
    }
  };

  const setPreferences = (
    patch: Partial<MarketMirrorPreferences>,
  ): MarketMirrorPreferences => {
    const current = getPreferences();
    const next: MarketMirrorPreferences = {
      mirrorMode: current.mirrorMode,
      upstreamAggregationEnabled: current.upstreamAggregationEnabled,
    };

    if (current.edgeBaseUrl !== undefined) {
      next.edgeBaseUrl = current.edgeBaseUrl;
    }

    if (patch.mirrorMode !== undefined) {
      if (!VALID_MIRROR_MODES.has(patch.mirrorMode)) {
        throw new Error(`Invalid market mirrorMode: ${String(patch.mirrorMode)}`);
      }
      next.mirrorMode = patch.mirrorMode;
    }

    if (patch.upstreamAggregationEnabled !== undefined) {
      if (typeof patch.upstreamAggregationEnabled !== "boolean") {
        throw new Error("upstreamAggregationEnabled must be a boolean");
      }
      next.upstreamAggregationEnabled = patch.upstreamAggregationEnabled;
    }

    if (Object.prototype.hasOwnProperty.call(patch, "edgeBaseUrl")) {
      const normalized = normalizeOptionalEdgeBaseUrl(patch.edgeBaseUrl);
      if (normalized !== undefined) {
        next.edgeBaseUrl = normalized;
      } else {
        delete next.edgeBaseUrl;
      }
    }

    writeFileAtomically(
      getPreferencesPath(),
      `${JSON.stringify(next, null, 2)}\n`,
    );
    return next;
  };

  const resolvePromptSourceUrls = (
    prefs: MarketMirrorPreferences,
  ): { officialUrl?: string; mirrorUrls: string[] } => {
    if (options.promptSource !== undefined) {
      return {
        officialUrl: options.promptSource.officialUrl,
        mirrorUrls: [...options.promptSource.mirrorUrls],
      };
    }

    if (prefs.edgeBaseUrl !== undefined) {
      const mirrorUrls: string[] = [];
      if (prefs.edgeBaseUrl === MARKET_DEFAULTS.DEFAULT_EDGE_BASE_URL) {
        const staticBase = resolveDefaultStaticDistBaseUrl();
        if (staticBase !== undefined) {
          mirrorUrls.push(`${staticBase}/prompts-index.json`);
        }
      }
      return {
        officialUrl: `${prefs.edgeBaseUrl}/v1/index/prompts`,
        mirrorUrls,
      };
    }

    return {
      officialUrl: undefined,
      mirrorUrls: [],
    };
  };

  const resolveAggregateSourceUrls = (
    prefs: MarketMirrorPreferences,
  ): { officialUrl?: string; mirrorUrls: string[] } => {
    if (!prefs.upstreamAggregationEnabled) {
      return {
        officialUrl: undefined,
        mirrorUrls: [],
      };
    }

    if (options.aggregateSource !== undefined) {
      return {
        officialUrl: options.aggregateSource.officialUrl,
        mirrorUrls: [...options.aggregateSource.mirrorUrls],
      };
    }

    if (prefs.edgeBaseUrl !== undefined) {
      const mirrorUrls: string[] = [];
      if (prefs.edgeBaseUrl === MARKET_DEFAULTS.DEFAULT_EDGE_BASE_URL) {
        const staticBase = resolveDefaultStaticDistBaseUrl();
        if (staticBase !== undefined) {
          mirrorUrls.push(`${staticBase}/aggregate-index.json`);
        }
      }
      return {
        officialUrl: `${prefs.edgeBaseUrl}/v1/index/aggregate`,
        mirrorUrls,
      };
    }

    return {
      officialUrl: undefined,
      mirrorUrls: [],
    };
  };

  const loadPromptCatalog = async (forceRefresh: boolean) => {
    const prefs = getPreferences();
    const urls = resolvePromptSourceUrls(prefs);
    const engine = createStaticMarketEngine<PromptStoreIndexDocument>({
      cacheKey: PROMPT_INDEX_CACHE_KEY,
      cacheDir: resolveCacheDir(),
      loadBuiltinSnapshot: () => builtInPromptIndex,
      parseRemotePayload: parseRemotePromptIndex,
      fetchFn: options.fetchFn,
      nowMs: getNowMs,
      singleFlight,
    });

    return engine.load({
      forceRefresh,
      mirrorMode: prefs.mirrorMode,
      officialUrl: urls.officialUrl,
      mirrorUrls: urls.mirrorUrls,
    });
  };

  const findInstalledPromptMeta = (storeId: string): PromptSummary | null => {
    const metas = options.promptDb.getAllMeta();
    for (const meta of metas) {
      const resolvedId = resolveInstalledPromptStoreId(meta.source);
      if (resolvedId !== null && resolvedId === storeId) {
        return meta;
      }
    }
    return null;
  };

  const listInstalledIds = (): string[] => {
    const ids = new Set<string>();
    const metas = options.promptDb.getAllMeta();

    for (const meta of metas) {
      const resolvedId = resolveInstalledPromptStoreId(meta.source);
      if (resolvedId !== null) {
        ids.add(resolvedId);
      }
    }

    return Array.from(ids).sort((left, right) => left.localeCompare(right));
  };

  const list = async (
    query: PromptStoreListQuery = {},
  ): Promise<PromptStoreListResponse> => {
    const prefs = getPreferences();
    let communityPromise: Promise<{
      items: PromptStoreListResponse["items"];
      failed: boolean;
    }> = Promise.resolve({ items: [], failed: false });
    if (query.trust !== "curated") {
      communityPromise = fetchCommunityPromptSummaries({
        edgeBaseUrl: prefs.edgeBaseUrl,
        fetchFn: options.fetchFn,
      });
    }

    const [loaded, communityResult] = await Promise.all([
      loadPromptCatalog(query.forceRefresh === true),
      communityPromise,
    ]);

    let popularityCounts: Record<string, number> = {};
    if (prefs.edgeBaseUrl !== undefined) {
      try {
        popularityCounts = await fetchMarketPopularityStats({
          edgeBaseUrl: prefs.edgeBaseUrl,
          domain: "prompt",
          cacheDir: resolveCacheDir(),
          forceRefresh: query.forceRefresh === true,
          fetchFn: options.fetchFn,
          nowMs: getNowMs,
          singleFlight,
        });
      } catch {
        popularityCounts = {};
      }
    }

    const preferMirrorMedia =
      loaded.status.mirrorUsed || prefs.mirrorMode === "mirror";
    const primaryMediaBaseUrl = resolveMediaBaseUrls(
      prefs,
      preferMirrorMedia,
    )[0];

    const allSummaries = [];
    const seenIds = new Set<string>();
    const tagSet = new Set<string>();

    for (const entry of loaded.data.items) {
      for (const tag of entry.tags) {
        tagSet.add(tag);
      }
      const rawCoverCandidate =
        entry.media.coverDataUri ?? entry.coverUrl ?? entry.media.cover;
      const resolvedCoverUrl = resolveSafeMediaPreviewUrl(
        rawCoverCandidate,
        primaryMediaBaseUrl,
        true,
      );
      const summary = toPromptStoreSummary(
        entry,
        popularityCounts[entry.id],
        resolvedCoverUrl,
      );
      seenIds.add(summary.id);
      allSummaries.push(summary);
    }

    for (const communityItem of communityResult.items) {
      if (seenIds.has(communityItem.id)) {
        continue;
      }
      seenIds.add(communityItem.id);
      for (const tag of communityItem.tags) {
        tagSet.add(tag);
      }
      allSummaries.push(communityItem);
    }

    const normalizedQuery = (query.query ?? "").trim().toLowerCase();
    const normalizedTag = (query.tag ?? "").trim().toLowerCase();
    const summaries = [];

    for (const entry of allSummaries) {
      if (
        query.promptType !== undefined &&
        query.promptType !== "all" &&
        entry.promptType !== query.promptType
      ) {
        continue;
      }

      if (
        query.trust !== undefined &&
        query.trust !== "all" &&
        entry.trust !== query.trust
      ) {
        continue;
      }

      if (normalizedTag.length > 0) {
        const hasTag = entry.tags.some(
          (candidate) => candidate.toLowerCase() === normalizedTag,
        );
        if (!hasTag) {
          continue;
        }
      }

      if (!matchesPromptSummarySearch(entry, normalizedQuery)) {
        continue;
      }

      summaries.push(entry);
    }

    return {
      items: summaries,
      installedIds: listInstalledIds(),
      availableTags: Array.from(tagSet).sort((left, right) =>
        left.localeCompare(right),
      ),
      status: loaded.status,
    };
  };

  const findRawEntryWithSafety = async (
    safeId: string,
  ): Promise<{ entry: PromptStoreEntryDetail; mirrorUsed: boolean } | null> => {
    const communityShareId = extractCommunityPromptShareId(safeId);
    if (communityShareId !== null) {
      const prefs = getPreferences();
      const communityDetail = await fetchCommunityPromptDetail({
        edgeBaseUrl: prefs.edgeBaseUrl,
        shareId: communityShareId,
        fetchFn: options.fetchFn,
      });
      if (communityDetail === null) {
        return null;
      }
      return {
        entry: communityDetail,
        mirrorUsed: false,
      };
    }

    const loaded = await loadPromptCatalog(false);
    const found = loaded.data.items.find((entry) => entry.id === safeId);

    if (found === undefined) {
      return null;
    }

    return {
      entry: {
        ...found,
        safetyWarnings: mergeSafetyWarnings(found),
      },
      mirrorUsed: loaded.status.mirrorUsed,
    };
  };

  const getDetail = async (
    id: string,
  ): Promise<PromptStoreEntryDetail | null> => {
    const safeId = assertValidMarketSlug(id);
    const found = await findRawEntryWithSafety(safeId);

    if (found === null) {
      return null;
    }

    const prefs = getPreferences();
    const preferMirrorMedia =
      found.mirrorUsed || prefs.mirrorMode === "mirror";
    const primaryMediaBaseUrl = resolveMediaBaseUrls(
      prefs,
      preferMirrorMedia,
    )[0];
    return resolveEntryMediaForDisplay(found.entry, primaryMediaBaseUrl);
  };

  const resolveMediaBaseUrls = (
    prefs: MarketMirrorPreferences,
    preferMirror = false,
  ): string[] => {
    const bases: string[] = [];

    if (options.mediaBaseUrls !== undefined) {
      for (const base of options.mediaBaseUrls) {
        bases.push(base);
      }
    }

    if (prefs.edgeBaseUrl !== undefined) {
      const edgeMediaBase = `${prefs.edgeBaseUrl}/v1/media`;
      let staticMediaBase: string | undefined;
      if (prefs.edgeBaseUrl === MARKET_DEFAULTS.DEFAULT_EDGE_BASE_URL) {
        const staticBase = resolveDefaultStaticDistBaseUrl();
        if (staticBase !== undefined) {
          staticMediaBase = `${staticBase}/media`;
        }
      }

      if (preferMirror && staticMediaBase !== undefined) {
        bases.push(staticMediaBase, edgeMediaBase);
      } else {
        bases.push(edgeMediaBase);
        if (staticMediaBase !== undefined) {
          bases.push(staticMediaBase);
        }
      }
    }

    return bases;
  };

  const materializeMediaAsset = async (params: {
    dataUri?: string;
    relativePath?: string;
    expectedSha256: string;
    maxBytes: number;
    label: string;
    prefs: MarketMirrorPreferences;
  }): Promise<Buffer> => {
    const normalizedSha = assertValidSha256Hex(
      params.expectedSha256,
      params.label,
    );

    if (params.dataUri !== undefined && params.dataUri.trim().length > 0) {
      return decodeVerifiedDataImage(
        params.dataUri,
        normalizedSha,
        params.maxBytes,
        params.label,
      );
    }

    if (
      params.relativePath === undefined ||
      params.relativePath.trim().length === 0
    ) {
      throw new Error(`Missing media source path for ${params.label}`);
    }

    const candidates = resolvePromptMediaCandidateUrls(
      params.relativePath,
      resolveMediaBaseUrls(params.prefs),
    );
    if (candidates.length === 0) {
      throw new Error(
        `No media base URL configured to download ${params.relativePath}`,
      );
    }

    const [officialUrl, ...mirrorUrls] = candidates;
    const downloaded = await downloadVerifiedAsset({
      officialUrl,
      mirrorUrls,
      mirrorMode: params.prefs.mirrorMode,
      maxBytes: params.maxBytes,
      expectedSha256: normalizedSha,
      assetLabel: params.label,
      fetchFn: options.fetchFn,
    });

    return downloaded.buffer;
  };

  const executeInstall = async (
    safeId: string,
    request: PromptStoreInstallRequest,
  ): Promise<PromptStoreInstallResult> => {
    const found = await findRawEntryWithSafety(safeId);

    if (found === null) {
      throw new Error(`Prompt store entry not found: ${safeId}`);
    }

    const detail = found.entry;

    const blockedWarning = detail.safetyWarnings.find(
      (warning) => warning.severity === "blocked",
    );
    if (blockedWarning !== undefined) {
      throw new Error(
        `Prompt store entry blocked by safety check (${blockedWarning.code}): ${blockedWarning.message}`,
      );
    }

    const sourceRef = buildPromptStoreSourceRef(detail.id, detail.version);
    const parsedDetailVersion = Number.parseInt(detail.version, 10);
    const communityImportedVersion =
      Number.isInteger(parsedDetailVersion) && parsedDetailVersion >= 1
        ? parsedDetailVersion
        : 1;
    const existingMeta = findInstalledPromptMeta(detail.id);
    if (existingMeta !== null) {
      const existingPrompt = options.promptDb.getById(existingMeta.id);
      if (existingPrompt !== null) {
        return {
          prompt: existingPrompt,
          alreadyInstalled: true,
          sourceRef: existingPrompt.source ?? sourceRef,
          copiedImages: [...(existingPrompt.images ?? [])],
          copiedVideos: [...(existingPrompt.videos ?? [])],
        };
      }
    }

    const prefs = getPreferences();
    const imagesDir = resolveImagesDir();
    const videosDir = resolveVideosDir();
    const copiedImages: string[] = [];
    const copiedVideos: string[] = [];
    const stagedFiles: Array<{ tempPath: string; finalPath: string }> = [];
    const newlyCommittedPaths: string[] = [];

    try {
      if (
        detail.media.cover !== undefined &&
        detail.media.coverSha256 !== undefined
      ) {
        let coverMaxBytes: number = MARKET_DEFAULTS.MAX_IMAGE_BYTES;
        if (detail.promptType === "video") {
          coverMaxBytes = MARKET_DEFAULTS.MAX_VIDEO_COVER_BYTES;
        }

        const coverBytes = await materializeMediaAsset({
          dataUri: detail.media.coverDataUri,
          relativePath: detail.media.cover,
          expectedSha256: detail.media.coverSha256,
          maxBytes: coverMaxBytes,
          label: `${detail.id}:cover`,
          prefs,
        });

        const coverExt = resolvePromptMediaExtension(detail.media.cover, ".png");
        const coverFileName = `store-${detail.id}-cover${coverExt}`;
        stagedFiles.push(
          stageVerifiedMediaTempFile(imagesDir, coverFileName, coverBytes),
        );
        copiedImages.push(coverFileName);
      }

      const examples = detail.media.examples ?? [];
      for (let index = 0; index < examples.length; index += 1) {
        const example = examples[index];
        const slotNumber = String(index + 1).padStart(2, "0");

        if (example.kind === "image") {
          const exampleBytes = await materializeMediaAsset({
            dataUri: example.dataUri,
            relativePath: example.path,
            expectedSha256: example.sha256,
            maxBytes: MARKET_DEFAULTS.MAX_IMAGE_BYTES,
            label: `${detail.id}:example-${slotNumber}`,
            prefs,
          });
          const ext = resolvePromptMediaExtension(example.path, ".png");
          const fileName = `store-${detail.id}-example-${slotNumber}${ext}`;
          stagedFiles.push(
            stageVerifiedMediaTempFile(imagesDir, fileName, exampleBytes),
          );
          copiedImages.push(fileName);
        } else {
          const videoBytes = await materializeMediaAsset({
            dataUri: example.dataUri,
            relativePath: example.path,
            expectedSha256: example.sha256,
            maxBytes: MARKET_DEFAULTS.MAX_VIDEO_PREVIEW_BYTES,
            label: `${detail.id}:video-${slotNumber}`,
            prefs,
          });
          const ext = resolvePromptMediaExtension(example.path, ".mp4");
          const fileName = `store-${detail.id}-video-${slotNumber}${ext}`;
          stagedFiles.push(
            stageVerifiedMediaTempFile(videosDir, fileName, videoBytes),
          );
          copiedVideos.push(fileName);
        }
      }

      // 全部媒体 SHA-256 校验通过后，再将本次专属临时文件原子切换至最终路径。
      for (const staged of stagedFiles) {
        const existedBefore = fs.existsSync(staged.finalPath);
        fs.renameSync(staged.tempPath, staged.finalPath);
        if (!existedBefore) {
          newlyCommittedPaths.push(staged.finalPath);
        }
      }

      const useEnglishTitle = request.locale === "en";
      let title = detail.title.zh;
      let description = detail.description.zh;
      if (useEnglishTitle) {
        title = detail.title.en;
        description = detail.description.en;
      }

      const createDto: CreatePromptDTO = {
        title,
        description,
        promptType: detail.promptType,
        systemPrompt: detail.systemPrompt.zh,
        systemPromptEn: detail.systemPrompt.en,
        userPrompt: detail.userPrompt.zh,
        userPromptEn: detail.userPrompt.en,
        variables: mapStoreVariablesToLocal(detail.variables),
        tags: [...detail.tags],
        folderId: request.folderId ?? null,
        images: copiedImages,
        videos: copiedVideos,
        source: sourceRef,
        notes: buildInstalledPromptNotes(detail),
      };

      const createdPrompt = options.promptDb.create(createDto);

      if (detail.communityShareId !== undefined) {
        options.onCommunityPromptInstalled?.({
          shareId: detail.communityShareId,
          assetId: createdPrompt.id,
          importedVersion: communityImportedVersion,
        });
      }

      if (prefs.edgeBaseUrl !== undefined) {
        if (detail.communityShareId !== undefined) {
          let deviceHash = "";
          if (options.resolveCommunityDeviceHash !== undefined) {
            deviceHash = options.resolveCommunityDeviceHash();
          } else {
            deviceHash = crypto
              .createHash("sha256")
              .update(crypto.randomUUID())
              .digest("hex");
          }
          void reportCommunityPromptUseBestEffort({
            edgeBaseUrl: prefs.edgeBaseUrl,
            shareId: detail.communityShareId,
            deviceHash,
            fetchFn: options.fetchFn,
          });
        } else {
          void reportMarketInstallEvent({
            edgeBaseUrl: prefs.edgeBaseUrl,
            domain: "prompt",
            marketId: detail.id,
            fetchFn: options.fetchFn,
          });
        }
      }

      return {
        prompt: createdPrompt,
        alreadyInstalled: false,
        sourceRef,
        copiedImages,
        copiedVideos,
      };
    } catch (error) {
      for (const staged of stagedFiles) {
        try {
          if (fs.existsSync(staged.tempPath)) {
            fs.unlinkSync(staged.tempPath);
          }
        } catch {
          // 清理临时文件失败不覆盖原始根因异常
        }
      }
      for (const committedPath of newlyCommittedPaths) {
        try {
          if (fs.existsSync(committedPath)) {
            fs.unlinkSync(committedPath);
          }
        } catch {
          // 清理本次新建文件失败不覆盖原始根因异常
        }
      }
      throw error;
    }
  };

  const install = async (
    request: PromptStoreInstallRequest,
  ): Promise<PromptStoreInstallResult> => {
    const safeId = assertValidMarketSlug(request.id);
    const existingFlight = inFlightInstalls.get(safeId);
    if (existingFlight !== undefined) {
      return existingFlight;
    }

    const flight = Promise.resolve()
      .then(() => executeInstall(safeId, request))
      .finally(() => {
        inFlightInstalls.delete(safeId);
      });

    inFlightInstalls.set(safeId, flight);
    return flight;
  };

  const listUpstream = async (
    query: MarketUpstreamQuery = {},
  ): Promise<MarketUpstreamListResponse> => {
    const prefs = getPreferences();
    const urls = resolveAggregateSourceUrls(prefs);
    const engine = createStaticMarketEngine<MarketAggregateIndexDocument>({
      cacheKey: AGGREGATE_INDEX_CACHE_KEY,
      cacheDir: resolveCacheDir(),
      loadBuiltinSnapshot: () => builtInAggregateIndex,
      parseRemotePayload: parseRemoteAggregateIndex,
      fetchFn: options.fetchFn,
      nowMs: getNowMs,
      singleFlight,
    });

    const loaded = await engine.load({
      forceRefresh: query.forceRefresh === true,
      mirrorMode: prefs.mirrorMode,
      officialUrl: urls.officialUrl,
      mirrorUrls: urls.mirrorUrls,
    });

    const normalizedQuery = (query.query ?? "").trim().toLowerCase();
    const filtered: MarketAggregateItem[] = [];

    for (const item of loaded.data.items) {
      if (
        query.domain !== undefined &&
        query.domain !== "all" &&
        item.domain !== query.domain
      ) {
        continue;
      }

      if (
        query.trust !== undefined &&
        query.trust !== "all" &&
        item.trust !== query.trust
      ) {
        continue;
      }

      if (!matchesUpstreamQuery(item, normalizedQuery)) {
        continue;
      }

      filtered.push(item);
    }

    return {
      items: filtered,
      status: loaded.status,
    };
  };

  return {
    list,
    getDetail,
    install,
    listInstalledIds,
    getPreferences,
    setPreferences,
    listUpstream,
  };
}
