import fs from "fs";
import path from "path";
import crypto from "crypto";

const CONFIG_DIR_NAME = "PromptHub";
const CONFIG_FILE_NAME = "data-path.json";
export const LEGACY_PRODUCT_NAME = "PromptHub";

export const DATA_MARKERS = [
  "data",
  "config",
  "backups",
  "logs",
  "workspace",
  "IndexedDB",
  "Local Storage",
  "Session Storage",
  "images",
  "videos",
  "skills",
  "shortcuts.json",
  "shortcut-mode.json",
];

export interface ExistingDataMarker {
  name: string;
  path: string;
  type: "file" | "directory" | "other";
}

export interface DataPathInspection {
  targetPath: string;
  exists: boolean;
  hasPromptHubData: boolean;
  markers: ExistingDataMarker[];
}

function resolvePlatformPath(
  targetPath: string,
  platform: NodeJS.Platform,
): string {
  if (platform === "win32") {
    return targetPath.replace(/\//g, "\\");
  }

  return path.resolve(targetPath);
}

/**
 * Windows 上按路径语义比较盘符、大小写和分隔符，保留根目录语义。
 * @throws {never} 不访问磁盘。
 */
export function isSamePlatformPath(
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform === "win32") {
    return (
      path.win32.resolve(left).toLowerCase() ===
      path.win32.resolve(right).toLowerCase()
    );
  }
  return path.resolve(left) === path.resolve(right);
}

function dirnamePlatformPath(
  targetPath: string,
  platform: NodeJS.Platform,
): string {
  return platform === "win32"
    ? path.win32.dirname(targetPath)
    : path.dirname(targetPath);
}

function joinPlatformPath(
  basePath: string,
  childPath: string,
  platform: NodeJS.Platform,
): string {
  return platform === "win32"
    ? path.win32.join(basePath, childPath)
    : path.join(basePath, childPath);
}

export interface DataPathResolverOptions {
  appDataPath: string;
  defaultUserDataPath: string;
  exePath: string;
  isPackaged: boolean;
  platform: NodeJS.Platform;
}

interface DataPathResolverDeps {
  readConfiguredDataPath: (appDataPath: string) => string | null;
  parkedPathExists: typeof pathExistsLinkSafe;
  getInstallScopedDataPath: typeof getInstallScopedDataPath;
  isPathWritable: (targetPath: string) => boolean;
}

const defaultDeps: DataPathResolverDeps = {
  readConfiguredDataPath,
  parkedPathExists: pathExistsLinkSafe,
  getInstallScopedDataPath,
  isPathWritable,
};

function getConfigFilePath(appDataPath: string): string {
  return path.join(appDataPath, CONFIG_DIR_NAME, CONFIG_FILE_NAME);
}

function flushDirectory(directoryPath: string): void {
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(directoryPath, "r");
    fs.fsyncSync(descriptor);
  } catch {
    // Directory fsync is unavailable on some supported filesystems.
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

export function getStorageOperationControlDirectory(
  appDataPath: string,
): string {
  return path.join(appDataPath, CONFIG_DIR_NAME, "operations");
}

export function getHistoricalDefaultUserDataPath(
  appDataPath: string,
  platform: NodeJS.Platform,
): string {
  return joinPlatformPath(appDataPath, LEGACY_PRODUCT_NAME, platform);
}

/**
 * 只有指针文件确实不存在时才允许自动选库。损坏、不可读或悬空链接都需要人工恢复。
 * @throws 指针不可安全读取时抛出 DATA_ROOT_UNAVAILABLE。
 */
export function readConfiguredDataPath(appDataPath: string): string | null {
  const configPath = getConfigFilePath(appDataPath);
  try {
    const stat = readLinkSafeStats(configPath);
    if (!stat) {
      return null;
    }
    if (!stat.isFile()) {
      throw new Error("Invalid data pointer file");
    }
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      dataPath?: unknown;
    };
    if (
      typeof parsed?.dataPath !== "string" ||
      !path.isAbsolute(parsed.dataPath)
    ) {
      throw new Error("Invalid data pointer path");
    }
    return path.resolve(parsed.dataPath);
  } catch (cause) {
    throw new Error(ROOT_UNAVAILABLE, { cause });
  }
}

export function writeConfiguredDataPath(
  appDataPath: string,
  dataPath: string,
): void {
  const configPath = getConfigFilePath(appDataPath);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const temporaryPath = `${configPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const descriptor = fs.openSync(temporaryPath, "wx", 0o600);
  try {
    fs.writeFileSync(
      descriptor,
      `${JSON.stringify(
        {
          dataPath: path.resolve(dataPath),
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    fs.renameSync(temporaryPath, configPath);
    flushDirectory(path.dirname(configPath));
  } catch (error) {
    fs.rmSync(temporaryPath, { force: true });
    throw error;
  }
}

function readLinkSafeStats(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function pathExistsLinkSafe(targetPath: string): boolean {
  return readLinkSafeStats(targetPath) !== null;
}

export function isLinkSafeDataPathRoot(targetPath: string): boolean {
  const stat = readLinkSafeStats(path.resolve(targetPath));
  return stat?.isDirectory() === true && !stat.isSymbolicLink();
}

function copyFileForDataPath(
  sourcePath: string,
  destPath: string,
  overwrite: boolean,
): boolean {
  const sourceStat = readLinkSafeStats(sourcePath);
  if (!sourceStat?.isFile() || sourceStat.isSymbolicLink()) {
    return false;
  }

  if (pathExistsLinkSafe(destPath)) {
    if (!overwrite) {
      throw new Error(`Target already contains ${path.basename(destPath)}`);
    }
    fs.rmSync(destPath, { recursive: true, force: true });
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(sourcePath, destPath);
  return true;
}

function copyDirForDataPath(
  sourcePath: string,
  destPath: string,
  overwrite: boolean,
): boolean {
  const sourceStat = readLinkSafeStats(sourcePath);
  if (!sourceStat?.isDirectory() || sourceStat.isSymbolicLink()) {
    return false;
  }

  if (pathExistsLinkSafe(destPath)) {
    if (!overwrite) {
      throw new Error(`Target already contains ${path.basename(destPath)}`);
    }
    fs.rmSync(destPath, { recursive: true, force: true });
  }

  const entries = fs.readdirSync(sourcePath, { withFileTypes: true });
  fs.mkdirSync(destPath, { recursive: true });

  let copied = false;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }

    const nextSourcePath = path.join(sourcePath, entry.name);
    const nextDestPath = path.join(destPath, entry.name);

    if (entry.isDirectory()) {
      copied =
        copyDirForDataPath(nextSourcePath, nextDestPath, false) || copied;
    } else if (entry.isFile()) {
      copied =
        copyFileForDataPath(nextSourcePath, nextDestPath, false) || copied;
    }
  }

  return copied || entries.length === 0;
}

export function copyDataPathItem(
  sourcePath: string,
  destPath: string,
  overwrite: boolean,
): boolean {
  const sourceStat = readLinkSafeStats(sourcePath);
  if (!sourceStat || sourceStat.isSymbolicLink()) {
    return false;
  }

  if (sourceStat.isDirectory()) {
    return copyDirForDataPath(sourcePath, destPath, overwrite);
  }

  return copyFileForDataPath(sourcePath, destPath, overwrite);
}

export function hasExistingAppData(targetPath: string): boolean {
  return inspectDataPath(targetPath).hasPromptHubData;
}

export function inspectDataPath(targetPath: string): DataPathInspection {
  return inspectRoot(targetPath, false);
}

/**
 * 启动时用同一次属性读取区分首次运行与不安全的默认根，避免链接被视作没有持久数据。
 * @throws 默认根是链接或非目录时阻断启动，普通探测仍仅返回空标记。
 */
function inspectRoot(
  targetPath: string,
  rejectUnsafe: boolean,
): DataPathInspection {
  const resolvedTargetPath = path.resolve(targetPath);
  const targetStat = targetPath ? readLinkSafeStats(resolvedTargetPath) : null;
  if (!targetStat) {
    return {
      targetPath: resolvedTargetPath,
      exists: false,
      hasPromptHubData: false,
      markers: [],
    };
  }

  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    if (rejectUnsafe) {
      throw new Error(ROOT_UNAVAILABLE);
    }

    return {
      targetPath: resolvedTargetPath,
      exists: true,
      hasPromptHubData: false,
      markers: [],
    };
  }

  const markers = DATA_MARKERS.flatMap((marker): ExistingDataMarker[] => {
    const markerPath = path.join(resolvedTargetPath, marker);
    const stat = readLinkSafeStats(markerPath);
    if (!stat || stat.isSymbolicLink()) {
      return [];
    }

    return [
      {
        name: marker,
        path: markerPath,
        type: stat.isDirectory()
          ? "directory"
          : stat.isFile()
            ? "file"
            : "other",
      },
    ];
  });

  const legacyDbPath = path.join(resolvedTargetPath, "prompthub.db");
  const unifiedDbPath = path.join(resolvedTargetPath, "data", "prompthub.db");
  const dataDirStat = readLinkSafeStats(path.join(resolvedTargetPath, "data"));
  const unifiedDbStat =
    dataDirStat?.isDirectory() === true && !dataDirStat.isSymbolicLink()
      ? readLinkSafeStats(unifiedDbPath)
      : null;
  const legacyDbStat = readLinkSafeStats(legacyDbPath);
  if (unifiedDbStat?.isFile() && !unifiedDbStat.isSymbolicLink()) {
    markers.push({
      name: "data/prompthub.db",
      path: unifiedDbPath,
      type: "file",
    });
  } else if (legacyDbStat?.isFile() && !legacyDbStat.isSymbolicLink()) {
    markers.push({
      name: "prompthub.db",
      path: legacyDbPath,
      type: "file",
    });
  }

  return {
    targetPath: resolvedTargetPath,
    exists: true,
    hasPromptHubData: markers.length > 0,
    markers,
  };
}

export function isProtectedInstallDir(
  targetPath: string,
  platform: NodeJS.Platform,
): boolean {
  const normalized = resolvePlatformPath(targetPath, platform).toLowerCase();

  if (platform === "win32") {
    return ["\\windows\\", "\\program files\\", "\\program files (x86)\\"].some(
      (segment) => normalized.includes(segment),
    );
  }

  if (platform === "darwin") {
    return (
      normalized.startsWith("/applications") ||
      normalized.startsWith("/system") ||
      normalized.startsWith("/library")
    );
  }

  return normalized.startsWith("/usr") || normalized.startsWith("/opt");
}

export function isDefaultPerUserInstallDir(
  targetPath: string,
  platform: NodeJS.Platform,
): boolean {
  if (platform !== "win32") {
    return false;
  }

  const normalized = resolvePlatformPath(targetPath, platform).toLowerCase();
  return normalized.includes("\\appdata\\local\\programs\\");
}

/**
 * Windows 的 W_OK 不验证 NTFS ACL。只在已有目录独占创建随机探针，绝不覆盖或创建数据根。
 * @throws {never} 属性、创建、关闭或清理失败均视为不可写。
 */
export function isPathWritable(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    if (!isLinkSafeDataPathRoot(targetPath)) {
      return false;
    }
    if (platform === "win32") {
      const probe = path.join(
        targetPath,
        `.prompthub-write-${crypto.randomUUID()}`,
      );
      const descriptor = fs.openSync(probe, "wx");
      try {
        fs.closeSync(descriptor);
      } finally {
        fs.unlinkSync(probe);
      }
    } else {
      fs.accessSync(targetPath, fs.constants.W_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function getInstallScopedDataPath(
  exePath: string,
  platform: NodeJS.Platform,
  isPackaged: boolean,
): string | null {
  if (!isPackaged || platform !== "win32") {
    return null;
  }

  const installDir = dirnamePlatformPath(
    resolvePlatformPath(exePath, platform),
    platform,
  );
  if (isProtectedInstallDir(installDir, platform)) {
    return null;
  }

  // Current-user installs under AppData\Local\Programs are the default
  // Windows installer target and still live on the system drive.
  // Treat only explicit custom install locations as eligible for install-scoped data.
  if (isDefaultPerUserInstallDir(installDir, platform)) {
    return null;
  }

  return joinPlatformPath(installDir, "data", platform);
}

const PARKED_DATA_SUFFIX = ".prompthub-upgrade-data";
const PENDING_UPGRADE =
  "UPGRADE_DATA_PENDING — 升级数据尚未归位，请保留安装目录旁的 .prompthub-upgrade-data 文件夹。Keep the staged data folder until setup finishes.";
const ROOT_UNAVAILABLE =
  "DATA_ROOT_UNAVAILABLE — 请重新连接数据盘并确认原数据目录可读写。Reconnect the original data drive and check its permissions.";
const DATABASE_MARKERS = new Set(["prompthub.db", "data/prompthub.db"]);
const TRANSIENT_MARKERS = new Set(["logs", "Session Storage"]);

/**
 * 安装器尚未归还目录时禁止启动恢复事务或初始化新库。
 * @throws 检测到未归位的数据或无法安全判断时中止。
 */
export function assertUpgradeDataRestored(
  exePath: string,
  platform: NodeJS.Platform,
  isPackaged: boolean,
  exists = pathExistsLinkSafe,
): void {
  if (isPackaged && platform === "win32") {
    const parked =
      dirnamePlatformPath(resolvePlatformPath(exePath, platform), platform) +
      PARKED_DATA_SUFFIX;
    if (exists(parked)) {
      throw new Error(PENDING_UPGRADE);
    }
  }
}

/**
 * 缺失的外部磁盘不会在下次启动时生效，保留原指针用于诊断，但不反复要求用户重启。
 * @throws 读取已配置目录的属性失败时透传错误。
 */
export function getDataPathStatus(
  appDataPath: string,
  currentPath: string,
  platform: NodeJS.Platform = process.platform,
) {
  const configuredPath = readConfiguredDataPath(appDataPath);
  return {
    configuredPath,
    currentPath,
    needsRestart:
      configuredPath !== null &&
      !isSamePlatformPath(currentPath, configuredPath, platform) &&
      isLinkSafeDataPathRoot(configuredPath) &&
      (!isSamePlatformPath(
        configuredPath,
        path.resolve(appDataPath, LEGACY_PRODUCT_NAME),
        platform,
      ) ||
        hasDurableMarkers(inspectDataPath(configuredPath))),
  };
}

/**
 * 启动日志和会话缓存本身不代表历史用户库，IndexedDB 等旧布局仍保留迁移优先级。
 * @throws {never} 仅读取已收集的标记。
 */
function hasDurableMarkers(inspection: DataPathInspection): boolean {
  return inspection.markers.some(
    (marker) => !TRANSIENT_MARKERS.has(marker.name),
  );
}

/**
 * 只看两代真实数据库文件的位置。数据库损坏或版本过高由原有恢复流程处理，
 * 不能因为打不开就切换到另一份较旧的数据库。
 * @throws {never} 仅读取检查结果。
 */
function hasDatabase(inspection: DataPathInspection): boolean {
  return inspection.markers.some((marker) => DATABASE_MARKERS.has(marker.name));
}

/**
 * 按已存在的显式根、默认数据库、安装树数据库、历史资产的顺序选库。
 * 缺盘时不改写原指针，以免用户接回磁盘后无法找回原库。
 * @throws 当安装器仍在保护数据、唯一指定库不可达或目录无法安全读取时阻止空库初始化。
 */
export function resolveInitialUserDataPath(
  options: DataPathResolverOptions,
  overrides: Partial<DataPathResolverDeps> = {},
): string {
  const deps = {
    ...defaultDeps,
    ...overrides,
  };
  assertUpgradeDataRestored(
    options.exePath,
    options.platform,
    options.isPackaged,
    deps.parkedPathExists,
  );

  const configured = deps.readConfiguredDataPath(options.appDataPath);
  const isDefault =
    configured !== null &&
    isSamePlatformPath(
      configured,
      options.defaultUserDataPath,
      options.platform,
    );

  if (configured && !isDefault) {
    try {
      if (
        isLinkSafeDataPathRoot(configured) &&
        deps.isPathWritable(configured)
      ) {
        return configured;
      }
    } catch (cause) {
      throw new Error(ROOT_UNAVAILABLE, { cause });
    }
    throw new Error(ROOT_UNAVAILABLE);
  }

  const preferred = inspectRoot(options.defaultUserDataPath, true);
  if (hasDatabase(preferred) || (isDefault && hasDurableMarkers(preferred))) {
    return options.defaultUserDataPath;
  }

  const historical = deps.getInstallScopedDataPath(
    options.exePath,
    options.platform,
    options.isPackaged,
  );
  if (historical) {
    const previous = inspectDataPath(historical);
    const preferLegacy =
      !hasDurableMarkers(preferred) && hasDurableMarkers(previous);
    if (hasDatabase(previous) || preferLegacy) {
      if (!deps.isPathWritable(historical)) {
        throw new Error(ROOT_UNAVAILABLE);
      }
      return historical;
    }
  }

  return options.defaultUserDataPath;
}
