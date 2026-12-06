import { useState } from "react";
import type { ReactNode } from "react";
import { ExternalLinkIcon, ImageIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { PromptStoreEntryDetail } from "@prompthub/shared/types";

import { resolveSafeStoreUrl } from "./prompt-store-utils";
import styles from "./PromptStoreDetailModal.module.css";

interface ResolvedMediaSlide {
  key: string;
  kind: "image" | "video";
  src: string;
  poster?: string;
  caption?: string;
}

export interface PromptStoreDetailMediaProps {
  detail: PromptStoreEntryDetail;
  title: string;
}

/**
 * 提取详情页安全可展示的样例媒体列表（严格走协议白名单，拒绝 `file:`/`javascript:`）。
 *
 * @param {PromptStoreEntryDetail} detail 商店条目完整详情
 * @returns {ResolvedMediaSlide[]} 安全媒体预览项列表
 * @throws {Error} 本函数不主动抛出异常
 */
function buildMediaSlides(detail: PromptStoreEntryDetail): ResolvedMediaSlide[] {
  const slides: ResolvedMediaSlide[] = [];
  const coverUrl =
    resolveSafeStoreUrl(detail.media.coverDataUri, true) ??
    resolveSafeStoreUrl(detail.coverUrl, true);

  for (const [index, example] of (detail.media.examples ?? []).entries()) {
    const src =
      resolveSafeStoreUrl(example.dataUri, true) ??
      resolveSafeStoreUrl(example.path, false);
    if (!src) {
      continue;
    }

    const poster = coverUrl ?? undefined;
    slides.push({
      key: `${example.kind}-${index}`,
      kind: example.kind,
      src,
      poster,
      caption: example.caption,
    });
  }

  if (slides.length === 0 && coverUrl) {
    slides.push({
      key: "cover",
      kind: "image",
      src: coverUrl,
    });
  }

  return slides;
}

/**
 * 渲染详情左栏多模态媒体预览画廊与作者/协议/推荐模型元信息。
 *
 * @param {PromptStoreDetailMediaProps} props 媒体预览属性
 * @returns {JSX.Element} 详情左栏视图
 * @throws {Error} 本函数不主动抛出异常
 */
export function PromptStoreDetailMedia({
  detail,
  title,
}: PromptStoreDetailMediaProps): JSX.Element {
  const { t } = useTranslation();
  const [activeSlideIndex, setActiveSlideIndex] = useState(0);

  const slides = buildMediaSlides(detail);
  const safeAuthorUrl = resolveSafeStoreUrl(detail.author.url, false);
  const activeSlide = slides[activeSlideIndex] ?? slides[0] ?? null;

  let mediaElement: ReactNode = (
    <div className={styles.mediaPlaceholder}>
      <ImageIcon aria-hidden="true" className="h-10 w-10" />
    </div>
  );
  if (activeSlide && activeSlide.kind === "video") {
    mediaElement = (
      <video
        src={activeSlide.src}
        poster={activeSlide.poster}
        controls
        preload="metadata"
        className={styles.mediaAsset}
      />
    );
  } else if (activeSlide) {
    mediaElement = (
      <img
        src={activeSlide.src}
        alt={activeSlide.caption ?? title}
        className={styles.mediaAsset}
      />
    );
  }

  let authorNode: ReactNode = (
    <span className={styles.metaValue}>{detail.author.name}</span>
  );
  if (safeAuthorUrl) {
    authorNode = (
      <a
        href={safeAuthorUrl}
        target="_blank"
        rel="noopener noreferrer"
        className={styles.authorLink}
      >
        <span>{detail.author.name}</span>
        <ExternalLinkIcon aria-hidden="true" className="h-3 w-3" />
      </a>
    );
  }

  return (
    <div className={styles.column}>
      <div className={styles.mediaFrame}>{mediaElement}</div>

      {slides.length > 1 && (
        <div className={styles.thumbStrip}>
          {slides.map((slide, index) => {
            let buttonClass = styles.thumbButton;
            if (index === activeSlideIndex) {
              buttonClass = `${styles.thumbButton} ${styles.thumbButtonActive}`;
            }

            return (
              <button
                key={slide.key}
                type="button"
                onClick={() => {
                  setActiveSlideIndex(index);
                }}
                className={buttonClass}
              >
                #{index + 1}
              </button>
            );
          })}
        </div>
      )}

      <div className={styles.metaCard}>
        <div className={styles.metaLine}>
          <span className={styles.metaLabel}>
            {t("promptStore.detailAuthor", {
              defaultValue: "Author",
            })}
          </span>
          {authorNode}
        </div>

        <div className={styles.metaLine}>
          <span className={styles.metaLabel}>
            {t("promptStore.detailLicense", {
              defaultValue: "License",
            })}
          </span>
          <span className={styles.metaValue}>{detail.license}</span>
        </div>

        {detail.recommendedModels.length > 0 && (
          <div className={styles.metaLine}>
            <span className={styles.metaLabel}>
              {t("promptStore.detailModels", {
                defaultValue: "Models",
              })}
            </span>
            <span className={styles.metaValue}>
              {detail.recommendedModels.join(", ")}
            </span>
          </div>
        )}

        {detail.aspectRatio && (
          <div className={styles.metaLine}>
            <span className={styles.metaLabel}>
              {t("promptStore.detailAspectRatio", {
                defaultValue: "Aspect ratio",
              })}
            </span>
            <span className={styles.metaValue}>{detail.aspectRatio}</span>
          </div>
        )}
      </div>
    </div>
  );
}
