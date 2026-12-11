import { DownloadIcon, XIcon } from "lucide-react";
import { useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { usePromptImageExport } from "../../hooks/usePromptImageExport";
import { ImagePreviewModal } from "../ui/ImagePreviewModal";
import { resolveLocalImageSrc } from "../../utils/media-url";

interface PromptReferenceImagesProps {
  images: readonly string[];
  onRemove: (index: number) => void;
  suggestedNamePrefix?: string;
}

const THUMBNAIL_ACTION_BUTTON_CLASS_NAME =
  "rounded-full border border-border bg-popover p-1 text-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-45";

/**
 * 渲染编辑/新建/快速添加表单中的 Prompt 参考图缩略图列表，提供预览、移除与单张原图下载入口。
 *
 * @param props - 图片列表、移除回调与可选导出文件名前缀
 * @returns 参考图网格与内置预览灯箱
 * @throws {never} 下载异常由 `usePromptImageExport` 内部消化并提示
 */
export function PromptReferenceImages({
  images,
  onRemove,
  suggestedNamePrefix,
}: PromptReferenceImagesProps): ReactElement {
  const { t } = useTranslation();
  const [preview, setPreview] = useState<string | null>(null);
  const { isExporting, exportImage } = usePromptImageExport();

  return (
    <>
      {images.map((image, index) => {
        const downloadLabel = t("prompt.downloadReferenceImage", {
          index: index + 1,
          defaultValue: "Download reference image {{index}}",
        });
        return (
          <div
            key={`${image}-${index}`}
            className="group relative h-24 w-24 overflow-hidden rounded-lg border border-border"
          >
            <button
              type="button"
              onClick={() => setPreview(image)}
              aria-label={t("prompt.previewReferenceImage", {
                index: index + 1,
              })}
              className="h-full w-full cursor-zoom-in focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              <img
                src={resolveLocalImageSrc(image)}
                alt={`preview-${index}`}
                className="h-full w-full object-cover"
              />
            </button>
            <button
              type="button"
              onClick={() => onRemove(index)}
              aria-label={t("prompt.removeReferenceImage", {
                index: index + 1,
              })}
              className={`absolute right-1 top-1 ${THUMBNAIL_ACTION_BUTTON_CLASS_NAME}`}
            >
              <XIcon className="h-3 w-3" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={isExporting}
              onClick={(event) => {
                event.stopPropagation();
                void exportImage({
                  source: image,
                  suggestedNamePrefix,
                  index,
                  total: images.length,
                });
              }}
              aria-label={downloadLabel}
              title={downloadLabel}
              className={`absolute bottom-1 right-1 ${THUMBNAIL_ACTION_BUTTON_CLASS_NAME}`}
            >
              <DownloadIcon className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        );
      })}
      <ImagePreviewModal
        isOpen={preview !== null && images.includes(preview)}
        imageSrc={preview}
        imageSources={images}
        suggestedNamePrefix={suggestedNamePrefix}
        onClose={() => setPreview(null)}
      />
    </>
  );
}
