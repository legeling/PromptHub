import {
  ArrowUpCircleIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  Loader2Icon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunityShareLocalRecord,
  PreparedCommunitySharePreview,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { CollapsibleSection } from "../ui/CollapsibleSection";
import { CommunitySharePreviewPane } from "./CommunitySharePreviewPane";
import { CommunityShareStatusBadge } from "./CommunityShareStatusBadge";
import { isSafeHttpUrl } from "./community-share-utils";
import { useShareCopyFeedback } from "./useShareCopyFeedback";
import styles from "./CommunityShareModal.module.css";

export interface CommunityShareManagedPaneProps {
  record: CommunityShareLocalRecord;
  preview: PreparedCommunitySharePreview | null;
  hasLocalChanges: boolean;
  isScanning: boolean;
  isUpdating: boolean;
  isUnpublishing: boolean;
  actionError: string | null;
  autoCopied?: boolean;
  onRescan: () => void;
  onUpdateShare: () => void;
}

/**
 * 轨道 B 已分享管理面板：展示短链（发布后自动复制）、深链复制、本地变更一键更新与可折叠脱敏预览。
 *
 * @param {CommunityShareManagedPaneProps} props 管理面板参数
 * @returns {JSX.Element} 已分享管理视图
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunityShareManagedPane({
  record,
  preview,
  hasLocalChanges,
  isScanning,
  isUpdating,
  isUnpublishing,
  actionError,
  autoCopied = false,
  onRescan,
  onUpdateShare,
}: CommunityShareManagedPaneProps): JSX.Element {
  const { t } = useTranslation();
  const { copiedKey, copyText } = useShareCopyFeedback();

  let badgeStatus: "public" | "unlisted" | "outdated" = "public";
  if (hasLocalChanges) {
    badgeStatus = "outdated";
  } else if (record.visibility === "unlisted") {
    badgeStatus = "unlisted";
  }

  const canOpenShareUrl = isSafeHttpUrl(record.shareUrl);
  const isBlockedForUpdate = Boolean(preview?.blocked);
  const showWebCopied = copiedKey === "web" || (copiedKey === null && autoCopied);

  return (
    <div className={styles.column} data-testid="community-share-managed-pane">
      <div className={styles.statusBar}>
        <div className="flex flex-wrap items-center gap-2">
          <CommunityShareStatusBadge
            status={badgeStatus}
            version={record.version}
          />
          <span className="text-xs text-muted-foreground">{record.license}</span>
        </div>
        <span className="truncate text-xs text-muted-foreground">
          {record.title}
        </span>
      </div>

      {hasLocalChanges && (
        <div
          className={styles.statusBar}
          data-testid="community-share-drift-banner"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2 text-xs text-foreground">
            <ArrowUpCircleIcon
              aria-hidden="true"
              className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
            />
            <span>
              {t("communityShare.managed.localChangedHint", {
                version: record.version,
                defaultValue:
                  "Local copy changed. Community Store still shows v{{version}}.",
              })}
            </span>
          </span>
          <Button
            variant="primary"
            size="sm"
            data-testid="community-share-update-button"
            disabled={isUpdating || isUnpublishing || isBlockedForUpdate}
            className="whitespace-nowrap shrink-0"
            onClick={onUpdateShare}
          >
            {isUpdating && (
              <Loader2Icon
                aria-hidden="true"
                className="h-3.5 w-3.5 animate-spin"
              />
            )}
            <span>
              {t("communityShare.managed.updateVersion", {
                defaultValue: "Update store listing",
              })}
            </span>
          </Button>
        </div>
      )}

      <div className={styles.field}>
        <label className={styles.label}>
          {t("communityShare.managed.webLinkLabel", {
            defaultValue: "Share link",
          })}
        </label>
        <div className={styles.linkBox}>
          <input
            type="text"
            readOnly
            data-focus-ring="none"
            value={record.shareUrl}
            aria-label={t("communityShare.managed.webLinkLabel", {
              defaultValue: "Share link",
            })}
            className={styles.linkInput}
          />
          {canOpenShareUrl && (
            <a
              href={record.shareUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t("communityShare.managed.openWebLink", {
                defaultValue: "Open share link",
              })}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <ExternalLinkIcon aria-hidden="true" className="h-4 w-4" />
            </a>
          )}
          <Button
            variant="primary"
            size="sm"
            data-testid="community-share-copy-web-link"
            className="whitespace-nowrap shrink-0"
            onClick={() => {
              void copyText("web", record.shareUrl);
            }}
          >
            {showWebCopied && (
              <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            {!showWebCopied && (
              <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            <span>
              {showWebCopied && t("common.copied", { defaultValue: "Copied" })}
              {!showWebCopied &&
                t("communityShare.managed.copyLink", {
                  defaultValue: "Copy link",
                })}
            </span>
          </Button>
        </div>
      </div>

      <div className={styles.field}>
        <label className={styles.label}>
          {t("communityShare.managed.deepLinkLabel", {
            defaultValue: "Desktop app link",
          })}
        </label>
        <div className={styles.linkBox}>
          <input
            type="text"
            readOnly
            data-focus-ring="none"
            value={record.deepLinkUrl}
            aria-label={t("communityShare.managed.deepLinkLabel", {
              defaultValue: "Desktop app link",
            })}
            className={styles.linkInput}
          />
          <Button
            variant="secondary"
            size="sm"
            data-testid="community-share-copy-deep-link"
            className="whitespace-nowrap shrink-0"
            onClick={() => {
              void copyText("deep", record.deepLinkUrl);
            }}
          >
            {copiedKey === "deep" && (
              <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            {copiedKey !== "deep" && (
              <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            <span>
              {copiedKey === "deep" &&
                t("common.copied", { defaultValue: "Copied" })}
              {copiedKey !== "deep" &&
                t("communityShare.managed.copyLink", {
                  defaultValue: "Copy link",
                })}
            </span>
          </Button>
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          className={`${styles.statusBar} ${styles.statusBarBlocked}`}
        >
          <span>{actionError}</span>
        </div>
      )}

      <CollapsibleSection
        title={t("communityShare.managed.inspectPreview", {
          defaultValue: "View content to send",
        })}
        defaultOpen={isBlockedForUpdate}
      >
        <CommunitySharePreviewPane
          preview={preview}
          isScanning={isScanning}
          scanError={null}
          onRescan={onRescan}
        />
      </CollapsibleSection>
    </div>
  );
}
