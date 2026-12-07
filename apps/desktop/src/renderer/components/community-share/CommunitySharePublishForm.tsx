import { useId } from "react";
import { GlobeIcon, Link2Icon, Loader2Icon, UploadCloudIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  COMMUNITY_SHARE_LICENSES,
  COMMUNITY_SHARE_LIMITS,
  type CommunityShareLicense,
  type CommunityShareVisibility,
  type PreparedCommunitySharePreview,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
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
  isPublishing: boolean;
  scanError: string | null;
  actionError: string | null;
  onTitleChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onTagsTextChange: (value: string) => void;
  onAuthorChange: (value: string) => void;
  onLicenseChange: (value: CommunityShareLicense) => void;
  onVisibilityChange: (value: CommunityShareVisibility) => void;
  onRescan: () => void;
  onPublish: () => void;
  onClose: () => void;
}

/**
 * 轨道 B 发布表单与脱敏预览双栏区：左侧配置发布信息与可见性，右侧展示安全扫描与精确载荷预览。
 *
 * @param {CommunitySharePublishFormProps} props 表单与预览入参
 * @returns {JSX.Element} 发布表单双栏视图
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
  isPublishing,
  scanError,
  actionError,
  onTitleChange,
  onDescriptionChange,
  onTagsTextChange,
  onAuthorChange,
  onLicenseChange,
  onVisibilityChange,
  onRescan,
  onPublish,
  onClose,
}: CommunitySharePublishFormProps): JSX.Element {
  const { t } = useTranslation();
  const titleInputId = useId();
  const descInputId = useId();
  const tagsInputId = useId();
  const authorInputId = useId();
  const licenseSelectId = useId();

  const canPublish =
    Boolean(preview) &&
    !preview?.blocked &&
    !isScanning &&
    !isPublishing &&
    title.trim().length > 0;

  let publicCardClass = styles.visibilityCard;
  let unlistedCardClass = styles.visibilityCard;
  if (visibility === "public") {
    publicCardClass = `${styles.visibilityCard} ${styles.visibilityCardActive}`;
  } else {
    unlistedCardClass = `${styles.visibilityCard} ${styles.visibilityCardActive}`;
  }

  return (
    <div data-testid="community-share-publish-form">
      <div className={styles.grid}>
        <div className={styles.column}>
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
                defaultValue: "Description",
              })}
            </label>
            <textarea
              id={descInputId}
              maxLength={COMMUNITY_SHARE_LIMITS.MAX_DESCRIPTION_LENGTH}
              value={description}
              onChange={(event) => {
                onDescriptionChange(event.target.value);
              }}
              className={styles.textarea}
            />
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
                value={license}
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
            <span className={styles.label}>
              {t("communityShare.form.visibility", {
                defaultValue: "Visibility",
              })}
            </span>
            <div className={styles.visibilityGrid}>
              <button
                type="button"
                aria-pressed={visibility === "public"}
                onClick={() => {
                  onVisibilityChange("public");
                }}
                className={publicCardClass}
              >
                <span className={styles.visibilityTitle}>
                  <GlobeIcon aria-hidden="true" className="h-3.5 w-3.5" />
                  <span>
                    {t("communityShare.form.publicTitle", {
                      defaultValue: "Public in store",
                    })}
                  </span>
                </span>
                <span className={styles.visibilityDesc}>
                  {t("communityShare.form.publicDesc", {
                    defaultValue:
                      "Discoverable by everyone in the community store.",
                  })}
                </span>
              </button>

              <button
                type="button"
                aria-pressed={visibility === "unlisted"}
                onClick={() => {
                  onVisibilityChange("unlisted");
                }}
                className={unlistedCardClass}
              >
                <span className={styles.visibilityTitle}>
                  <Link2Icon aria-hidden="true" className="h-3.5 w-3.5" />
                  <span>
                    {t("communityShare.form.unlistedTitle", {
                      defaultValue: "Link only",
                    })}
                  </span>
                </span>
                <span className={styles.visibilityDesc}>
                  {t("communityShare.form.unlistedDesc", {
                    defaultValue:
                      "Only people with the link can view and import.",
                  })}
                </span>
              </button>
            </div>
          </div>

          {actionError && (
            <div
              role="alert"
              className={`${styles.statusBar} ${styles.statusBarBlocked}`}
            >
              <span>{actionError}</span>
            </div>
          )}
        </div>

        <CommunitySharePreviewPane
          preview={preview}
          isScanning={isScanning}
          scanError={scanError}
          onRescan={onRescan}
        />
      </div>

      <div className={styles.footer}>
        <span className={styles.hint}>
          {t("communityShare.form.disclaimer", {
            defaultValue:
              "You can update or stop sharing at any time from this device.",
          })}
        </span>
        <div className={styles.footerActions}>
          <Button variant="secondary" size="sm" onClick={onClose}>
            {t("common.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="community-share-publish-button"
            disabled={!canPublish}
            onClick={onPublish}
          >
            {isPublishing && (
              <Loader2Icon
                aria-hidden="true"
                className="h-3.5 w-3.5 animate-spin"
              />
            )}
            {!isPublishing && (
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
    </div>
  );
}
