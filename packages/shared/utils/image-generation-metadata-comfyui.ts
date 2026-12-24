import type {
  ImageGenerationContainerFormat,
  ImageGenerationMetadataRejectReason,
  ParsedImageGenerationLora,
  ParsedImageGenerationMetadata,
} from "@prompthub/shared/types/image-generation-metadata";
import {
  buildSizeLabel,
  extractInlineLorasFromPrompt,
  IMAGE_METADATA_MAX_COMFYUI_NODES,
  IMAGE_METADATA_MAX_COMFYUI_TRAVERSAL_DEPTH,
  IMAGE_METADATA_MAX_COMFYUI_VISITED_NODES,
  IMAGE_METADATA_MAX_JSON_BYTES,
  IMAGE_METADATA_MAX_LORAS,
  IMAGE_METADATA_REJECT_GRAPH_LIMIT_EXCEEDED,
  IMAGE_METADATA_REJECT_JSON_LIMIT_EXCEEDED,
  IMAGE_METADATA_SOURCE_COMFYUI,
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

const COMFYUI_NODE_LINK_TUPLE_LENGTH = 2;
const JSON_OBJECT_PREFIX = "{";
const DEFAULT_STRING_CONCAT_DELIMITER = ", ";
const GRAPH_STATUS_OK = "ok" as const;
const GRAPH_STATUS_NOT_COMFYUI = "not_comfyui" as const;
const GRAPH_STATUS_REJECTED = IMAGE_METADATA_STATUS_REJECTED;
const COMFYUI_OUTCOME_NOT_COMFYUI = "not_comfyui" as const;

const PRIMARY_SAMPLER_CLASS_TYPES = new Set<string>([
  "KSampler",
  "KSamplerAdvanced",
  "KSampler (Efficient)",
  "SamplerCustom",
  "SamplerCustomAdvanced",
]);

const SECONDARY_SAMPLER_CLASS_TYPES = new Set<string>([
  "FaceDetailer",
  "UltimateSDUpscale",
]);

const CHECKPOINT_LOADER_CLASS_TYPES = new Set<string>([
  "CheckpointLoaderSimple",
  "CheckpointLoader",
  "UNETLoader",
  "DiffusionModelLoader",
  "CheckpointLoaderNF4",
  "DualCLIPLoader",
]);

const LORA_LOADER_CLASS_TYPES = new Set<string>([
  "LoraLoader",
  "LoraLoaderModelOnly",
]);

const LATENT_SIZE_CLASS_TYPES = new Set<string>([
  "EmptyLatentImage",
  "EmptySD3LatentImage",
  "EmptyFlux2LatentImage",
  "EmptyLatentImage (rgthree)",
]);

const ZERO_OUT_CONDITIONING_CLASS_TYPE = "ConditioningZeroOut";
const CLIP_TEXT_ENCODE_CLASS_TYPE = "CLIPTextEncode";
const CLIP_TEXT_ENCODE_SDXL_CLASS_TYPES = new Set<string>([
  "CLIPTextEncodeSDXL",
  "CLIPTextEncodeSDXLRefiner",
]);
const CLIP_TEXT_ENCODE_FLUX_CLASS_TYPE = "CLIPTextEncodeFlux";
const STRING_LITERAL_CLASS_TYPES = new Set<string>([
  "StringLiteral",
  "PrimitiveNode",
  "Text Multiline",
  "ShowText|pysssss",
  "CR Prompt Text",
  "Prompt",
  "String",
]);
const STRING_CONCAT_CLASS_TYPES = new Set<string>([
  "StringConcatenate",
  "Text Concatenate",
]);

const CONDITIONING_PASSTHROUGH_INPUT_KEYS: readonly string[] = [
  "conditioning",
  "conditioning_1",
  "conditioning_2",
  "conditioning_to",
  "conditioning_from",
  "positive",
];

const MODEL_PASSTHROUGH_INPUT_KEYS: readonly string[] = [
  "model",
  "guider",
];

const WARNING_PREFIX_CYCLE = "comfyui_cycle_detected:";
const WARNING_MAX_DEPTH_REACHED = "comfyui_max_depth_reached";
const WARNING_MAX_VISITED_REACHED = "comfyui_max_visited_reached";

interface ComfyUiNode {
  class_type: string;
  inputs: Record<string, unknown>;
}

type ComfyUiNodeGraph = Record<string, ComfyUiNode>;

interface ComfyUiTraceState {
  visited: Set<string>;
  activePath: Set<string>;
  warnings: Set<string>;
}

/** ComfyUI JSON 解析的联合结果类型。 */
export type ComfyUiParseOutcome =
  | {
      kind: "parsed";
      metadata: ParsedImageGenerationMetadata;
      warnings: string[];
    }
  | {
      kind: "not_comfyui";
      warnings: string[];
    }
  | {
      kind: "rejected";
      reason: ImageGenerationMetadataRejectReason;
      warnings: string[];
    };

/**
 * 判断字段值是否为 ComfyUI 节点连线元组 `[nodeId, outputSlotIndex]`，是则返回目标节点 ID 字符串。
 *
 * @param value - 节点输入字段原始值
 * @returns 目标节点 ID 字符串，不是连线元组返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function extractLinkedNodeId(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return null;
  }

  if (value.length !== COMFYUI_NODE_LINK_TUPLE_LENGTH) {
    return null;
  }

  const rawNodeId = value[0];
  const rawSlotIndex = value[1];
  if (typeof rawSlotIndex !== "number" || !Number.isInteger(rawSlotIndex)) {
    return null;
  }

  if (typeof rawNodeId === "string" && rawNodeId.trim().length > 0) {
    return rawNodeId.trim();
  }

  if (typeof rawNodeId === "number" && Number.isFinite(rawNodeId)) {
    return String(rawNodeId);
  }

  return null;
}

/**
 * 校验并提取合法的 ComfyUI 节点图对象，同时执行节点总数上限门禁。
 *
 * @param parsedJson - 已解析的 JSON 顶层值
 * @returns 规范化节点图、非 ComfyUI 标记或超限拒绝原因
 * @throws {never} 本函数不主动抛出异常
 */
function extractComfyUiGraph(parsedJson: unknown):
  | {
      status: "ok";
      graph: ComfyUiNodeGraph;
    }
  | {
      status: "not_comfyui";
    }
  | {
      status: "rejected";
      reason: ImageGenerationMetadataRejectReason;
    } {
  if (!isPlainRecord(parsedJson)) {
    return {
      status: GRAPH_STATUS_NOT_COMFYUI,
    };
  }

  let candidateRecord: Record<string, unknown> = parsedJson;
  if (isPlainRecord(parsedJson.prompt) && !hasAnyComfyUiNodeEntry(parsedJson)) {
    candidateRecord = parsedJson.prompt;
  }

  const keys = Object.keys(candidateRecord);
  if (keys.length === 0) {
    return {
      status: GRAPH_STATUS_NOT_COMFYUI,
    };
  }

  if (keys.length > IMAGE_METADATA_MAX_COMFYUI_NODES) {
    return {
      status: GRAPH_STATUS_REJECTED,
      reason: IMAGE_METADATA_REJECT_GRAPH_LIMIT_EXCEEDED,
    };
  }

  const graph: ComfyUiNodeGraph = {};
  let validNodeCount = 0;

  for (const nodeId of keys) {
    const rawNode = candidateRecord[nodeId];
    if (!isPlainRecord(rawNode)) {
      continue;
    }

    if (typeof rawNode.class_type !== "string" || !isPlainRecord(rawNode.inputs)) {
      continue;
    }

    graph[nodeId] = {
      class_type: rawNode.class_type,
      inputs: rawNode.inputs,
    };
    validNodeCount += 1;
  }

  if (validNodeCount === 0) {
    return {
      status: GRAPH_STATUS_NOT_COMFYUI,
    };
  }

  return {
    status: GRAPH_STATUS_OK,
    graph,
  };
}

/**
 * 判断对象中是否至少包含一个具备 `class_type` 与 `inputs` 的 ComfyUI 节点项。
 *
 * @param record - 待检测普通对象
 * @returns 包含合法节点返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function hasAnyComfyUiNodeEntry(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record);

  for (let index = 0; index < keys.length; index += 1) {
    const value = record[keys[index]];
    if (
      isPlainRecord(value) &&
      typeof value.class_type === "string" &&
      isPlainRecord(value.inputs)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * 创建全新的有界图遍历状态（独立记录访问集合、当前路径环路集与告警）。
 *
 * @param sharedWarnings - 汇聚到最终结果的告警集合
 * @returns 新的遍历状态对象
 * @throws {never} 本函数不主动抛出异常
 */
function createTraceState(sharedWarnings: Set<string>): ComfyUiTraceState {
  return {
    visited: new Set<string>(),
    activePath: new Set<string>(),
    warnings: sharedWarnings,
  };
}

/**
 * 对单个节点进入图遍历前的深度、节点数上限与环路校验。
 *
 * @param nodeId - 目标节点 ID
 * @param depth - 当前递归深度
 * @param state - 遍历状态
 * @returns 允许继续进入返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function enterNodeGuard(
  nodeId: string,
  depth: number,
  state: ComfyUiTraceState,
): boolean {
  if (depth > IMAGE_METADATA_MAX_COMFYUI_TRAVERSAL_DEPTH) {
    state.warnings.add(WARNING_MAX_DEPTH_REACHED);
    return false;
  }

  if (state.activePath.has(nodeId)) {
    state.warnings.add(`${WARNING_PREFIX_CYCLE}${nodeId}`);
    return false;
  }

  if (state.visited.has(nodeId)) {
    return false;
  }

  if (state.visited.size >= IMAGE_METADATA_MAX_COMFYUI_VISITED_NODES) {
    state.warnings.add(WARNING_MAX_VISITED_REACHED);
    return false;
  }

  state.visited.add(nodeId);
  state.activePath.add(nodeId);
  return true;
}

/**
 * 沿节点连线解析文本值，支持直接字符串、`StringLiteral`、`PrimitiveNode` 及字符串拼接节点。
 *
 * @param graph - ComfyUI 节点图
 * @param inputValue - 原始字段值或连线元组
 * @param depth - 当前深度
 * @param state - 遍历状态
 * @returns 提取出的文本片段（已裁剪首尾空白）
 * @throws {never} 本函数不主动抛出异常
 */
function resolveTextValue(
  graph: ComfyUiNodeGraph,
  inputValue: unknown,
  depth: number,
  state: ComfyUiTraceState,
): string {
  if (typeof inputValue === "string") {
    return inputValue.trim();
  }

  const linkedId = extractLinkedNodeId(inputValue);
  if (linkedId === null) {
    return "";
  }

  const targetNode = graph[linkedId];
  if (targetNode === undefined) {
    return "";
  }

  if (!enterNodeGuard(linkedId, depth, state)) {
    return "";
  }

  let resolved = "";
  const inputs = targetNode.inputs;

  if (STRING_CONCAT_CLASS_TYPES.has(targetNode.class_type)) {
    let delimiter = DEFAULT_STRING_CONCAT_DELIMITER;
    if (typeof inputs.delimiter === "string") {
      delimiter = inputs.delimiter;
    }
    const parts: string[] = [];
    const candidateKeys = [
      "string_a",
      "string_b",
      "text_a",
      "text_b",
      "text1",
      "text2",
    ];
    for (const key of candidateKeys) {
      if (key in inputs) {
        const piece = resolveTextValue(graph, inputs[key], depth + 1, state);
        if (piece.length > 0) {
          parts.push(piece);
        }
      }
    }
    resolved = parts.join(delimiter).trim();
  } else {
    const textFieldKeys = [
      "text",
      "string",
      "value",
      "prompt",
    ];
    for (const key of textFieldKeys) {
      if (key in inputs) {
        const piece = resolveTextValue(graph, inputs[key], depth + 1, state);
        if (piece.length > 0) {
          resolved = piece;
          break;
        }
      }
    }
  }

  state.activePath.delete(linkedId);
  return resolved;
}

/**
 * 合并多段不重复的提示词文本（如 SDXL 的 `text_g` + `text_l` 或 Flux 的 `clip_l` + `t5xxl`）。
 *
 * @param segments - 候选文本片段数组
 * @returns 去重拼接后的完整文本
 * @throws {never} 本函数不主动抛出异常
 */
function joinUniquePromptSegments(segments: string[]): string {
  const uniqueSegments: string[] = [];
  const seen = new Set<string>();

  for (const rawSegment of segments) {
    const trimmed = rawSegment.trim();
    if (trimmed.length === 0) {
      continue;
    }

    if (seen.has(trimmed)) {
      continue;
    }

    seen.add(trimmed);
    uniqueSegments.push(trimmed);
  }

  return uniqueSegments.join(", ");
}

/**
 * 从采样器的 `positive` / `negative` 条件输入向上回溯到文本编码节点并提取提示词文本。
 *
 * @param graph - ComfyUI 节点图
 * @param inputValue - 条件连线元组
 * @param depth - 当前递归深度
 * @param state - 遍历状态
 * @returns 追溯到的提示词文本
 * @throws {never} 本函数不主动抛出异常
 */
function traceConditioningPrompt(
  graph: ComfyUiNodeGraph,
  inputValue: unknown,
  depth: number,
  state: ComfyUiTraceState,
): string {
  const linkedId = extractLinkedNodeId(inputValue);
  if (linkedId === null) {
    if (typeof inputValue === "string") {
      return inputValue.trim();
    }
    return "";
  }

  const node = graph[linkedId];
  if (node === undefined) {
    return "";
  }

  if (!enterNodeGuard(linkedId, depth, state)) {
    return "";
  }

  let extracted = "";
  const classType = node.class_type;
  const inputs = node.inputs;

  if (classType === ZERO_OUT_CONDITIONING_CLASS_TYPE) {
    extracted = "";
  } else if (classType === CLIP_TEXT_ENCODE_CLASS_TYPE) {
    extracted = resolveTextValue(graph, inputs.text, depth + 1, state);
  } else if (CLIP_TEXT_ENCODE_SDXL_CLASS_TYPES.has(classType)) {
    const textGlobal = resolveTextValue(graph, inputs.text_g, depth + 1, state);
    const textLocal = resolveTextValue(graph, inputs.text_l, depth + 1, state);
    extracted = joinUniquePromptSegments([
      textGlobal,
      textLocal,
    ]);
  } else if (classType === CLIP_TEXT_ENCODE_FLUX_CLASS_TYPE) {
    const t5Text = resolveTextValue(graph, inputs.t5xxl, depth + 1, state);
    const clipText = resolveTextValue(graph, inputs.clip_l, depth + 1, state);
    extracted = joinUniquePromptSegments([
      t5Text,
      clipText,
    ]);
  } else if (STRING_LITERAL_CLASS_TYPES.has(classType)) {
    extracted = resolveTextValue(
      graph,
      inputs.string ?? inputs.text ?? inputs.value ?? inputs.prompt,
      depth + 1,
      state,
    );
  } else {
    const nestedSegments: string[] = [];
    for (const key of CONDITIONING_PASSTHROUGH_INPUT_KEYS) {
      if (key in inputs) {
        const branchText = traceConditioningPrompt(
          graph,
          inputs[key],
          depth + 1,
          state,
        );
        if (branchText.length > 0) {
          nestedSegments.push(branchText);
        }
      }
    }
    extracted = joinUniquePromptSegments(nestedSegments);
  }

  state.activePath.delete(linkedId);
  return extracted;
}

/**
 * 沿节点连线解析标量数值或字符串（支持 `PrimitiveNode`、`KSamplerSelect`、`BasicScheduler`、`RandomNoise` 等）。
 *
 * @param graph - ComfyUI 节点图
 * @param inputValue - 原始输入值或连线元组
 * @param preferredKeys - 追到上游节点时优先尝试的字段名列表
 * @param depth - 当前深度
 * @param state - 遍历状态
 * @returns 提取出的原始标量值，未命中返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveScalarInput(
  graph: ComfyUiNodeGraph,
  inputValue: unknown,
  preferredKeys: readonly string[],
  depth: number,
  state: ComfyUiTraceState,
): unknown {
  if (typeof inputValue === "string" || typeof inputValue === "number") {
    return inputValue;
  }

  const linkedId = extractLinkedNodeId(inputValue);
  if (linkedId === null) {
    return undefined;
  }

  const node = graph[linkedId];
  if (node === undefined) {
    return undefined;
  }

  if (!enterNodeGuard(linkedId, depth, state)) {
    return undefined;
  }

  let result: unknown = undefined;
  for (const key of preferredKeys) {
    if (key in node.inputs) {
      const resolved = resolveScalarInput(
        graph,
        node.inputs[key],
        preferredKeys,
        depth + 1,
        state,
      );
      if (resolved !== undefined) {
        result = resolved;
        break;
      }
    }
  }

  state.activePath.delete(linkedId);
  return result;
}

/**
 * 沿模型链路向上回溯，同时收集途经的 `LoraLoader` 节点并定位底模加载器名称。
 *
 * @param graph - ComfyUI 节点图
 * @param inputValue - 模型输入连线元组
 * @param depth - 当前深度
 * @param state - 遍历状态
 * @param collectedLoras - 收集 LoRA 的可变列表
 * @param seenLoraNames - 去重 LoRA 名称集合
 * @returns 找到的主模型安全名称，未命中返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function traceModelAndLoras(
  graph: ComfyUiNodeGraph,
  inputValue: unknown,
  depth: number,
  state: ComfyUiTraceState,
  collectedLoras: ParsedImageGenerationLora[],
  seenLoraNames: Set<string>,
): string | undefined {
  const linkedId = extractLinkedNodeId(inputValue);
  if (linkedId === null) {
    return undefined;
  }

  const node = graph[linkedId];
  if (node === undefined) {
    return undefined;
  }

  if (!enterNodeGuard(linkedId, depth, state)) {
    return undefined;
  }

  let foundModel: string | undefined = undefined;
  const inputs = node.inputs;

  if (CHECKPOINT_LOADER_CLASS_TYPES.has(node.class_type)) {
    const rawName = inputs.ckpt_name ?? inputs.unet_name ?? inputs.model_name;
    if (typeof rawName === "string") {
      foundModel = sanitizeMetadataAssetName(rawName);
    }
  } else {
    if (LORA_LOADER_CLASS_TYPES.has(node.class_type)) {
      appendLoraFromLoaderNode(inputs, collectedLoras, seenLoraNames);
    }

    for (const key of MODEL_PASSTHROUGH_INPUT_KEYS) {
      if (key in inputs) {
        const upstreamModel = traceModelAndLoras(
          graph,
          inputs[key],
          depth + 1,
          state,
          collectedLoras,
          seenLoraNames,
        );
        if (upstreamModel !== undefined) {
          foundModel = upstreamModel;
          break;
        }
      }
    }
  }

  state.activePath.delete(linkedId);
  return foundModel;
}

/**
 * 从单个 `LoraLoader` / `LoraLoaderModelOnly` 节点的输入中提取去重 LoRA 条目。
 *
 * @param inputs - 节点输入对象
 * @param collectedLoras - 目标 LoRA 列表
 * @param seenLoraNames - 已收录 LoRA 小写名集合
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function appendLoraFromLoaderNode(
  inputs: Record<string, unknown>,
  collectedLoras: ParsedImageGenerationLora[],
  seenLoraNames: Set<string>,
): void {
  if (collectedLoras.length >= IMAGE_METADATA_MAX_LORAS) {
    return;
  }

  if (typeof inputs.lora_name !== "string") {
    return;
  }

  const safeName = sanitizeMetadataAssetName(inputs.lora_name);
  if (safeName === undefined) {
    return;
  }

  const normalizedName = safeName.toLowerCase();
  if (seenLoraNames.has(normalizedName)) {
    return;
  }

  seenLoraNames.add(normalizedName);
  const loraItem: ParsedImageGenerationLora = {
    name: safeName,
  };

  const modelStrength = parseFiniteNumber(inputs.strength_model);
  if (modelStrength !== undefined) {
    loraItem.weight = modelStrength;
  }

  const clipStrength = parseFiniteNumber(inputs.strength_clip);
  if (clipStrength !== undefined) {
    loraItem.clipWeight = clipStrength;
  }

  collectedLoras.push(loraItem);
}

/**
 * 沿 `latent_image` 连线向上回溯空白潜空间节点以提取图像宽高。
 *
 * @param graph - ComfyUI 节点图
 * @param inputValue - `latent_image` 连线元组
 * @param depth - 当前深度
 * @param state - 遍历状态
 * @returns 提取出的合法宽高，未命中返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function traceLatentDimensions(
  graph: ComfyUiNodeGraph,
  inputValue: unknown,
  depth: number,
  state: ComfyUiTraceState,
): {
  width: number;
  height: number;
} | null {
  const linkedId = extractLinkedNodeId(inputValue);
  if (linkedId === null) {
    return null;
  }

  const node = graph[linkedId];
  if (node === undefined) {
    return null;
  }

  if (!enterNodeGuard(linkedId, depth, state)) {
    return null;
  }

  let dimensions: {
    width: number;
    height: number;
  } | null = null;

  if (LATENT_SIZE_CLASS_TYPES.has(node.class_type)) {
    const width = parseValidDimension(node.inputs.width);
    const height = parseValidDimension(node.inputs.height);
    if (width !== undefined && height !== undefined) {
      dimensions = {
        width,
        height,
      };
    }
  } else {
    const latentKeys = [
      "latent_image",
      "samples",
      "latent",
    ];
    for (const key of latentKeys) {
      if (key in node.inputs) {
        const upstream = traceLatentDimensions(
          graph,
          node.inputs[key],
          depth + 1,
          state,
        );
        if (upstream !== null) {
          dimensions = upstream;
          break;
        }
      }
    }
  }

  state.activePath.delete(linkedId);
  return dimensions;
}

/**
 * 在节点图中挑选最合适的主采样器节点（优先标准 KSampler/SamplerCustom，其次细节修复采样器）。
 *
 * @param graph - ComfyUI 节点图
 * @returns 主采样器节点或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function findPrimarySamplerNode(graph: ComfyUiNodeGraph): ComfyUiNode | null {
  const nodeIds = Object.keys(graph);
  let fallbackPrimarySampler: ComfyUiNode | null = null;
  let fallbackSecondarySampler: ComfyUiNode | null = null;

  for (const nodeId of nodeIds) {
    const node = graph[nodeId];
    if (PRIMARY_SAMPLER_CLASS_TYPES.has(node.class_type)) {
      const hasConditioningLink =
        node.inputs.positive !== undefined || node.inputs.guider !== undefined;
      if (hasConditioningLink) {
        return node;
      }

      if (fallbackPrimarySampler === null) {
        fallbackPrimarySampler = node;
      }
      continue;
    }

    if (
      fallbackSecondarySampler === null &&
      SECONDARY_SAMPLER_CLASS_TYPES.has(node.class_type)
    ) {
      fallbackSecondarySampler = node;
    }
  }

  if (fallbackPrimarySampler !== null) {
    return fallbackPrimarySampler;
  }

  return fallbackSecondarySampler;
}

/**
 * 当采样器链路未直接命中模型或尺寸时，回退扫描节点图中的加载器与空潜空间节点补齐基础信息。
 *
 * @param graph - ComfyUI 节点图
 * @param metadata - 待补齐的结构化元数据对象
 * @param seenLoraNames - 已收录 LoRA 小写名集合
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function fillFallbackGraphFields(
  graph: ComfyUiNodeGraph,
  metadata: ParsedImageGenerationMetadata,
  seenLoraNames: Set<string>,
): void {
  const nodeIds = Object.keys(graph);

  for (const nodeId of nodeIds) {
    const node = graph[nodeId];

    if (
      metadata.model === undefined &&
      CHECKPOINT_LOADER_CLASS_TYPES.has(node.class_type)
    ) {
      const rawName =
        node.inputs.ckpt_name ?? node.inputs.unet_name ?? node.inputs.model_name;
      if (typeof rawName === "string") {
        metadata.model = sanitizeMetadataAssetName(rawName);
      }
    }

    if (LORA_LOADER_CLASS_TYPES.has(node.class_type)) {
      appendLoraFromLoaderNode(node.inputs, metadata.loras, seenLoraNames);
    }

    if (
      metadata.width === undefined &&
      LATENT_SIZE_CLASS_TYPES.has(node.class_type)
    ) {
      const width = parseValidDimension(node.inputs.width);
      const height = parseValidDimension(node.inputs.height);
      if (width !== undefined && height !== undefined) {
        metadata.width = width;
        metadata.height = height;
        metadata.size = buildSizeLabel(width, height);
      }
    }
  }
}

/**
 * 解析 ComfyUI 节点图 JSON 文本，支持常见采样器与文本编码节点的有界链路追踪、环路保护与图规模上限守卫。
 *
 * @param rawText - 原始 JSON 文本（来自 PNG `prompt` 块或 EXIF `UserComment`）
 * @param containerFormat - 图片容器格式
 * @returns 解析结果（成功、非 ComfyUI 或安全拒绝）
 * @throws {never} 本函数不主动抛出异常
 */
export function parseComfyUiMetadataJson(
  rawText: string,
  containerFormat: ImageGenerationContainerFormat,
): ComfyUiParseOutcome {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith(JSON_OBJECT_PREFIX)) {
    return {
      kind: COMFYUI_OUTCOME_NOT_COMFYUI,
      warnings: [],
    };
  }

  if (measureUtf8ByteLength(trimmed) > IMAGE_METADATA_MAX_JSON_BYTES) {
    return {
      kind: IMAGE_METADATA_STATUS_REJECTED,
      reason: IMAGE_METADATA_REJECT_JSON_LIMIT_EXCEEDED,
      warnings: [],
    };
  }

  const parsedJson = parseJsonPreservingUnsafeIntegers(trimmed);
  if (parsedJson === undefined) {
    return {
      kind: COMFYUI_OUTCOME_NOT_COMFYUI,
      warnings: [],
    };
  }

  const graphExtraction = extractComfyUiGraph(parsedJson);
  if (graphExtraction.status === GRAPH_STATUS_NOT_COMFYUI) {
    return {
      kind: COMFYUI_OUTCOME_NOT_COMFYUI,
      warnings: [],
    };
  }

  if (graphExtraction.status === GRAPH_STATUS_REJECTED) {
    return {
      kind: IMAGE_METADATA_STATUS_REJECTED,
      reason: graphExtraction.reason,
      warnings: [],
    };
  }

  const graph = graphExtraction.graph;
  const warningSet = new Set<string>();
  const collectedLoras: ParsedImageGenerationLora[] = [];
  const seenLoraNames = new Set<string>();

  const metadata: ParsedImageGenerationMetadata = {
    source: IMAGE_METADATA_SOURCE_COMFYUI,
    containerFormat,
    positivePrompt: "",
    loras: collectedLoras,
  };

  const samplerNode = findPrimarySamplerNode(graph);
  if (samplerNode !== null) {
    populateFromSamplerNode(
      graph,
      samplerNode,
      metadata,
      seenLoraNames,
      warningSet,
    );
  }

  fillFallbackGraphFields(graph, metadata, seenLoraNames);

  const inlineLoras = extractInlineLorasFromPrompt(metadata.positivePrompt);
  for (const inlineLora of inlineLoras) {
    if (metadata.loras.length >= IMAGE_METADATA_MAX_LORAS) {
      break;
    }

    const key = inlineLora.name.toLowerCase();
    if (!seenLoraNames.has(key)) {
      seenLoraNames.add(key);
      metadata.loras.push(inlineLora);
    }
  }

  const hasUsefulContent =
    metadata.positivePrompt.length > 0 ||
    metadata.negativePrompt !== undefined ||
    metadata.model !== undefined ||
    metadata.steps !== undefined ||
    metadata.sampler !== undefined ||
    metadata.seed !== undefined;

  if (!hasUsefulContent) {
    return {
      kind: COMFYUI_OUTCOME_NOT_COMFYUI,
      warnings: Array.from(warningSet),
    };
  }

  return {
    kind: IMAGE_METADATA_STATUS_PARSED,
    metadata,
    warnings: Array.from(warningSet),
  };
}

/**
 * 从主采样器节点及其上下游连线提取正向/负向提示词、模型、LoRA、尺寸与采样参数。
 *
 * @param graph - ComfyUI 节点图
 * @param samplerNode - 主采样器节点
 * @param metadata - 待写入的结构化元数据对象
 * @param seenLoraNames - 已收录 LoRA 小写名集合
 * @param warningSet - 告警集合
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function populateFromSamplerNode(
  graph: ComfyUiNodeGraph,
  samplerNode: ComfyUiNode,
  metadata: ParsedImageGenerationMetadata,
  seenLoraNames: Set<string>,
  warningSet: Set<string>,
): void {
  const inputs = samplerNode.inputs;
  const guiderNode = resolveGuiderNode(graph, inputs.guider);

  const positiveInput = resolveFirstDefined(
    inputs.positive,
    guiderNode?.inputs.positive,
    guiderNode?.inputs.conditioning,
  );
  const negativeInput = resolveFirstDefined(
    inputs.negative,
    guiderNode?.inputs.negative,
  );

  if (positiveInput !== undefined) {
    metadata.positivePrompt = traceConditioningPrompt(
      graph,
      positiveInput,
      0,
      createTraceState(warningSet),
    );
  }

  if (negativeInput !== undefined) {
    const tracedNegative = traceConditioningPrompt(
      graph,
      negativeInput,
      0,
      createTraceState(warningSet),
    );
    if (tracedNegative.length > 0) {
      metadata.negativePrompt = tracedNegative;
    }
  }

  const modelInput = resolveFirstDefined(
    inputs.model,
    guiderNode?.inputs.model,
  );
  if (modelInput !== undefined) {
    metadata.model = traceModelAndLoras(
      graph,
      modelInput,
      0,
      createTraceState(warningSet),
      metadata.loras,
      seenLoraNames,
    );
  }

  const latentInput = resolveFirstDefined(
    inputs.latent_image,
    inputs.samples,
  );
  if (latentInput !== undefined) {
    const dims = traceLatentDimensions(
      graph,
      latentInput,
      0,
      createTraceState(warningSet),
    );
    if (dims !== null) {
      metadata.width = dims.width;
      metadata.height = dims.height;
      metadata.size = buildSizeLabel(dims.width, dims.height);
    }
  }

  const resolvedSteps = resolveScalarInput(
    graph,
    resolveFirstDefined(inputs.steps, inputs.sigmas),
    [
      "steps",
      "value",
      "int",
    ],
    0,
    createTraceState(warningSet),
  );
  metadata.steps = parsePositiveInteger(resolvedSteps);

  const resolvedCfg = resolveScalarInput(
    graph,
    resolveFirstDefined(inputs.cfg, guiderNode?.inputs.cfg),
    [
      "cfg",
      "value",
      "float",
    ],
    0,
    createTraceState(warningSet),
  );
  metadata.cfgScale = parseFiniteNumber(resolvedCfg);

  const resolvedSampler = resolveScalarInput(
    graph,
    resolveFirstDefined(inputs.sampler_name, inputs.sampler),
    [
      "sampler_name",
      "value",
      "string",
    ],
    0,
    createTraceState(warningSet),
  );
  if (typeof resolvedSampler === "string" && resolvedSampler.trim().length > 0) {
    metadata.sampler = resolvedSampler.trim();
  }

  const resolvedScheduler = resolveScalarInput(
    graph,
    resolveFirstDefined(inputs.scheduler, inputs.sigmas),
    [
      "scheduler",
      "value",
      "string",
    ],
    0,
    createTraceState(warningSet),
  );
  if (
    typeof resolvedScheduler === "string" &&
    resolvedScheduler.trim().length > 0
  ) {
    metadata.scheduler = resolvedScheduler.trim();
  }

  const resolvedSeed = resolveScalarInput(
    graph,
    resolveFirstDefined(inputs.seed, inputs.noise_seed, inputs.noise),
    [
      "noise_seed",
      "seed",
      "value",
      "int",
    ],
    0,
    createTraceState(warningSet),
  );
  metadata.seed = normalizeSeedValue(resolvedSeed);

  const resolvedDenoise = resolveScalarInput(
    graph,
    inputs.denoise,
    [
      "denoise",
      "value",
      "float",
    ],
    0,
    createTraceState(warningSet),
  );
  metadata.denoisingStrength = parseFiniteNumber(resolvedDenoise);
}

/**
 * 若采样器通过 `guider` 连线挂载了 `CFGGuider` / `BasicGuider`，返回该引导器节点。
 *
 * @param graph - ComfyUI 节点图
 * @param guiderInput - `guider` 连线值
 * @returns 目标引导器节点或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveGuiderNode(
  graph: ComfyUiNodeGraph,
  guiderInput: unknown,
): ComfyUiNode | undefined {
  const guiderId = extractLinkedNodeId(guiderInput);
  if (guiderId === null) {
    return undefined;
  }

  return graph[guiderId];
}

/**
 * 返回参数列表中首个非 `undefined` 的值。
 *
 * @param values - 候选值序列
 * @returns 首个已定义值或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveFirstDefined(...values: unknown[]): unknown {
  for (const value of values) {
    if (value !== undefined) {
      return value;
    }
  }

  return undefined;
}
