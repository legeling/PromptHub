import type { ReactNode } from "react";
import {
  BookmarkCheckIcon,
  BookmarkPlusIcon,
  CopyIcon,
  FolderOpenIcon,
  Loader2Icon,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "../ui/Button";
import { CommunityShareEngagementBar } from "../community-share/CommunityShareEngagementBar";
import type { PromptStoreCollectStatus } from "./prompt-store-utils";
import styles from "./PromptStoreDetailModal.module.css";

export interface PromptStoreDetailFooterProps {
  needsVariableFill: boolean;
  mediaCount: number;
  hasBlockedSafety: boolean;
  effectiveCollected: boolean;
  collectStatus: PromptStoreCollectStatus;
  collectErrorAsset: string | null;
  collectErrorMessage: string | null;
  canOpenInLibrary: boolean;
  communityShareId?: string;
  likeCount?: number;
  useCount?: number;
  onTryCopy: () => void;
  onCollect: () => void;
  onOpenInLibrary: () => void;
}

/**
 * 渲染详情弹窗底部操作栏：展示 SHA-256 校验失败红条、免收藏试用按钮与收藏四态按钮。
 *
 * @param {PromptStoreDetailFooterProps} props 底栏属性
 * @returns {JSX.Element} 底部操作栏
 * @throws {Error} 本函数不主动抛出异常
 */
export function PromptStoreDetailFooter({
  needsVariableFill,
  mediaCount,
  hasBlockedSafety,
  effectiveCollected,
  collectStatus,
  collectErrorAsset,
  collectErrorMessage,
  canOpenInLibrary,
  communityShareId,
  likeCount,
  useCount,
  onTryCopy,
  onCollect,
  onOpenInLibrary,
}: PromptStoreDetailFooterProps): JSX.Element {
  const { t } = useTranslation();

  let alertContent: ReactNode = null;
  if (collectStatus === "integrity_error" && collectErrorAsset) {
    alertContent = (
      <div
        role="alert"
        aria-live="polite"
        data-testid="prompt-store-integrity-error"
        className={styles.alertBar}
      >
        <span>
          {t("promptStore.detailIntegrityError", {
            asset: collectErrorAsset,
            defaultValue:
              "File check failed ({{asset}}). Nothing was saved locally. Please try again.",
          })}
        </span>
      </div>
    );
  } else if (collectStatus === "error" && collectErrorMessage) {
    alertContent = (
      <div
        role="alert"
        aria-live="polite"
        data-testid="prompt-store-collect-error"
        className={styles.alertBar}
      >
        <span>{collectErrorMessage}</span>
      </div>
    );
  } else if (hasBlockedSafety) {
    alertContent = (
      <div role="alert" aria-live="polite" className={styles.alertBar}>
        <span>
          {t("promptStore.detailBlockedHint", {
            defaultValue:
              "Safety check found a high-risk issue, so saving is disabled.",
          })}
        </span>
      </div>
    );
  }

  let tryButtonLabel = t("promptStore.detailCopyPrompt", {
    defaultValue: "Copy prompt",
  });
  if (needsVariableFill) {
    tryButtonLabel = t("promptStore.detailFillAndCopy", {
      defaultValue: "Fill & Copy",
    });
  }

  let collectActionNode: ReactNode;
  if (collectStatus === "collecting") {
    collectActionNode = (
      <Button
        variant="primary"
        size="sm"
        disabled
        data-testid="prompt-store-collect-button"
        className="h-9 rounded-lg px-4"
      >
        <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
        <span>
          {t("promptStore.detailCollecting", {
            defaultValue: "Checking & saving...",
          })}
        </span>
      </Button>
    );
  } else if (effectiveCollected) {
    collectActionNode = (
      <>
        <span
          data-testid="prompt-store-detail-collected"
          className={styles.collectedState}
        >
          <BookmarkCheckIcon aria-hidden="true" className="h-4 w-4" />
          <span>
            {t("promptStore.detailCollected", {
              defaultValue: "Saved",
            })}
          </span>
        </span>
        {canOpenInLibrary && (
          <Button
            variant="secondary"
            size="sm"
            onClick={onOpenInLibrary}
            className="h-9 rounded-lg px-3.5 font-medium"
          >
            <FolderOpenIcon aria-hidden="true" className="h-4 w-4" />
            <span>
              {t("promptStore.detailOpenInLibrary", {
                defaultValue: "View in library",
              })}
            </span>
          </Button>
        )}
      </>
    );
  } else {
    let collectLabel = t("promptStore.detailCollect", {
      defaultValue: "Save to library",
    });
    if (mediaCount > 0) {
      collectLabel = t("promptStore.detailCollectWithMedia", {
        count: mediaCount,
        defaultValue: "Save to library ({{count}} previews)",
      });
    }

    collectActionNode = (
      <Button
        variant="primary"
        size="sm"
        disabled={hasBlockedSafety}
        data-testid="prompt-store-collect-button"
        onClick={onCollect}
        className="h-9 rounded-lg px-4"
      >
        <BookmarkPlusIcon aria-hidden="true" className="h-4 w-4" />
        <span>{collectLabel}</span>
      </Button>
    );
  }

  return (
    <footer className={styles.footer}>
      {alertContent}
      {communityShareId && (
        <div className="mb-2">
          <CommunityShareEngagementBar
            kind="prompt"
            shareId={communityShareId}
            initialLikes={likeCount}
            uses={useCount}
          />
        </div>
      )}
      <div className={styles.footerActions}>
        <Button
          variant="secondary"
          size="sm"
          data-testid="prompt-store-try-button"
          onClick={onTryCopy}
          className="h-9 rounded-lg px-3.5 font-medium"
        >
          <CopyIcon aria-hidden="true" className="h-4 w-4" />
          <span>{tryButtonLabel}</span>
        </Button>
        {collectActionNode}
      </div>
    </footer>
  );
}
