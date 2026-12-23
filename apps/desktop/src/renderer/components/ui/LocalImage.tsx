import { useEffect, useRef, useState } from "react";
import type { DragEvent } from "react";
import { ImageIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import {
  canStartManagedImageDrag,
  extractSafeDisplayImageName,
  startManagedImageDragFromRenderer,
} from "../../utils/image-drag-out";
import { resolveLocalImageSrc } from "../../utils/media-url";
import styles from "./LocalImage.module.css";

const INTERACTIVE_IMAGE_CLASS_NAME =
  "inline-flex rounded-md border-0 bg-transparent p-0 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40";

export interface LocalImageProps {
  src: string;
  alt?: string;
  "aria-label"?: string;
  className?: string;
  fallbackClassName?: string;
  onClick?: () => void;
  "aria-hidden"?: boolean | "true" | "false";
  /** 仅在明确允许拖出的受管图片入口开启 OS 原生文件拖出，默认关闭。 */
  enableNativeDrag?: boolean;
  /** 极小缩略图使用紧凑降级样式（仅图标 + title/aria-label 悬停展示，不撑破行高）。 */
  compactFallback?: boolean;
  /** 通知外层容器当前是否进入缺失/加载失败态。 */
  onErrorStateChange?: (hasError: boolean) => void;
}

/**
 * 本地受管图片组件：自动处理 `local-image://` 解析、缺失图片清晰降级提示（带删除线安全文件名与紧凑模式）
 * 以及按需开启的 Electron OS 原生文件拖出。
 *
 * @param props - 图片来源、交互、紧凑降级与原生拖出配置
 * @returns 正常图片元素或缺失降级占位节点
 * @throws {never} 图片加载异常收敛为组件内降级态
 */
export function LocalImage({
  src,
  alt = "image",
  "aria-label": ariaLabel,
  className = "",
  fallbackClassName = "",
  onClick,
  "aria-hidden": ariaHidden,
  enableNativeDrag = false,
  compactFallback = false,
  onErrorStateChange,
}: LocalImageProps) {
  const { t } = useTranslation();
  const [error, setError] = useState(false);
  const onErrorStateChangeRef = useRef(onErrorStateChange);
  onErrorStateChangeRef.current = onErrorStateChange;

  useEffect(() => {
    setError(false);
    onErrorStateChangeRef.current?.(false);
  }, [src]);

  const interactiveLabel = ariaLabel ?? alt;
  const missingLabel = t("prompt.missingImageFile", {
    defaultValue: "Image file missing",
  });
  const displayFileName = extractSafeDisplayImageName(src);
  let missingTooltip = missingLabel;
  if (displayFileName.length > 0) {
    missingTooltip = `${missingLabel}: ${displayFileName}`;
  }

  let fallbackSizeClass = className;
  if (fallbackClassName) {
    fallbackSizeClass = fallbackClassName;
  }

  let fallbackClassNames = `${styles.fallback} ${fallbackSizeClass}`;
  if (compactFallback) {
    fallbackClassNames = `${styles.fallback} ${styles.fallbackCompact} ${fallbackSizeClass}`;
  }

  let spanAriaLabel: string | undefined;
  if (compactFallback && !onClick && !ariaHidden) {
    spanAriaLabel = missingTooltip;
  }

  const fallbackContent = (
    <span
      aria-hidden={ariaHidden}
      aria-label={spanAriaLabel}
      draggable={false}
      title={missingTooltip}
      data-missing-image="true"
      data-compact-fallback={String(compactFallback)}
      className={fallbackClassNames}
    >
      <ImageIcon aria-hidden="true" className={styles.fallbackIcon} />
      {!compactFallback && displayFileName.length > 0 && (
        <span className={styles.fallbackFileName}>{displayFileName}</span>
      )}
      {!compactFallback && (
        <span className={styles.fallbackHint}>{missingLabel}</span>
      )}
    </span>
  );

  if (error || !src) {
    if (onClick) {
      let buttonAriaLabel = interactiveLabel;
      if (compactFallback) {
        buttonAriaLabel = missingTooltip;
      }
      return (
        <button
          type="button"
          draggable={false}
          aria-label={buttonAriaLabel}
          title={missingTooltip}
          className={INTERACTIVE_IMAGE_CLASS_NAME}
          onClick={onClick}
        >
          {fallbackContent}
        </button>
      );
    }

    return fallbackContent;
  }

  const imageSrc = resolveLocalImageSrc(src);
  const canDragOut = enableNativeDrag && canStartManagedImageDrag(src);

  const handleDragStart = (event: DragEvent<HTMLElement>): void => {
    if (!canDragOut) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    startManagedImageDragFromRenderer(src);
  };

  let imgAlt = alt;
  let imgAriaHidden = ariaHidden;
  if (onClick) {
    imgAlt = "";
    imgAriaHidden = "true";
  }

  const image = (
    <img
      src={imageSrc}
      alt={imgAlt}
      aria-hidden={imgAriaHidden}
      className={className}
      draggable={canDragOut}
      onDragStart={handleDragStart}
      onError={() => {
        setError(true);
        onErrorStateChangeRef.current?.(true);
      }}
    />
  );

  if (onClick) {
    return (
      <button
        type="button"
        aria-label={interactiveLabel}
        className={INTERACTIVE_IMAGE_CLASS_NAME}
        draggable={canDragOut}
        onDragStart={handleDragStart}
        onClick={onClick}
      >
        {image}
      </button>
    );
  }

  return image;
}
