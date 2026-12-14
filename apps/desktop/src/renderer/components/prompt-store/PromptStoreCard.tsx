import { useState } from "react";
import type { ReactNode } from "react";
import {
  BracesIcon,
  CheckIcon,
  HeartIcon,
  ImageIcon,
  PlayIcon,
  VideoIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";

import type { PromptStoreEntrySummary } from "@prompthub/shared/types";

import { MarketTrustBadge } from "../ui/MarketTrustBadge";
import {
  MAX_VISIBLE_CARD_TAGS,
  buildMediaOverlayLabel,
  formatVideoDuration,
  resolveLocalizedStoreText,
  resolveSafeStoreUrl,
} from "./prompt-store-utils";
import styles from "./PromptStoreCard.module.css";

export interface PromptStoreCardProps {
  entry: PromptStoreEntrySummary;
  isCollected: boolean;
  onOpenDetail: (id: string) => void;
}

/**
 * 渲染生图或视频卡片在封面缺失或裂图时的占位图标。
 *
 * @param {boolean} isVideo 是否为视频模板
 * @returns {JSX.Element} 占位视图
 * @throws {Error} 本函数不主动抛出异常
 */
function renderMediaFallback(isVideo: boolean): JSX.Element {
  if (isVideo) {
    return (
      <div className={styles.mediaFallback}>
        <VideoIcon aria-hidden="true" className="h-9 w-9" />
      </div>
    );
  }

  return (
    <div className={styles.mediaFallback}>
      <ImageIcon aria-hidden="true" className="h-9 w-9" />
    </div>
  );
}

/**
 * 多模态 Prompt 商店卡片：支持文本摘录、生图封面与视频首帧三种视觉态。
 *
 * @param {PromptStoreCardProps} props 卡片属性
 * @returns {JSX.Element} 商店条目卡片
 * @throws {Error} 本函数不主动抛出异常
 */
export function PromptStoreCard({
  entry,
  isCollected,
  onOpenDetail,
}: PromptStoreCardProps): JSX.Element {
  const { i18n, t } = useTranslation();
  const [imageFailed, setImageFailed] = useState(false);

  const title = resolveLocalizedStoreText(entry.title, i18n.language);
  const description = resolveLocalizedStoreText(
    entry.description,
    i18n.language,
  );
  const safeCoverUrl = resolveSafeStoreUrl(entry.coverUrl, true);
  const overlayLabel = buildMediaOverlayLabel(entry);
  const durationLabel = formatVideoDuration(entry.durationSec);
  const visibleTags = entry.tags.slice(0, MAX_VISIBLE_CARD_TAGS);

  const renderPreview = (): ReactNode => {
    if (entry.promptType === "text") {
      return (
        <div
          className={styles.textPreview}
          data-testid={`prompt-store-text-preview-${entry.id}`}
        >
          <p className={styles.textExcerpt}>{description}</p>
          <div className={styles.textFooter}>
            {entry.variableCount > 0 && (
              <span className={styles.variableChip}>
                <BracesIcon aria-hidden="true" className="h-3 w-3" />
                {t("promptStore.variableCount", {
                  count: entry.variableCount,
                  defaultValue: "{{count}} variables",
                })}
              </span>
            )}
            {entry.recommendedModels[0] && (
              <span
                className={styles.modelChip}
                title={entry.recommendedModels[0]}
              >
                {entry.recommendedModels[0]}
              </span>
            )}
          </div>
        </div>
      );
    }

    const canShowCover = safeCoverUrl !== null && !imageFailed;
    const isVideo = entry.promptType === "video";

    let coverElement: ReactNode;
    if (canShowCover) {
      coverElement = (
        <img
          src={safeCoverUrl}
          alt={title}
          loading="lazy"
          className={styles.mediaImage}
          onError={() => {
            setImageFailed(true);
          }}
        />
      );
    } else {
      coverElement = renderMediaFallback(isVideo);
    }

    let overlayPillClass = styles.mediaOverlayPill;
    if (isVideo && durationLabel) {
      overlayPillClass = `${styles.mediaOverlayPill} ${styles.mediaOverlayPillWithDuration}`;
    }

    return (
      <>
        {coverElement}

        {isVideo && (
          <div className={styles.playIndicator} aria-hidden="true">
            <span className={styles.playCircle}>
              <PlayIcon
                aria-hidden="true"
                className="ml-0.5 h-5 w-5 fill-current"
              />
            </span>
          </div>
        )}

        {overlayLabel && (
          <span
            className={overlayPillClass}
            title={overlayLabel}
            data-testid={`prompt-store-media-pill-${entry.id}`}
          >
            {overlayLabel}
          </span>
        )}

        {isVideo && durationLabel && (
          <span
            className={styles.durationPill}
            data-testid={`prompt-store-duration-${entry.id}`}
          >
            {durationLabel}
          </span>
        )}
      </>
    );
  };

  let statusIndicator: ReactNode;
  if (isCollected) {
    statusIndicator = (
      <span
        className={styles.collectedBadge}
        data-testid={`prompt-store-collected-${entry.id}`}
      >
        <CheckIcon aria-hidden="true" className="h-3 w-3" />
        {t("promptStore.collectedBadge", {
          defaultValue: "Saved",
        })}
      </span>
    );
  } else {
    statusIndicator = (
      <span className={styles.tryHint}>
        {t("promptStore.tryOrCollect", {
          defaultValue: "Try / Save",
        })}
      </span>
    );
  }

  return (
    <button
      type="button"
      data-testid={`prompt-store-card-${entry.id}`}
      data-prompt-type={entry.promptType}
      data-trust-level={entry.trust}
      aria-label={title}
      onClick={() => {
        onOpenDetail(entry.id);
      }}
      className={styles.card}
    >
      <div className={styles.preview}>{renderPreview()}</div>

      <div className={styles.body}>
        <h3 className={styles.title} title={title}>
          {title}
        </h3>
        <p className={styles.description}>{description}</p>

        {entry.communityShareId && (
          <div
            data-testid={`prompt-store-community-meta-${entry.id}`}
            className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground"
          >
            <span className="truncate">{entry.author.name}</span>
            {typeof entry.likeCount === "number" && (
              <span className="inline-flex items-center gap-0.5">
                <HeartIcon aria-hidden="true" className="h-3 w-3" />
                {entry.likeCount}
              </span>
            )}
            {typeof entry.installCount === "number" && (
              <span>
                {t("communityShare.engagement.usesCount", {
                  count: entry.installCount,
                  defaultValue: "{{count}} uses",
                })}
              </span>
            )}
          </div>
        )}

        <div className={styles.metaRow}>
          <div className={styles.metaLeft}>
            <MarketTrustBadge
              trust={entry.trust}
              testId={`prompt-store-card-trust-${entry.id}`}
            />
            {visibleTags.map((tag) => (
              <span key={tag} className={styles.tagPill} title={`#${tag}`}>
                #{tag}
              </span>
            ))}
          </div>
          {statusIndicator}
        </div>
      </div>
    </button>
  );
}
