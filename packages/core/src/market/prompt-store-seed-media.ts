import { deflateSync } from "node:zlib";

import { computeSha256Hex } from "./market-fetcher";

/** 种子 PNG 像素宽高维度规格。 */
export interface SeedImageDimensions {
  width: number;
  height: number;
}

/** 种子 PNG 三色渐变配置（RGB 三元组，各分量 0-255）。 */
export interface SeedImagePalette {
  startRgb: readonly [number, number, number];
  endRgb: readonly [number, number, number];
  accentRgb: readonly [number, number, number];
}

/** 确定性生成的有效 PNG 资产结果。 */
export interface GeneratedSeedPngAsset {
  bytes: Buffer;
  sha256: string;
  dataUri: string;
  width: number;
  height: number;
}

const PNG_SIGNATURE_BYTES = Buffer.from([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
]);
const PNG_COLOR_TYPE_RGB = 2;
const PNG_BIT_DEPTH_8 = 8;
const PNG_COMPRESSION_DEFLATE = 0;
const PNG_FILTER_ADAPTIVE = 0;
const PNG_INTERLACE_NONE = 0;
const PNG_FILTER_BYTE_NONE = 0;
const RGB_CHANNELS = 3;
const BYTE_MASK = 0xff;
const CRC_INITIAL = 0xffffffff;
const CRC_POLYNOMIAL = 0xedb88320;
const CRC_TABLE_SIZE = 256;
const CRC_BITS_PER_BYTE = 8;
const ACCENT_BAND_START_RATIO = 0.64;
const ACCENT_BAND_END_RATIO = 0.72;
const ACCENT_BLEND_WEIGHT = 0.35;
const BASE_BLEND_WEIGHT = 0.65;
const GRID_SPACING_PX = 24;
const GRID_HIGHLIGHT_DELTA = 14;
const MAX_CHANNEL_VALUE = 255;

const DEFAULT_LANDSCAPE_DIMENSIONS: SeedImageDimensions = {
  width: 160,
  height: 96,
};
const DEFAULT_PORTRAIT_DIMENSIONS: SeedImageDimensions = {
  width: 96,
  height: 160,
};
const DEFAULT_SQUARE_DIMENSIONS: SeedImageDimensions = {
  width: 120,
  height: 120,
};

const crc32Table = buildCrc32Table();
const assetCache = new Map<string, GeneratedSeedPngAsset>();

/**
 * 构建 PNG 块校验所需的标准 IEEE CRC32 查找表。
 *
 * @returns 256 项无符号 32 位 CRC 查找表
 */
function buildCrc32Table(): Uint32Array {
  const table = new Uint32Array(CRC_TABLE_SIZE);

  for (let index = 0; index < CRC_TABLE_SIZE; index += 1) {
    let value = index;
    for (let bit = 0; bit < CRC_BITS_PER_BYTE; bit += 1) {
      if ((value & 1) === 1) {
        value = CRC_POLYNOMIAL ^ (value >>> 1);
      } else {
        value = value >>> 1;
      }
    }
    table[index] = value >>> 0;
  }

  return table;
}

/**
 * 计算 PNG 数据块的 IEEE CRC32 校验和。
 *
 * @param payload - 块类型 + 块数据拼接后的字节缓冲
 * @returns 无符号 32 位校验值
 */
function computeCrc32(payload: Buffer): number {
  let crc = CRC_INITIAL;

  for (let index = 0; index < payload.length; index += 1) {
    const byteValue = payload[index];
    const tableIndex = (crc ^ byteValue) & BYTE_MASK;
    crc = (crc >>> 8) ^ crc32Table[tableIndex];
  }

  return (crc ^ CRC_INITIAL) >>> 0;
}

/**
 * 封装单个 PNG Chunk（长度 + 类型 + 数据 + CRC32）。
 *
 * @param chunkType - 4 字符 ASCII 块类型（如 `IHDR` / `IDAT` / `IEND`）
 * @param chunkData - 块负载字节
 * @returns 完整的 PNG Chunk 字节序列
 */
function createPngChunk(chunkType: string, chunkData: Buffer): Buffer {
  const lengthBuffer = Buffer.alloc(4);
  lengthBuffer.writeUInt32BE(chunkData.length, 0);

  const typeBuffer = Buffer.from(chunkType, "ascii");
  const crcInput = Buffer.concat([typeBuffer, chunkData]);
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(computeCrc32(crcInput), 0);

  return Buffer.concat([lengthBuffer, typeBuffer, chunkData, crcBuffer]);
}

/**
 * 钳制单个 RGB 通道到合法字节范围 [0, 255]。
 *
 * @param value - 计算得到的浮点或整数通道值
 * @returns 合法的 0-255 整数值
 */
function clampByte(value: number): number {
  const rounded = Math.round(value);
  if (rounded < 0) {
    return 0;
  }
  if (rounded > MAX_CHANNEL_VALUE) {
    return MAX_CHANNEL_VALUE;
  }
  return rounded;
}

/**
 * 根据画幅比例字符串解析种子缩略图尺寸。
 *
 * @param aspectRatio - 画幅比例字符串（如 `"16:9"` / `"9:16"` / `"1:1"`）
 * @returns 对应的像素宽高
 */
export function resolveSeedDimensions(
  aspectRatio?: string,
): SeedImageDimensions {
  if (aspectRatio === "9:16" || aspectRatio === "2:3" || aspectRatio === "4:5") {
    return DEFAULT_PORTRAIT_DIMENSIONS;
  }
  if (aspectRatio === "1:1") {
    return DEFAULT_SQUARE_DIMENSIONS;
  }
  return DEFAULT_LANDSCAPE_DIMENSIONS;
}

/**
 * 确定性生成一个合法的 RGB PNG 预览图资产，供内置 L0 视觉/视频种子与安装落盘使用。
 *
 * 同一 `cacheKey` 会命中进程内缓存，避免重复压缩；生成的 PNG 字节完全有效且带精确 SHA-256。
 *
 * @param cacheKey - 缓存标识（通常为 `<seedId>:<variant>`）
 * @param palette - 渐变与强调色配置
 * @param aspectRatio - 画幅比例字符串
 * @returns 包含原始 PNG 字节、SHA-256 与 `data:image/png;base64,...` 的资产对象
 * @throws {Error} 当宽高非法（非正整数）时抛出错误
 */
export function buildDeterministicSeedPng(
  cacheKey: string,
  palette: SeedImagePalette,
  aspectRatio?: string,
): GeneratedSeedPngAsset {
  const cached = assetCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const dimensions = resolveSeedDimensions(aspectRatio);
  if (dimensions.width <= 0 || dimensions.height <= 0) {
    throw new Error("Invalid seed PNG dimensions");
  }

  const rowBytes = 1 + dimensions.width * RGB_CHANNELS;
  const rawPixels = Buffer.alloc(rowBytes * dimensions.height);

  for (let row = 0; row < dimensions.height; row += 1) {
    const rowOffset = row * rowBytes;
    rawPixels[rowOffset] = PNG_FILTER_BYTE_NONE;
    const verticalRatio = row / Math.max(1, dimensions.height - 1);

    for (let col = 0; col < dimensions.width; col += 1) {
      const horizontalRatio = col / Math.max(1, dimensions.width - 1);
      const blend = (verticalRatio + horizontalRatio) * 0.5;

      let red =
        palette.startRgb[0] + (palette.endRgb[0] - palette.startRgb[0]) * blend;
      let green =
        palette.startRgb[1] + (palette.endRgb[1] - palette.startRgb[1]) * blend;
      let blue =
        palette.startRgb[2] + (palette.endRgb[2] - palette.startRgb[2]) * blend;

      if (
        verticalRatio >= ACCENT_BAND_START_RATIO &&
        verticalRatio <= ACCENT_BAND_END_RATIO
      ) {
        red =
          red * BASE_BLEND_WEIGHT + palette.accentRgb[0] * ACCENT_BLEND_WEIGHT;
        green =
          green * BASE_BLEND_WEIGHT +
          palette.accentRgb[1] * ACCENT_BLEND_WEIGHT;
        blue =
          blue * BASE_BLEND_WEIGHT + palette.accentRgb[2] * ACCENT_BLEND_WEIGHT;
      }

      if (col % GRID_SPACING_PX === 0 || row % GRID_SPACING_PX === 0) {
        red += GRID_HIGHLIGHT_DELTA;
        green += GRID_HIGHLIGHT_DELTA;
        blue += GRID_HIGHLIGHT_DELTA;
      }

      const pixelOffset = rowOffset + 1 + col * RGB_CHANNELS;
      rawPixels[pixelOffset] = clampByte(red);
      rawPixels[pixelOffset + 1] = clampByte(green);
      rawPixels[pixelOffset + 2] = clampByte(blue);
    }
  }

  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(dimensions.width, 0);
  ihdrData.writeUInt32BE(dimensions.height, 4);
  ihdrData[8] = PNG_BIT_DEPTH_8;
  ihdrData[9] = PNG_COLOR_TYPE_RGB;
  ihdrData[10] = PNG_COMPRESSION_DEFLATE;
  ihdrData[11] = PNG_FILTER_ADAPTIVE;
  ihdrData[12] = PNG_INTERLACE_NONE;

  const compressedData = deflateSync(rawPixels);
  const pngBytes = Buffer.concat([
    PNG_SIGNATURE_BYTES,
    createPngChunk("IHDR", ihdrData),
    createPngChunk("IDAT", compressedData),
    createPngChunk("IEND", Buffer.alloc(0)),
  ]);

  const sha256 = computeSha256Hex(pngBytes);
  const dataUri = `data:image/png;base64,${pngBytes.toString("base64")}`;

  const asset: GeneratedSeedPngAsset = {
    bytes: pngBytes,
    sha256,
    dataUri,
    width: dimensions.width,
    height: dimensions.height,
  };
  assetCache.set(cacheKey, asset);
  return asset;
}
