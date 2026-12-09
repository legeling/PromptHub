import type { Prompt } from "@prompthub/shared/types";
import {
  BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
  BackupExportError,
  RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
  formatReadableBackupBytes,
} from "./backup-export-errors";

const PREFLIGHT_IMAGE_BATCH_SIZE = 10;
const PREFLIGHT_VIDEO_BATCH_SIZE = 5;

/** 单类媒体收集数量与单文件体积上限。 */
export interface MediaPreflightLimits {
  maxCount?: number;
  maxSizeBytes?: number;
}

/** 渲染端内联媒体总大小预检参数。 */
export interface RendererMediaPreflightOptions {
  includeImages: boolean;
  includeVideos: boolean;
  imageLimits?: MediaPreflightLimits;
  videoLimits?: MediaPreflightLimits;
  maxTotalBytes?: number;
}

/**
 * 从提示词列表中提取去重后的媒体文件名集合，并在配置了 `maxCount` 时按相同规则截断。
 *
 * @param prompts - 待导出的提示词列表
 * @param field - 媒体字段名（images 或 videos）
 * @param maxCount - 可选最大文件数量上限
 * @returns 去重后的媒体文件名数组
 * @throws {never} 本函数不主动抛出异常
 */
function collectUniqueMediaNames(
  prompts: Prompt[],
  field: "images" | "videos",
  maxCount?: number,
): string[] {
  const uniqueNames = new Set<string>();
  for (const prompt of prompts) {
    const mediaList = prompt[field];
    if (Array.isArray(mediaList)) {
      for (const fileName of mediaList) {
        if (typeof fileName === "string" && fileName.length > 0) {
          uniqueNames.add(fileName);
        }
      }
    }
  }
  const allNames = Array.from(uniqueNames);
  if (typeof maxCount === "number" && allNames.length > maxCount) {
    return allNames.slice(0, maxCount);
  }
  return allNames;
}

/**
 * 按批次统计指定媒体列表的总字节数，并在超过阈值时提前终止，避免无意义的文件探测。
 *
 * @param fileNames - 去重后的媒体文件名列表
 * @param batchSize - 并发探测批次大小
 * @param getSize - 读取单文件字节数的异步函数
 * @param currentTotalBytes - 已累计的字节数
 * @param maxTotalBytes - 允许的最大总字节数
 * @param maxSingleFileBytes - 可选单文件忽略上限（超过该值的文件不会被内联）
 * @returns 累计后的总字节数
 * @throws {never} 单文件探测失败时忽略该文件体积，交由后续读取阶段统一处理
 */
async function accumulateMediaBytes(
  fileNames: string[],
  batchSize: number,
  getSize: ((fileName: string) => Promise<number | null | undefined>) | undefined,
  currentTotalBytes: number,
  maxTotalBytes: number,
  maxSingleFileBytes?: number,
): Promise<number> {
  if (!getSize || fileNames.length === 0) {
    return currentTotalBytes;
  }

  let runningTotal = currentTotalBytes;
  for (let offset = 0; offset < fileNames.length; offset += batchSize) {
    const batch = fileNames.slice(offset, offset + batchSize);
    const batchSizes = await Promise.all(
      batch.map(async (fileName) => {
        try {
          const size = await getSize(fileName);
          if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) {
            return 0;
          }
          if (
            typeof maxSingleFileBytes === "number" &&
            size > maxSingleFileBytes
          ) {
            return 0;
          }
          return size;
        } catch {
          return 0;
        }
      }),
    );

    for (const fileSize of batchSizes) {
      runningTotal += fileSize;
    }
    if (runningTotal > maxTotalBytes) {
      return runningTotal;
    }
  }

  return runningTotal;
}

/**
 * 在渲染端将媒体文件读入内存拼装单文件备份之前，预先汇总待导出媒体总大小。
 * 若总大小超出安全阈值，立即中断并抛出可读的结构化错误，引导改用全量备份或关闭包含媒体。
 *
 * @param prompts - 待导出的提示词列表
 * @param options - 预检范围与阈值配置
 * @returns 汇总得到的待内联媒体总字节数
 * @throws {BackupExportError} 当待内联媒体总大小超过安全阈值时抛出拦截错误
 */
export async function assertRendererBase64MediaWithinLimit(
  prompts: Prompt[],
  options: RendererMediaPreflightOptions,
): Promise<number> {
  if (!options.includeImages && !options.includeVideos) {
    return 0;
  }

  const maxTotalBytes =
    options.maxTotalBytes ?? RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES;
  let totalMediaBytes = 0;

  if (options.includeImages) {
    const imageNames = collectUniqueMediaNames(
      prompts,
      "images",
      options.imageLimits?.maxCount,
    );
    totalMediaBytes = await accumulateMediaBytes(
      imageNames,
      PREFLIGHT_IMAGE_BATCH_SIZE,
      window.electron?.getImageSize,
      totalMediaBytes,
      maxTotalBytes,
      options.imageLimits?.maxSizeBytes,
    );
  }

  if (totalMediaBytes <= maxTotalBytes && options.includeVideos) {
    const videoNames = collectUniqueMediaNames(
      prompts,
      "videos",
      options.videoLimits?.maxCount,
    );
    totalMediaBytes = await accumulateMediaBytes(
      videoNames,
      PREFLIGHT_VIDEO_BATCH_SIZE,
      window.electron?.getVideoSize,
      totalMediaBytes,
      maxTotalBytes,
      options.videoLimits?.maxSizeBytes,
    );
  }

  if (totalMediaBytes > maxTotalBytes) {
    const currentText = formatReadableBackupBytes(totalMediaBytes);
    const limitText = formatReadableBackupBytes(maxTotalBytes);
    throw new BackupExportError(
      `Selected media (${currentText}) exceeds the single-file export limit (${limitText}). ` +
        "Use Full Backup for large media libraries, or uncheck Media before exporting.",
      {
        code: BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
        mediaBytes: totalMediaBytes,
        maxBytes: maxTotalBytes,
      },
    );
  }

  return totalMediaBytes;
}
