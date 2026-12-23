import { app, BrowserWindow, ipcMain, dialog, shell } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent, OpenDialogOptions } from "electron";
import * as http from "http";
import * as https from "https";
import path from "path";
import fs from "fs/promises";
import { v4 as uuidv4 } from "uuid";
import {
  IPC_CHANNELS,
  // Limits live in @prompthub/shared/constants (media-limits) so the renderer
  // hint copy cannot drift from what the main process actually enforces.
  // 限制值收敛到 shared：提示文案与强制值不可能漂移。
  IMAGE_DOWNLOAD_TIMEOUT_MS,
  IMAGE_DOWNLOAD_MAX_BYTES,
  IMAGE_DOWNLOAD_MAX_REDIRECTS,
  MEDIA_SAVE_MAX_BYTES,
} from "@prompthub/shared/constants";
import {
  resolvePublicAddress,
  isBlockedHostname,
} from "../services/skill-installer-remote";
import { getHttpRequestAgent } from "../services/network-proxy";
import { exportImageWithDialog } from "../services/image-export";
import {
  ImageDragStaging,
  startManagedImageDrag,
} from "../services/image-drag-out";
import { getImagesDir, getVideosDir } from "../runtime-paths";

// 长度与填充位另行校验，避免重复分组在大图上耗尽正则栈。
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/u;
const DRAG_DATA_PREFIX = /^data:image\/(?:png|jpe?g|gif|webp);base64,/iu;
const DRAG_REMOTE_PREFIX = /^https:\/\//iu;
const DRAG_REMOTE_PROTOCOL = "https:";
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".avi", ".mkv"]);

let lastSelectedImagePaths = new Set<string>();
let lastSelectedVideoPaths = new Set<string>();

/**
 * Validate external URL to prevent SSRF attacks.
 * Uses DNS resolution to block private/internal IP addresses,
 * covering DNS rebinding, octal/hex/decimal IP, and IPv6-mapped IPv4.
 */
async function isValidExternalUrl(url: string): Promise<boolean> {
  try {
    const parsed = new URL(url);

    // Only allow http/https protocols
    if (!["http:", "https:"].includes(parsed.protocol)) {
      return false;
    }

    const host = parsed.hostname.toLowerCase();

    // Block obvious localhost aliases before DNS resolution
    if (isBlockedHostname(host)) {
      return false;
    }

    // Resolve hostname and verify all addresses are public
    await resolvePublicAddress(host);
    return true;
  } catch {
    return false;
  }
}

function getRequestModule(protocol: string): typeof http | typeof https {
  return protocol === "https:" ? https : http;
}

function getSingleHeaderValue(
  header: string | string[] | undefined,
): string | undefined {
  return Array.isArray(header) ? header[0] : header;
}

function inferImageExtension(url: string, contentType?: string): string | null {
  const fromUrl = path.extname(new URL(url).pathname).toLowerCase();
  if (IMAGE_EXTENSIONS.has(fromUrl)) {
    return fromUrl;
  }

  switch ((contentType || "").split(";")[0].trim().toLowerCase()) {
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    default:
      return null;
  }
}

function detectImageBufferExtension(buffer: Buffer): string | null {
  if (buffer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    return ".png";
  }
  if (
    buffer.length >= 3 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return ".jpg";
  }
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return ".webp";
  }
  if (
    buffer.subarray(0, 6).toString("ascii") === "GIF87a" ||
    buffer.subarray(0, 6).toString("ascii") === "GIF89a"
  ) {
    return ".gif";
  }
  return null;
}

/**
 * 所有跳转都重新校验公网地址并固定请求目标；自动暂存仅允许 HTTPS，不能降级到明文。
 * @throws {Error} 协议、地址、响应类型、大小或跳转次数不符合约束，或请求失败。
 */
async function downloadImageBuffer(
  targetUrl: string,
  redirectCount = 0,
  httpsOnly = false,
  baseUrl?: URL,
): Promise<{ buffer: Buffer; finalUrl: string; contentType?: string }> {
  if (redirectCount > IMAGE_DOWNLOAD_MAX_REDIRECTS) {
    throw new Error("Too many redirects while downloading image");
  }

  const parsedUrl = new URL(targetUrl, baseUrl);
  if (
    httpsOnly &&
    (parsedUrl.protocol !== DRAG_REMOTE_PROTOCOL ||
      parsedUrl.username ||
      parsedUrl.password)
  ) {
    throw new Error("Invalid staging URL");
  }

  if (
    !(["http:", "https:"] as const).includes(
      parsedUrl.protocol as "http:" | "https:",
    )
  ) {
    throw new Error("Invalid or blocked URL");
  }

  if (isBlockedHostname(parsedUrl.hostname.toLowerCase())) {
    throw new Error("Invalid or blocked URL");
  }

  const resolvedAddress = await resolvePublicAddress(parsedUrl.hostname);
  const requestModule = getRequestModule(parsedUrl.protocol);
  const agent = getHttpRequestAgent(parsedUrl);

  return new Promise((resolve, reject) => {
    const request = requestModule.request(
      {
        protocol: parsedUrl.protocol,
        hostname: resolvedAddress.address,
        family: resolvedAddress.family,
        servername: parsedUrl.hostname,
        port: parsedUrl.port
          ? Number(parsedUrl.port)
          : parsedUrl.protocol === "https:"
            ? 443
            : 80,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: "GET",
        headers: {
          Host: parsedUrl.host,
          "User-Agent": "PromptHub/image-download",
          Accept: "image/*",
        },
        agent,
        timeout: IMAGE_DOWNLOAD_TIMEOUT_MS,
      },
      (response) => {
        const statusCode = response.statusCode ?? 0;
        const location = getSingleHeaderValue(response.headers.location);

        if (statusCode >= 300 && statusCode < 400 && location) {
          response.resume();
          void downloadImageBuffer(
            location,
            redirectCount + 1,
            httpsOnly,
            parsedUrl,
          )
            .then(resolve)
            .catch(reject);
          return;
        }

        if (statusCode !== 200) {
          response.resume();
          reject(new Error(`Failed to fetch image: HTTP ${statusCode}`));
          return;
        }

        const contentType = getSingleHeaderValue(
          response.headers["content-type"],
        );
        if (contentType && !contentType.toLowerCase().startsWith("image/")) {
          response.resume();
          reject(new Error("Remote resource is not an image"));
          return;
        }

        const contentLengthHeader = getSingleHeaderValue(
          response.headers["content-length"],
        );
        const contentLength = Number.parseInt(contentLengthHeader ?? "", 10);
        if (
          Number.isFinite(contentLength) &&
          contentLength > IMAGE_DOWNLOAD_MAX_BYTES
        ) {
          response.resume();
          reject(new Error("Remote image exceeds size limit"));
          return;
        }

        let receivedBytes = 0;
        const chunks: Buffer[] = [];

        response.on("data", (chunk: Buffer) => {
          receivedBytes += chunk.length;
          if (receivedBytes > IMAGE_DOWNLOAD_MAX_BYTES) {
            response.destroy(new Error("Remote image exceeds size limit"));
            return;
          }
          chunks.push(chunk);
        });

        response.on("end", () => {
          resolve({
            buffer: Buffer.concat(chunks),
            finalUrl: parsedUrl.toString(),
            contentType,
          });
        });

        response.on("error", (error) => reject(error));
      },
    );

    request.on("timeout", () => {
      request.destroy(new Error("Remote image request timed out"));
    });
    request.on("error", (error) => reject(error));
    request.end();
  });
}

function isAllowedSelectedImagePath(filePath: string): boolean {
  return lastSelectedImagePaths.has(path.resolve(filePath));
}

function isAllowedSelectedVideoPath(filePath: string): boolean {
  return lastSelectedVideoPaths.has(path.resolve(filePath));
}

/**
 * Validate filename to prevent path traversal.
 */
function validateFileName(fileName: string, baseDir: string): string {
  if (
    typeof fileName !== "string" ||
    fileName.length === 0 ||
    fileName === "." ||
    fileName === ".." ||
    fileName.includes("..") ||
    /[/\\:\u0000-\u001F\u007F]/u.test(fileName)
  ) {
    throw new Error("Invalid filename: path traversal detected");
  }

  const resolvedBase = path.resolve(baseDir);
  const fullPath = path.resolve(resolvedBase, fileName);
  const relative = path.relative(resolvedBase, fullPath);

  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new Error("Invalid filename: path traversal detected");
  }

  return fullPath;
}

function assertBufferWithinMediaLimit(buffer: Buffer | Uint8Array): void {
  if (buffer.byteLength === 0) {
    throw new Error("Media content is empty");
  }
  if (buffer.byteLength > MEDIA_SAVE_MAX_BYTES) {
    throw new Error("Media content exceeds size limit");
  }
}

function toMediaBuffer(input: unknown): Buffer {
  if (Buffer.isBuffer(input)) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return Buffer.from(input);
  }
  if (ArrayBuffer.isView(input)) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }

  throw new Error("Invalid media buffer");
}

function decodedBase64Length(payload: string): number {
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return (payload.length / 4) * 3 - padding;
}

function decodeMediaBase64(base64Data: string): Buffer {
  if (typeof base64Data !== "string") {
    throw new Error("Invalid base64 media payload");
  }

  const payload = base64Data.trim();
  if (payload.length === 0 || payload.length % 4 !== 0) {
    throw new Error("Invalid base64 media payload");
  }
  if (decodedBase64Length(payload) > MEDIA_SAVE_MAX_BYTES) {
    throw new Error("Media content exceeds size limit");
  }
  if (!BASE64_PATTERN.test(payload)) {
    throw new Error("Invalid base64 media payload");
  }

  const buffer = Buffer.from(payload, "base64");
  assertBufferWithinMediaLimit(buffer);
  return buffer;
}

/**
 * Ensure a directory exists, creating it if necessary.
 */
async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

/**
 * Check if a path exists.
 */
async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function clearMediaDirectory(
  mediaDir: string,
  label: "images" | "videos",
): Promise<boolean> {
  try {
    if (!(await pathExists(mediaDir))) {
      return true;
    }

    const files = await fs.readdir(mediaDir);
    let removedCount = 0;
    for (const file of files) {
      try {
        await fs.unlink(path.join(mediaDir, file));
        removedCount++;
      } catch (error) {
        console.warn(`Skipped ${label} entry during clear: ${file}`, error);
      }
    }

    console.log(`Cleared ${removedCount} ${label}`);
    return true;
  } catch (error) {
    console.error(`Failed to clear ${label}:`, error);
    return false;
  }
}

async function openPathWithResult(filePath: string): Promise<boolean> {
  const error = await shell.openPath(filePath);
  return !(typeof error === "string" && error.trim().length > 0);
}

function showSenderOwnedOpenDialog(
  event: Pick<IpcMainInvokeEvent, "sender"> | null | undefined,
  options: OpenDialogOptions,
) {
  const parent = event?.sender
    ? BrowserWindow.fromWebContents(event.sender)
    : null;
  return parent
    ? dialog.showOpenDialog(parent, options)
    : dialog.showOpenDialog(options);
}

/**
 * 复用下载与保存的安全限制，文件后缀只认内容，避免把外部地址或伪装的载荷直接交给系统。
 * @throws {Error} 不支持的来源、不可用的外站、超限数据或非图片字节交由暂存服务降级。
 */
async function readDragImage(source: string) {
  const prefix = DRAG_DATA_PREFIX.exec(source);
  let buffer: Buffer;
  if (prefix) {
    buffer = decodeMediaBase64(source.slice(prefix[0].length));
  } else {
    if (!DRAG_REMOTE_PREFIX.test(source) || !(await isValidExternalUrl(source))) {
      throw new Error("Invalid staging source");
    }
    const downloaded = await downloadImageBuffer(
      source,
      0,
      true,
    );
    buffer = downloaded.buffer;
  }

  const extension = detectImageBufferExtension(buffer);
  if (!extension) {
    throw new Error("Unsupported image bytes");
  }
  return { buffer, extension };
}

/**
 * 将暂存绑定到主进程，弹窗关闭后仍给系统接收方留出读取时间。
 * @throws {never} 宿主缺少退出通知或临时目录时保留已落盘图片的拖出能力。
 */
function createImageDragStaging(): ImageDragStaging | undefined {
  try {
    if (typeof app.once !== "function") {
      return undefined;
    }

    const staging = new ImageDragStaging(app.getPath("temp"));
    app.once("before-quit", () => staging.dispose());
    return staging;
  } catch {
    return undefined;
  }
}

/**
 * 大文件准备异步完成，拖出事件只同步校验来源并发起原生操作。
 * @throws {Error} 重复注册同名 IPC 时由 Electron 报错。
 */
function registerImageDragIPC(): void {
  // 仅提供请求响应的宿主不能接收同步拖出，避免在这类环境中创建无人清理的临时文件。
  if (typeof ipcMain.on !== "function") {
    return;
  }

  const staging = createImageDragStaging();
  ipcMain.handle(
    IPC_CHANNELS.IMAGE_STAGE_DRAG,
    (event: IpcMainInvokeEvent, source: unknown) => {
      if (!staging || typeof source !== "string") {
        return null;
      }
      return staging.stage(event.sender.id, () => readDragImage(source));
    },
  );

  ipcMain.on(
    IPC_CHANNELS.IMAGE_START_DRAG,
    (event: IpcMainEvent, source: unknown) => {
      startManagedImageDrag(
        event.sender,
        source,
        { staging },
      );
    },
  );
}

/**
 * 同时注册图片管理与原生拖出，避免在每次打开弹窗时重复安装退出监听。
 * @throws {Error} 重复注册同名 IPC 时由 Electron 报错。
 */
export function registerImageIPC(): void {
  registerImageDragIPC();

  // Select images
  ipcMain.handle(IPC_CHANNELS.DIALOG_SELECT_IMAGE, async (event) => {
    const result = await showSenderOwnedOpenDialog(event, {
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "Images", extensions: ["jpg", "png", "gif", "jpeg", "webp"] },
      ],
    });

    if (!result.canceled && result.filePaths.length > 0) {
      lastSelectedImagePaths = new Set(
        result.filePaths.map((filePath) => path.resolve(filePath)),
      );
      return result.filePaths;
    }
    lastSelectedImagePaths = new Set();
    return [];
  });

  // Save images to app data directory
  ipcMain.handle(
    IPC_CHANNELS.IMAGE_SAVE,
    async (_event, filePaths: string[]) => {
      const imagesDir = getImagesDir();

      await ensureDir(imagesDir);

      const savedImages: string[] = [];

      for (const filePath of filePaths) {
        try {
          const resolvedFilePath = path.resolve(filePath);
          if (!isAllowedSelectedImagePath(resolvedFilePath)) {
            throw new Error(
              "Image path was not selected through the file picker",
            );
          }

          const ext = path.extname(filePath);
          if (!IMAGE_EXTENSIONS.has(ext.toLowerCase())) {
            throw new Error("Unsupported image type");
          }
          const fileName = `${uuidv4()}${ext}`;
          const destPath = path.join(imagesDir, fileName);

          await fs.copyFile(resolvedFilePath, destPath);
          savedImages.push(fileName);
        } catch (error) {
          console.error(`Failed to save image ${filePath}:`, error);
        }
      }

      lastSelectedImagePaths = new Set();

      return savedImages;
    },
  );

  // Open image with default app
  ipcMain.handle(IPC_CHANNELS.IMAGE_OPEN, async (_event, fileName: string) => {
    const imagesDir = getImagesDir();

    try {
      const imagePath = validateFileName(fileName, imagesDir);
      return await openPathWithResult(imagePath);
    } catch (error) {
      console.error(`Failed to open image ${fileName}:`, error);
      return false;
    }
  });

  // Save image buffer
  ipcMain.handle(
    IPC_CHANNELS.IMAGE_SAVE_BUFFER,
    async (_event, bufferInput: unknown) => {
      const imagesDir = getImagesDir();

      await ensureDir(imagesDir);

      try {
        const buffer = toMediaBuffer(bufferInput);
        assertBufferWithinMediaLimit(buffer);
        const extension = detectImageBufferExtension(buffer);
        if (!extension) throw new Error("Unsupported image bytes");
        const fileName = `${uuidv4()}${extension}`;
        const destPath = path.join(imagesDir, fileName);
        await fs.writeFile(destPath, buffer);
        return fileName;
      } catch (error) {
        console.error("Failed to save image buffer:", error);
        return null;
      }
    },
  );

  // Download image (with SSRF protection via DNS resolution)
  ipcMain.handle(IPC_CHANNELS.IMAGE_DOWNLOAD, async (_event, url: string) => {
    // Validate URL to prevent SSRF (resolves DNS to block private IPs)
    if (!(await isValidExternalUrl(url))) {
      console.error(`Blocked SSRF attempt: ${url}`);
      throw new Error("Invalid or blocked URL");
    }

    const imagesDir = getImagesDir();

    await ensureDir(imagesDir);

    try {
      const { buffer, finalUrl, contentType } = await downloadImageBuffer(url);
      const ext = inferImageExtension(finalUrl, contentType);
      if (!ext) {
        throw new Error("Remote resource is not a supported image");
      }

      const fileName = `${uuidv4()}${ext}`;
      const destPath = path.join(imagesDir, fileName);

      await fs.writeFile(destPath, buffer);
      return fileName;
    } catch (error) {
      console.error(`Failed to download image ${url}:`, error);
      return null;
    }
  });

  // Get list of all local image file names
  ipcMain.handle(IPC_CHANNELS.IMAGE_LIST, async () => {
    const imagesDir = getImagesDir();

    if (!(await pathExists(imagesDir))) {
      return [];
    }

    try {
      const files = await fs.readdir(imagesDir);
      return files.filter((f) => /\.(jpg|jpeg|png|gif|webp)$/i.test(f));
    } catch (error) {
      console.error("Failed to list images:", error);
      return [];
    }
  });

  // Get image file size in bytes
  ipcMain.handle(
    IPC_CHANNELS.IMAGE_GET_SIZE,
    async (_event, fileName: string) => {
      const imagesDir = getImagesDir();
      try {
        const imagePath = validateFileName(fileName, imagesDir);
        if (!(await pathExists(imagePath))) {
          return null;
        }
        const stat = await fs.stat(imagePath);
        return stat.size;
      } catch (error) {
        console.error(`Failed to get image size ${fileName}:`, error);
        return null;
      }
    },
  );

  // Read image as Base64
  ipcMain.handle(
    IPC_CHANNELS.IMAGE_READ_BASE64,
    async (_event, fileName: string) => {
      const imagesDir = getImagesDir();

      try {
        const imagePath = validateFileName(fileName, imagesDir);
        if (!(await pathExists(imagePath))) {
          return null;
        }
        const buffer = await fs.readFile(imagePath);
        return buffer.toString("base64");
      } catch (error) {
        console.error(`Failed to read image ${fileName}:`, error);
        return null;
      }
    },
  );

  // Save image from Base64 (for sync download)
  ipcMain.handle(
    IPC_CHANNELS.IMAGE_SAVE_BASE64,
    async (_event, fileName: string, base64Data: string) => {
      const imagesDir = getImagesDir();

      await ensureDir(imagesDir);

      try {
        const destPath = validateFileName(fileName, imagesDir);
        // Skip if file already exists
        if (await pathExists(destPath)) {
          return true;
        }
        const buffer = decodeMediaBase64(base64Data);
        await fs.writeFile(destPath, buffer);
        return true;
      } catch (error) {
        console.error(`Failed to save image ${fileName}:`, error);
        return false;
      }
    },
  );

  // Check if image exists
  ipcMain.handle(
    IPC_CHANNELS.IMAGE_EXISTS,
    async (_event, fileName: string) => {
      const imagesDir = getImagesDir();
      try {
        const imagePath = validateFileName(fileName, imagesDir);
        return await pathExists(imagePath);
      } catch {
        return false;
      }
    },
  );

  // Clear all images
  ipcMain.handle(IPC_CHANNELS.IMAGE_CLEAR, async () => {
    return clearMediaDirectory(getImagesDir(), "images");
  });

  // ==================== Video Support ====================

  // Select videos
  ipcMain.handle(IPC_CHANNELS.DIALOG_SELECT_VIDEO, async (event) => {
    const result = await showSenderOwnedOpenDialog(event, {
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "Videos", extensions: ["mp4", "webm", "mov", "avi", "mkv"] },
      ],
    });

    if (!result.canceled && result.filePaths.length > 0) {
      lastSelectedVideoPaths = new Set(
        result.filePaths.map((filePath) => path.resolve(filePath)),
      );
      return result.filePaths;
    }
    lastSelectedVideoPaths = new Set();
    return [];
  });

  // Save videos to app data directory
  ipcMain.handle(
    IPC_CHANNELS.VIDEO_SAVE,
    async (_event, filePaths: string[]) => {
      const videosDir = getVideosDir();

      await ensureDir(videosDir);

      const savedVideos: string[] = [];

      for (const filePath of filePaths) {
        try {
          const resolvedFilePath = path.resolve(filePath);
          if (!isAllowedSelectedVideoPath(resolvedFilePath)) {
            throw new Error(
              "Video path was not selected through the file picker",
            );
          }

          const ext = path.extname(filePath);
          if (!VIDEO_EXTENSIONS.has(ext.toLowerCase())) {
            throw new Error("Unsupported video type");
          }
          const fileName = `${uuidv4()}${ext}`;
          const destPath = path.join(videosDir, fileName);

          await fs.copyFile(resolvedFilePath, destPath);
          savedVideos.push(fileName);
        } catch (error) {
          console.error(`Failed to save video ${filePath}:`, error);
        }
      }

      lastSelectedVideoPaths = new Set();

      return savedVideos;
    },
  );

  // Open video with default app
  ipcMain.handle(IPC_CHANNELS.VIDEO_OPEN, async (_event, fileName: string) => {
    const videosDir = getVideosDir();

    try {
      const videoPath = validateFileName(fileName, videosDir);
      return await openPathWithResult(videoPath);
    } catch (error) {
      console.error(`Failed to open video ${fileName}:`, error);
      return false;
    }
  });

  // Get list of all local video file names
  ipcMain.handle(IPC_CHANNELS.VIDEO_LIST, async () => {
    const videosDir = getVideosDir();

    if (!(await pathExists(videosDir))) {
      return [];
    }

    try {
      const files = await fs.readdir(videosDir);
      return files.filter((f) => /\.(mp4|webm|mov|avi|mkv)$/i.test(f));
    } catch (error) {
      console.error("Failed to list videos:", error);
      return [];
    }
  });

  // Get video file size in bytes
  ipcMain.handle(
    IPC_CHANNELS.VIDEO_GET_SIZE,
    async (_event, fileName: string) => {
      const videosDir = getVideosDir();
      try {
        const videoPath = validateFileName(fileName, videosDir);
        if (!(await pathExists(videoPath))) {
          return null;
        }
        const stat = await fs.stat(videoPath);
        return stat.size;
      } catch (error) {
        console.error(`Failed to get video size ${fileName}:`, error);
        return null;
      }
    },
  );

  // Read video as Base64
  ipcMain.handle(
    IPC_CHANNELS.VIDEO_READ_BASE64,
    async (_event, fileName: string) => {
      const videosDir = getVideosDir();

      try {
        const videoPath = validateFileName(fileName, videosDir);
        if (!(await pathExists(videoPath))) {
          return null;
        }
        const buffer = await fs.readFile(videoPath);
        return buffer.toString("base64");
      } catch (error) {
        console.error(`Failed to read video ${fileName}:`, error);
        return null;
      }
    },
  );

  // Save video from Base64 (for sync download)
  ipcMain.handle(
    IPC_CHANNELS.VIDEO_SAVE_BASE64,
    async (_event, fileName: string, base64Data: string) => {
      const videosDir = getVideosDir();

      await ensureDir(videosDir);

      try {
        const destPath = validateFileName(fileName, videosDir);
        // Skip if file already exists
        if (await pathExists(destPath)) {
          return true;
        }
        const buffer = decodeMediaBase64(base64Data);
        await fs.writeFile(destPath, buffer);
        return true;
      } catch (error) {
        console.error(`Failed to save video ${fileName}:`, error);
        return false;
      }
    },
  );

  // Check if video exists
  ipcMain.handle(
    IPC_CHANNELS.VIDEO_EXISTS,
    async (_event, fileName: string) => {
      const videosDir = getVideosDir();
      try {
        const videoPath = validateFileName(fileName, videosDir);
        return await pathExists(videoPath);
      } catch {
        return false;
      }
    },
  );

  // Get video file path (for local protocol)
  ipcMain.handle(
    IPC_CHANNELS.VIDEO_GET_PATH,
    async (_event, fileName: string) => {
      const videosDir = getVideosDir();
      try {
        return validateFileName(fileName, videosDir);
      } catch {
        return null;
      }
    },
  );

  // Export original image via native save dialog
  ipcMain.handle(
    IPC_CHANNELS.IMAGE_EXPORT,
    async (
      event: IpcMainInvokeEvent,
      source: string,
      suggestedName?: string,
    ) => {
      return exportImageWithDialog(event, source, suggestedName);
    },
  );

  // Clear all videos
  ipcMain.handle(IPC_CHANNELS.VIDEO_CLEAR, async () => {
    return clearMediaDirectory(getVideosDir(), "videos");
  });
}
