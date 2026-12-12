import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { hasUnsafeEnvironmentRootSymlink } from "../platform-paths";

export const SKILL_CONFLICT_BACKUPS_DIR_NAME = "skill-conflicts";
export const DEFAULT_SKILL_CONFLICT_MAX_PER_TARGET = 5;
export const DEFAULT_SKILL_CONFLICT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_SKILL_CONFLICT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;

const MAX_SCAN_DEPTH = 24;
const MAX_SCAN_ENTRIES = 50_000;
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
): { skillName: string; createdAt: string } {
  const match = TIMESTAMP_SUFFIX_PATTERN.exec(dirName);
  if (match && match.groups) {
    const { skill, year, month, day, hour, minute, second, ms } = match.groups;
    const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.${ms}Z`;
    if (Number.isFinite(Date.parse(iso))) {
      return { skillName: skill, createdAt: iso };
    }
  }
  return {
    skillName: dirName,
    createdAt: new Date(fallbackMtimeMs).toISOString(),
  };
}

async function measureDirectorySafe(
  rootDir: string,
): Promise<{ sizeBytes: number; hasActiveTempFiles: boolean } | null> {
  let scanned = 0;
  let sizeBytes = 0;
  let hasActiveTempFiles = false;

  const visit = async (currentPath: string, depth: number): Promise<boolean> => {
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
      if (path.basename(currentPath).endsWith(".tmp")) {
        hasActiveTempFiles = true;
      }
      return true;
    }
    if (!stat.isDirectory()) {
      return true;
    }
    const children = await fs.readdir(currentPath);
    for (const child of children) {
      if (child.endsWith(".tmp")) {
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
  return { sizeBytes, hasActiveTempFiles };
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
 */
export async function listSkillConflictBackups(
  backupsDir: string,
): Promise<SkillConflictBackupEntry[]> {
  const conflictRoot = path.resolve(
    path.join(backupsDir, SKILL_CONFLICT_BACKUPS_DIR_NAME),
  );
  if (hasUnsafeEnvironmentRootSymlink(conflictRoot)) {
    throw new Error("SKILL_CONFLICT_BACKUP_PATH_INVALID");
  }
  const rootStat = await lstatOrNull(conflictRoot);
  if (!rootStat) {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("SKILL_CONFLICT_BACKUP_PATH_INVALID");
  }

  const entries: SkillConflictBackupEntry[] = [];
  const platformIds = await fs.readdir(conflictRoot);
  for (const platformId of platformIds) {
    if (platformId === "." || platformId === "..") {
      continue;
    }
    const platformDir = path.join(conflictRoot, platformId);
    const platformStat = await lstatOrNull(platformDir);
    if (!platformStat || platformStat.isSymbolicLink() || !platformStat.isDirectory()) {
      continue;
    }
    const backupNames = await fs.readdir(platformDir);
    for (const backupName of backupNames) {
      if (backupName === "." || backupName === ".." || backupName.endsWith(".tmp")) {
        continue;
      }
      const backupDir = path.join(platformDir, backupName);
      const backupStat = await lstatOrNull(backupDir);
      if (!backupStat || backupStat.isSymbolicLink() || !backupStat.isDirectory()) {
        continue;
      }
      const measured = await measureDirectorySafe(backupDir);
      if (!measured) {
        continue;
      }
      const parsed = parseConflictDirectoryName(backupName, backupStat.mtimeMs);
      entries.push({
        id: `${platformId}/${backupName}`,
        platformId,
        skillName: parsed.skillName,
        dirPath: backupDir,
        createdAt: parsed.createdAt,
        sizeBytes: measured.sizeBytes,
        hasActiveTempFiles: measured.hasActiveTempFiles,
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
 * 按每目标条数、最久保留天数与总体积三道边界裁剪 `<backupsDir>/skill-conflicts`，
 * 始终保留每个 `(platformId, skillName)` 最近 1 份有效安全点，且跳过含 `.tmp` 的活跃目录。
 *
 * @param backupsDir - PromptHub 受管 `backups/` 目录绝对路径
 * @param options - 保留上限与 `dryRun` 配置
 * @returns 裁剪前/后字节数、保留与移除 ID 列表及错误列表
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
  const perTargetCount = new Map<string, number>();
  const keptCandidates: SkillConflictBackupEntry[] = [];
  const candidateRemovals = new Set<string>();

  for (const entry of entries) {
    const groupKey = `${entry.platformId}\0${entry.skillName}`;
    const seenCount = perTargetCount.get(groupKey) ?? 0;
    if (seenCount === 0 || entry.hasActiveTempFiles) {
      protectedIds.add(entry.id);
      keptCandidates.push(entry);
      perTargetCount.set(groupKey, seenCount + 1);
      continue;
    }
    const ageMs = nowMs - entryTimeMs(entry);
    if (seenCount < maxPerTarget && ageMs <= maxAgeMs) {
      keptCandidates.push(entry);
      perTargetCount.set(groupKey, seenCount + 1);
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
      errors.push(`${entry.id}: SKILL_CONFLICT_BACKUP_PATH_INVALID`);
      keptIds.push(entry.id);
      continue;
    }
    try {
      const stat = await lstatOrNull(resolvedDir);
      if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
        await fs.rm(resolvedDir, { recursive: true, force: true });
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
