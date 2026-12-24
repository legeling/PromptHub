import type { AIConfig } from "../../services/ai";
import { resolveScenarioAIConfig } from "../../services/ai-defaults";
import type {
  AIModelConfig,
  ModelRouteDefaults,
  ScenarioModelDefaults,
} from "../../stores/settings.store";
import {
  IMAGE_METADATA_SUMMARY_KEY_MODEL,
  IMAGE_METADATA_SUMMARY_KEY_SAMPLER,
  IMAGE_METADATA_SUMMARY_KEY_SIZE,
  stripAssetDirectoryPath,
  type DetectedImageGenerationMetadata,
} from "./image-generation-metadata-format";
import type { QuickAddGeneratedDraft } from "./quick-add-utils";

const OFFLINE_DRAFT_TITLE_MAX_LENGTH = 48;
const OFFLINE_DRAFT_TITLE_CLAUSE_SPLIT_PATTERN = /[\r\n,，;；。]+/;
const OFFLINE_DRAFT_FILE_EXTENSION_PATTERN = /\.[^./\\]+$/;
const OFFLINE_DRAFT_DESCRIPTION_SEPARATOR = " · ";
const PROMPT_TYPE_IMAGE = "image";

interface ResolveImagePromptReverseConfigOptions {
  aiModels: AIModelConfig[];
  scenarioModelDefaults: ScenarioModelDefaults;
  modelRouteDefaults?: ModelRouteDefaults;
  aiProvider: string;
  aiApiProtocol: AIConfig["apiProtocol"];
  aiApiKey: string;
  aiApiUrl: string;
  aiModel: string;
}

export interface ImagePromptReverseContext {
  folderNames: string;
  tagsString: string;
}

export const IMAGE_PROMPT_REVERSE_SYSTEM_PROMPT =
  "You reverse-engineer reference images into production-ready image generation prompts. Return only strict JSON.";

export function resolveImagePromptReverseConfig({
  aiModels,
  scenarioModelDefaults,
  modelRouteDefaults,
  aiProvider,
  aiApiProtocol,
  aiApiKey,
  aiApiUrl,
  aiModel,
}: ResolveImagePromptReverseConfigOptions): AIConfig | null {
  return resolveScenarioAIConfig({
    aiModels,
    scenarioModelDefaults,
    modelRouteDefaults,
    scenario: "imageReverse",
    type: "chat",
    requiredCapability: "vision",
    allowLegacyFallback: false,
    aiProvider,
    aiApiProtocol,
    aiApiKey,
    aiApiUrl,
    aiModel,
  });
}

export function buildImagePromptReverseInstruction(
  userInstruction: string,
  context: ImagePromptReverseContext,
): string {
  const normalizedInstruction = userInstruction.trim();

  return `你是一名资深 AI 生图 Prompt 设计师。请根据用户提供的参考图片，反推出一份可直接保存到 PromptHub 的 image Prompt，并只返回 JSON。

用户补充需求：
"""
${normalizedInstruction || "无补充需求，请主要依据图片内容反推。"}
"""

可用的文件夹列表：
${context.folderNames || "暂无文件夹"}

已知存在的标签（请优先复用这些标签）：
${context.tagsString}

请只返回以下 JSON 结构，不要输出 Markdown、解释或代码块：
{
  "title": "具体、可识别的标题，不超过20字，不要使用“图片提示词”等泛名",
  "promptType": "image",
  "systemPrompt": "",
  "userPrompt": "最终给生图模型使用的 Prompt 正文，必须完整、结构化、可直接执行，并保留少量 PromptHub 变量占位符",
  "description": "一句话描述用途，不超过50字",
  "suggestedFolder": "推荐的文件夹名称，如果没有合适的则返回 null",
  "tags": ["2-5 个标签，优先使用已存在标签"]
}

生成要求：
- userPrompt 必须是生图提示词，而不是图片说明或图像 caption。
- 按图像可见信息组织：主体、动作/姿态、场景、构图、镜头/视角、光线、色彩、材质、风格、质量词。
- userPrompt 必须使用 3-5 个 PromptHub 变量占位符，方便用户复用和智能变量填充；不要变量化所有细节。
- 优先使用这类变量名：{{subject}}、{{style}}、{{background}}、{{composition}}、{{lighting}}、{{color_palette}}、{{negative_prompt}}。
- 推荐把 userPrompt 写成可扫描的结构化段落或分号分组，而不是一整段无层次关键词堆叠。
- 对不确定信息使用视觉描述，不要臆测真实姓名、品牌、地点、艺术家姓名、版权角色或不可见背景。
- 如用户补充需求与图片冲突，以用户补充需求作为风格/用途方向，但不要歪曲图片主体。
- 如有必要，在 userPrompt 末尾加入 concise negative prompt / avoid 子句。
- 输出必须可直接粘贴到 Midjourney、Stable Diffusion、Flux 等生图模型中测试。
- 不要返回除 JSON 以外的任何内容。`;
}

/**
 * 为离线反推草稿推导简洁可读的默认标题：优先取正向词首段短语，否则回退文件名或默认标题。
 *
 * @param detected - 规范化后的离线图片元数据
 * @param fallbackTitle - 兜底默认标题
 * @returns 可直接编辑的草稿标题
 * @throws {never} 本函数不主动抛出异常
 */
function buildOfflineReverseDraftTitle(
  detected: DetectedImageGenerationMetadata,
  fallbackTitle: string,
): string {
  const positiveText = detected.metadata.positivePrompt.trim();
  if (positiveText.length > 0) {
    const clauses = positiveText.split(
      OFFLINE_DRAFT_TITLE_CLAUSE_SPLIT_PATTERN,
    );
    for (const clause of clauses) {
      const cleaned = clause.trim();
      if (cleaned.length > 0) {
        if (cleaned.length <= OFFLINE_DRAFT_TITLE_MAX_LENGTH) {
          return cleaned;
        }
        return cleaned.slice(0, OFFLINE_DRAFT_TITLE_MAX_LENGTH).trimEnd();
      }
    }
  }

  const safeBaseName = stripAssetDirectoryPath(detected.fileName).replace(
    OFFLINE_DRAFT_FILE_EXTENSION_PATTERN,
    "",
  );
  if (safeBaseName.length > 0) {
    return safeBaseName.slice(0, OFFLINE_DRAFT_TITLE_MAX_LENGTH);
  }

  return fallbackTitle;
}

/**
 * 构建用于以图反推弹窗单行描述字段的紧凑摘要。
 *
 * @param detected - 规范化后的离线图片元数据
 * @returns 单行描述摘要
 * @throws {never} 本函数不主动抛出异常
 */
function buildOfflineReverseDraftDescription(
  detected: DetectedImageGenerationMetadata,
): string {
  const parts: string[] = [detected.sourceLabel];
  for (const item of detected.summaryItems) {
    if (
      item.key === IMAGE_METADATA_SUMMARY_KEY_MODEL ||
      item.key === IMAGE_METADATA_SUMMARY_KEY_SAMPLER ||
      item.key === IMAGE_METADATA_SUMMARY_KEY_SIZE
    ) {
      parts.push(item.value);
    }
  }

  return parts.join(OFFLINE_DRAFT_DESCRIPTION_SEPARATOR);
}

/**
 * 根据离线识别到的 AI 生图元数据构建可直接编辑并保存的反推草稿。
 *
 * @param detected - 规范化后的离线图片元数据
 * @param fallbackTitle - 无可用正向词或文件名时的默认标题
 * @returns 可直接写入以图反推草稿态的对象
 * @throws {never} 本函数不主动抛出异常
 */
export function buildOfflineReverseDraft(
  detected: DetectedImageGenerationMetadata,
  fallbackTitle: string,
): QuickAddGeneratedDraft {
  return {
    title: buildOfflineReverseDraftTitle(detected, fallbackTitle),
    promptType: PROMPT_TYPE_IMAGE,
    systemPrompt: "",
    userPrompt: detected.metadata.positivePrompt.trim(),
    description: buildOfflineReverseDraftDescription(detected),
    suggestedFolder: null,
    tags: [detected.metadata.source],
  };
}
