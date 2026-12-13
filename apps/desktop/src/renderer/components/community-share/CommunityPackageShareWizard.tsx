import { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  Loader2Icon,
  RefreshCwIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunityPackageShareKind,
  ExportSubmissionBundleResult,
  PackageShareInspectionResult,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { useToast } from "../ui/Toast";
import { CommunityPackageShareBody } from "./CommunityPackageShareBody";
import {
  buildPackageShareLink,
  getShareErrorMessage,
  isSafeHttpUrl,
} from "./community-share-utils";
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
 * 轨道 A（Skill / Plugin）极简一键分享弹窗：
 * 打开即在后台自动完成安全与体积检查；GitHub 来源一键复制安装/分享链接，
 * 纯本地包检查通过后一键导出可分享 ZIP 并提供打开所在文件夹。
 *
 * @param {CommunityPackageShareWizardProps} props 弹窗入参
 * @returns {JSX.Element | null} 极简分享卡片弹窗
 * @throws {never} 异步异常均在卡片内联呈现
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

  const [inspection, setInspection] =
    useState<PackageShareInspectionResult | null>(null);
  const [isInspecting, setIsInspecting] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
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
    [assetId, kind, t],
  );

  useEffect(() => {
    const nextSession = sessionRef.current + 1;
    sessionRef.current = nextSession;
    inspectSeqRef.current += 1;
    setInspection(null);
    setInspectError(null);
    setExportResult(null);
    setExportError(null);
    setIsInspecting(false);
    setIsExporting(false);

    if (isOpen && assetId) {
      void runInspection(nextSession);
    }

    return () => {
      sessionRef.current += 1;
      inspectSeqRef.current += 1;
    };
  }, [assetId, isOpen, kind, runInspection]);

  const handleCopyShareLink = async (url: string) => {
    const ok = await copyText("package-link", url);
    if (ok) {
      showToast(
        t("communityShare.wizard.linkCopied", {
          defaultValue: "Install link copied to clipboard.",
        }),
        "success",
      );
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

  const isBlocked = Boolean(inspection?.blocked);
  const isReadyGithub = Boolean(
    inspection && !isBlocked && githubShareUrl.length > 0,
  );
  const isReadyLocal = Boolean(
    inspection && !isBlocked && githubShareUrl.length === 0,
  );

  let modalFooter: JSX.Element;
  if (isReadyGithub) {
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
          data-testid="community-package-copy-link"
          className="whitespace-nowrap shrink-0"
          onClick={() => {
            void handleCopyShareLink(githubShareUrl);
          }}
        >
          {copiedKey === "package-link" && (
            <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          {copiedKey !== "package-link" && (
            <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          <span>
            {copiedKey === "package-link" &&
              t("common.copied", { defaultValue: "Copied" })}
            {copiedKey !== "package-link" &&
              t("communityShare.wizard.copyShareLink", {
                defaultValue: "Copy install/share link",
              })}
          </span>
        </Button>
      </div>
    );
  } else if (isReadyLocal && exportResult) {
    modalFooter = (
      <div className={styles.footer} data-testid="community-package-footer">
        <Button
          variant="secondary"
          size="sm"
          data-testid="community-package-export-zip"
          disabled={isExporting}
          className="whitespace-nowrap shrink-0"
          onClick={() => {
            void handleExportZip();
          }}
        >
          {isExporting && (
            <Loader2Icon
              aria-hidden="true"
              className="h-3.5 w-3.5 animate-spin"
            />
          )}
          {!isExporting && (
            <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          <span>
            {t("communityShare.wizard.exportZipAgain", {
              defaultValue: "Export ZIP again",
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
  } else if (isReadyLocal) {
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
          data-testid="community-package-export-zip"
          disabled={isExporting}
          className="whitespace-nowrap shrink-0"
          onClick={() => {
            void handleExportZip();
          }}
        >
          {isExporting && (
            <Loader2Icon
              aria-hidden="true"
              className="h-3.5 w-3.5 animate-spin"
            />
          )}
          {!isExporting && (
            <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          <span>
            {t("communityShare.wizard.exportZip", {
              defaultValue: "Export shareable ZIP",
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
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t("communityShare.wizard.title", {
        defaultValue: "Share package",
      })}
      subtitle={assetTitle || inspection?.name}
      footer={modalFooter}
      size="md"
    >
      <CommunityPackageShareBody
        inspection={inspection}
        isInspecting={isInspecting}
        inspectError={inspectError}
        githubShareUrl={githubShareUrl}
        curatedUrl={curatedUrl}
        exportResult={exportResult}
        exportError={exportError}
        onRevealBundle={() => {
          void handleRevealBundle();
        }}
      />
    </Modal>
  );
}
