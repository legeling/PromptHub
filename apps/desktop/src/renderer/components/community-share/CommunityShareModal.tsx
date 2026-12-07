import { useState } from "react";
import { Loader2Icon, Trash2Icon, UploadCloudIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CommunityShareKind } from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Modal } from "../ui/Modal";
import { CommunityShareManagedPane } from "./CommunityShareManagedPane";
import { CommunitySharePublishForm } from "./CommunitySharePublishForm";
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
 * 轨道 B（Prompt / Rules / 脱敏 MCP）一键分享主弹窗：采用固定顶栏 + 可滚动双栏内容区 + 固定吸底操作栏三段式布局。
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
              defaultValue: "Stop sharing & remove",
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
  } else {
    modalFooter = (
      <div
        className={styles.stickyFooter}
        data-testid="community-share-sticky-footer"
      >
        <span className={styles.hint}>
          {t("communityShare.form.disclaimer", {
            defaultValue:
              "You can update or stop sharing at any time from this device.",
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
                defaultValue: "Publish & get link",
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
          defaultValue: "Share to Community Store",
        })}
        subtitle={assetTitle || controller.preview?.title}
        footer={modalFooter}
        size="xl"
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
            onTitleChange={controller.setTitle}
            onDescriptionChange={controller.setDescription}
            onTagsTextChange={controller.setTagsText}
            onAuthorChange={controller.setAuthor}
            onLicenseChange={controller.setLicense}
            onVisibilityChange={controller.setVisibility}
            onRescan={() => {
              void controller.runPrepare();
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
        isLoading={controller.isUnpublishing}
      />
    </>
  );
}
