import type { Prompt, PromptType, VariableType } from "./prompt";

/** 四合一零后端市场涵盖的资源领域。 */
export type MarketDomain = "prompt" | "skill" | "mcp" | "plugin";

/** 市场条目信任分级（UI 与 CLI 必须显著区分）。 */
export type MarketTrustLevel = "curated" | "upstream" | "unreviewed";

/** 市场静态镜像路由模式。 */
export type MarketMirrorMode = "auto" | "official" | "mirror";

/** 市场数据来源层级（诚实反映实际命中来源）。 */
export type MarketSourceLayer = "l0" | "cache" | "official" | "mirror";

/** 安全预检告警严重级别。 */
export type MarketSafetySeverity = "info" | "warning" | "blocked";

/** 信任分级对应的公开展示标签常量。 */
export const MARKET_TRUST_LABELS: Record<MarketTrustLevel, string> = {
  curated: "Official Curated",
  upstream: "Upstream Registry",
  unreviewed: "Community Unreviewed",
};

/** 市场默认缓存与竞速参数常量。 */
export const MARKET_DEFAULTS = {
  CATALOG_TTL_MS: 10 * 60 * 1000,
  STATS_TTL_MS: 60 * 60 * 1000,
  OFFICIAL_GRACE_MS: 5_000,
  REQUEST_TIMEOUT_MS: 12_000,
  MAX_IMAGE_BYTES: 2 * 1024 * 1024,
  MAX_VIDEO_COVER_BYTES: 1 * 1024 * 1024,
  MAX_VIDEO_PREVIEW_BYTES: 8 * 1024 * 1024,
  PROMPT_STORE_SCHEMA_VERSION: 1,
  PROMPT_STORE_SOURCE_PREFIX: "prompthub-store:",
  DEFAULT_EDGE_BASE_URL: "https://prompthub-market-edge.legeling.workers.dev",
  DEFAULT_STATIC_DIST_RAW_BASE_URL:
    "https://raw.githubusercontent.com/legeling/prompthub-market/dist",
} as const;

/** 中英双语文案结构。 */
export interface LocalizedText {
  zh: string;
  en: string;
}

/** 市场镜像与聚合偏好设置（跨 Prompt / Skill / MCP / Plugin 共用）。 */
export interface MarketMirrorPreferences {
  mirrorMode: MarketMirrorMode;
  edgeBaseUrl?: string;
  upstreamAggregationEnabled: boolean;
}

/** 单个市场远程源描述符。 */
export interface MarketSourceDescriptor {
  id: string;
  domain: MarketDomain;
  trust: MarketTrustLevel;
  officialUrl: string;
  mirrorUrls: string[];
  officialLabel: string;
}

/** 市场拉取状态与诚实降级说明。 */
export interface MarketFetchStatus {
  sourceLayer: MarketSourceLayer;
  fetchedAt: string;
  stale: boolean;
  mirrorUsed: boolean;
  warning?: string;
}

/** 市场条目安全预检结果项。 */
export interface PromptSafetyWarning {
  code: string;
  severity: MarketSafetySeverity;
  message: string;
}

/** 商店 Prompt 变量声明（可直接映射到 Desktop Fill & Copy 表单）。 */
export interface PromptStoreVariable {
  name: string;
  defaultValue?: string;
  description?: string;
  type?: VariableType;
  options?: string[];
  required?: boolean;
}

/** 商店多模态样例媒体条目（必须携带精确 SHA-256）。 */
export interface PromptStoreMediaExample {
  kind: "image" | "video";
  path: string;
  sha256: string;
  poster?: string;
  posterSha256?: string;
  durationSec?: number;
  caption?: string;
  mimeType?: string;
  dataUri?: string;
}

/** 商店 Prompt 媒体预览结构。 */
export interface PromptStoreMedia {
  cover?: string;
  coverSha256?: string;
  coverDataUri?: string;
  examples?: PromptStoreMediaExample[];
}

/** 商店条目作者信息。 */
export interface PromptStoreAuthor {
  name: string;
  url?: string;
}

/** 商店列表页轻量投影（不含长正文，供列表秒开渲染）。 */
export interface PromptStoreEntrySummary {
  schemaVersion: 1;
  id: string;
  version: string;
  promptType: PromptType;
  title: LocalizedText;
  description: LocalizedText;
  tags: string[];
  variableCount: number;
  recommendedModels: string[];
  aspectRatio?: string;
  cameraMotion?: string;
  durationSec?: number;
  coverUrl?: string;
  coverSha256?: string;
  author: PromptStoreAuthor;
  license: string;
  trust: MarketTrustLevel;
  installCount?: number;
  /** 若条目来自社区免登录直传分享，记录其 12 位 `shareId` 供点赞、举报与详情按需拉取。 */
  communityShareId?: string;
  /** 社区点赞计数（仅社区直传条目提供）。 */
  likeCount?: number;
  /** 社区条目分享页面链接。 */
  shareUrl?: string;
}

/** 商店详情页完整载荷（支持免收藏直接走 Fill & Copy 试用）。 */
export interface PromptStoreEntryDetail extends PromptStoreEntrySummary {
  systemPrompt: LocalizedText;
  userPrompt: LocalizedText;
  variables: PromptStoreVariable[];
  media: PromptStoreMedia;
  safetyWarnings: PromptSafetyWarning[];
}

/** 静态注册表产出的 Prompt 索引文件格式（`dist/prompts-index.json`）。 */
export interface PromptStoreIndexDocument {
  schemaVersion: 1;
  generatedAt: string;
  version: string;
  items: PromptStoreEntryDetail[];
}

/** Prompt 商店检索查询入参。 */
export interface PromptStoreListQuery {
  promptType?: "all" | PromptType;
  trust?: "all" | MarketTrustLevel;
  tag?: string;
  query?: string;
  forceRefresh?: boolean;
}

/** Prompt 商店检索返回体。 */
export interface PromptStoreListResponse {
  items: PromptStoreEntrySummary[];
  installedIds: string[];
  availableTags: string[];
  status: MarketFetchStatus;
}

/** Prompt 商店一键收藏入库请求。 */
export interface PromptStoreInstallRequest {
  id: string;
  locale?: "zh" | "en";
  folderId?: string | null;
}

/** Prompt 商店一键收藏入库返回结果（幂等重复收藏返回 `alreadyInstalled: true`）。 */
export interface PromptStoreInstallResult {
  prompt: Prompt;
  alreadyInstalled: boolean;
  sourceRef: string;
  copiedImages: string[];
  copiedVideos: string[];
}

/** 四合一市场上游聚合统一列表项。 */
export interface MarketAggregateItem {
  id: string;
  domain: MarketDomain;
  name: string;
  description: string;
  trust: MarketTrustLevel;
  upstreamSource: string;
  homepageUrl?: string;
  manifestUrl?: string;
  tags: string[];
  updatedAt?: string;
  installCount?: number;
}

/** 四合一市场上游聚合索引文档（`dist/aggregate-index.json`）。 */
export interface MarketAggregateIndexDocument {
  schemaVersion: 1;
  generatedAt: string;
  items: MarketAggregateItem[];
}

/** 四合一市场上游聚合查询参数。 */
export interface MarketUpstreamQuery {
  domain?: "all" | MarketDomain;
  trust?: "all" | MarketTrustLevel;
  query?: string;
  forceRefresh?: boolean;
}

/** 四合一市场上游聚合查询结果。 */
export interface MarketUpstreamListResponse {
  items: MarketAggregateItem[];
  status: MarketFetchStatus;
}

/** 匿名安装热度统计返回映射。 */
export interface MarketPopularityResponse {
  domain: MarketDomain;
  updatedAt: string;
  counts: Record<string, number>;
}
