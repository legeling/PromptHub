import type {
  ImageGenerationContainerFormat,
  ImageGenerationMetadataRejectReason,
  ParsedImageGenerationLora,
  ParsedImageGenerationMetadata,
} from "@prompthub/shared/types/image-generation-metadata";
import {
  buildSizeLabel,
  extractInlineLorasFromPrompt,
  IMAGE_METADATA_MAX_JSON_BYTES,
  IMAGE_METADATA_MAX_LORAS,
  IMAGE_METADATA_REJECT_JSON_LIMIT_EXCEEDED,
  IMAGE_METADATA_SOURCE_SWARMUI,
  IMAGE_METADATA_STATUS_PARSED,
  IMAGE_METADATA_STATUS_REJECTED,
  isPlainRecord,
  measureUtf8ByteLength,
  normalizeSeedValue,
  parseFiniteNumber,
  parseJsonPreservingUnsafeIntegers,
  parsePositiveInteger,
  parseValidDimension,
  sanitizeMetadataAssetName,
} from "@prompthub/shared/utils/image-generation-metadata-limits";

const JSON_OBJECT_PREFIX = "{";
const SWARMUI_WRAPPER_KEY = "sui_image_params";
const SWARMUI_OUTCOME_NOT_SWARMUI = "not_swarmui" as const;

/** SwarmUI JSON 解析联合结果。 */
export type SwarmUiParseOutcome =
  | {
      kind: "parsed";
      metadata: ParsedImageGenerationMetadata;
    }
  | {
      kind: "not_swarmui";
    }
  | {
      kind: "rejected";
      reason: ImageGenerationMetadataRejectReason;
    };

/**
 * 从 SwarmUI `loras` 与 `loraweights` 数组中提取结构化 LoRA 列表，并与正向词内联 LoRA 合并去重。
 *
 * @param params - SwarmUI 参数对象
 * @param positivePrompt - 正向提示词正文
 * @returns 去重且受上限约束的 LoRA 列表
 * @throws {never} 本函数不主动抛出异常
 */
function extractSwarmUiLoras(
  params: Record<string, unknown>,
  positivePrompt: string,
): ParsedImageGenerationLora[] {
  const results = extractInlineLorasFromPrompt(positivePrompt);
  const seenNames = new Set<string>();

  for (const item of results) {
    seenNames.add(item.name.toLowerCase());
  }

  if (!Array.isArray(params.loras)) {
    return results;
  }

  let weights: unknown[] = [];
  if (Array.isArray(params.loraweights)) {
    weights = params.loraweights;
  }

  for (let index = 0; index < params.loras.length; index += 1) {
    if (results.length >= IMAGE_METADATA_MAX_LORAS) {
      break;
    }

    const rawLora = params.loras[index];
    if (typeof rawLora !== "string") {
      continue;
    }

    const safeName = sanitizeMetadataAssetName(rawLora);
    if (safeName === undefined) {
      continue;
    }

    const normalizedKey = safeName.toLowerCase();
    if (seenNames.has(normalizedKey)) {
      continue;
    }

    seenNames.add(normalizedKey);
    const loraItem: ParsedImageGenerationLora = {
      name: safeName,
    };

    const parsedWeight = parseFiniteNumber(weights[index]);
    if (parsedWeight !== undefined) {
      loraItem.weight = parsedWeight;
    }

    results.push(loraItem);
  }

  return results;
}

/**
 * 校验未包裹的顶层对象是否具备 SwarmUI `sui_image_params` 核心字段特征。
 *
 * @param candidate - 候选普通对象
 * @returns 符合 SwarmUI 参数对象特征返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function hasSwarmUiParamFields(candidate: Record<string, unknown>): boolean {
  const hasPrompt = typeof candidate.prompt === "string";
  const hasSecondaryField =
    typeof candidate.model === "string" ||
    candidate.steps !== undefined ||
    candidate.cfgscale !== undefined ||
    candidate.seed !== undefined ||
    typeof candidate.sampler === "string" ||
    candidate.width !== undefined;

  if (hasPrompt && hasSecondaryField) {
    return true;
  }

  if (typeof candidate.negativeprompt === "string" && hasSecondaryField) {
    return true;
  }

  return false;
}

/**
 * 解析 SwarmUI JSON 元数据（支持外层含 `sui_image_params` 包裹的对象，或来自 `sui_image_params` 块的直接参数对象）。
 *
 * @param rawText - 原始 JSON 文本
 * @param containerFormat - 图片容器格式
 * @param allowUnwrappedObject - 是否允许直接解析无外层 `sui_image_params` 键的参数对象
 * @returns 解析结果（成功、非 SwarmUI 或安全拒绝）
 * @throws {never} 本函数不主动抛出异常
 */
export function parseSwarmUiMetadataJson(
  rawText: string,
  containerFormat: ImageGenerationContainerFormat,
  allowUnwrappedObject: boolean,
): SwarmUiParseOutcome {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith(JSON_OBJECT_PREFIX)) {
    return {
      kind: SWARMUI_OUTCOME_NOT_SWARMUI,
    };
  }

  if (measureUtf8ByteLength(trimmed) > IMAGE_METADATA_MAX_JSON_BYTES) {
    return {
      kind: IMAGE_METADATA_STATUS_REJECTED,
      reason: IMAGE_METADATA_REJECT_JSON_LIMIT_EXCEEDED,
    };
  }

  const parsedJson = parseJsonPreservingUnsafeIntegers(trimmed);
  if (parsedJson === undefined) {
    return {
      kind: SWARMUI_OUTCOME_NOT_SWARMUI,
    };
  }

  if (!isPlainRecord(parsedJson)) {
    return {
      kind: SWARMUI_OUTCOME_NOT_SWARMUI,
    };
  }

  let paramsRecord: Record<string, unknown> | null = null;
  if (isPlainRecord(parsedJson[SWARMUI_WRAPPER_KEY])) {
    paramsRecord = parsedJson[SWARMUI_WRAPPER_KEY];
  } else if (allowUnwrappedObject && hasSwarmUiParamFields(parsedJson)) {
    paramsRecord = parsedJson;
  }

  if (paramsRecord === null) {
    return {
      kind: SWARMUI_OUTCOME_NOT_SWARMUI,
    };
  }

  let positivePrompt = "";
  if (typeof paramsRecord.prompt === "string") {
    positivePrompt = paramsRecord.prompt.trim();
  }

  const loras = extractSwarmUiLoras(paramsRecord, positivePrompt);
  const metadata: ParsedImageGenerationMetadata = {
    source: IMAGE_METADATA_SOURCE_SWARMUI,
    containerFormat,
    positivePrompt,
    loras,
  };

  if (typeof paramsRecord.negativeprompt === "string") {
    const trimmedNegative = paramsRecord.negativeprompt.trim();
    if (trimmedNegative.length > 0) {
      metadata.negativePrompt = trimmedNegative;
    }
  }

  if (typeof paramsRecord.model === "string") {
    metadata.model = sanitizeMetadataAssetName(paramsRecord.model);
  }

  metadata.steps = parsePositiveInteger(paramsRecord.steps);
  metadata.cfgScale = parseFiniteNumber(paramsRecord.cfgscale);
  metadata.seed = normalizeSeedValue(paramsRecord.seed);

  if (typeof paramsRecord.sampler === "string") {
    const trimmedSampler = paramsRecord.sampler.trim();
    if (trimmedSampler.length > 0) {
      metadata.sampler = trimmedSampler;
    }
  }

  if (typeof paramsRecord.scheduler === "string") {
    const trimmedScheduler = paramsRecord.scheduler.trim();
    if (trimmedScheduler.length > 0) {
      metadata.scheduler = trimmedScheduler;
    }
  }

  const width = parseValidDimension(paramsRecord.width);
  const height = parseValidDimension(paramsRecord.height);
  if (width !== undefined && height !== undefined) {
    metadata.width = width;
    metadata.height = height;
    metadata.size = buildSizeLabel(width, height);
  }

  metadata.clipSkip = parsePositiveInteger(paramsRecord.clipskip);

  const hasUsefulContent =
    metadata.positivePrompt.length > 0 ||
    metadata.negativePrompt !== undefined ||
    metadata.model !== undefined ||
    metadata.steps !== undefined ||
    metadata.sampler !== undefined ||
    metadata.seed !== undefined;

  if (!hasUsefulContent) {
    return {
      kind: SWARMUI_OUTCOME_NOT_SWARMUI,
    };
  }

  return {
    kind: IMAGE_METADATA_STATUS_PARSED,
    metadata,
  };
}
