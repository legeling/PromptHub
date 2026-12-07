import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  Loader2Icon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  ExportSubmissionBundleResult,
  PackageShareInspectionResult,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { getShareFileBasename, isSafeHttpUrl } from "./community-share-utils";
import { useShareCopyFeedback } from "./useShareCopyFeedback";
import styles from "./CommunityPackageShareWizard.module.css";

export interface CommunityPackageShareStep2Props {
  inspection: PackageShareInspectionResult;
  branch: "github" | "local";
  isExporting: boolean;
  exportResult: ExportSubmissionBundleResult | null;
  exportError: string | null;
  onBranchChange: (branch: "github" | "local") => void;
  onExportZip: () => void;
  onRevealBundle: () => void;
  onBack: () => void;
  onClose: () => void;
}

/**
 * 轨道 A 分享向导第 2 步：提供 GitHub Topic/PR 与本地导出标准投稿包两条提交流程。
 *
 * @param {CommunityPackageShareStep2Props} props 第 2 步入参
 * @returns {JSX.Element} 提交指引视图
 * @throws {never} 复制错误在内部通过 Toast 兜底
 */
export function CommunityPackageShareStep2({
  inspection,
  branch,
  isExporting,
  exportResult,
  exportError,
  onBranchChange,
  onExportZip,
  onRevealBundle,
  onBack,
  onClose,
}: CommunityPackageShareStep2Props): JSX.Element {
  const { t } = useTranslation();
  const { copiedKey, copyText } = useShareCopyFeedback();

  let githubTabClass = styles.branchTab;
  let localTabClass = styles.branchTab;
  if (branch === "github") {
    githubTabClass = `${styles.branchTab} ${styles.branchTabActive}`;
  } else {
    localTabClass = `${styles.branchTab} ${styles.branchTabActive}`;
  }

  return (
    <div className={styles.wrapper} data-testid="community-package-step2">
      <div className={styles.branchTabs} role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={branch === "github"}
          onClick={() => {
            onBranchChange("github");
          }}
          className={githubTabClass}
        >
          {t("communityShare.wizard.branchGithub", {
            defaultValue: "GitHub Repository",
          })}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={branch === "local"}
          onClick={() => {
            onBranchChange("local");
          }}
          className={localTabClass}
        >
          {t("communityShare.wizard.branchLocal", {
            defaultValue: "Local Package",
          })}
        </button>
      </div>

      {branch === "github" && (
        <div className={styles.cardGrid}>
          <div className={styles.optionCard}>
            <h4 className="text-sm font-semibold text-foreground">
              {t("communityShare.wizard.topicCardTitle", {
                defaultValue: "Add GitHub Topic (auto-discovery)",
              })}
            </h4>
            <p className="text-xs leading-5 text-muted-foreground">
              {t("communityShare.wizard.topicCardDesc", {
                topic: inspection.topicTag,
                defaultValue:
                  "Add the {{topic}} topic in your repository About settings. It will appear automatically in the Community Unreviewed section.",
              })}
            </p>
            <div className={styles.actions}>
              <span className={styles.topicPill}>{inspection.topicTag}</span>
              <Button
                variant="secondary"
                size="sm"
                data-testid="community-package-copy-topic"
                onClick={() => {
                  void copyText("topic", inspection.topicTag);
                }}
              >
                {copiedKey === "topic" && <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />}
                {copiedKey !== "topic" && <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />}
                <span>
                  {t("communityShare.wizard.copyTopic", { defaultValue: "Copy topic" })}
                </span>
              </Button>
            </div>
            {inspection.github && isSafeHttpUrl(inspection.github.settingsUrl) && (
              <a
                href={inspection.github.settingsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
              >
                <ExternalLinkIcon aria-hidden="true" className="h-3.5 w-3.5" />
                <span>
                  {t("communityShare.wizard.openRepoSettings", {
                    defaultValue: "Open repository page",
                  })}
                </span>
              </a>
            )}
          </div>

          <div className={styles.optionCard}>
            <h4 className="text-sm font-semibold text-foreground">
              {t("communityShare.wizard.prCardTitle", {
                defaultValue: "Submit for Community Curated",
              })}
            </h4>
            <p className="text-xs leading-5 text-muted-foreground">
              {t("communityShare.wizard.prCardDesc", {
                defaultValue:
                  "Open a pre-filled submission to get reviewed, SHA-verified, and listed under Community Curated.",
              })}
            </p>
            <pre className={styles.codeBox}>{inspection.submissionJsonPreview}</pre>
            <div className={styles.actions}>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  void copyText("json", inspection.submissionJsonPreview);
                }}
              >
                {copiedKey === "json" && <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />}
                {copiedKey !== "json" && <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />}
                <span>
                  {t("communityShare.wizard.copyJson", { defaultValue: "Copy JSON" })}
                </span>
              </Button>
              {isSafeHttpUrl(inspection.prefilledSubmissionUrl) && (
                <a
                  href={inspection.prefilledSubmissionUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-primary px-3 text-xs font-semibold text-white hover:opacity-90"
                >
                  <ExternalLinkIcon aria-hidden="true" className="h-3.5 w-3.5" />
                  <span>
                    {t("communityShare.wizard.openPrefilledPr", {
                      defaultValue: "Open pre-filled submission",
                    })}
                  </span>
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {branch === "local" && (
        <div className={styles.optionCard}>
          <h4 className="text-sm font-semibold text-foreground">
            {t("communityShare.wizard.localTitle", {
              defaultValue: "Export a standard submission package",
            })}
          </h4>
          <p className="text-xs leading-5 text-muted-foreground">
            {t("communityShare.wizard.localDesc", {
              topic: inspection.topicTag,
              defaultValue:
                "Export a clean .zip bundle with submission metadata, or push it to a public GitHub repo with the {{topic}} topic.",
            })}
          </p>

          {exportError && (
            <div role="alert" className="text-xs text-destructive">
              {exportError}
            </div>
          )}

          {exportResult && (
            <div
              className={styles.metaBar}
              data-testid="community-package-export-result"
            >
              <span className="truncate font-mono text-xs">
                {getShareFileBasename(exportResult.zipPath)} ({exportResult.fileCount})
              </span>
              <Button variant="secondary" size="sm" onClick={onRevealBundle}>
                <FolderOpenIcon aria-hidden="true" className="h-3.5 w-3.5" />
                <span>
                  {t("communityShare.wizard.openFolder", {
                    defaultValue: "Show in folder",
                  })}
                </span>
              </Button>
            </div>
          )}

          <div className={styles.actions}>
            <Button
              variant="primary"
              size="sm"
              data-testid="community-package-export-zip"
              disabled={isExporting}
              onClick={onExportZip}
            >
              {isExporting && (
                <Loader2Icon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
              )}
              {!isExporting && <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />}
              <span>
                {t("communityShare.wizard.exportZip", {
                  defaultValue: "Export submission .zip",
                })}
              </span>
            </Button>
            {isSafeHttpUrl(inspection.submissionGuideUrl) && (
              <a
                href={inspection.submissionGuideUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-border bg-card px-3 text-xs font-semibold text-foreground hover:bg-accent"
              >
                <ExternalLinkIcon aria-hidden="true" className="h-3.5 w-3.5" />
                <span>
                  {t("communityShare.wizard.openGuide", {
                    defaultValue: "Open submission page",
                  })}
                </span>
              </a>
            )}
          </div>
        </div>
      )}

      <div className={styles.footer}>
        <Button variant="secondary" size="sm" onClick={onBack}>
          {t("common.back", { defaultValue: "Back" })}
        </Button>
        <Button variant="primary" size="sm" onClick={onClose}>
          {t("common.done", { defaultValue: "Done" })}
        </Button>
      </div>
    </div>
  );
}
