/** 极简 Cloudflare R2 Object 读取接口（避免强绑定全局运行时类型）。 */
export interface R2ObjectBodyLike {
  etag?: string;
  httpMetadata?: {
    contentType?: string;
  };
  arrayBuffer: () => Promise<ArrayBuffer>;
  text: () => Promise<string>;
}

/** 极简 Cloudflare R2 写入附加选项。 */
export interface R2PutOptionsLike {
  httpMetadata?: {
    contentType?: string;
    cacheControl?: string;
  };
}

/** 极简 Cloudflare R2 Bucket 接口（支持只读和可选读写能力）。 */
export interface R2BucketLike {
  get: (key: string) => Promise<R2ObjectBodyLike | null>;
  put?: (
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    options?: R2PutOptionsLike,
  ) => Promise<unknown>;
  delete?: (keys: string | string[]) => Promise<void>;
}

/** 极简 Cloudflare KV Namespace 接口。 */
export interface KVNamespaceLike {
  get: (key: string) => Promise<string | null>;
  put: (
    key: string,
    value: string,
    options?: {
      expirationTtl?: number;
    },
  ) => Promise<void>;
}

/** 极简 Cloudflare D1 查询结果结构。 */
export interface D1ResultLike<T = Record<string, unknown>> {
  results?: T[];
  success?: boolean;
  meta?: {
    changes?: number;
  };
}

/** 极简 Cloudflare D1 预编译语句接口。 */
export interface D1PreparedStatementLike {
  bind: (...values: unknown[]) => D1PreparedStatementLike;
  first: <T = Record<string, unknown>>(column?: string) => Promise<T | null>;
  all: <T = Record<string, unknown>>() => Promise<D1ResultLike<T>>;
  run: () => Promise<D1ResultLike>;
}

/** 极简 Cloudflare D1 数据库绑定接口。 */
export interface D1DatabaseLike {
  prepare: (query: string) => D1PreparedStatementLike;
  exec?: (query: string) => Promise<unknown>;
}

/** 市场边缘 Worker 绑定环境变量。 */
export interface MarketEdgeEnv {
  MARKET_BUCKET?: R2BucketLike;
  MARKET_STATS_KV?: KVNamespaceLike;
  SHARES_DB?: D1DatabaseLike;
  GITHUB_DIST_RAW_BASE_URL?: string;
  RATE_LIMIT_MAX_PER_MINUTE?: string;
  SHARE_ADMIN_TOKEN?: string;
  SHARE_PUBLIC_BASE_URL?: string;
  SHARE_RATE_LIMIT_PUBLISH_PER_HOUR?: string;
  SHARE_RATE_LIMIT_INTERACTION_PER_HOUR?: string;
}

/** 市场边缘 Worker 支持的公开静态目录标识。 */
export type MarketEdgeCatalogName =
  | "prompts"
  | "skills"
  | "mcps"
  | "plugins"
  | "aggregate";

/** 匿名安装统计允许上报的领域白名单。 */
export type MarketEdgeDomain = "prompt" | "skill" | "mcp" | "plugin";

/** 社区免登录直传分享支持的资产类型（含 Skill 与 Plugin 双模式发布）。 */
export type CommunityShareEdgeKind =
  | "prompt"
  | "rule"
  | "mcp"
  | "skill"
  | "plugin";

/** 社区包分享类型（Skill / Plugin）。 */
export type CommunitySharePackageKind = "skill" | "plugin";

/** 社区分享可见性枚举。 */
export type CommunityShareEdgeVisibility = "public" | "unlisted";

/** 社区分享存储在 R2 的图片元数据。 */
export interface CommunityShareStoredMedia {
  filename: string;
  objectKey: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  sha256: string;
  sizeBytes: number;
  caption?: string;
}

/** D1 `community_shares` 表记录行。 */
export interface CommunityShareDbRow {
  id: string;
  kind: CommunityShareEdgeKind;
  title: string;
  description: string;
  author: string;
  license: string;
  tags_json: string;
  payload_json: string;
  media_json: string;
  visibility: CommunityShareEdgeVisibility;
  token_hash: string;
  version: number;
  uses: number;
  likes: number;
  created_at: number;
  updated_at: number;
}
