import type { MarketTrustLevel, PromptStoreVariable } from "./market";
import type { PromptType } from "./prompt";

/** 轨道 B（直传短链分享）支持的资产类型。 */
export const COMMUNITY_SHARE_KINDS = ["prompt", "rule", "mcp"] as const;

/** 轨道 B 资产类型联合。 */
export type CommunityShareKind = (typeof COMMUNITY_SHARE_KINDS)[number];

/** 轨道 A（GitHub 托管包投稿/自动发现）支持的资产类型。 */
export const COMMUNITY_PACKAGE_SHARE_KINDS = ["skill", "plugin"] as const;

/** 轨道 A 资产类型联合。 */
export type CommunityPackageShareKind =
  (typeof COMMUNITY_PACKAGE_SHARE_KINDS)[number];

/** 社区分享可见性（公开入目录或仅持链接可访）。 */
export type CommunityShareVisibility = "public" | "unlisted";

/** 社区分享支持的开源/知识共享协议。 */
export const COMMUNITY_SHARE_LICENSES = [
  "CC0-1.0",
  "CC-BY-4.0",
  "MIT",
  "Apache-2.0",
] as const;

/** 社区分享协议类型。 */
export type CommunityShareLicense = (typeof COMMUNITY_SHARE_LICENSES)[number];

/** 社区目录排序模式。 */
export type CommunityShareSort = "top" | "hot" | "liked" | "new";

/** 社区分享支持的样例图片 MIME 类型。 */
export type CommunityShareImageMimeType =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif";

/** 社区分享安全扫描严重级别。 */
export type CommunityShareScanSeverity = "warning" | "error";

/** 社区分享 12 位 base32 短 ID 正则。 */
export const COMMUNITY_SHARE_ID_PATTERN = /^[a-z2-7]{12}$/;

/** 社区分享全局体量与频控限制常量。 */
export const COMMUNITY_SHARE_LIMITS = {
  SHARE_ID_LENGTH: 12,
  MAX_TEXT_BYTES: 100 * 1024,
  MAX_IMAGE_BYTES: 2 * 1024 * 1024,
  MAX_IMAGE_COUNT: 4,
  MAX_TITLE_LENGTH: 120,
  MAX_DESCRIPTION_LENGTH: 500,
  MAX_AUTHOR_LENGTH: 60,
  MAX_TAGS: 12,
  MAX_TAG_LENGTH: 32,
  RATE_LIMIT_PUBLISH_PER_HOUR: 20,
  RATE_LIMIT_INTERACTION_PER_HOUR: 60,
} as const;

/** GitHub Topic 自动发现对应标签。 */
export const COMMUNITY_SHARE_GITHUB_TOPICS: Record<
  CommunityPackageShareKind,
  string
> = {
  skill: "prompthub-skill",
  plugin: "prompthub-plugin",
};

/** 社区精选投稿仓库标识与入口链接。 */
export const COMMUNITY_MARKET_REPOSITORY = "legeling/prompthub-market";

/** 社区分享安全扫描单条问题。 */
export interface CommunityShareScanIssue {
  code: string;
  severity: CommunityShareScanSeverity;
  field?: string;
  message: string;
  suggestion?: string;
}

/** MCP 分享脱敏后生成的待填写参数规范。 */
export interface CommunityShareMcpInputSpec {
  key: string;
  target: "env" | "header";
  placeholder: string;
  description?: string;
  required: boolean;
  sensitive: boolean;
}

/** MCP 分享脱敏对照项（供前端预览向用户透明展示）。 */
export interface CommunityShareMcpRedaction {
  target: "env" | "header" | "arg" | "url";
  key: string;
  reason: string;
  placeholder: string;
}

/** 本地待上传样例图片草稿（仅内存/IPC 传输）。 */
export interface CommunityShareMediaDraft {
  filename: string;
  mimeType: CommunityShareImageMimeType;
  base64Data: string;
  sizeBytes: number;
  sha256?: string;
  caption?: string;
}

/** 远端已存储样例图片描述符。 */
export interface CommunityShareMediaRemote {
  filename: string;
  mimeType: CommunityShareImageMimeType;
  sha256: string;
  sizeBytes: number;
  url: string;
  caption?: string;
}

/** Prompt 社区分享载荷。 */
export interface CommunitySharePromptPayload {
  kind: "prompt";
  promptType: PromptType;
  content: string;
  systemPrompt?: string;
  variables?: PromptStoreVariable[];
  tags: string[];
  models?: string[];
  aspectRatio?: string;
}

/** Rules 社区分享载荷。 */
export interface CommunityShareRulePayload {
  kind: "rule";
  content: string;
  targetFormat?: string;
  fileName?: string;
  tags: string[];
}

/** MCP 社区分享脱敏载荷（严禁包含任何真实密钥值）。 */
export interface CommunityShareMcpPayload {
  kind: "mcp";
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  url?: string;
  envPlaceholders?: Record<string, string>;
  headerPlaceholders?: Record<string, string>;
  inputSpecs: CommunityShareMcpInputSpec[];
  tags: string[];
}

/** 轨道 B 社区分享联合载荷。 */
export type CommunitySharePayload =
  | CommunitySharePromptPayload
  | CommunityShareRulePayload
  | CommunityShareMcpPayload;

/**
 * 暴露给渲染进程的本地已分享记录视图。
 * 严格不包含明文管理 Token，Token 仅由主进程私有 `0600` 文件持有。
 */
export interface CommunityShareLocalRecord {
  shareId: string;
  kind: CommunityShareKind;
  assetId: string;
  version: number;
  visibility: CommunityShareVisibility;
  title: string;
  author: string;
  license: CommunityShareLicense;
  shareUrl: string;
  deepLinkUrl: string;
  serviceOrigin?: string;
  contentDigest: string;
  /** 最近一次发布/更新时本地原始资产的脱敏摘要基线（用于精准检测本地修改漂移）。 */
  sourceDigest?: string;
  /** 本地资产自上次发布/同步后是否存在未同步修改（由主进程动态计算，不落盘）。 */
  hasPendingChanges?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 本地已从社区深链/目录导入的来源溯源记录。 */
export interface CommunityShareImportedSourceRecord {
  shareId: string;
  kind: CommunityShareKind;
  assetId: string;
  importedVersion: number;
  importedAt: string;
}

/** 准备社区分享脱敏预览请求。 */
export interface PrepareCommunityShareRequest {
  kind: CommunityShareKind;
  assetId: string;
  title?: string;
  description?: string;
  author?: string;
  license?: CommunityShareLicense;
  visibility?: CommunityShareVisibility;
  tags?: string[];
  includeMedia?: boolean;
}

/** 社区分享脱敏预览与安全扫描结果。 */
export interface PreparedCommunitySharePreview {
  kind: CommunityShareKind;
  assetId: string;
  title: string;
  description: string;
  author: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
  payload: CommunitySharePayload;
  media: CommunityShareMediaDraft[];
  redactions: CommunityShareMcpRedaction[];
  issues: CommunityShareScanIssue[];
  blocked: boolean;
  blockingReasons: string[];
  textBytes: number;
  contentDigest: string;
  /** 当前环境是否已配置社区分享边缘服务地址（未配置时前端直接进入离线兜底模式）。 */
  serviceConfigured?: boolean;
  existingShare?: CommunityShareLocalRecord;
}

/** 发布新社区分享请求。 */
export interface PublishCommunityShareRequest {
  kind: CommunityShareKind;
  assetId: string;
  title?: string;
  description?: string;
  author?: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
  tags?: string[];
  includeMedia?: boolean;
}

/** 更新已有社区分享版本请求（管理 Token 由主进程按 `shareId` 内部查找）。 */
export interface UpdateCommunityShareRequest {
  shareId: string;
  title?: string;
  description?: string;
  author?: string;
  license?: CommunityShareLicense;
  visibility?: CommunityShareVisibility;
  tags?: string[];
  includeMedia?: boolean;
}

/** 发布或更新社区分享成功返回结果。 */
export interface CommunitySharePublishResult {
  record: CommunityShareLocalRecord;
  shareUrl: string;
  deepLinkUrl: string;
  version: number;
  redactions: CommunityShareMcpRedaction[];
}

/** 轨道 A 包级预检单项状态。 */
export type PackageShareCheckStatus = "pass" | "warning" | "error";

/** 轨道 A 包级预检单项结果。 */
export interface PackageShareCheckItem {
  id: string;
  title: string;
  status: PackageShareCheckStatus;
  message: string;
  suggestion?: string;
}

/** 轨道 A 自动识别的 GitHub 仓库信息。 */
export interface PackageShareGitHubInfo {
  repoUrl: string;
  owner: string;
  repo: string;
  branch?: string;
  subpath?: string;
  settingsUrl: string;
}

/** 轨道 A（Skill / Plugin）规范与安全预检结果。 */
export interface PackageShareInspectionResult {
  kind: CommunityPackageShareKind;
  assetId: string;
  name: string;
  description: string;
  fileCount: number;
  totalBytes: number;
  checks: PackageShareCheckItem[];
  blocked: boolean;
  blockingReasons: string[];
  topicTag: string;
  github?: PackageShareGitHubInfo;
  submissionJsonPreview: string;
  prefilledSubmissionUrl: string;
  submissionGuideUrl: string;
}

/** 轨道 A 导出标准投稿包结果。 */
export interface ExportSubmissionBundleResult {
  zipPath: string;
  fileCount: number;
}

/** 远端社区分享拉取预览（用于深链导入确认弹窗）。 */
export interface CommunityShareRemotePreview {
  shareId: string;
  kind: CommunityShareKind;
  version: number;
  title: string;
  description: string;
  author: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
  trust: MarketTrustLevel;
  shareUrl: string;
  deepLinkUrl: string;
  payload: CommunitySharePayload;
  media: CommunityShareMediaRemote[];
  uses: number;
  likes: number;
  createdAt: string;
  updatedAt: string;
  safetyIssues: CommunityShareScanIssue[];
  blocked: boolean;
  existingImport?: {
    assetId: string;
    importedVersion: number;
    hasUpdate: boolean;
  };
}

/** 深链或社区目录导入模式。 */
export type ImportCommunityShareMode = "create" | "update" | "save-as-new";

/** 从社区分享导入到本地资产库请求。 */
export interface ImportCommunityShareRequest {
  kind: CommunityShareKind;
  shareId: string;
  mode?: ImportCommunityShareMode;
  targetAssetId?: string;
  folderId?: string | null;
  ruleTargetId?: string;
  mcpEnvValues?: Record<string, string>;
  mcpHeaderValues?: Record<string, string>;
}

/** 从社区分享导入到本地资产库结果。 */
export interface ImportCommunityShareResult {
  kind: CommunityShareKind;
  shareId: string;
  assetId: string;
  version: number;
  mode: ImportCommunityShareMode;
  savedMediaFiles: string[];
}

/** `prompthub://share/...` 深链解析失败错误码。 */
export type CommunityShareDeepLinkErrorCode =
  | "COMMUNITY_SHARE_LINK_INVALID"
  | "COMMUNITY_SHARE_LINK_UNSUPPORTED_KIND";

/** 主进程向渲染进程推送的社区分享深链事件。 */
export type CommunityShareDeepLinkEvent =
  | {
      type: "share:open";
      kind: CommunityShareKind;
      shareId: string;
      rawUrl: string;
    }
  | {
      type: "share:error";
      errorCode: CommunityShareDeepLinkErrorCode;
      rawUrl: string;
    };

/** 社区公开目录列表摘要条目。 */
export interface CommunityShareListItem {
  shareId: string;
  kind: CommunityShareKind;
  version: number;
  title: string;
  description: string;
  author: string;
  license: CommunityShareLicense;
  tags: string[];
  trust: MarketTrustLevel;
  uses: number;
  likes: number;
  coverUrl?: string;
  shareUrl: string;
  deepLinkUrl: string;
  createdAt: string;
  updatedAt: string;
  /** Prompt 类型（仅 `kind === "prompt"` 摘要提供，缺省按 `text` 兼容）。 */
  promptType?: PromptType;
  /** Prompt 变量数量（仅 `kind === "prompt"` 摘要提供）。 */
  variableCount?: number;
  /** Prompt 推荐模型列表（仅 `kind === "prompt"` 摘要提供）。 */
  recommendedModels?: string[];
  /** Prompt 画幅比例（仅 `kind === "prompt"` 摘要提供）。 */
  aspectRatio?: string;
  /** MCP 服务技术标识名（仅 `kind === "mcp"` 摘要提供）。 */
  mcpName?: string;
  /** MCP 传输协议（仅 `kind === "mcp"` 摘要提供）。 */
  mcpTransport?: "stdio" | "http" | "sse";
  /** MCP 脱敏启动命令（仅 `kind === "mcp"` 摘要提供）。 */
  mcpCommand?: string;
  /** MCP 脱敏启动参数（仅 `kind === "mcp"` 摘要提供）。 */
  mcpArgs?: string[];
  /** MCP 脱敏远程端点（仅 `kind === "mcp"` 摘要提供）。 */
  mcpUrl?: string;
  /** MCP 待填写本地变量/请求头数量（仅 `kind === "mcp"` 摘要提供）。 */
  mcpInputCount?: number;
  /** MCP 脱敏待填写参数规范（仅 `kind === "mcp"` 摘要提供）。 */
  mcpInputSpecs?: CommunityShareMcpInputSpec[];
}

/** 社区公开目录查询请求（经桌面主进程转发至边缘服务）。 */
export interface ListCommunitySharesRequest {
  kind: CommunityShareKind;
  sort?: CommunityShareSort;
  query?: string;
  page?: number;
  pageSize?: number;
}

/** 社区分享匿名点赞请求。 */
export interface LikeCommunityShareRequest {
  kind: CommunityShareKind;
  shareId: string;
  unlike?: boolean;
}

/** 社区分享匿名点赞结果。 */
export interface LikeCommunityShareResult {
  shareId: string;
  kind: CommunityShareKind;
  liked: boolean;
  likes: number;
}

/** 社区分享匿名举报请求。 */
export interface ReportCommunityShareRequest {
  kind: CommunityShareKind;
  shareId: string;
  reason: string;
  details?: string;
}

/** 社区分享匿名举报结果。 */
export interface ReportCommunityShareResult {
  shareId: string;
  kind: CommunityShareKind;
  reported: boolean;
  reports?: number;
  uses?: number;
}

/** 社区公开目录分页列表响应。 */
export interface CommunityShareListResponse {
  kind: CommunityShareKind;
  items: CommunityShareListItem[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

/** GitHub Topic 自动发现条目（强制标记为 `unreviewed`）。 */
export interface GitHubTopicMarketItem {
  id: string;
  kind: CommunityPackageShareKind;
  trust: "unreviewed";
  name: string;
  fullName: string;
  owner: string;
  description: string;
  repoUrl: string;
  defaultBranch: string;
  stars: number;
  topics: string[];
  license?: string;
  updatedAt: string;
  sourceTopic: string;
}

/** GitHub Topic 自动发现结果（含诚实缓存与限流状态）。 */
export interface GitHubTopicDiscoveryResult {
  kind: CommunityPackageShareKind;
  topic: string;
  items: GitHubTopicMarketItem[];
  fetchedAt: string;
  fromCache: boolean;
  stale: boolean;
  rateLimited: boolean;
  rateLimitResetAt?: string;
  error?: string;
}
