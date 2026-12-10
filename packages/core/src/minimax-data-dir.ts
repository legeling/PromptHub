import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** MiniMax Code 内置平台唯一标识。 */
export const MINIMAX_CODE_PLATFORM_ID = "minimax-code";

const MINIMAX_ENV_VARIABLES = ["MINIMAX_DATA_DIR", "MAVIS_DATA_DIR"] as const;
const MINIMAX_DESKTOP_STORES: ReadonlyArray<readonly [string, string]> = [
  ["MiniMax", "minimax-agent-cn-config.json"],
  ["MiniMax Agent", "minimax-agent-config.json"],
];
const MINIMAX_FOLDER_NAME = ".minimax";
const MAX_DESKTOP_STORE_BYTES = 1_048_576;
const POSIX_HOME_PREFIX_PATTERN = /^~(?=$|\/)/;
const WINDOWS_HOME_PREFIX_PATTERN = /^~(?=$|[\\/])/;
const UTF8_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true });

/** MiniMax Code 数据目录解析可选依赖。 */
export interface MiniMaxDataDirResolveOptions {
  targetPlatform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  homeDir?: string;
  isUnsafeSymlink?: (candidatePath: string) => boolean;
  isNonDirectoryPath?: (candidatePath: string) => boolean;
  readDesktopStoreFile?: (storePath: string) => string | null;
}

/**
 * 按目标平台返回对应的 Node 路径操作模块（`win32` 返回 `path.win32`，其余返回 `path.posix`）。
 *
 * @param targetPlatform - 目标操作系统平台
 * @returns 对应平台的 path 实现
 * @throws {never} 本函数不主动抛出异常
 */
function getMiniMaxPathApi(targetPlatform: NodeJS.Platform): path.PlatformPath {
  if (targetPlatform === "win32") {
    return path.win32;
  }
  return path.posix;
}

/**
 * 判断目标操作系统与当前宿主机是否属于同一文件系统族（POSIX 族或 Windows）。
 *
 * @param targetPlatform - 目标操作系统平台
 * @returns 同一文件系统族时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isSameFilesystemFamily(targetPlatform: NodeJS.Platform): boolean {
  if (targetPlatform === process.platform) {
    return true;
  }
  return targetPlatform !== "win32" && process.platform !== "win32";
}

/**
 * 展开环境变量值中的 `~` 及 Windows `%USERPROFILE%`/`%APPDATA%`/`%LOCALAPPDATA%` 占位符：
 * - POSIX（`darwin`/`linux`）严格仅匹配 `~` 或 `~/...`，拒绝将 `~\relative` 误展开为绝对路径；
 * - Windows（`win32`）允许 `~`、`~/...` 与 `~\...`。
 *
 * @param rawValue - 原始路径字符串
 * @param homeDir - 用户主目录
 * @param environment - 环境变量映射
 * @param targetPlatform - 目标操作系统平台
 * @returns 展开后的路径字符串
 * @throws {never} 本函数不主动抛出异常
 */
function expandMiniMaxPathTemplate(
  rawValue: string,
  homeDir: string,
  environment: NodeJS.ProcessEnv,
  targetPlatform: NodeJS.Platform,
): string {
  let homePrefixPattern = POSIX_HOME_PREFIX_PATTERN;
  if (targetPlatform === "win32") {
    homePrefixPattern = WINDOWS_HOME_PREFIX_PATTERN;
  }
  const expandedHome = rawValue.replace(homePrefixPattern, homeDir);
  if (targetPlatform !== "win32") {
    return expandedHome;
  }
  const appData =
    environment.APPDATA?.trim() ||
    path.win32.join(homeDir, "AppData", "Roaming");
  const localAppData =
    environment.LOCALAPPDATA?.trim() ||
    path.win32.join(homeDir, "AppData", "Local");
  return expandedHome
    .replace(/%USERPROFILE%/gi, homeDir)
    .replace(/%APPDATA%/gi, appData)
    .replace(/%LOCALAPPDATA%/gi, localAppData);
}

/**
 * 检查候选数据目录在磁盘上是否已存在但并非目录（如普通文件、软链或设备节点）。
 * 尚不存在的目录返回 `false`（允许按需首次创建）；读取元数据失败时 fail-closed 返回 `true`。
 *
 * @param candidatePath - 候选数据目录绝对路径
 * @returns 已存在且非目录时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isExistingNonDirectoryPath(candidatePath: string): boolean {
  try {
    const stat = fs.lstatSync(candidatePath, { throwIfNoEntry: false });
    if (!stat) {
      return false;
    }
    return !stat.isDirectory();
  } catch {
    return true;
  }
}

/**
 * 从 MiniMax Code Desktop 的 electron-store JSON 内容中提取经绝对路径校验的
 * `config.localRuntimeDataParentDir` 值；损坏 JSON、非对象或相对路径一律返回 `null`。
 *
 * @param content - electron-store JSON 原始文本
 * @param targetPlatform - 目标操作系统平台
 * @returns 规范化后的绝对父目录或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function extractMiniMaxDesktopDataParentDir(
  content: string,
  targetPlatform: NodeJS.Platform,
): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const config = (parsed as Record<string, unknown>).config;
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return null;
  }
  const rawParent = (config as Record<string, unknown>).localRuntimeDataParentDir;
  if (typeof rawParent !== "string") {
    return null;
  }
  const trimmed = rawParent.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return null;
  }
  const pathApi = getMiniMaxPathApi(targetPlatform);
  if (!pathApi.isAbsolute(trimmed)) {
    return null;
  }
  return pathApi.normalize(trimmed);
}

/**
 * 安全读取磁盘上 MiniMax Code Desktop 的 electron-store JSON 文件：
 * 拒绝祖先或末级符号链接、非常规文件、超过 1 MiB 文件及非法 UTF-8 字节序列。
 *
 * @param storePath - electron-store 文件绝对路径
 * @param isUnsafeSymlink - 祖先/末级软链检测函数
 * @returns 合法 UTF-8 文件内容或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function readDesktopStoreFileSafely(
  storePath: string,
  isUnsafeSymlink?: (candidatePath: string) => boolean,
): string | null {
  if (isUnsafeSymlink && isUnsafeSymlink(storePath)) {
    return null;
  }
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(storePath, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (
    !stat ||
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size > MAX_DESKTOP_STORE_BYTES
  ) {
    return null;
  }
  try {
    const rawBytes = fs.readFileSync(storePath);
    return UTF8_STRICT_DECODER.decode(rawBytes);
  } catch {
    return null;
  }
}

/**
 * 扫描 MiniMax Code Desktop（CN 版 `MiniMax` 优先、国际版 `MiniMax Agent` 次之）
 * 在 Electron userData 下记录的数据迁移父目录，校验合法绝对路径及无不安全软链后返回 `<parent>/.minimax`。
 *
 * @param targetPlatform - 目标操作系统平台
 * @param environment - 环境变量映射
 * @param homeDir - 用户主目录
 * @param isUnsafeSymlink - 祖先/末级软链检测函数
 * @param readDesktopStoreFile - 可选注入的文件读取器（用于跨平台单测）
 * @returns 迁移后的 `.minimax` 目录路径或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveMiniMaxDesktopMovedDir(
  targetPlatform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
  homeDir: string,
  isUnsafeSymlink?: (candidatePath: string) => boolean,
  isNonDirectoryPath?: (candidatePath: string) => boolean,
  readDesktopStoreFile?: (storePath: string) => string | null,
): string | null {
  if (targetPlatform !== "darwin" && targetPlatform !== "win32") {
    return null;
  }
  const sameFamily = isSameFilesystemFamily(targetPlatform);
  if (!readDesktopStoreFile && !sameFamily) {
    return null;
  }
  const pathApi = getMiniMaxPathApi(targetPlatform);
  const checkNonDirectory = isNonDirectoryPath ?? isExistingNonDirectoryPath;
  let userDataBase: string;
  if (targetPlatform === "darwin") {
    userDataBase = pathApi.join(homeDir, "Library", "Application Support");
  } else {
    userDataBase =
      environment.APPDATA?.trim() ||
      pathApi.join(homeDir, "AppData", "Roaming");
  }

  for (const [appFolder, storeFile] of MINIMAX_DESKTOP_STORES) {
    const storePath = pathApi.join(userDataBase, appFolder, storeFile);
    let content: string | null;
    if (readDesktopStoreFile) {
      content = readDesktopStoreFile(storePath);
    } else {
      content = readDesktopStoreFileSafely(storePath, isUnsafeSymlink);
    }
    if (!content) {
      continue;
    }
    const parentDir = extractMiniMaxDesktopDataParentDir(
      content,
      targetPlatform,
    );
    if (!parentDir) {
      continue;
    }
    const movedDir = pathApi.join(parentDir, MINIMAX_FOLDER_NAME);
    if (sameFamily && isUnsafeSymlink && isUnsafeSymlink(movedDir)) {
      continue;
    }
    if (
      (isNonDirectoryPath && isNonDirectoryPath(movedDir)) ||
      (sameFamily && !isNonDirectoryPath && checkNonDirectory(movedDir))
    ) {
      continue;
    }
    return movedDir;
  }
  return null;
}

/**
 * 解析 MiniMax Code 的权威数据目录路径（对齐 Magpie `appdir.MiniMaxDirIn`）：
 * 1. `$MINIMAX_DATA_DIR`（仅合法绝对路径、无不安全软链且不指向已存在的非目录文件）；
 * 2. `$MAVIS_DATA_DIR`（同上安全校验）；
 * 3. MiniMax Code Desktop 在 Electron userData 记录的迁移目录（CN 优先于 Global）；
 * 4. 默认 `~/.minimax`（Windows `%USERPROFILE%\.minimax`）。
 *
 * @param options - 平台、环境变量、主目录与软链/文件类型校验依赖
 * @returns 解析后的 MiniMax Code 数据根目录绝对路径
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveMiniMaxCodeDataDirWithGuard(
  options: MiniMaxDataDirResolveOptions = {},
): string {
  const targetPlatform = options.targetPlatform ?? process.platform;
  const environment = options.environment ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const pathApi = getMiniMaxPathApi(targetPlatform);
  const sameFamily = isSameFilesystemFamily(targetPlatform);

  for (const envName of MINIMAX_ENV_VARIABLES) {
    const raw = environment[envName]?.trim();
    if (!raw || raw.includes("\0")) {
      continue;
    }
    const expanded = expandMiniMaxPathTemplate(
      raw,
      homeDir,
      environment,
      targetPlatform,
    );
    if (!pathApi.isAbsolute(expanded)) {
      continue;
    }
    const candidate = pathApi.normalize(expanded);
    if (
      sameFamily &&
      options.isUnsafeSymlink &&
      options.isUnsafeSymlink(candidate)
    ) {
      continue;
    }
    if (
      (options.isNonDirectoryPath && options.isNonDirectoryPath(candidate)) ||
      (sameFamily &&
        !options.isNonDirectoryPath &&
        isExistingNonDirectoryPath(candidate))
    ) {
      continue;
    }
    return candidate;
  }

  const desktopMoved = resolveMiniMaxDesktopMovedDir(
    targetPlatform,
    environment,
    homeDir,
    options.isUnsafeSymlink,
    options.isNonDirectoryPath,
    options.readDesktopStoreFile,
  );
  if (desktopMoved) {
    return desktopMoved;
  }

  return pathApi.join(homeDir, MINIMAX_FOLDER_NAME);
}
