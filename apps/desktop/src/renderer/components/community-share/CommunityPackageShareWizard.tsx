import { useCallback, useEffect, useRef, useState } from "react";
import {
  DownloadIcon,
  Loader2Icon,
  RefreshCwIcon,
  Trash2Icon,
  UploadIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunityPackageShareKind,
  CommunityPackageSourceMode,
  CommunityShareLicense,
  CommunityShareLocalRecord,
  CommunityShareVisibility,
  ExportSubmissionBundleResult,
  PackageShareInspectionResult,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Modal } from "../ui/Modal";
import { useToast } from "../ui/Toast";
import { CommunityPackageShareBody } from "./CommunityPackageShareBody";
import {
  buildPackageShareLink,
  detectPackageMetadataUrlViolation,
  getShareErrorMessage,
  isCommunityShareSubmitShortcut,
  isSafeHttpUrl,
  matchServerMetadataUrlErrorField,
  sanitizePrefilledPackageDescription,
  type PackageMetadataUrlErrorField,
} from "./community-share-utils";
import {
  notifyCommunityCatalogChanged,
  useCommunityShareStore,
} from "./useCommunityShareState";
import { useShareCopyFeedback } from "./useShareCopyFeedback";
import styles from "./CommunityPackageShareWizard.module.css";

export interface CommunityPackageShareWizardProps {
  isOpen: boolean;
  kind: CommunityPackageShareKind;
  assetId: string | null;
  assetTitle?: string;
  onClose: () => void;
}

/**
 * Skill / Plugin 社区商店直传发布弹窗：
 * 打开即完成后台安全扫描；校验通过后主操作为「发布到社区商店」（GitHub 源登记或 R2 安检 ZIP 直传），
 * 发布后进入管理态支持版本更新、从商店下架与复制短链，并自动刷新对应商店目录；
 * 本地 ZIP 导出与原仓库链接复制作为次级/离线兜底保留。
 *
 * @param {CommunityPackageShareWizardProps} props 弹窗入参
 * @returns {JSX.Element | null} 发布弹窗
 * @throws {never} 异步异常均在弹窗内联呈现
 */
export function CommunityPackageShareWizard(
  props: CommunityPackageShareWizardProps,
): JSX.Element | null {
  if (!props.isOpen || !props.assetId) {
    return null;
  }

  return (
    <CommunityPackageShareCardContent {...props} assetId={props.assetId} />
  );
}

function CommunityPackageShareCardContent({
  isOpen,
  kind,
  assetId,
  assetTitle,
  onClose,
}: CommunityPackageShareWizardProps & { assetId: string }): JSX.Element {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const { copiedKey, copyText } = useShareCopyFeedback();
  const upsertRecord = useCommunityShareStore((state) => state.upsertRecord);
  const removeRecordByShareId = useCommunityShareStore(
    (state) => state.removeRecordByShareId,
  );

  const [inspection, setInspection] =
    useState<PackageShareInspectionResult | null>(null);
  const [activeRecord, setActiveRecord] =
    useState<CommunityShareLocalRecord | null>(null);
  const [title, setTitle] = useState(assetTitle ?? "");
  const [description, setDescription] = useState("");
  const [author, setAuthor] = useState("");
  const [license, setLicense] = useState<CommunityShareLicense>("MIT");
  const [visibility, setVisibility] =
    useState<CommunityShareVisibility>("public");

  const [isInspecting, setIsInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [isPublishing, setIsPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [isUnpublishing, setIsUnpublishing] = useState(false);
  const [confirmUnpublishOpen, setConfirmUnpublishOpen] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [exportResult, setExportResult] =
    useState<ExportSubmissionBundleResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const sessionRef = useRef(0);
  const inspectSeqRef = useRef(0);

  const runInspection = useCallback(
    async (explicitSession?: number) => {
      if (
        !assetId ||
        typeof window.api?.communityShare?.inspectPackageForShare !== "function"
      ) {
        return;
      }

      const currentSession = explicitSession ?? sessionRef.current;
      const requestSeq = ++inspectSeqRef.current;
      setIsInspecting(true);
      setInspectError(null);
      setPublishError(null);
      setExportError(null);
      try {
        const result = await window.api.communityShare.inspectPackageForShare({
          kind,
          assetId,
        });
        if (
          sessionRef.current !== currentSession ||
          inspectSeqRef.current !== requestSeq
        ) {
          return;
        }
        setInspection(result);
        const existing = result.existingShare ?? null;
        setActiveRecord(existing);
        setTitle(existing?.title || result.name || assetTitle || "");
        setDescription(sanitizePrefilledPackageDescription(result.description));
        setAuthor(existing?.author ?? "");
        setLicense(existing?.license ?? "MIT");
        setVisibility(existing?.visibility ?? "public");
      } catch (error) {
        if (
          sessionRef.current !== currentSession ||
          inspectSeqRef.current !== requestSeq
        ) {
          return;
        }
        setInspectError(
          getShareErrorMessage(
            error,
            t("communityShare.wizard.inspectFailed", {
              defaultValue: "Could not inspect this package. Please try again.",
            }),
          ),
        );
      } finally {
        if (
          sessionRef.current === currentSession &&
          inspectSeqRef.current === requestSeq
        ) {
          setIsInspecting(false);
        }
      }
    },
    [assetId, assetTitle, kind, t],
  );

  useEffect(() => {
    const nextSession = sessionRef.current + 1;
    sessionRef.current = nextSession;
    inspectSeqRef.current += 1;
    setInspection(null);
    setActiveRecord(null);
    setInspectError(null);
    setPublishError(null);
    setExportResult(null);
    setExportError(null);
    setConfirmUnpublishOpen(false);
    setIsInspecting(false);
    setIsPublishing(false);
    setIsUnpublishing(false);
    setIsExporting(false);

    if (isOpen && assetId) {
      void runInspection(nextSession);
    }

    return () => {
      sessionRef.current += 1;
      inspectSeqRef.current += 1;
    };
  }, [assetId, isOpen, kind, runInspection]);

  const handleCopyUrl = async (key: string, url: string) => {
    const ok = await copyText(key, url);
    if (ok) {
      showToast(
        t("communityShare.wizard.linkCopied", {
          defaultValue: "Link copied to clipboard.",
        }),
        "success",
      );
    }
  };

  let githubShareUrl = "";
  let curatedUrl = "";
  if (inspection) {
    githubShareUrl = buildPackageShareLink(inspection);
    if (isSafeHttpUrl(inspection.prefilledSubmissionUrl)) {
      curatedUrl = inspection.prefilledSubmissionUrl;
    } else if (isSafeHttpUrl(inspection.submissionGuideUrl)) {
      curatedUrl = inspection.submissionGuideUrl;
    }
  }

  const sourceMode: CommunityPackageSourceMode =
    githubShareUrl.length > 0 ? "github" : "zip";
  const isBlocked = Boolean(inspection?.blocked);
  const serviceConfigured =
    inspection?.serviceConfigured !== false &&
    typeof window.api?.communityShare?.publishPackageShare === "function";

  const formatMetadataUrlError = (field: PackageMetadataUrlErrorField): string => {
    if (field === "title") {
      return t("communityShare.wizard.titleNoUrls", {
        defaultValue:
          "Title cannot contain URLs or advertising links. Remove any links before publishing.",
      });
    }
    if (field === "author") {
      return t("communityShare.wizard.authorNoUrls", {
        defaultValue:
          "Author name cannot contain URLs or advertising links. Remove any links before publishing.",
      });
    }
    return t("communityShare.wizard.descriptionNoUrls", {
      defaultValue:
        "Description cannot contain URLs or advertising links. Remove any links before publishing.",
    });
  };

  const handlePublishOrUpdate = async () => {
    if (isPublishing || !inspection || inspection.blocked || !serviceConfigured) {
      return;
    }

    const effectiveTitle = title.trim() || inspection.name;
    const trimmedDescription = description.trim();
    const trimmedAuthor = author.trim();
    const urlViolationField = detectPackageMetadataUrlViolation({
      title: effectiveTitle,
      description: trimmedDescription,
      author: trimmedAuthor,
    });
    if (urlViolationField !== null) {
      setPublishError(formatMetadataUrlError(urlViolationField));
      return;
    }

    const currentSession = sessionRef.current;
    setIsPublishing(true);
    setPublishError(null);
    try {
      const result = activeRecord
        ? await window.api.communityShare.updatePackageShare({
            shareId: activeRecord.shareId,
            sourceMode: activeRecord.packageSourceMode ?? sourceMode,
            title: effectiveTitle,
            description: trimmedDescription,
            author: trimmedAuthor,
            license,
            visibility,
          })
        : await window.api.communityShare.publishPackageShare({
            kind,
            assetId,
            sourceMode,
            title: effectiveTitle,
            description: trimmedDescription,
            author: trimmedAuthor,
            license,
            visibility,
          });
      if (sessionRef.current !== currentSession) {
        return;
      }
      setActiveRecord(result.record);
      upsertRecord(result.record);
      notifyCommunityCatalogChanged(kind);
      showToast(
        activeRecord
          ? t("communityShare.wizard.updateSuccess", {
              version: result.version,
              defaultValue: "Updated in Community Store (v{{version}}).",
            })
          : t("communityShare.wizard.publishSuccess", {
              defaultValue: "Published to PromptHub Community Store.",
            }),
        "success",
      );
    } catch (error) {
      if (sessionRef.current !== currentSession) {
        return;
      }
      const serverUrlField = matchServerMetadataUrlErrorField(error);
      if (serverUrlField !== null) {
        setPublishError(formatMetadataUrlError(serverUrlField));
      } else {
        setPublishError(
          getShareErrorMessage(
            error,
            t("communityShare.wizard.publishFailed", {
              defaultValue:
                "Could not publish to Community Store. You can retry or use local ZIP export below.",
            }),
          ),
        );
      }
    } finally {
      if (sessionRef.current === currentSession) {
        setIsPublishing(false);
      }
    }
  };

  const handleConfirmUnpublish = async () => {
    if (!activeRecord || isUnpublishing) {
      return;
    }
    const currentSession = sessionRef.current;
    setIsUnpublishing(true);
    setPublishError(null);
    try {
      await window.api.communityShare.unpublishShare(activeRecord.shareId);
      if (sessionRef.current !== currentSession) {
        return;
      }
      removeRecordByShareId(activeRecord.shareId);
      notifyCommunityCatalogChanged(kind);
      setActiveRecord(null);
      setConfirmUnpublishOpen(false);
      showToast(
        t("communityShare.wizard.unpublishSuccess", {
          defaultValue: "Removed from Community Store.",
        }),
        "success",
      );
    } catch (error) {
      if (sessionRef.current !== currentSession) {
        return;
      }
      setPublishError(
        getShareErrorMessage(
          error,
          t("communityShare.managed.unpublishFailed", {
            defaultValue: "Could not remove from Community Store.",
          }),
        ),
      );
    } finally {
      if (sessionRef.current === currentSession) {
        setIsUnpublishing(false);
      }
    }
  };

  const handleExportZip = async () => {
    if (isExporting || !inspection || inspection.blocked) {
      return;
    }

    const currentSession = sessionRef.current;
    setIsExporting(true);
    setExportError(null);
    try {
      const result = await window.api.communityShare.exportSubmissionBundle({
        kind,
        assetId,
      });
      if (sessionRef.current !== currentSession) {
        return;
      }
      setExportResult(result);
      showToast(
        t("communityShare.wizard.exportSuccess", {
          defaultValue: "Shareable ZIP exported.",
        }),
        "success",
      );
    } catch (error) {
      if (sessionRef.current !== currentSession) {
        return;
      }
      setExportError(
        getShareErrorMessage(
          error,
          t("communityShare.wizard.exportFailed", {
            defaultValue: "Could not export ZIP package.",
          }),
        ),
      );
    } finally {
      if (sessionRef.current === currentSession) {
        setIsExporting(false);
      }
    }
  };

  const handleRevealBundle = async () => {
    if (!exportResult || typeof window.electron?.openPath !== "function") {
      return;
    }
    try {
      await window.electron.openPath(exportResult.zipPath);
    } catch {
      showToast(
        t("communityShare.wizard.revealFailed", {
          defaultValue: "Could not open folder.",
        }),
        "error",
      );
    }
  };

  const isReady = Boolean(inspection && !isBlocked);
  const hasEffectiveTitle =
    title.trim().length > 0 || Boolean(inspection?.name.trim());
  const canQuickPublish =
    isOpen &&
    isReady &&
    serviceConfigured &&
    !activeRecord &&
    !isInspecting &&
    !inspectError &&
    !isPublishing &&
    !isUnpublishing &&
    !confirmUnpublishOpen &&
    hasEffectiveTitle;

  const quickPublishRef = useRef<() => void>(() => undefined);
  quickPublishRef.current = () => {
    void handlePublishOrUpdate();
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
  if (isReady && activeRecord) {
    modalFooter = (
      <div className={styles.footer} data-testid="community-package-footer">
        <Button
          variant="secondary"
          size="sm"
          data-testid="community-package-unpublish-button"
          disabled={isUnpublishing || isPublishing}
          className="whitespace-nowrap shrink-0 text-destructive"
          onClick={() => setConfirmUnpublishOpen(true)}
        >
          <Trash2Icon aria-hidden="true" className="h-3.5 w-3.5" />
          <span>
            {t("communityShare.managed.unpublish", {
              defaultValue: "Remove from Store",
            })}
          </span>
        </Button>
        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            className="whitespace-nowrap shrink-0"
            onClick={onClose}
          >
            {t("common.close", { defaultValue: "Close" })}
          </Button>
          {serviceConfigured && (
            <Button
              variant="primary"
              size="sm"
              data-testid="community-package-update-button"
              disabled={isPublishing || isUnpublishing}
              className="whitespace-nowrap shrink-0"
              onClick={() => {
                void handlePublishOrUpdate();
              }}
            >
              {isPublishing ? (
                <Loader2Icon
                  aria-hidden="true"
                  className="h-3.5 w-3.5 animate-spin"
                />
              ) : (
                <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
              )}
              <span>
                {t("communityShare.managed.updateVersion", {
                  defaultValue: "Update in Community Store",
                })}
              </span>
            </Button>
          )}
        </div>
      </div>
    );
  } else if (isReady && serviceConfigured) {
    modalFooter = (
      <div className={styles.footer} data-testid="community-package-footer">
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
          data-testid="community-package-publish-button"
          disabled={isPublishing}
          className="whitespace-nowrap shrink-0"
          onClick={() => {
            void handlePublishOrUpdate();
          }}
        >
          {isPublishing ? (
            <Loader2Icon
              aria-hidden="true"
              className="h-3.5 w-3.5 animate-spin"
            />
          ) : (
            <UploadIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          <span>
            {t("communityShare.form.publishAction", {
              defaultValue: "Publish to Community Store",
            })}
          </span>
        </Button>
      </div>
    );
  } else if (isReady) {
    modalFooter = (
      <div className={styles.footer} data-testid="community-package-footer">
        <Button
          variant="secondary"
          size="sm"
          className="whitespace-nowrap shrink-0"
          onClick={onClose}
        >
          {t("common.close", { defaultValue: "Close" })}
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={isExporting}
          className="whitespace-nowrap shrink-0"
          onClick={() => {
            void handleExportZip();
          }}
        >
          {isExporting ? (
            <Loader2Icon
              aria-hidden="true"
              className="h-3.5 w-3.5 animate-spin"
            />
          ) : (
            <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          <span>
            {t("communityShare.wizard.exportZip", {
              defaultValue: "Export local ZIP",
            })}
          </span>
        </Button>
      </div>
    );
  } else {
    modalFooter = (
      <div className={styles.footer} data-testid="community-package-footer">
        <Button
          variant="secondary"
          size="sm"
          className="whitespace-nowrap shrink-0"
          onClick={onClose}
        >
          {t("common.close", { defaultValue: "Close" })}
        </Button>
        {(isBlocked || inspectError) && (
          <Button
            variant="primary"
            size="sm"
            disabled={isInspecting}
            className="whitespace-nowrap shrink-0"
            onClick={() => {
              void runInspection();
            }}
          >
            <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
            <span>
              {t("communityShare.scan.rescan", { defaultValue: "Scan again" })}
            </span>
          </Button>
        )}
      </div>
    );
  }

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        title={t("communityShare.wizard.title", {
          defaultValue: "Publish to Community Store",
        })}
        subtitle={assetTitle || inspection?.name}
        footer={modalFooter}
        size="md"
      >
        <CommunityPackageShareBody
          inspection={inspection}
          activeRecord={activeRecord}
          sourceMode={sourceMode}
          isInspecting={isInspecting}
          inspectError={inspectError}
          publishError={publishError}
          serviceConfigured={serviceConfigured}
          title={title}
          description={description}
          author={author}
          license={license}
          visibility={visibility}
          githubShareUrl={githubShareUrl}
          curatedUrl={curatedUrl}
          copiedKey={copiedKey}
          isExporting={isExporting}
          exportResult={exportResult}
          exportError={exportError}
          onTitleChange={(value) => {
            setTitle(value);
            if (publishError) setPublishError(null);
          }}
          onDescriptionChange={(value) => {
            setDescription(value);
            if (publishError) setPublishError(null);
          }}
          onAuthorChange={(value) => {
            setAuthor(value);
            if (publishError) setPublishError(null);
          }}
          onLicenseChange={setLicense}
          onVisibilityChange={setVisibility}
          onCopyUrl={(key, url) => {
            void handleCopyUrl(key, url);
          }}
          onExportZip={() => {
            void handleExportZip();
          }}
          onRevealBundle={() => {
            void handleRevealBundle();
          }}
        />
      </Modal>

      <ConfirmDialog
        isOpen={confirmUnpublishOpen}
        title={t("communityShare.managed.unpublishConfirmTitle", {
          defaultValue: "Remove from Community Store?",
        })}
        message={t("communityShare.managed.unpublishConfirmMessage", {
          defaultValue:
            "This removes your package from the Community Store and disables its share link. Your local copy is not affected.",
        })}
        confirmText={t("communityShare.managed.unpublish", {
          defaultValue: "Remove from Store",
        })}
        cancelText={t("common.cancel", { defaultValue: "Cancel" })}
        variant="destructive"
        onConfirm={() => {
          void handleConfirmUnpublish();
        }}
        onClose={() => setConfirmUnpublishOpen(false)}
      />
    </>
  );
}
