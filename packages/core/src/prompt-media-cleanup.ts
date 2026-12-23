import fs from "node:fs";
import path from "node:path";
import {
  createEmptyPromptMediaFileSet,
  hasPromptMediaCandidates,
  normalizeMediaComparisonKey,
  resolveReclaimablePromptMedia,
  tryAcquirePromptMediaReclaimLock,
  withoutMediaBusyWait,
  PromptMediaReclaimConflictError,
  type PromptMediaReclaimLockHandle,
  validateSafeMediaBaseFileName,
  type DatabaseAdapter,
  type PromptMediaFileSet,
  type PromptMediaKind,
  type PromptMediaReclaimReceiptOutcome,
} from "@prompthub/db";
import { validateMediaReferenceName } from "@prompthub/db/prompt-media-parser";
import {
  acquireCanonicalPublicationLock,
  type CanonicalPublicationLock,
} from "./canonical-entry-publication-lock";
import {
  collectDiskPromptMediaReferences,
  collectDiskSettingsBackgroundImages,
  type CollectDiskPromptMediaReferencesOptions,
  type DiskPromptMediaScanResult,
} from "./prompt-media-disk-references";
import { assertStoragePathComponentsSafe } from "./runtime-storage-context";
import { assertStorageMaintenanceAvailable } from "./storage-maintenance-intent";

export {
  collectDiskPromptMediaReferences,
  collectDiskSettingsBackgroundImages,
  type CollectDiskPromptMediaReferencesOptions,
  type DiskPromptMediaScanResult,
};

/** 跨进程孤儿媒体回收锁的操作键，复用 `v0.7.1` 发布锁协议且独立于其他资源锁。 */
export const PROMPT_MEDIA_CLEANUP_OPERATION_KEY = "prompt-media-cleanup";

const IMAGE_KIND = "images";
const VIDEO_KIND = "videos";
const ERRNO_ENOENT = "ENOENT";
const WRITER_YIELD = "writer-priority-yield";
const MAINTENANCE = "storage-maintenance-active";
const INCOMPLETE = "reverify-failed";
const BUSY = "media-lock-busy";
const READY = "ready";
const UNSAFE = "unsafe";
const SKIP_REASON = {
  invalidName: "unsafe-file-name",
  unreadableBase: "unreadable-base-dir",
  unsafeBase: "unsafe-base-dir",
  escape: "lexical-path-escape",
  ancestor: "unsafe-storage-ancestor",
  unreadable: "unreadable-target",
  symlink: "symlink-target",
  notFile: "non-regular-file",
  realPath: "realpath-failed",
  outside: "realpath-escape",
  storageBusy: "storage-lock-busy",
  incomplete: "incomplete-disk-inventory",
  referenced: "still-referenced",
} as const;
const REMOVAL_FAILED = "remove-failed";
const INVENTORY_CHANGED = "inventory-changed";
const UNVERIFIED_REFERENCE = "unverified-media-reference";
const UNKNOWN_INODE = 0n;
const SINGLE_LINK = 1n;
const OUTCOME = {
  removed: "reclaimed",
  missing: "missing",
  locked: "skipped-locked",
  referenced: "skipped-referenced",
  incomplete: "skipped-incomplete",
  unsafe: "skipped-unsafe",
  failed: "failed",
} as const;

/** 单条候选媒体文件的回收处置结果。 */
export type PromptMediaRemovalDisposition = (typeof OUTCOME)[keyof typeof OUTCOME];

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
  skippedDueToIncompleteInventory: boolean;
}

/** 非阻断告警日志接口。 */
export interface PromptMediaCleanupLogger {
  warn(message: string, error?: unknown): void;
}

/** 单文件移除钩子返回状态。 */
export type PromptMediaFileRemovalOutcome = Exclude<
  PromptMediaRemovalDisposition,
  typeof OUTCOME.failed
>;

/** 单条候选在发起移除前即时复核的结果状态。 */
export type PromptMediaCandidateReverification =
  | { status: "ready" }
  | { status: "skipped-referenced"; reason: string }
  | { status: "skipped-incomplete"; reason: string }
  | { status: "skipped-locked"; reason: string }
  | { status: "skipped-unsafe"; reason: string };

/** 单条候选即时复核选项。 */
export interface ReverifyPromptMediaCandidateOptions {
  database: DatabaseAdapter.Database;
  imagesDir: string;
  videosDir: string;
  rootPath?: string;
  skillsDir?: string;
  ownerUserId?: string;
  logger?: PromptMediaCleanupLogger;
}

interface ReclaimPromptMediaBaseOptions {
  database: DatabaseAdapter.Database;
  candidates: PromptMediaFileSet;
  imagesDir: string;
  videosDir: string;
  rootPath?: string;
  skillsDir?: string;
  ownerUserId?: string;
  logger?: PromptMediaCleanupLogger;
}

/** 异步孤儿媒体回收选项（Desktop Main 等宿主使用）。 */
export interface ReclaimPromptMediaOptions extends ReclaimPromptMediaBaseOptions {
  /** 平台明确不支持废纸篓时才允许复核后直接移除私有暂存。 */
  isTrashUnsupported?: (error: unknown) => boolean;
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
      kind: IMAGE_KIND,
      fileName,
    });
  }

  for (const fileName of candidates.videos) {
    items.push({
      kind: VIDEO_KIND,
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
      status: UNSAFE,
      reason: SKIP_REASON.invalidName,
    };
  }

  const resolvedBase = path.resolve(baseDir);
  let baseStats: fs.Stats;
  try {
    baseStats = fs.lstatSync(resolvedBase);
  } catch (error) {
    if (isMissingFileError(error)) {
      return { status: OUTCOME.missing };
    }

    return {
      status: UNSAFE,
      reason: SKIP_REASON.unreadableBase,
    };
  }

  if (baseStats.isSymbolicLink() || !baseStats.isDirectory()) {
    return {
      status: UNSAFE,
      reason: SKIP_REASON.unsafeBase,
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
      status: UNSAFE,
      reason: SKIP_REASON.escape,
    };
  }

  if (rootPath !== undefined && isPathInsideRoot(rootPath, resolvedTarget)) {
    try {
      assertStoragePathComponentsSafe(rootPath, resolvedTarget);
    } catch {
      return {
        status: UNSAFE,
        reason: SKIP_REASON.ancestor,
      };
    }
  }

  let targetStats: fs.Stats;
  try {
    targetStats = fs.lstatSync(resolvedTarget);
  } catch (error) {
    if (isMissingFileError(error)) {
      return { status: OUTCOME.missing };
    }

    return {
      status: UNSAFE,
      reason: SKIP_REASON.unreadable,
    };
  }

  if (targetStats.isSymbolicLink()) {
    return {
      status: UNSAFE,
      reason: SKIP_REASON.symlink,
    };
  }

  if (!targetStats.isFile() || targetStats.nlink !== 1) {
    return {
      status: UNSAFE,
      reason: SKIP_REASON.notFile,
    };
  }

  let realBase: string;
  let realTarget: string;
  try {
    realBase = fs.realpathSync(resolvedBase);
    realTarget = fs.realpathSync(resolvedTarget);
  } catch (error) {
    if (isMissingFileError(error)) {
      return { status: OUTCOME.missing };
    }

    return {
      status: UNSAFE,
      reason: SKIP_REASON.realPath,
    };
  }

  const realRelative = path.relative(realBase, realTarget);
  if (
    path.dirname(realTarget) !== realBase ||
    normalizeMediaComparisonKey(realRelative) !==
      normalizeMediaComparisonKey(safeName) ||
    realRelative.includes("/") ||
    realRelative.includes("\\")
  ) {
    return {
      status: UNSAFE,
      reason: SKIP_REASON.outside,
    };
  }

  return {
    status: READY,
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
      disposition: OUTCOME.locked,
      reason: SKIP_REASON.storageBusy,
    });
  }

  return {
    reclaimed: createEmptyPromptMediaFileSet(),
    entries,
    skippedDueToLock: true,
    skippedDueToIncompleteInventory: false,
  };
}

/**
 * 仅在单项复核时访问已验证的同属主目录。不同拼写可能是同一目录项，
 * 暂存后也在同卷私有目录用原名查找，不能因公开路径已经消失就放行。
 * @throws {Error} 目录被替换、身份不可用或读取失败时停止处置。确实不存在的裸名不占用文件。
 */
function hasLiveFileAlias(
  file: string,
  names: ReadonlySet<string>,
): boolean {
  const directory = path.dirname(file);
  if (!isExistingRegularDirectory(directory) || fs.realpathSync(directory) !== directory) {
    throw new Error(UNVERIFIED_REFERENCE);
  }
  const source = fs.lstatSync(file, { bigint: true });
  if (!source.isFile() || source.ino === UNKNOWN_INODE || source.nlink !== SINGLE_LINK) {
    throw new Error(UNVERIFIED_REFERENCE);
  }

  for (const name of names) {
    if (!validateMediaReferenceName(name)) {
      throw new Error(UNVERIFIED_REFERENCE);
    }
    const ref = fs.lstatSync(path.join(directory, name), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (!ref) {
      continue;
    }
    if (!ref.isFile() || ref.ino === UNKNOWN_INODE) {
      throw new Error(UNVERIFIED_REFERENCE);
    }
    if (ref.dev === source.dev && ref.ino === source.ino) {
      return true;
    }
  }
  return false;
}

/**
 * 将本次候选集拆分为「确认零引用的可回收项」与「前置跳过条目（非法文件名 / 盘点不完整 / 仍被全库引用）」。
 *
 * Fail-Closed 语义：只要历史磁盘设置文件或 Skill 磁盘盘点因超限、软链或读取失败而不完整，
 * 受影响媒体分类（`images` 或 `images`+`videos`）一律跳过物理删除并记录告警，绝不在不完整视图下删文件。
 *
 * @param options - 回收配置（提供 `database`、`candidates`、`rootPath`、`skillsDir`、`ownerUserId`）
 * @param logger - 告警日志器
 * @param verifiedFile - 单项复核时的已验证原件或暂存路径，批量初筛不访问未经检查的目录
 * @returns 待删除项列表、前置跳过审计条目及是否存在不完整盘点跳过
 * @throws {Error} 底层 SQLite 查询异常时向上传播，由外层统一非阻断捕获
 */
function planMediaCleanup(
  options: ReclaimPromptMediaBaseOptions,
  logger: PromptMediaCleanupLogger,
  verifiedFile?: string,
): {
  toRemove: CandidateItem[];
  preEntries: PromptMediaCleanupEntry[];
  skippedDueToIncompleteInventory: boolean;
} {
  const sanitized = createEmptyPromptMediaFileSet();
  const preEntries: PromptMediaCleanupEntry[] = [];
  const seenKeys = new Set<string>();

  for (const item of flattenCandidates(options.candidates)) {
    const safeName = validateSafeMediaBaseFileName(item.fileName);
    if (safeName === null) {
      logger.warn(
        `[prompt-media-cleanup] Refused unsafe media filename (${item.kind}): ${item.fileName}`,
      );
      preEntries.push({
        kind: item.kind,
        fileName: item.fileName,
        disposition: OUTCOME.unsafe,
        reason: SKIP_REASON.invalidName,
      });
      continue;
    }

    const dedupeKey = `${item.kind}\u0000${normalizeMediaComparisonKey(safeName)}`;
    if (seenKeys.has(dedupeKey)) {
      continue;
    }
    seenKeys.add(dedupeKey);

    if (item.kind === IMAGE_KIND) {
      sanitized.images.push(safeName);
    } else {
      sanitized.videos.push(safeName);
    }
  }

  if (!hasPromptMediaCandidates(sanitized)) {
    return {
      toRemove: [],
      preEntries,
      skippedDueToIncompleteInventory: false,
    };
  }

  let diskScan: DiskPromptMediaScanResult = {
    images: [],
    videos: [],
    incompleteImages: false,
    incompleteVideos: false,
    incompleteReasons: [],
  };
  if (options.rootPath !== undefined) {
    diskScan = collectDiskPromptMediaReferences({
      rootPath: options.rootPath,
      database: options.database,
      skillsDir: options.skillsDir,
      ownerUserId: options.ownerUserId,
      candidates: sanitized,
      logger,
    });
  }

  const incompleteReason =
    diskScan.incompleteReasons.join(",") || SKIP_REASON.incomplete;
  let skippedDueToIncompleteInventory = false;
  const evaluableCandidates = createEmptyPromptMediaFileSet();

  if (diskScan.incompleteImages && sanitized.images.length > 0) {
    skippedDueToIncompleteInventory = true;
    logger.warn(
      `[prompt-media-cleanup] Skipped image cleanup due to incomplete external reference inventory (${incompleteReason})`,
    );
    for (const image of sanitized.images) {
      preEntries.push({
        kind: IMAGE_KIND,
        fileName: image,
        disposition: OUTCOME.incomplete,
        reason: incompleteReason,
      });
    }
  } else {
    evaluableCandidates.images.push(...sanitized.images);
  }

  if (diskScan.incompleteVideos && sanitized.videos.length > 0) {
    skippedDueToIncompleteInventory = true;
    logger.warn(
      `[prompt-media-cleanup] Skipped video cleanup due to incomplete external reference inventory (${incompleteReason})`,
    );
    for (const video of sanitized.videos) {
      preEntries.push({
        kind: VIDEO_KIND,
        fileName: video,
        disposition: OUTCOME.incomplete,
        reason: incompleteReason,
      });
    }
  } else {
    evaluableCandidates.videos.push(...sanitized.videos);
  }

  if (!hasPromptMediaCandidates(evaluableCandidates)) {
    return {
      toRemove: [],
      preEntries,
      skippedDueToIncompleteInventory,
    };
  }

  const reclaimable = resolveReclaimablePromptMedia(
    options.database,
    evaluableCandidates,
    {
      images: diskScan.images,
      videos: diskScan.videos,
    },
    options.ownerUserId,
    (_kind, _name, references) => {
      if (!verifiedFile || references.size === 0) {
        return false;
      }
      return hasLiveFileAlias(verifiedFile, references);
    },
  );
  const allowedKeys = new Set<string>();
  for (const image of reclaimable.images) {
    allowedKeys.add(`images\u0000${normalizeMediaComparisonKey(image)}`);
  }
  for (const video of reclaimable.videos) {
    allowedKeys.add(`videos\u0000${normalizeMediaComparisonKey(video)}`);
  }

  const toRemove: CandidateItem[] = [];
  for (const item of flattenCandidates(evaluableCandidates)) {
    const key = `${item.kind}\u0000${normalizeMediaComparisonKey(item.fileName)}`;
    if (allowedKeys.has(key)) {
      toRemove.push(item);
    } else {
      preEntries.push({
        kind: item.kind,
        fileName: item.fileName,
        disposition: OUTCOME.referenced,
        reason: SKIP_REASON.referenced,
      });
    }
  }

  return {
    toRemove,
    preEntries,
    skippedDueToIncompleteInventory,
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
  if (item.kind === VIDEO_KIND) {
    baseDir = options.videosDir;
  }

  const resolution = resolveSafeMediaTargetPath(
    baseDir,
    item.fileName,
    options.rootPath,
  );
  if (resolution.status === OUTCOME.missing) {
    entries.push({
      kind: item.kind,
      fileName: item.fileName,
      disposition: OUTCOME.missing,
    });
    return null;
  }

  if (resolution.status === UNSAFE) {
    logger.warn(
      `[prompt-media-cleanup] Refused unsafe media target (${item.kind}/${item.fileName}): ${resolution.reason}`,
    );
    entries.push({
      kind: item.kind,
      fileName: item.fileName,
      disposition: OUTCOME.unsafe,
      reason: resolution.reason,
    });
    return null;
  }

  return resolution.resolvedPath;
}

/**
 * 在发起单条候选的实际移除动作前，即时复核存储维护状态、全库引用与外部磁盘盘点完整性。
 *
 * 用于关闭多文件回收批次中因异步让出事件循环（或外部进程写入）产生的 TOCTOU 窗口：
 * - 若新引用在移除发起前已生效，返回 `skipped-referenced`；
 * - 若盘点不完整或复核自身出错导致引用状态不确定，保守返回 `skipped-incomplete`；
 * - 若存储维护在批次中途激活，保守返回 `skipped-locked`。
 *
 * @param item - 待发起移除的单条媒体候选（`kind` + `fileName`）
 * @param options - 数据库、受管目录与可选存储根目录/日志器配置
 * @returns 即时复核结果；仅返回 `ready` 时才允许继续校验路径并发起移除
 * @throws {never} 所有异常均收敛为保守跳过状态并记录告警
 */
export function reverifyPromptMediaCandidate(
  item: { kind: PromptMediaKind; fileName: string },
  options: ReverifyPromptMediaCandidateOptions,
): PromptMediaCandidateReverification {
  let directory = options.imagesDir;
  if (item.kind === VIDEO_KIND) {
    directory = options.videosDir;
  }
  const target = resolveSafeMediaTargetPath(directory, item.fileName, options.rootPath);
  if (target.status !== READY) {
    return {
      status: OUTCOME.incomplete,
      reason: UNVERIFIED_REFERENCE,
    };
  }
  return reverifyAtPath(item, options, target.resolvedPath);
}

/**
 * 暂存后只能以当前操作的私有路径作为身份依据，存活引用仍按原库和属主收集。
 * @throws {never} 盘点故障转换为不完整，交由结算逻辑保留或复原。
 */
function reverifyAtPath(
  item: CandidateItem,
  options: ReverifyPromptMediaCandidateOptions,
  verifiedFile: string,
): PromptMediaCandidateReverification {
  const logger = resolveLogger(options.logger);

  if (options.rootPath !== undefined) {
    const resolvedRoot = path.resolve(options.rootPath);
    if (isExistingRegularDirectory(resolvedRoot)) {
      try {
        assertStorageMaintenanceAvailable(resolvedRoot);
      } catch (error) {
        logger.warn(
          `[prompt-media-cleanup] Skipped ${item.kind}/${item.fileName} because storage maintenance became active before removal`,
          error,
        );
        return {
          status: OUTCOME.locked,
          reason: MAINTENANCE,
        };
      }
    }
  }

  const singleCandidates = createEmptyPromptMediaFileSet();
  if (item.kind === IMAGE_KIND) {
    singleCandidates.images.push(item.fileName);
  } else {
    singleCandidates.videos.push(item.fileName);
  }

  try {
    const replan = planMediaCleanup(
      {
        database: options.database,
        candidates: singleCandidates,
        imagesDir: options.imagesDir,
        videosDir: options.videosDir,
        rootPath: options.rootPath,
        skillsDir: options.skillsDir,
        ownerUserId: options.ownerUserId,
        logger,
      },
      logger,
      verifiedFile,
    );

    if (replan.skippedDueToIncompleteInventory) {
      const reason =
        replan.preEntries[0]?.reason ?? SKIP_REASON.incomplete;
      return {
        status: OUTCOME.incomplete,
        reason,
      };
    }

    if (replan.toRemove.length === 0) {
      const preEntry = replan.preEntries[0];
      if (preEntry && preEntry.disposition === OUTCOME.unsafe) {
        return {
          status: OUTCOME.unsafe,
          reason: preEntry.reason ?? SKIP_REASON.invalidName,
        };
      }

      return {
        status: OUTCOME.referenced,
        reason: preEntry?.reason ?? SKIP_REASON.referenced,
      };
    }

    return { status: READY };
  } catch (error) {
    logger.warn(
      `[prompt-media-cleanup] Failed to re-verify references before removing ${item.kind}/${item.fileName}; preserving file conservatively`,
      error,
    );
    return {
      status: OUTCOME.incomplete,
      reason: INCOMPLETE,
    };
  }
}

interface CleanupBatch {
  options: ReclaimPromptMediaBaseOptions;
  logger: PromptMediaCleanupLogger;
  result: PromptMediaCleanupResult;
}

interface PendingDisposal {
  item: CandidateItem;
  handle: PromptMediaReclaimLockHandle;
  originalPath: string;
  batch: CleanupBatch;
  outcome: PromptMediaReclaimReceiptOutcome;
}

/**
 * 同步与异步回收共享同一审计结果，回收失败绝不覆盖业务提交结果。
 * @throws {never} 只构造局部对象。
 */
function createBatch(options: ReclaimPromptMediaBaseOptions): CleanupBatch {
  return {
    options,
    logger: resolveLogger(options.logger),
    result: {
      reclaimed: createEmptyPromptMediaFileSet(),
      entries: [],
      skippedDueToLock: false,
      skippedDueToIncompleteInventory: false,
    },
  };
}

/**
 * 只在本操作处置成功时计入回收列表，其他分支记录实际原因。
 * @throws {never} 更新当前批次结果。
 */
function record(
  job: PendingDisposal,
  disposition: PromptMediaReclaimReceiptOutcome,
  reason?: string,
): void {
  const { item, batch } = job;
  const { result } = batch;
  job.outcome = disposition;
  if (disposition === OUTCOME.removed) {
    result.reclaimed[item.kind].push(item.fileName);
  } else if (disposition === OUTCOME.locked) {
    result.skippedDueToLock = true;
  } else if (disposition === OUTCOME.incomplete) {
    result.skippedDueToIncompleteInventory = true;
  }
  const entry: PromptMediaCleanupEntry = {
    ...item,
    disposition,
  };
  if (reason) {
    entry.reason = reason;
  }
  result.entries.push(entry);
}

/**
 * 检测盘点期间其他连接的提交和本连接的写入，避免使用混合快照。
 * @throws {Error} 数据库不再可用时要求保留原件。
 */
function inventoryVersion(db: DatabaseAdapter.Database): string {
  const [row] = db.pragma("data_version") as Array<{ data_version: number }>;
  const local = db.get("SELECT total_changes() AS writes") as { writes: number };
  return String(row.data_version) + "/" + String(local.writes);
}

/**
 * 磁盘设置与 Skill 可能在改名时发生变化，暂存后和系统回退前都要重新盘点。
 * @throws {Error} 写方等待状态无法确认时禁止派发。
 */
function canDispatch(job: PendingDisposal, file: string): boolean {
  const status = reverifyAtPath(job.item, job.batch.options, file);
  if (status.status !== READY) {
    record(job, status.status, status.reason);
    return false;
  }
  if (job.handle.hasWaitingWriter()) {
    record(job, OUTCOME.locked, WRITER_YIELD);
    return false;
  }
  return true;
}

/**
 * 事务外盘点全部引用。先确认引用与维护状态再暂存，派发前的短事务只比对版本和操作号。
 * 回退前重做盘点，任何不稳定状态都让步，不对原路径进行移除。
 * @throws {Error} 原件身份变更、状态落库失败或写入者已经抢先通知。
 */
function authorize(job: PendingDisposal, fallback: boolean): boolean {
  const { handle } = job;
  const { options } = job.batch;
  const version = inventoryVersion(options.database);
  let currentPath = job.originalPath;
  if (fallback) {
    currentPath = handle.stagedPath;
  }
  if (!canDispatch(job, currentPath)) {
    return false;
  }
  const verifyVersion = (): void => {
    if (version !== inventoryVersion(options.database)) {
      throw new Error(INVENTORY_CHANGED);
    }
  };

  if (fallback) {
    handle.confirmFallback(verifyVersion);
  } else {
    handle.stage();
    if (!canDispatch(job, handle.stagedPath)) {
      return false;
    }
    handle.enterRemoving(verifyVersion);
  }
  return true;
}

/**
 * 逐项登记，派发前的异常都要按操作号复原；绝不把异常解释成回收成功。
 * @throws {never} 记录失败原因并保留状态。
 */
function authorizeOrRetain(job: PendingDisposal, fallback = false): boolean {
  try {
    return withoutMediaBusyWait(job.batch.options.database, () =>
      authorize(job, fallback),
    );
  } catch (error) {
    if (error instanceof PromptMediaReclaimConflictError) {
      record(job, OUTCOME.locked, WRITER_YIELD);
    } else {
      job.batch.logger.warn("[prompt-media-cleanup] Could not verify staged candidate", error);
      record(job, OUTCOME.incomplete, getErrnoCode(error) || INCOMPLETE);
    }
    return false;
  }
}

/**
 * 单个系统调用失败只影响当前项。临时文件缺失按幂等处理，绝不改删同名新文件。
 * @throws {never} 回收失败不向业务层抛出。
 */
function removalError(job: PendingDisposal, error: unknown): void {
  if (isMissingFileError(error)) {
    record(job, OUTCOME.missing);
    return;
  }
  const { item } = job;
  job.batch.logger.warn(
    `[prompt-media-cleanup] Failed to reclaim ${item.kind}/${item.fileName}`,
    error,
  );
  record(job, OUTCOME.failed, getErrnoCode(error) || REMOVAL_FAILED);
}

/**
 * 即使终态写失败，已提交的进行中记录仍会阻止同名写。不要在这里无条件解禁。
 * @throws {never} 记录告警，不掩盖已提交的业务修改。
 */
function settle(job: PendingDisposal): void {
  try {
    job.handle.release(job.outcome);
  } catch (error) {
    job.batch.result.skippedDueToIncompleteInventory = true;
    job.batch.logger.warn("[prompt-media-cleanup] Recovery required for protected media", error);
  }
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
    return OUTCOME.removed;
  } catch (error) {
    if (isMissingFileError(error)) {
      return OUTCOME.missing;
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
    return OUTCOME.removed;
  } catch (error) {
    if (isMissingFileError(error)) {
      return OUTCOME.missing;
    }

    throw error;
  }
}

/**
 * 每次只登记一个已知候选。前一项等待系统回收站时，后一项仍可由其他窗口自由引用。
 * @throws {Error} 未知故障由批次边界收敛。
 */
function reserveCandidate(
  batch: CleanupBatch,
  item: CandidateItem,
): PendingDisposal | null {
  const { options, logger, result } = batch;
  const target = resolveVerifiedTargetOrRecordSkip(
    item,
    options,
    logger,
    result.entries,
  );
  if (!target) {
    return null;
  }
  const handle = tryAcquirePromptMediaReclaimLock(
    options.database,
    item,
    target,
    { ownerUserId: options.ownerUserId },
  );
  if (!handle) {
    // 数据库可能在前一个异步回调中被关闭。无法复核与真实写入争用要分别记账。
    try {
      withoutMediaBusyWait(options.database, () => inventoryVersion(options.database));
    } catch (error) {
      result.skippedDueToIncompleteInventory = true;
      result.entries.push({
        ...item,
        disposition: OUTCOME.incomplete,
        reason: INCOMPLETE,
      });
      logger.warn("[prompt-media-cleanup] Cannot open inventory for candidate", error);
      return null;
    }
    result.skippedDueToLock = true;
    result.entries.push({
      ...item,
      disposition: OUTCOME.locked,
      reason: BUSY,
    });
    return null;
  }
  return {
    batch,
    item,
    handle,
    originalPath: target,
    outcome: OUTCOME.failed,
  };
}

/**
 * 同步生成器只在完全退出事务后交出唯一暂存路径，调用方可同步处置或异步等待。
 * 生成器的 finally 在正常结束、错误和提前退出时统一结算。
 * @throws {never} 单个回收失败不阻断其他候选或原业务保存。
 */
function* disposals(batch: CleanupBatch): Generator<PendingDisposal> {
  const { options, logger, result } = batch;
  if (!hasPromptMediaCandidates(options.candidates)) {
    return;
  }
  const lock = tryAcquireCleanupLock(options.rootPath, logger);
  if (!lock.acquired) {
    batch.result = buildLockedSkipResult(flattenCandidates(options.candidates));
    return;
  }
  try {
    const plan = withoutMediaBusyWait(options.database, () => planMediaCleanup(options, logger));
    result.entries.push(...plan.preEntries);
    result.skippedDueToIncompleteInventory = plan.skippedDueToIncompleteInventory;
    for (const item of plan.toRemove) {
      const job = reserveCandidate(batch, item);
      if (job) {
        yield* authorizedDisposal(job);
      }
    }
  } catch (error) {
    result.skippedDueToIncompleteInventory = true;
    logger.warn("[prompt-media-cleanup] Inventory unavailable; preserving remaining files", error);
  } finally {
    releaseCleanupLockQuietly(lock.lock, logger);
  }
}

/**
 * 将每个操作的登记与结算配对，任何提前退出都不遗漏复原。
 * @throws {never} 失败已按项记录。
 */
function* authorizedDisposal(job: PendingDisposal): Generator<PendingDisposal> {
  try {
    if (authorizeOrRetain(job)) {
      yield job;
    }
  } finally {
    settle(job);
  }
}

/**
 * 只允许明确的平台不支持错误触发二次授权。异步等待期间的新引用要求让步并复原。
 * @throws {Error} 权限错误或直接移除失败，交给外层统一恢复。
 */
async function dispatch(
  job: PendingDisposal,
  options: ReclaimPromptMediaOptions,
): Promise<void> {
  const { item, handle } = job;
  const remove = options.removeFile ?? defaultRemoveFileAsync;
  try {
    const outcome = await remove(handle.stagedPath, item.kind, item.fileName);
    record(job, outcome);
  } catch (error) {
    if (!options.isTrashUnsupported?.(error)) {
      throw error;
    }
    job.batch.logger.warn("[prompt-media-cleanup] System trash unsupported; rechecking fallback", error);
    if (authorizeOrRetain(job, true)) {
      record(job, await defaultRemoveFileAsync(handle.stagedPath));
    }
  }
}

/**
 * Desktop 使用异步处置器。系统调用期间不持有 SQLite 事务。
 * @throws {never} 保留业务结果，清理异常单独报告。
 */
export async function reclaimUnreferencedPromptMedia(
  options: ReclaimPromptMediaOptions,
): Promise<PromptMediaCleanupResult> {
  const batch = createBatch(options);
  for (const job of disposals(batch)) {
    try {
      await dispatch(job, options);
    } catch (error) {
      removalError(job, error);
    }
  }
  return batch.result;
}

/**
 * CLI 和 Web 同步处置仅接触私有路径，执行与 Desktop 一致的登记、复核和复原。
 * @throws {never} 保留业务结果，清理异常单独报告。
 */
export function reclaimUnreferencedPromptMediaSync(
  options: ReclaimPromptMediaSyncOptions,
): PromptMediaCleanupResult {
  const batch = createBatch(options);
  const remove = options.removeFileSync ?? defaultRemoveFileSync;
  for (const job of disposals(batch)) {
    try {
      const { handle, item } = job;
      const outcome = remove(handle.stagedPath, item.kind, item.fileName);
      record(job, outcome);
    } catch (error) {
      removalError(job, error);
    }
  }
  return batch.result;
}
