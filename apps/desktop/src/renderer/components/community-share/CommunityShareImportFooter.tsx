import { AlertTriangleIcon, DownloadIcon, Loader2Icon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunityShareDeepLinkErrorCode,
  CommunityShareRemotePreview,
  ImportCommunityShareMode,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import styles from "./CommunityShareImportDialog.module.css";

/**
 * 深链解析错误弹窗：当 `prompthub://share/...` 链接格式非法或资产类型不受支持时展示。
 *
 * @param {{ errorCode: CommunityShareDeepLinkErrorCode; onClose: () => void }} props 错误码与关闭回调
 * @returns {JSX.Element} 错误提示弹窗
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunityShareImportErrorModal({
  errorCode,
  onClose,
}: {
  errorCode: CommunityShareDeepLinkErrorCode;
  onClose: () => void;
}): JSX.Element {
  const { t } = useTranslation();

  let errorMessage = t("communityShare.import.invalidLink", {
    defaultValue: "This share link is invalid.",
  });
  if (errorCode === "COMMUNITY_SHARE_LINK_UNSUPPORTED_KIND") {
    errorMessage = t("communityShare.import.unsupportedKind", {
      defaultValue: "This share link type is not supported by this version.",
    });
  }

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={t("communityShare.import.errorTitle", {
        defaultValue: "Cannot open share link",
      })}
      size="sm"
    >
      <div
        role="alert"
        className={styles.container}
        data-testid="community-share-deeplink-error"
      >
        <div className={`${styles.notice} ${styles.noticeError}`}>
          <AlertTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <span>{errorMessage}</span>
        </div>
        <div className={styles.footer}>
          <div />
          <Button variant="primary" size="sm" onClick={onClose}>
            {t("common.close", { defaultValue: "Close" })}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export interface CommunityShareImportFooterProps {
  preview: CommunityShareRemotePreview | null;
  isImporting: boolean;
  onImport: (mode: ImportCommunityShareMode) => void;
  onClose: () => void;
}

/**
 * 深链导入弹窗底部动作栏：按新建导入 / 同版本重复 / 远端新版本二选一渲染确认按钮。
 *
 * @param {CommunityShareImportFooterProps} props 底部操作栏入参
 * @returns {JSX.Element} 动作栏视图
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunityShareImportFooter({
  preview,
  isImporting,
  onImport,
  onClose,
}: CommunityShareImportFooterProps): JSX.Element {
  const { t } = useTranslation();
  const hasExisting = Boolean(preview?.existingImport);
  const hasUpdate = Boolean(preview?.existingImport?.hasUpdate);

  return (
    <div className={styles.footer}>
      <Button
        variant="secondary"
        size="sm"
        disabled={isImporting}
        onClick={onClose}
      >
        {t("common.cancel", { defaultValue: "Cancel" })}
      </Button>

      {preview && !preview.blocked && (
        <div className={styles.actions}>
          {hasExisting && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="community-share-import-save-new"
              disabled={isImporting}
              onClick={() => {
                onImport("save-as-new");
              }}
            >
              {t("communityShare.import.saveAsNew", {
                defaultValue: "Save as new copy",
              })}
            </Button>
          )}

          {hasUpdate && (
            <Button
              variant="primary"
              size="sm"
              data-testid="community-share-import-update"
              disabled={isImporting}
              onClick={() => {
                onImport("update");
              }}
            >
              {isImporting && (
                <Loader2Icon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
              )}
              {!isImporting && <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />}
              <span>
                {t("communityShare.import.updateLocal", {
                  defaultValue: "Update local copy",
                })}
              </span>
            </Button>
          )}

          {!hasExisting && (
            <Button
              variant="primary"
              size="sm"
              data-testid="community-share-import-confirm"
              disabled={isImporting}
              onClick={() => {
                onImport("create");
              }}
            >
              {isImporting && (
                <Loader2Icon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
              )}
              {!isImporting && <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />}
              <span>
                {t("communityShare.import.confirmImport", {
                  defaultValue: "Import to library",
                })}
              </span>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
