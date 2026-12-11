import type {
  ExportImageRequest,
  ExportImageResult,
} from "@prompthub/shared/types/image-export";
import {
  inferImageExtensionFromMime,
  normalizeImageExportExtension,
  sanitizeImageExportFileName,
} from "@prompthub/shared/utils/image-export-filename";
import { resolveLocalImageSrc } from "./media-url";

const DATA_IMAGE_URL_PATTERN =
  /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,[A-Za-z0-9+/]+={0,2}$/i;
const REMOTE_HTTP_SCHEME_PATTERN = /^https?:\/\//i;
const WEB_MEDIA_IMAGE_PREFIX = "/api/media/images/";
const LOCAL_GENERATION_IMAGE_PREFIX = "local-generation-image://";
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const UNSAFE_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[a-zA-Z]:[\\/]/;

/**
 * 从 URL 路径提取安全扩展名与基础文件名（用于 Web 端回退下载补齐扩展名）。
 *
 * @param urlString - 相对或绝对图片 URL
 * @returns 识别到的扩展名与基础文件名
 * @throws {never} 解析异常时返回空对象，不主动抛出
 */
function parseUrlFileHints(urlString: string): {
  extension: string | null;
  baseName: string | undefined;
} {
  try {
    const parsed = new URL(urlString, "https://prompthub.local");
    const lastSegment = parsed.pathname.split("/").pop() ?? "";
    const decoded = decodeURIComponent(lastSegment);
    const dotIndex = decoded.lastIndexOf(".");
    if (dotIndex > 0) {
      const rawExt = decoded.slice(dotIndex);
      const normalizedExt = normalizeImageExportExtension(rawExt);
      if (normalizedExt) {
        return {
          extension: normalizedExt,
          baseName: decoded.slice(0, dotIndex),
        };
      }
    }
    let baseName: string | undefined;
    if (decoded.length > 0) {
      baseName = decoded;
    }
    return {
      extension: null,
      baseName,
    };
  } catch {
    return { extension: null, baseName: undefined };
  }
}

/**
 * 触发浏览器原生下载并在 `finally` 中及时移除临时节点与释放 Object URL。
 *
 * @param href - 下载链接（`data:` 或 `blob:` URL）
 * @param fileName - 净化后的默认下载文件名
 * @param objectUrlToRevoke - 可选待释放的 `blob:` URL
 * @returns 无返回值
 * @throws {Error} 浏览器触发下载异常时向上抛出，并确保资源释放
 */
function triggerBrowserAnchorDownload(
  href: string,
  fileName: string,
  objectUrlToRevoke: string | null,
): void {
  const anchor = document.createElement("a");
  try {
    anchor.href = href;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    if (anchor.parentNode) {
      anchor.parentNode.removeChild(anchor);
    }
    if (objectUrlToRevoke) {
      URL.revokeObjectURL(objectUrlToRevoke);
    }
  }
}

/**
 * 校验并执行 Web 端（无 Electron 导出 IPC 时）的单张图片原图下载。
 * 仅允许受控的 `/api/media/images/...`、`http(s)://` 与 `data:image/*;base64,...`。
 *
 * @param source - 原始图片地址或本地图片文件名
 * @param suggestedName - 可选建议文件名
 * @returns 结构化导出结果
 * @throws {never} 校验与拉取失败均收敛为 `{ canceled: false, error }`
 */
async function exportPromptImageInWebRuntime(
  source: string,
  suggestedName?: string,
): Promise<ExportImageResult> {
  if (CONTROL_CHAR_PATTERN.test(source)) {
    return {
      canceled: false,
      error: "Invalid image source: control characters are not allowed",
    };
  }
  const trimmed = source.trim();
  if (trimmed.length === 0) {
    return { canceled: false, error: "Image source cannot be empty" };
  }
  if (trimmed.startsWith(LOCAL_GENERATION_IMAGE_PREFIX)) {
    return {
      canceled: false,
      error: "Generation image export is only available in the desktop app",
    };
  }
  if (
    trimmed.includes("..") ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(trimmed) ||
    (trimmed.startsWith("/") && !trimmed.startsWith(WEB_MEDIA_IMAGE_PREFIX)) ||
    trimmed.startsWith("\\")
  ) {
    return { canceled: false, error: "Unsupported image source" };
  }

  const dataMatch = DATA_IMAGE_URL_PATTERN.exec(trimmed);
  if (dataMatch) {
    const ext = inferImageExtensionFromMime(dataMatch[1]) ?? ".png";
    const fileName = sanitizeImageExportFileName(suggestedName, ext);
    try {
      triggerBrowserAnchorDownload(trimmed, fileName, null);
      return { canceled: false, filePath: fileName };
    } catch (error) {
      let message = "Failed to export image";
      if (error instanceof Error && error.message.length > 0) {
        message = error.message;
      }
      return { canceled: false, error: message };
    }
  }

  if (
    UNSAFE_SCHEME_PATTERN.test(trimmed) &&
    !REMOTE_HTTP_SCHEME_PATTERN.test(trimmed) &&
    !trimmed.startsWith("local-image://")
  ) {
    return { canceled: false, error: "Unsupported image source" };
  }

  const resolvedUrl = resolveLocalImageSrc(trimmed);
  const isAllowedWebFetchUrl =
    resolvedUrl.startsWith(WEB_MEDIA_IMAGE_PREFIX) ||
    REMOTE_HTTP_SCHEME_PATTERN.test(resolvedUrl);
  if (!isAllowedWebFetchUrl) {
    return { canceled: false, error: "Unsupported image source" };
  }

  try {
    const response = await fetch(resolvedUrl);
    if (!response.ok) {
      return {
        canceled: false,
        error: `Failed to fetch image: HTTP ${response.status}`,
      };
    }
    const blob = await response.blob();
    if (blob.size === 0) {
      return { canceled: false, error: "Image content is empty" };
    }
    if (blob.type && !blob.type.toLowerCase().startsWith("image/")) {
      return { canceled: false, error: "Remote resource is not an image" };
    }

    const urlHints = parseUrlFileHints(resolvedUrl);
    const mimeExt = inferImageExtensionFromMime(blob.type);
    const finalExt = mimeExt ?? urlHints.extension ?? ".png";
    const fileName = sanitizeImageExportFileName(
      suggestedName,
      finalExt,
      urlHints.baseName,
    );

    const createdObjectUrl = URL.createObjectURL(blob);
    triggerBrowserAnchorDownload(createdObjectUrl, fileName, createdObjectUrl);
    return { canceled: false, filePath: fileName };
  } catch (error) {
    let message = "Failed to export image";
    if (error instanceof Error && error.message.length > 0) {
      message = error.message;
    }
    return { canceled: false, error: message };
  }
}

/**
 * 渲染进程通用单张原图导出入口（供 Prompt 预览弹窗、参考图列表与详情页复用）：
 * - Desktop Electron 环境优先经 `window.api.image.export`（或 `window.electron.exportImage`）走主进程安全原图另存；
 * - Web 运行时或无原生 IPC 时自动回退为受控浏览器 Blob 下载，保留真实扩展名与净化文件名并及时释放 Object URL。
 *
 * @param request - 图片来源与可选建议文件名
 * @returns 结构化导出结果（用户取消时 `canceled: true`）
 * @throws {never} 所有可预期失败均收敛在 `ExportImageResult.error` 中返回
 */
export async function exportPromptImage(
  request: ExportImageRequest,
): Promise<ExportImageResult> {
  if (typeof window !== "undefined") {
    const apiExport = window.api?.image?.export;
    if (typeof apiExport === "function") {
      return apiExport(request.source, request.suggestedName);
    }

    const electronExport = window.electron?.exportImage;
    if (typeof electronExport === "function") {
      return electronExport(request.source, request.suggestedName);
    }
  }

  return exportPromptImageInWebRuntime(request.source, request.suggestedName);
}
