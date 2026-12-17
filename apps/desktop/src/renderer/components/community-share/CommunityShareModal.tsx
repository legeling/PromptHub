import { useEffect, useRef, useState } from "react";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  Loader2Icon,
  Trash2Icon,
  UploadCloudIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CommunityShareKind } from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Modal } from "../ui/Modal";
import { CommunityShareManagedPane } from "./CommunityShareManagedPane";
import { CommunitySharePublishForm } from "./CommunitySharePublishForm";
import { isCommunityShareSubmitShortcut } from "./community-share-utils";
import { useCommunityShareModalController } from "./useCommunityShareModalController";
import styles from "./CommunityShareModal.module.css";

export interface CommunityShareModalProps {
  isOpen: boolean;
  kind: CommunityShareKind;
  assetId: string | null;
  assetTitle?: string;
  onClose: () => void;
}

/**
 * 轨道 B（Prompt / Rules / 脱敏 MCP）极简单栏一键分享弹窗：
 * 默认一键生成并复制分享短链，离线或未连上社区服务时直接切换脱敏 Markdown 复制与文件导出。
 *
 * @param {CommunityShareModalProps} props 弹窗入参
 * @returns {JSX.Element | null} 分享弹窗
 * @throws {never} 异步错误均在子视图内联呈现
 */
export function CommunityShareModal(
  props: CommunityShareModalProps,
): JSX.Element | null {
  if (!props.isOpen || !props.assetId) {
    return null;
  }

  return <CommunityShareModalContent {...props} assetId={props.assetId} />;
}

function CommunityShareModalContent({
  isOpen,
  kind,
  assetId,
  assetTitle,
  onClose,
}: CommunityShareModalProps & { assetId: string }): JSX.Element {
  const { t } = useTranslation();
  const [isUnpublishConfirmOpen, setIsUnpublishConfirmOpen] = useState(false);
  const controller = useCommunityShareModalController({
    isOpen,
    kind,
    assetId,
    onClose,
  });

  const canPublish =
    Boolean(controller.preview) &&
    !controller.preview?.blocked &&
    !controller.scanError &&
    !controller.isScanning &&
    !controller.isPublishing &&
    controller.title.trim().length > 0;

  const canQuickPublish =
    isOpen &&
    !controller.managedRecord &&
    !controller.isOfflineFallback &&
    !isUnpublishConfirmOpen &&
    canPublish;

  const quickPublishRef = useRef<() => void>(() => undefined);
  quickPublishRef.current = () => {
    void controller.handlePublish();
  };

  useEffect(() => {
    if (!canQuickPublish) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isCommunityShareSubmitShortcut(event)) {
        return;
      }
      event.preventDefault();
      quickPublishRef.current();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [canQuickPublish]);

  let modalFooter: JSX.Element;
  if (controller.managedRecord) {
    modalFooter = (
      <div
        className={styles.stickyFooter}
        data-testid="community-share-sticky-footer"
      >
        <Button
          variant="danger"
          size="sm"
          data-testid="community-share-unpublish-button"
          disabled={controller.isUnpublishing || controller.isUpdating}
          className="whitespace-nowrap shrink-0"
          onClick={() => {
            setIsUnpublishConfirmOpen(true);
          }}
        >
          <Trash2Icon aria-hidden="true" className="h-3.5 w-3.5" />
          <span>
            {t("communityShare.managed.unpublish", {
              defaultValue: "Remove from store",
            })}
          </span>
        </Button>
        <Button
          variant="primary"
          size="sm"
          className="whitespace-nowrap shrink-0"
          onClick={onClose}
        >
          {t("common.done", { defaultValue: "Done" })}
        </Button>
      </div>
    );
  } else if (controller.isOfflineFallback) {
    modalFooter = (
      <div
        className={styles.stickyFooter}
        data-testid="community-share-sticky-footer"
      >
        <Button
          variant="secondary"
          size="sm"
          className="whitespace-nowrap shrink-0"
          onClick={onClose}
        >
          {t("common.close", { defaultValue: "Close" })}
        </Button>
        <div className={styles.footerActions}>
          <Button
            variant="secondary"
            size="sm"
            data-testid="community-share-export-file"
            className="whitespace-nowrap shrink-0"
            onClick={controller.handleExportShareFile}
          >
            <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />
            <span>
              {t("communityShare.offline.exportFile", {
                defaultValue: "Export share file",
              })}
            </span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="community-share-copy-markdown"
            className="whitespace-nowrap shrink-0"
            onClick={() => {
              void controller.handleCopySanitizedMarkdown();
            }}
          >
            {controller.markdownCopied && (
              <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            {!controller.markdownCopied && (
              <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            <span>
              {controller.markdownCopied &&
                t("common.copied", { defaultValue: "Copied" })}
              {!controller.markdownCopied &&
                t("communityShare.offline.copyMarkdown", {
                  defaultValue: "Copy sanitized Markdown",
                })}
            </span>
          </Button>
        </div>
      </div>
    );
  } else {
    modalFooter = (
      <div
        className={styles.stickyFooter}
        data-testid="community-share-sticky-footer"
      >
        <span className={styles.hint}>
          {t("communityShare.form.disclaimer", {
            defaultValue: "Update or remove from store anytime.",
          })}
        </span>
        <div className={styles.footerActions}>
          <Button
            variant="secondary"
            size="sm"
            className="whitespace-nowrap shrink-0"
            onClick={onClose}
          >
            {t("common.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="community-share-publish-button"
            disabled={!canPublish}
            className="whitespace-nowrap shrink-0"
            onClick={() => {
              void controller.handlePublish();
            }}
          >
            {controller.isPublishing && (
              <Loader2Icon
                aria-hidden="true"
                className="h-3.5 w-3.5 animate-spin"
              />
            )}
            {!controller.isPublishing && (
              <UploadCloudIcon aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            <span>
              {t("communityShare.form.publishAction", {
                defaultValue: "Publish to Community Store",
              })}
            </span>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        title={t("communityShare.modalTitle", {
          defaultValue: "Publish to Community Store",
        })}
        subtitle={assetTitle || controller.preview?.title}
        footer={modalFooter}
        size="md"
      >
        {controller.managedRecord && (
          <CommunityShareManagedPane
            record={controller.managedRecord}
            preview={controller.preview}
            hasLocalChanges={controller.hasLocalChanges}
            isScanning={controller.isScanning}
            isUpdating={controller.isUpdating}
            isUnpublishing={controller.isUnpublishing}
            actionError={controller.actionError}
            autoCopied={
              controller.autoCopiedShareId === controller.managedRecord.shareId
            }
            onRescan={() => {
              void controller.runPrepare();
            }}
            onUpdateShare={() => {
              void controller.handleUpdate();
            }}
          />
        )}

        {!controller.managedRecord && (
          <CommunitySharePublishForm
            title={controller.title}
            description={controller.description}
            tagsText={controller.tagsText}
            author={controller.author}
            license={controller.license}
            visibility={controller.visibility}
            preview={controller.preview}
            isScanning={controller.isScanning}
            scanError={controller.scanError}
            actionError={controller.actionError}
            isOfflineFallback={controller.isOfflineFallback}
            isServiceUnconfigured={controller.isServiceUnconfigured}
            onTitleChange={controller.setTitle}
            onDescriptionChange={controller.setDescription}
            onTagsTextChange={controller.setTagsText}
            onAuthorChange={controller.setAuthor}
            onLicenseChange={controller.setLicense}
            onVisibilityChange={controller.setVisibility}
            onRescan={() => {
              void controller.runPrepare({ preserveForm: true });
            }}
            onRetryOnline={() => {
              void controller.handlePublish();
            }}
          />
        )}
      </Modal>

      <ConfirmDialog
        isOpen={isUnpublishConfirmOpen}
        onClose={() => {
          setIsUnpublishConfirmOpen(false);
        }}
        onConfirm={() => {
          setIsUnpublishConfirmOpen(false);
          void controller.handleUnpublish();
        }}
        title={t("communityShare.managed.unpublishConfirmTitle", {
          defaultValue: "Remove this item from Community Store?",
        })}
        message={t("communityShare.managed.unpublishConfirmMessage", {
          defaultValue:
            "It will be removed from the Community Store and its share link will stop working right away. Your local copy stays untouched.",
        })}
        confirmText={t("communityShare.managed.unpublishConfirmAction", {
          defaultValue: "Remove from store",
        })}
        variant="destructive"
        isLoading={controller.isUnpublishing}
      />
    </>
  );
}
