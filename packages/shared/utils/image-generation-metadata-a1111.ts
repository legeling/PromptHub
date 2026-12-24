import type {
  ImageGenerationContainerFormat,
  ParsedImageGenerationLora,
  ParsedImageGenerationMetadata,
} from "@prompthub/shared/types/image-generation-metadata";
import {
  buildSizeLabel,
  extractInlineLorasFromPrompt,
  IMAGE_METADATA_MAX_A1111_PARAM_PAIRS,
  IMAGE_METADATA_MAX_LORAS,
  IMAGE_METADATA_SOURCE_A1111,
  normalizeLineEndings,
  normalizeSeedValue,
  parseFiniteNumber,
  parsePositiveInteger,
  parseValidDimension,
  sanitizeMetadataAssetName,
} from "@prompthub/shared/utils/image-generation-metadata-limits";

const NEGATIVE_PROMPT_PREFIX_PATTERN = /^Negative prompt:\s*/i;
const SIZE_VALUE_PATTERN = /^(\d+)\s*x\s*(\d+)$/i;

const KEY_STEPS = "steps";
const KEY_SAMPLER = "sampler";
const KEY_SCHEDULE_TYPE = "schedule type";
const KEY_CFG_SCALE = "cfg scale";
const KEY_DISTILLED_CFG_SCALE = "distilled cfg scale";
const KEY_SEED = "seed";
const KEY_SIZE = "size";
const KEY_MODEL = "model";
const KEY_MODEL_HASH = "model hash";
const KEY_CLIP_SKIP = "clip skip";
const KEY_DENOISING_STRENGTH = "denoising strength";
const KEY_LORA_HASHES = "lora hashes";

const CORE_A1111_PARAMETER_KEYS = new Set<string>([
  KEY_STEPS,
  KEY_SAMPLER,
  KEY_SCHEDULE_TYPE,
  KEY_CFG_SCALE,
  KEY_DISTILLED_CFG_SCALE,
  KEY_SEED,
  KEY_SIZE,
  KEY_MODEL,
  KEY_MODEL_HASH,
  KEY_CLIP_SKIP,
  KEY_DENOISING_STRENGTH,
]);

const MINIMUM_CORE_A1111_KEYS = 2;
const MINIMUM_QUOTED_LENGTH = 2;
const TRAILING_TEMPLATE_LINE_PATTERN = /^(?:Negative\s+)?Template:\s*/i;

const DOUBLE_QUOTE_CHAR = "\"";
const BACKSLASH_CHAR = "\\";
const COMMA_CHAR = ",";
const COLON_CHAR = ":";
const OPEN_BRACE_CHAR = "{";
const CLOSE_BRACE_CHAR = "}";
const OPEN_BRACKET_CHAR = "[";
const CLOSE_BRACKET_CHAR = "]";

interface ParsedParameterPair {
  key: string;
  normalizedKey: string;
  value: string;
}

/**
 * 按引号与嵌套括号感知的方式拆分 A1111 参数行（逗号分隔的 `Key: Value` 列表），
 * 正确保留双引号字符串内部的逗号与冒号（例如 `Lora hashes: "a: 111, b: 222"`）。
 *
 * @param parameterLine - 原始参数行文本
 * @returns 拆分后的键值对列表
 * @throws {never} 本函数不主动抛出异常
 */
function tokenizeA1111ParameterLine(
  parameterLine: string,
): ParsedParameterPair[] {
  const segments: string[] = [];
  let currentChars: string[] = [];
  let inQuotes = false;
  let escaping = false;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let index = 0; index < parameterLine.length; index += 1) {
    const ch = parameterLine[index];

    if (escaping) {
      currentChars.push(ch);
      escaping = false;
      continue;
    }

    if (ch === BACKSLASH_CHAR && inQuotes) {
      currentChars.push(ch);
      escaping = true;
      continue;
    }

    if (ch === DOUBLE_QUOTE_CHAR) {
      inQuotes = !inQuotes;
      currentChars.push(ch);
      continue;
    }

    if (!inQuotes) {
      if (ch === OPEN_BRACE_CHAR) {
        braceDepth += 1;
      } else if (ch === CLOSE_BRACE_CHAR && braceDepth > 0) {
        braceDepth -= 1;
      } else if (ch === OPEN_BRACKET_CHAR) {
        bracketDepth += 1;
      } else if (ch === CLOSE_BRACKET_CHAR && bracketDepth > 0) {
        bracketDepth -= 1;
      } else if (
        ch === COMMA_CHAR &&
        braceDepth === 0 &&
        bracketDepth === 0
      ) {
        segments.push(currentChars.join(""));
        currentChars = [];
        if (segments.length >= IMAGE_METADATA_MAX_A1111_PARAM_PAIRS) {
          break;
        }
        continue;
      }
    }

    currentChars.push(ch);
  }

  if (
    currentChars.length > 0 &&
    segments.length < IMAGE_METADATA_MAX_A1111_PARAM_PAIRS
  ) {
    segments.push(currentChars.join(""));
  }

  const pairs: ParsedParameterPair[] = [];
  for (const segment of segments) {
    const colonIndex = segment.indexOf(COLON_CHAR);
    if (colonIndex <= 0) {
      continue;
    }

    const key = segment.slice(0, colonIndex).trim();
    const rawValue = segment.slice(colonIndex + 1).trim();
    if (key.length === 0 || rawValue.length === 0) {
      continue;
    }

    pairs.push({
      key,
      normalizedKey: key.toLowerCase(),
      value: stripOuterQuotes(rawValue),
    });
  }

  return pairs;
}

/**
 * 去除参数值外层成对双引号并还原常见转义字符。
 *
 * @param value - 原始参数值字符串
 * @returns 去除外层引号后的字符串
 * @throws {never} 本函数不主动抛出异常
 */
function stripOuterQuotes(value: string): string {
  if (
    value.length >= MINIMUM_QUOTED_LENGTH &&
    value.startsWith(DOUBLE_QUOTE_CHAR) &&
    value.endsWith(DOUBLE_QUOTE_CHAR)
  ) {
    return value
      .slice(1, value.length - 1)
      .replace(/\\"/g, DOUBLE_QUOTE_CHAR)
      .replace(/\\\\/g, BACKSLASH_CHAR)
      .trim();
  }

  return value;
}

/**
 * 统计参数对中命中的 A1111 核心字段数量，防止普通文本注释被误判为生图参数。
 *
 * @param pairs - 已拆分的参数键值对
 * @returns 命中的核心字段去重数量
 * @throws {never} 本函数不主动抛出异常
 */
function countCoreA1111Parameters(pairs: ParsedParameterPair[]): number {
  const matchedKeys = new Set<string>();

  for (const pair of pairs) {
    if (CORE_A1111_PARAMETER_KEYS.has(pair.normalizedKey)) {
      matchedKeys.add(pair.normalizedKey);
    }
  }

  return matchedKeys.size;
}

/**
 * 从文本末尾反向查找首个满足 A1111 特征的参数行索引及其解析结果。
 *
 * @param lines - 已按 `\n` 切分的所有文本行
 * @returns 命中返回行索引与键值对，否则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function findA1111ParameterLine(lines: string[]): {
  lineIndex: number;
  pairs: ParsedParameterPair[];
} | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmedLine = lines[index].trim();
    if (trimmedLine.length === 0) {
      continue;
    }

    const pairs = tokenizeA1111ParameterLine(trimmedLine);
    const coreCount = countCoreA1111Parameters(pairs);
    if (coreCount >= MINIMUM_CORE_A1111_KEYS) {
      return {
        lineIndex: index,
        pairs,
      };
    }

    if (TRAILING_TEMPLATE_LINE_PATTERN.test(trimmedLine)) {
      continue;
    }

    break;
  }

  return null;
}

/**
 * 解析 A1111 `Lora hashes` 参数并将哈希合并回已提取的 LoRA 列表，未出现的条目按顺序补充。
 *
 * @param loraHashesValue - `Lora hashes` 文本值（如 `detail_tweaker: abc123, style_v2: def456`）
 * @param loras - 已从正向提示词提取的 LoRA 可变列表
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function mergeLoraHashes(
  loraHashesValue: string,
  loras: ParsedImageGenerationLora[],
): void {
  const indexByName = new Map<string, ParsedImageGenerationLora>();
  for (const item of loras) {
    indexByName.set(item.name.toLowerCase(), item);
  }

  const hashEntries = loraHashesValue.split(COMMA_CHAR);
  for (const rawEntry of hashEntries) {
    const colonIndex = rawEntry.indexOf(COLON_CHAR);
    if (colonIndex <= 0) {
      continue;
    }

    const safeName = sanitizeMetadataAssetName(rawEntry.slice(0, colonIndex));
    const hashValue = rawEntry.slice(colonIndex + 1).trim();
    if (safeName === undefined || hashValue.length === 0) {
      continue;
    }

    const normalizedName = safeName.toLowerCase();
    const existing = indexByName.get(normalizedName);
    if (existing !== undefined) {
      existing.hash = hashValue;
      continue;
    }

    if (loras.length >= IMAGE_METADATA_MAX_LORAS) {
      break;
    }

    const created: ParsedImageGenerationLora = {
      name: safeName,
      hash: hashValue,
    };
    loras.push(created);
    indexByName.set(normalizedName, created);
  }
}

/**
 * 将正文段落拆分为正向提示词与可选的多行负向提示词（以 `Negative prompt:` 起始行分界）。
 *
 * @param promptLines - 参数行之前的全部文本行
 * @returns 拆分后的正负向提示词
 * @throws {never} 本函数不主动抛出异常
 */
function splitPositiveAndNegativePrompts(promptLines: string[]): {
  positivePrompt: string;
  negativePrompt?: string;
} {
  let negativeLineIndex = -1;

  for (let index = 0; index < promptLines.length; index += 1) {
    if (NEGATIVE_PROMPT_PREFIX_PATTERN.test(promptLines[index])) {
      negativeLineIndex = index;
      break;
    }
  }

  if (negativeLineIndex < 0) {
    return {
      positivePrompt: promptLines.join("\n").trim(),
    };
  }

  const positivePrompt = promptLines
    .slice(0, negativeLineIndex)
    .join("\n")
    .trim();
  const firstNegativeLine = promptLines[negativeLineIndex].replace(
    NEGATIVE_PROMPT_PREFIX_PATTERN,
    "",
  );
  const remainingNegativeLines = promptLines.slice(negativeLineIndex + 1);
  const negativePrompt = [
    firstNegativeLine,
    ...remainingNegativeLines,
  ]
    .join("\n")
    .trim();

  if (negativePrompt.length === 0) {
    return {
      positivePrompt,
    };
  }

  return {
    positivePrompt,
    negativePrompt,
  };
}

/**
 * 解析 Automatic1111 / Forge / SD WebUI 生成参数文本（来自 PNG `parameters` 块或 EXIF `UserComment`）。
 *
 * @param rawText - 原始参数文本
 * @param containerFormat - 图片容器格式
 * @returns 匹配为合法 A1111 元数据时返回结构化对象，否则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function parseA1111MetadataText(
  rawText: string,
  containerFormat: ImageGenerationContainerFormat,
): ParsedImageGenerationMetadata | null {
  const normalizedText = normalizeLineEndings(rawText).trim();
  if (normalizedText.length === 0) {
    return null;
  }

  const lines = normalizedText.split("\n");
  const parameterMatch = findA1111ParameterLine(lines);
  if (parameterMatch === null) {
    return null;
  }

  const promptLines = lines.slice(0, parameterMatch.lineIndex);
  const { positivePrompt, negativePrompt } = splitPositiveAndNegativePrompts(
    promptLines,
  );
  const loras = extractInlineLorasFromPrompt(positivePrompt);
  const rawParameters: Record<string, string> = {};

  const metadata: ParsedImageGenerationMetadata = {
    source: IMAGE_METADATA_SOURCE_A1111,
    containerFormat,
    positivePrompt,
    loras,
  };

  if (negativePrompt !== undefined) {
    metadata.negativePrompt = negativePrompt;
  }

  let distilledCfgScale: number | undefined;

  for (const pair of parameterMatch.pairs) {
    rawParameters[pair.key] = pair.value;

    if (pair.normalizedKey === KEY_STEPS) {
      metadata.steps = parsePositiveInteger(pair.value);
    } else if (pair.normalizedKey === KEY_SAMPLER) {
      metadata.sampler = pair.value;
    } else if (pair.normalizedKey === KEY_SCHEDULE_TYPE) {
      metadata.scheduler = pair.value;
    } else if (pair.normalizedKey === KEY_CFG_SCALE) {
      metadata.cfgScale = parseFiniteNumber(pair.value);
    } else if (pair.normalizedKey === KEY_DISTILLED_CFG_SCALE) {
      distilledCfgScale = parseFiniteNumber(pair.value);
    } else if (pair.normalizedKey === KEY_SEED) {
      metadata.seed = normalizeSeedValue(pair.value);
    } else if (pair.normalizedKey === KEY_SIZE) {
      const sizeMatch = SIZE_VALUE_PATTERN.exec(pair.value);
      if (sizeMatch !== null) {
        const width = parseValidDimension(sizeMatch[1]);
        const height = parseValidDimension(sizeMatch[2]);
        if (width !== undefined && height !== undefined) {
          metadata.width = width;
          metadata.height = height;
          metadata.size = buildSizeLabel(width, height);
        }
      }
    } else if (pair.normalizedKey === KEY_MODEL) {
      metadata.model = sanitizeMetadataAssetName(pair.value);
    } else if (pair.normalizedKey === KEY_MODEL_HASH) {
      metadata.modelHash = pair.value;
    } else if (pair.normalizedKey === KEY_CLIP_SKIP) {
      metadata.clipSkip = parsePositiveInteger(pair.value);
    } else if (pair.normalizedKey === KEY_DENOISING_STRENGTH) {
      metadata.denoisingStrength = parseFiniteNumber(pair.value);
    } else if (pair.normalizedKey === KEY_LORA_HASHES) {
      mergeLoraHashes(pair.value, loras);
    }
  }

  if (metadata.cfgScale === undefined && distilledCfgScale !== undefined) {
    metadata.cfgScale = distilledCfgScale;
  }

  if (Object.keys(rawParameters).length > 0) {
    metadata.rawParameters = rawParameters;
  }

  return metadata;
}
