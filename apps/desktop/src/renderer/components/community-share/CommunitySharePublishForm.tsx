import { useId } from "react";
import {
  GlobeIcon,
  Link2Icon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  COMMUNITY_SHARE_LICENSES,
  COMMUNITY_SHARE_LIMITS,
  type CommunityShareLicense,
  type CommunityShareVisibility,
  type PreparedCommunitySharePreview,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { CollapsibleSection } from "../ui/CollapsibleSection";
import { CommunitySharePreviewPane } from "./CommunitySharePreviewPane";
import { formatShareLicenseLabel } from "./community-share-utils";
import styles from "./CommunityShareModal.module.css";

export interface CommunitySharePublishFormProps {
  title: string;
  description: string;
  tagsText: string;
  author: string;
  license: CommunityShareLicense;
  visibility: CommunityShareVisibility;
  preview: PreparedCommunitySharePreview | null;
  isScanning: boolean;
  scanError: string | null;
  actionError: string | null;
  isOfflineFallback: boolean;
  isServiceUnconfigured: boolean;
  onTitleChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onTagsTextChange: (value: string) => void;
  onAuthorChange: (value: string) => void;
  onLicenseChange: (value: CommunityShareLicense) => void;
  onVisibilityChange: (value: CommunityShareVisibility) => void;
  onRescan: () => void;
  onRetryOnline: () => void;
}

/**
 * 轨道 B 极简单栏分享视图：默认仅呈现标题、一句话简介与公开/仅凭链接开关，
 * 作者、协议、标签与脱敏内容预览默认折叠；仅当安全检查拦截时在顶部醒目展开风险说明。
 *
 * @param {CommunitySharePublishFormProps} props 表单与预览入参
 * @returns {JSX.Element} 极简单栏分享表单
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunitySharePublishForm({
  title,
  description,
  tagsText,
  author,
  license,
  visibility,
  preview,
  isScanning,
  scanError,
  actionError,
  isOfflineFallback,
  isServiceUnconfigured,
  onTitleChange,
  onDescriptionChange,
  onTagsTextChange,
  onAuthorChange,
  onLicenseChange,
  onVisibilityChange,
  onRescan,
  onRetryOnline,
}: CommunitySharePublishFormProps): JSX.Element {
  const { t } = useTranslation();
  const titleInputId = useId();
  const descInputId = useId();
  const tagsInputId = useId();
  const authorInputId = useId();
  const licenseSelectId = useId();

  let publicBtnClass = styles.segmentedOption;
  let unlistedBtnClass = styles.segmentedOption;
  let visibilityHint = t("communityShare.form.publicDesc", {
    defaultValue:
      "Published publicly to PromptHub Community Store so anyone can browse and save or install with one click, with a shareable link included.",
  });
  if (visibility === "public") {
    publicBtnClass = `${styles.segmentedOption} ${styles.segmentedOptionActive}`;
  } else {
    unlistedBtnClass = `${styles.segmentedOption} ${styles.segmentedOptionActive}`;
    visibilityHint = t("communityShare.form.unlistedDesc", {
      defaultValue: "Only people with the link can view and import it.",
    });
  }

  const isBlocked = Boolean(preview?.blocked);
  let errorIssues: PreparedCommunitySharePreview["issues"] = [];
  if (preview) {
    errorIssues = preview.issues.filter((issue) => issue.severity === "error");
  }

  let offlineMessage = t("communityShare.offline.unavailableNotice", {
    defaultValue:
      "Cannot reach the community share service right now. You can copy sanitized Markdown or export a share file instead.",
  });
  if (isServiceUnconfigured) {
    offlineMessage = t("communityShare.offline.unconfiguredNotice", {
      defaultValue:
        "Community share service is not connected yet. You can copy sanitized Markdown or export a share file right away.",
    });
  }

  return (
    <div className={styles.column} data-testid="community-share-publish-form">
      {isScanning && !preview && (
        <div className={styles.statusBar} data-testid="community-share-scanning">
          <span className="flex items-center gap-2">
            <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
            <span>
              {t("communityShare.scan.scanning", {
                defaultValue: "Checking for secrets and private paths...",
              })}
            </span>
          </span>
        </div>
      )}

      {scanError && (
        <div
          role="alert"
          data-testid="community-share-scan-error"
          className={`${styles.statusBar} ${styles.statusBarBlocked}`}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <ShieldAlertIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span>{scanError}</span>
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={isScanning}
            onClick={onRescan}
            className="whitespace-nowrap shrink-0"
          >
            <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
            <span>
              {t("communityShare.scan.rescan", { defaultValue: "Scan again" })}
            </span>
          </Button>
        </div>
      )}

      {isBlocked && preview && (
        <div
          role="alert"
          className={styles.issueList}
          data-testid="community-share-blocked-issues"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex min-w-0 flex-1 items-center gap-2 text-xs font-semibold text-destructive">
              <ShieldAlertIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
              <span>
                {t("communityShare.scan.blockedSummary", {
                  defaultValue:
                    "Sensitive content detected. Remove flagged items before sharing.",
                })}
              </span>
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={isScanning}
              onClick={onRescan}
              className="whitespace-nowrap shrink-0"
            >
              <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>
                {t("communityShare.scan.rescan", { defaultValue: "Scan again" })}
              </span>
            </Button>
          </div>

          {errorIssues.map((issue, index) => (
            <div key={`${issue.code}-${index}`} className={styles.issueItem}>
              <span className="font-semibold text-destructive">
                {issue.message}
              </span>
              {issue.suggestion && (
                <span className="text-muted-foreground">{issue.suggestion}</span>
              )}
            </div>
          ))}
          {errorIssues.length === 0 &&
            preview.blockingReasons.map((reason, index) => (
              <div key={`reason-${index}`} className={styles.issueItem}>
                <span className="font-semibold text-destructive">{reason}</span>
              </div>
            ))}
        </div>
      )}

      {isOfflineFallback && (
        <div
          className={styles.offlineNotice}
          data-testid="community-share-offline-fallback"
        >
          <span className="min-w-0 flex-1 text-xs leading-5 text-foreground">
            {offlineMessage}
          </span>
          {!isServiceUnconfigured && (
            <Button
              variant="secondary"
              size="sm"
              onClick={onRetryOnline}
              className="whitespace-nowrap shrink-0"
            >
              <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>
                {t("communityShare.offline.retryOnline", {
                  defaultValue: "Retry publish",
                })}
              </span>
            </Button>
          )}
        </div>
      )}

      <div className={styles.field}>
        <label htmlFor={titleInputId} className={styles.label}>
          {t("communityShare.form.title", { defaultValue: "Title" })}
        </label>
        <input
          id={titleInputId}
          type="text"
          maxLength={COMMUNITY_SHARE_LIMITS.MAX_TITLE_LENGTH}
          value={title}
          onChange={(event) => {
            onTitleChange(event.target.value);
          }}
          className={styles.input}
        />
      </div>

      <div className={styles.field}>
        <label htmlFor={descInputId} className={styles.label}>
          {t("communityShare.form.description", {
            defaultValue: "One-line summary",
          })}
        </label>
        <input
          id={descInputId}
          type="text"
          maxLength={COMMUNITY_SHARE_LIMITS.MAX_DESCRIPTION_LENGTH}
          value={description}
          placeholder={t("communityShare.form.descriptionPlaceholder", {
            defaultValue: "Briefly describe what this does",
          })}
          onChange={(event) => {
            onDescriptionChange(event.target.value);
          }}
          className={styles.input}
        />
      </div>

      {!isOfflineFallback && (
        <div className={styles.field}>
          <span className={styles.label}>
            {t("communityShare.form.visibility", {
              defaultValue: "Who can access",
            })}
          </span>
          <div className={styles.segmentedToggle}>
            <button
              type="button"
              aria-pressed={visibility === "public"}
              onClick={() => {
                onVisibilityChange("public");
              }}
              className={publicBtnClass}
            >
              <GlobeIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              <span>
                {t("communityShare.form.publicTitle", {
                  defaultValue: "Public in store",
                })}
              </span>
            </button>
            <button
              type="button"
              aria-pressed={visibility === "unlisted"}
              onClick={() => {
                onVisibilityChange("unlisted");
              }}
              className={unlistedBtnClass}
            >
              <Link2Icon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              <span>
                {t("communityShare.form.unlistedTitle", {
                  defaultValue: "Link only",
                })}
              </span>
            </button>
          </div>
          <span className={styles.hint}>{visibilityHint}</span>
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className={`${styles.statusBar} ${styles.statusBarBlocked}`}
        >
          <span>{actionError}</span>
        </div>
      )}

      <CollapsibleSection
        title={t("communityShare.form.advancedAndPreview", {
          defaultValue: "More options & content preview",
        })}
        defaultOpen={false}
      >
        <div
          className={styles.column}
          data-testid="community-share-advanced-section"
        >
          <div className={styles.fieldRow}>
            <div className={styles.field}>
              <label htmlFor={authorInputId} className={styles.label}>
                {t("communityShare.form.author", {
                  defaultValue: "Author (optional)",
                })}
              </label>
              <input
                id={authorInputId}
                type="text"
                maxLength={COMMUNITY_SHARE_LIMITS.MAX_AUTHOR_LENGTH}
                value={author}
                placeholder={t("communityShare.form.authorPlaceholder", {
                  defaultValue: "Anonymous if left blank",
                })}
                onChange={(event) => {
                  onAuthorChange(event.target.value);
                }}
                className={styles.input}
              />
            </div>

            <div className={styles.field}>
              <label htmlFor={licenseSelectId} className={styles.label}>
                {t("communityShare.form.license", {
                  defaultValue: "License",
                })}
              </label>
              <select
                id={licenseSelectId}
                data-testid="community-share-license-select"
                value={license}
                title={formatShareLicenseLabel(license)}
                onChange={(event) => {
                  onLicenseChange(event.target.value as CommunityShareLicense);
                }}
                className={styles.select}
              >
                {COMMUNITY_SHARE_LICENSES.map((option) => (
                  <option key={option} value={option}>
                    {formatShareLicenseLabel(option)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className={styles.field}>
            <label htmlFor={tagsInputId} className={styles.label}>
              {t("communityShare.form.tags", { defaultValue: "Tags" })}
            </label>
            <input
              id={tagsInputId}
              type="text"
              value={tagsText}
              placeholder={t("communityShare.form.tagsPlaceholder", {
                defaultValue: "Separate tags with commas",
              })}
              onChange={(event) => {
                onTagsTextChange(event.target.value);
              }}
              className={styles.input}
            />
          </div>

          <CommunitySharePreviewPane
            preview={preview}
            isScanning={isScanning}
            scanError={null}
            showBlockingIssues={false}
            onRescan={onRescan}
          />
        </div>
      </CollapsibleSection>
    </div>
  );
}
