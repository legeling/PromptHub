/** 识别到的 AI 生图元数据来源。 */
export type ImageGenerationSource =
  | "a1111"
  | "comfyui"
  | "swarmui";

/** 识别到的底层图片容器格式。 */
export type ImageGenerationContainerFormat =
  | "png"
  | "jpeg"
  | "webp";

/** 离线图片元数据解析状态。 */
export type ImageGenerationMetadataStatus =
  | "parsed"
  | "no_metadata"
  | "rejected";

/** 畸形或超限输入的安全拒绝原因码。 */
export type ImageGenerationMetadataRejectReason =
  | "empty_input"
  | "input_too_large"
  | "unsupported_format"
  | "malformed_container"
  | "chunk_limit_exceeded"
  | "text_limit_exceeded"
  | "json_limit_exceeded"
  | "graph_limit_exceeded";

/** 解析得到的 LoRA 权重引用条目。 */
export interface ParsedImageGenerationLora {
  /** LoRA 名称（已剥离绝对路径前缀）。 */
  name: string;
  /** 模型主权重（如 `<lora:name:0.8>` 中的 `0.8`）。 */
  weight?: number;
  /** CLIP 权重（如 `<lora:name:0.8:0.5>` 中的 `0.5`）。 */
  clipWeight?: number;
  /** 可选 LoRA 哈希值（如 A1111 `Lora hashes` 字段）。 */
  hash?: string;
}

/** 统一结构化的 AI 生图离线元数据。 */
export interface ParsedImageGenerationMetadata {
  /** 元数据来源类型。 */
  source: ImageGenerationSource;
  /** 原始图片容器格式。 */
  containerFormat: ImageGenerationContainerFormat;
  /** 正向提示词。 */
  positivePrompt: string;
  /** 负向提示词（若存在）。 */
  negativePrompt?: string;
  /** 主模型名称（已剥离绝对路径前缀）。 */
  model?: string;
  /** 主模型哈希值（若存在）。 */
  modelHash?: string;
  /** 采样器名称（如 `DPM++ 2M`、`euler`）。 */
  sampler?: string;
  /** 调度器名称（如 `Karras`、`normal`）。 */
  scheduler?: string;
  /** 采样步数。 */
  steps?: number;
  /** 提示词引导系数（CFG Scale）。 */
  cfgScale?: number;
  /** 随机种子（以字符串保存，避免 64 位大整数精度丢失）。 */
  seed?: string;
  /** 图像宽度（像素）。 */
  width?: number;
  /** 图像高度（像素）。 */
  height?: number;
  /** 规范化尺寸文本（如 `1024x1536`）。 */
  size?: string;
  /** CLIP Skip 层数。 */
  clipSkip?: number;
  /** 重绘幅度（Denoising strength / denoise）。 */
  denoisingStrength?: number;
  /** 关联的 LoRA 列表。 */
  loras: ParsedImageGenerationLora[];
  /** 原始扩展参数键值对（仅保留已解析文本键值）。 */
  rawParameters?: Record<string, string>;
}

/** 成功解析出 AI 生图元数据的返回结构。 */
export interface ParsedImageGenerationMetadataResult {
  status: "parsed";
  containerFormat: ImageGenerationContainerFormat;
  metadata: ParsedImageGenerationMetadata;
  warnings: string[];
}

/** 普通图片或未识别到有效 AI 生成元数据的返回结构。 */
export interface NoImageGenerationMetadataResult {
  status: "no_metadata";
  containerFormat: ImageGenerationContainerFormat;
  metadata: null;
  warnings: string[];
}

/** 畸形、不支持或超限输入的安全拒绝返回结构。 */
export interface RejectedImageGenerationMetadataResult {
  status: "rejected";
  containerFormat: ImageGenerationContainerFormat | null;
  reason: ImageGenerationMetadataRejectReason;
  metadata: null;
  warnings: string[];
}

/** `parseImageGenerationMetadata` 的统一安全返回类型。 */
export type ImageGenerationMetadataParseResult =
  | ParsedImageGenerationMetadataResult
  | NoImageGenerationMetadataResult
  | RejectedImageGenerationMetadataResult;
