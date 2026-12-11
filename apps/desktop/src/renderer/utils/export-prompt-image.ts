import { MEDIA_SAVE_MAX_BYTES } from "@prompthub/shared/constants";
import type {
  ExportImageRequest,
  ExportImageResult,
} from "@prompthub/shared/types/image-export";
import {
  normalizeImageExportExtension,
  sanitizeImageExportFileName,
} from "@prompthub/shared/utils/image-export-filename";
import {
  detectImageBytesExtension,
  getImageMimeFromExtension,
  IMAGE_MAGIC_HEADER_BYTES,
  parseStrictDataImageUrl,
} from "@prompthub/shared/utils/image-magic";
import { resolveLocalImageSrc } from "./media-url";

const REMOTE_HTTP_SCHEME_PATTERN = /^https?:\/\//i;
const WEB_MEDIA_BASE_ORIGIN = "https://prompthub.local";
const WEB_MEDIA_IMAGE_PREFIX = "/api/media/images/";
const LOCAL_GENERATION_IMAGE_PREFIX = "local-generation-image://";
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const UNSAFE_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[a-zA-Z]:[\\/]/;

/**
 * 格式化渲染进程捕获到的未知导出异常为简洁文本，保证不向调用方泄漏非预期抛错。
 *
 * @param error - 捕获到的异常对象
 * @returns 可展示的错误文案
 * @throws {never} 本函数不主动抛出异常
 */
function formatRendererExportError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  return "Failed to export image";
}

/**
 * 将已通过严格 Base64 格式与体积校验的载荷解码为字节数组，避免 Node `Buffer` 依赖。
 *
 * @param base64Payload - 合法的 Base64 字符串
 * @returns 解码后的字节数组
 * @throws {DOMException} 运行时 `atob` 拒绝非法字符时抛出
 */
function decodeStrictBase64ToBytes(
  base64Payload: string,
): Uint8Array<ArrayBuffer> {
  const binary = globalThis.atob(base64Payload);
  const arrayBuffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(arrayBuffer);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * 以魔数检测结果为主确定最终导出扩展名（仅在同属 JPEG 时保留 `.jpeg` 变体）。
 *
 * @param detectedExt - 字节魔数识别出的标准扩展名
 * @param urlHintExt - 从 URL 路径解析到的可选扩展名提示
 * @param declaredSubtype - `data:image/*` 声明的可选子类型
 * @returns 最终使用的安全扩展名
 * @throws {never} 本函数不主动抛出异常
 */
function resolveFinalWebImageExtension(
  detectedExt: string,
  urlHintExt: string | null,
  declaredSubtype?: string,
): string {
  if (detectedExt === ".jpg") {
    if (declaredSubtype === "jpeg" || urlHintExt === ".jpeg") {
      return ".jpeg";
    }
  }
  return detectedExt;
}

/**
 * 从 URL 路径提取安全扩展名与基础文件名（用于 Web 端回退下载补齐默认文件名）。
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
    const parsed = new URL(urlString, WEB_MEDIA_BASE_ORIGIN);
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
 * 经 `URL` 规范化后严格校验 Web 受管图片路由，确认同源、位于 `/api/media/images/` 下，
 * 且解码后仅为单段合法文件名（不含 `/`、`\`、`..` 与控制字符），杜绝编码穿越绕过。
 *
 * @param resolvedUrl - `resolveLocalImageSrc` 输出的相对路径
 * @returns 规范化后的安全相对路由，不合法返回 `null`
 * @throws {never} 解析或解码失败时返回 `null`，不主动抛出
 */
function normalizeManagedWebImageUrl(resolvedUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(resolvedUrl, WEB_MEDIA_BASE_ORIGIN);
  } catch {
    return null;
  }

  if (parsed.origin !== WEB_MEDIA_BASE_ORIGIN) {
    return null;
  }
  if (!parsed.pathname.startsWith(WEB_MEDIA_IMAGE_PREFIX)) {
    return null;
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    return null;
  }

  const rawRemainder = parsed.pathname.slice(WEB_MEDIA_IMAGE_PREFIX.length);
  if (rawRemainder.length === 0 || rawRemainder.includes("/")) {
    return null;
  }

  let decodedFileName: string;
  try {
    decodedFileName = decodeURIComponent(rawRemainder);
  } catch {
    return null;
  }

  if (
    decodedFileName.length === 0 ||
    decodedFileName === "." ||
    decodedFileName === ".." ||
    decodedFileName.includes("..") ||
    decodedFileName.includes("/") ||
    decodedFileName.includes("\\") ||
    CONTROL_CHAR_PATTERN.test(decodedFileName)
  ) {
    return null;
  }

  return `${WEB_MEDIA_IMAGE_PREFIX}${encodeURIComponent(decodedFileName)}`;
}

/**
 * 读取 Blob 头部魔数字节切片用于验证真实图片格式。
 *
 * @param blob - 远端或受管路由返回的响应 Blob
 * @returns 头部字节数组
 * @throws {Error} 浏览器读取 Blob 缓冲失败时向上抛出
 */
async function readBlobHeaderBytes(blob: Blob): Promise<Uint8Array> {
  const headerSlice = blob.slice(0, IMAGE_MAGIC_HEADER_BYTES);
  if (typeof headerSlice.arrayBuffer === "function") {
    const arrayBuffer = await headerSlice.arrayBuffer();
    return new Uint8Array(arrayBuffer);
  }
  if (typeof FileReader !== "undefined") {
    const arrayBuffer = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(reader.result);
          return;
        }
        reject(new Error("Failed to read image header bytes"));
      };
      reader.onerror = () => {
        reject(new Error("Failed to read image header bytes"));
      };
      reader.readAsArrayBuffer(headerSlice);
    });
    return new Uint8Array(arrayBuffer);
  }
  throw new Error("Unable to read image header bytes");
}

/**
 * 触发浏览器原生下载并在 `finally` 中及时移除临时节点与释放 Object URL。
 *
 * @param href - 下载链接（`blob:` URL）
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
 * 在 Web 运行时处理 `data:image/*;base64,...` 导出：
 * 严格校验 Base64 格式、解码后体积上限（`MEDIA_SAVE_MAX_BYTES`）与真实魔数，
 * 校验通过后用解码字节构造 Blob 触发下载并及时释放 Object URL。
 *
 * @param dataUrl - `data:` 图片 URL 字符串
 * @param suggestedName - 可选建议文件名
 * @returns 结构化导出结果
 * @throws {never} 所有失败均收敛为 `{ canceled: false, error }`
 */
function exportDataUrlInWebRuntime(
  dataUrl: string,
  suggestedName?: string,
): ExportImageResult {
  const parsed = parseStrictDataImageUrl(dataUrl);
  if (!parsed) {
    return {
      canceled: false,
      error: "Unsupported or malformed image data URL",
    };
  }
  if (parsed.decodedLength <= 0) {
    return { canceled: false, error: "Image data URL is empty" };
  }
  if (parsed.decodedLength > MEDIA_SAVE_MAX_BYTES) {
    return {
      canceled: false,
      error: "Image exceeds maximum export size limit",
    };
  }

  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = decodeStrictBase64ToBytes(parsed.base64Payload);
  } catch {
    return {
      canceled: false,
      error: "Unsupported or malformed image data URL",
    };
  }

  if (bytes.byteLength === 0 || bytes.byteLength > MEDIA_SAVE_MAX_BYTES) {
    return {
      canceled: false,
      error: "Image exceeds maximum export size limit",
    };
  }

  const detectedExt = detectImageBytesExtension(bytes);
  if (!detectedExt) {
    return {
      canceled: false,
      error: "Decoded data URL is not a valid supported image",
    };
  }

  const finalExt = resolveFinalWebImageExtension(
    detectedExt,
    null,
    parsed.declaredSubtype,
  );
  const verifiedMime =
    getImageMimeFromExtension(detectedExt) ?? "application/octet-stream";
  const fileName = sanitizeImageExportFileName(suggestedName, finalExt);
  const blob = new Blob([bytes], { type: verifiedMime });

  try {
    const createdObjectUrl = URL.createObjectURL(blob);
    triggerBrowserAnchorDownload(createdObjectUrl, fileName, createdObjectUrl);
    return { canceled: false, filePath: fileName };
  } catch (error) {
    return { canceled: false, error: formatRendererExportError(error) };
  }
}

/**
 * 校验并执行 Web 端（无 Electron 导出 IPC 时）的单张图片原图下载。
 * 仅允许受控的单段 `/api/media/images/<file>`、`http(s)://` 与经魔数校验的 `data:image/*;base64,...`。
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

  if (/^data:/i.test(trimmed)) {
    return exportDataUrlInWebRuntime(trimmed, suggestedName);
  }

  if (
    UNSAFE_SCHEME_PATTERN.test(trimmed) &&
    !REMOTE_HTTP_SCHEME_PATTERN.test(trimmed) &&
    !trimmed.startsWith("local-image://")
  ) {
    return { canceled: false, error: "Unsupported image source" };
  }

  const resolvedUrl = resolveLocalImageSrc(trimmed);
  let fetchTargetUrl: string;
  if (REMOTE_HTTP_SCHEME_PATTERN.test(resolvedUrl)) {
    try {
      const parsedRemote = new URL(resolvedUrl);
      if (
        parsedRemote.protocol !== "http:" &&
        parsedRemote.protocol !== "https:"
      ) {
        return { canceled: false, error: "Unsupported image source" };
      }
      fetchTargetUrl = parsedRemote.toString();
    } catch {
      return { canceled: false, error: "Unsupported image source" };
    }
  } else {
    const normalizedManagedUrl = normalizeManagedWebImageUrl(resolvedUrl);
    if (!normalizedManagedUrl) {
      return { canceled: false, error: "Unsupported image source" };
    }
    fetchTargetUrl = normalizedManagedUrl;
  }

  try {
    const response = await fetch(fetchTargetUrl);
    if (!response.ok) {
      return {
        canceled: false,
        error: `Failed to fetch image: HTTP ${response.status}`,
      };
    }

    const contentLengthHeader = response.headers?.get?.("content-length");
    if (
      typeof contentLengthHeader === "string" &&
      contentLengthHeader.trim().length > 0
    ) {
      const declaredLength = Number.parseInt(contentLengthHeader.trim(), 10);
      if (
        Number.isFinite(declaredLength) &&
        declaredLength > MEDIA_SAVE_MAX_BYTES
      ) {
        return {
          canceled: false,
          error: "Image exceeds maximum export size limit",
        };
      }
    }

    const blob = await response.blob();
    if (blob.size === 0) {
      return { canceled: false, error: "Image content is empty" };
    }
    if (blob.size > MEDIA_SAVE_MAX_BYTES) {
      return {
        canceled: false,
        error: "Image exceeds maximum export size limit",
      };
    }
    if (blob.type && !blob.type.toLowerCase().startsWith("image/")) {
      return { canceled: false, error: "Remote resource is not an image" };
    }

    const headerBytes = await readBlobHeaderBytes(blob);
    const detectedExt = detectImageBytesExtension(headerBytes);
    if (!detectedExt) {
      return {
        canceled: false,
        error: "Remote resource is not a valid supported image",
      };
    }

    const urlHints = parseUrlFileHints(fetchTargetUrl);
    const finalExt = resolveFinalWebImageExtension(
      detectedExt,
      urlHints.extension,
    );
    const fileName = sanitizeImageExportFileName(
      suggestedName,
      finalExt,
      urlHints.baseName,
    );

    const createdObjectUrl = URL.createObjectURL(blob);
    triggerBrowserAnchorDownload(createdObjectUrl, fileName, createdObjectUrl);
    return { canceled: false, filePath: fileName };
  } catch (error) {
    return { canceled: false, error: formatRendererExportError(error) };
  }
}

/**
 * 渲染进程通用单张原图导出入口（供 Prompt 预览弹窗、参考图列表与详情页复用）：
 * - Desktop Electron 环境优先经 `window.api.image.export`（或 `window.electron.exportImage`）走主进程安全原图另存；
 * - Web 运行时或无原生 IPC 时自动回退为受控浏览器 Blob 下载，保留真实扩展名与净化文件名并及时释放 Object URL。
 *
 * @param request - 图片来源与可选建议文件名
 * @returns 结构化导出结果（用户取消时 `canceled: true`）
 * @throws {never} 所有可预期失败与桥接 reject 均收敛在 `ExportImageResult.error` 中返回
 */
export async function exportPromptImage(
  request: ExportImageRequest,
): Promise<ExportImageResult> {
  if (typeof window !== "undefined") {
    const apiExport = window.api?.image?.export;
    if (typeof apiExport === "function") {
      try {
        return await apiExport(request.source, request.suggestedName);
      } catch (error) {
        return {
          canceled: false,
          error: formatRendererExportError(error),
        };
      }
    }

    const electronExport = window.electron?.exportImage;
    if (typeof electronExport === "function") {
      try {
        return await electronExport(request.source, request.suggestedName);
      } catch (error) {
        return {
          canceled: false,
          error: formatRendererExportError(error),
        };
      }
    }
  }

  return exportPromptImageInWebRuntime(request.source, request.suggestedName);
}
