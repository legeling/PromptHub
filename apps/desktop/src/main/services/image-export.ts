import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, dialog } from "electron";
import type {
  IpcMainInvokeEvent,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from "electron";
import { MEDIA_SAVE_MAX_BYTES } from "@prompthub/shared/constants";
import type { ExportImageResult } from "@prompthub/shared/types/image-export";
import {
  normalizeImageExportExtension,
  sanitizeImageExportFileName,
} from "@prompthub/shared/utils/image-export-filename";
import {
  detectImageBytesExtension,
  parseStrictDataImageUrl,
} from "@prompthub/shared/utils/image-magic";
import { resolveLocalMediaProtocolPath } from "../local-media-protocol";
import * as runtimePaths from "../runtime-paths";
import {
  downloadRemoteImage,
  type RemoteImageDownload,
} from "./remote-image-download";

const REMOTE_HTTP_SCHEME_PATTERN = /^https?:\/\//i;
const LOCAL_IMAGE_PREFIX = "local-image://";
const LOCAL_GENERATION_IMAGE_PREFIX = "local-generation-image://";
const ANY_URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[a-zA-Z]:[\\/]/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const UNSAFE_BARE_FILENAME_CHARS_PATTERN = /[/\\:\u0000-\u001F\u007F]/u;
const SUPPORTED_LOCAL_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
]);

const EXPORT_FILE_MODE = 0o644;
const SAFE_REMOTE_ERROR_MESSAGE_PATTERN =
  /^(?:Invalid or blocked URL|Invalid redirect URL|Too many redirects while downloading image|Failed to fetch image: HTTP \d{3}|Remote resource is not an image|Remote image exceeds size limit|Remote image request timed out|Access to local network addresses is not allowed|Access to internal network addresses is not allowed|Failed to resolve remote host)$/;

const FILESYSTEM_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  EACCES: "Permission denied while saving image",
  EPERM: "Permission denied while saving image",
  EROFS: "Destination directory is read-only",
  ENOSPC: "Not enough disk space to save image",
  EDQUOT: "Not enough disk space to save image",
  ENOENT: "Destination directory is unavailable",
  ENOTDIR: "Destination directory is unavailable",
  EISDIR: "Refusing to overwrite symlink or directory destination",
  EXDEV: "Unable to finalize exported image file",
  ENAMETOOLONG: "Destination file name is too long",
  EIO: "Failed to write exported image file",
  EBUSY: "Failed to write exported image file",
  EEXIST: "Failed to write exported image file",
};

/** 可安全直接向渲染进程展示的固定业务/安全校验异常。 */
class ImageExportValidationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ImageExportValidationError";
  }
}

/** 解析完成且已通过魔数校验的无损图片导出载荷。 */
export interface ResolvedImageExportPayload {
  /** 原始图片字节（严禁二次转码）。 */
  buffer: Buffer;
  /** 经字节魔数验证的真实扩展名（如 `.png` / `.jpg` / `.jpeg` / `.webp` / `.gif`）。 */
  extension: string;
  /** 从来源文件名或 URL 提取的可选兜底基础名。 */
  sourceBaseName?: string;
}

/** 供单测与集成测试注入隔离目录和对话框实现的依赖集合。 */
export interface ImageExportDependencies {
  getImagesDir?: () => string;
  getGeneratedImagesDir?: () => string;
  getDefaultExportDir?: () => string;
  downloadRemoteImage?: (url: string) => Promise<RemoteImageDownload>;
  showSaveDialog?: (
    ownerWindow: BrowserWindow | undefined,
    options: SaveDialogOptions,
  ) => Promise<SaveDialogReturnValue>;
  getOwnerWindow?: (
    event: IpcMainInvokeEvent | undefined,
  ) => BrowserWindow | undefined;
}

/**
 * 通过文件头魔数字节检测真实图片格式扩展名，防止伪造扩展名或非图片字节混入。
 *
 * @param buffer - 待校验的图片原始字节
 * @returns 检测到的标准扩展名（`.png` / `.jpg` / `.webp` / `.gif`），非受支持图片返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function detectImageBufferExtension(buffer: Buffer): string | null {
  return detectImageBytesExtension(buffer);
}

/**
 * 结合真实魔数扩展名与源路径扩展名决定导出扩展名（仅在两者同属 JPEG 时保留 `.jpeg`）。
 *
 * @param detectedExt - 字节魔数检测出的扩展名
 * @param sourcePathHint - 来源路径或文件名
 * @returns 最终使用的安全扩展名
 * @throws {never} 本函数不主动抛出异常
 */
function resolveFinalImageExtension(
  detectedExt: string,
  sourcePathHint?: string,
): string {
  if (detectedExt === ".jpg" && typeof sourcePathHint === "string") {
    const sourceExt = path.extname(sourcePathHint).toLowerCase();
    if (sourceExt === ".jpeg") {
      return ".jpeg";
    }
  }
  return detectedExt;
}

/**
 * 校验裸文件名属于单层合法图片文件名并位于 `baseDir` 内，拒绝目录穿越与控制字符。
 *
 * @param fileName - 裸图片文件名
 * @param baseDir - 允许的本地图片根目录
 * @returns 解析后的绝对路径
 * @throws {Error} 命中非法路径、穿越或不支持的扩展名时抛出错误
 */
function validateBareImageFileName(fileName: string, baseDir: string): string {
  if (
    fileName.length === 0 ||
    fileName === "." ||
    fileName === ".." ||
    fileName.includes("..") ||
    UNSAFE_BARE_FILENAME_CHARS_PATTERN.test(fileName)
  ) {
    throw new ImageExportValidationError(
      "Invalid image filename: path traversal detected",
    );
  }
  const extension = path.extname(fileName).toLowerCase();
  if (!SUPPORTED_LOCAL_IMAGE_EXTENSIONS.has(extension)) {
    throw new ImageExportValidationError("Unsupported image file extension");
  }
  const resolvedBase = path.resolve(baseDir);
  const fullPath = path.resolve(resolvedBase, fileName);
  const relative = path.relative(resolvedBase, fullPath);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new ImageExportValidationError(
      "Invalid image filename: path traversal detected",
    );
  }
  return fullPath;
}

/**
 * 在严格边界内读取本地受管图片原字节：
 * 校验目标非符号链接且为普通文件、经 `realpath` 确认真实路径完全落在 `baseDir` 内、
 * 并在读取前校验体积上限与读取后校验真实图片魔数。
 *
 * @param targetPath - 待读取的候选文件路径
 * @param baseDir - 允许的根目录
 * @returns 原图字节与真实检测扩展名
 * @throws {Error} 路径逃逸、符号链接、非普通文件、文件缺失、超限或非图片字节时抛出错误
 */
async function readContainedLocalImageFile(
  targetPath: string,
  baseDir: string,
): Promise<ResolvedImageExportPayload> {
  let realBaseDir: string;
  try {
    realBaseDir = await fs.realpath(baseDir);
  } catch (error) {
    throw new ImageExportValidationError(
      "Image storage directory is unavailable",
      { cause: error },
    );
  }

  let linkStat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    linkStat = await fs.lstat(targetPath);
  } catch (error) {
    throw new ImageExportValidationError("Source image file does not exist", {
      cause: error,
    });
  }

  if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
    throw new ImageExportValidationError(
      "Refusing to export symlink or non-regular image file",
    );
  }

  let realTargetPath: string;
  try {
    realTargetPath = await fs.realpath(targetPath);
  } catch (error) {
    throw new ImageExportValidationError("Unable to resolve source image path", {
      cause: error,
    });
  }

  const relativeToBase = path.relative(realBaseDir, realTargetPath);
  if (
    relativeToBase === "" ||
    relativeToBase.startsWith("..") ||
    path.isAbsolute(relativeToBase)
  ) {
    throw new ImageExportValidationError(
      "Blocked image export outside managed media directory",
    );
  }

  if (linkStat.size <= 0) {
    throw new ImageExportValidationError("Image file is empty");
  }
  if (linkStat.size > MEDIA_SAVE_MAX_BYTES) {
    throw new ImageExportValidationError(
      "Image exceeds maximum export size limit",
    );
  }

  const buffer = await fs.readFile(realTargetPath);
  if (buffer.byteLength === 0) {
    throw new ImageExportValidationError("Image file is empty");
  }
  if (buffer.byteLength > MEDIA_SAVE_MAX_BYTES) {
    throw new ImageExportValidationError(
      "Image exceeds maximum export size limit",
    );
  }

  const detectedExt = detectImageBytesExtension(buffer);
  if (!detectedExt) {
    throw new ImageExportValidationError(
      "Source file is not a valid supported image",
    );
  }

  const sourceBaseName = path.basename(
    realTargetPath,
    path.extname(realTargetPath),
  );
  return {
    buffer,
    extension: resolveFinalImageExtension(detectedExt, realTargetPath),
    sourceBaseName,
  };
}

/**
 * 解析并校验 `data:image/*;base64,...` 图片载荷。
 *
 * @param source - Data URL 字符串
 * @returns 解码后的原图字节与魔数检测扩展名
 * @throws {Error} 格式非法、超限或非有效图片字节时抛出错误
 */
function resolveDataUrlImagePayload(source: string): ResolvedImageExportPayload {
  const parsed = parseStrictDataImageUrl(source);
  if (!parsed) {
    throw new ImageExportValidationError(
      "Unsupported or malformed image data URL",
    );
  }
  if (parsed.decodedLength <= 0) {
    throw new ImageExportValidationError("Image data URL is empty");
  }
  if (parsed.decodedLength > MEDIA_SAVE_MAX_BYTES) {
    throw new ImageExportValidationError(
      "Image exceeds maximum export size limit",
    );
  }

  const buffer = Buffer.from(parsed.base64Payload, "base64");
  if (buffer.byteLength === 0 || buffer.byteLength > MEDIA_SAVE_MAX_BYTES) {
    throw new ImageExportValidationError(
      "Image exceeds maximum export size limit",
    );
  }

  const detectedExt = detectImageBytesExtension(buffer);
  if (!detectedExt) {
    throw new ImageExportValidationError(
      "Decoded data URL is not a valid supported image",
    );
  }

  let finalExt = detectedExt;
  if (detectedExt === ".jpg" && parsed.declaredSubtype === "jpeg") {
    finalExt = ".jpeg";
  }
  return {
    buffer,
    extension: finalExt,
  };
}

/**
 * 解析 4 类受支持的 Prompt 图片来源并返回经安全校验的无损原图字节与真实扩展名。
 * 严格拒绝 `file://`、绝对路径、目录穿越、符号链接逃逸、私网 SSRF 与非图片内容。
 *
 * @param source - 图片来源字符串
 * @param deps - 可选依赖注入（用于隔离测试）
 * @returns 无损原图载荷
 * @throws {Error} 来源非法、被安全边界拦截或读取失败时抛出错误
 */
export async function resolveImageExportPayload(
  source: unknown,
  deps: ImageExportDependencies = {},
): Promise<ResolvedImageExportPayload> {
  if (typeof source !== "string") {
    throw new ImageExportValidationError("Invalid image source");
  }
  if (CONTROL_CHAR_PATTERN.test(source)) {
    throw new ImageExportValidationError(
      "Invalid image source: control characters are not allowed",
    );
  }
  const trimmed = source.trim();
  if (trimmed.length === 0) {
    throw new ImageExportValidationError("Image source cannot be empty");
  }

  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(trimmed)
  ) {
    throw new ImageExportValidationError(
      "Direct filesystem paths are not allowed for image export",
    );
  }

  if (/^data:/i.test(trimmed)) {
    return resolveDataUrlImagePayload(trimmed);
  }

  if (REMOTE_HTTP_SCHEME_PATTERN.test(trimmed)) {
    const downloader = deps.downloadRemoteImage ?? downloadRemoteImage;
    const downloaded = await downloader(trimmed);
    if (downloaded.buffer.byteLength === 0) {
      throw new ImageExportValidationError("Downloaded image is empty");
    }
    if (downloaded.buffer.byteLength > MEDIA_SAVE_MAX_BYTES) {
      throw new ImageExportValidationError(
        "Image exceeds maximum export size limit",
      );
    }
    const detectedExt = detectImageBytesExtension(downloaded.buffer);
    if (!detectedExt) {
      throw new ImageExportValidationError(
        "Remote resource is not a valid supported image",
      );
    }
    let sourceBaseName: string | undefined;
    let urlPathname: string | undefined;
    try {
      urlPathname = new URL(downloaded.finalUrl).pathname;
      const decodedBase = decodeURIComponent(
        path.basename(urlPathname, path.extname(urlPathname)),
      );
      if (decodedBase.length > 0) {
        sourceBaseName = decodedBase;
      }
    } catch {
      sourceBaseName = undefined;
    }
    return {
      buffer: downloaded.buffer,
      extension: resolveFinalImageExtension(detectedExt, urlPathname),
      sourceBaseName,
    };
  }

  if (trimmed.startsWith(LOCAL_GENERATION_IMAGE_PREFIX)) {
    const getGenDir =
      deps.getGeneratedImagesDir ?? runtimePaths.getGeneratedImagesDir;
    if (typeof getGenDir !== "function") {
      throw new ImageExportValidationError(
        "Generation image directory resolver is unavailable",
      );
    }
    const generatedDir = getGenDir();
    const mediaPath = resolveLocalMediaProtocolPath(
      trimmed,
      "local-generation-image",
      generatedDir,
    );
    if (!mediaPath) {
      throw new ImageExportValidationError(
        "Invalid or blocked generation image path",
      );
    }
    return readContainedLocalImageFile(mediaPath, generatedDir);
  }

  const getImgDir = deps.getImagesDir ?? runtimePaths.getImagesDir;
  const imagesDir = getImgDir();

  if (trimmed.startsWith(LOCAL_IMAGE_PREFIX)) {
    const mediaPath = resolveLocalMediaProtocolPath(
      trimmed,
      "local-image",
      imagesDir,
    );
    if (!mediaPath) {
      throw new ImageExportValidationError(
        "Invalid or blocked local image path",
      );
    }
    return readContainedLocalImageFile(mediaPath, imagesDir);
  }

  if (ANY_URI_SCHEME_PATTERN.test(trimmed)) {
    throw new ImageExportValidationError("Unsupported image source protocol");
  }

  const mediaPath = validateBareImageFileName(trimmed, imagesDir);
  return readContainedLocalImageFile(mediaPath, imagesDir);
}

/**
 * 依据原图真实扩展名构造系统另存为对话框的文件类型过滤项。
 *
 * @param extension - 规范化后的图片扩展名
 * @returns Electron `SaveDialogOptions["filters"]`
 * @throws {never} 本函数不主动抛出异常
 */
function buildSaveDialogFilters(
  extension: string,
): NonNullable<SaveDialogOptions["filters"]> {
  const normalized = normalizeImageExportExtension(extension) ?? ".png";
  let primaryFilter: { name: string; extensions: string[] } = {
    name: "PNG Image",
    extensions: ["png"],
  };
  if (normalized === ".jpg" || normalized === ".jpeg") {
    primaryFilter = {
      name: "JPEG Image",
      extensions: ["jpg", "jpeg"],
    };
  } else if (normalized === ".webp") {
    primaryFilter = {
      name: "WebP Image",
      extensions: ["webp"],
    };
  } else if (normalized === ".gif") {
    primaryFilter = {
      name: "GIF Image",
      extensions: ["gif"],
    };
  }

  return [
    primaryFilter,
    {
      name: "Images",
      extensions: ["png", "jpg", "jpeg", "webp", "gif"],
    },
  ];
}

/**
 * 解析系统默认图片导出目录（优先 Downloads，依次回退 Pictures 与用户主目录）。
 *
 * @returns 存在的默认目录路径
 * @throws {never} 内部捕获 Electron `app.getPath` 异常并回退
 */
function resolveDefaultExportDir(): string {
  for (const key of ["downloads", "pictures"] as const) {
    try {
      const candidate = app.getPath(key);
      if (typeof candidate === "string" && candidate.length > 0) {
        return candidate;
      }
    } catch {
      // Continue trying fallback directories when Electron app path is unavailable.
    }
  }
  return os.homedir();
}

/**
 * 将图片字节原子落盘到目标路径：拒绝覆盖符号链接或目录，先独占写入同目录临时文件再 `rename`，
 * 任一步失败时立即清理临时文件，防止残留损坏半文件。
 *
 * @param destinationPath - 用户在保存对话框选定的目标路径
 * @param buffer - 无损原图字节
 * @returns 无返回值
 * @throws {Error} 目标为符号链接/目录、权限不足或磁盘写入失败时抛出错误
 */
async function writeBufferAtomically(
  destinationPath: string,
  buffer: Buffer,
): Promise<void> {
  const resolvedDest = path.resolve(destinationPath);
  let targetFileMode = EXPORT_FILE_MODE;
  let shouldPreserveExistingMode = false;
  try {
    const existingStat = await fs.lstat(resolvedDest);
    if (existingStat.isSymbolicLink() || existingStat.isDirectory()) {
      throw new ImageExportValidationError(
        "Refusing to overwrite symlink or directory destination",
      );
    }
    if (!existingStat.isFile()) {
      throw new ImageExportValidationError(
        "Refusing to overwrite non-regular destination",
      );
    }
    targetFileMode = existingStat.mode & 0o777;
    shouldPreserveExistingMode = true;
  } catch (error) {
    let code = "";
    if (typeof error === "object" && error !== null && "code" in error) {
      code = String((error as { code?: unknown }).code);
    }
    if (code !== "ENOENT") {
      throw error;
    }
  }

  const destDir = path.dirname(resolvedDest);
  const tempPath = path.join(
    destDir,
    `.prompthub-export-${crypto.randomUUID()}.tmp`,
  );
  try {
    await fs.writeFile(tempPath, buffer, {
      flag: "wx",
      mode: targetFileMode,
    });
    if (shouldPreserveExistingMode && process.platform !== "win32") {
      await fs.chmod(tempPath, targetFileMode);
    }
    await fs.rename(tempPath, resolvedDest);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

/**
 * 提取系统异常对象上的标准错误码（如 `EACCES` / `ENOSPC`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 字符串错误码或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function readErrnoCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return null;
  }
  const rawCode = (error as { code?: unknown }).code;
  if (typeof rawCode === "string" && rawCode.length > 0) {
    return rawCode;
  }
  return null;
}

/**
 * 对主进程导出错误做脱敏收口：
 * 仅透出固定可控的业务校验文案与受控外链错误，底层文件系统/IO 异常统一映射为简洁固定文案，
 * 严禁向渲染进程暴露本机绝对路径、沙箱目录或 `.prompthub-export-*.tmp` 临时文件名。
 *
 * @param error - 捕获到的异常对象
 * @returns 简洁安全的脱敏错误文案
 * @throws {never} 本函数不主动抛出异常
 */
function formatExportErrorMessage(error: unknown): string {
  if (error instanceof ImageExportValidationError) {
    return error.message;
  }
  const errnoCode = readErrnoCode(error);
  if (errnoCode) {
    if (errnoCode in FILESYSTEM_ERROR_MESSAGES) {
      return FILESYSTEM_ERROR_MESSAGES[errnoCode];
    }
    return "Failed to export image";
  }
  if (error instanceof Error) {
    const trimmedMessage = error.message.trim();
    if (SAFE_REMOTE_ERROR_MESSAGE_PATTERN.test(trimmedMessage)) {
      return trimmedMessage;
    }
  }
  return "Failed to export image";
}

/**
 * 主进程单张原图导出入口：先完成来源安全边界校验与原图字节读取，再弹出原生另存为对话框并原子落盘。
 * 用户取消保存对话框时返回 `{ canceled: true }` 而非抛错。
 *
 * @param event - IPC 调用事件（用于将保存框附着到触发窗口）
 * @param source - 图片来源字符串
 * @param suggestedName - 可选建议文件名
 * @param deps - 可选测试依赖注入
 * @returns 结构化导出结果
 * @throws {never} 校验与写入异常均收敛为 `{ canceled: false, error }` 结构化返回
 */
export async function exportImageWithDialog(
  event: IpcMainInvokeEvent | undefined,
  source: string,
  suggestedName?: string,
  deps: ImageExportDependencies = {},
): Promise<ExportImageResult> {
  try {
    const payload = await resolveImageExportPayload(source, deps);
    const defaultFileName = sanitizeImageExportFileName(
      suggestedName,
      payload.extension,
      payload.sourceBaseName,
    );
    let defaultDir = resolveDefaultExportDir();
    if (deps.getDefaultExportDir) {
      defaultDir = deps.getDefaultExportDir();
    }
    const dialogOptions: SaveDialogOptions = {
      defaultPath: path.join(defaultDir, defaultFileName),
      filters: buildSaveDialogFilters(payload.extension),
    };

    let ownerWindow: BrowserWindow | undefined;
    if (deps.getOwnerWindow) {
      ownerWindow = deps.getOwnerWindow(event);
    } else if (event?.sender) {
      ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    }

    let saveResult: SaveDialogReturnValue;
    if (deps.showSaveDialog) {
      saveResult = await deps.showSaveDialog(ownerWindow, dialogOptions);
    } else if (ownerWindow) {
      saveResult = await dialog.showSaveDialog(ownerWindow, dialogOptions);
    } else {
      saveResult = await dialog.showSaveDialog(dialogOptions);
    }

    if (saveResult.canceled || !saveResult.filePath) {
      return { canceled: true };
    }

    await writeBufferAtomically(saveResult.filePath, payload.buffer);
    return {
      canceled: false,
      filePath: saveResult.filePath,
    };
  } catch (error) {
    return {
      canceled: false,
      error: formatExportErrorMessage(error),
    };
  }
}
