import {
  AlertTriangleIcon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunitySharePayload,
  PreparedCommunitySharePreview,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { formatShareByteSize } from "./community-share-utils";
import styles from "./CommunityShareModal.module.css";

export interface CommunitySharePreviewPaneProps {
  preview: PreparedCommunitySharePreview | null;
  isScanning: boolean;
  scanError: string | null;
  showBlockingIssues?: boolean;
  onRescan: () => void;
}

/**
 * 将脱敏后的载荷格式化为只读预览文本，让用户所见即所得确认上传内容。
 *
 * @param {CommunitySharePayload} payload 脱敏后的分享载荷
 * @returns {string} 可读预览文本
 * @throws {never} 纯函数不抛出异常
 */
function formatPayloadPreview(payload: CommunitySharePayload): string {
  if (payload.kind === "mcp") {
    return JSON.stringify(payload, null, 2);
  }

  if (payload.kind === "rule") {
    return payload.content;
  }

  if (payload.systemPrompt && payload.systemPrompt.trim().length > 0) {
    return `[System]\n${payload.systemPrompt}\n\n[Prompt]\n${payload.content}`;
  }

  return payload.content;
}

/**
 * 轨道 B 分享弹窗右栏：展示安全扫描摘要、阻断项、MCP 脱敏对照表以及真实上传内容预览。
 *
 * @param {CommunitySharePreviewPaneProps} props 预览区属性
 * @returns {JSX.Element} 预览区视图
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunitySharePreviewPane({
  preview,
  isScanning,
  scanError,
  showBlockingIssues = true,
  onRescan,
}: CommunitySharePreviewPaneProps): JSX.Element {
  const { t } = useTranslation();

  if (isScanning && !preview) {
    return (
      <div className={styles.column} data-testid="community-share-scanning">
        <div className={styles.statusBar}>
          <span className="flex items-center gap-2">
            <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
            <span>
              {t("communityShare.scan.scanning", {
                defaultValue: "Checking for secrets and private paths...",
              })}
            </span>
          </span>
        </div>
      </div>
    );
  }

  if (scanError) {
    return (
      <div className={styles.column} data-testid="community-share-scan-error">
        <div
          role="alert"
          className={`${styles.statusBar} ${styles.statusBarBlocked}`}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <ShieldAlertIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span>{scanError}</span>
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={isScanning}
            onClick={onRescan}
            className="whitespace-nowrap shrink-0"
          >
            <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
            <span>
              {t("communityShare.scan.rescan", { defaultValue: "Scan again" })}
            </span>
          </Button>
        </div>
      </div>
    );
  }

  if (!preview) {
    return <div className={styles.column} />;
  }

  const isBlocked = preview.blocked;
  let statusBarClass = styles.statusBar;
  if (isBlocked) {
    statusBarClass = `${styles.statusBar} ${styles.statusBarBlocked}`;
  }

  const warningIssues = preview.issues.filter(
    (issue) => issue.severity === "warning",
  );
  const errorIssues = preview.issues.filter(
    (issue) => issue.severity === "error",
  );

  return (
    <div className={styles.column} data-testid="community-share-preview-pane">
      <div className={statusBarClass} aria-live="polite">
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {isBlocked && (
            <ShieldAlertIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
          )}
          {!isBlocked && (
            <ShieldCheckIcon
              aria-hidden="true"
              className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
            />
          )}
          <span>
            {isBlocked &&
              t("communityShare.scan.blockedSummary", {
                defaultValue:
                  "Sensitive content detected. Remove flagged items before sharing.",
              })}
            {!isBlocked &&
              t("communityShare.scan.passedSummary", {
                defaultValue:
                  "Safety check passed. No secrets or private local paths found.",
              })}
          </span>
        </span>
        <Button
          variant="secondary"
          size="sm"
          disabled={isScanning}
          onClick={onRescan}
          className="whitespace-nowrap shrink-0"
        >
          <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
          <span>
            {t("communityShare.scan.rescan", { defaultValue: "Scan again" })}
          </span>
        </Button>
      </div>

      {isBlocked && showBlockingIssues && (
        <div
          role="alert"
          className={styles.issueList}
          data-testid="community-share-blocked-issues"
        >
          {errorIssues.map((issue, index) => (
            <div key={`${issue.code}-${index}`} className={styles.issueItem}>
              <span className="font-semibold text-destructive">
                {issue.message}
              </span>
              {issue.suggestion && (
                <span className="text-muted-foreground">{issue.suggestion}</span>
              )}
            </div>
          ))}
          {errorIssues.length === 0 &&
            preview.blockingReasons.map((reason, index) => (
              <div key={`reason-${index}`} className={styles.issueItem}>
                <span className="font-semibold text-destructive">{reason}</span>
              </div>
            ))}
        </div>
      )}

      {warningIssues.length > 0 && (
        <div className={styles.panel}>
          <div className={styles.panelTitle}>
            <span className="flex items-center gap-1.5 text-amber-800 dark:text-amber-300">
              <AlertTriangleIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>
                {t("communityShare.scan.warningsTitle", {
                  defaultValue: "Notes before sharing",
                })}
              </span>
            </span>
          </div>
          {warningIssues.map((issue, index) => (
            <div key={`${issue.code}-${index}`} className={styles.hint}>
              {issue.message}
            </div>
          ))}
        </div>
      )}

      {preview.redactions.length > 0 && (
        <div className={styles.panel} data-testid="community-share-redactions">
          <div className={styles.panelTitle}>
            <span>
              {t("communityShare.mcpRedactionsTitle", {
                defaultValue: "Automatically sanitized fields",
              })}
            </span>
            <span className="text-muted-foreground">
              {preview.redactions.length}
            </span>
          </div>
          <div className={styles.redactionList}>
            {preview.redactions.map((item, index) => (
              <div
                key={`${item.target}-${item.key}-${index}`}
                className={styles.redactionRow}
              >
                <span className="font-mono font-medium text-foreground">
                  {item.key} → {item.placeholder}
                </span>
                <span className="truncate text-muted-foreground">
                  {item.reason}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className={styles.panel}>
        <div className={styles.panelTitle}>
          <span>
            {t("communityShare.previewTitle", {
              defaultValue: "Exact content to upload",
            })}
          </span>
          <span className="text-muted-foreground">
            {formatShareByteSize(preview.textBytes)}
          </span>
        </div>
        <pre className={styles.codePreview}>
          {formatPayloadPreview(preview.payload)}
        </pre>

        {preview.media.length > 0 && (
          <div className={styles.mediaStrip}>
            {preview.media.map((media) => (
              <img
                key={media.filename}
                src={`data:${media.mimeType};base64,${media.base64Data}`}
                alt={media.caption || media.filename}
                className={styles.mediaThumb}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
