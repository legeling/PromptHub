import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  Loader2Icon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  COMMUNITY_SHARE_LICENSES,
  type CommunityPackageSourceMode,
  type CommunityShareLicense,
  type CommunityShareLocalRecord,
  type CommunityShareVisibility,
  type ExportSubmissionBundleResult,
  type PackageShareInspectionResult,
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
  activeRecord: CommunityShareLocalRecord | null;
  sourceMode: CommunityPackageSourceMode;
  isInspecting: boolean;
  inspectError: string | null;
  publishError: string | null;
  serviceConfigured: boolean;
  title: string;
  description: string;
  author: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
  githubShareUrl: string;
  curatedUrl: string;
  copiedKey: string | null;
  isExporting: boolean;
  exportResult: ExportSubmissionBundleResult | null;
  exportError: string | null;
  onTitleChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onAuthorChange: (value: string) => void;
  onLicenseChange: (value: CommunityShareLicense) => void;
  onVisibilityChange: (value: CommunityShareVisibility) => void;
  onCopyUrl: (key: string, url: string) => void;
  onExportZip: () => void;
  onRevealBundle: () => void;
}

/**
 * Skill / Plugin 社区商店直传发布弹窗主体：
 * 展示后台安全预检、社区商店发布表单或已发布管理态（短链、版本、来源模式），
 * 并将本地 ZIP 导出与原仓库链接复制收纳为次级/离线兜底辅助动作。
 *
 * @param {CommunityPackageShareBodyProps} props 弹窗主体入参
 * @returns {JSX.Element} 弹窗主体内容
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunityPackageShareBody({
  inspection,
  activeRecord,
  sourceMode,
  isInspecting,
  inspectError,
  publishError,
  serviceConfigured,
  title,
  description,
  author,
  license,
  visibility,
  githubShareUrl,
  curatedUrl,
  copiedKey,
  isExporting,
  exportResult,
  exportError,
  onTitleChange,
  onDescriptionChange,
  onAuthorChange,
  onLicenseChange,
  onVisibilityChange,
  onCopyUrl,
  onExportZip,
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
  const isReady = Boolean(inspection && !isBlocked);
  const effectiveSourceMode = activeRecord?.packageSourceMode ?? sourceMode;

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
                  "Safety or size check failed. Fix the items below before publishing.",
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

      {isReady && inspection && (
        <div
          className={styles.section}
          data-testid={
            sourceMode === "github"
              ? "community-package-github-card"
              : "community-package-local-card"
          }
        >
          <div className={styles.metaBar}>
            <span className="flex items-center gap-2 text-xs font-medium text-foreground">
              <ShieldCheckIcon
                aria-hidden="true"
                className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
              />
              <span>
                {effectiveSourceMode === "github"
                  ? t("communityShare.wizard.githubModeReady", {
                      defaultValue: "GitHub source verified · ready for Community Store",
                    })
                  : t("communityShare.wizard.zipModeReady", {
                      defaultValue: "Safety scan passed · ready to upload ZIP to Community Store",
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

          {activeRecord && (
            <div
              className="space-y-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3"
              data-testid="community-package-managed-pane"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground">
                  {t("communityShare.wizard.publishedBadge", {
                    version: activeRecord.version,
                    defaultValue: "Published to Community Store · v{{version}}",
                  })}
                </span>
                <span className="text-muted-foreground">
                  {effectiveSourceMode === "github"
                    ? t("communityShare.wizard.sourceModeGithub", {
                        defaultValue: "GitHub public source",
                      })
                    : t("communityShare.wizard.sourceModeZip", {
                        defaultValue: "Community-hosted ZIP",
                      })}
                </span>
              </div>
              <div className={styles.linkBox}>
                <input
                  type="text"
                  readOnly
                  data-focus-ring="none"
                  value={activeRecord.shareUrl}
                  aria-label={t("communityShare.managed.webLinkLabel", {
                    defaultValue: "Community share link",
                  })}
                  className={styles.linkInput}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="community-package-copy-share-url"
                  className="whitespace-nowrap shrink-0"
                  onClick={() => {
                    onCopyUrl("share-url", activeRecord.shareUrl);
                  }}
                >
                  {copiedKey === "share-url" ? (
                    <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />
                  ) : (
                    <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {copiedKey === "share-url"
                      ? t("common.copied", { defaultValue: "Copied" })
                      : t("communityShare.managed.copyLink", {
                          defaultValue: "Copy link",
                        })}
                  </span>
                </Button>
              </div>
            </div>
          )}

          {!serviceConfigured && (
            <div
              role="alert"
              className={styles.warningBox}
              data-testid="community-package-offline-notice"
            >
              <AlertTriangleIcon
                aria-hidden="true"
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400"
              />
              <span className="text-xs leading-5 text-muted-foreground">
                {t("communityShare.wizard.offlineFallbackNotice", {
                  defaultValue:
                    "Community Store service is not configured or offline. You can export a local ZIP or copy the repository link below.",
                })}
              </span>
            </div>
          )}

          {publishError && (
            <div
              role="alert"
              className={`${styles.statusCard} ${styles.statusCardError}`}
              data-testid="community-package-publish-error"
            >
              <ShieldAlertIcon
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
              />
              <span className="text-xs leading-5 text-destructive">
                {publishError}
              </span>
            </div>
          )}

          {serviceConfigured && (
            <div className="space-y-2.5">
              <p className={styles.hint}>
                {t("communityShare.wizard.publishStoreHint", {
                  defaultValue:
                    "Published packages appear in PromptHub Community Store for everyone to inspect and install, with a shareable link you can update or remove anytime.",
                })}
              </p>

              <div className="space-y-2">
                <label className="block space-y-1 text-xs">
                  <span className="font-medium text-foreground">
                    {t("communityShare.form.title", {
                      defaultValue: "Title",
                    })}
                  </span>
                  <input
                    type="text"
                    value={title}
                    onChange={(event) => onTitleChange(event.target.value)}
                    maxLength={120}
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                  />
                </label>

                <label className="block space-y-1 text-xs">
                  <span className="font-medium text-foreground">
                    {t("communityShare.form.description", {
                      defaultValue: "Description",
                    })}
                  </span>
                  <textarea
                    rows={2}
                    value={description}
                    onChange={(event) => onDescriptionChange(event.target.value)}
                    maxLength={500}
                    placeholder={t("communityShare.form.descriptionPlaceholder", {
                      defaultValue: "Briefly describe what this does",
                    })}
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                  />
                </label>

                <CollapsibleSection
                  title={t("prompt.moreSettings", {
                    defaultValue: "More Settings",
                  })}
                  defaultOpen={false}
                >
                  <div
                    className="grid grid-cols-3 gap-2"
                    data-testid="community-package-advanced-section"
                  >
                    <label className="block space-y-1 text-xs">
                      <span className="font-medium text-foreground">
                        {t("communityShare.form.author", {
                          defaultValue: "Author",
                        })}
                      </span>
                      <input
                        type="text"
                        value={author}
                        onChange={(event) => onAuthorChange(event.target.value)}
                        maxLength={80}
                        placeholder={t("communityShare.form.authorPlaceholder", {
                          defaultValue: "Optional nickname",
                        })}
                        className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-xs text-foreground"
                      />
                    </label>

                    <label className="block space-y-1 text-xs">
                      <span className="font-medium text-foreground">
                        {t("communityShare.form.license", {
                          defaultValue: "License",
                        })}
                      </span>
                      <select
                        value={license}
                        onChange={(event) =>
                          onLicenseChange(
                            event.target.value as CommunityShareLicense,
                          )
                        }
                        className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-xs text-foreground"
                      >
                        {COMMUNITY_SHARE_LICENSES.map((item) => (
                          <option key={item} value={item}>
                            {item}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="block space-y-1 text-xs">
                      <span className="font-medium text-foreground">
                        {t("communityShare.form.visibility", {
                          defaultValue: "Visibility",
                        })}
                      </span>
                      <select
                        value={visibility}
                        onChange={(event) =>
                          onVisibilityChange(
                            event.target.value as CommunityShareVisibility,
                          )
                        }
                        className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-xs text-foreground"
                      >
                        <option value="public">
                          {t("communityShare.form.publicTitle", {
                            defaultValue: "Public (Community Store)",
                          })}
                        </option>
                        <option value="unlisted">
                          {t("communityShare.form.unlistedTitle", {
                            defaultValue: "Unlisted (Link only)",
                          })}
                        </option>
                      </select>
                    </label>
                  </div>
                </CollapsibleSection>
              </div>
            </div>
          )}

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

          <CollapsibleSection
            title={t("communityShare.wizard.secondaryActionsTitle", {
              defaultValue: "Offline export & repository link",
            })}
            defaultOpen={!serviceConfigured || Boolean(publishError)}
          >
            <div className="space-y-2.5">
              {githubShareUrl.length > 0 && (
                <div className="space-y-1.5">
                  <div className={styles.linkBox}>
                    <input
                      type="text"
                      readOnly
                      data-focus-ring="none"
                      value={githubShareUrl}
                      aria-label={t("communityShare.wizard.shareLinkLabel", {
                        defaultValue: "GitHub repository link",
                      })}
                      className={styles.linkInput}
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid="community-package-copy-link"
                      className="whitespace-nowrap shrink-0"
                      onClick={() => {
                        onCopyUrl("package-link", githubShareUrl);
                      }}
                    >
                      {copiedKey === "package-link" ? (
                        <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />
                      ) : (
                        <CopyIcon aria-hidden="true" className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {copiedKey === "package-link"
                          ? t("common.copied", { defaultValue: "Copied" })
                          : t("communityShare.wizard.copyRepoLink", {
                              defaultValue: "Copy repo link",
                            })}
                      </span>
                    </Button>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="community-package-export-zip"
                  disabled={isExporting}
                  className="whitespace-nowrap shrink-0"
                  onClick={onExportZip}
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
                    {exportResult
                      ? t("communityShare.wizard.exportZipAgain", {
                          defaultValue: "Export ZIP again",
                        })
                      : t("communityShare.wizard.exportZip", {
                          defaultValue: "Export local ZIP",
                        })}
                  </span>
                </Button>

                {curatedUrl.length > 0 && (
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
                )}
              </div>
            </div>
          </CollapsibleSection>
        </div>
      )}
    </div>
  );
}
