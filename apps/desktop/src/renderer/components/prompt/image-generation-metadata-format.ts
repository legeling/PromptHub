import type {
  ImageGenerationSource,
  ParsedImageGenerationLora,
  ParsedImageGenerationMetadata,
} from "@prompthub/shared/types/image-generation-metadata";
import {
  IMAGE_METADATA_STATUS_PARSED,
  formatImageGenerationMetadataNotes,
  parseImageGenerationMetadata,
} from "@prompthub/shared/utils/image-generation-metadata";

/** 面向界面标签展示的 AI 生图来源简称映射。 */
export const IMAGE_METADATA_SOURCE_DISPLAY_LABELS: Readonly<
  Record<ImageGenerationSource, string>
> = {
  a1111: "A1111",
  comfyui: "ComfyUI",
  swarmui: "SwarmUI",
};

/** 摘要项键名常量。 */
export const IMAGE_METADATA_SUMMARY_KEY_MODEL = "model";
export const IMAGE_METADATA_SUMMARY_KEY_SAMPLER = "sampler";
export const IMAGE_METADATA_SUMMARY_KEY_STEPS = "steps";
export const IMAGE_METADATA_SUMMARY_KEY_CFG = "cfg";
export const IMAGE_METADATA_SUMMARY_KEY_SEED = "seed";
export const IMAGE_METADATA_SUMMARY_KEY_SIZE = "size";
export const IMAGE_METADATA_SUMMARY_KEY_LORA = "lora";

const NOTES_MERGE_SEPARATOR = "\n\n";
const SAMPLER_SCHEDULER_SEPARATOR = " / ";
const LORA_LIST_SEPARATOR = ", ";
const DATA_URL_BASE64_MARKER = ",";
const PATH_SPLIT_PATTERN = /[/\\]/;

/** 单条面向用户的参数摘要键类型。 */
export type ImageMetadataSummaryKey =
  | typeof IMAGE_METADATA_SUMMARY_KEY_MODEL
  | typeof IMAGE_METADATA_SUMMARY_KEY_SAMPLER
  | typeof IMAGE_METADATA_SUMMARY_KEY_STEPS
  | typeof IMAGE_METADATA_SUMMARY_KEY_CFG
  | typeof IMAGE_METADATA_SUMMARY_KEY_SEED
  | typeof IMAGE_METADATA_SUMMARY_KEY_SIZE
  | typeof IMAGE_METADATA_SUMMARY_KEY_LORA;

/** 单条面向用户的参数摘要展示项。 */
export interface ImageMetadataSummaryItem {
  key: ImageMetadataSummaryKey;
  value: string;
}

/** 桌面端前端识别并规范化后的图片生成元数据视图对象。 */
export interface DetectedImageGenerationMetadata {
  fileName: string;
  metadata: ParsedImageGenerationMetadata;
  sourceLabel: string;
  summaryItems: ImageMetadataSummaryItem[];
  formattedNotes: string;
  hasPositivePrompt: boolean;
  hasNegativePrompt: boolean;
}

/**
 * 裁剪可选字符串字段的首尾空白，缺失时返回空字符串。
 * @throws {never} 本函数不主动抛出异常
 */
function trimOptionalText(value: string | undefined): string {
  if (!value) {
    return "";
  }
  return value.trim();
}

/**
 * 剥离模型或 LoRA 名称中的本机目录路径前缀，作为渲染层纵深防御避免泄露宿主机路径。
 * @throws {never} 本函数不主动抛出异常
 */
export function stripAssetDirectoryPath(rawName: string | undefined): string {
  const trimmed = trimOptionalText(rawName);
  if (trimmed.length === 0) {
    return "";
  }
  const segments = trimmed.split(PATH_SPLIT_PATTERN);
  const lastSegment = segments[segments.length - 1];
  if (!lastSegment) {
    return "";
  }
  return lastSegment.trim();
}

/**
 * 将单个 LoRA 条目格式化为紧凑展示文本（例如 `detail_tweaker (0.8)`）。
 * @throws {never} 本函数不主动抛出异常
 */
function formatSummaryLoraEntry(lora: ParsedImageGenerationLora): string {
  const safeName = stripAssetDirectoryPath(lora.name);
  if (safeName.length === 0) {
    return "";
  }

  const weightTokens: string[] = [];
  if (lora.weight !== undefined) {
    weightTokens.push(String(lora.weight));
  }
  if (lora.clipWeight !== undefined) {
    weightTokens.push(`clip ${lora.clipWeight}`);
  }
  if (weightTokens.length > 0) {
    return `${safeName} (${weightTokens.join(LORA_LIST_SEPARATOR)})`;
  }
  return safeName;
}

/**
 * 向摘要列表追加非空参数项。
 * @throws {never} 本函数不主动抛出异常
 */
function appendSummaryItem(
  items: ImageMetadataSummaryItem[],
  key: ImageMetadataSummaryKey,
  value: string,
): void {
  if (value.length === 0) {
    return;
  }
  items.push({
    key,
    value,
  });
}

/**
 * 推导规范化的采样器/调度器组合文本与尺寸文本。
 * @throws {never} 本函数不主动抛出异常
 */
function formatSamplerAndScheduler(
  metadata: ParsedImageGenerationMetadata,
): string {
  const samplerText = trimOptionalText(metadata.sampler);
  const schedulerText = trimOptionalText(metadata.scheduler);
  if (samplerText.length > 0 && schedulerText.length > 0) {
    return `${samplerText}${SAMPLER_SCHEDULER_SEPARATOR}${schedulerText}`;
  }
  if (samplerText.length > 0) {
    return samplerText;
  }
  return schedulerText;
}

/**
 * 从结构化元数据中提取用于 UI 胶囊展示的关键参数摘要列表（不含本机路径）。
 * @throws {never} 本函数不主动抛出异常
 */
export function buildImageMetadataSummaryItems(
  metadata: ParsedImageGenerationMetadata,
): ImageMetadataSummaryItem[] {
  const items: ImageMetadataSummaryItem[] = [];
  appendSummaryItem(
    items,
    IMAGE_METADATA_SUMMARY_KEY_MODEL,
    stripAssetDirectoryPath(metadata.model),
  );
  appendSummaryItem(
    items,
    IMAGE_METADATA_SUMMARY_KEY_SAMPLER,
    formatSamplerAndScheduler(metadata),
  );

  if (metadata.steps !== undefined) {
    appendSummaryItem(items, IMAGE_METADATA_SUMMARY_KEY_STEPS, String(metadata.steps));
  }
  if (metadata.cfgScale !== undefined) {
    appendSummaryItem(items, IMAGE_METADATA_SUMMARY_KEY_CFG, String(metadata.cfgScale));
  }
  appendSummaryItem(
    items,
    IMAGE_METADATA_SUMMARY_KEY_SEED,
    trimOptionalText(metadata.seed),
  );

  let normalizedSize = trimOptionalText(metadata.size);
  if (
    normalizedSize.length === 0 &&
    metadata.width !== undefined &&
    metadata.height !== undefined
  ) {
    normalizedSize = `${metadata.width}x${metadata.height}`;
  }
  appendSummaryItem(items, IMAGE_METADATA_SUMMARY_KEY_SIZE, normalizedSize);

  const formattedLoras: string[] = [];
  for (const lora of metadata.loras) {
    const formatted = formatSummaryLoraEntry(lora);
    if (formatted.length > 0) {
      formattedLoras.push(formatted);
    }
  }
  appendSummaryItem(
    items,
    IMAGE_METADATA_SUMMARY_KEY_LORA,
    formattedLoras.join(LORA_LIST_SEPARATOR),
  );

  return items;
}

/**
 * 安全解码 Base64 或 Data URL 文本为原始二进制 `Uint8Array`；输入非法时返回 `null`。
 * @throws {never} 本函数捕获解码异常并返回 `null`
 */
export function decodeBase64ToUint8Array(rawBase64: string): Uint8Array | null {
  const trimmed = rawBase64.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const markerIndex = trimmed.indexOf(DATA_URL_BASE64_MARKER);
  let payload = trimmed;
  if (markerIndex !== -1) {
    payload = trimmed.slice(markerIndex + 1);
  }

  try {
    const binary = globalThis.atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * 本地离线解析图片二进制字节，并将有效命中结果规范化为前端可直接展示与回填的对象。
 * 普通无元数据图片或畸形/超限图片一律安全返回 `null`，不抛出异常也不打断上传流程。
 * @throws {never} 本函数不主动抛出异常
 */
export function detectImageGenerationMetadata(
  bytes: Uint8Array | ArrayBufferLike,
  fileName: string,
): DetectedImageGenerationMetadata | null {
  const result = parseImageGenerationMetadata(bytes);
  if (result.status !== IMAGE_METADATA_STATUS_PARSED) {
    return null;
  }

  const summaryItems = buildImageMetadataSummaryItems(result.metadata);
  const hasPositivePrompt = result.metadata.positivePrompt.trim().length > 0;
  const hasNegativePrompt =
    trimOptionalText(result.metadata.negativePrompt).length > 0;

  if (!hasPositivePrompt && !hasNegativePrompt && summaryItems.length === 0) {
    return null;
  }

  return {
    fileName,
    metadata: result.metadata,
    sourceLabel: IMAGE_METADATA_SOURCE_DISPLAY_LABELS[result.metadata.source],
    summaryItems,
    formattedNotes: formatImageGenerationMetadataNotes(result.metadata),
    hasPositivePrompt,
    hasNegativePrompt,
  };
}

/**
 * 将离线提取的参数备注安全追加到现有备注中，绝不丢弃用户原有备注且避免重复追加相同块。
 * @throws {never} 本函数不主动抛出异常
 */
export function mergeImageMetadataNotes(
  existingNotes: string,
  metadataNotes: string,
): string {
  const trimmedMetadata = metadataNotes.trim();
  if (trimmedMetadata.length === 0) {
    return existingNotes;
  }
  if (existingNotes.trim().length === 0) {
    return trimmedMetadata;
  }
  if (existingNotes.includes(trimmedMetadata)) {
    return existingNotes;
  }
  return `${existingNotes.trimEnd()}${NOTES_MERGE_SEPARATOR}${trimmedMetadata}`;
}
