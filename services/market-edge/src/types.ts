/** 极简 Cloudflare R2 Object 读取接口（避免强绑定全局运行时类型）。 */
export interface R2ObjectBodyLike {
  etag?: string;
  httpMetadata?: {
    contentType?: string;
  };
  arrayBuffer: () => Promise<ArrayBuffer>;
  text: () => Promise<string>;
}

/** 极简 Cloudflare R2 Bucket 接口。 */
export interface R2BucketLike {
  get: (key: string) => Promise<R2ObjectBodyLike | null>;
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

/** 市场边缘 Worker 绑定环境变量。 */
export interface MarketEdgeEnv {
  MARKET_BUCKET?: R2BucketLike;
  MARKET_STATS_KV?: KVNamespaceLike;
  GITHUB_DIST_RAW_BASE_URL?: string;
  RATE_LIMIT_MAX_PER_MINUTE?: string;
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
