import { DownloadIcon } from "lucide-react";
import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";

import { usePromptImageExport } from "../../hooks/usePromptImageExport";
import { LocalImage } from "../ui/LocalImage";

interface PromptDetailReferenceImagesProps {
  images: readonly string[];
  suggestedNamePrefix?: string;
  onPreview: (image: string) => void;
}

const DETAIL_DOWNLOAD_BUTTON_CLASS_NAME =
  "absolute right-2 top-2 rounded-full border border-border bg-popover/90 p-1.5 text-foreground shadow-sm backdrop-blur-sm opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-45";

/**
 * Prompt 详情弹窗中的参考图画廊，支持点击打开大图灯箱以及悬停/聚焦右上角一键下载原图。
 *
 * @param props - 参考图列表、导出文件名前缀与预览回调
 * @returns 参考图区块元素；无图片时返回 `null`
 * @throws {never} 下载异常由 `usePromptImageExport` 内部处理
 */
export function PromptDetailReferenceImages({
  images,
  suggestedNamePrefix,
  onPreview,
}: PromptDetailReferenceImagesProps): ReactElement | null {
  const { t } = useTranslation();
  const { isExporting, exportImage } = usePromptImageExport();

  if (images.length === 0) {
    return null;
  }

  return (
    <div>
      <h4 className="mb-2 text-sm font-medium text-muted-foreground">
        {t("prompt.referenceImages")}
      </h4>
      <div className="flex flex-wrap gap-4">
        {images.map((img, index) => {
          const downloadLabel = t("prompt.downloadReferenceImage", {
            index: index + 1,
            defaultValue: "Download reference image {{index}}",
          });
          return (
            <div
              key={`${img}-${index}`}
              className="group relative overflow-hidden rounded-lg border border-border shadow-sm"
            >
              <LocalImage
                src={img}
                alt={`image-${index}`}
                aria-label={t("prompt.previewReferenceImage", {
                  index: index + 1,
                })}
                className="max-h-[200px] max-w-[200px] cursor-pointer object-cover transition-transform duration-smooth hover:scale-105"
                fallbackClassName="h-[150px] w-[200px]"
                enableNativeDrag
                onClick={() => onPreview(img)}
              />
              <button
                type="button"
                disabled={isExporting}
                onClick={(event) => {
                  event.stopPropagation();
                  void exportImage({
                    source: img,
                    suggestedNamePrefix,
                    index,
                    total: images.length,
                  });
                }}
                aria-label={downloadLabel}
                title={downloadLabel}
                className={DETAIL_DOWNLOAD_BUTTON_CLASS_NAME}
              >
                <DownloadIcon className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
