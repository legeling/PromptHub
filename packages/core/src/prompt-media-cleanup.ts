import fs from "node:fs";
import path from "node:path";
import {
  createEmptyPromptMediaFileSet,
  hasPromptMediaCandidates,
  normalizeLocalMediaFileName,
  resolveReclaimablePromptMedia,
  validateSafeMediaBaseFileName,
  type DatabaseAdapter,
  type PromptMediaFileSet,
  type PromptMediaKind,
} from "@prompthub/db";
import {
  acquireCanonicalPublicationLock,
  type CanonicalPublicationLock,
} from "./canonical-entry-publication-lock";
import { assertStoragePathComponentsSafe } from "./runtime-storage-context";
import { assertStorageMaintenanceAvailable } from "./storage-maintenance-intent";

/** 跨进程孤儿媒体回收锁的操作键，复用 `v0.7.1` 发布锁协议且独立于其他资源锁。 */
export const PROMPT_MEDIA_CLEANUP_OPERATION_KEY = "prompt-media-cleanup";

const MAX_LEGACY_SETTINGS_FILE_BYTES = 2 * 1024 * 1024;
const MAX_LEGACY_WEB_SETTINGS_FILES = 2000;
const ERRNO_ENOENT = "ENOENT";
const LEGACY_SETTINGS_RELATIVE_FILES = [
  path.join("config", "app.json"),
  "settings.json",
] as const;
const LEGACY_WEB_SETTINGS_RELATIVE_DIR = path.join("config", "settings");
const JSON_FILE_EXTENSION = ".json";

/** 单条候选媒体文件的回收处置结果。 */
export type PromptMediaRemovalDisposition =
  | "reclaimed"
  | "missing"
  | "skipped-referenced"
  | "skipped-unsafe"
  | "skipped-locked"
  | "failed";

/** 单条候选媒体文件的回收审计明细。 */
export interface PromptMediaCleanupEntry {
  kind: PromptMediaKind;
  fileName: string;
  disposition: PromptMediaRemovalDisposition;
  reason?: string;
}

/** 一次孤儿媒体回收执行结果汇总。 */
export interface PromptMediaCleanupResult {
  reclaimed: PromptMediaFileSet;
  entries: PromptMediaCleanupEntry[];
  skippedDueToLock: boolean;
}

/** 非阻断告警日志接口。 */
export interface PromptMediaCleanupLogger {
  warn(message: string, error?: unknown): void;
}

/** 单文件移除钩子返回状态。 */
export type PromptMediaFileRemovalOutcome = "reclaimed" | "missing";

interface ReclaimPromptMediaBaseOptions {
  database: DatabaseAdapter.Database;
  candidates: PromptMediaFileSet;
  imagesDir: string;
  videosDir: string;
  rootPath?: string;
  logger?: PromptMediaCleanupLogger;
}

/** 异步孤儿媒体回收选项（Desktop Main 等宿主使用）。 */
export interface ReclaimPromptMediaOptions extends ReclaimPromptMediaBaseOptions {
  removeFile?: (
    targetPath: string,
    kind: PromptMediaKind,
    fileName: string,
  ) => Promise<PromptMediaFileRemovalOutcome>;
}

/** 同步孤儿媒体回收选项（Self-Hosted Web / CLI 等宿主使用）。 */
export interface ReclaimPromptMediaSyncOptions
  extends ReclaimPromptMediaBaseOptions {
  removeFileSync?: (
    targetPath: string,
    kind: PromptMediaKind,
    fileName: string,
  ) => PromptMediaFileRemovalOutcome;
}

interface CandidateItem {
  kind: PromptMediaKind;
  fileName: string;
}

type SafeTargetResolution =
  | { status: "ready"; resolvedPath: string }
  | { status: "missing" }
  | { status: "unsafe"; reason: string };

/**
 * 提取错误对象的 POSIX 错误码。
 *
 * @param error - 捕获到的异常对象
 * @returns 错误码字符串；无法识别时返回空字符串
 * @throws {never} 本函数不抛出异常
 */
export function getErrnoCode(error: unknown): string {
  if (error instanceof Error && "code" in error) {
    const rawCode = (error as NodeJS.ErrnoException).code;
    if (typeof rawCode === "string") {
      return rawCode;
    }
  }

  return "";
}

/**
 * 判断异常是否表示目标文件已不存在（`ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 为 `ENOENT` 时返回 `true`
 * @throws {never} 本函数不抛出异常
 */
export function isMissingFileError(error: unknown): boolean {
  return getErrnoCode(error) === ERRNO_ENOENT;
}

/**
 * 解析调用方日志器；未传入时默认回落至 `console`。
 *
 * @param logger - 可选自定义日志器
 * @returns 可用的告警日志器
 * @throws {never} 本函数不抛出异常
 */
function resolveLogger(
  logger: PromptMediaCleanupLogger | undefined,
): PromptMediaCleanupLogger {
  if (logger) {
    return logger;
  }

  return console;
}

/**
 * 将 `PromptMediaFileSet` 展平为有序 `(kind, fileName)` 列表。
 *
 * @param candidates - 候选媒体集合
 * @returns 展平后的候选列表
 * @throws {never} 本函数不抛出异常
 */
function flattenCandidates(candidates: PromptMediaFileSet): CandidateItem[] {
  const items: CandidateItem[] = [];

  for (const fileName of candidates.images) {
    items.push({
      kind: "images",
      fileName,
    });
  }

  for (const fileName of candidates.videos) {
    items.push({
      kind: "videos",
      fileName,
    });
  }

  return items;
}

/**
 * 判断指定路径是否为磁盘上已存在的非符号链接目录。
 *
 * @param dirPath - 待检查目录路径
 * @returns 为已存在的普通目录时返回 `true`
 * @throws {never} 探测失败时保守返回 `false`
 */
function isExistingRegularDirectory(dirPath: string): boolean {
  try {
    const stats = fs.lstatSync(dirPath);
    return !stats.isSymbolicLink() && stats.isDirectory();
  } catch {
    return false;
  }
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

/**
 * 从单个历史磁盘设置文件中提取外观背景图引用；损坏 JSON 按候选集保守子串保护。
 *
 * @param rootPath - 存储根目录
 * @param filePath - 历史设置文件绝对路径
 * @param candidates - 可选候选媒体集合
 * @param protectedImages - 汇总写入的受保护图片集合
 * @param logger - 告警日志器
 * @throws {never} 读取或解析失败时仅记录告警，不向外抛出
 */
function collectBackgroundImagesFromSettingsFile(
  rootPath: string,
  filePath: string,
  candidates: PromptMediaFileSet | undefined,
  protectedImages: Set<string>,
  logger: PromptMediaCleanupLogger,
): void {
  try {
    assertStoragePathComponentsSafe(rootPath, filePath);
    const stats = fs.lstatSync(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return;
    }

    if (stats.size > MAX_LEGACY_SETTINGS_FILE_BYTES) {
      logger.warn(
        `[prompt-media-cleanup] Skipped oversized legacy settings file: ${path.basename(filePath)}`,
      );
      return;
    }

    const rawText = fs.readFileSync(filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      if (candidates) {
        const lowerRaw = rawText.toLowerCase();
        for (const image of candidates.images) {
          if (lowerRaw.includes(image.toLowerCase())) {
            protectedImages.add(image);
          }
        }
      }
      logger.warn(
        `[prompt-media-cleanup] Legacy settings file is not valid JSON; applied conservative protection: ${path.basename(filePath)}`,
      );
      return;
    }

    for (const rawName of extractBackgroundImageValuesFromSettingsObject(
      parsed,
    )) {
      const normalized = normalizeLocalMediaFileName(rawName, "images");
      if (normalized !== null) {
        protectedImages.add(normalized);
      }
    }
  } catch (error) {
    if (isMissingFileError(error)) {
      return;
    }

    logger.warn(
      `[prompt-media-cleanup] Failed to inspect legacy settings file: ${path.basename(filePath)}`,
      error,
    );
  }
}

/**
 * 盘点存储根目录下可能残留的未迁移设置持久化文件中的外观背景图引用。
 *
 * 覆盖历史桌面 `config/app.json`、`settings.json` 及历史 Web `config/settings/*.json`，
 * 与 SQLite `settings` / `user_settings` 共同构成外观背景图零误删防线。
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
  logger?: PromptMediaCleanupLogger,
): string[] {
  const resolvedRoot = path.resolve(rootPath);
  if (!isExistingRegularDirectory(resolvedRoot)) {
    return [];
  }

  const activeLogger = resolveLogger(logger);
  const protectedImages = new Set<string>();

  for (const relativeFile of LEGACY_SETTINGS_RELATIVE_FILES) {
    collectBackgroundImagesFromSettingsFile(
      resolvedRoot,
      path.join(resolvedRoot, relativeFile),
      candidates,
      protectedImages,
      activeLogger,
    );
  }

  const legacyWebDir = path.join(resolvedRoot, LEGACY_WEB_SETTINGS_RELATIVE_DIR);
  try {
    assertStoragePathComponentsSafe(resolvedRoot, legacyWebDir);
    if (isExistingRegularDirectory(legacyWebDir)) {
      const entries = fs.readdirSync(legacyWebDir, { withFileTypes: true });
      let inspectedCount = 0;
      for (const entry of entries) {
        if (inspectedCount >= MAX_LEGACY_WEB_SETTINGS_FILES) {
          break;
        }

        if (
          entry.isSymbolicLink() ||
          !entry.isFile() ||
          !entry.name.toLowerCase().endsWith(JSON_FILE_EXTENSION)
        ) {
          continue;
        }

        inspectedCount += 1;
        collectBackgroundImagesFromSettingsFile(
          resolvedRoot,
          path.join(legacyWebDir, entry.name),
          candidates,
          protectedImages,
          activeLogger,
        );
      }
    }
  } catch (error) {
    if (!isMissingFileError(error)) {
      activeLogger.warn(
        "[prompt-media-cleanup] Failed to inspect legacy web settings directory",
        error,
      );
    }
  }

  return Array.from(protectedImages);
}

/**
 * 校验目标路径是否严格位于指定存储根目录内部（不含目录穿越）。
 *
 * @param rootPath - 存储根目录
 * @param targetPath - 目标绝对路径
 * @returns 位于根目录内返回 `true`
 * @throws {never} 本函数仅执行纯路径计算，不抛出异常
 */
function isPathInsideRoot(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(path.resolve(rootPath), path.resolve(targetPath));
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return false;
  }

  return true;
}

/**
 * 对待回收媒体文件执行完整路径安全与符号链接逃逸校验。
 *
 * 依次验证：基础文件名白名单、受管基目录非软链、词法路径边界、
 * `rootPath` 下全祖先链无软链、目标 `lstat` 非软链常规文件，以及 `realpath` 二次包含校验。
 *
 * @param baseDir - `assets/images` 或 `assets/videos` 目录路径
 * @param fileName - 待回收文件名
 * @param rootPath - 可选存储根目录（存在时校验全祖先组件无软链）
 * @returns 校验结果（可安全删除 / 已缺失 / 不安全拒绝）
 * @throws {never} 所有路径与文件系统校验错误均收敛为结构化状态返回
 */
function resolveSafeMediaTargetPath(
  baseDir: string,
  fileName: string,
  rootPath?: string,
): SafeTargetResolution {
  const safeName = validateSafeMediaBaseFileName(fileName);
  if (safeName === null) {
    return {
      status: "unsafe",
      reason: "unsafe-file-name",
    };
  }

  const resolvedBase = path.resolve(baseDir);
  let baseStats: fs.Stats;
  try {
    baseStats = fs.lstatSync(resolvedBase);
  } catch (error) {
    if (isMissingFileError(error)) {
      return { status: "missing" };
    }

    return {
      status: "unsafe",
      reason: "unreadable-base-dir",
    };
  }

  if (baseStats.isSymbolicLink() || !baseStats.isDirectory()) {
    return {
      status: "unsafe",
      reason: "unsafe-base-dir",
    };
  }

  const resolvedTarget = path.resolve(resolvedBase, safeName);
  const lexicalRelative = path.relative(resolvedBase, resolvedTarget);
  if (
    lexicalRelative !== safeName ||
    lexicalRelative.startsWith("..") ||
    path.isAbsolute(lexicalRelative)
  ) {
    return {
      status: "unsafe",
      reason: "lexical-path-escape",
    };
  }

  if (rootPath !== undefined && isPathInsideRoot(rootPath, resolvedTarget)) {
    try {
      assertStoragePathComponentsSafe(rootPath, resolvedTarget);
    } catch {
      return {
        status: "unsafe",
        reason: "unsafe-storage-ancestor",
      };
    }
  }

  let targetStats: fs.Stats;
  try {
    targetStats = fs.lstatSync(resolvedTarget);
  } catch (error) {
    if (isMissingFileError(error)) {
      return { status: "missing" };
    }

    return {
      status: "unsafe",
      reason: "unreadable-target",
    };
  }

  if (targetStats.isSymbolicLink()) {
    return {
      status: "unsafe",
      reason: "symlink-target",
    };
  }

  if (!targetStats.isFile()) {
    return {
      status: "unsafe",
      reason: "non-regular-file",
    };
  }

  let realBase: string;
  let realTarget: string;
  try {
    realBase = fs.realpathSync(resolvedBase);
    realTarget = fs.realpathSync(resolvedTarget);
  } catch (error) {
    if (isMissingFileError(error)) {
      return { status: "missing" };
    }

    return {
      status: "unsafe",
      reason: "realpath-failed",
    };
  }

  const realRelative = path.relative(realBase, realTarget);
  if (
    path.dirname(realTarget) !== realBase ||
    realRelative.toLowerCase() !== safeName.toLowerCase() ||
    realRelative.includes("/") ||
    realRelative.includes("\\")
  ) {
    return {
      status: "unsafe",
      reason: "realpath-escape",
    };
  }

  return {
    status: "ready",
    resolvedPath: realTarget,
  };
}

/**
 * 在执行回收前尝试检查存储维护状态并获取跨进程媒体清理锁。
 *
 * 维护锁繁忙或另一进程正持有清理锁时返回 `acquired: false`，安全跳过本次文件清理而不阻断 DB 事务。
 *
 * @param rootPath - 可选存储根目录
 * @param logger - 告警日志器
 * @returns 锁获取状态与租约句柄
 * @throws {never} 维护锁与发布锁异常均收敛为告警日志
 */
function tryAcquireCleanupLock(
  rootPath: string | undefined,
  logger: PromptMediaCleanupLogger,
): { acquired: boolean; lock: CanonicalPublicationLock | null } {
  if (rootPath === undefined) {
    return {
      acquired: true,
      lock: null,
    };
  }

  const resolvedRoot = path.resolve(rootPath);
  if (!isExistingRegularDirectory(resolvedRoot)) {
    return {
      acquired: true,
      lock: null,
    };
  }

  try {
    assertStorageMaintenanceAvailable(resolvedRoot);
  } catch (error) {
    logger.warn(
      "[prompt-media-cleanup] Skipped media cleanup because storage maintenance is active",
      error,
    );
    return {
      acquired: false,
      lock: null,
    };
  }

  try {
    const lock = acquireCanonicalPublicationLock({
      rootPath: resolvedRoot,
      operationKey: PROMPT_MEDIA_CLEANUP_OPERATION_KEY,
    });
    return {
      acquired: true,
      lock,
    };
  } catch (error) {
    logger.warn(
      "[prompt-media-cleanup] Skipped media cleanup because cross-process lock is busy",
      error,
    );
    return {
      acquired: false,
      lock: null,
    };
  }
}

/**
 * 释放已持有的跨进程媒体清理锁，不掩盖调用方主流程结果。
 *
 * @param lock - 跨进程锁句柄
 * @param logger - 告警日志器
 * @throws {never} 解锁异常仅记录告警，不向外抛出
 */
function releaseCleanupLockQuietly(
  lock: CanonicalPublicationLock | null,
  logger: PromptMediaCleanupLogger,
): void {
  if (lock === null) {
    return;
  }

  const releaseResult = lock.tryRelease();
  if (!releaseResult.released) {
    logger.warn(
      "[prompt-media-cleanup] Failed to release cross-process cleanup lock",
      releaseResult.error,
    );
  }
}

/**
 * 构造因锁繁忙跳过全部候选时的结果对象。
 *
 * @param items - 展平后的候选列表
 * @returns 标记 `skippedDueToLock: true` 的清理结果
 * @throws {never} 本函数不抛出异常
 */
function buildLockedSkipResult(items: CandidateItem[]): PromptMediaCleanupResult {
  const entries: PromptMediaCleanupEntry[] = [];
  for (const item of items) {
    entries.push({
      kind: item.kind,
      fileName: item.fileName,
      disposition: "skipped-locked",
      reason: "storage-lock-busy",
    });
  }

  return {
    reclaimed: createEmptyPromptMediaFileSet(),
    entries,
    skippedDueToLock: true,
  };
}

/**
 * 将本次候选集拆分为「确认零引用的可回收项」与「前置跳过条目（非法文件名 / 仍被全库引用）」。
 *
 * @param database - SQLite 数据库实例
 * @param candidates - 本次解绑候选集合
 * @param rootPath - 可选存储根目录
 * @param logger - 告警日志器
 * @returns 待删除项列表与前置跳过审计条目
 * @throws {Error} 底层 SQLite 查询异常时向上传播，由外层统一非阻断捕获
 */
function planMediaCleanup(
  database: DatabaseAdapter.Database,
  candidates: PromptMediaFileSet,
  rootPath: string | undefined,
  logger: PromptMediaCleanupLogger,
): {
  toRemove: CandidateItem[];
  preEntries: PromptMediaCleanupEntry[];
} {
  const sanitized = createEmptyPromptMediaFileSet();
  const preEntries: PromptMediaCleanupEntry[] = [];
  const seenKeys = new Set<string>();

  for (const item of flattenCandidates(candidates)) {
    const safeName = validateSafeMediaBaseFileName(item.fileName);
    if (safeName === null) {
      logger.warn(
        `[prompt-media-cleanup] Refused unsafe media filename (${item.kind}): ${item.fileName}`,
      );
      preEntries.push({
        kind: item.kind,
        fileName: item.fileName,
        disposition: "skipped-unsafe",
        reason: "unsafe-file-name",
      });
      continue;
    }

    const dedupeKey = `${item.kind}\u0000${safeName.toLowerCase()}`;
    if (seenKeys.has(dedupeKey)) {
      continue;
    }
    seenKeys.add(dedupeKey);

    if (item.kind === "images") {
      sanitized.images.push(safeName);
    } else {
      sanitized.videos.push(safeName);
    }
  }

  if (!hasPromptMediaCandidates(sanitized)) {
    return {
      toRemove: [],
      preEntries,
    };
  }

  let extraProtectedImages: string[] = [];
  if (rootPath !== undefined) {
    extraProtectedImages = collectDiskSettingsBackgroundImages(
      rootPath,
      sanitized,
      logger,
    );
  }

  const reclaimable = resolveReclaimablePromptMedia(database, sanitized, {
    images: extraProtectedImages,
    videos: [],
  });
  const allowedKeys = new Set<string>();
  for (const image of reclaimable.images) {
    allowedKeys.add(`images\u0000${image.toLowerCase()}`);
  }
  for (const video of reclaimable.videos) {
    allowedKeys.add(`videos\u0000${video.toLowerCase()}`);
  }

  const toRemove: CandidateItem[] = [];
  for (const item of flattenCandidates(sanitized)) {
    const key = `${item.kind}\u0000${item.fileName.toLowerCase()}`;
    if (allowedKeys.has(key)) {
      toRemove.push(item);
    } else {
      preEntries.push({
        kind: item.kind,
        fileName: item.fileName,
        disposition: "skipped-referenced",
        reason: "still-referenced",
      });
    }
  }

  return {
    toRemove,
    preEntries,
  };
}

/**
 * 校验单条待删除候选的磁盘边界，若已缺失或不安全则直接记录审计条目并返回 `null`。
 *
 * @param item - 待删除媒体项
 * @param options - 回收配置（提供 `imagesDir`、`videosDir`、`rootPath`）
 * @param logger - 告警日志器
 * @param entries - 审计条目输出数组
 * @returns 通过全部边界校验的规范绝对路径；跳过时返回 `null`
 * @throws {never} 本函数不向外抛出异常
 */
function resolveVerifiedTargetOrRecordSkip(
  item: CandidateItem,
  options: ReclaimPromptMediaBaseOptions,
  logger: PromptMediaCleanupLogger,
  entries: PromptMediaCleanupEntry[],
): string | null {
  let baseDir = options.imagesDir;
  if (item.kind === "videos") {
    baseDir = options.videosDir;
  }

  const resolution = resolveSafeMediaTargetPath(
    baseDir,
    item.fileName,
    options.rootPath,
  );
  if (resolution.status === "missing") {
    entries.push({
      kind: item.kind,
      fileName: item.fileName,
      disposition: "missing",
    });
    return null;
  }

  if (resolution.status === "unsafe") {
    logger.warn(
      `[prompt-media-cleanup] Refused unsafe media target (${item.kind}/${item.fileName}): ${resolution.reason}`,
    );
    entries.push({
      kind: item.kind,
      fileName: item.fileName,
      disposition: "skipped-unsafe",
      reason: resolution.reason,
    });
    return null;
  }

  return resolution.resolvedPath;
}

/**
 * 将单次移除成功结果写入 `reclaimed` 汇总与审计明细。
 *
 * @param item - 已处理的媒体项
 * @param outcome - 移除钩子返回状态
 * @param reclaimed - 成功回收文件名汇总
 * @param entries - 审计条目数组
 * @throws {never} 本函数不抛出异常
 */
function recordRemovalOutcome(
  item: CandidateItem,
  outcome: PromptMediaFileRemovalOutcome,
  reclaimed: PromptMediaFileSet,
  entries: PromptMediaCleanupEntry[],
): void {
  if (outcome === "missing") {
    entries.push({
      kind: item.kind,
      fileName: item.fileName,
      disposition: "missing",
    });
    return;
  }

  if (item.kind === "images") {
    reclaimed.images.push(item.fileName);
  } else {
    reclaimed.videos.push(item.fileName);
  }
  entries.push({
    kind: item.kind,
    fileName: item.fileName,
    disposition: "reclaimed",
  });
}

/**
 * 将单文件移除异常按幂等缺失或非阻断失败记入审计明细与告警日志。
 *
 * @param item - 失败的媒体项
 * @param error - 捕获到的异常
 * @param logger - 告警日志器
 * @param entries - 审计条目数组
 * @throws {never} 本函数不向外抛出异常
 */
function recordRemovalError(
  item: CandidateItem,
  error: unknown,
  logger: PromptMediaCleanupLogger,
  entries: PromptMediaCleanupEntry[],
): void {
  if (isMissingFileError(error)) {
    entries.push({
      kind: item.kind,
      fileName: item.fileName,
      disposition: "missing",
    });
    return;
  }

  const errorCode = getErrnoCode(error);
  logger.warn(
    `[prompt-media-cleanup] Failed to reclaim ${item.kind}/${item.fileName}`,
    error,
  );
  entries.push({
    kind: item.kind,
    fileName: item.fileName,
    disposition: "failed",
    reason: errorCode || "remove-failed",
  });
}

/**
 * 默认异步文件移除实现（供未注入系统回收站的异步宿主使用）。
 *
 * @param targetPath - 已通过边界与非软链校验的目标文件路径
 * @returns 移除结果（`reclaimed` 或 `missing`）
 * @throws {Error} 遇到权限或文件锁定等非 `ENOENT` 错误时向上抛出交由调用方记录告警
 */
async function defaultRemoveFileAsync(
  targetPath: string,
): Promise<PromptMediaFileRemovalOutcome> {
  try {
    await fs.promises.unlink(targetPath);
    return "reclaimed";
  } catch (error) {
    if (isMissingFileError(error)) {
      return "missing";
    }

    throw error;
  }
}

/**
 * 默认同步文件移除实现（供 Self-Hosted Web 与 CLI 使用）。
 *
 * @param targetPath - 已通过边界与非软链校验的目标文件路径
 * @returns 移除结果（`reclaimed` 或 `missing`）
 * @throws {Error} 遇到权限或文件锁定等非 `ENOENT` 错误时向上抛出交由调用方记录告警
 */
function defaultRemoveFileSync(targetPath: string): PromptMediaFileRemovalOutcome {
  try {
    fs.unlinkSync(targetPath);
    return "reclaimed";
  } catch (error) {
    if (isMissingFileError(error)) {
      return "missing";
    }

    throw error;
  }
}

/**
 * 异步安全回收「本次解绑且全库零引用」的孤儿媒体文件（Desktop Main 共享核心入口）。
 *
 * @param options - 数据库、解绑候选集、受管目录、可选根目录与自定义移除器
 * @returns 结构化回收审计结果
 * @throws {never} 所有异常均在边界收敛为告警并安全返回，不阻断主流程
 */
export async function reclaimUnreferencedPromptMedia(
  options: ReclaimPromptMediaOptions,
): Promise<PromptMediaCleanupResult> {
  if (!hasPromptMediaCandidates(options.candidates)) {
    return {
      reclaimed: createEmptyPromptMediaFileSet(),
      entries: [],
      skippedDueToLock: false,
    };
  }

  const logger = resolveLogger(options.logger);
  const lockState = tryAcquireCleanupLock(options.rootPath, logger);
  if (!lockState.acquired) {
    return buildLockedSkipResult(flattenCandidates(options.candidates));
  }

  const reclaimed = createEmptyPromptMediaFileSet();
  const entries: PromptMediaCleanupEntry[] = [];

  try {
    const plan = planMediaCleanup(
      options.database,
      options.candidates,
      options.rootPath,
      logger,
    );
    entries.push(...plan.preEntries);

    const remover = options.removeFile ?? defaultRemoveFileAsync;
    for (const item of plan.toRemove) {
      const targetPath = resolveVerifiedTargetOrRecordSkip(
        item,
        options,
        logger,
        entries,
      );
      if (targetPath === null) {
        continue;
      }

      try {
        const outcome = await remover(targetPath, item.kind, item.fileName);
        recordRemovalOutcome(item, outcome, reclaimed, entries);
      } catch (error) {
        recordRemovalError(item, error, logger, entries);
      }
    }
  } catch (error) {
    logger.warn(
      "[prompt-media-cleanup] Unexpected error during media cleanup; DB change preserved",
      error,
    );
  } finally {
    releaseCleanupLockQuietly(lockState.lock, logger);
  }

  return {
    reclaimed,
    entries,
    skippedDueToLock: false,
  };
}

/**
 * 同步安全回收「本次解绑且全库零引用」的孤儿媒体文件（Self-Hosted Web 与 CLI 共享核心入口）。
 *
 * @param options - 数据库、解绑候选集、受管目录、可选根目录与自定义同步移除器
 * @returns 结构化回收审计结果
 * @throws {never} 所有异常均在边界收敛为告警并安全返回，不阻断主流程
 */
export function reclaimUnreferencedPromptMediaSync(
  options: ReclaimPromptMediaSyncOptions,
): PromptMediaCleanupResult {
  if (!hasPromptMediaCandidates(options.candidates)) {
    return {
      reclaimed: createEmptyPromptMediaFileSet(),
      entries: [],
      skippedDueToLock: false,
    };
  }

  const logger = resolveLogger(options.logger);
  const lockState = tryAcquireCleanupLock(options.rootPath, logger);
  if (!lockState.acquired) {
    return buildLockedSkipResult(flattenCandidates(options.candidates));
  }

  const reclaimed = createEmptyPromptMediaFileSet();
  const entries: PromptMediaCleanupEntry[] = [];

  try {
    const plan = planMediaCleanup(
      options.database,
      options.candidates,
      options.rootPath,
      logger,
    );
    entries.push(...plan.preEntries);

    const remover = options.removeFileSync ?? defaultRemoveFileSync;
    for (const item of plan.toRemove) {
      const targetPath = resolveVerifiedTargetOrRecordSkip(
        item,
        options,
        logger,
        entries,
      );
      if (targetPath === null) {
        continue;
      }

      try {
        const outcome = remover(targetPath, item.kind, item.fileName);
        recordRemovalOutcome(item, outcome, reclaimed, entries);
      } catch (error) {
        recordRemovalError(item, error, logger, entries);
      }
    }
  } catch (error) {
    logger.warn(
      "[prompt-media-cleanup] Unexpected error during media cleanup; DB change preserved",
      error,
    );
  } finally {
    releaseCleanupLockQuietly(lockState.lock, logger);
  }

  return {
    reclaimed,
    entries,
    skippedDueToLock: false,
  };
}
