import {
  MARKET_DEFAULTS,
  type PromptStoreEntryDetail,
  type PromptStoreEntrySummary,
  type PromptStoreIndexDocument,
} from "@prompthub/shared/types";

const BUILT_IN_EMPTY_INDEX_VERSION = "0.0.0-empty-l0";
const BUILT_IN_EMPTY_GENERATED_AT = "1970-01-01T00:00:00.000Z";

/**
 * 生产环境默认内置 L0 种子列表（严格留空，绝不内置编造模板或程序画色块图；
 * 实际内容由官方社区静态索引或用户配置的市场源提供）。
 */
export const BUILT_IN_PROMPT_STORE_SEEDS: PromptStoreEntryDetail[] = [];

/**
 * 将完整详情条目投影为列表页轻量摘要对象（排除长正文，保障列表 IPC 体积受控）。
 *
 * @param detail - 完整商店条目详情
 * @param installCount - 可选的匿名安装热度计数
 * @param resolvedCoverUrl - 可选的已解析安全封面 URL（相对路径经受控基址转成 `https://`，不合法或无基址时为 `undefined`）
 * @returns 轻量 `PromptStoreEntrySummary` 对象
 */
export function toPromptStoreSummary(
  detail: PromptStoreEntryDetail,
  installCount?: number,
  resolvedCoverUrl?: string,
): PromptStoreEntrySummary {
  const summary: PromptStoreEntrySummary = {
    schemaVersion: detail.schemaVersion,
    id: detail.id,
    version: detail.version,
    promptType: detail.promptType,
    title: detail.title,
    description: detail.description,
    tags: detail.tags,
    variableCount: detail.variables.length,
    recommendedModels: detail.recommendedModels,
    author: detail.author,
    license: detail.license,
    trust: detail.trust,
  };

  if (detail.aspectRatio !== undefined) {
    summary.aspectRatio = detail.aspectRatio;
  }
  if (detail.cameraMotion !== undefined) {
    summary.cameraMotion = detail.cameraMotion;
  }
  if (detail.durationSec !== undefined) {
    summary.durationSec = detail.durationSec;
  }
  if (resolvedCoverUrl !== undefined) {
    summary.coverUrl = resolvedCoverUrl;
  }
  if (detail.coverSha256 !== undefined) {
    summary.coverSha256 = detail.coverSha256;
  }
  if (installCount !== undefined) {
    summary.installCount = installCount;
  }

  return summary;
}

/**
 * 构造离线 L0 兜底索引文档（生产默认空列表 `[]`，断网或未配置远端源时返回诚实空态）。
 *
 * @returns 符合 `PromptStoreIndexDocument` 契约的空索引文档
 */
export function buildBuiltInPromptStoreIndex(): PromptStoreIndexDocument {
  return {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    generatedAt: BUILT_IN_EMPTY_GENERATED_AT,
    version: BUILT_IN_EMPTY_INDEX_VERSION,
    items: [],
  };
}
