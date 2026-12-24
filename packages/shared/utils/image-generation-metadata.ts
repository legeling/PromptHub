import type {
  ImageGenerationContainerFormat,
  ImageGenerationMetadataParseResult,
  ImageGenerationMetadataRejectReason,
  ImageGenerationSource,
  ParsedImageGenerationLora,
  ParsedImageGenerationMetadata,
} from "@prompthub/shared/types/image-generation-metadata";
import { parseA1111MetadataText } from "@prompthub/shared/utils/image-generation-metadata-a1111";
import { parseComfyUiMetadataJson } from "@prompthub/shared/utils/image-generation-metadata-comfyui";
import {
  EXIF_SOURCE_TAG_USER_COMMENT,
  extractJpegExifCandidates,
  extractWebpExifCandidates,
  type ExifTextCandidate,
} from "@prompthub/shared/utils/image-generation-metadata-exif";
import {
  IMAGE_METADATA_FORMAT_JPEG,
  IMAGE_METADATA_FORMAT_PNG,
  IMAGE_METADATA_FORMAT_WEBP,
  IMAGE_METADATA_MAX_A1111_PARAM_PAIRS,
  IMAGE_METADATA_MAX_COMFYUI_NODES,
  IMAGE_METADATA_MAX_COMFYUI_TRAVERSAL_DEPTH,
  IMAGE_METADATA_MAX_COMFYUI_VISITED_NODES,
  IMAGE_METADATA_MAX_EXIF_IFD_CHAINS,
  IMAGE_METADATA_MAX_EXIF_IFD_ENTRIES,
  IMAGE_METADATA_MAX_INPUT_BYTES,
  IMAGE_METADATA_MAX_JPEG_SEGMENTS,
  IMAGE_METADATA_MAX_JSON_BYTES,
  IMAGE_METADATA_MAX_LORAS,
  IMAGE_METADATA_MAX_PNG_CHUNKS,
  IMAGE_METADATA_MAX_TEXT_CHUNK_BYTES,
  IMAGE_METADATA_MAX_WEBP_CHUNKS,
  IMAGE_METADATA_REJECT_CHUNK_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_EMPTY_INPUT,
  IMAGE_METADATA_REJECT_GRAPH_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_INPUT_TOO_LARGE,
  IMAGE_METADATA_REJECT_JSON_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
  IMAGE_METADATA_REJECT_TEXT_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_UNSUPPORTED_FORMAT,
  IMAGE_METADATA_SOURCE_A1111,
  IMAGE_METADATA_SOURCE_COMFYUI,
  IMAGE_METADATA_SOURCE_SWARMUI,
  IMAGE_METADATA_STATUS_NO_METADATA,
  IMAGE_METADATA_STATUS_PARSED,
  IMAGE_METADATA_STATUS_REJECTED,
  normalizeLineEndings,
  sanitizeMetadataAssetName,
} from "@prompthub/shared/utils/image-generation-metadata-limits";
import {
  extractPngTextChunks,
  type PngTextEntry,
} from "@prompthub/shared/utils/image-generation-metadata-png";
import { parseSwarmUiMetadataJson } from "@prompthub/shared/utils/image-generation-metadata-swarmui";
import { detectImageBytesExtension } from "@prompthub/shared/utils/image-magic";

export {
  IMAGE_METADATA_FORMAT_JPEG,
  IMAGE_METADATA_FORMAT_PNG,
  IMAGE_METADATA_FORMAT_WEBP,
  IMAGE_METADATA_MAX_A1111_PARAM_PAIRS,
  IMAGE_METADATA_MAX_COMFYUI_NODES,
  IMAGE_METADATA_MAX_COMFYUI_TRAVERSAL_DEPTH,
  IMAGE_METADATA_MAX_COMFYUI_VISITED_NODES,
  IMAGE_METADATA_MAX_EXIF_IFD_CHAINS,
  IMAGE_METADATA_MAX_EXIF_IFD_ENTRIES,
  IMAGE_METADATA_MAX_INPUT_BYTES,
  IMAGE_METADATA_MAX_JPEG_SEGMENTS,
  IMAGE_METADATA_MAX_JSON_BYTES,
  IMAGE_METADATA_MAX_LORAS,
  IMAGE_METADATA_MAX_PNG_CHUNKS,
  IMAGE_METADATA_MAX_TEXT_CHUNK_BYTES,
  IMAGE_METADATA_MAX_WEBP_CHUNKS,
  IMAGE_METADATA_REJECT_CHUNK_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_EMPTY_INPUT,
  IMAGE_METADATA_REJECT_GRAPH_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_INPUT_TOO_LARGE,
  IMAGE_METADATA_REJECT_JSON_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_MALFORMED_CONTAINER,
  IMAGE_METADATA_REJECT_TEXT_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_UNSUPPORTED_FORMAT,
  IMAGE_METADATA_SOURCE_A1111,
  IMAGE_METADATA_SOURCE_COMFYUI,
  IMAGE_METADATA_SOURCE_SWARMUI,
  IMAGE_METADATA_STATUS_NO_METADATA,
  IMAGE_METADATA_STATUS_PARSED,
  IMAGE_METADATA_STATUS_REJECTED,
};

const EXTENSION_PNG = ".png";
const EXTENSION_JPG = ".jpg";
const EXTENSION_WEBP = ".webp";

const KEYWORD_PARAMETERS = "parameters";
const KEYWORD_PROMPT = "prompt";
const KEYWORD_SWARMUI = "sui_image_params";

const SOURCE_DISPLAY_LABELS: Readonly<Record<ImageGenerationSource, string>> = {
  a1111: "Automatic1111 / SD WebUI",
  comfyui: "ComfyUI",
  swarmui: "SwarmUI",
};

const NOTE_LABEL_SOURCE = "Source";
const NOTE_LABEL_MODEL = "Model";
const NOTE_LABEL_NEGATIVE_PROMPT = "Negative Prompt";
const NOTE_LABEL_SAMPLER = "Sampler";
const NOTE_LABEL_SCHEDULER = "Scheduler";
const NOTE_LABEL_STEPS = "Steps";
const NOTE_LABEL_CFG = "CFG";
const NOTE_LABEL_SEED = "Seed";
const NOTE_LABEL_SIZE = "Size";
const NOTE_LABEL_CLIP_SKIP = "Clip Skip";
const NOTE_LABEL_DENOISING = "Denoising";
const NOTE_LABEL_LORA = "LoRA";
const PARAMETER_INLINE_SEPARATOR = " | ";
const LORA_LIST_SEPARATOR = ", ";
const CANDIDATE_OUTCOME_NONE = "none" as const;

type CandidateMatchOutcome =
  | {
      kind: "parsed";
      metadata: ParsedImageGenerationMetadata;
      warnings: string[];
    }
  | {
      kind: "none";
      warnings: string[];
    }
  | {
      kind: "rejected";
      reason: ImageGenerationMetadataRejectReason;
      warnings: string[];
    };

/**
 * 将 `Uint8Array` 或 `ArrayBuffer` 规范化为只读 `Uint8Array` 视图，拒绝非法运行时入参而不抛出异常。
 *
 * @param input - 调用方传入的原始二进制载荷
 * @returns 规范化后的 `Uint8Array`，无效输入返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function normalizeInputBytes(
  input: Uint8Array | ArrayBufferLike,
): Uint8Array | null {
  if (input instanceof Uint8Array) {
    return input;
  }

  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }

  if (
    typeof SharedArrayBuffer !== "undefined" &&
    input instanceof SharedArrayBuffer
  ) {
    return new Uint8Array(input);
  }

  return null;
}

/**
 * 将 `detectImageBytesExtension` 返回的标准扩展名映射为解析引擎支持的容器格式。
 *
 * @param extension - 魔数检测得到的标准扩展名
 * @returns 受支持的容器格式，非 PNG/JPEG/WebP 返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveContainerFormat(
  extension: string | null,
): ImageGenerationContainerFormat | null {
  if (extension === EXTENSION_PNG) {
    return IMAGE_METADATA_FORMAT_PNG;
  }

  if (extension === EXTENSION_JPG) {
    return IMAGE_METADATA_FORMAT_JPEG;
  }

  if (extension === EXTENSION_WEBP) {
    return IMAGE_METADATA_FORMAT_WEBP;
  }

  return null;
}

/**
 * 按 SwarmUI → ComfyUI → A1111 顺序尝试解析单段候选文本，并在遇到 JSON/图规模超限时立即向上透传安全拒绝。
 *
 * @param text - 候选文本内容
 * @param containerFormat - 底层图片容器格式
 * @param allowUnwrappedSwarmUi - 是否允许把无外层 `sui_image_params` 包裹的对象视作 SwarmUI
 * @returns 候选文本匹配结果
 * @throws {never} 本函数不主动抛出异常
 */
function tryParseCandidateText(
  text: string,
  containerFormat: ImageGenerationContainerFormat,
  allowUnwrappedSwarmUi: boolean,
): CandidateMatchOutcome {
  const swarmOutcome = parseSwarmUiMetadataJson(
    text,
    containerFormat,
    allowUnwrappedSwarmUi,
  );
  if (swarmOutcome.kind === IMAGE_METADATA_STATUS_REJECTED) {
    return {
      kind: IMAGE_METADATA_STATUS_REJECTED,
      reason: swarmOutcome.reason,
      warnings: [],
    };
  }

  if (swarmOutcome.kind === IMAGE_METADATA_STATUS_PARSED) {
    return {
      kind: IMAGE_METADATA_STATUS_PARSED,
      metadata: swarmOutcome.metadata,
      warnings: [],
    };
  }

  const comfyOutcome = parseComfyUiMetadataJson(text, containerFormat);
  if (comfyOutcome.kind === IMAGE_METADATA_STATUS_REJECTED) {
    return {
      kind: IMAGE_METADATA_STATUS_REJECTED,
      reason: comfyOutcome.reason,
      warnings: comfyOutcome.warnings,
    };
  }

  if (comfyOutcome.kind === IMAGE_METADATA_STATUS_PARSED) {
    return {
      kind: IMAGE_METADATA_STATUS_PARSED,
      metadata: comfyOutcome.metadata,
      warnings: comfyOutcome.warnings,
    };
  }

  const a1111Metadata = parseA1111MetadataText(text, containerFormat);
  if (a1111Metadata !== null) {
    return {
      kind: IMAGE_METADATA_STATUS_PARSED,
      metadata: a1111Metadata,
      warnings: comfyOutcome.warnings,
    };
  }

  return {
    kind: CANDIDATE_OUTCOME_NONE,
    warnings: comfyOutcome.warnings,
  };
}

/**
 * 对 PNG 提取出的多个文本块按语义优先级排序（`sui_image_params`、`parameters`、`prompt` 优先于通用注释）。
 *
 * @param entries - PNG 文本块列表
 * @returns 按优先级排序的新列表
 * @throws {never} 本函数不主动抛出异常
 */
function prioritizePngEntries(entries: PngTextEntry[]): PngTextEntry[] {
  const swarmEntries: PngTextEntry[] = [];
  const parameterEntries: PngTextEntry[] = [];
  const promptEntries: PngTextEntry[] = [];
  const otherEntries: PngTextEntry[] = [];

  for (const entry of entries) {
    const normalizedKeyword = entry.keyword.toLowerCase();
    if (normalizedKeyword === KEYWORD_SWARMUI) {
      swarmEntries.push(entry);
    } else if (normalizedKeyword === KEYWORD_PARAMETERS) {
      parameterEntries.push(entry);
    } else if (normalizedKeyword === KEYWORD_PROMPT) {
      promptEntries.push(entry);
    } else {
      otherEntries.push(entry);
    }
  }

  return [
    ...swarmEntries,
    ...parameterEntries,
    ...promptEntries,
    ...otherEntries,
  ];
}

/**
 * 解析 PNG 容器字节数组中的 AI 生成元数据。
 *
 * @param bytes - PNG 字节数组
 * @returns 统一离线解析结果
 * @throws {never} 本函数不主动抛出异常
 */
function parsePngMetadata(
  bytes: Uint8Array,
): ImageGenerationMetadataParseResult {
  const extraction = extractPngTextChunks(bytes);
  if (extraction.ok === false) {
    return {
      status: IMAGE_METADATA_STATUS_REJECTED,
      containerFormat: IMAGE_METADATA_FORMAT_PNG,
      reason: extraction.reason,
      metadata: null,
      warnings: extraction.warnings,
    };
  }

  const allWarnings = [...extraction.warnings];
  const prioritized = prioritizePngEntries(extraction.entries);

  for (const entry of prioritized) {
    const allowUnwrappedSwarmUi =
      entry.keyword.toLowerCase() === KEYWORD_SWARMUI;
    const outcome = tryParseCandidateText(
      entry.text,
      IMAGE_METADATA_FORMAT_PNG,
      allowUnwrappedSwarmUi,
    );

    for (const warning of outcome.warnings) {
      allWarnings.push(warning);
    }

    if (outcome.kind === IMAGE_METADATA_STATUS_REJECTED) {
      return {
        status: IMAGE_METADATA_STATUS_REJECTED,
        containerFormat: IMAGE_METADATA_FORMAT_PNG,
        reason: outcome.reason,
        metadata: null,
        warnings: deduplicateWarnings(allWarnings),
      };
    }

    if (outcome.kind === IMAGE_METADATA_STATUS_PARSED) {
      return {
        status: IMAGE_METADATA_STATUS_PARSED,
        containerFormat: IMAGE_METADATA_FORMAT_PNG,
        metadata: outcome.metadata,
        warnings: deduplicateWarnings(allWarnings),
      };
    }
  }

  return {
    status: IMAGE_METADATA_STATUS_NO_METADATA,
    containerFormat: IMAGE_METADATA_FORMAT_PNG,
    metadata: null,
    warnings: deduplicateWarnings(allWarnings),
  };
}

/**
 * 统一解析来自 JPEG 或 WebP EXIF 的候选文本列表（优先 `UserComment`，其次 `ImageDescription`）。
 *
 * @param candidates - EXIF 候选文本条目
 * @param baseWarnings - 容器阶段收集的告警
 * @param containerFormat - 容器格式（`jpeg` 或 `webp`）
 * @returns 统一离线解析结果
 * @throws {never} 本函数不主动抛出异常
 */
function resolveExifCandidates(
  candidates: ExifTextCandidate[],
  baseWarnings: string[],
  containerFormat: "jpeg" | "webp",
): ImageGenerationMetadataParseResult {
  const allWarnings = [...baseWarnings];
  const orderedCandidates: ExifTextCandidate[] = [];

  for (const candidate of candidates) {
    if (candidate.sourceTag === EXIF_SOURCE_TAG_USER_COMMENT) {
      orderedCandidates.push(candidate);
    }
  }

  for (const candidate of candidates) {
    if (candidate.sourceTag !== EXIF_SOURCE_TAG_USER_COMMENT) {
      orderedCandidates.push(candidate);
    }
  }

  for (const candidate of orderedCandidates) {
    const primaryOutcome = tryParseCandidateText(
      candidate.text,
      containerFormat,
      false,
    );
    for (const warning of primaryOutcome.warnings) {
      allWarnings.push(warning);
    }

    if (primaryOutcome.kind === IMAGE_METADATA_STATUS_REJECTED) {
      return {
        status: IMAGE_METADATA_STATUS_REJECTED,
        containerFormat,
        reason: primaryOutcome.reason,
        metadata: null,
        warnings: deduplicateWarnings(allWarnings),
      };
    }

    if (primaryOutcome.kind === IMAGE_METADATA_STATUS_PARSED) {
      return {
        status: IMAGE_METADATA_STATUS_PARSED,
        containerFormat,
        metadata: primaryOutcome.metadata,
        warnings: deduplicateWarnings(allWarnings),
      };
    }

    if (candidate.alternateEndianText !== undefined) {
      const alternateOutcome = tryParseCandidateText(
        candidate.alternateEndianText,
        containerFormat,
        false,
      );
      for (const warning of alternateOutcome.warnings) {
        allWarnings.push(warning);
      }

      if (alternateOutcome.kind === IMAGE_METADATA_STATUS_REJECTED) {
        return {
          status: IMAGE_METADATA_STATUS_REJECTED,
          containerFormat,
          reason: alternateOutcome.reason,
          metadata: null,
          warnings: deduplicateWarnings(allWarnings),
        };
      }

      if (alternateOutcome.kind === IMAGE_METADATA_STATUS_PARSED) {
        return {
          status: IMAGE_METADATA_STATUS_PARSED,
          containerFormat,
          metadata: alternateOutcome.metadata,
          warnings: deduplicateWarnings(allWarnings),
        };
      }
    }
  }

  return {
    status: IMAGE_METADATA_STATUS_NO_METADATA,
    containerFormat,
    metadata: null,
    warnings: deduplicateWarnings(allWarnings),
  };
}

/**
 * 去除告警数组中的重复项并保持原有顺序。
 *
 * @param warnings - 原始告警列表
 * @returns 去重后的告警列表
 * @throws {never} 本函数不主动抛出异常
 */
function deduplicateWarnings(warnings: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];

  for (const warning of warnings) {
    if (!seen.has(warning)) {
      seen.add(warning);
      unique.push(warning);
    }
  }

  return unique;
}

/**
 * 纯 TypeScript、零原生依赖的 AI 生成图片离线元数据解析主入口（浏览器与 Node.js 双端通用）。
 * 自动识别 PNG（`tEXt`/`iTXt`）、JPEG（`APP1` EXIF）与 WebP（RIFF `EXIF`），
 * 解析 Automatic1111 / Forge、ComfyUI 与 SwarmUI 生成参数，永不向调用方抛出异常。
 *
 * @param bytes - 图片原始二进制字节（支持 `Uint8Array` 或 `ArrayBuffer`）
 * @returns 明确区分 `parsed`、`no_metadata` 与 `rejected` 的结构化结果
 * @throws {never} 本函数捕获所有边界异常并以 `rejected` 安全返回，不主动抛错
 */
export function parseImageGenerationMetadata(
  bytes: Uint8Array | ArrayBufferLike,
): ImageGenerationMetadataParseResult {
  const normalizedBytes = normalizeInputBytes(bytes);
  if (normalizedBytes === null || normalizedBytes.byteLength === 0) {
    return {
      status: IMAGE_METADATA_STATUS_REJECTED,
      containerFormat: null,
      reason: IMAGE_METADATA_REJECT_EMPTY_INPUT,
      metadata: null,
      warnings: [],
    };
  }

  if (normalizedBytes.byteLength > IMAGE_METADATA_MAX_INPUT_BYTES) {
    return {
      status: IMAGE_METADATA_STATUS_REJECTED,
      containerFormat: null,
      reason: IMAGE_METADATA_REJECT_INPUT_TOO_LARGE,
      metadata: null,
      warnings: [],
    };
  }

  const detectedExtension = detectImageBytesExtension(normalizedBytes);
  const containerFormat = resolveContainerFormat(detectedExtension);
  if (containerFormat === null) {
    return {
      status: IMAGE_METADATA_STATUS_REJECTED,
      containerFormat: null,
      reason: IMAGE_METADATA_REJECT_UNSUPPORTED_FORMAT,
      metadata: null,
      warnings: [],
    };
  }

  if (containerFormat === IMAGE_METADATA_FORMAT_PNG) {
    return parsePngMetadata(normalizedBytes);
  }

  if (containerFormat === IMAGE_METADATA_FORMAT_JPEG) {
    const extraction = extractJpegExifCandidates(normalizedBytes);
    if (extraction.ok === false) {
      return {
        status: IMAGE_METADATA_STATUS_REJECTED,
        containerFormat: IMAGE_METADATA_FORMAT_JPEG,
        reason: extraction.reason,
        metadata: null,
        warnings: extraction.warnings,
      };
    }

    return resolveExifCandidates(
      extraction.candidates,
      extraction.warnings,
      IMAGE_METADATA_FORMAT_JPEG,
    );
  }

  const extraction = extractWebpExifCandidates(normalizedBytes);
  if (extraction.ok === false) {
    return {
      status: IMAGE_METADATA_STATUS_REJECTED,
      containerFormat: IMAGE_METADATA_FORMAT_WEBP,
      reason: extraction.reason,
      metadata: null,
      warnings: extraction.warnings,
    };
  }

  return resolveExifCandidates(
    extraction.candidates,
    extraction.warnings,
    IMAGE_METADATA_FORMAT_WEBP,
  );
}

/**
 * 格式化单个 LoRA 条目为备注展示片段（如 `detail_tweaker (0.8)`），并确保不包含宿主机绝对路径。
 *
 * @param lora - 结构化 LoRA 条目
 * @returns 格式化后的 LoRA 文本，名称无效返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function formatSingleLoraNote(lora: ParsedImageGenerationLora): string | null {
  const safeName = sanitizeMetadataAssetName(lora.name);
  if (safeName === undefined) {
    return null;
  }

  const weightParts: string[] = [];
  if (lora.weight !== undefined) {
    weightParts.push(String(lora.weight));
  }

  if (lora.clipWeight !== undefined) {
    weightParts.push(`clip ${lora.clipWeight}`);
  }

  if (weightParts.length > 0) {
    return `${safeName} (${weightParts.join(", ")})`;
  }

  return safeName;
}

/**
 * 规范化备注中的多行文本字段：统一换行符并移除空白行，确保最终备注无多余空行。
 *
 * @param value - 原始多行文本
 * @returns 无多余空行的紧凑多行文本
 * @throws {never} 本函数不主动抛出异常
 */
function compactNonEmptyLines(value: string): string {
  const normalized = normalizeLineEndings(value);
  const rawLines = normalized.split("\n");
  const nonEmptyLines: string[] = [];

  for (const line of rawLines) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      nonEmptyLines.push(trimmed);
    }
  }

  return nonEmptyLines.join("\n");
}

/**
 * 将结构化 AI 生图元数据格式化为整洁、无多余空行的多行参数备注，
 * 便于前端一键回填到 Prompt 备注字段；自动脱敏模型与 LoRA 名称中的本机绝对路径。
 *
 * @param metadata - 已解析的结构化 AI 生图元数据
 * @returns 整洁的多行结构化参数备注文本
 * @throws {never} 本函数不主动抛出异常
 */
export function formatImageGenerationMetadataNotes(
  metadata: ParsedImageGenerationMetadata,
): string {
  const lines: string[] = [];
  const sourceLabel = SOURCE_DISPLAY_LABELS[metadata.source];
  lines.push(`${NOTE_LABEL_SOURCE}: ${sourceLabel}`);

  const safeModel = sanitizeMetadataAssetName(metadata.model);
  if (safeModel !== undefined) {
    if (metadata.modelHash !== undefined && metadata.modelHash.trim().length > 0) {
      lines.push(`${NOTE_LABEL_MODEL}: ${safeModel} (${metadata.modelHash.trim()})`);
    } else {
      lines.push(`${NOTE_LABEL_MODEL}: ${safeModel}`);
    }
  }

  if (metadata.negativePrompt !== undefined) {
    const compactNegative = compactNonEmptyLines(metadata.negativePrompt);
    if (compactNegative.length > 0) {
      lines.push(`${NOTE_LABEL_NEGATIVE_PROMPT}: ${compactNegative}`);
    }
  }

  const trimmedSampler = metadata.sampler?.trim() ?? "";
  const trimmedScheduler = metadata.scheduler?.trim() ?? "";
  if (trimmedSampler.length > 0 && trimmedScheduler.length > 0) {
    lines.push(`${NOTE_LABEL_SAMPLER}: ${trimmedSampler} (${trimmedScheduler})`);
  } else if (trimmedSampler.length > 0) {
    lines.push(`${NOTE_LABEL_SAMPLER}: ${trimmedSampler}`);
  } else if (trimmedScheduler.length > 0) {
    lines.push(`${NOTE_LABEL_SCHEDULER}: ${trimmedScheduler}`);
  }

  const paramSegments: string[] = [];
  if (metadata.steps !== undefined) {
    paramSegments.push(`${NOTE_LABEL_STEPS}: ${metadata.steps}`);
  }

  if (metadata.cfgScale !== undefined) {
    paramSegments.push(`${NOTE_LABEL_CFG}: ${metadata.cfgScale}`);
  }

  if (metadata.seed !== undefined && metadata.seed.trim().length > 0) {
    paramSegments.push(`${NOTE_LABEL_SEED}: ${metadata.seed.trim()}`);
  }

  if (metadata.size !== undefined && metadata.size.trim().length > 0) {
    paramSegments.push(`${NOTE_LABEL_SIZE}: ${metadata.size.trim()}`);
  }

  if (metadata.clipSkip !== undefined) {
    paramSegments.push(`${NOTE_LABEL_CLIP_SKIP}: ${metadata.clipSkip}`);
  }

  if (metadata.denoisingStrength !== undefined) {
    paramSegments.push(`${NOTE_LABEL_DENOISING}: ${metadata.denoisingStrength}`);
  }

  if (paramSegments.length > 0) {
    lines.push(paramSegments.join(PARAMETER_INLINE_SEPARATOR));
  }

  const formattedLoras: string[] = [];
  for (const lora of metadata.loras) {
    const formatted = formatSingleLoraNote(lora);
    if (formatted !== null) {
      formattedLoras.push(formatted);
    }
  }

  if (formattedLoras.length > 0) {
    lines.push(`${NOTE_LABEL_LORA}: ${formattedLoras.join(LORA_LIST_SEPARATOR)}`);
  }

  return lines.join("\n");
}
