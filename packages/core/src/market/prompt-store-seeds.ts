import {
  MARKET_DEFAULTS,
  type PromptStoreEntryDetail,
  type PromptStoreEntrySummary,
  type PromptStoreIndexDocument,
} from "@prompthub/shared/types";

import { TEXT_PROMPT_STORE_SEEDS } from "./prompt-store-seeds-text";
import {
  IMAGE_PROMPT_STORE_SEEDS,
  VIDEO_PROMPT_STORE_SEEDS,
} from "./prompt-store-seeds-visual";

const BUILT_IN_SEED_INDEX_VERSION = "2026.04-l0";
const BUILT_IN_SEED_GENERATED_AT = "2026-04-01T00:00:00.000Z";

/**
 * 内置 L0 精选多模态 Prompt 种子清单（12 text + 12 image + 8 video = 32 条）。
 */
export const BUILT_IN_PROMPT_STORE_SEEDS: PromptStoreEntryDetail[] = [
  ...TEXT_PROMPT_STORE_SEEDS,
  ...IMAGE_PROMPT_STORE_SEEDS,
  ...VIDEO_PROMPT_STORE_SEEDS,
];

/**
 * 将完整详情条目投影为列表页轻量摘要对象（排除长正文，保障列表 IPC 体积受控）。
 *
 * @param detail - 完整商店条目详情
 * @param installCount - 可选的匿名安装热度计数
 * @returns 轻量 `PromptStoreEntrySummary` 对象
 */
export function toPromptStoreSummary(
  detail: PromptStoreEntryDetail,
  installCount?: number,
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
  if (detail.coverUrl !== undefined) {
    summary.coverUrl = detail.coverUrl;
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
 * 构造离线 L0 兜底索引文档（无任何网络依赖，冷启动毫秒级可用）。
 *
 * @returns 符合 `PromptStoreIndexDocument` 契约的内置索引
 */
export function buildBuiltInPromptStoreIndex(): PromptStoreIndexDocument {
  return {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    generatedAt: BUILT_IN_SEED_GENERATED_AT,
    version: BUILT_IN_SEED_INDEX_VERSION,
    items: BUILT_IN_PROMPT_STORE_SEEDS,
  };
}
