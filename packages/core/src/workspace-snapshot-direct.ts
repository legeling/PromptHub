import fs from "node:fs";
import path from "node:path";

import { DatabaseAdapter } from "@prompthub/db";
import { createSkillPackageIgnoreMatcher } from "@prompthub/shared/utils/skill-package-policy";

import {
  PORTABLE_SNAPSHOT_MAX_BYTES,
  PORTABLE_SNAPSHOT_MAX_DEPTH,
  PORTABLE_SNAPSHOT_MAX_ENTRIES,
  PORTABLE_SNAPSHOT_MAX_FILE_BYTES,
  PORTABLE_SNAPSHOT_MAX_MANIFEST_BYTES,
} from "./portable-snapshot";
import { classifyStorageRoot } from "./storage-inventory";
import { pathsOverlap } from "./workspace-snapshot-files";
import {
  extractZip64SourceFileStat,
  type Zip64SourceFileStat,
} from "./zip64-writer";

/** 工作区快照数据库相对路径。 */
export const WORKSPACE_SNAPSHOT_DATABASE_FILE = "data/prompthub.db";

/** 工作区快照媒体目录相对路径前缀（includeMedia=false 时整体跳过）。 */
export const WORKSPACE_SNAPSHOT_MEDIA_PREFIXES = [
  "data/assets/images",
  "data/assets/videos",
  "data/assets/objects",
  "data/generations/assets",
] as const;

/** 工作区快照基础排除路径（设备私有、运行态、临时恢复与原始未净化数据库）。 */
export const WORKSPACE_SNAPSHOT_BASE_EXCLUDED_PATHS = [
  WORKSPACE_SNAPSHOT_DATABASE_FILE,
  "secrets",
  "config",
  "data/recovery",
  "data/operations/journals",
  "data/operations/storage-maintenance.json",
  "data/prompthub.db.clients",
] as const;

const EXCLUDED_DATA_RELATIVE_ENTRIES = [
  ".layout-state.json",
  "operations/journals",
  "operations/storage-maintenance.json",
  "prompthub.db-wal",
  "prompthub.db-shm",
  "prompthub.db-journal",
  "prompthub.db.clients",
  "recovery",
] as const;

const IGNORED_OS_METADATA_NAMES: ReadonlySet<string> = new Set([
  ".DS_Store",
  "Thumbs.db",
]);

/** 归档内为 `portable-manifest.json` 预留的条目数量。 */
export const WORKSPACE_SNAPSHOT_MANIFEST_RESERVE_ENTRIES = 1;

/** 导出归档触及导出与恢复共享契约上限（条目数、清单大小、深度或总字节数）时返回的错误码。 */
export const WORKSPACE_SNAPSHOT_ERROR_LIMIT_EXCEEDED = "SNAPSHOT_LIMIT_EXCEEDED";

/**
 * 工作区快照超出导出与恢复共享契约上限时抛出的结构化错误（确保前端可精准分流且绝不签发超限归档）。
 */
export class WorkspaceSnapshotLimitError extends Error {
  public readonly code = WORKSPACE_SNAPSHOT_ERROR_LIMIT_EXCEEDED;

  /**
   * 构造工作区快照契约上限超限错误。
   *
   * @param message - 明确说明超限项、实际值与上限的可读消息
   * @throws {Error} 本构造函数不主动抛出异常
   */
  public constructor(message: string) {
    super(message);
    this.name = "WorkspaceSnapshotLimitError";
  }
}

const SKILL_IGNORE_FILE_NAME = ".prompthubignore";

/** 工作区直写导出上限配置（默认与恢复端 `PORTABLE_SNAPSHOT_MAX_*` 完全一致）。 */
export interface WorkspaceSnapshotDirectLimits {
  maxEntries?: number;
  maxBytes?: number;
  maxFileBytes?: number;
  maxDepth?: number;
  maxManifestBytes?: number;
}

/** 规范化后的直写导出上限集合。 */
export interface ResolvedWorkspaceSnapshotDirectLimits {
  maxEntries: number;
  maxBytes: number;
  maxFileBytes: number;
  maxDepth: number;
  maxManifestBytes: number;
}

/** 单个计划直写进 ZIP64 归档的条目。 */
export interface WorkspaceSnapshotDirectEntry {
  archivePath: string;
  sourcePath: string;
  scope: "workspace" | "configuration";
  sizeBytes: number;
  isMedia: boolean;
  isStaged: boolean;
  /** 规划期在 DB 维护锁内冻结的源文件元数据指纹（防止并发编辑造成撕裂包）。 */
  sourceStat: Zip64SourceFileStat;
}

/** 打包前元数据预估结果（无哈希、无拷贝）。 */
export interface WorkspaceSnapshotVolumeEstimate {
  includeMedia: boolean;
  totalFiles: number;
  totalPayloadBytes: number;
  databaseBytes: number;
  mediaFileCount: number;
  mediaBytes: number;
  externalSkillFiles: number;
  externalSkillBytes: number;
}

/** 工作区直写 ZIP64 执行计划。 */
export interface WorkspaceSnapshotDirectPlan {
  stagingPath: string;
  databasePath: string;
  includeMedia: boolean;
  entries: WorkspaceSnapshotDirectEntry[];
  totalFiles: number;
  totalBytes: number;
  mediaFileCount: number;
  mediaBytes: number;
  stagedBytes: number;
  directBytes: number;
  databaseBytes: number;
  omissions: string[];
}

/** 全量备份固定省略说明。 */
export const WORKSPACE_SNAPSHOT_OMISSIONS_BASE = [
  "Device credentials, device configuration, caches, logs and recovery copies",
] as const;

/** 轻量无媒体模式追加的省略说明。 */
export const WORKSPACE_SNAPSHOT_OMISSION_MEDIA =
  "Media assets (images, videos, generated outputs)";

/**
 * 校验单个正安全整型上限参数。
 *
 * @param value - 候选数值
 * @param label - 参数名
 * @returns 校验通过的正安全整数
 * @throws {Error} 当数值不是正安全整数时抛出异常
 */
function assertPositiveLimit(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive safe integer`);
  }
  return value;
}

/**
 * 合并直写导出上限配置，默认严格复用恢复端共享常量，保证绝不签发超限归档。
 *
 * @param overrides - 可选上限覆写（供边界测试使用）
 * @returns 完整上限配置对象
 * @throws {Error} 当任一上限参数不是正安全整数时抛出异常
 */
export function resolveWorkspaceSnapshotDirectLimits(
  overrides: WorkspaceSnapshotDirectLimits = {},
): ResolvedWorkspaceSnapshotDirectLimits {
  return {
    maxEntries: assertPositiveLimit(
      overrides.maxEntries ?? PORTABLE_SNAPSHOT_MAX_ENTRIES,
      "maxEntries",
    ),
    maxBytes: assertPositiveLimit(
      overrides.maxBytes ?? PORTABLE_SNAPSHOT_MAX_BYTES,
      "maxBytes",
    ),
    maxFileBytes: assertPositiveLimit(
      overrides.maxFileBytes ?? PORTABLE_SNAPSHOT_MAX_FILE_BYTES,
      "maxFileBytes",
    ),
    maxDepth: assertPositiveLimit(
      overrides.maxDepth ?? PORTABLE_SNAPSHOT_MAX_DEPTH,
      "maxDepth",
    ),
    maxManifestBytes: assertPositiveLimit(
      overrides.maxManifestBytes ?? PORTABLE_SNAPSHOT_MAX_MANIFEST_BYTES,
      "maxManifestBytes",
    ),
  };
}

/**
 * 判断规范化 POSIX 相对路径是否归属于工作区媒体资产目录。
 *
 * @param relativePath - 规范化 POSIX 相对路径（如 `data/assets/images/foo.png`）
 * @returns 是否属于媒体资产目录
 * @throws {Error} 本函数不主动抛出异常
 */
export function isWorkspaceMediaRelativePath(relativePath: string): boolean {
  for (const prefix of WORKSPACE_SNAPSHOT_MEDIA_PREFIXES) {
    if (relativePath === prefix || relativePath.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * 构造工作区快照清单中的 omissions 列表。
 *
 * @param includeMedia - 是否包含媒体资产
 * @returns 有序去重的 omissions 数组
 * @throws {Error} 本函数不主动抛出异常
 */
export function buildWorkspaceSnapshotOmissions(includeMedia: boolean): string[] {
  const omissions: string[] = [...WORKSPACE_SNAPSHOT_OMISSIONS_BASE];
  if (!includeMedia) {
    omissions.push(WORKSPACE_SNAPSHOT_OMISSION_MEDIA);
  }
  return omissions.sort();
}

/**
 * 构造创建工作区快照时需要排除的相对路径列表。
 *
 * @param includeMedia - 是否包含媒体资产
 * @returns 排除相对路径列表
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveWorkspaceExcludedPaths(includeMedia: boolean): string[] {
  const excluded: string[] = [...WORKSPACE_SNAPSHOT_BASE_EXCLUDED_PATHS];
  if (!includeMedia) {
    for (const prefix of WORKSPACE_SNAPSHOT_MEDIA_PREFIXES) {
      excluded.push(prefix);
    }
  }
  return excluded;
}

/**
 * 判断 `data/` 下的某条相对路径是否应被排除在工作区快照之外。
 *
 * @param relativePath - 相对于工作区根目录的 POSIX 路径
 * @param includeMedia - 是否包含媒体资产
 * @param overriddenPrefixes - 被暂存目录外部 Skill 接管覆盖的路径前缀
 * @returns 是否应排除
 * @throws {Error} 本函数不主动抛出异常
 */
function shouldExcludeWorkspaceDataPath(
  relativePath: string,
  includeMedia: boolean,
  overriddenPrefixes: readonly string[],
): boolean {
  if (relativePath === WORKSPACE_SNAPSHOT_DATABASE_FILE) {
    return true;
  }

  if (!includeMedia && isWorkspaceMediaRelativePath(relativePath)) {
    return true;
  }

  for (const prefix of overriddenPrefixes) {
    if (pathsOverlap(relativePath, prefix)) {
      return true;
    }
  }

  if (!relativePath.startsWith("data/")) {
    return false;
  }

  const withinData = relativePath.slice("data/".length);
  for (const excludedEntry of EXCLUDED_DATA_RELATIVE_ENTRIES) {
    if (
      withinData === excludedEntry ||
      withinData.startsWith(`${excludedEntry}/`)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * 遍历指定目录下的常规文件，执行符号链接拦截与容量护栏，不读取或哈希文件内容。
 *
 * @param params - 扫描参数
 * @returns 扫描出的直写条目列表与累计字节数
 * @throws {Error} 当出现符号链接、非常规文件或超出安全深度/体积/数量上限时抛出异常
 */
function scanDirectoryFiles(params: {
  rootPath: string;
  startDirectory: string;
  archivePrefix: string;
  scope: "workspace" | "configuration";
  isStaged: boolean;
  includeMedia: boolean;
  overriddenPrefixes: readonly string[];
  skipWorkspaceExclusions: boolean;
  limits: ResolvedWorkspaceSnapshotDirectLimits;
}): WorkspaceSnapshotDirectEntry[] {
  const results: WorkspaceSnapshotDirectEntry[] = [];
  let totalBytes = 0;
  let visited = 0;
  const maxPayloadEntries =
    params.limits.maxEntries - WORKSPACE_SNAPSHOT_MANIFEST_RESERVE_ENTRIES;

  if (!fs.existsSync(params.startDirectory)) {
    return results;
  }

  const visit = (
    currentPath: string,
    archivePath: string,
    depth: number,
  ): void => {
    if (depth > params.limits.maxDepth) {
      throw new WorkspaceSnapshotLimitError(
        `Workspace snapshot exceeds maxDepth at ${currentPath}`,
      );
    }

    const stats = fs.lstatSync(currentPath);
    if (stats.isSymbolicLink()) {
      throw new Error(
        `Refusing symbolic link in workspace snapshot: ${currentPath}`,
      );
    }

    if (
      !params.skipWorkspaceExclusions &&
      archivePath !== "data" &&
      shouldExcludeWorkspaceDataPath(
        archivePath,
        params.includeMedia,
        params.overriddenPrefixes,
      )
    ) {
      return;
    }

    if (stats.isDirectory()) {
      const children = fs.readdirSync(currentPath, { withFileTypes: true });
      for (const child of children) {
        if (IGNORED_OS_METADATA_NAMES.has(child.name)) {
          continue;
        }
        let childArchivePath = child.name;
        if (archivePath.length > 0) {
          childArchivePath = `${archivePath}/${child.name}`;
        }
        visit(path.join(currentPath, child.name), childArchivePath, depth + 1);
      }
      return;
    }

    if (!stats.isFile()) {
      throw new Error(
        `Refusing special file in workspace snapshot: ${currentPath}`,
      );
    }

    visited += 1;
    if (visited > maxPayloadEntries) {
      throw new WorkspaceSnapshotLimitError(
        `Workspace snapshot exceeds maxEntries (${visited + WORKSPACE_SNAPSHOT_MANIFEST_RESERVE_ENTRIES} > ${params.limits.maxEntries})`,
      );
    }
    if (stats.size > params.limits.maxFileBytes) {
      throw new WorkspaceSnapshotLimitError(
        `Workspace snapshot file exceeds maxFileBytes: ${currentPath}`,
      );
    }
    totalBytes += stats.size;
    if (totalBytes > params.limits.maxBytes) {
      throw new WorkspaceSnapshotLimitError("Workspace snapshot exceeds maxBytes");
    }

    results.push({
      archivePath,
      sourcePath: currentPath,
      scope: params.scope,
      sizeBytes: stats.size,
      isMedia: isWorkspaceMediaRelativePath(archivePath),
      isStaged: params.isStaged,
      sourceStat: extractZip64SourceFileStat(stats),
    });
  };

  visit(params.startDirectory, params.archivePrefix, 0);
  return results;
}

/**
 * 估算单个外部权威 Skill 目录落盘副本的文件数量与总字节数（严格复用 `.prompthubignore` 忽略规则）。
 *
 * @param sourceDirectory - 外部 Skill 目录绝对路径
 * @param maxDepth - 最大遍历目录深度
 * @returns 估算出的文件数量与总字节数
 * @throws {Error} 当目录包含符号链接或深度越界时抛出异常
 */
function estimateExternalSkillDirectory(
  sourceDirectory: string,
  maxDepth: number,
): { files: number; bytes: number } {
  const rootStat = fs.lstatSync(sourceDirectory);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("Symbolic link in external Skill package");
  }

  const ignoreFilePath = path.join(sourceDirectory, SKILL_IGNORE_FILE_NAME);
  let ignoreContent = "";
  if (fs.existsSync(ignoreFilePath)) {
    const ignoreStat = fs.lstatSync(ignoreFilePath);
    if (ignoreStat.isSymbolicLink()) {
      throw new Error("Symbolic link in Skill ignore rules");
    }
    ignoreContent = fs.readFileSync(ignoreFilePath, "utf8");
  }
  const shouldIgnore = createSkillPackageIgnoreMatcher(ignoreContent);

  let files = 0;
  let bytes = 0;

  const visit = (currentPath: string, depth: number): void => {
    if (depth > maxDepth) {
      throw new WorkspaceSnapshotLimitError(
        `External Skill package exceeds maxDepth at ${currentPath}`,
      );
    }
    const stat = fs.lstatSync(currentPath);
    if (stat.isSymbolicLink()) {
      throw new Error("Symbolic link in external Skill package");
    }

    const relativePosix = path
      .relative(sourceDirectory, currentPath)
      .split(path.sep)
      .join("/");
    if (relativePosix.length > 0 && shouldIgnore(relativePosix)) {
      return;
    }

    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(currentPath, { withFileTypes: true })) {
        if (IGNORED_OS_METADATA_NAMES.has(child.name)) {
          continue;
        }
        visit(path.join(currentPath, child.name), depth + 1);
      }
      return;
    }

    if (stat.isFile()) {
      files += 1;
      bytes += stat.size;
    }
  };

  visit(sourceDirectory, 0);
  return { files, bytes };
}

/**
 * 以只读方式检查数据库中的外链 Skill 路径，估算打包时需暂存与归档的外部 Skill 文件数和体积。
 *
 * @param activeRoot - 活跃工作区根目录
 * @param databasePath - 工作区 SQLite 数据库绝对路径
 * @param maxDepth - 最大遍历深度
 * @returns 外部 Skill 文件数与总字节数估算
 * @throws {Error} 当外部 Skill 存在符号链接或深度越界时抛出异常
 */
function estimateExternalSkillPackages(
  activeRoot: string,
  databasePath: string,
  maxDepth: number,
): { files: number; bytes: number } {
  const database = new DatabaseAdapter(databasePath, { readOnly: true });
  let skillRows: Array<{ local_repo_path: string }> = [];
  try {
    const tableExists = database.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'skills'",
    ) as { name?: string } | null;
    if (!tableExists) {
      return { files: 0, bytes: 0 };
    }
    skillRows = database.all(
      "SELECT local_repo_path FROM skills WHERE local_repo_path IS NOT NULL",
    ) as Array<{ local_repo_path: string }>;
  } finally {
    database.close();
  }

  let totalFiles = 0;
  let totalBytes = 0;
  const visitedRoots = new Set<string>();

  for (const row of skillRows) {
    if (typeof row.local_repo_path !== "string" || row.local_repo_path.length === 0) {
      continue;
    }
    const resolvedSkillRoot = path.resolve(row.local_repo_path);
    const relative = path.relative(activeRoot, resolvedSkillRoot);
    const isInternal =
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative);
    if (isInternal) {
      continue;
    }
    if (visitedRoots.has(resolvedSkillRoot)) {
      continue;
    }
    visitedRoots.add(resolvedSkillRoot);
    if (!fs.existsSync(resolvedSkillRoot)) {
      continue;
    }

    const estimated = estimateExternalSkillDirectory(resolvedSkillRoot, maxDepth);
    totalFiles += estimated.files;
    totalBytes += estimated.bytes;
  }

  return {
    files: totalFiles,
    bytes: totalBytes,
  };
}

/**
 * 打包前快速统计工作区待导出文件数量、媒体体量、外链 Skill 副本与 SQLite 体积（仅 stat 元数据，零文件拷贝、零哈希）。
 *
 * @param options - 活跃根目录、includeMedia 开关与可选上限配置
 * @returns 导出前体量预估，供空间预检与日志记录使用
 * @throws {Error} 当工作区根目录非法、缺少数据库或检测到符号链接时抛出异常
 */
export function scanWorkspaceSnapshotEstimate(options: {
  activeRoot: string;
  includeMedia?: boolean;
  limits?: WorkspaceSnapshotDirectLimits;
}): WorkspaceSnapshotVolumeEstimate {
  const root = path.resolve(options.activeRoot);
  const includeMedia = options.includeMedia ?? true;
  const limits = resolveWorkspaceSnapshotDirectLimits(options.limits);
  const classification = classifyStorageRoot(root);
  if (classification.kind !== "canonical" && classification.kind !== "legacy") {
    throw new Error(
      `Cannot estimate workspace snapshot for ${classification.kind} root: ${classification.rootPath}`,
    );
  }

  const databasePath = path.join(root, WORKSPACE_SNAPSHOT_DATABASE_FILE);
  const dbStat = fs.lstatSync(databasePath);
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) {
    throw new Error(`Workspace snapshot database is invalid: ${databasePath}`);
  }

  const dataEntries = scanDirectoryFiles({
    rootPath: root,
    startDirectory: path.join(root, "data"),
    archivePrefix: "data",
    scope: "workspace",
    isStaged: false,
    includeMedia,
    overriddenPrefixes: [],
    skipWorkspaceExclusions: false,
    limits,
  });

  const externalSkills = estimateExternalSkillPackages(
    root,
    databasePath,
    limits.maxDepth,
  );

  let mediaFileCount = 0;
  let mediaBytes = 0;
  let otherBytes = 0;
  for (const entry of dataEntries) {
    otherBytes += entry.sizeBytes;
    if (entry.isMedia) {
      mediaFileCount += 1;
      mediaBytes += entry.sizeBytes;
    }
  }

  // +2 为 data/prompthub.db 与 workspace-snapshot.json。
  return {
    includeMedia,
    totalFiles: dataEntries.length + externalSkills.files + 2,
    totalPayloadBytes: dbStat.size + otherBytes + externalSkills.bytes,
    databaseBytes: dbStat.size,
    mediaFileCount,
    mediaBytes,
    externalSkillFiles: externalSkills.files,
    externalSkillBytes: externalSkills.bytes,
  };
}

/**
 * 在复制 SQLite 数据库之前采集工作区 `data/` 直读文件（含媒体资产）的冻结元数据基线，
 * 封死 DB 复制完成与直写计划扫描之间的并发改写时间窗。
 *
 * @param options - 活跃根目录、includeMedia 开关与可选上限配置
 * @returns 已冻结源文件指纹（`size`/`mtimeMs`/`ctimeMs`/`ino`）的直读条目列表
 * @throws {Error} 当发现符号链接、非常规文件或超出安全上限时抛出异常
 */
export function captureWorkspaceDirectBaseline(options: {
  activeRoot: string;
  includeMedia?: boolean;
  limits?: WorkspaceSnapshotDirectLimits;
}): WorkspaceSnapshotDirectEntry[] {
  const sourceRoot = path.resolve(options.activeRoot);
  const includeMedia = options.includeMedia ?? true;
  const limits = resolveWorkspaceSnapshotDirectLimits(options.limits);
  return scanDirectoryFiles({
    rootPath: sourceRoot,
    startDirectory: path.join(sourceRoot, "data"),
    archivePrefix: "data",
    scope: "workspace",
    isStaged: false,
    includeMedia,
    overriddenPrefixes: [],
    skipWorkspaceExclusions: false,
    limits,
  });
}

/**
 * 合并轻量暂存目录（净化 DB + 清单头 + 外部 Skill）与源工作区 `data/` 直读文件，生成零媒体拷贝的 ZIP64 直写计划。
 *
 * @param options - 源工作区、暂存目录、includeMedia 开关、被外部 Skill 覆盖的前缀列表、可选 DB 复制前基线与上限配置
 * @returns 有序、无重名且已冻结源文件指纹的直写条目计划
 * @throws {Error} 当路径重复、超出导出与恢复共享上限或存在非法文件类型时抛出异常
 */
export function buildWorkspaceSnapshotDirectPlan(options: {
  activeRoot: string;
  stagingPath: string;
  includeMedia?: boolean;
  overriddenPrefixes: readonly string[];
  preCapturedDirectEntries?: readonly WorkspaceSnapshotDirectEntry[];
  limits?: WorkspaceSnapshotDirectLimits;
}): WorkspaceSnapshotDirectPlan {
  const sourceRoot = path.resolve(options.activeRoot);
  const stagingRoot = path.resolve(options.stagingPath);
  const includeMedia = options.includeMedia ?? true;
  const limits = resolveWorkspaceSnapshotDirectLimits(options.limits);

  const stagedDataEntries = scanDirectoryFiles({
    rootPath: stagingRoot,
    startDirectory: path.join(stagingRoot, "data"),
    archivePrefix: "data",
    scope: "workspace",
    isStaged: true,
    includeMedia: true,
    overriddenPrefixes: [],
    skipWorkspaceExclusions: true,
    limits,
  });

  const headerSourcePath = path.join(stagingRoot, "workspace-snapshot.json");
  const headerStat = fs.lstatSync(headerSourcePath);
  if (headerStat.isSymbolicLink() || !headerStat.isFile()) {
    throw new Error("Staged workspace snapshot header is invalid");
  }

  const headerEntry: WorkspaceSnapshotDirectEntry = {
    archivePath: "workspace-snapshot.json",
    sourcePath: headerSourcePath,
    scope: "configuration",
    sizeBytes: headerStat.size,
    isMedia: false,
    isStaged: true,
    sourceStat: extractZip64SourceFileStat(headerStat),
  };

  let directDataEntries: WorkspaceSnapshotDirectEntry[];
  if (options.preCapturedDirectEntries) {
    directDataEntries = options.preCapturedDirectEntries.filter((entry) => {
      for (const prefix of options.overriddenPrefixes) {
        if (pathsOverlap(entry.archivePath, prefix)) {
          return false;
        }
      }
      return true;
    });
  } else {
    directDataEntries = scanDirectoryFiles({
      rootPath: sourceRoot,
      startDirectory: path.join(sourceRoot, "data"),
      archivePrefix: "data",
      scope: "workspace",
      isStaged: false,
      includeMedia,
      overriddenPrefixes: options.overriddenPrefixes,
      skipWorkspaceExclusions: false,
      limits,
    });
  }

  const combined = [...stagedDataEntries, headerEntry, ...directDataEntries];
  combined.sort((left, right) => left.archivePath.localeCompare(right.archivePath));

  const seenPaths = new Set<string>();
  let totalBytes = 0;
  let mediaFileCount = 0;
  let mediaBytes = 0;
  let stagedBytes = 0;
  let directBytes = 0;
  let databaseBytes = 0;

  for (const entry of combined) {
    if (seenPaths.has(entry.archivePath)) {
      throw new Error(`Duplicate workspace snapshot entry: ${entry.archivePath}`);
    }
    seenPaths.add(entry.archivePath);
    totalBytes += entry.sizeBytes;
    if (entry.isMedia) {
      mediaFileCount += 1;
      mediaBytes += entry.sizeBytes;
    }
    if (entry.isStaged) {
      stagedBytes += entry.sizeBytes;
    } else {
      directBytes += entry.sizeBytes;
    }
    if (entry.archivePath === WORKSPACE_SNAPSHOT_DATABASE_FILE) {
      databaseBytes = entry.sizeBytes;
    }
  }

  // 导出条目加上 portable-manifest.json 必须不超过恢复端共享 maxEntries 上限。
  if (combined.length + WORKSPACE_SNAPSHOT_MANIFEST_RESERVE_ENTRIES > limits.maxEntries) {
    throw new WorkspaceSnapshotLimitError(
      `Workspace snapshot exceeds maxEntries (${combined.length + WORKSPACE_SNAPSHOT_MANIFEST_RESERVE_ENTRIES} > ${limits.maxEntries})`,
    );
  }
  if (totalBytes > limits.maxBytes) {
    throw new WorkspaceSnapshotLimitError("Workspace snapshot exceeds maxBytes");
  }

  return {
    stagingPath: stagingRoot,
    databasePath: path.join(stagingRoot, WORKSPACE_SNAPSHOT_DATABASE_FILE),
    includeMedia,
    entries: combined,
    totalFiles: combined.length,
    totalBytes,
    mediaFileCount,
    mediaBytes,
    stagedBytes,
    directBytes,
    databaseBytes,
    omissions: buildWorkspaceSnapshotOmissions(includeMedia),
  };
}
