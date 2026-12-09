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

/** 读前重核用的共享渲染端媒体累计字节预算追踪器。 */
export interface RendererMediaBudgetTracker {
  maxTotalBytes: number;
  usedBytes: number;
  exceededError: BackupExportError | null;
}

/**
 * 创建带可读体量上下文的超限拦截异常。
 *
 * @param mediaBytes - 当前累计媒体字节数
 * @param maxTotalBytes - 允许的上限字节数
 * @returns 带 `RENDERER_MEDIA_EXPORT_LIMIT_EXCEEDED` 错误码的异常
 * @throws {never} 本函数不主动抛出异常
 */
function createMediaLimitError(
  mediaBytes: number,
  maxTotalBytes: number,
): BackupExportError {
  const currentText = formatReadableBackupBytes(mediaBytes);
  const limitText = formatReadableBackupBytes(maxTotalBytes);
  return new BackupExportError(
    `Selected media (${currentText}) exceeds the single-file export limit (${limitText}). ` +
      "Use Full Backup for large media libraries, or uncheck Media before exporting.",
    {
      code: BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
      mediaBytes,
      maxBytes: maxTotalBytes,
    },
  );
}

/**
 * 校验单文件体积探测结果，遇到空值、非有限数字或负值时按 fail-closed 抛出可读错误。
 *
 * @param fileName - 媒体文件名
 * @param mediaKind - 媒体类型（image 或 video）
 * @param size - 探测接口返回的原始值
 * @returns 校验通过的非负字节数
 * @throws {Error} 探测值无效或为负数时抛出异常
 */
export function validateProbedMediaSize(
  fileName: string,
  mediaKind: "image" | "video",
  size: unknown,
): number {
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) {
    throw new Error(
      `Failed to determine valid ${mediaKind} size for ${fileName}`,
    );
  }
  return size;
}

/**
 * 创建跨图片与视频共享的渲染端内联媒体字节预算追踪器。
 *
 * @param maxTotalBytes - 允许累计的最大字节数（默认 256 MiB）
 * @returns 初始化后的预算追踪器
 * @throws {never} 本函数不主动抛出异常
 */
export function createRendererMediaBudget(
  maxTotalBytes = RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
): RendererMediaBudgetTracker {
  return {
    maxTotalBytes,
    usedBytes: 0,
    exceededError: null,
  };
}

/**
 * 断言预算追踪器尚未超限；若并发批次中已有前序文件超限则立即阻断。
 *
 * @param budget - 共享媒体预算追踪器
 * @throws {BackupExportError} 已超限时重新抛出原始超限错误
 */
export function assertRendererMediaBudgetNotExceeded(
  budget: RendererMediaBudgetTracker,
): void {
  if (budget.exceededError !== null) {
    throw budget.exceededError;
  }
}

/**
 * 在实际调用 base64 读取前，对二次探测到的文件大小执行 fail-closed 校验并扣减累计预算。
 * 一旦累计字节数超过上限，立即写入超限标记并抛出 `RENDERER_MEDIA_EXPORT_LIMIT_EXCEEDED`。
 *
 * @param budget - 共享媒体预算追踪器
 * @param fileName - 媒体文件名
 * @param mediaKind - 媒体类型（image 或 video）
 * @param probedSize - 读前二次探测得到的字节数
 * @throws {BackupExportError} 累计字节数突破 256 MiB 上限时立即中断
 * @throws {Error} 探测结果无效或为负数时抛出异常
 */
export function reserveRendererMediaBudget(
  budget: RendererMediaBudgetTracker,
  fileName: string,
  mediaKind: "image" | "video",
  probedSize: unknown,
): void {
  assertRendererMediaBudgetNotExceeded(budget);
  const validSize = validateProbedMediaSize(fileName, mediaKind, probedSize);
  const nextTotalBytes = budget.usedBytes + validSize;
  if (nextTotalBytes > budget.maxTotalBytes) {
    const limitError = createMediaLimitError(
      nextTotalBytes,
      budget.maxTotalBytes,
    );
    budget.exceededError = limitError;
    throw limitError;
  }
  budget.usedBytes = nextTotalBytes;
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
 * 按批次统计指定媒体列表的总字节数；遇到探测缺失、无效值或异常时 fail-closed 中断，
 * 超过上限时提前终止避免无效探测。
 *
 * @param fileNames - 去重后的媒体文件名列表
 * @param mediaKind - 媒体类型（image 或 video）
 * @param batchSize - 并发探测批次大小
 * @param getSize - 读取单文件字节数的异步函数
 * @param canReadContent - 当前运行环境是否存在对应的 base64 读取接口
 * @param currentTotalBytes - 已累计的字节数
 * @param maxTotalBytes - 允许的最大总字节数
 * @param maxSingleFileBytes - 可选单文件忽略上限（超过该值的文件不会被内联）
 * @returns 累计后的总字节数
 * @throws {BackupExportError} 累计字节数超过阈值时抛出结构化拦截错误
 * @throws {Error} 大小探测缺失、抛错或返回无效值时抛出异常
 */
async function accumulateMediaBytes(
  fileNames: string[],
  mediaKind: "image" | "video",
  batchSize: number,
  getSize: ((fileName: string) => Promise<number | null | undefined>) | undefined,
  canReadContent: boolean,
  currentTotalBytes: number,
  maxTotalBytes: number,
  maxSingleFileBytes?: number,
): Promise<number> {
  if (fileNames.length === 0 || !canReadContent) {
    return currentTotalBytes;
  }
  if (typeof getSize !== "function") {
    throw new Error(
      `Media size probe API is unavailable for ${mediaKind} export preflight`,
    );
  }

  let runningTotal = currentTotalBytes;
  for (let offset = 0; offset < fileNames.length; offset += batchSize) {
    const batch = fileNames.slice(offset, offset + batchSize);
    const batchSizes = await Promise.all(
      batch.map(async (fileName) => {
        const rawSize = await getSize(fileName);
        const validSize = validateProbedMediaSize(
          fileName,
          mediaKind,
          rawSize,
        );
        if (
          typeof maxSingleFileBytes === "number" &&
          validSize > maxSingleFileBytes
        ) {
          return 0;
        }
        return validSize;
      }),
    );

    for (const fileSize of batchSizes) {
      runningTotal += fileSize;
    }
    if (runningTotal > maxTotalBytes) {
      throw createMediaLimitError(runningTotal, maxTotalBytes);
    }
  }

  return runningTotal;
}

/**
 * 在渲染端将媒体文件读入内存拼装单文件备份之前，预先汇总待导出媒体总大小。
 * 若探测失败、返回无效大小或总大小超出安全阈值，立即 fail-closed 中断并抛出可读错误。
 *
 * @param prompts - 待导出的提示词列表
 * @param options - 预检范围与阈值配置
 * @returns 汇总得到的待内联媒体总字节数
 * @throws {BackupExportError} 当待内联媒体总大小超过安全阈值时抛出拦截错误
 * @throws {Error} 当探测接口缺失、异常或返回无效值时抛出异常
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
      "image",
      PREFLIGHT_IMAGE_BATCH_SIZE,
      window.electron?.getImageSize,
      typeof window.electron?.readImageBase64 === "function",
      totalMediaBytes,
      maxTotalBytes,
      options.imageLimits?.maxSizeBytes,
    );
  }

  if (options.includeVideos) {
    const videoNames = collectUniqueMediaNames(
      prompts,
      "videos",
      options.videoLimits?.maxCount,
    );
    totalMediaBytes = await accumulateMediaBytes(
      videoNames,
      "video",
      PREFLIGHT_VIDEO_BATCH_SIZE,
      window.electron?.getVideoSize,
      typeof window.electron?.readVideoBase64 === "function",
      totalMediaBytes,
      maxTotalBytes,
      options.videoLimits?.maxSizeBytes,
    );
  }

  return totalMediaBytes;
}
