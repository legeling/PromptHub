import { AlertCircleIcon, XIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  WorkspaceSnapshotProgressEvent,
  WorkspaceSnapshotProgressPhase,
} from "@prompthub/shared/types/workspace-snapshot";
import type { BackupExportErrorNotice } from "./useBackupExportActions";

const MIN_PROGRESS_PERCENT = 0;
const MAX_PROGRESS_PERCENT = 100;
const INDETERMINATE_PROGRESS_PERCENT = 18;

/** 全量备份实时进度与报错反馈组件属性。 */
export interface FullBackupProgressFeedbackProps {
  isExporting: boolean;
  progress: WorkspaceSnapshotProgressEvent | null;
  errorNotice: BackupExportErrorNotice | null;
  onDismissError: () => void;
  formatBytes: (bytes: number) => string;
}

/** 备份导出报错内联提示属性。 */
export interface BackupExportErrorAlertProps {
  errorNotice: BackupExportErrorNotice;
  onDismiss: () => void;
}

/**
 * 将主进程快照阶段枚举映射为面向终端用户的清晰中文/多语言文案。
 *
 * @param phase - 快照导出阶段（空值表示正在等待用户选择保存位置）
 * @param t - i18next 翻译函数
 * @returns 阶段说明文本
 * @throws {never} 本函数不主动抛出异常
 */
function resolveBackupPhaseLabel(
  phase: WorkspaceSnapshotProgressPhase | undefined,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (phase === "preflight") {
    return t("settings.backupPhasePreflight");
  }
  if (phase === "database") {
    return t("settings.backupPhaseDatabase");
  }
  if (phase === "archiving") {
    return t("settings.backupPhaseArchiving");
  }
  if (phase === "finalizing") {
    return t("settings.backupPhaseFinalizing");
  }
  if (phase === "completed") {
    return t("settings.backupPhaseCompleted");
  }
  if (phase === "failed") {
    return t("settings.backupPhaseFailed");
  }
  return t("settings.backupPhasePreparing");
}

/**
 * 计算进度条展示百分比与是否为不确定进度态。
 *
 * @param progress - 实时进度事件
 * @returns 百分比整数（0-100）与是否处于不确定动画态
 * @throws {never} 本函数不主动抛出异常
 */
function resolveProgressMetrics(
  progress: WorkspaceSnapshotProgressEvent | null,
): { percent: number; indeterminate: boolean } {
  if (!progress) {
    return { percent: INDETERMINATE_PROGRESS_PERCENT, indeterminate: true };
  }
  if (progress.phase === "completed") {
    return { percent: MAX_PROGRESS_PERCENT, indeterminate: false };
  }
  if (progress.totalBytes > 0) {
    const rawPercent = Math.round(
      (progress.processedBytes / progress.totalBytes) * MAX_PROGRESS_PERCENT,
    );
    const clamped = Math.min(
      MAX_PROGRESS_PERCENT,
      Math.max(MIN_PROGRESS_PERCENT, rawPercent),
    );
    return { percent: clamped, indeterminate: false };
  }
  if (progress.totalFiles > 0) {
    const rawPercent = Math.round(
      (progress.processedFiles / progress.totalFiles) * MAX_PROGRESS_PERCENT,
    );
    const clamped = Math.min(
      MAX_PROGRESS_PERCENT,
      Math.max(MIN_PROGRESS_PERCENT, rawPercent),
    );
    return { percent: clamped, indeterminate: false };
  }
  return { percent: INDETERMINATE_PROGRESS_PERCENT, indeterminate: true };
}

/**
 * 渲染高对比度的导出失败内联提示框，明确展示失败原因与建议。
 *
 * @param props - 报错信息与关闭回调
 * @returns 报错提示组件
 * @throws {never} 纯展示组件不主动抛出异常
 */
export function BackupExportErrorAlert({
  errorNotice,
  onDismiss,
}: BackupExportErrorAlertProps) {
  const { t } = useTranslation();

  return (
    <div
      role="alert"
      data-testid={`backup-export-error-${errorNotice.source}`}
      className="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-3 text-xs text-foreground"
    >
      <AlertCircleIcon
        aria-hidden="true"
        className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
      />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="font-semibold text-destructive">{errorNotice.title}</div>
        <div className="leading-5 text-foreground/90">{errorNotice.detail}</div>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t("common.close")}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <XIcon aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/**
 * 全量备份实时状态反馈区：按需懒加载展示进度条、阶段文案、已处理体积与明确错误提示。
 *
 * @param props - 导出进行态、实时进度、错误提示与字节格式化函数
 * @returns 全量备份进度与错误反馈组件
 * @throws {never} 纯展示组件不主动抛出异常
 */
export function FullBackupProgressFeedback({
  isExporting,
  progress,
  errorNotice,
  onDismissError,
  formatBytes,
}: FullBackupProgressFeedbackProps) {
  const { t } = useTranslation();

  const shouldShowProgress =
    isExporting || (progress !== null && progress.phase === "completed");
  const hasFullError = errorNotice !== null && errorNotice.source === "full";
  const phaseLabel = resolveBackupPhaseLabel(progress?.phase, t);
  const metrics = resolveProgressMetrics(progress);

  let barClassName =
    "h-full rounded-full bg-primary transition-[width] duration-150";
  if (metrics.indeterminate) {
    barClassName =
      "h-full rounded-full bg-primary/70 animate-pulse transition-[width] duration-150";
  }

  let bytesSummary = "";
  if (progress && progress.totalBytes > 0) {
    bytesSummary = `${formatBytes(progress.processedBytes)} / ${formatBytes(progress.totalBytes)}`;
  }

  let filesSummary = "";
  if (progress && progress.totalFiles > 0) {
    filesSummary = t("settings.backupProgressFiles", {
      processed: progress.processedFiles,
      total: progress.totalFiles,
    });
  }

  let ariaValueNow: number | undefined = metrics.percent;
  if (metrics.indeterminate) {
    ariaValueNow = undefined;
  }

  return (
    <div className="space-y-3">
      {shouldShowProgress && !hasFullError && (
        <div
          role="status"
          aria-live="polite"
          data-testid="full-backup-progress"
          className="space-y-2 rounded-lg border border-border bg-muted/30 px-3.5 py-3"
        >
          <div className="flex items-center justify-between gap-3 text-xs">
            <span className="font-medium text-foreground">{phaseLabel}</span>
            {!metrics.indeterminate && (
              <span className="tabular-nums font-medium text-muted-foreground">
                {`${metrics.percent}%`}
              </span>
            )}
          </div>
          <div
            role="progressbar"
            aria-label={phaseLabel}
            aria-valuemin={MIN_PROGRESS_PERCENT}
            aria-valuemax={MAX_PROGRESS_PERCENT}
            aria-valuenow={ariaValueNow}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            <div
              className={barClassName}
              style={{ width: `${metrics.percent}%` }}
            />
          </div>
          {(bytesSummary.length > 0 || filesSummary.length > 0) && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
              <span>{bytesSummary}</span>
              <span>{filesSummary}</span>
            </div>
          )}
        </div>
      )}

      {hasFullError && errorNotice && (
        <BackupExportErrorAlert
          errorNotice={errorNotice}
          onDismiss={onDismissError}
        />
      )}
    </div>
  );
}
