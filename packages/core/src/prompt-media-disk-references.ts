import fs from "node:fs";
import path from "node:path";
import {
  normalizeMediaComparisonKey,
  type DatabaseAdapter,
  type PromptMediaFileSet,
  type ReferencedPromptMediaSet,
} from "@prompthub/db";
import {
  collectEmbeddedMediaSpellings,
  collectProtectedMediaFileNames,
} from "@prompthub/db/prompt-media-parser";
import { assertStoragePathComponentsSafe } from "./runtime-storage-context";
import { getManagedSkillPackagePath } from "./skill-storage-files";
import { getSkillHistoryDirectory } from "./skill-version-files";

const ERRNO_ENOENT = "ENOENT";
const MAX_LEGACY_SETTINGS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LEGACY_WEB_SETTINGS_FILES = 2000;
const MAX_SKILL_SCAN_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SKILL_SCAN_FILES = 10_000;
const MAX_SKILL_SCAN_DEPTH = 32;
const MAX_SKILL_SCAN_TOTAL_BYTES = 64 * 1024 * 1024;
const BINARY_PEEK_BYTES = 8192;

const LEGACY_SETTINGS_RELATIVE_FILES = [
  path.join("config", "app.json"),
  "settings.json",
] as const;
const LEGACY_WEB_SETTINGS_RELATIVE_DIR = path.join("config", "settings");
const JSON_FILE_EXTENSION = ".json";
const SKILL_INTERNAL_HASH_FILE = ".canonical-bundle-hash";
const SKIPPED_SKILL_SUBDIR_NAMES = new Set([".git"]);

const KNOWN_BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".icns",
  ".tiff",
  ".tif",
  ".avif",
  ".heic",
  ".mp4",
  ".webm",
  ".mov",
  ".avi",
  ".mkv",
  ".mp3",
  ".wav",
  ".ogg",
  ".flac",
  ".m4a",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".pptx",
  ".docx",
  ".xlsx",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".node",
  ".db",
  ".sqlite",
  ".sqlite3",
  ".bin",
  ".dat",
  ".psd",
  ".ai",
  ".sketch",
  ".fig",
]);

/** 非阻断告警日志接口（磁盘盘点模块复用）。 */
export interface DiskMediaScanLogger {
  warn(message: string, error?: unknown): void;
}

/** 磁盘侧媒体引用盘点入参。 */
export interface CollectDiskPromptMediaReferencesOptions {
  rootPath: string;
  database?: DatabaseAdapter.Database;
  skillsDir?: string;
  ownerUserId?: string;
  candidates?: PromptMediaFileSet;
  logger?: DiskMediaScanLogger;
}

/** 磁盘侧媒体引用盘点结果（含 Fail-Closed 不完整标记）。 */
export interface DiskPromptMediaScanResult {
  images: string[];
  videos: string[];
  incompleteImages: boolean;
  incompleteVideos: boolean;
  incompleteReasons: string[];
}

interface SkillScanQuotaState {
  inspectedEntries: number;
  scannedTextBytes: number;
  incomplete: boolean;
  reasons: Set<string>;
}

interface SkillRow {
  id: string;
  local_repo_path: string | null;
}

interface NameRow {
  name: string;
}

/**
 * 判断异常是否为 POSIX `ENOENT`。
 *
 * @param error - 捕获到的异常对象
 * @returns 为 `ENOENT` 时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
function isNotFoundError(error: unknown): boolean {
  if (error instanceof Error && "code" in error) {
    return (error as NodeJS.ErrnoException).code === ERRNO_ENOENT;
  }

  return false;
}

/**
 * 解析告警日志器；未传入时默认回落至 `console`。
 *
 * @param logger - 可选日志器
 * @returns 可用日志器
 * @throws {never} 本函数不抛出异常
 */
function resolveLogger(
  logger: DiskMediaScanLogger | undefined,
): DiskMediaScanLogger {
  if (logger) {
    return logger;
  }

  return console;
}

/**
 * 校验目标路径是否严格位于指定根目录内（含相同路径）。
 *
 * @param rootPath - 根目录
 * @param targetPath - 待检路径
 * @returns 位于根目录内或等于根目录时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
function isSameOrInsidePath(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(path.resolve(rootPath), path.resolve(targetPath));
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return false;
  }

  return true;
}

/**
 * 校验用于拼装 `<userId>.json` 路径的归属用户 ID 不含路径穿越与非法分隔符。
 *
 * @param ownerUserId - 用户 ID
 * @returns 安全单段标识符时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
function isSafeOwnerSegment(ownerUserId: string): boolean {
  return (
    ownerUserId.length > 0 &&
    ownerUserId !== "." &&
    ownerUserId !== ".." &&
    !ownerUserId.includes("..") &&
    !ownerUserId.includes("/") &&
    !ownerUserId.includes("\\") &&
    !ownerUserId.includes("\u0000")
  );
}

/**
 * 使用 `O_NOFOLLOW`（若平台支持）与前置 `lstatSync` 安全打开常规文件供只读检查。
 *
 * @param filePath - 待读取的绝对文件路径
 * @returns 已打开的文件描述符及 `fstatSync` 结果
 * @throws {Error} 路径为软链、非常规文件或无法打开时抛出异常
 */
function openRegularFileReadOnlyNoFollow(filePath: string): {
  fd: number;
  stats: fs.Stats;
} {
  const lstat = fs.lstatSync(filePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`Unsafe non-regular file target: ${path.basename(filePath)}`);
  }

  let openFlags = fs.constants.O_RDONLY;
  if (typeof fs.constants.O_NOFOLLOW === "number") {
    openFlags = openFlags | fs.constants.O_NOFOLLOW;
  }

  const fd = fs.openSync(filePath, openFlags);
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`Opened target is not a regular file: ${path.basename(filePath)}`);
    }
    return {
      fd,
      stats,
    };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/**
 * 探测文件描述符开头若干字节是否包含 NUL 字节（用于识别无常见后缀的大二进制文件）。
 *
 * @param fd - 已打开的只读文件描述符
 * @returns 含 NUL 字节时返回 `true`
 * @throws {Error} 底层读取失败时向上抛出
 */
function peekHasNullByte(fd: number): boolean {
  const probe = Buffer.allocUnsafe(BINARY_PEEK_BYTES);
  const bytesRead = fs.readSync(
    fd,
    probe,
    0,
    probe.length,
    0,
  );
  if (bytesRead <= 0) {
    return false;
  }

  return probe.subarray(0, bytesRead).includes(0);
}

/**
 * 从已解析的历史设置对象中提取 `backgroundImageFileName` 字符串值（兼容顶层与嵌套 `settings`）。
 *
 * @param parsed - JSON 解析后的未知对象
 * @returns 提取到的背景图原始值列表
 * @throws {never} 本函数不抛出异常
 */
function extractBackgroundImageValuesFromSettingsObject(
  parsed: unknown,
): string[] {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [];
  }

  const record = parsed as Record<string, unknown>;
  const found: string[] = [];

  if (typeof record.backgroundImageFileName === "string") {
    found.push(record.backgroundImageFileName);
  }

  const nestedSettings = record.settings;
  if (
    typeof nestedSettings === "object" &&
    nestedSettings !== null &&
    !Array.isArray(nestedSettings)
  ) {
    const nestedRecord = nestedSettings as Record<string, unknown>;
    if (typeof nestedRecord.backgroundImageFileName === "string") {
      found.push(nestedRecord.backgroundImageFileName);
    }
  }

  return found;
}

const CORRUPT_TEXT_PREFIX_BOUNDARY_CHARS = new Set([
  "/",
  "\\",
  '"',
  "'",
  "`",
  "<",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "：",
]);
const CORRUPT_TEXT_WHITESPACE_PATTERN = /\s/u;

/**
 * 校验损坏配置文本中命中的候选图片文件名是否具有合法前缀分隔边界。
 *
 * @param normalizedRaw - 已做 NFC + 小写归一化的原始文本
 * @param needle - 候选图片文件名或百分号编码形式
 * @returns 存在带合法前边界的命中时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
function includesImageWithPrefixBoundary(
  normalizedRaw: string,
  needle: string,
): boolean {
  if (needle.length === 0) {
    return false;
  }

  let searchFrom = 0;
  while (searchFrom <= normalizedRaw.length - needle.length) {
    const matchIndex = normalizedRaw.indexOf(needle, searchFrom);
    if (matchIndex === -1) {
      return false;
    }

    if (matchIndex === 0) {
      return true;
    }

    const prevChar = normalizedRaw[matchIndex - 1];
    if (
      CORRUPT_TEXT_WHITESPACE_PATTERN.test(prevChar) ||
      CORRUPT_TEXT_PREFIX_BOUNDARY_CHARS.has(prevChar)
    ) {
      return true;
    }

    searchFrom = matchIndex + 1;
  }

  return false;
}

/**
 * 在损坏的文本配置中按带前缀分隔边界的 NFC + 小写与百分号编码形式保守锁定所有提及的候选图片。
 *
 * @param rawText - 原始文件内容
 * @param candidates - 可选候选媒体集合
 * @param protectedImages - 目标受保护集合
 * @throws {never} 本函数不抛出异常
 */
function protectCandidateImagesInCorruptText(
  rawText: string,
  candidates: PromptMediaFileSet | undefined,
  protectedImages: Set<string>,
): void {
  if (!candidates || candidates.images.length === 0 || rawText.length === 0) {
    return;
  }

  const normalizedRaw = rawText.normalize("NFC").toLowerCase();
  const hasPercent = normalizedRaw.includes("%");
  for (const image of candidates.images) {
    const key = normalizeMediaComparisonKey(image);
    if (includesImageWithPrefixBoundary(normalizedRaw, key)) {
      protectedImages.add(image);
      continue;
    }

    if (hasPercent) {
      const encodedNfc = encodeURIComponent(image.normalize("NFC")).toLowerCase();
      if (includesImageWithPrefixBoundary(normalizedRaw, encodedNfc)) {
        protectedImages.add(image);
        continue;
      }

      const encodedNfd = encodeURIComponent(image.normalize("NFD")).toLowerCase();
      if (
        encodedNfd !== encodedNfc &&
        includesImageWithPrefixBoundary(normalizedRaw, encodedNfd)
      ) {
        protectedImages.add(image);
      }
    }
  }
}

/**
 * 读取单个历史磁盘设置文件并提取背景图引用；文件超限、为软链或读取失败时返回 `incomplete: true`。
 *
 * @param rootPath - 存储根目录
 * @param filePath - 历史设置文件绝对路径
 * @param candidates - 可选候选媒体集合
 * @param protectedImages - 受保护图片集合
 * @param logger - 告警日志器
 * @returns 是否因超限或读取异常导致盘点不完整及原因
 * @throws {never} 所有异常在内部收敛为告警与不完整标记
 */
function inspectLegacySettingsFile(
  rootPath: string,
  filePath: string,
  candidates: PromptMediaFileSet | undefined,
  protectedImages: Set<string>,
  logger: DiskMediaScanLogger,
): { incomplete: boolean; reason?: string } {
  try {
    assertStoragePathComponentsSafe(rootPath, filePath);
    const { fd, stats } = openRegularFileReadOnlyNoFollow(filePath);
    let rawText: string;
    try {
      if (stats.size > MAX_LEGACY_SETTINGS_FILE_BYTES) {
        logger.warn(
          `[prompt-media-cleanup] Legacy settings file exceeds size limit (${stats.size} bytes); skipping image cleanup conservatively: ${path.basename(filePath)}`,
        );
        return {
          incomplete: true,
          reason: "legacy-settings-file-too-large",
        };
      }

      rawText = fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      protectCandidateImagesInCorruptText(rawText, candidates, protectedImages);
      logger.warn(
        `[prompt-media-cleanup] Legacy settings file is not valid JSON; applied conservative protection: ${path.basename(filePath)}`,
      );
      return { incomplete: false };
    }

    for (const rawName of extractBackgroundImageValuesFromSettingsObject(
      parsed,
    )) {
      collectProtectedMediaFileNames(protectedImages, rawName, "images");
    }
    return { incomplete: false };
  } catch (error) {
    if (isNotFoundError(error)) {
      return { incomplete: false };
    }

    logger.warn(
      `[prompt-media-cleanup] Failed to inspect legacy settings file; skipping image cleanup conservatively: ${path.basename(filePath)}`,
      error,
    );
    return {
      incomplete: true,
      reason: "legacy-settings-read-failed",
    };
  }
}

/**
 * 盘点存储根目录下可能残留的历史磁盘设置文件中的外观背景图引用，并返回完整度标记。
 *
 * @param rootPath - 存储根目录路径
 * @param ownerUserId - 可选多用户归属 ID（存在时 `config/settings/` 仅查 `<ownerUserId>.json`）
 * @param candidates - 可选候选媒体集合
 * @param logger - 告警日志器
 * @returns 受保护图片列表与是否不完整标记
 * @throws {never} 本函数在内部处理所有异常
 */
function scanLegacyDiskSettings(
  rootPath: string,
  ownerUserId: string | undefined,
  candidates: PromptMediaFileSet | undefined,
  logger: DiskMediaScanLogger,
): { images: string[]; incomplete: boolean; reasons: string[] } {
  const protectedImages = new Set<string>();
  const reasons = new Set<string>();

  for (const relativeFile of LEGACY_SETTINGS_RELATIVE_FILES) {
    const outcome = inspectLegacySettingsFile(
      rootPath,
      path.join(rootPath, relativeFile),
      candidates,
      protectedImages,
      logger,
    );
    if (outcome.incomplete) {
      reasons.add(outcome.reason ?? "legacy-settings-incomplete");
    }
  }

  const legacyWebDir = path.join(rootPath, LEGACY_WEB_SETTINGS_RELATIVE_DIR);
  if (ownerUserId !== undefined && ownerUserId.length > 0) {
    if (!isSafeOwnerSegment(ownerUserId)) {
      logger.warn(
        "[prompt-media-cleanup] Unsafe ownerUserId while inspecting legacy web settings; skipping image cleanup conservatively",
      );
      reasons.add("legacy-settings-unsafe-owner");
    } else {
      const userSettingsFile = path.join(
        legacyWebDir,
        `${ownerUserId}${JSON_FILE_EXTENSION}`,
      );
      const outcome = inspectLegacySettingsFile(
        rootPath,
        userSettingsFile,
        candidates,
        protectedImages,
        logger,
      );
      if (outcome.incomplete) {
        reasons.add(outcome.reason ?? "legacy-settings-incomplete");
      }
    }

    return {
      images: Array.from(protectedImages),
      incomplete: reasons.size > 0,
      reasons: Array.from(reasons),
    };
  }

  try {
    assertStoragePathComponentsSafe(rootPath, legacyWebDir);
    const dirStats = fs.lstatSync(legacyWebDir);
    if (dirStats.isSymbolicLink() || !dirStats.isDirectory()) {
      logger.warn(
        "[prompt-media-cleanup] Legacy web settings path is not a safe regular directory; skipping image cleanup conservatively",
      );
      reasons.add("legacy-settings-unsafe-dir");
    } else {
      const entries = fs.readdirSync(legacyWebDir, { withFileTypes: true });
      let inspectedCount = 0;
      for (const entry of entries) {
        if (!entry.name.toLowerCase().endsWith(JSON_FILE_EXTENSION)) {
          continue;
        }

        if (entry.isSymbolicLink() || !entry.isFile()) {
          logger.warn(
            `[prompt-media-cleanup] Encountered unsafe legacy web settings entry (${entry.name}); skipping image cleanup conservatively`,
          );
          reasons.add("legacy-settings-unsafe-entry");
          continue;
        }

        if (inspectedCount >= MAX_LEGACY_WEB_SETTINGS_FILES) {
          logger.warn(
            `[prompt-media-cleanup] Legacy web settings directory exceeded ${MAX_LEGACY_WEB_SETTINGS_FILES} file limit; skipping image cleanup conservatively`,
          );
          reasons.add("legacy-settings-file-count-exceeded");
          break;
        }

        inspectedCount += 1;
        const outcome = inspectLegacySettingsFile(
          rootPath,
          path.join(legacyWebDir, entry.name),
          candidates,
          protectedImages,
          logger,
        );
        if (outcome.incomplete) {
          reasons.add(outcome.reason ?? "legacy-settings-incomplete");
        }
      }
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      logger.warn(
        "[prompt-media-cleanup] Failed to inspect legacy web settings directory; skipping image cleanup conservatively",
        error,
      );
      reasons.add("legacy-settings-dir-read-failed");
    }
  }

  return {
    images: Array.from(protectedImages),
    incomplete: reasons.size > 0,
    reasons: Array.from(reasons),
  };
}

/**
 * 盘点存储根目录下可能残留的未迁移设置持久化文件中的外观背景图引用（向后兼容便捷封装）。
 *
 * @param rootPath - 存储根目录路径
 * @param candidates - 可选候选媒体集合（用于损坏文件保守兜底）
 * @param logger - 可选告警日志器
 * @returns 盘点到的受保护图片文件名数组
 * @throws {never} 本函数在内部处理所有文件系统异常，不向外抛出
 */
export function collectDiskSettingsBackgroundImages(
  rootPath: string,
  candidates?: PromptMediaFileSet,
  logger?: DiskMediaScanLogger,
): string[] {
  const resolvedRoot = path.resolve(rootPath);
  try {
    const rootStats = fs.lstatSync(resolvedRoot);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      return [];
    }
  } catch {
    return [];
  }

  return scanLegacyDiskSettings(
    resolvedRoot,
    undefined,
    candidates,
    resolveLogger(logger),
  ).images;
}

/**
 * 安全读取单个 Skill 磁盘文件并提取其中的内嵌本地媒体引用；遇到超限文本文件或 I/O 异常时置不完整标记。
 *
 * @param filePath - 目标文件路径
 * @param rootGuard - 可选存储根目录（位于其内时校验祖先无软链）
 * @param target - 汇总写入的媒体引用集合
 * @param candidates - 可选候选媒体集合
 * @param quota - 全局扫描配额与不完整状态
 * @param logger - 告警日志器
 * @throws {never} 所有异常均收敛为告警与不完整标记
 */
function inspectSkillDiskFile(
  filePath: string,
  rootGuard: string | undefined,
  target: ReferencedPromptMediaSet,
  candidates: PromptMediaFileSet | undefined,
  quota: SkillScanQuotaState,
  logger: DiskMediaScanLogger,
): void {
  const baseName = path.basename(filePath);
  if (baseName === SKILL_INTERNAL_HASH_FILE) {
    return;
  }

  const ext = path.extname(baseName).toLowerCase();
  if (KNOWN_BINARY_EXTENSIONS.has(ext)) {
    return;
  }

  try {
    if (rootGuard !== undefined && isSameOrInsidePath(rootGuard, filePath)) {
      assertStoragePathComponentsSafe(rootGuard, filePath);
    }

    const { fd, stats } = openRegularFileReadOnlyNoFollow(filePath);
    try {
      if (stats.size === 0) {
        return;
      }

      if (stats.size > MAX_SKILL_SCAN_TEXT_FILE_BYTES) {
        if (peekHasNullByte(fd)) {
          return;
        }
        logger.warn(
          `[prompt-media-cleanup] Skill text file exceeds size limit (${stats.size} bytes); skipping media cleanup conservatively: ${baseName}`,
        );
        quota.incomplete = true;
        quota.reasons.add("skill-file-too-large");
        return;
      }

      if (quota.scannedTextBytes + stats.size > MAX_SKILL_SCAN_TOTAL_BYTES) {
        if (peekHasNullByte(fd)) {
          return;
        }
        logger.warn(
          "[prompt-media-cleanup] Skill disk scan exceeded total text byte limit; skipping media cleanup conservatively",
        );
        quota.incomplete = true;
        quota.reasons.add("skill-total-bytes-exceeded");
        return;
      }

      const buffer = fs.readFileSync(fd);
      if (buffer.includes(0)) {
        return;
      }

      quota.scannedTextBytes += buffer.byteLength;
      collectEmbeddedMediaSpellings(
        buffer.toString("utf8"),
        target,
        candidates,
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (isNotFoundError(error)) {
      return;
    }

    logger.warn(
      `[prompt-media-cleanup] Failed to inspect skill file (${baseName}); skipping media cleanup conservatively`,
      error,
    );
    quota.incomplete = true;
    quota.reasons.add("skill-file-read-failed");
  }
}

/**
 * 递归安全遍历指定 Skill 目录（拒绝软链、限制深度与文件总数）并提取内嵌本地媒体引用。
 *
 * @param startDir - 待遍历起始目录
 * @param rootGuard - 若起始目录位于存储根目录内则传入根目录做祖先防软链校验
 * @param target - 汇总写入的媒体引用集合
 * @param candidates - 可选候选媒体集合
 * @param quota - 扫描配额与不完整状态
 * @param logger - 告警日志器
 * @throws {never} 所有异常均收敛为告警与不完整标记
 */
function walkSkillDirectory(
  startDir: string,
  rootGuard: string | undefined,
  target: ReferencedPromptMediaSet,
  candidates: PromptMediaFileSet | undefined,
  quota: SkillScanQuotaState,
  logger: DiskMediaScanLogger,
): void {
  const resolvedStart = path.resolve(startDir);
  try {
    if (rootGuard !== undefined && isSameOrInsidePath(rootGuard, resolvedStart)) {
      assertStoragePathComponentsSafe(rootGuard, resolvedStart);
    }
    const startStats = fs.lstatSync(resolvedStart);
    if (startStats.isSymbolicLink() || !startStats.isDirectory()) {
      logger.warn(
        `[prompt-media-cleanup] Skill directory path is not a safe regular directory (${path.basename(resolvedStart)}); skipping media cleanup conservatively`,
      );
      quota.incomplete = true;
      quota.reasons.add("skill-dir-unsafe");
      return;
    }
  } catch (error) {
    if (isNotFoundError(error)) {
      return;
    }

    logger.warn(
      `[prompt-media-cleanup] Failed to inspect skill directory (${path.basename(resolvedStart)}); skipping media cleanup conservatively`,
      error,
    );
    quota.incomplete = true;
    quota.reasons.add("skill-dir-read-failed");
    return;
  }

  const stack: Array<{ dirPath: string; depth: number }> = [
    {
      dirPath: resolvedStart,
      depth: 0,
    },
  ];

  while (stack.length > 0) {
    if (quota.reasons.has("skill-file-count-exceeded") || quota.reasons.has("skill-total-bytes-exceeded")) {
      return;
    }

    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dirPath, { withFileTypes: true });
    } catch (error) {
      if (isNotFoundError(error)) {
        continue;
      }

      logger.warn(
        `[prompt-media-cleanup] Failed to read skill directory (${path.basename(current.dirPath)}); skipping media cleanup conservatively`,
        error,
      );
      quota.incomplete = true;
      quota.reasons.add("skill-dir-read-failed");
      continue;
    }

    for (const entry of entries) {
      quota.inspectedEntries += 1;
      if (quota.inspectedEntries > MAX_SKILL_SCAN_FILES) {
        logger.warn(
          `[prompt-media-cleanup] Skill disk scan exceeded ${MAX_SKILL_SCAN_FILES} entry limit; skipping media cleanup conservatively`,
        );
        quota.incomplete = true;
        quota.reasons.add("skill-file-count-exceeded");
        return;
      }

      const childPath = path.join(current.dirPath, entry.name);
      if (entry.isSymbolicLink()) {
        logger.warn(
          `[prompt-media-cleanup] Skill directory contains symbolic link (${entry.name}); skipping media cleanup conservatively`,
        );
        quota.incomplete = true;
        quota.reasons.add("skill-symlink-encountered");
        continue;
      }

      if (entry.isDirectory() && SKIPPED_SKILL_SUBDIR_NAMES.has(entry.name)) {
        continue;
      }

      if (entry.isDirectory() && current.depth >= MAX_SKILL_SCAN_DEPTH) {
        logger.warn(
          `[prompt-media-cleanup] Skill directory exceeded depth limit (${MAX_SKILL_SCAN_DEPTH}); skipping media cleanup conservatively`,
        );
        quota.incomplete = true;
        quota.reasons.add("skill-depth-exceeded");
        continue;
      }

      if (entry.isDirectory()) {
        stack.push({
          dirPath: childPath,
          depth: current.depth + 1,
        });
        continue;
      }

      if (entry.isFile()) {
        inspectSkillDiskFile(
          childPath,
          rootGuard,
          target,
          candidates,
          quota,
          logger,
        );
      }
    }
  }
}

/**
 * 查询 SQLite `skills` 表中受当前作用域影响的 Skill ID 与外部 `local_repo_path` 列表。
 *
 * @param database - SQLite 数据库实例
 * @param ownerUserId - 可选多用户归属作用域 ID
 * @returns 查询结果（若表存在且按用户过滤则 `scopedToOwner` 为 `true`）
 * @throws {Error} 底层 SQLite 查询异常时向上抛出由上层触发 Fail-Closed
 */
function querySkillDiskLocations(
  database: DatabaseAdapter.Database | undefined,
  ownerUserId: string | undefined,
): { scopedToOwner: boolean; rows: SkillRow[] } {
  if (!database) {
    return {
      scopedToOwner: false,
      rows: [],
    };
  }

  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skills'")
    .all() as NameRow[];
  if (tables.length === 0) {
    return {
      scopedToOwner: false,
      rows: [],
    };
  }

  const columns = new Set(
    (database.pragma("table_info(skills)") as NameRow[]).map((row) => row.name),
  );
  if (!columns.has("id")) {
    return {
      scopedToOwner: false,
      rows: [],
    };
  }

  let selectRepoExpr = "NULL AS local_repo_path";
  if (columns.has("local_repo_path")) {
    selectRepoExpr = "local_repo_path";
  }

  if (
    ownerUserId !== undefined &&
    ownerUserId.length > 0 &&
    columns.has("owner_user_id")
  ) {
    if (columns.has("visibility")) {
      const rows = database
        .prepare(
          `SELECT id, ${selectRepoExpr} FROM skills WHERE owner_user_id = ? OR owner_user_id IS NULL OR visibility = 'shared'`,
        )
        .all(ownerUserId) as SkillRow[];
      return {
        scopedToOwner: true,
        rows,
      };
    }

    const rows = database
      .prepare(
        `SELECT id, ${selectRepoExpr} FROM skills WHERE owner_user_id = ? OR owner_user_id IS NULL`,
      )
      .all(ownerUserId) as SkillRow[];
    return {
      scopedToOwner: true,
      rows,
    };
  }

  if (!columns.has("local_repo_path")) {
    return {
      scopedToOwner: false,
      rows: [],
    };
  }

  const rows = database
    .prepare(
      "SELECT id, local_repo_path FROM skills WHERE local_repo_path IS NOT NULL AND local_repo_path != ''",
    )
    .all() as SkillRow[];
  return {
    scopedToOwner: false,
    rows,
  };
}

/**
 * 若目标目录位于存储根目录内则返回根目录路径用于祖先防软链校验，否则返回 `undefined`。
 *
 * @param resolvedRoot - 规范存储根目录
 * @param targetPath - 待扫描目标目录
 * @returns 根目录护栏或 `undefined`
 * @throws {never} 本函数不抛出异常
 */
function resolveRootGuard(
  resolvedRoot: string,
  targetPath: string,
): string | undefined {
  if (isSameOrInsidePath(resolvedRoot, targetPath)) {
    return resolvedRoot;
  }

  return undefined;
}

/**
 * 盘点所有托管与外链 Skill 目录（含当前 `files/` 正文文档与 `.prompthub/versions/` 历史快照）的媒体引用。
 *
 * @param resolvedRoot - 规范存储根目录
 * @param options - 磁盘盘点入参
 * @param logger - 告警日志器
 * @returns 提取到的图片/视频引用集合与完整度状态
 * @throws {never} 所有异常收敛为 Fail-Closed 不完整标记
 */
function scanSkillDiskReferences(
  resolvedRoot: string,
  options: CollectDiskPromptMediaReferencesOptions,
  logger: DiskMediaScanLogger,
): {
  images: string[];
  videos: string[];
  incomplete: boolean;
  reasons: string[];
} {
  const target: ReferencedPromptMediaSet = {
    images: new Set<string>(),
    videos: new Set<string>(),
  };
  const quota: SkillScanQuotaState = {
    inspectedEntries: 0,
    scannedTextBytes: 0,
    incomplete: false,
    reasons: new Set<string>(),
  };

  const skillRoots: string[] = [];
  const seenRoots = new Set<string>();
  const addSkillRoot = (dirPath: string): void => {
    const resolved = path.resolve(dirPath);
    if (!seenRoots.has(resolved)) {
      seenRoots.add(resolved);
      skillRoots.push(resolved);
    }
  };

  if (options.skillsDir !== undefined && options.skillsDir.length > 0) {
    addSkillRoot(options.skillsDir);
  }
  addSkillRoot(path.join(resolvedRoot, "data", "skills"));
  addSkillRoot(path.join(resolvedRoot, "data", "skill-files"));
  addSkillRoot(path.join(resolvedRoot, "skills"));

  let skillLocations: { scopedToOwner: boolean; rows: SkillRow[] };
  try {
    skillLocations = querySkillDiskLocations(options.database, options.ownerUserId);
  } catch (error) {
    logger.warn(
      "[prompt-media-cleanup] Failed to query skill disk locations; skipping media cleanup conservatively",
      error,
    );
    return {
      images: [],
      videos: [],
      incomplete: true,
      reasons: ["skill-location-query-failed"],
    };
  }

  const dirsToScan: Array<{ dirPath: string; rootGuard: string | undefined }> = [];
  const seenScanDirs = new Set<string>();
  const enqueueScanDir = (
    dirPath: string,
    rootGuard: string | undefined,
  ): void => {
    const resolved = path.resolve(dirPath);
    if (seenScanDirs.has(resolved)) {
      return;
    }
    seenScanDirs.add(resolved);
    dirsToScan.push({
      dirPath: resolved,
      rootGuard,
    });
  };

  if (skillLocations.scopedToOwner) {
    // 校验已存在的技能根目录本身非软链，防止被替换后漏检
    for (const skillRoot of skillRoots) {
      if (!isSameOrInsidePath(resolvedRoot, skillRoot)) {
        continue;
      }

      try {
        assertStoragePathComponentsSafe(resolvedRoot, skillRoot);
      } catch (error) {
        if (!isNotFoundError(error)) {
          logger.warn(
            "[prompt-media-cleanup] Unsafe managed skill root; skipping media cleanup conservatively",
            error,
          );
          quota.incomplete = true;
          quota.reasons.add("skill-root-unsafe");
        }
      }
    }

    for (const row of skillLocations.rows) {
      for (const skillRoot of skillRoots) {
        const rootGuard = resolveRootGuard(resolvedRoot, skillRoot);
        enqueueScanDir(getManagedSkillPackagePath(row.id, skillRoot), rootGuard);
        enqueueScanDir(getSkillHistoryDirectory(row.id, skillRoot), rootGuard);
      }
      if (typeof row.local_repo_path === "string" && row.local_repo_path.length > 0) {
        const repoPath = path.resolve(row.local_repo_path);
        const rootGuard = resolveRootGuard(resolvedRoot, repoPath);
        enqueueScanDir(repoPath, rootGuard);
      }
    }
  } else {
    for (const skillRoot of skillRoots) {
      const rootGuard = resolveRootGuard(resolvedRoot, skillRoot);
      enqueueScanDir(skillRoot, rootGuard);
    }

    for (const row of skillLocations.rows) {
      if (typeof row.local_repo_path !== "string" || row.local_repo_path.length === 0) {
        continue;
      }
      const repoPath = path.resolve(row.local_repo_path);
      const alreadyInsideSkillRoot = skillRoots.some((skillRoot) =>
        isSameOrInsidePath(skillRoot, repoPath),
      );
      if (!alreadyInsideSkillRoot) {
        const rootGuard = resolveRootGuard(resolvedRoot, repoPath);
        enqueueScanDir(repoPath, rootGuard);
      }
    }
  }

  for (const item of dirsToScan) {
    walkSkillDirectory(
      item.dirPath,
      item.rootGuard,
      target,
      options.candidates,
      quota,
      logger,
    );
  }

  return {
    images: Array.from(target.images),
    videos: Array.from(target.videos),
    incomplete: quota.incomplete,
    reasons: Array.from(quota.reasons),
  };
}

/**
 * 统一盘点磁盘侧所有可能引用受管 Prompt 媒体的外部来源（历史磁盘设置文件 + Skill 磁盘正文与历史版本快照）。
 *
 * Fail-Closed 语义：
 * - 若历史磁盘设置文件因超限、软链或读取失败而盘点不完整，置 `incompleteImages = true`；
 * - 若 Skill 磁盘扫描因超限、软链、越界或读取失败而盘点不完整，同时置 `incompleteImages = true` 与 `incompleteVideos = true`；
 * - 调用方在任何受影响类别标记不完整时必须保守跳过该类别的物理删除。
 *
 * @param options - 存储根目录、可选数据库、Skill 根目录、归属用户 ID 与候选集
 * @returns 磁盘侧受保护媒体引用与分类型完整度标记
 * @throws {never} 本函数在内部收敛所有文件系统与查询异常
 */
export function collectDiskPromptMediaReferences(
  options: CollectDiskPromptMediaReferencesOptions,
): DiskPromptMediaScanResult {
  const logger = resolveLogger(options.logger);
  const resolvedRoot = path.resolve(options.rootPath);

  try {
    const rootStats = fs.lstatSync(resolvedRoot);
    if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
      logger.warn(
        "[prompt-media-cleanup] Storage root is not a safe regular directory; skipping media cleanup conservatively",
      );
      return {
        images: [],
        videos: [],
        incompleteImages: true,
        incompleteVideos: true,
        incompleteReasons: ["unsafe-storage-root"],
      };
    }
  } catch (error) {
    if (isNotFoundError(error)) {
      return {
        images: [],
        videos: [],
        incompleteImages: false,
        incompleteVideos: false,
        incompleteReasons: [],
      };
    }

    logger.warn(
      "[prompt-media-cleanup] Failed to stat storage root; skipping media cleanup conservatively",
      error,
    );
    return {
      images: [],
      videos: [],
      incompleteImages: true,
      incompleteVideos: true,
      incompleteReasons: ["storage-root-read-failed"],
    };
  }

  const settingsScan = scanLegacyDiskSettings(
    resolvedRoot,
    options.ownerUserId,
    options.candidates,
    logger,
  );
  const skillScan = scanSkillDiskReferences(resolvedRoot, options, logger);

  const images = new Set<string>(settingsScan.images);
  for (const image of skillScan.images) {
    images.add(image);
  }

  const incompleteReasons = new Set<string>(settingsScan.reasons);
  for (const reason of skillScan.reasons) {
    incompleteReasons.add(reason);
  }

  return {
    images: Array.from(images),
    videos: skillScan.videos,
    incompleteImages: settingsScan.incomplete || skillScan.incomplete,
    incompleteVideos: skillScan.incomplete,
    incompleteReasons: Array.from(incompleteReasons),
  };
}
