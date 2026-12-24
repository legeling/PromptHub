import assert from "node:assert/strict";
import test from "node:test";

import {
  formatImageGenerationMetadataNotes,
  IMAGE_METADATA_MAX_COMFYUI_NODES,
  IMAGE_METADATA_MAX_INPUT_BYTES,
  IMAGE_METADATA_MAX_PNG_CHUNKS,
  IMAGE_METADATA_MAX_TEXT_CHUNK_BYTES,
  parseImageGenerationMetadata,
} from "@prompthub/shared/utils/image-generation-metadata";

const UTF8_ENCODER = new TextEncoder();

const PNG_SIGNATURE_BYTES: readonly number[] = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
];
const PNG_IHDR_PAYLOAD_BYTES: readonly number[] = [
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x02, 0x00, 0x00, 0x00,
];
const PNG_MINIMAL_IDAT_PAYLOAD_BYTES: readonly number[] = [
  0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01,
];
const PNG_CHUNK_HEADER_AND_CRC_BYTES = 12;
const PNG_CHUNK_LENGTH_BYTES = 4;
const PNG_CHUNK_TYPE_BYTES = 4;
const PNG_CHUNK_CRC_BYTES = 4;

const JPEG_SOI_BYTES: readonly number[] = [0xff, 0xd8];
const JPEG_EOI_BYTES: readonly number[] = [0xff, 0xd9];
const JPEG_APP1_MARKER_BYTES: readonly number[] = [0xff, 0xe1];
const JPEG_SOS_MARKER_BYTES: readonly number[] = [0xff, 0xda];
const JPEG_MINIMAL_SOS_AND_SCAN_BYTES: readonly number[] = [
  0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00,
  0x3f, 0x00, 0x12, 0xff, 0x00, 0xff, 0xd0, 0x34,
];
const JPEG_LENGTH_FIELD_BYTES = 2;

const EXIF_PREFIX_BYTES: readonly number[] = [
  0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
];
const TIFF_HEADER_BYTES = 8;
const TIFF_MAGIC_VALUE = 0x002a;
const TIFF_IFD_COUNT_BYTES = 2;
const TIFF_IFD_ENTRY_BYTES = 12;
const TIFF_NEXT_IFD_BYTES = 4;
const TIFF_TAG_EXIF_IFD = 0x8769;
const TIFF_TAG_USER_COMMENT = 0x9286;
const TIFF_TYPE_LONG = 4;
const TIFF_TYPE_UNDEFINED = 7;

const USER_COMMENT_ASCII_PREFIX: readonly number[] = [
  0x41, 0x53, 0x43, 0x49, 0x49, 0x00, 0x00, 0x00,
];
const USER_COMMENT_UNICODE_PREFIX: readonly number[] = [
  0x55, 0x4e, 0x49, 0x43, 0x4f, 0x44, 0x45, 0x00,
];

const WEBP_HEADER_BYTES = 12;
const WEBP_RIFF_TAG = "RIFF";
const WEBP_FORMAT_TAG = "WEBP";
const WEBP_VP8_TAG = "VP8 ";
const WEBP_VP8L_TAG = "VP8L";
const WEBP_VP8X_TAG = "VP8X";
const WEBP_ANIM_TAG = "ANIM";
const WEBP_ANMF_TAG = "ANMF";
const WEBP_EXIF_TAG = "EXIF";
const WEBP_CHUNK_HEADER_BYTES = 8;
const WEBP_RIFF_BASE_OFFSET = 8;
const WEBP_VP8X_EXIF_FLAG = 0x08;
const WEBP_VP8X_ANIM_AND_EXIF_FLAGS = 0x0a;
const WEBP_ANMF_HEADER_BYTES = 16;

const BYTE_PADDING_DIVISOR = 2;
const UTF16_UNIT_BYTES = 2;
const SAMPLE_MINIMAL_VP8_PAYLOAD: readonly number[] = [
  0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00,
];

/**
 * 将多个 `Uint8Array` 按顺序拼接为单个连续字节数组。
 *
 * @param parts - 待拼接的字节片段列表
 * @returns 拼接后的新 `Uint8Array`
 * @throws {never} 本函数不主动抛出异常
 */
function concatBytes(parts: Uint8Array[]): Uint8Array {
  let totalLength = 0;
  for (const part of parts) {
    totalLength += part.byteLength;
  }

  const output = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of parts) {
    output.set(part, cursor);
    cursor += part.byteLength;
  }

  return output;
}

/**
 * 编码 ASCII 字符串为单字节 `Uint8Array`。
 *
 * @param text - ASCII 字符串
 * @returns 编码后的字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function encodeAscii(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index) & 0xff;
  }

  return bytes;
}

/**
 * 编码字符串为指定字节序的 UTF-16 字节数组。
 *
 * @param text - 待编码 Unicode 文本
 * @param littleEndian - `true` 为 UTF-16LE，`false` 为 UTF-16BE
 * @returns UTF-16 字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function encodeUtf16(text: string, littleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(text.length * UTF16_UNIT_BYTES);
  const view = new DataView(bytes.buffer);

  for (let index = 0; index < text.length; index += 1) {
    view.setUint16(index * UTF16_UNIT_BYTES, text.charCodeAt(index), littleEndian);
  }

  return bytes;
}

/**
 * 构造标准 PNG chunk 二进制块（含大端长度、4 字节类型、数据体与占位 CRC）。
 *
 * @param chunkType - 4 字符 ASCII chunk 类型
 * @param payload - chunk 数据体
 * @returns 完整 PNG chunk 字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildPngChunk(chunkType: string, payload: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(
    PNG_CHUNK_HEADER_AND_CRC_BYTES + payload.byteLength,
  );
  const view = new DataView(chunk.buffer);
  view.setUint32(0, payload.byteLength, false);
  chunk.set(encodeAscii(chunkType), PNG_CHUNK_LENGTH_BYTES);
  chunk.set(payload, PNG_CHUNK_LENGTH_BYTES + PNG_CHUNK_TYPE_BYTES);
  return chunk;
}

/**
 * 构造 PNG `tEXt` 文本块。
 *
 * @param keyword - 块关键字
 * @param text - 文本正文
 * @returns PNG `tEXt` chunk 字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildPngTextChunk(keyword: string, text: string): Uint8Array {
  const payload = concatBytes([
    encodeAscii(keyword),
    new Uint8Array([0x00]),
    UTF8_ENCODER.encode(text),
  ]);
  return buildPngChunk("tEXt", payload);
}

/**
 * 构造 PNG `iTXt` 国际化文本块（支持指定压缩标记位）。
 *
 * @param keyword - 块关键字
 * @param text - UTF-8 文本正文
 * @param compressionFlag - `0` 为未压缩，`1` 为压缩标记
 * @returns PNG `iTXt` chunk 字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildPngInternationalTextChunk(
  keyword: string,
  text: string,
  compressionFlag: number,
): Uint8Array {
  const payload = concatBytes([
    encodeAscii(keyword),
    new Uint8Array([
      0x00,
      compressionFlag,
      0x00,
      0x00,
      0x00,
    ]),
    UTF8_ENCODER.encode(text),
  ]);
  return buildPngChunk("iTXt", payload);
}

/**
 * 构造 PNG `zTXt` 压缩文本块。
 *
 * @param keyword - 块关键字
 * @param compressedPayload - 压缩数据载荷
 * @returns PNG `zTXt` chunk 字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildPngZtxtChunk(
  keyword: string,
  compressedPayload: Uint8Array,
): Uint8Array {
  const payload = concatBytes([
    encodeAscii(keyword),
    new Uint8Array([
      0x00,
      0x00,
    ]),
    compressedPayload,
  ]);
  return buildPngChunk("zTXt", payload);
}

/**
 * 组装完整合法的最小 PNG 文件（含 PNG 签名、`IHDR`、自定义 chunks 与 `IEND`）。
 *
 * @param extraChunks - 附加元数据 chunk 列表
 * @returns 完整 PNG 二进制字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildPngFile(extraChunks: Uint8Array[]): Uint8Array {
  return concatBytes([
    new Uint8Array(PNG_SIGNATURE_BYTES),
    buildPngChunk("IHDR", new Uint8Array(PNG_IHDR_PAYLOAD_BYTES)),
    ...extraChunks,
    buildPngChunk("IDAT", new Uint8Array(PNG_MINIMAL_IDAT_PAYLOAD_BYTES)),
    buildPngChunk("IEND", new Uint8Array(0)),
  ]);
}

/**
 * 构造包含 IFD0 → Exif SubIFD → `UserComment` 的标准 TIFF 二进制块。
 *
 * @param userCommentBytes - 含 8 字节编码前缀的 `UserComment` 原始载荷
 * @param littleEndian - `true` 为 `II` 小端序，`false` 为 `MM` 大端序
 * @returns 完整 TIFF 字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildTiffWithUserComment(
  userCommentBytes: Uint8Array,
  littleEndian: boolean,
): Uint8Array {
  const ifd0Offset = TIFF_HEADER_BYTES;
  const ifd0Size =
    TIFF_IFD_COUNT_BYTES + TIFF_IFD_ENTRY_BYTES + TIFF_NEXT_IFD_BYTES;
  const exifIfdOffset = ifd0Offset + ifd0Size;
  const exifIfdSize =
    TIFF_IFD_COUNT_BYTES + TIFF_IFD_ENTRY_BYTES + TIFF_NEXT_IFD_BYTES;
  const commentValueOffset = exifIfdOffset + exifIfdSize;
  const totalBytes = commentValueOffset + userCommentBytes.byteLength;

  const buffer = new Uint8Array(totalBytes);
  const view = new DataView(buffer.buffer);

  if (littleEndian) {
    buffer[0] = 0x49;
    buffer[1] = 0x49;
  } else {
    buffer[0] = 0x4d;
    buffer[1] = 0x4d;
  }

  view.setUint16(2, TIFF_MAGIC_VALUE, littleEndian);
  view.setUint32(4, ifd0Offset, littleEndian);

  view.setUint16(ifd0Offset, 1, littleEndian);
  const ifd0EntryOffset = ifd0Offset + TIFF_IFD_COUNT_BYTES;
  view.setUint16(ifd0EntryOffset, TIFF_TAG_EXIF_IFD, littleEndian);
  view.setUint16(ifd0EntryOffset + 2, TIFF_TYPE_LONG, littleEndian);
  view.setUint32(ifd0EntryOffset + 4, 1, littleEndian);
  view.setUint32(ifd0EntryOffset + 8, exifIfdOffset, littleEndian);
  view.setUint32(ifd0EntryOffset + TIFF_IFD_ENTRY_BYTES, 0, littleEndian);

  view.setUint16(exifIfdOffset, 1, littleEndian);
  const exifEntryOffset = exifIfdOffset + TIFF_IFD_COUNT_BYTES;
  view.setUint16(exifEntryOffset, TIFF_TAG_USER_COMMENT, littleEndian);
  view.setUint16(exifEntryOffset + 2, TIFF_TYPE_UNDEFINED, littleEndian);
  view.setUint32(exifEntryOffset + 4, userCommentBytes.byteLength, littleEndian);
  view.setUint32(exifEntryOffset + 8, commentValueOffset, littleEndian);
  view.setUint32(exifEntryOffset + TIFF_IFD_ENTRY_BYTES, 0, littleEndian);

  buffer.set(userCommentBytes, commentValueOffset);
  return buffer;
}

/**
 * 组装携带 `APP1` EXIF 段的最小合法 JPEG 二进制文件。
 *
 * @param tiffBytes - TIFF 二进制载荷
 * @returns 完整 JPEG 二进制字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildJpegWithExif(tiffBytes: Uint8Array): Uint8Array {
  const app1Payload = concatBytes([
    new Uint8Array(EXIF_PREFIX_BYTES),
    tiffBytes,
  ]);
  const lengthBytes = new Uint8Array(JPEG_LENGTH_FIELD_BYTES);
  const lengthView = new DataView(lengthBytes.buffer);
  lengthView.setUint16(
    0,
    app1Payload.byteLength + JPEG_LENGTH_FIELD_BYTES,
    false,
  );

  return concatBytes([
    new Uint8Array(JPEG_SOI_BYTES),
    new Uint8Array(JPEG_APP1_MARKER_BYTES),
    lengthBytes,
    app1Payload,
    new Uint8Array(JPEG_MINIMAL_SOS_AND_SCAN_BYTES),
    new Uint8Array(JPEG_EOI_BYTES),
  ]);
}

/**
 * 构造单个 RIFF chunk（含偶数字节对齐补齐）。
 *
 * @param fourCc - 4 字符 chunk 类型
 * @param payload - chunk 原始数据
 * @returns 完整 RIFF chunk 字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildRiffChunk(fourCc: string, payload: Uint8Array): Uint8Array {
  let padBytes = 0;
  if (payload.byteLength % BYTE_PADDING_DIVISOR !== 0) {
    padBytes = 1;
  }

  const chunk = new Uint8Array(
    WEBP_CHUNK_HEADER_BYTES + payload.byteLength + padBytes,
  );
  const view = new DataView(chunk.buffer);
  chunk.set(encodeAscii(fourCc), 0);
  view.setUint32(4, payload.byteLength, true);
  chunk.set(payload, WEBP_CHUNK_HEADER_BYTES);
  return chunk;
}

/**
 * 组装携带可选 `EXIF` chunk 的最小合法 WebP 二进制文件。
 *
 * @param exifChunkPayload - 可选 `EXIF` chunk 载荷
 * @returns 完整 WebP 二进制字节数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildWebpFile(exifChunkPayload: Uint8Array | null): Uint8Array {
  const chunks: Uint8Array[] = [
    buildRiffChunk(WEBP_VP8_TAG, new Uint8Array(SAMPLE_MINIMAL_VP8_PAYLOAD)),
  ];
  if (exifChunkPayload !== null) {
    chunks.push(buildRiffChunk(WEBP_EXIF_TAG, exifChunkPayload));
  }

  const body = concatBytes(chunks);
  const header = new Uint8Array(WEBP_HEADER_BYTES);
  const headerView = new DataView(header.buffer);
  header.set(encodeAscii(WEBP_RIFF_TAG), 0);
  headerView.setUint32(4, body.byteLength + 4, true);
  header.set(encodeAscii(WEBP_FORMAT_TAG), WEBP_RIFF_BASE_OFFSET);

  return concatBytes([
    header,
    body,
  ]);
}

test("parses PNG tEXt Automatic1111 multiline prompts, quoted parameters, and LoRAs", () => {
  const a1111Text = [
    "masterpiece, best quality, 1girl,",
    "cyberpunk neon rain street, <lora:detail_tweaker:0.8:0.5>, <lora:cyber_style:0.65>",
    "Negative prompt: lowres, bad anatomy,",
    "blurry, watermark",
    "Steps: 28, Sampler: DPM++ 2M, Schedule type: Karras, CFG scale: 7.5, Seed: 987654321012345678, Size: 1024x1536, Model hash: 6ce0161689, Model: realisticVision_v51, Denoising strength: 0.45, Clip skip: 2, Hires prompt: \"cinematic, dramatic lighting\", Lora hashes: \"detail_tweaker: abc123def456, extra_lora: 998877665544\"",
    "Template: masterpiece, {rain|snow}",
  ].join("\n");

  const pngBytes = buildPngFile([
    buildPngTextChunk("parameters", a1111Text),
  ]);
  const result = parseImageGenerationMetadata(pngBytes);

  assert.equal(result.status, "parsed");
  assert.equal(result.containerFormat, "png");
  assert.equal(result.metadata.source, "a1111");
  assert.equal(
    result.metadata.positivePrompt,
    "masterpiece, best quality, 1girl,\ncyberpunk neon rain street, <lora:detail_tweaker:0.8:0.5>, <lora:cyber_style:0.65>",
  );
  assert.equal(
    result.metadata.negativePrompt,
    "lowres, bad anatomy,\nblurry, watermark",
  );
  assert.equal(result.metadata.steps, 28);
  assert.equal(result.metadata.sampler, "DPM++ 2M");
  assert.equal(result.metadata.scheduler, "Karras");
  assert.equal(result.metadata.cfgScale, 7.5);
  assert.equal(result.metadata.seed, "987654321012345678");
  assert.equal(result.metadata.width, 1024);
  assert.equal(result.metadata.height, 1536);
  assert.equal(result.metadata.size, "1024x1536");
  assert.equal(result.metadata.model, "realisticVision_v51");
  assert.equal(result.metadata.modelHash, "6ce0161689");
  assert.equal(result.metadata.clipSkip, 2);
  assert.equal(result.metadata.denoisingStrength, 0.45);
  assert.equal(
    result.metadata.rawParameters?.["Hires prompt"],
    "cinematic, dramatic lighting",
  );
  assert.deepEqual(result.metadata.loras, [
    {
      name: "detail_tweaker",
      weight: 0.8,
      clipWeight: 0.5,
      hash: "abc123def456",
    },
    {
      name: "cyber_style",
      weight: 0.65,
    },
    {
      name: "extra_lora",
      hash: "998877665544",
    },
  ]);

  const bufferResult = parseImageGenerationMetadata(pngBytes.buffer);
  assert.equal(bufferResult.status, "parsed");
  assert.equal(bufferResult.metadata.model, "realisticVision_v51");
});

test("parses PNG iTXt UTF-8 metadata and safely skips compressed iTXt and zTXt chunks", () => {
  const utf8Parameters = [
    "赛博朋克雨夜霓虹街道，少女撑伞，超高清细节",
    "Negative prompt: 模糊，低画质，多余手指",
    "Steps: 24, Sampler: Euler a, CFG scale: 6, Seed: 424242, Size: 832x1216, Model: animeMix_v3",
  ].join("\n");

  const compressedMixedPng = buildPngFile([
    buildPngInternationalTextChunk("parameters", "compressed-placeholder", 1),
    buildPngZtxtChunk("Comment", new Uint8Array([0x78, 0x9c, 0x03, 0x00])),
    buildPngInternationalTextChunk("parameters", utf8Parameters, 0),
  ]);

  const mixedResult = parseImageGenerationMetadata(compressedMixedPng);
  assert.equal(mixedResult.status, "parsed");
  assert.equal(
    mixedResult.metadata.positivePrompt,
    "赛博朋克雨夜霓虹街道，少女撑伞，超高清细节",
  );
  assert.equal(mixedResult.metadata.negativePrompt, "模糊，低画质，多余手指");
  assert.equal(mixedResult.metadata.size, "832x1216");
  assert.ok(mixedResult.warnings.includes("skipped_compressed_itxt:parameters"));
  assert.ok(mixedResult.warnings.includes("skipped_compressed_ztxt:Comment"));

  const compressedOnlyPng = buildPngFile([
    buildPngInternationalTextChunk("parameters", "compressed-only", 1),
    buildPngZtxtChunk("prompt", new Uint8Array([0x78, 0x9c, 0x01, 0x00])),
  ]);
  const compressedOnlyResult = parseImageGenerationMetadata(compressedOnlyPng);
  assert.equal(compressedOnlyResult.status, "no_metadata");
  assert.equal(compressedOnlyResult.containerFormat, "png");
  assert.ok(
    compressedOnlyResult.warnings.includes("skipped_compressed_itxt:parameters"),
  );
  assert.ok(
    compressedOnlyResult.warnings.includes("skipped_compressed_ztxt:prompt"),
  );
});

test("parses JPEG EXIF UserComment in ASCII, UTF-16BE (MM), and UTF-16LE (II)", () => {
  const asciiA1111 = [
    "minimalist architectural photography, golden hour",
    "Negative prompt: people, text",
    "Steps: 20, Sampler: DPM++ SDE, CFG scale: 6.5, Seed: 1001, Size: 1024x1024, Model: archV2",
  ].join("\n");
  const asciiComment = concatBytes([
    new Uint8Array(USER_COMMENT_ASCII_PREFIX),
    encodeAscii(asciiA1111),
  ]);
  const asciiJpeg = buildJpegWithExif(
    buildTiffWithUserComment(asciiComment, true),
  );
  const asciiResult = parseImageGenerationMetadata(asciiJpeg);
  assert.equal(asciiResult.status, "parsed");
  assert.equal(asciiResult.containerFormat, "jpeg");
  assert.equal(asciiResult.metadata.source, "a1111");
  assert.equal(asciiResult.metadata.model, "archV2");
  assert.equal(asciiResult.metadata.steps, 20);

  const unicodePromptBe = [
    "水墨江南烟雨小桥，电影级构图",
    "Negative prompt: 现代建筑，水印",
    "Steps: 30, Sampler: Euler, CFG scale: 5.5, Seed: 20261223, Size: 1280x720, Model: inkFlux",
  ].join("\n");
  const beComment = concatBytes([
    new Uint8Array(USER_COMMENT_UNICODE_PREFIX),
    encodeUtf16(unicodePromptBe, false),
  ]);
  const beJpeg = buildJpegWithExif(buildTiffWithUserComment(beComment, false));
  const beResult = parseImageGenerationMetadata(beJpeg);
  assert.equal(beResult.status, "parsed");
  assert.equal(beResult.containerFormat, "jpeg");
  assert.equal(beResult.metadata.positivePrompt, "水墨江南烟雨小桥，电影级构图");
  assert.equal(beResult.metadata.negativePrompt, "现代建筑，水印");
  assert.equal(beResult.metadata.model, "inkFlux");

  const unicodePromptLe = [
    "清晨森林阳光穿透薄雾，胶片颗粒感",
    "Negative prompt: 过曝，塑料感",
    "Steps: 22, Sampler: UniPC, CFG scale: 7, Seed: 778899, Size: 896x1152, Model: filmDream",
  ].join("\n");
  const leComment = concatBytes([
    new Uint8Array(USER_COMMENT_UNICODE_PREFIX),
    encodeUtf16(unicodePromptLe, true),
  ]);
  const leJpeg = buildJpegWithExif(buildTiffWithUserComment(leComment, true));
  const leResult = parseImageGenerationMetadata(leJpeg);
  assert.equal(leResult.status, "parsed");
  assert.equal(leResult.containerFormat, "jpeg");
  assert.equal(
    leResult.metadata.positivePrompt,
    "清晨森林阳光穿透薄雾，胶片颗粒感",
  );
  assert.equal(leResult.metadata.negativePrompt, "过曝，塑料感");
  assert.equal(leResult.metadata.sampler, "UniPC");

  const piexifStyleJpeg = buildJpegWithExif(
    buildTiffWithUserComment(beComment, true),
  );
  const piexifResult = parseImageGenerationMetadata(piexifStyleJpeg);
  assert.equal(piexifResult.status, "parsed");
  assert.equal(piexifResult.metadata.model, "inkFlux");
});

test("parses WebP RIFF EXIF chunk both with and without Exif\\0\\0 prefix", () => {
  const a1111Text = [
    "studio portrait, softbox rim light",
    "Negative prompt: noisy, cartoon",
    "Steps: 25, Sampler: DPM++ 2M SDE, CFG scale: 5, Seed: 314159, Size: 768x1024, Model: portraitXL",
  ].join("\n");
  const tiffWithPrefix = buildTiffWithUserComment(
    concatBytes([
      new Uint8Array(USER_COMMENT_UNICODE_PREFIX),
      encodeUtf16(a1111Text, true),
    ]),
    true,
  );
  const webpWithPrefix = buildWebpFile(
    concatBytes([
      new Uint8Array(EXIF_PREFIX_BYTES),
      tiffWithPrefix,
    ]),
  );
  const withPrefixResult = parseImageGenerationMetadata(webpWithPrefix);
  assert.equal(withPrefixResult.status, "parsed");
  assert.equal(withPrefixResult.containerFormat, "webp");
  assert.equal(withPrefixResult.metadata.source, "a1111");
  assert.equal(withPrefixResult.metadata.model, "portraitXL");
  assert.equal(withPrefixResult.metadata.size, "768x1024");

  const swarmJson = JSON.stringify({
    sui_image_params: {
      prompt: "isometric miniature bookstore, warm glow",
      negativeprompt: "dark, blurry",
      model: "flux1-dev.safetensors",
      steps: 26,
      cfgscale: 3.5,
      seed: "998877665544332211",
      sampler: "euler",
      scheduler: "simple",
      width: 1024,
      height: 1024,
    },
  });
  const rawTiffWithoutPrefix = buildTiffWithUserComment(
    concatBytes([
      new Uint8Array(USER_COMMENT_ASCII_PREFIX),
      encodeAscii(swarmJson),
    ]),
    false,
  );
  const webpWithoutPrefix = buildWebpFile(rawTiffWithoutPrefix);
  const withoutPrefixResult = parseImageGenerationMetadata(webpWithoutPrefix);
  assert.equal(withoutPrefixResult.status, "parsed");
  assert.equal(withoutPrefixResult.containerFormat, "webp");
  assert.equal(withoutPrefixResult.metadata.source, "swarmui");
  assert.equal(
    withoutPrefixResult.metadata.positivePrompt,
    "isometric miniature bookstore, warm glow",
  );
  assert.equal(withoutPrefixResult.metadata.seed, "998877665544332211");
});

test("parses realistic ComfyUI multi-node graphs including KSampler, LoraLoader, SDXL/Flux, and cycle guards", () => {
  const comfyGraph = {
    "1": {
      class_type: "CheckpointLoaderSimple",
      inputs: {
        ckpt_name: "/Users/alice/ComfyUI/models/checkpoints/juggernautXL_v9.safetensors",
      },
    },
    "2": {
      class_type: "LoraLoader",
      inputs: {
        model: ["1", 0],
        clip: ["1", 1],
        lora_name: "C:\\Users\\alice\\loras\\cinematic_light.safetensors",
        strength_model: 0.75,
        strength_clip: 0.6,
      },
    },
    "3": {
      class_type: "StringLiteral",
      inputs: {
        string: "ancient library floating in clouds, volumetric rays",
      },
    },
    "4": {
      class_type: "CLIPTextEncode",
      inputs: {
        clip: ["2", 1],
        text: ["3", 0],
      },
    },
    "5": {
      class_type: "CLIPTextEncode",
      inputs: {
        clip: ["2", 1],
        text: "lowres, artifacts, cropped",
      },
    },
    "6": {
      class_type: "EmptyLatentImage",
      inputs: {
        width: 1024,
        height: 1536,
        batch_size: 1,
      },
    },
    "7": {
      class_type: "KSampler",
      inputs: {
        model: ["2", 0],
        positive: ["4", 0],
        negative: ["5", 0],
        latent_image: ["6", 0],
        steps: 32,
        cfg: 6.5,
        sampler_name: "dpmpp_2m_sde",
        scheduler: "karras",
        seed: 5566778899,
        denoise: 1,
      },
    },
  };

  const pngBytes = buildPngFile([
    buildPngTextChunk("prompt", JSON.stringify(comfyGraph)),
  ]);
  const result = parseImageGenerationMetadata(pngBytes);

  assert.equal(result.status, "parsed");
  assert.equal(result.metadata.source, "comfyui");
  assert.equal(
    result.metadata.positivePrompt,
    "ancient library floating in clouds, volumetric rays",
  );
  assert.equal(result.metadata.negativePrompt, "lowres, artifacts, cropped");
  assert.equal(result.metadata.model, "juggernautXL_v9.safetensors");
  assert.equal(result.metadata.steps, 32);
  assert.equal(result.metadata.cfgScale, 6.5);
  assert.equal(result.metadata.sampler, "dpmpp_2m_sde");
  assert.equal(result.metadata.scheduler, "karras");
  assert.equal(result.metadata.seed, "5566778899");
  assert.equal(result.metadata.size, "1024x1536");
  assert.deepEqual(result.metadata.loras, [
    {
      name: "cinematic_light.safetensors",
      weight: 0.75,
      clipWeight: 0.6,
    },
  ]);

  const fluxGraph = {
    "10": {
      class_type: "UNETLoader",
      inputs: {
        unet_name: "flux1-dev-fp8.safetensors",
      },
    },
    "11": {
      class_type: "CLIPTextEncodeFlux",
      inputs: {
        clip_l: "minimalist glass house in snow",
        t5xxl: "minimalist glass house in deep snow, warm interior lights, twilight",
      },
    },
    "12": {
      class_type: "ConditioningZeroOut",
      inputs: {
        conditioning: ["11", 0],
      },
    },
    "13": {
      class_type: "CFGGuider",
      inputs: {
        model: ["10", 0],
        positive: ["11", 0],
        negative: ["12", 0],
        cfg: 1,
      },
    },
    "14": {
      class_type: "KSamplerSelect",
      inputs: {
        sampler_name: "euler",
      },
    },
    "15": {
      class_type: "BasicScheduler",
      inputs: {
        scheduler: "simple",
        steps: 20,
      },
    },
    "16": {
      class_type: "RandomNoise",
      inputs: {
        noise_seed: 123456789,
      },
    },
    "17": {
      class_type: "EmptySD3LatentImage",
      inputs: {
        width: 1152,
        height: 896,
      },
    },
    "18": {
      class_type: "SamplerCustomAdvanced",
      inputs: {
        noise: ["16", 0],
        guider: ["13", 0],
        sampler: ["14", 0],
        sigmas: ["15", 0],
        latent_image: ["17", 0],
      },
    },
  };
  const fluxPng = buildPngFile([
    buildPngTextChunk("prompt", JSON.stringify(fluxGraph)),
  ]);
  const fluxResult = parseImageGenerationMetadata(fluxPng);
  assert.equal(fluxResult.status, "parsed");
  assert.equal(fluxResult.metadata.source, "comfyui");
  assert.equal(fluxResult.metadata.model, "flux1-dev-fp8.safetensors");
  assert.equal(fluxResult.metadata.negativePrompt, undefined);
  assert.equal(fluxResult.metadata.sampler, "euler");
  assert.equal(fluxResult.metadata.scheduler, "simple");
  assert.equal(fluxResult.metadata.steps, 20);
  assert.equal(fluxResult.metadata.size, "1152x896");

  const cyclicGraph = {
    "1": {
      class_type: "ConditioningCombine",
      inputs: {
        conditioning_1: ["2", 0],
        conditioning_2: ["3", 0],
      },
    },
    "2": {
      class_type: "ConditioningCombine",
      inputs: {
        conditioning_1: ["1", 0],
      },
    },
    "3": {
      class_type: "CLIPTextEncode",
      inputs: {
        text: "safe acyclic branch prompt",
      },
    },
    "4": {
      class_type: "KSampler",
      inputs: {
        positive: ["1", 0],
        negative: ["4", 0],
        steps: 15,
        cfg: 7,
        sampler_name: "euler",
        seed: 88,
      },
    },
  };
  const cyclicPng = buildPngFile([
    buildPngTextChunk("prompt", JSON.stringify(cyclicGraph)),
  ]);
  const cyclicResult = parseImageGenerationMetadata(cyclicPng);
  assert.equal(cyclicResult.status, "parsed");
  assert.equal(cyclicResult.metadata.positivePrompt, "safe acyclic branch prompt");
  assert.ok(
    cyclicResult.warnings.some((item) => item.startsWith("comfyui_cycle_detected:")),
  );
});

test("parses SwarmUI sui_image_params JSON in both wrapped parameters and direct chunk", () => {
  const directSwarm = JSON.stringify({
    prompt: "retro futuristic train station, pastel palette",
    negativeprompt: "fog, low contrast",
    model: "sdxl_base_1.0.safetensors",
    steps: 30,
    cfgscale: 7,
    seed: 1357924680,
    sampler: "dpmpp_2m",
    scheduler: "karras",
    width: 1024,
    height: 768,
    clipskip: 2,
    loras: [
      "retro_poster",
      "film_grain",
    ],
    loraweights: [
      0.8,
      0.35,
    ],
  });

  const pngBytes = buildPngFile([
    buildPngTextChunk("sui_image_params", directSwarm),
  ]);
  const result = parseImageGenerationMetadata(pngBytes);

  assert.equal(result.status, "parsed");
  assert.equal(result.metadata.source, "swarmui");
  assert.equal(
    result.metadata.positivePrompt,
    "retro futuristic train station, pastel palette",
  );
  assert.equal(result.metadata.negativePrompt, "fog, low contrast");
  assert.equal(result.metadata.model, "sdxl_base_1.0.safetensors");
  assert.equal(result.metadata.steps, 30);
  assert.equal(result.metadata.cfgScale, 7);
  assert.equal(result.metadata.seed, "1357924680");
  assert.equal(result.metadata.sampler, "dpmpp_2m");
  assert.equal(result.metadata.scheduler, "karras");
  assert.equal(result.metadata.size, "1024x768");
  assert.equal(result.metadata.clipSkip, 2);
  assert.deepEqual(result.metadata.loras, [
    {
      name: "retro_poster",
      weight: 0.8,
    },
    {
      name: "film_grain",
      weight: 0.35,
    },
  ]);
});

test("returns no_metadata for plain PNG, JPEG, and WebP images without AI generation info", () => {
  const plainPng = buildPngFile([
    buildPngTextChunk("Software", "PromptHub Studio"),
    buildPngTextChunk("Author", "Alice"),
  ]);
  const pngResult = parseImageGenerationMetadata(plainPng);
  assert.equal(pngResult.status, "no_metadata");
  assert.equal(pngResult.containerFormat, "png");
  assert.equal(pngResult.metadata, null);

  const plainJpeg = concatBytes([
    new Uint8Array(JPEG_SOI_BYTES),
    new Uint8Array(JPEG_MINIMAL_SOS_AND_SCAN_BYTES),
    new Uint8Array(JPEG_EOI_BYTES),
  ]);
  const jpegResult = parseImageGenerationMetadata(plainJpeg);
  assert.equal(jpegResult.status, "no_metadata");
  assert.equal(jpegResult.containerFormat, "jpeg");
  assert.equal(jpegResult.metadata, null);

  const plainWebp = buildWebpFile(null);
  const webpResult = parseImageGenerationMetadata(plainWebp);
  assert.equal(webpResult.status, "no_metadata");
  assert.equal(webpResult.containerFormat, "webp");
  assert.equal(webpResult.metadata, null);
});

test("safely rejects empty, oversized, unsupported, truncated, tampered, and limit-exceeding inputs", () => {
  const emptyResult = parseImageGenerationMetadata(new Uint8Array(0));
  assert.equal(emptyResult.status, "rejected");
  assert.equal(emptyResult.reason, "empty_input");

  const oversizedBytes = new Uint8Array(IMAGE_METADATA_MAX_INPUT_BYTES + 1);
  oversizedBytes.set(PNG_SIGNATURE_BYTES, 0);
  const oversizedResult = parseImageGenerationMetadata(oversizedBytes);
  assert.equal(oversizedResult.status, "rejected");
  assert.equal(oversizedResult.reason, "input_too_large");

  const unsupportedGif = parseImageGenerationMetadata(encodeAscii("GIF89a123456"));
  assert.equal(unsupportedGif.status, "rejected");
  assert.equal(unsupportedGif.reason, "unsupported_format");

  const unsupportedText = parseImageGenerationMetadata(
    encodeAscii("<html>not an image</html>"),
  );
  assert.equal(unsupportedText.status, "rejected");
  assert.equal(unsupportedText.reason, "unsupported_format");

  const truncatedPngHeader = new Uint8Array(PNG_SIGNATURE_BYTES);
  const truncatedPngResult = parseImageGenerationMetadata(truncatedPngHeader);
  assert.equal(truncatedPngResult.status, "rejected");
  assert.equal(truncatedPngResult.reason, "malformed_container");

  const tamperedChunkLengthPng = concatBytes([
    new Uint8Array(PNG_SIGNATURE_BYTES),
    new Uint8Array([
      0x80,
      0x00,
      0x00,
      0x10,
      0x74,
      0x45,
      0x58,
      0x74,
      0x00,
      0x00,
      0x00,
      0x00,
    ]),
  ]);
  const tamperedResult = parseImageGenerationMetadata(tamperedChunkLengthPng);
  assert.equal(tamperedResult.status, "rejected");
  assert.equal(tamperedResult.reason, "malformed_container");

  const oversizedTextChunkPng = buildPngFile([
    buildPngChunk(
      "tEXt",
      concatBytes([
        encodeAscii("parameters"),
        new Uint8Array([0x00]),
        new Uint8Array(IMAGE_METADATA_MAX_TEXT_CHUNK_BYTES + 1),
      ]),
    ),
  ]);
  const oversizedTextResult = parseImageGenerationMetadata(oversizedTextChunkPng);
  assert.equal(oversizedTextResult.status, "rejected");
  assert.equal(oversizedTextResult.reason, "text_limit_exceeded");

  const manyChunks: Uint8Array[] = [];
  for (let index = 0; index <= IMAGE_METADATA_MAX_PNG_CHUNKS; index += 1) {
    manyChunks.push(buildPngChunk("tEXt", encodeAscii("k\0v")));
  }
  const chunkLimitPng = buildPngFile(manyChunks);
  const chunkLimitResult = parseImageGenerationMetadata(chunkLimitPng);
  assert.equal(chunkLimitResult.status, "rejected");
  assert.equal(chunkLimitResult.reason, "chunk_limit_exceeded");

  const hugeComfyGraph: Record<string, { class_type: string; inputs: Record<string, never> }> = {};
  for (let index = 0; index <= IMAGE_METADATA_MAX_COMFYUI_NODES; index += 1) {
    hugeComfyGraph[String(index)] = {
      class_type: "PrimitiveNode",
      inputs: {},
    };
  }
  const graphLimitPng = buildPngFile([
    buildPngTextChunk("prompt", JSON.stringify(hugeComfyGraph)),
  ]);
  const graphLimitResult = parseImageGenerationMetadata(graphLimitPng);
  assert.equal(graphLimitResult.status, "rejected");
  assert.equal(graphLimitResult.reason, "graph_limit_exceeded");

  const truncatedJpeg = new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe1,
    0x00,
    0x50,
    0x45,
    0x78,
  ]);
  const truncatedJpegResult = parseImageGenerationMetadata(truncatedJpeg);
  assert.equal(truncatedJpegResult.status, "rejected");
  assert.equal(truncatedJpegResult.reason, "malformed_container");

  const truncatedWebp = new Uint8Array([
    0x52,
    0x49,
    0x46,
    0x46,
    0xff,
    0x00,
    0x00,
    0x00,
    0x57,
    0x45,
    0x42,
    0x50,
  ]);
  const truncatedWebpResult = parseImageGenerationMetadata(truncatedWebp);
  assert.equal(truncatedWebpResult.status, "rejected");
  assert.equal(truncatedWebpResult.reason, "malformed_container");
});

test("parses ComfyUI JSON inside JPEG EXIF UserComment, handles SDXL/StringConcatenate, and guards circular TIFF IFDs", () => {
  const sdxlComfyGraph = {
    "1": {
      class_type: "CheckpointLoaderSimple",
      inputs: {
        ckpt_name: "sd_xl_base_1.0.safetensors",
      },
    },
    "2": {
      class_type: "StringLiteral",
      inputs: {
        string: "alpine glacier sunrise",
      },
    },
    "3": {
      class_type: "StringConcatenate",
      inputs: {
        string_a: [
          "2",
          0,
        ],
        string_b: "ultra detailed landscape",
        delimiter: ", ",
      },
    },
    "4": {
      class_type: "CLIPTextEncodeSDXL",
      inputs: {
        text_g: [
          "3",
          0,
        ],
        text_l: "crisp morning air",
      },
    },
    "5": {
      class_type: "CLIPTextEncodeSDXL",
      inputs: {
        text_g: "fog, haze",
        text_l: "fog, haze",
      },
    },
    "6": {
      class_type: "KSampler",
      inputs: {
        model: [
          "1",
          0,
        ],
        positive: [
          "4",
          0,
        ],
        negative: [
          "5",
          0,
        ],
        steps: 24,
        cfg: 6,
        sampler_name: "euler",
        scheduler: "normal",
        seed: 777,
      },
    },
  };

  const comfyExifComment = concatBytes([
    new Uint8Array(USER_COMMENT_ASCII_PREFIX),
    UTF8_ENCODER.encode(JSON.stringify(sdxlComfyGraph)),
  ]);
  const comfyJpeg = buildJpegWithExif(
    buildTiffWithUserComment(comfyExifComment, true),
  );
  const comfyJpegResult = parseImageGenerationMetadata(comfyJpeg);

  assert.equal(comfyJpegResult.status, "parsed");
  assert.equal(comfyJpegResult.containerFormat, "jpeg");
  assert.equal(comfyJpegResult.metadata.source, "comfyui");
  assert.equal(
    comfyJpegResult.metadata.positivePrompt,
    "alpine glacier sunrise, ultra detailed landscape, crisp morning air",
  );
  assert.equal(comfyJpegResult.metadata.negativePrompt, "fog, haze");
  assert.equal(comfyJpegResult.metadata.model, "sd_xl_base_1.0.safetensors");

  const utf16LeBom = new Uint8Array([
    0xff,
    0xfe,
  ]);
  const bomPromptText = [
    "UTF-16 BOM 覆盖测试",
    "Steps: 18, Sampler: Euler, CFG scale: 7, Seed: 99, Size: 512x512",
  ].join("\n");
  const bomComment = concatBytes([
    new Uint8Array(USER_COMMENT_UNICODE_PREFIX),
    utf16LeBom,
    encodeUtf16(bomPromptText, true),
  ]);
  const bomBigEndianJpeg = buildJpegWithExif(
    buildTiffWithUserComment(bomComment, false),
  );
  const bomResult = parseImageGenerationMetadata(bomBigEndianJpeg);
  assert.equal(bomResult.status, "parsed");
  assert.equal(bomResult.metadata.positivePrompt, "UTF-16 BOM 覆盖测试");

  const circularTiffSize =
    TIFF_HEADER_BYTES +
    TIFF_IFD_COUNT_BYTES +
    TIFF_IFD_ENTRY_BYTES +
    TIFF_NEXT_IFD_BYTES;
  const circularTiff = new Uint8Array(circularTiffSize);
  const circularView = new DataView(circularTiff.buffer);
  circularTiff[0] = 0x49;
  circularTiff[1] = 0x49;
  circularView.setUint16(2, TIFF_MAGIC_VALUE, true);
  circularView.setUint32(4, TIFF_HEADER_BYTES, true);
  circularView.setUint16(TIFF_HEADER_BYTES, 1, true);
  const circularEntryOffset = TIFF_HEADER_BYTES + TIFF_IFD_COUNT_BYTES;
  circularView.setUint16(circularEntryOffset, TIFF_TAG_EXIF_IFD, true);
  circularView.setUint16(circularEntryOffset + 2, TIFF_TYPE_LONG, true);
  circularView.setUint32(circularEntryOffset + 4, 1, true);
  circularView.setUint32(circularEntryOffset + 8, TIFF_HEADER_BYTES, true);
  circularView.setUint32(
    circularEntryOffset + TIFF_IFD_ENTRY_BYTES,
    TIFF_HEADER_BYTES,
    true,
  );

  const circularJpeg = buildJpegWithExif(circularTiff);
  const circularResult = parseImageGenerationMetadata(circularJpeg);
  assert.equal(circularResult.status, "no_metadata");
  assert.equal(circularResult.containerFormat, "jpeg");
});

test("formats structured notes cleanly without blank lines or local host paths", () => {
  const formatted = formatImageGenerationMetadataNotes({
    source: "comfyui",
    containerFormat: "png",
    positivePrompt: "test prompt",
    negativePrompt: "lowres,\n\n  blurry  \n\nwatermark",
    model: "/Users/example/models/checkpoints/flux1-dev.safetensors",
    modelHash: "a1b2c3d4",
    sampler: "dpmpp_2m",
    scheduler: "karras",
    steps: 28,
    cfgScale: 7,
    seed: "1234567890123456789",
    size: "1024x1536",
    clipSkip: 2,
    denoisingStrength: 0.4,
    loras: [
      {
        name: "C:\\Users\\example\\loras\\detail_xl.safetensors",
        weight: 0.8,
        clipWeight: 0.5,
      },
      {
        name: "style_booster",
      },
    ],
  });

  const expectedLines = [
    "Source: ComfyUI",
    "Model: flux1-dev.safetensors (a1b2c3d4)",
    "Negative Prompt: lowres,",
    "blurry",
    "watermark",
    "Sampler: dpmpp_2m (karras)",
    "Steps: 28 | CFG: 7 | Seed: 1234567890123456789 | Size: 1024x1536 | Clip Skip: 2 | Denoising: 0.4",
    "LoRA: detail_xl.safetensors (0.8, clip 0.5), style_booster",
  ];

  assert.equal(formatted, expectedLines.join("\n"));
  assert.equal(formatted.includes("\n\n"), false);
  assert.equal(formatted.includes("/Users/"), false);
  assert.equal(formatted.includes("C:\\Users\\"), false);
});

test("preserves exact 64-bit integer seed and noise_seed precision in JSON without altering string literals", () => {
  const highPrecisionSeeds = [
    "9007199254740991",
    "9007199254740993",
    "987654321012345678",
    "9223372036854775813",
  ];

  for (const exactSeed of highPrecisionSeeds) {
    const comfyRawJson = [
      "{",
      "\"1\": {\"class_type\": \"CLIPTextEncode\", \"inputs\": {\"text\": \"keep string seed: 9007199254740993 verbatim\"}},",
      "\"2\": {\"class_type\": \"KSampler\", \"inputs\": {",
      "\"positive\": [\"1\", 0],",
      "\"steps\": 20,",
      "\"cfg\": 7.5,",
      "\"sampler_name\": \"euler\",",
      "\"scheduler\": \"normal\",",
      `"seed": ${exactSeed}`,
      "}}",
      "}",
    ].join("");
    const comfyPng = buildPngFile([
      buildPngTextChunk("prompt", comfyRawJson),
    ]);
    const comfyResult = parseImageGenerationMetadata(comfyPng);
    assert.equal(comfyResult.status, "parsed");
    assert.equal(comfyResult.metadata.seed, exactSeed);
    assert.equal(
      comfyResult.metadata.positivePrompt,
      "keep string seed: 9007199254740993 verbatim",
    );
    assert.equal(
      formatImageGenerationMetadataNotes(comfyResult.metadata).includes(
        `Seed: ${exactSeed}`,
      ),
      true,
    );

    const swarmRawJson = [
      "{\"sui_image_params\":{",
      "\"prompt\":\"alpine cabin\",",
      "\"negativeprompt\":\"blur\",",
      "\"model\":\"flux-dev\",",
      "\"steps\":24,",
      "\"cfgscale\":4,",
      `"seed\":${exactSeed},`,
      "\"sampler\":\"euler\",",
      "\"width\":1024,",
      "\"height\":1024",
      "}}",
    ].join("");
    const swarmWebp = buildWebpFile(
      buildTiffWithUserComment(
        concatBytes([
          new Uint8Array(USER_COMMENT_ASCII_PREFIX),
          encodeAscii(swarmRawJson),
        ]),
        true,
      ),
    );
    const swarmResult = parseImageGenerationMetadata(swarmWebp);
    assert.equal(swarmResult.status, "parsed");
    assert.equal(swarmResult.metadata.seed, exactSeed);
    assert.equal(
      formatImageGenerationMetadataNotes(swarmResult.metadata).includes(
        `Seed: ${exactSeed}`,
      ),
      true,
    );
  }

  const advancedSeed = "9223372036854775813";
  const advancedRawJson = [
    "{",
    "\"1\": {\"class_type\": \"CLIPTextEncode\", \"inputs\": {\"text\": \"orbital station\"}},",
    `\"2\": {\"class_type\": \"KSamplerAdvanced\", \"inputs\": {\"positive\": [\"1\", 0], \"steps\": 25, \"cfg\": 6, \"sampler_name\": \"dpmpp_2m\", \"scheduler\": \"karras\", \"noise_seed\": ${advancedSeed}}}`,
    "}",
  ].join("");
  const advancedJpeg = buildJpegWithExif(
    buildTiffWithUserComment(
      concatBytes([
        new Uint8Array(USER_COMMENT_ASCII_PREFIX),
        encodeAscii(advancedRawJson),
      ]),
      true,
    ),
  );
  const advancedResult = parseImageGenerationMetadata(advancedJpeg);
  assert.equal(advancedResult.status, "parsed");
  assert.equal(advancedResult.metadata.seed, advancedSeed);
  assert.equal(
    formatImageGenerationMetadataNotes(advancedResult.metadata).includes(
      `Seed: ${advancedSeed}`,
    ),
    true,
  );
});

test("rejects truncated PNG and JPEG containers that end before image data or terminating markers", () => {
  const sampleA1111 = [
    "lighthouse in storm",
    "Negative prompt: fog",
    "Steps: 32, Sampler: Euler, CFG scale: 4, Seed: 17, Size: 64x48, Model: sea-v2",
  ].join("\n");

  const incompletePngBeforeIdat = concatBytes([
    new Uint8Array(PNG_SIGNATURE_BYTES),
    buildPngChunk("IHDR", new Uint8Array(PNG_IHDR_PAYLOAD_BYTES)),
    buildPngTextChunk("parameters", sampleA1111),
  ]);
  const incompletePngResult = parseImageGenerationMetadata(
    incompletePngBeforeIdat,
  );
  assert.equal(incompletePngResult.status, "rejected");
  assert.equal(incompletePngResult.reason, "malformed_container");
  assert.equal(incompletePngResult.metadata, null);

  const pngMissingIend = concatBytes([
    new Uint8Array(PNG_SIGNATURE_BYTES),
    buildPngChunk("IHDR", new Uint8Array(PNG_IHDR_PAYLOAD_BYTES)),
    buildPngTextChunk("parameters", sampleA1111),
    buildPngChunk("IDAT", new Uint8Array(PNG_MINIMAL_IDAT_PAYLOAD_BYTES)),
  ]);
  const pngMissingIendResult = parseImageGenerationMetadata(pngMissingIend);
  assert.equal(pngMissingIendResult.status, "rejected");
  assert.equal(pngMissingIendResult.reason, "malformed_container");

  const app1OnlyJpeg = buildJpegWithExif(
    buildTiffWithUserComment(
      concatBytes([
        new Uint8Array(USER_COMMENT_ASCII_PREFIX),
        encodeAscii(sampleA1111),
      ]),
      true,
    ),
  );
  const sosIndex = app1OnlyJpeg.findIndex(
    (byte, index) =>
      byte === JPEG_SOS_MARKER_BYTES[0] &&
      app1OnlyJpeg[index + 1] === JPEG_SOS_MARKER_BYTES[1],
  );
  assert.ok(sosIndex > 0);

  const jpegEndingAtApp1 = app1OnlyJpeg.subarray(0, sosIndex);
  const jpegApp1Result = parseImageGenerationMetadata(jpegEndingAtApp1);
  assert.equal(jpegApp1Result.status, "rejected");
  assert.equal(jpegApp1Result.reason, "malformed_container");
  assert.equal(jpegApp1Result.metadata, null);

  const jpegEndingAtSosMarker = app1OnlyJpeg.subarray(0, sosIndex + 2);
  const jpegSosResult = parseImageGenerationMetadata(jpegEndingAtSosMarker);
  assert.equal(jpegSosResult.status, "rejected");
  assert.equal(jpegSosResult.reason, "malformed_container");
  assert.equal(jpegSosResult.metadata, null);

  const jpegMissingEoi = app1OnlyJpeg.subarray(0, app1OnlyJpeg.byteLength - 2);
  const jpegMissingEoiResult = parseImageGenerationMetadata(jpegMissingEoi);
  assert.equal(jpegMissingEoiResult.status, "rejected");
  assert.equal(jpegMissingEoiResult.reason, "malformed_container");
  assert.equal(jpegMissingEoiResult.metadata, null);
});

test("rejects WebP files with VP8X header only while preserving static VP8L and animated ANMF WebP", () => {
  const buildCustomWebp = (chunks: Uint8Array[]): Uint8Array => {
    const body = concatBytes(chunks);
    const header = new Uint8Array(WEBP_HEADER_BYTES);
    const view = new DataView(header.buffer);
    header.set(encodeAscii(WEBP_RIFF_TAG), 0);
    view.setUint32(4, body.byteLength + 4, true);
    header.set(encodeAscii(WEBP_FORMAT_TAG), WEBP_RIFF_BASE_OFFSET);
    return concatBytes([header, body]);
  };

  const sampleA1111 = [
    "coastal lighthouse",
    "Negative prompt: fog",
    "Steps: 20, Sampler: Euler, CFG scale: 5, Seed: 17, Size: 64x48, Model: sea-v2",
  ].join("\n");
  const exifPayload = concatBytes([
    new Uint8Array(EXIF_PREFIX_BYTES),
    buildTiffWithUserComment(
      concatBytes([
        new Uint8Array(USER_COMMENT_ASCII_PREFIX),
        encodeAscii(sampleA1111),
      ]),
      true,
    ),
  ]);
  const staticVp8x = new Uint8Array([
    WEBP_VP8X_EXIF_FLAG, 0, 0, 0, 0x3f, 0, 0, 0x2f, 0, 0,
  ]);
  const animVp8x = new Uint8Array([
    WEBP_VP8X_ANIM_AND_EXIF_FLAGS, 0, 0, 0, 0x3f, 0, 0, 0x2f, 0, 0,
  ]);

  const headerOnlyWebp = buildCustomWebp([
    buildRiffChunk(WEBP_VP8X_TAG, staticVp8x),
  ]);
  const headerOnlyResult = parseImageGenerationMetadata(headerOnlyWebp);
  assert.equal(headerOnlyResult.status, "rejected");
  assert.equal(headerOnlyResult.reason, "malformed_container");
  assert.equal(headerOnlyResult.metadata, null);

  const headerAndExifOnlyWebp = buildCustomWebp([
    buildRiffChunk(WEBP_VP8X_TAG, staticVp8x),
    buildRiffChunk(WEBP_EXIF_TAG, exifPayload),
  ]);
  const headerAndExifResult = parseImageGenerationMetadata(
    headerAndExifOnlyWebp,
  );
  assert.equal(headerAndExifResult.status, "rejected");
  assert.equal(headerAndExifResult.reason, "malformed_container");
  assert.equal(headerAndExifResult.metadata, null);

  const losslessExtendedWebp = buildCustomWebp([
    buildRiffChunk(WEBP_VP8X_TAG, staticVp8x),
    buildRiffChunk(WEBP_VP8L_TAG, new Uint8Array(SAMPLE_MINIMAL_VP8_PAYLOAD)),
    buildRiffChunk(WEBP_EXIF_TAG, exifPayload),
  ]);
  const losslessResult = parseImageGenerationMetadata(losslessExtendedWebp);
  assert.equal(losslessResult.status, "parsed");
  assert.equal(losslessResult.metadata.positivePrompt, "coastal lighthouse");

  const anmfPayload = concatBytes([
    new Uint8Array(WEBP_ANMF_HEADER_BYTES),
    buildRiffChunk(WEBP_VP8_TAG, new Uint8Array(SAMPLE_MINIMAL_VP8_PAYLOAD)),
  ]);
  const animatedWebp = buildCustomWebp([
    buildRiffChunk(WEBP_VP8X_TAG, animVp8x),
    buildRiffChunk(WEBP_ANIM_TAG, new Uint8Array([0, 0, 0, 0, 0, 0])),
    buildRiffChunk(WEBP_ANMF_TAG, anmfPayload),
    buildRiffChunk(WEBP_EXIF_TAG, exifPayload),
  ]);
  const animatedResult = parseImageGenerationMetadata(animatedWebp);
  assert.equal(animatedResult.status, "parsed");
  assert.equal(animatedResult.metadata.seed, "17");

  const animatedMissingFrameWebp = buildCustomWebp([
    buildRiffChunk(WEBP_VP8X_TAG, animVp8x),
    buildRiffChunk(WEBP_ANIM_TAG, new Uint8Array([0, 0, 0, 0, 0, 0])),
    buildRiffChunk(WEBP_EXIF_TAG, exifPayload),
  ]);
  const animatedMissingFrameResult = parseImageGenerationMetadata(
    animatedMissingFrameWebp,
  );
  assert.equal(animatedMissingFrameResult.status, "rejected");
  assert.equal(animatedMissingFrameResult.reason, "malformed_container");
});
