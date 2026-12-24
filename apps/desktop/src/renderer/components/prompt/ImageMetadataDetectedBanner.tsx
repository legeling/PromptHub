import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { SparklesIcon, XIcon } from "lucide-react";
import { Button } from "../ui";
import {
  IMAGE_METADATA_SUMMARY_KEY_CFG,
  IMAGE_METADATA_SUMMARY_KEY_LORA,
  IMAGE_METADATA_SUMMARY_KEY_MODEL,
  IMAGE_METADATA_SUMMARY_KEY_SAMPLER,
  IMAGE_METADATA_SUMMARY_KEY_SEED,
  IMAGE_METADATA_SUMMARY_KEY_SIZE,
  IMAGE_METADATA_SUMMARY_KEY_STEPS,
  type DetectedImageGenerationMetadata,
  type ImageMetadataSummaryKey,
} from "./image-generation-metadata-format";

/** 提示条运行模式常量，区分新建表单回填与以图反推离线采用。 */
export const IMAGE_METADATA_BANNER_MODE_CREATE = "create";
export const IMAGE_METADATA_BANNER_MODE_REVERSE = "reverse";

export type ImageMetadataBannerMode =
  | typeof IMAGE_METADATA_BANNER_MODE_CREATE
  | typeof IMAGE_METADATA_BANNER_MODE_REVERSE;

interface ImageMetadataDetectedBannerProps {
  detected: DetectedImageGenerationMetadata;
  mode: ImageMetadataBannerMode;
  onPrimaryAction: () => void;
  onDismiss: () => void;
  showOverwriteChoice?: boolean;
  onOverwritePromptAndNotes?: () => void;
  onAppendNotesOnly?: () => void;
  onCancelOverwrite?: () => void;
}

/**
 * 将摘要参数键名映射为对应多语言文案键与英文回退标签。
 *
 * @param key - 参数摘要键名
 * @returns 多语言键名与回退标签
 * @throws {never} 本函数不主动抛出异常
 */
function resolveSummaryLabelConfig(key: ImageMetadataSummaryKey): {
  i18nKey: string;
  fallback: string;
} {
  if (key === IMAGE_METADATA_SUMMARY_KEY_MODEL) {
    return {
      i18nKey: "imageMetadata.labelModel",
      fallback: "Model",
    };
  }

  if (key === IMAGE_METADATA_SUMMARY_KEY_SAMPLER) {
    return {
      i18nKey: "imageMetadata.labelSampler",
      fallback: "Sampler",
    };
  }

  if (key === IMAGE_METADATA_SUMMARY_KEY_STEPS) {
    return {
      i18nKey: "imageMetadata.labelSteps",
      fallback: "Steps",
    };
  }

  if (key === IMAGE_METADATA_SUMMARY_KEY_CFG) {
    return {
      i18nKey: "imageMetadata.labelCfg",
      fallback: "CFG",
    };
  }

  if (key === IMAGE_METADATA_SUMMARY_KEY_SEED) {
    return {
      i18nKey: "imageMetadata.labelSeed",
      fallback: "Seed",
    };
  }

  if (key === IMAGE_METADATA_SUMMARY_KEY_SIZE) {
    return {
      i18nKey: "imageMetadata.labelSize",
      fallback: "Size",
    };
  }

  return {
    i18nKey: "imageMetadata.labelLora",
    fallback: "LoRA",
  };
}

/**
 * 离线识别到 AI 生图元数据后展示的轻量中性提示条，支持关键参数预览、一键回填与覆盖保护选择。
 *
 * @param props - 提示条展示与交互回调属性
 * @returns 元数据提示条 React 元素
 * @throws {never} 本组件渲染不主动抛出异常
 */
export function ImageMetadataDetectedBanner({
  detected,
  mode,
  onPrimaryAction,
  onDismiss,
  showOverwriteChoice = false,
  onOverwritePromptAndNotes,
  onAppendNotesOnly,
  onCancelOverwrite,
}: ImageMetadataDetectedBannerProps): ReactElement {
  const { t } = useTranslation();

  let hintText = t(
    "imageMetadata.createHint",
    "Embedded generation prompt and parameters were found. Fill them into the form in one click.",
  );
  let primaryActionLabel = t("imageMetadata.applyToForm", "Fill form");

  if (mode === IMAGE_METADATA_BANNER_MODE_REVERSE) {
    hintText = t(
      "imageMetadata.reverseHint",
      "Extracted original generation parameters offline with zero vision model cost.",
    );
    primaryActionLabel = t(
      "imageMetadata.adoptOffline",
      "Use offline parameters",
    );
  }

  const positivePreview = detected.metadata.positivePrompt.trim();

  return (
    <div
      role="status"
      data-testid="image-metadata-detected-banner"
      className="space-y-2.5 rounded-xl border border-border bg-muted/35 p-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <SparklesIcon
              className="h-4 w-4 shrink-0 text-primary"
              aria-hidden="true"
            />
            <span className="text-sm font-medium text-foreground">
              {t(
                "imageMetadata.detectedTitle",
                "AI generation metadata detected offline",
              )}
            </span>
            <span className="inline-flex items-center rounded-md bg-background/80 px-2 py-0.5 text-[11px] font-medium text-foreground">
              {detected.sourceLabel}
            </span>
            {detected.hasNegativePrompt && (
              <span className="inline-flex items-center rounded-md bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground">
                {t("imageMetadata.negativeIncluded", "Includes negative prompt")}
              </span>
            )}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {hintText}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!showOverwriteChoice && (
            <Button
              variant="primary"
              size="sm"
              onClick={onPrimaryAction}
            >
              {primaryActionLabel}
            </Button>
          )}
          <button
            type="button"
            onClick={onDismiss}
            aria-label={t(
              "imageMetadata.dismiss",
              "Dismiss detected metadata",
            )}
            className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <XIcon className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {detected.summaryItems.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {detected.summaryItems.map((item) => {
            const labelConfig = resolveSummaryLabelConfig(item.key);
            return (
              <span
                key={item.key}
                className="inline-flex max-w-full items-center gap-1 rounded-md bg-background/75 px-2 py-0.5 text-xs text-muted-foreground"
              >
                <span className="shrink-0 font-medium text-foreground/80">
                  {t(labelConfig.i18nKey, labelConfig.fallback)}:
                </span>
                <span className="max-w-[220px] truncate text-foreground/90">
                  {item.value}
                </span>
              </span>
            );
          })}
        </div>
      )}

      {positivePreview.length > 0 && (
        <div className="rounded-lg bg-background/60 px-2.5 py-1.5 text-xs leading-relaxed text-foreground/90">
          <span className="mr-1.5 font-medium text-muted-foreground">
            {t("imageMetadata.positivePreviewLabel", "Prompt")}:
          </span>
          <span className="line-clamp-2 break-words">{positivePreview}</span>
        </div>
      )}

      {showOverwriteChoice && (
        <div
          data-testid="image-metadata-overwrite-choice"
          className="space-y-2 rounded-lg bg-background/80 p-2.5"
        >
          <p className="text-xs leading-relaxed text-foreground">
            {t(
              "imageMetadata.overwritePromptNotice",
              "The prompt body already has content. Choose how to apply (existing notes are preserved):",
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {onOverwritePromptAndNotes && (
              <Button
                variant="primary"
                size="sm"
                onClick={onOverwritePromptAndNotes}
              >
                {t(
                  "imageMetadata.overwritePromptAndNotes",
                  "Replace prompt & append notes",
                )}
              </Button>
            )}
            {onAppendNotesOnly && (
              <Button
                variant="secondary"
                size="sm"
                onClick={onAppendNotesOnly}
              >
                {t(
                  "imageMetadata.appendNotesOnly",
                  "Append parameters to notes only",
                )}
              </Button>
            )}
            {onCancelOverwrite && (
              <Button
                variant="ghost"
                size="sm"
                onClick={onCancelOverwrite}
              >
                {t("common.cancel", "Cancel")}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
