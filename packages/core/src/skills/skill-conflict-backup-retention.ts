import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { hasUnsafeEnvironmentRootSymlink } from "../platform-paths";
import { parseSkillMd } from "./skill-frontmatter";

export const SKILL_CONFLICT_BACKUPS_DIR_NAME = "skill-conflicts";
export const DEFAULT_SKILL_CONFLICT_MAX_PER_TARGET = 5;
export const DEFAULT_SKILL_CONFLICT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_SKILL_CONFLICT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

const MAX_SCAN_DEPTH = 24;
const MAX_SCAN_ENTRIES = 50_000;
const MAX_SKILL_MANIFEST_BYTES = 2 * 1024 * 1024;
const ROOT_ENTRY_DEPTH = 1;
const TEMP_SUFFIX = ".tmp";
const SKILL_MANIFEST_LOWER_NAME = "skill.md";
const ERR_SKILL_CONFLICT_PATH_INVALID = "SKILL_CONFLICT_BACKUP_PATH_INVALID";
const ERR_SKILL_CONFLICT_IN_PROGRESS = "SKILL_CONFLICT_BACKUP_IN_PROGRESS";
const TIMESTAMP_SUFFIX_PATTERN =
  /^(?<skill>.+)-(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})T(?<hour>\d{2})-(?<minute>\d{2})-(?<second>\d{2})-(?<ms>\d{3})Z$/u;

export interface SkillConflictBackupEntry {
  id: string;
  platformId: string;
  skillName: string;
  dirPath: string;
  createdAt: string;
  sizeBytes: number;
  hasActiveTempFiles: boolean;
  hasValidSkillPayload: boolean;
}

export interface SkillConflictBackupRetentionOptions {
  now?: Date;
  maxPerTarget?: number;
  maxAgeMs?: number;
  maxTotalBytes?: number;
  dryRun?: boolean;
}

export interface SkillConflictBackupRetentionResult {
  beforeBytes: number;
  afterBytes: number;
  keptIds: string[];
  removedIds: string[];
  errors: string[];
}

interface MeasuredSkillBackupDirectory {
  sizeBytes: number;
  hasActiveTempFiles: boolean;
  hasValidSkillPayload: boolean;
}

function requirePositiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await fs.lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function parseConflictDirectoryName(
  dirName: string,
  fallbackMtimeMs: number,
): { skillName: string; createdAt: string } | null {
  const match = TIMESTAMP_SUFFIX_PATTERN.exec(dirName);
  if (match && match.groups) {
    const { skill, year, month, day, hour, minute, second, ms } = match.groups;
    const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.${ms}Z`;
    if (Number.isFinite(Date.parse(iso))) {
      return {
        skillName: skill,
        createdAt: iso,
      };
    }
  }
  if (!Number.isFinite(fallbackMtimeMs)) {
    return null;
  }
  const fallbackDate = new Date(fallbackMtimeMs);
  if (Number.isNaN(fallbackDate.getTime())) {
    return null;
  }
  return {
    skillName: dirName,
    createdAt: fallbackDate.toISOString(),
  };
}

/**
 * 校验 Skill 冲突备份目录的根级 `SKILL.md` 是否非空、可读、严格 UTF-8 且可通过 frontmatter 解析。
 *
 * @param manifestPath - 根级 `SKILL.md` 绝对路径
 * @param fileSize - 文件字节数
 * @returns 可被项目 Skill 读取器解析时返回 `true`
 * @throws {never} 读盘、UTF-8 解码或解析失败均返回 `false`
 */
async function isValidRootSkillManifest(
  manifestPath: string,
  fileSize: number,
): Promise<boolean> {
  if (fileSize <= 0 || fileSize > MAX_SKILL_MANIFEST_BYTES) {
    return false;
  }
  let rawBytes: Buffer;
  try {
    rawBytes = await fs.readFile(manifestPath);
  } catch {
    return false;
  }
  if (rawBytes.length === 0) {
    return false;
  }
  let decoded: string;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    decoded = decoder.decode(rawBytes);
  } catch {
    return false;
  }
  if (decoded.trim().length === 0) {
    return false;
  }
  return parseSkillMd(decoded) !== null;
}

/**
 * 递归安全盘点单个 Skill 冲突备份目录：
 * - 发现符号链接、非常规文件或超过深度/条目上限时返回 `null`（fail-closed）；
 * - 检测任意深度的 `.tmp` 活动文件或目录；
 * - 仅当目录非空、无活动 `.tmp` 且根级存在非空、严格 UTF-8 可解析的 `SKILL.md` 时，
 *   才将 `hasValidSkillPayload` 标为 `true`，避免子目录同名文件、空根入口、非法 UTF-8 或断链记录顶掉唯一完好安全点。
 *
 * @param rootDir - Skill 冲突备份条目目录绝对路径
 * @returns 盘点摘要或 `null`
 * @throws {never} 异常路径返回 `null`
 */
async function measureDirectorySafe(
  rootDir: string,
): Promise<MeasuredSkillBackupDirectory | null> {
  let scanned = 0;
  let sizeBytes = 0;
  let hasActiveTempFiles = false;
  let hasValidRootSkillManifest = false;

  const visit = async (
    currentPath: string,
    depth: number,
  ): Promise<boolean> => {
    if (depth > MAX_SCAN_DEPTH) {
      return false;
    }
    scanned += 1;
    if (scanned > MAX_SCAN_ENTRIES) {
      return false;
    }
    const stat = await lstatOrNull(currentPath);
    if (!stat || stat.isSymbolicLink()) {
      return false;
    }
    if (stat.isFile()) {
      sizeBytes += stat.size;
      const baseName = path.basename(currentPath);
      if (baseName.endsWith(TEMP_SUFFIX)) {
        hasActiveTempFiles = true;
      } else if (
        depth === ROOT_ENTRY_DEPTH &&
        baseName.toLowerCase() === SKILL_MANIFEST_LOWER_NAME
      ) {
        hasValidRootSkillManifest = await isValidRootSkillManifest(
          currentPath,
          stat.size,
        );
      }
      return true;
    }
    if (!stat.isDirectory()) {
      return false;
    }
    const children = await fs.readdir(currentPath);
    for (const child of children) {
      if (child.endsWith(TEMP_SUFFIX)) {
        hasActiveTempFiles = true;
      }
      const ok = await visit(path.join(currentPath, child), depth + 1);
      if (!ok) {
        return false;
      }
    }
    return true;
  };

  const ok = await visit(rootDir, 0);
  if (!ok) {
    return null;
  }
  const hasValidSkillPayload =
    !hasActiveTempFiles && sizeBytes > 0 && hasValidRootSkillManifest;
  return {
    sizeBytes,
    hasActiveTempFiles,
    hasValidSkillPayload,
  };
}

function entryTimeMs(entry: SkillConflictBackupEntry): number {
  const parsed = Date.parse(entry.createdAt);
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  return 0;
}

/**
 * 列出 `<backupsDir>/skill-conflicts/<platform>/<skill>-<timestamp>/` 中的有效冲突备份目录。
 * 严格拒绝符号链接逃逸，不触碰非目录项或含软链的异常条目。
 *
 * @param backupsDir - PromptHub 受管 `backups/` 目录绝对路径
 * @returns 按时间倒序排列的 Skill 冲突备份条目列表
 * @throws {Error} 冲突备份根目录存在软链逃逸或非目录时抛出 `SKILL_CONFLICT_BACKUP_PATH_INVALID`
 */
export async function listSkillConflictBackups(
  backupsDir: string,
): Promise<SkillConflictBackupEntry[]> {
  const conflictRoot = path.resolve(
    path.join(backupsDir, SKILL_CONFLICT_BACKUPS_DIR_NAME),
  );
  if (hasUnsafeEnvironmentRootSymlink(conflictRoot)) {
    throw new Error(ERR_SKILL_CONFLICT_PATH_INVALID);
  }
  const rootStat = await lstatOrNull(conflictRoot);
  if (!rootStat) {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(ERR_SKILL_CONFLICT_PATH_INVALID);
  }

  const entries: SkillConflictBackupEntry[] = [];
  const platformIds = await fs.readdir(conflictRoot);
  for (const platformId of platformIds) {
    if (platformId === "." || platformId === "..") {
      continue;
    }
    const platformDir = path.join(conflictRoot, platformId);
    const platformStat = await lstatOrNull(platformDir);
    if (
      !platformStat ||
      platformStat.isSymbolicLink() ||
      !platformStat.isDirectory()
    ) {
      continue;
    }
    const backupNames = await fs.readdir(platformDir);
    for (const backupName of backupNames) {
      if (
        backupName === "." ||
        backupName === ".." ||
        backupName.endsWith(TEMP_SUFFIX)
      ) {
        continue;
      }
      const backupDir = path.join(platformDir, backupName);
      const backupStat = await lstatOrNull(backupDir);
      if (
        !backupStat ||
        backupStat.isSymbolicLink() ||
        !backupStat.isDirectory()
      ) {
        continue;
      }
      const measured = await measureDirectorySafe(backupDir);
      if (!measured) {
        continue;
      }
      const parsed = parseConflictDirectoryName(backupName, backupStat.mtimeMs);
      if (!parsed) {
        continue;
      }
      entries.push({
        id: `${platformId}/${backupName}`,
        platformId,
        skillName: parsed.skillName,
        dirPath: backupDir,
        createdAt: parsed.createdAt,
        sizeBytes: measured.sizeBytes,
        hasActiveTempFiles: measured.hasActiveTempFiles,
        hasValidSkillPayload: measured.hasValidSkillPayload,
      });
    }
  }

  entries.sort((left, right) => {
    const diff = entryTimeMs(right) - entryTimeMs(left);
    if (diff !== 0) {
      return diff;
    }
    return right.id.localeCompare(left.id);
  });
  return entries;
}

/**
 * 按每目标条数、最久保留天数与总体积三道边界裁剪 `<backupsDir>/skill-conflicts`：
 * - 只将包含已完成有效 Skill 载体（非空、无 `.tmp`、含有效 `SKILL.md`）的目录视为可保护最新安全点；
 * - 含活动 `.tmp` 目录与不完整空目录另行 fail-closed 保护，绝不顶掉唯一完好安全点。
 *
 * @param backupsDir - PromptHub 受管 `backups/` 目录绝对路径
 * @param options - 保留上限与 `dryRun` 配置
 * @returns 裁剪前/后字节数、保留与移除 ID 列表及错误列表
 * @throws {Error} 保留参数非正整数或根目录存在软链逃逸时抛出异常
 */
export async function pruneSkillConflictBackups(
  backupsDir: string,
  options: SkillConflictBackupRetentionOptions = {},
): Promise<SkillConflictBackupRetentionResult> {
  const nowMs = (options.now ?? new Date()).getTime();
  const maxPerTarget = requirePositiveSafeInteger(
    options.maxPerTarget ?? DEFAULT_SKILL_CONFLICT_MAX_PER_TARGET,
    "maxPerTarget",
  );
  const maxAgeMs = requirePositiveSafeInteger(
    options.maxAgeMs ?? DEFAULT_SKILL_CONFLICT_MAX_AGE_MS,
    "maxAgeMs",
  );
  const maxTotalBytes = requirePositiveSafeInteger(
    options.maxTotalBytes ?? DEFAULT_SKILL_CONFLICT_MAX_TOTAL_BYTES,
    "maxTotalBytes",
  );

  const conflictRoot = path.resolve(
    path.join(backupsDir, SKILL_CONFLICT_BACKUPS_DIR_NAME),
  );
  const entries = await listSkillConflictBackups(backupsDir);
  let beforeBytes = 0;
  for (const entry of entries) {
    beforeBytes += entry.sizeBytes;
  }
  if (entries.length === 0) {
    return {
      beforeBytes: 0,
      afterBytes: 0,
      keptIds: [],
      removedIds: [],
      errors: [],
    };
  }

  const protectedIds = new Set<string>();
  const hasValidSafetyPoint = new Set<string>();
  const perTargetCount = new Map<string, number>();
  const keptCandidates: SkillConflictBackupEntry[] = [];
  const candidateRemovals = new Set<string>();

  for (const entry of entries) {
    const groupKey = `${entry.platformId}\0${entry.skillName}`;
    // 活动目录与不含有效 Skill 载体的空/半成品目录独立保护，绝不占用最新安全点或有效配额
    if (entry.hasActiveTempFiles || !entry.hasValidSkillPayload) {
      protectedIds.add(entry.id);
      keptCandidates.push(entry);
      continue;
    }

    const seenValidCount = perTargetCount.get(groupKey) ?? 0;
    if (!hasValidSafetyPoint.has(groupKey)) {
      hasValidSafetyPoint.add(groupKey);
      protectedIds.add(entry.id);
      keptCandidates.push(entry);
      perTargetCount.set(groupKey, seenValidCount + 1);
      continue;
    }

    const ageMs = nowMs - entryTimeMs(entry);
    if (seenValidCount < maxPerTarget && ageMs <= maxAgeMs) {
      keptCandidates.push(entry);
      perTargetCount.set(groupKey, seenValidCount + 1);
    } else {
      candidateRemovals.add(entry.id);
    }
  }

  let runningBytes = 0;
  for (const entry of keptCandidates) {
    runningBytes += entry.sizeBytes;
  }
  if (runningBytes > maxTotalBytes) {
    const evictable = keptCandidates
      .filter((entry) => !protectedIds.has(entry.id))
      .sort((left, right) => entryTimeMs(left) - entryTimeMs(right));
    for (const entry of evictable) {
      if (runningBytes <= maxTotalBytes) {
        break;
      }
      candidateRemovals.add(entry.id);
      runningBytes -= entry.sizeBytes;
    }
  }

  const keptIds: string[] = [];
  const removedIds: string[] = [];
  const errors: string[] = [];

  for (const entry of entries) {
    if (!candidateRemovals.has(entry.id)) {
      keptIds.push(entry.id);
      continue;
    }
    if (options.dryRun) {
      removedIds.push(entry.id);
      continue;
    }
    const resolvedDir = path.resolve(entry.dirPath);
    if (!resolvedDir.startsWith(`${conflictRoot}${path.sep}`)) {
      errors.push(`${entry.id}: ${ERR_SKILL_CONFLICT_PATH_INVALID}`);
      keptIds.push(entry.id);
      continue;
    }
    try {
      const stat = await lstatOrNull(resolvedDir);
      if (stat) {
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new Error(ERR_SKILL_CONFLICT_PATH_INVALID);
        }
        const rechecked = await measureDirectorySafe(resolvedDir);
        if (!rechecked) {
          throw new Error(ERR_SKILL_CONFLICT_PATH_INVALID);
        }
        if (rechecked.hasActiveTempFiles) {
          throw new Error(ERR_SKILL_CONFLICT_IN_PROGRESS);
        }
        await fs.rm(resolvedDir, {
          recursive: true,
          force: true,
        });
      }
      removedIds.push(entry.id);
    } catch (error) {
      let message = String(error);
      if (error instanceof Error) {
        message = error.message;
      }
      errors.push(`${entry.id}: ${message}`);
      keptIds.push(entry.id);
    }
  }

  const keptSet = new Set(keptIds);
  let afterBytes = 0;
  for (const entry of entries) {
    if (keptSet.has(entry.id)) {
      afterBytes += entry.sizeBytes;
    }
  }

  return {
    beforeBytes,
    afterBytes,
    keptIds,
    removedIds,
    errors,
  };
}
