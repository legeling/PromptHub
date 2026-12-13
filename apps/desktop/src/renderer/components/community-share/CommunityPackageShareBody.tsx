import {
  AlertTriangleIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  Loader2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  ExportSubmissionBundleResult,
  PackageShareInspectionResult,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { CollapsibleSection } from "../ui/CollapsibleSection";
import {
  formatShareByteSize,
  getShareFileBasename,
} from "./community-share-utils";
import styles from "./CommunityPackageShareWizard.module.css";

export interface CommunityPackageShareBodyProps {
  inspection: PackageShareInspectionResult | null;
  isInspecting: boolean;
  inspectError: string | null;
  githubShareUrl: string;
  curatedUrl: string;
  exportResult: ExportSubmissionBundleResult | null;
  exportError: string | null;
  onRevealBundle: () => void;
}

/**
 * 轨道 A 极简分享卡片主体：自动呈现后台检查态、风险阻断、GitHub 一键复制链接卡或本地一键导出 ZIP 卡。
 *
 * @param {CommunityPackageShareBodyProps} props 卡片主体入参
 * @returns {JSX.Element} 分享卡片主体内容
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunityPackageShareBody({
  inspection,
  isInspecting,
  inspectError,
  githubShareUrl,
  curatedUrl,
  exportResult,
  exportError,
  onRevealBundle,
}: CommunityPackageShareBodyProps): JSX.Element {
  const { t } = useTranslation();

  let errorChecks: PackageShareInspectionResult["checks"] = [];
  let warningChecks: PackageShareInspectionResult["checks"] = [];
  if (inspection) {
    errorChecks = inspection.checks.filter((item) => item.status === "error");
    warningChecks = inspection.checks.filter(
      (item) => item.status === "warning",
    );
  }

  const isBlocked = Boolean(inspection?.blocked);
  const isReadyGithub = Boolean(
    inspection && !isBlocked && githubShareUrl.length > 0,
  );
  const isReadyLocal = Boolean(
    inspection && !isBlocked && githubShareUrl.length === 0,
  );

  return (
    <div className={styles.wrapper} data-testid="community-package-wizard">
      {isInspecting && !inspection && (
        <div className={styles.metaBar}>
          <span className="flex items-center gap-2">
            <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
            <span>
              {t("communityShare.wizard.inspecting", {
                defaultValue: "Checking files and package size...",
              })}
            </span>
          </span>
        </div>
      )}

      {inspectError && (
        <div
          role="alert"
          className={`${styles.statusCard} ${styles.statusCardError}`}
        >
          <ShieldAlertIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
          />
          <span className="text-xs leading-5 text-destructive">
            {inspectError}
          </span>
        </div>
      )}

      {inspection && isBlocked && (
        <div
          role="alert"
          className={styles.issueList}
          data-testid="community-package-blocked"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-destructive">
            <ShieldAlertIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span>
              {t("communityShare.wizard.blockedSummary", {
                defaultValue:
                  "Safety or size check failed. Fix the items below before sharing.",
              })}
            </span>
          </div>
          {errorChecks.map((item) => (
            <div key={item.id} className={styles.issueItem}>
              <span className="font-semibold text-destructive">
                {item.title}: {item.message}
              </span>
              {item.suggestion && (
                <span className="text-muted-foreground">{item.suggestion}</span>
              )}
            </div>
          ))}
          {errorChecks.length === 0 &&
            inspection.blockingReasons.map((reason, index) => (
              <div key={`reason-${index}`} className={styles.issueItem}>
                <span className="font-semibold text-destructive">{reason}</span>
              </div>
            ))}
        </div>
      )}

      {isReadyGithub && inspection && (
        <div
          className={styles.section}
          data-testid="community-package-github-card"
        >
          <div className={styles.metaBar}>
            <span className="flex items-center gap-2 text-xs font-medium text-foreground">
              <ShieldCheckIcon
                aria-hidden="true"
                className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
              />
              <span>
                {t("communityShare.wizard.githubReady", {
                  defaultValue: "GitHub source ready to share",
                })}
              </span>
            </span>
            <span className="text-xs text-muted-foreground">
              {t("communityShare.wizard.packageSummary", {
                files: inspection.fileCount,
                size: formatShareByteSize(inspection.totalBytes),
                defaultValue: "{{files}} files · {{size}}",
              })}
            </span>
          </div>

          <div className={styles.linkBox}>
            <input
              type="text"
              readOnly
              value={githubShareUrl}
              aria-label={t("communityShare.wizard.shareLinkLabel", {
                defaultValue: "Install / share link",
              })}
              className={styles.linkInput}
            />
            <a
              href={githubShareUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={t("communityShare.wizard.openRepoSettings", {
                defaultValue: "Open GitHub repository",
              })}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <ExternalLinkIcon aria-hidden="true" className="h-4 w-4" />
            </a>
          </div>

          <p className={styles.hint}>
            {t("communityShare.wizard.githubLinkHint", {
              defaultValue:
                "Send this link to friends so they can install directly in PromptHub.",
            })}
          </p>

          {curatedUrl.length > 0 && (
            <CollapsibleSection
              title={t("communityShare.wizard.curatedSectionTitle", {
                defaultValue: "Want to submit to Community Curated?",
              })}
              defaultOpen={false}
            >
              <div className={styles.curatedRow}>
                <span className={styles.hint}>
                  {t("communityShare.wizard.curatedSectionDesc", {
                    defaultValue:
                      "Optional: submit your repository if you'd like it featured in the curated list.",
                  })}
                </span>
                <a
                  href={curatedUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="community-package-curated-link"
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
                >
                  <ExternalLinkIcon aria-hidden="true" className="h-3.5 w-3.5" />
                  <span>
                    {t("communityShare.wizard.openCuratedSubmit", {
                      defaultValue: "Submit for curation",
                    })}
                  </span>
                </a>
              </div>
            </CollapsibleSection>
          )}
        </div>
      )}

      {isReadyLocal && inspection && (
        <div
          className={styles.section}
          data-testid="community-package-local-card"
        >
          <div className={styles.metaBar}>
            <span className="flex items-center gap-2 text-xs font-medium text-foreground">
              <ShieldCheckIcon
                aria-hidden="true"
                className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
              />
              <span>
                {t("communityShare.wizard.localReady", {
                  defaultValue: "Safety & size check passed",
                })}
              </span>
            </span>
            <span className="text-xs text-muted-foreground">
              {t("communityShare.wizard.packageSummary", {
                files: inspection.fileCount,
                size: formatShareByteSize(inspection.totalBytes),
                defaultValue: "{{files}} files · {{size}}",
              })}
            </span>
          </div>

          <p className={styles.hint}>
            {t("communityShare.wizard.localDesc", {
              defaultValue:
                "Export a clean ZIP package to share directly or import on another device.",
            })}
          </p>

          {warningChecks.length > 0 && (
            <div className={styles.warningBox}>
              <AlertTriangleIcon
                aria-hidden="true"
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
              />
              <div className="min-w-0 flex-1 space-y-0.5 text-xs text-muted-foreground">
                {warningChecks.map((item) => (
                  <div key={item.id}>{item.message}</div>
                ))}
              </div>
            </div>
          )}

          {exportError && (
            <div
              role="alert"
              className={`${styles.statusCard} ${styles.statusCardError}`}
            >
              <span className="text-xs text-destructive">{exportError}</span>
            </div>
          )}

          {exportResult && (
            <div
              className={styles.exportCard}
              data-testid="community-package-export-result"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-xs font-medium text-foreground">
                  {getShareFileBasename(exportResult.zipPath)}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {t("communityShare.wizard.exportedFileMeta", {
                    files: exportResult.fileCount,
                    defaultValue: "{{files}} files packaged",
                  })}
                </div>
              </div>
              <Button
                variant="secondary"
                size="sm"
                data-testid="community-package-open-folder"
                className="whitespace-nowrap shrink-0"
                onClick={onRevealBundle}
              >
                <FolderOpenIcon aria-hidden="true" className="h-3.5 w-3.5" />
                <span>
                  {t("communityShare.wizard.openFolder", {
                    defaultValue: "Open folder",
                  })}
                </span>
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
