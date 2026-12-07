import { useState } from "react";
import {
  ArrowUpCircleIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  Loader2Icon,
  Trash2Icon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunityShareLocalRecord,
  PreparedCommunitySharePreview,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { CollapsibleSection } from "../ui/CollapsibleSection";
import { ConfirmDialog } from "../ui/ConfirmDialog";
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
  onRescan: () => void;
  onUpdateShare: () => void;
  onUnpublishShare: () => Promise<void>;
  onClose: () => void;
}

/**
 * 轨道 B 已分享管理面板：提供短链与深链复制、本地变更一键同步更新以及二次确认下架。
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
  onRescan,
  onUpdateShare,
  onUnpublishShare,
  onClose,
}: CommunityShareManagedPaneProps): JSX.Element {
  const { t } = useTranslation();
  const { copiedKey, copyText } = useShareCopyFeedback();
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);

  let badgeStatus: "public" | "unlisted" | "outdated" = "public";
  if (hasLocalChanges) {
    badgeStatus = "outdated";
  } else if (record.visibility === "unlisted") {
    badgeStatus = "unlisted";
  }

  const canOpenShareUrl = isSafeHttpUrl(record.shareUrl);
  const isBlockedForUpdate = Boolean(preview?.blocked);

  return (
    <div className={styles.column} data-testid="community-share-managed-pane">
      <div className={styles.statusBar}>
        <div className="flex flex-wrap items-center gap-2">
          <CommunityShareStatusBadge status={badgeStatus} version={record.version} />
          <span className="text-xs text-muted-foreground">{record.license}</span>
        </div>
        <span className="truncate text-xs text-muted-foreground">{record.title}</span>
      </div>

      {hasLocalChanges && (
        <div className={styles.statusBar} data-testid="community-share-drift-banner">
          <span className="flex items-center gap-2 text-xs text-foreground">
            <ArrowUpCircleIcon
              aria-hidden="true"
              className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
            />
            <span>
              {t("communityShare.managed.localChangedHint", {
                version: record.version,
                defaultValue:
                  "Your local content changed. Community still shows v{{version}}.",
              })}
            </span>
          </span>
          <Button
            variant="primary"
            size="sm"
            data-testid="community-share-update-button"
            disabled={isUpdating || isUnpublishing || isBlockedForUpdate}
            onClick={onUpdateShare}
          >
            {isUpdating && (
              <Loader2Icon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
            )}
            <span>
              {t("communityShare.managed.updateVersion", {
                defaultValue: "Update shared version",
              })}
            </span>
          </Button>
        </div>
      )}

      <div className={styles.field}>
        <label className={styles.label}>
          {t("communityShare.managed.webLinkLabel", { defaultValue: "Share link" })}
        </label>
        <div className={styles.linkBox}>
          <input
            type="text"
            readOnly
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
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <ExternalLinkIcon aria-hidden="true" className="h-4 w-4" />
            </a>
          )}
          <Button
            variant="secondary"
            size="sm"
            data-testid="community-share-copy-web-link"
            onClick={() => {
              void copyText("web", record.shareUrl);
            }}
          >
            {copiedKey === "web" && <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />}
            {copiedKey !== "web" && <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />}
            <span>
              {copiedKey === "web" && t("common.copied", { defaultValue: "Copied" })}
              {copiedKey !== "web" &&
                t("communityShare.managed.copyLink", { defaultValue: "Copy" })}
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
            onClick={() => {
              void copyText("deep", record.deepLinkUrl);
            }}
          >
            {copiedKey === "deep" && <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />}
            {copiedKey !== "deep" && <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />}
            <span>
              {copiedKey === "deep" && t("common.copied", { defaultValue: "Copied" })}
              {copiedKey !== "deep" &&
                t("communityShare.managed.copyLink", { defaultValue: "Copy" })}
            </span>
          </Button>
        </div>
        <span className={styles.hint}>
          {t("communityShare.managed.deepLinkHint", {
            defaultValue:
              "Opens directly in PromptHub for preview and one-click import.",
          })}
        </span>
      </div>

      {actionError && (
        <div role="alert" className={`${styles.statusBar} ${styles.statusBarBlocked}`}>
          <span>{actionError}</span>
        </div>
      )}

      <CollapsibleSection
        title={t("communityShare.managed.inspectPreview", {
          defaultValue: "View sanitized preview",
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

      <div className={styles.footer}>
        <Button
          variant="danger"
          size="sm"
          data-testid="community-share-unpublish-button"
          disabled={isUnpublishing || isUpdating}
          onClick={() => {
            setIsConfirmOpen(true);
          }}
        >
          <Trash2Icon aria-hidden="true" className="h-3.5 w-3.5" />
          <span>
            {t("communityShare.managed.unpublish", {
              defaultValue: "Stop sharing & remove",
            })}
          </span>
        </Button>

        <Button variant="primary" size="sm" onClick={onClose}>
          {t("common.done", { defaultValue: "Done" })}
        </Button>
      </div>

      <ConfirmDialog
        isOpen={isConfirmOpen}
        onClose={() => {
          setIsConfirmOpen(false);
        }}
        onConfirm={() => {
          setIsConfirmOpen(false);
          void onUnpublishShare();
        }}
        title={t("communityShare.managed.unpublishConfirmTitle", {
          defaultValue: "Stop sharing this item?",
        })}
        message={t("communityShare.managed.unpublishConfirmMessage", {
          defaultValue:
            "The share link and community store listing will stop working immediately. Your local copy stays untouched.",
        })}
        confirmText={t("communityShare.managed.unpublishConfirmAction", {
          defaultValue: "Stop sharing",
        })}
        variant="destructive"
        isLoading={isUnpublishing}
      />
    </div>
  );
}
