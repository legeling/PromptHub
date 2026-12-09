import type { TFunction } from "i18next";

const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB = BYTES_PER_KIB * BYTES_PER_KIB;
const BYTES_PER_GIB = BYTES_PER_MIB * BYTES_PER_KIB;

/** 渲染层 JSON / PHUB 导出允许内联进内存的媒体总字节上限（256 MiB）。 */
export const RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES = 256 * BYTES_PER_MIB;

/** 磁盘可用空间不足错误码（与主进程快照预检契约对齐）。 */
export const BACKUP_ERROR_INSUFFICIENT_DISK_SPACE = "INSUFFICIENT_DISK_SPACE";

/** 导出期间本地文件被并发修改错误码（与主进程归档写入契约对齐）。 */
export const BACKUP_ERROR_CONCURRENT_MODIFICATION =
  "SNAPSHOT_CONCURRENT_MODIFICATION";

/** 单份归档超出条目或体积上限错误码（与主进程归档契约对齐）。 */
export const BACKUP_ERROR_LIMIT_EXCEEDED = "SNAPSHOT_LIMIT_EXCEEDED";

/** 渲染端 JSON / PHUB 内联媒体超出安全内存阈值错误码。 */
export const BACKUP_ERROR_RENDERER_MEDIA_LIMIT =
  "RENDERER_MEDIA_EXPORT_LIMIT_EXCEEDED";

/** 用户主动取消保存对话框错误码。 */
export const BACKUP_ERROR_CANCELED = "BACKUP_EXPORT_CANCELED";

const IPC_INVOKE_PREFIX_PATTERN = /^Error invoking remote method '[^']+':\s*/i;
const LEADING_ERROR_PREFIX_PATTERN = /^Error:\s*/i;
const TEMP_FILE_SUFFIX_PATTERN = /\.tmp-(?:\d+-)?[a-zA-Z0-9_-]+/g;
const PERMISSION_ERROR_PATTERN = /\b(?:EACCES|EPERM|EROFS)\b/i;
const DISK_SPACE_METRICS_PATTERN =
  /requires\s+([^,]+),\s*available\s+([^(]+?)\s*\(short by\s+([^)]+)\)/i;

const SIMPLE_CODE_KEY_MAP: Record<string, readonly [string, string]> = {
  [BACKUP_ERROR_CONCURRENT_MODIFICATION]: [
    "settings.backupErrorConcurrentTitle",
    "settings.backupErrorConcurrentDesc",
  ],
  [BACKUP_ERROR_LIMIT_EXCEEDED]: [
    "settings.backupErrorLimitTitle",
    "settings.backupErrorLimitDesc",
  ],
};

/** 备份导出结构化错误可选附加参数。 */
export interface BackupExportErrorOptions {
  code?: string;
  mediaBytes?: number;
  maxBytes?: number;
}

/** 面向界面展示的备份失败提示结构。 */
export interface FormattedBackupExportError {
  title: string;
  detail: string;
  toastMessage: string;
}

/**
 * 携带结构化错误码与体量上下文的备份导出异常，用于在渲染层准确区分取消、空间不足与大媒体拦截。
 */
export class BackupExportError extends Error {
  public readonly code?: string;
  public readonly mediaBytes?: number;
  public readonly maxBytes?: number;

  public constructor(message: string, options: BackupExportErrorOptions = {}) {
    super(message);
    this.name = "BackupExportError";
    this.code = options.code;
    this.mediaBytes = options.mediaBytes;
    this.maxBytes = options.maxBytes;
  }
}

/**
 * 创建带结构化错误码的备份导出异常。
 *
 * @param message - 可读错误信息
 * @param code - 可选结构化错误码
 * @returns 构造好的 `BackupExportError` 实例
 * @throws {never} 本函数不主动抛出异常
 */
export function createBackupExportError(
  message: string,
  code?: string,
): BackupExportError {
  return new BackupExportError(message, { code });
}

/**
 * 将字节数格式化为面向用户展示的容量文本（B / KB / MB / GB）。
 *
 * @param bytes - 非负字节数
 * @returns 易读容量字符串
 * @throws {never} 本函数不主动抛出异常
 */
export function formatReadableBackupBytes(bytes: number): string {
  const safeBytes = Math.max(0, bytes);
  if (safeBytes >= BYTES_PER_GIB) {
    return `${(safeBytes / BYTES_PER_GIB).toFixed(2)} GB`;
  }
  if (safeBytes >= BYTES_PER_MIB) {
    return `${(safeBytes / BYTES_PER_MIB).toFixed(1)} MB`;
  }
  if (safeBytes >= BYTES_PER_KIB) {
    return `${(safeBytes / BYTES_PER_KIB).toFixed(1)} KB`;
  }
  return `${Math.round(safeBytes)} B`;
}

/**
 * 从未知异常对象中提取结构化错误码。
 *
 * @param error - 捕获到的异常对象
 * @returns 字符串错误码或 undefined
 * @throws {never} 本函数不主动抛出异常
 */
export function extractBackupExportErrorCode(
  error: unknown,
): string | undefined {
  if (error instanceof BackupExportError) {
    return error.code;
  }
  if (error !== null && typeof error === "object") {
    if ("code" in error && typeof error.code === "string" && error.code) {
      return error.code;
    }
    if (
      "errorCode" in error &&
      typeof error.errorCode === "string" &&
      error.errorCode
    ) {
      return error.errorCode;
    }
  }
  return undefined;
}

/**
 * 判断异常是否表示用户在保存对话框中主动取消了导出。
 *
 * @param error - 捕获到的异常对象
 * @returns 若为主动取消则返回 true
 * @throws {never} 本函数不主动抛出异常
 */
export function isBackupExportCanceled(error: unknown): boolean {
  const code = extractBackupExportErrorCode(error);
  if (code === BACKUP_ERROR_CANCELED) {
    return true;
  }
  if (error instanceof Error && error.message === "Export canceled") {
    return true;
  }
  return false;
}

/**
 * 去除远程调用框架自动拼接的内部方法名前缀及内部临时文件后缀，仅保留用户可读的真实错误说明。
 *
 * @param rawMessage - 原始错误消息
 * @returns 清理后的可读文本
 * @throws {never} 本函数不主动抛出异常
 */
export function stripBackupInternalPrefix(rawMessage: string): string {
  let cleaned = rawMessage.trim();
  cleaned = cleaned.replace(IPC_INVOKE_PREFIX_PATTERN, "");
  cleaned = cleaned.replace(LEADING_ERROR_PREFIX_PATTERN, "");
  cleaned = cleaned.replace(TEMP_FILE_SUFFIX_PATTERN, "");
  return cleaned.trim();
}

/**
 * 组装供内联告警与 Toast 共享的备份失败提示结构。
 *
 * @param title - 错误标题
 * @param detail - 详细原因与下一步建议
 * @param toastDetail - 可选用于 Toast 拼接的精简正文
 * @returns 标准化错误提示对象
 * @throws {never} 本函数不主动抛出异常
 */
function buildFormattedBackupError(
  title: string,
  detail: string,
  toastDetail?: string,
): FormattedBackupExportError {
  const summary = toastDetail ?? detail;
  return {
    title,
    detail,
    toastMessage: `${title}: ${summary}`,
  };
}

/**
 * 判断异常是否属于目标目录只读或无写入权限（`EACCES` / `EPERM` / `EROFS`）。
 *
 * @param code - 可选结构化错误码
 * @param message - 清理后的可读错误文本
 * @returns 若命中目录权限或只读错误则返回 true
 * @throws {never} 本函数不主动抛出异常
 */
function isPermissionBackupError(
  code: string | undefined,
  message: string,
): boolean {
  if (code && PERMISSION_ERROR_PATTERN.test(code)) {
    return true;
  }
  return PERMISSION_ERROR_PATTERN.test(message);
}

/**
 * 提取未知异常对象的原始可读文本。
 *
 * @param error - 捕获到的异常对象
 * @returns 原始消息文本
 * @throws {never} 本函数不主动抛出异常
 */
function extractRawErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  return "";
}

/**
 * 将备份导出异常转换为面向普通用户的可读标题、原因与建议，杜绝静默失败与内部术语透出。
 *
 * @param error - 导出流程抛出的异常
 * @param t - i18next 翻译函数
 * @returns 适用于卡片内联提示和 Toast 展示的格式化错误文本
 * @throws {never} 本函数不主动抛出异常
 */
export function formatBackupExportError(
  error: unknown,
  t: TFunction,
): FormattedBackupExportError {
  const code = extractBackupExportErrorCode(error);
  const cleanedMessage = stripBackupInternalPrefix(
    extractRawErrorMessage(error),
  );

  if (code === BACKUP_ERROR_INSUFFICIENT_DISK_SPACE) {
    const title = t("settings.backupErrorInsufficientSpaceTitle");
    const metricsMatch = DISK_SPACE_METRICS_PATTERN.exec(cleanedMessage);
    let detail = t("settings.backupErrorInsufficientSpaceDesc");
    if (metricsMatch) {
      const required = metricsMatch[1].trim();
      const available = metricsMatch[2].trim();
      const deficit = metricsMatch[3].trim();
      detail = t("settings.backupErrorInsufficientSpaceDetail", {
        required,
        available,
        deficit,
      });
    } else if (cleanedMessage.length > 0) {
      detail = `${cleanedMessage} ${detail}`;
    }
    return buildFormattedBackupError(title, detail);
  }

  if (code && code in SIMPLE_CODE_KEY_MAP) {
    const [simpleTitleKey, simpleDescKey] = SIMPLE_CODE_KEY_MAP[code];
    return buildFormattedBackupError(t(simpleTitleKey), t(simpleDescKey));
  }

  if (code === BACKUP_ERROR_RENDERER_MEDIA_LIMIT) {
    const title = t("settings.backupErrorMediaTooLargeTitle");
    let currentSize = formatReadableBackupBytes(
      RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
    );
    let maxSize = formatReadableBackupBytes(
      RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
    );
    if (error instanceof BackupExportError) {
      if (typeof error.mediaBytes === "number") {
        currentSize = formatReadableBackupBytes(error.mediaBytes);
      }
      if (typeof error.maxBytes === "number") {
        maxSize = formatReadableBackupBytes(error.maxBytes);
      }
    }
    const hasDesktopFullBackup =
      typeof window !== "undefined" &&
      typeof window.electron?.workspaceSnapshot === "function";
    let descKey = "settings.backupErrorMediaTooLargeWebDesc";
    if (hasDesktopFullBackup) {
      descKey = "settings.backupErrorMediaTooLargeDesc";
    }
    const detail = t(descKey, {
      currentSize,
      maxSize,
    });
    return buildFormattedBackupError(title, detail);
  }

  if (isPermissionBackupError(code, cleanedMessage)) {
    return buildFormattedBackupError(
      t("settings.backupErrorPermissionTitle"),
      t("settings.backupErrorPermissionDesc"),
    );
  }

  const title = t("settings.backupErrorFailedTitle");
  if (cleanedMessage.length > 0) {
    const detail = t("settings.backupErrorGenericWithReason", {
      reason: cleanedMessage,
    });
    return buildFormattedBackupError(title, detail, cleanedMessage);
  }

  return buildFormattedBackupError(
    title,
    t("settings.backupErrorGenericFallback"),
  );
}
