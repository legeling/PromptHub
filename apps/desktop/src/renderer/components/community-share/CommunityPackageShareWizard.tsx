import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  CommunityPackageShareKind,
  ExportSubmissionBundleResult,
  PackageShareInspectionResult,
} from "@prompthub/shared/types";

import { Modal } from "../ui/Modal";
import { useToast } from "../ui/Toast";
import { CommunityPackageShareStep1 } from "./CommunityPackageShareStep1";
import { CommunityPackageShareStep2 } from "./CommunityPackageShareStep2";
import { getShareErrorMessage } from "./community-share-utils";
import styles from "./CommunityPackageShareWizard.module.css";

export interface CommunityPackageShareWizardProps {
  isOpen: boolean;
  kind: CommunityPackageShareKind;
  assetId: string | null;
  assetTitle?: string;
  onClose: () => void;
}

/**
 * 轨道 A（Skill / Plugin）社区分享向导弹窗：编排第 1 步预检与第 2 步提交指引。
 *
 * @param {CommunityPackageShareWizardProps} props 向导入参
 * @returns {JSX.Element | null} 向导弹窗
 * @throws {never} 异步异常均在步骤视图内联呈现
 */
export function CommunityPackageShareWizard(
  props: CommunityPackageShareWizardProps,
): JSX.Element | null {
  if (!props.isOpen || !props.assetId) {
    return null;
  }

  return (
    <CommunityPackageShareWizardContent {...props} assetId={props.assetId} />
  );
}

function CommunityPackageShareWizardContent({
  isOpen,
  kind,
  assetId,
  assetTitle,
  onClose,
}: CommunityPackageShareWizardProps & { assetId: string }): JSX.Element {
  const { t } = useTranslation();
  const { showToast } = useToast();

  const [step, setStep] = useState<1 | 2>(1);
  const [branch, setBranch] = useState<"github" | "local">("github");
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
        if (result.github) {
          setBranch("github");
        } else {
          setBranch("local");
        }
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
    setStep(1);
    setBranch("github");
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

  if (!isOpen || !assetId) {
    return null;
  }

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
          defaultValue: "Submission bundle exported.",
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
            defaultValue: "Could not export submission bundle.",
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

  let step1Class = styles.stepItem;
  let step2Class = styles.stepItem;
  let step1BadgeClass = styles.stepBadge;
  let step2BadgeClass = styles.stepBadge;
  if (step === 1) {
    step1Class = `${styles.stepItem} ${styles.stepItemActive}`;
    step1BadgeClass = `${styles.stepBadge} ${styles.stepBadgeActive}`;
  } else {
    step2Class = `${styles.stepItem} ${styles.stepItemActive}`;
    step2BadgeClass = `${styles.stepBadge} ${styles.stepBadgeActive}`;
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={t("communityShare.wizard.title", {
        defaultValue: "Share Package to Community Store",
      })}
      subtitle={assetTitle || inspection?.name}
      size="lg"
    >
      <div className={styles.wrapper} data-testid="community-package-wizard">
        <div className={styles.steps}>
          <div className={step1Class}>
            <span className={step1BadgeClass}>1</span>
            <span>
              {t("communityShare.wizard.step1", {
                defaultValue: "Safety & manifest check",
              })}
            </span>
          </div>
          <div className={step2Class}>
            <span className={step2BadgeClass}>2</span>
            <span>
              {t("communityShare.wizard.step2", {
                defaultValue: "Submit to community store",
              })}
            </span>
          </div>
        </div>

        {step === 1 && (
          <CommunityPackageShareStep1
            inspection={inspection}
            isInspecting={isInspecting}
            inspectError={inspectError}
            onRescan={() => {
              void runInspection();
            }}
            onNext={() => {
              setStep(2);
            }}
            onClose={onClose}
          />
        )}

        {step === 2 && inspection && (
          <CommunityPackageShareStep2
            inspection={inspection}
            branch={branch}
            isExporting={isExporting}
            exportResult={exportResult}
            exportError={exportError}
            onBranchChange={setBranch}
            onExportZip={() => {
              void handleExportZip();
            }}
            onRevealBundle={() => {
              void handleRevealBundle();
            }}
            onBack={() => {
              setStep(1);
            }}
            onClose={onClose}
          />
        )}
      </div>
    </Modal>
  );
}
