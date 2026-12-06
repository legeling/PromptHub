import {
  MARKET_DEFAULTS,
  type PromptStoreEntryDetail,
  type PromptStoreIndexDocument,
} from "@prompthub/shared/types";

import { computeSha256Hex } from "../../src/market";

/** 最小合法 1x1 像素 PNG 测试字节夹具（仅限单测使用，严禁进入生产运行时）。 */
export const TEST_MINIMAL_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

/** 最小合法 1x1 PNG 对应的精确 SHA-256 摘要。 */
export const TEST_MINIMAL_PNG_SHA256 = computeSha256Hex(TEST_MINIMAL_PNG_BYTES);

/** 最小合法 1x1 PNG 对应的内联 Data URI。 */
export const TEST_MINIMAL_PNG_DATA_URI = `data:image/png;base64,${TEST_MINIMAL_PNG_BYTES.toString("base64")}`;

/**
 * 构造用于单元测试的最小多模态 Prompt Store 合成夹具集合（text / image / video 各 1 条）。
 *
 * @param options - 可选控制是否使用内联 dataUri（默认为 true；设为 false 可测试远端相对路径解析）
 * @returns 符合 `PromptStoreIndexDocument` 契约的测试索引
 */
export function buildTestPromptStoreFixtureIndex(
  options: {
    inlineDataUri?: boolean;
  } = {},
): PromptStoreIndexDocument {
  const useInline = options.inlineDataUri !== false;

  const textEntry: PromptStoreEntryDetail = {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    id: "fixture-code-review",
    version: "1.0.0",
    promptType: "text",
    title: {
      zh: "测试代码审查模板",
      en: "Fixture Code Review",
    },
    description: {
      zh: "用于测试检索与安装的文本模板",
      en: "Synthetic text prompt fixture for unit tests",
    },
    tags: ["coding", "review"],
    variableCount: 1,
    recommendedModels: ["GPT-4.1"],
    author: {
      name: "Test Fixture",
      url: "https://github.com/example/fixtures",
    },
    license: "CC-BY-4.0",
    trust: "curated",
    systemPrompt: {
      zh: "审查代码并指出关键缺陷。",
      en: "Review code and report defects.",
    },
    userPrompt: {
      zh: "请审查 {{language}} 代码。",
      en: "Review {{language}} code.",
    },
    variables: [
      {
        name: "language",
        defaultValue: "TypeScript",
        description: "编程语言",
        type: "text",
        required: true,
      },
    ],
    media: {},
    safetyWarnings: [],
  };

  let imageCoverUrl = "prompts/fixture-image-poster/media/cover.png";
  const imageMedia: PromptStoreEntryDetail["media"] = {
    cover: "prompts/fixture-image-poster/media/cover.png",
    coverSha256: TEST_MINIMAL_PNG_SHA256,
    examples: [
      {
        kind: "image",
        path: "prompts/fixture-image-poster/media/example-01.png",
        sha256: TEST_MINIMAL_PNG_SHA256,
        caption: "样例图",
        mimeType: "image/png",
      },
    ],
  };
  if (useInline) {
    imageCoverUrl = TEST_MINIMAL_PNG_DATA_URI;
    imageMedia.coverDataUri = TEST_MINIMAL_PNG_DATA_URI;
    if (imageMedia.examples !== undefined && imageMedia.examples[0] !== undefined) {
      imageMedia.examples[0].dataUri = TEST_MINIMAL_PNG_DATA_URI;
    }
  }

  const imageEntry: PromptStoreEntryDetail = {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    id: "fixture-image-poster",
    version: "1.0.0",
    promptType: "image",
    title: {
      zh: "测试极简海报",
      en: "Fixture Minimal Poster",
    },
    description: {
      zh: "用于测试图片媒体解析与落盘的合成夹具",
      en: "Synthetic image prompt fixture for media tests",
    },
    tags: ["image", "poster"],
    variableCount: 1,
    recommendedModels: ["Flux 1.1 Pro"],
    aspectRatio: "4:5",
    coverUrl: imageCoverUrl,
    coverSha256: TEST_MINIMAL_PNG_SHA256,
    author: {
      name: "Test Fixture",
      url: "https://github.com/example/fixtures",
    },
    license: "CC-BY-4.0",
    trust: "curated",
    systemPrompt: {
      zh: "生成简洁构图提示词。",
      en: "Generate clean composition prompt.",
    },
    userPrompt: {
      zh: "海报主题：{{headline}}",
      en: "Poster headline: {{headline}}",
    },
    variables: [
      {
        name: "headline",
        defaultValue: "TEST POSTER",
        description: "标题",
        type: "text",
        required: true,
      },
    ],
    media: imageMedia,
    safetyWarnings: [],
  };

  let videoCoverUrl = "prompts/fixture-video-aerial/media/cover.png";
  const videoMedia: PromptStoreEntryDetail["media"] = {
    cover: "prompts/fixture-video-aerial/media/cover.png",
    coverSha256: TEST_MINIMAL_PNG_SHA256,
    examples: [
      {
        kind: "video",
        path: "prompts/fixture-video-aerial/media/preview.mp4",
        poster: "prompts/fixture-video-aerial/media/cover.png",
        posterSha256: TEST_MINIMAL_PNG_SHA256,
        sha256: TEST_MINIMAL_PNG_SHA256,
        durationSec: 6,
        caption: "视频样例",
      },
    ],
  };
  if (useInline) {
    videoCoverUrl = TEST_MINIMAL_PNG_DATA_URI;
    videoMedia.coverDataUri = TEST_MINIMAL_PNG_DATA_URI;
  }

  const videoEntry: PromptStoreEntryDetail = {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    id: "fixture-video-aerial",
    version: "1.0.0",
    promptType: "video",
    title: {
      zh: "测试航拍镜头",
      en: "Fixture Aerial Video",
    },
    description: {
      zh: "用于测试视频元数据与封面解析的合成夹具",
      en: "Synthetic video prompt fixture",
    },
    tags: ["video", "aerial"],
    variableCount: 1,
    recommendedModels: ["Veo 3"],
    aspectRatio: "16:9",
    cameraMotion: "Slow crane-up",
    durationSec: 6,
    coverUrl: videoCoverUrl,
    coverSha256: TEST_MINIMAL_PNG_SHA256,
    author: {
      name: "Test Fixture",
      url: "https://github.com/example/fixtures",
    },
    license: "CC-BY-4.0",
    trust: "curated",
    systemPrompt: {
      zh: "描述平稳航拍运镜。",
      en: "Describe smooth aerial camera motion.",
    },
    userPrompt: {
      zh: "航拍 {{scene}}",
      en: "Aerial shot of {{scene}}",
    },
    variables: [
      {
        name: "scene",
        defaultValue: "coastline",
        description: "场景",
        type: "text",
        required: true,
      },
    ],
    media: videoMedia,
    safetyWarnings: [],
  };

  return {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    generatedAt: "2026-04-01T00:00:00.000Z",
    version: "1.0.0-fixture",
    items: [textEntry, imageEntry, videoEntry],
  };
}
