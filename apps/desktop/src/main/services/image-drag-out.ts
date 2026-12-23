import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { nativeImage } from "electron";
import type { NativeImage, WebContents } from "electron";

import { resolveLocalMediaProtocolPath } from "../local-media-protocol";
import * as runtimePaths from "../runtime-paths";

const LOCAL_IMAGE_SCHEME_PREFIX = "local-image://";
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/u;
const UNSAFE_FILENAME_CHAR_PATTERN = /[/\\:\u0000-\u001F\u007F]/u;
const MAX_DRAG_ICON_EDGE_PX = 96;
const GENERATION_SCHEME = "local-generation-image";
const GENERATION_PREFIX = GENERATION_SCHEME + "://";
const BATCH_IMAGE_PATTERN = /^[^/\\?#]+\/[^/\\?#]+$/u;
const ENCODED_SEPARATOR_PATTERN = /%(?:2f|5c)/iu;
const STAGING_PREFIX = "prompthub-drag-staging-";
const STAGING_DIRECTORY_PATTERN = /^prompthub-drag-staging-([1-9]\d*)$/u;
const STAGED_IMAGE_PREFIX = "drag-staged://";
const STAGING_LIMIT = 20;
const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_IMAGE_MODE = 0o600;
const CHECK_PROCESS_EXISTS = 0;
const MAX_PROCESS_ID = 0x7fffffff;

/**
 * 内置 16×16 纯色轻量 PNG 图标（Base64），用于在原图解码失败或为空时兜底，
 * 确保传给 Electron `webContents.startDrag` 的 `icon` 永不为空。
 */
export const FALLBACK_DRAG_ICON_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR42mOYsnjHf0oww6gBowaMGjBcDAAAIk3uH0+RjJoAAAAASUVORK5CYII=";

/** 允许通过原生拖拽暴露给外部应用的安全图片扩展名白名单。 */
export const ALLOWED_DRAG_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
]);

/** 拖出服务使用的最小 `nativeImage` 接口，便于单测注入。 */
export interface DragNativeImageApi {
  createFromPath: (imagePath: string) => NativeImage;
  createFromDataURL: (dataUrl: string) => NativeImage;
}

/** 拖出服务依赖注入项（默认使用主进程真实路径与 Electron `nativeImage`）。 */
export interface ImageDragOutDependencies {
  getImagesDir?: () => string;
  getGeneratedImagesDir?: () => string;
  staging?: ImageDragStaging;
  nativeImage?: DragNativeImageApi;
}

/** 仅暂存令牌要求发送窗口的身份，受管文件沿用原有调用契约。 */
export type DragStartSender = Pick<WebContents, "startDrag"> &
  Partial<Pick<WebContents, "id">>;

/**
 * 校验并提取受管图片裸文件名，支持裸文件名或 `local-image://<name>` 协议输入（含 URL 编码）。
 * 严格拒绝绝对路径、路径穿越（`..`）、路径分隔符、控制字符/空字节、其他协议及非白名单扩展名。
 *
 * @param source - 渲染进程传入的图片来源标识
 * @returns 通过安全校验的裸文件名；非法输入返回 `null`
 * @throws {never} 本函数为纯校验逻辑，不抛出异常
 */
export function extractManagedDragImageFileName(source: unknown): string | null {
  if (typeof source !== "string") {
    return null;
  }
  if (CONTROL_CHAR_PATTERN.test(source)) {
    return null;
  }

  // 裸名里的百分号和前导空格都是磁盘文件名的一部分，只有协议载荷编码过。
  let candidate = source;
  if (candidate.startsWith(LOCAL_IMAGE_SCHEME_PREFIX)) {
    const encodedPayload = candidate.slice(LOCAL_IMAGE_SCHEME_PREFIX.length);
    if (
      encodedPayload.length === 0 ||
      encodedPayload.includes("/") ||
      encodedPayload.includes("\\") ||
      encodedPayload.includes("?") ||
      encodedPayload.includes("#")
    ) {
      return null;
    }
    try {
      candidate = decodeURIComponent(encodedPayload);
    } catch {
      return null;
    }
  }

  if (
    candidate.length === 0 ||
    candidate === "." ||
    candidate === ".." ||
    candidate.includes("..") ||
    path.isAbsolute(candidate) ||
    UNSAFE_FILENAME_CHAR_PATTERN.test(candidate)
  ) {
    return null;
  }

  const extension = path.extname(candidate).toLowerCase();
  if (!ALLOWED_DRAG_IMAGE_EXTENSIONS.has(extension)) {
    return null;
  }

  return candidate;
}

/**
 * 在受管图片目录内解析并校验原生拖出目标文件的真实物理路径。
 * 强制执行 `realpathSync` 边界校验以阻断符号链接逃逸，并确认目标为存在且扩展名合法的普通文件。
 *
 * @param source - 渲染进程传入的裸文件名或 `local-image://` 协议地址
 * @param imagesDir - 受管图片存储根目录或提供该目录的函数，非法来源不初始化图库
 * @returns 位于 `realpathSync(imagesDir)` 内部的真实文件绝对路径；非法或缺失返回 `null`
 * @throws {never} 文件系统异常统一收敛为 `null`
 */
export function resolveManagedDragImagePath(
  source: unknown,
  imagesDir: string | (() => string),
): string | null {
  const fileName = extractManagedDragImageFileName(source);
  if (!fileName) {
    return null;
  }

  try {
    let directory = imagesDir;
    if (typeof directory === "function") {
      directory = directory();
    }
    if (typeof directory !== "string" || !directory.trim()) {
      return null;
    }
    const resolvedBase = path.resolve(directory);
    const candidatePath = path.resolve(resolvedBase, fileName);
    const lexicalRelative = path.relative(resolvedBase, candidatePath);
    if (
      lexicalRelative.length === 0 ||
      lexicalRelative.startsWith("..") ||
      path.isAbsolute(lexicalRelative) ||
      lexicalRelative !== fileName
    ) {
      return null;
    }

    const realBaseDir = fs.realpathSync(resolvedBase);
    const realTargetPath = fs.realpathSync(candidatePath);
    const realRelative = path.relative(realBaseDir, realTargetPath);
    if (
      realRelative.length === 0 ||
      realRelative.startsWith("..") ||
      path.isAbsolute(realRelative)
    ) {
      return null;
    }

    const realExtension = path.extname(realTargetPath).toLowerCase();
    if (!ALLOWED_DRAG_IMAGE_EXTENSIONS.has(realExtension)) {
      return null;
    }

    const stat = fs.statSync(realTargetPath);
    if (!stat.isFile()) {
      return null;
    }

    return realTargetPath;
  } catch {
    return null;
  }
}

/**
 * 工作台与预览共用一次协议解码。仅接受真实批次下的单张图片，不允许目录链接或跨批次跳转。
 * @throws {Error} 缺失或无法读取路径时由拖出入口统一拒绝。
 */
function resolveGenerationDragPath(source: string, baseDir: string): string | null {
  const payload = source.slice(GENERATION_PREFIX.length);
  if (
    !baseDir ||
    !BATCH_IMAGE_PATTERN.test(payload) ||
    ENCODED_SEPARATOR_PATTERN.test(payload) ||
    !fs.lstatSync(baseDir).isDirectory()
  ) {
    return null;
  }

  const root = fs.realpathSync(baseDir);
  const target = resolveLocalMediaProtocolPath(
    source,
    GENERATION_SCHEME,
    root,
  );
  if (!target || !fs.lstatSync(path.dirname(target)).isDirectory()) {
    return null;
  }

  const resolved = fs.realpathSync(target);
  if (
    !fs.lstatSync(target).isFile() ||
    path.dirname(path.dirname(resolved)) !== root ||
    path.relative(root, resolved) !== path.relative(root, target)
  ) {
    return null;
  }
  return resolved;
}

/**
 * 三种来源各用独立根目录；无效令牌绝不能降级为受管文件名。
 * @throws {Error} 路径查询失败时由拖出入口统一拒绝。
 */
function resolveDragSource(
  source: unknown,
  ownerId: number | undefined,
  deps: ImageDragOutDependencies,
): string | null {
  if (typeof source !== "string") {
    return null;
  }
  if (source.startsWith(STAGED_IMAGE_PREFIX)) {
    return deps.staging?.resolve(source, ownerId) ?? null;
  }
  if (source.startsWith(GENERATION_PREFIX)) {
    const getRoot = deps.getGeneratedImagesDir ?? runtimePaths.getGeneratedImagesDir;
    return resolveGenerationDragPath(source, getRoot());
  }

  const getRoot = deps.getImagesDir ?? runtimePaths.getImagesDir;
  return resolveManagedDragImagePath(source, getRoot);
}

/**
 * 为原生文件拖拽生成轻量化且永不为空的预览图标（最大边不超过 96px）。
 * 当原图损坏或解码结果为空时，自动回退到内置非空 PNG 图标，避免 macOS/Windows `startDrag` 抛错。
 *
 * @param resolvedPath - 已通过安全校验的受管图片真实路径
 * @param nativeImageApi - Electron `nativeImage` 实现或测试替身
 * @returns 非空 `NativeImage` 拖拽图标
 * @throws {never} 解码异常统一回退到内置兜底图标
 */
export function createDragPreviewIcon(
  resolvedPath: string,
  nativeImageApi: DragNativeImageApi = nativeImage,
): NativeImage {
  try {
    let icon = nativeImageApi.createFromPath(resolvedPath);
    if (icon && !icon.isEmpty()) {
      const size = icon.getSize();
      if (
        size.width > MAX_DRAG_ICON_EDGE_PX ||
        size.height > MAX_DRAG_ICON_EDGE_PX
      ) {
        if (size.width >= size.height) {
          icon = icon.resize({ width: MAX_DRAG_ICON_EDGE_PX });
        } else {
          icon = icon.resize({ height: MAX_DRAG_ICON_EDGE_PX });
        }
      }
      if (icon && !icon.isEmpty()) {
        return icon;
      }
    }
  } catch {
    // 损坏图片或平台解码失败时静默回退至内置兜底图标
  }

  return nativeImageApi.createFromDataURL(FALLBACK_DRAG_ICON_DATA_URL);
}

/**
 * 主进程受管图片 OS 原生文件拖出入口：校验来源并同步调用 `sender.startDrag({ file, icon })`。
 * 非法、越界或缺失文件静默中止且返回 `false`，绝不调用 `startDrag` 或抛出未捕获异常。
 *
 * @param sender - 触发拖拽的渲染进程 `WebContents`
 * @param source - 受管图片名、预览协议地址或仅限本窗口使用的暂存令牌
 * @param deps - 可选依赖注入
 * @returns 成功发起原生拖出返回 `true`，被拦截或中止返回 `false`
 * @throws {never} 所有异常在内部静默收敛，不向外抛出
 */
export function startManagedImageDrag(
  sender: DragStartSender | null | undefined,
  source: unknown,
  deps: ImageDragOutDependencies = {},
): boolean {
  if (!sender || typeof sender.startDrag !== "function") {
    return false;
  }

  try {
    const resolvedPath = resolveDragSource(
      source,
      sender.id,
      deps,
    );
    if (!resolvedPath) {
      return false;
    }

    const icon = createDragPreviewIcon(resolvedPath, deps.nativeImage);
    sender.startDrag({
      file: resolvedPath,
      icon,
    });
    return true;
  } catch {
    return false;
  }
}

interface StagedImage {
  ownerId: number;
  file: string;
  identity: fs.Stats;
}

/**
 * 只在系统明确报告进程不存在时清理，权限不足和 PID 复用均按仍在使用处理。
 * @throws {never} 探测失败时不碰其它进程的目录。
 */
function hasExited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_PROCESS_ID) {
    return false;
  }
  try {
    process.kill(pid, CHECK_PROCESS_EXISTS);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * 仅处理本用户在系统临时根下的普通目录，跳过符号链接和意外文件，禁止递归清理。
 * @throws {never} 文件被占用时留到下次启动，不阻止退出。
 */
function cleanStagingDirectory(
  directory: string,
  owned?: fs.Stats,
): void {
  try {
    const stat = fs.lstatSync(directory);
    if (
      !stat.isDirectory() ||
      (owned && !matchesIdentity(stat, owned)) ||
      (process.getuid && stat.uid !== process.getuid()) ||
      fs.realpathSync(directory) !== directory
    ) {
      return;
    }

    // 历史进程已退出，没有令牌表。当前进程则只清理已登记的原件，保留被替换的文件。
    if (!owned) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const extension = path.extname(entry.name);
        if (entry.isFile() && ALLOWED_DRAG_IMAGE_EXTENSIONS.has(extension)) {
          fs.unlinkSync(path.join(directory, entry.name));
        }
      }
    }
    fs.rmdirSync(directory);
  } catch {
    // 非空目录、已消失或仍被接收方占用的文件不强制移除。
  }
}

/**
 * 只有临时目录本身及其内的文件仍为最初登记的对象时才允许交给外部应用。
 * @throws {never} 只比较已取得的文件系统元数据。
 */
function matchesIdentity(current: fs.Stats, original: fs.Stats): boolean {
  return current.dev === original.dev && current.ino === original.ino;
}

/**
 * 复用登记时的文件身份，防止写入后换名、链接或就地改写的文件进入系统拖拽。
 * @throws {Error} 路径不可读时交由 IPC 拒绝。
 */
function isStagedImageIntact(image: StagedImage): boolean {
  const current = fs.lstatSync(image.file);
  return (
    current.isFile() &&
    current.nlink === 1 &&
    matchesIdentity(current, image.identity) &&
    current.size === image.identity.size &&
    current.mtimeMs === image.identity.mtimeMs &&
    fs.realpathSync(image.file) === image.file
  );
}

/**
 * 只释放独占创建的原件。路径被替换、文件已移走时不追踪也不删除替代文件。
 * @throws {never} 文件被占用时返回失败，阻止继续扩大缓存。
 */
function releaseStagedImage(image: StagedImage): boolean {
  try {
    const current = fs.lstatSync(image.file, { throwIfNoEntry: false });
    if (
      current?.isFile() &&
      matchesIdentity(current, image.identity) &&
      fs.realpathSync(image.file) === image.file
    ) {
      fs.unlinkSync(image.file);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 暂存与受管图库完全分开。令牌只在本次进程和发起窗口有效，拖出或关闭弹窗不立即删图。
 */
export class ImageDragStaging {
  private readonly entries = new Map<string, StagedImage>();
  private directory: string | null = null;
  private directoryIdentity?: fs.Stats;
  private pending = 0;

  /**
   * 启动时只盘点固定前缀的历史会话，首次生图再独占创建私有目录。
   * @throws {never} 临时目录不可用时只禁用暂存，不影响预览与添加。
   */
  constructor(tempDir: string) {
    try {
      const root = fs.realpathSync(tempDir);
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const match = STAGING_DIRECTORY_PATTERN.exec(entry.name);
        if (entry.isDirectory() && match && hasExited(Number(match[1]))) {
          cleanStagingDirectory(path.join(root, entry.name));
        }
      }
      this.directory = path.join(root, STAGING_PREFIX + process.pid);
    } catch {
      this.directory = null;
    }
  }

  /**
   * 禁止沿用预先放置的同名目录或链接。再次访问时核对身份，避免目录被替换。
   * @throws {Error} 文件系统异常时交由外层降级。
   */
  private ownsDirectory(directory: string): boolean {
    if (!this.directoryIdentity) {
      fs.mkdirSync(directory, { mode: PRIVATE_DIRECTORY_MODE });
      this.directoryIdentity = fs.lstatSync(directory);
    }
    const current = fs.lstatSync(directory);
    return (
      current.isDirectory() &&
      matchesIdentity(current, this.directoryIdentity) &&
      fs.realpathSync(directory) === directory
    );
  }

  /**
   * 只删本会话已登记且未被替换的文件，淘汰始终从最久未使用的令牌开始。
   * @throws {Error} 无法安全腾出空间时拒绝本次暂存。
   */
  private makeRoom(): void {
    if (this.entries.size < STAGING_LIMIT) {
      return;
    }
    const oldest = this.entries.entries().next().value;
    if (!oldest) {
      return;
    }

    const [token, image] = oldest;
    if (!releaseStagedImage(image)) {
      throw new Error("Previous drag image is still in use");
    }
    this.entries.delete(token);
  }

  /**
   * 下载、解码和写入都在拖动之前完成。外部只拿到随机令牌，文件名独立生成。
   * @throws {never} 无效图片、写入失败或退出中的请求均降级为禁拖。
   */
  async stage(
    ownerId: number,
    load: () => Promise<{ buffer: Buffer; extension: string }>,
  ): Promise<string | null> {
    const directory = this.directory;
    if (
      !directory ||
      !Number.isSafeInteger(ownerId) ||
      ownerId <= 0 ||
      this.pending >= STAGING_LIMIT
    ) {
      return null;
    }

    let pendingImage: StagedImage | undefined;
    this.pending += 1;
    try {
      const { buffer, extension } = await load();
      if (!this.directory || !ALLOWED_DRAG_IMAGE_EXTENSIONS.has(extension)) {
        return null;
      }
      if (!this.ownsDirectory(directory)) {
        return null;
      }

      const file = path.join(directory, randomUUID() + extension);
      const handle = await fs.promises.open(
        file,
        "wx",
        PRIVATE_IMAGE_MODE,
      );
      try {
        pendingImage = {
          ownerId,
          file,
          identity: await handle.stat(),
        };
        await handle.writeFile(buffer);
        pendingImage.identity = await handle.stat();
      } finally {
        await handle.close();
      }

      if (
        !this.directory ||
        !this.ownsDirectory(directory) ||
        !isStagedImageIntact(pendingImage)
      ) {
        return null;
      }

      this.makeRoom();
      const token = STAGED_IMAGE_PREFIX + randomUUID();
      this.entries.set(token, pendingImage);
      pendingImage = undefined;
      return token;
    } catch {
      return null;
    } finally {
      this.pending -= 1;
      if (pendingImage) {
        releaseStagedImage(pendingImage);
      }
      if (!this.directory && !this.pending && this.directoryIdentity) {
        cleanStagingDirectory(directory, this.directoryIdentity);
      }
    }
  }

  /**
   * 同步核对窗口和文件身份，命中后刷新顺序，防止拖出的图片被下一张结果优先淘汰。
   * @throws {Error} 系统路径检查失败由拖出入口拦截。
   */
  resolve(token: string, ownerId?: number): string | null {
    const image = this.entries.get(token);
    if (!image || ownerId !== image.ownerId || !this.directory) {
      return null;
    }
    if (!this.ownsDirectory(this.directory) || !isStagedImageIntact(image)) {
      return null;
    }

    this.entries.delete(token);
    this.entries.set(token, image);
    return image.file;
  }

  /**
   * 先失效所有令牌，再同步清理当前进程的目录，避免退出时仍有请求发布新令牌。
   * @throws {never} 被占用的残留由下次启动重试。
   */
  dispose(): void {
    const directory = this.directory;
    this.directory = null;
    for (const image of this.entries.values()) {
      releaseStagedImage(image);
    }
    this.entries.clear();
    if (directory && this.directoryIdentity) {
      cleanStagingDirectory(directory, this.directoryIdentity);
    }
  }
}
