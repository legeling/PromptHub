import fs from "node:fs";
import path from "node:path";

import { classifyStorageRoot } from "./storage-inventory";
import { pathsOverlap } from "./workspace-snapshot-files";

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

const MAX_DIRECT_ENTRIES = 100_000;
const MAX_DIRECT_TOTAL_BYTES = 100 * 1024 * 1024 * 1024;
const MAX_DIRECT_FILE_BYTES = 10 * 1024 * 1024 * 1024;
const MAX_DIRECT_DEPTH = 32;

/** 全量备份固定省略说明。 */
export const WORKSPACE_SNAPSHOT_OMISSIONS_BASE = [
  "Device credentials, device configuration, caches, logs and recovery copies",
] as const;

/** 轻量无媒体模式追加的省略说明。 */
export const WORKSPACE_SNAPSHOT_OMISSION_MEDIA =
  "Media assets (images, videos, generated outputs)";

/** 单个计划直写进 ZIP64 归档的条目。 */
export interface WorkspaceSnapshotDirectEntry {
  archivePath: string;
  sourcePath: string;
  scope: "workspace" | "configuration";
  sizeBytes: number;
  isMedia: boolean;
  isStaged: boolean;
}

/** 打包前元数据预估结果（无哈希、无拷贝）。 */
export interface WorkspaceSnapshotVolumeEstimate {
  includeMedia: boolean;
  totalFiles: number;
  totalPayloadBytes: number;
  databaseBytes: number;
  mediaFileCount: number;
  mediaBytes: number;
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
}): WorkspaceSnapshotDirectEntry[] {
  const results: WorkspaceSnapshotDirectEntry[] = [];
  let totalBytes = 0;
  let visited = 0;

  if (!fs.existsSync(params.startDirectory)) {
    return results;
  }

  const visit = (
    currentPath: string,
    archivePath: string,
    depth: number,
  ): void => {
    if (depth > MAX_DIRECT_DEPTH) {
      throw new Error(`Workspace snapshot exceeds maxDepth at ${currentPath}`);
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
    if (visited > MAX_DIRECT_ENTRIES) {
      throw new Error("Workspace snapshot exceeds maxEntries");
    }
    if (stats.size > MAX_DIRECT_FILE_BYTES) {
      throw new Error(`Workspace snapshot file exceeds maxFileBytes: ${currentPath}`);
    }
    totalBytes += stats.size;
    if (totalBytes > MAX_DIRECT_TOTAL_BYTES) {
      throw new Error("Workspace snapshot exceeds maxBytes");
    }

    results.push({
      archivePath,
      sourcePath: currentPath,
      scope: params.scope,
      sizeBytes: stats.size,
      isMedia: isWorkspaceMediaRelativePath(archivePath),
      isStaged: params.isStaged,
    });
  };

  visit(params.startDirectory, params.archivePrefix, 0);
  return results;
}

/**
 * 打包前快速统计工作区待导出文件数量、媒体体量与 SQLite 体积（仅 stat 元数据，零文件拷贝、零哈希）。
 *
 * @param options - 活跃根目录与 includeMedia 开关
 * @returns 导出前体量预估，供空间预检与日志记录使用
 * @throws {Error} 当工作区根目录非法、缺少数据库或检测到符号链接时抛出异常
 */
export function scanWorkspaceSnapshotEstimate(options: {
  activeRoot: string;
  includeMedia?: boolean;
}): WorkspaceSnapshotVolumeEstimate {
  const root = path.resolve(options.activeRoot);
  const includeMedia = options.includeMedia ?? true;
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
  });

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
    totalFiles: dataEntries.length + 2,
    totalPayloadBytes: dbStat.size + otherBytes,
    databaseBytes: dbStat.size,
    mediaFileCount,
    mediaBytes,
  };
}

/**
 * 合并轻量暂存目录（净化 DB + 清单头 + 外部 Skill）与源工作区 `data/` 直读文件，生成零媒体拷贝的 ZIP64 直写计划。
 *
 * @param options - 源工作区、暂存目录、includeMedia 开关与被外部 Skill 覆盖的前缀列表
 * @returns 有序、无重名的直写条目计划
 * @throws {Error} 当路径重复、超出上限或存在非法文件类型时抛出异常
 */
export function buildWorkspaceSnapshotDirectPlan(options: {
  activeRoot: string;
  stagingPath: string;
  includeMedia?: boolean;
  overriddenPrefixes: readonly string[];
}): WorkspaceSnapshotDirectPlan {
  const sourceRoot = path.resolve(options.activeRoot);
  const stagingRoot = path.resolve(options.stagingPath);
  const includeMedia = options.includeMedia ?? true;

  const stagedDataEntries = scanDirectoryFiles({
    rootPath: stagingRoot,
    startDirectory: path.join(stagingRoot, "data"),
    archivePrefix: "data",
    scope: "workspace",
    isStaged: true,
    includeMedia: true,
    overriddenPrefixes: [],
    skipWorkspaceExclusions: true,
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
  };

  const directDataEntries = scanDirectoryFiles({
    rootPath: sourceRoot,
    startDirectory: path.join(sourceRoot, "data"),
    archivePrefix: "data",
    scope: "workspace",
    isStaged: false,
    includeMedia,
    overriddenPrefixes: options.overriddenPrefixes,
    skipWorkspaceExclusions: false,
  });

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

  if (combined.length > MAX_DIRECT_ENTRIES) {
    throw new Error("Workspace snapshot exceeds maxEntries");
  }
  if (totalBytes > MAX_DIRECT_TOTAL_BYTES) {
    throw new Error("Workspace snapshot exceeds maxBytes");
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
