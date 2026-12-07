import { useTranslation } from "react-i18next";
import type { CommunityShareKind } from "@prompthub/shared/types";

import { Modal } from "../ui/Modal";
import { CommunityShareManagedPane } from "./CommunityShareManagedPane";
import { CommunitySharePublishForm } from "./CommunitySharePublishForm";
import { useCommunityShareModalController } from "./useCommunityShareModalController";

export interface CommunityShareModalProps {
  isOpen: boolean;
  kind: CommunityShareKind;
  assetId: string | null;
  assetTitle?: string;
  onClose: () => void;
}

/**
 * 轨道 B（Prompt / Rules / 脱敏 MCP）一键分享主弹窗：按分享态切换发布表单与已分享管理视图。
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
  const controller = useCommunityShareModalController({
    isOpen,
    kind,
    assetId,
    onClose,
  });

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t("communityShare.modalTitle", {
        defaultValue: "Share to Community Store",
      })}
      subtitle={assetTitle || controller.preview?.title}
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
          onUnpublishShare={controller.handleUnpublish}
          onClose={onClose}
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
          isPublishing={controller.isPublishing}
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
          onPublish={() => {
            void controller.handlePublish();
          }}
          onClose={onClose}
        />
      )}
    </Modal>
  );
}
