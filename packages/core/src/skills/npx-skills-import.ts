/**
 * `npx skills` 扫描预览、增量冲突比对与受管导入核心引擎。
 *
 * 负责将 `vercel-labs/skills` 全局/项目/显式锁文件与本地物理目录或远端仓库融合校验，
 * 并通过 PromptHub 受管 staging 生命周期将多文件包完整复制至受管目录，
 * 严禁把 `local_repo_path` 直接指向用户原始外部目录。
 */

import fs from "node:fs/promises";
import path from "node:path";

import type { SkillDB } from "@prompthub/db";
import type {
  CreateSkillParams,
  DiscoveredNpxSkillEntry,
  ImportNpxSkillItemResult,
  ImportNpxSkillsRequest,
  ImportNpxSkillsResult,
  ImportNpxSkillsSummary,
  NpxSkillConflictStatus,
  NpxSkillConflictStrategy,
  NpxSkillLockSourceSummary,
  ScanNpxSkillsRequest,
  ScanNpxSkillsResult,
  ScanNpxSkillsSummary,
  Skill,
  SkillFileSnapshot,
  UpdateSkillParams,
} from "@prompthub/shared/types";
import { parseGitRepo } from "@prompthub/shared/utils/git-repo";
import {
  DEFAULT_GITLAB_HOST,
  normalizeGitLabHost,
} from "@prompthub/shared/utils/gitlab-auth";
import { computeStableTextHash } from "@prompthub/shared/utils/skill-identity";
import {
  computeSkillPackageFingerprintV1Sync,
  SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
} from "@prompthub/shared/utils/skill-source-update";
import { decodeSkillFileSnapshot } from "@prompthub/shared/utils/skill-file-snapshot";
import {
  computeRenamedSkillName,
  DEFAULT_NPX_SKILL_CONFLICT_STRATEGY,
  isValidNpxSkillConflictStrategy,
  normalizeNpxSkillName,
  parseNpxSkillLockJson,
  resolveEffectiveNpxCheckoutRef,
  validateSafeNpxRemoteUrl,
} from "@prompthub/shared/utils/npx-skills";
import { getOperationsDir } from "../runtime-paths";
import { cleanupSkillAcquisitionDirectory } from "./acquisition-cleanup";
import { collectSkillDirsFromRepo } from "./directory-discovery";
import {
  readSkillFileSnapshots,
  writeSkillFileSnapshots,
} from "./file-snapshot";
import { materializeRemoteGitRepository } from "./git-materialize";
import {
  resolveSelectedSkillDirectory,
  resolveSkillGitSource,
} from "./git-source";
import { cloneSkillRepository } from "./git-transport";
import {
  readSkillNetworkSettings,
  skillFetchOptions,
  skillGitEnvironment,
} from "./network-settings";
import { fetchRemoteBytes } from "./remote-fetch";
import { parseSkillMd, serializeSkillMd } from "./skill-frontmatter";
import {
  computeNpxSkillPackageSha256,
  findSafeLocalSkillDirectory,
  listDirectSkillSubdirectories,
  readAndValidateLocalSkillPackage,
  readBoundedNpxLockfileText,
  resolveNpxSkillDiscoveryTargets,
  type NpxSkillsFsEnvironment,
  type ResolvedLocalSkillPackage,
} from "./npx-skills-fs";

const PROTOCOL_TYPE_SKILL = "skill" as const;
const SOURCE_BINDING_STATE_BOUND = "bound" as const;
const SOURCE_LABEL_NPX_SKILLS = "npx skills";
const IMPORT_STAGE_PREFIX = "skill-npx-import-";
const REMOTE_STAGE_PREFIX = "skill-npx-remote-";
const OVERWRITE_VERSION_NOTE = "Before overwriting from npx skills import";
const REMOTE_SKIPPED_MESSAGE =
  "Remote-only skill skipped because includeRemote is false";
const LOCAL_MISSING_NO_REMOTE_MESSAGE =
  "Local skill directory not found and no remote source URL is available";

/** `npx skills` 锁文件解析或访问失败的领域错误。 */
export class NpxSkillsLockError extends Error {
  readonly code: string;

  /**
   * 创建带稳定错误码的 `npx skills` 领域异常。
   *
   * @param code - 稳定错误码
   * @param message - 脱敏后的错误描述
   * @throws {never} 本构造函数不主动抛出异常
   */
  constructor(code: string, message: string) {
    super(message);
    this.name = "NpxSkillsLockError";
    this.code = code;
  }
}

/** 扫描与导入引擎的可注入外部依赖（用于测试隔离宿主目录与网络）。 */
export interface NpxSkillsImportDeps {
  env?: NpxSkillsFsEnvironment;
  gitCloneImpl?: typeof cloneSkillRepository;
  fetchArchive?: (url: string) => Promise<Uint8Array>;
  now?: () => number;
}

interface ScannedInternalRecord {
  entry: DiscoveredNpxSkillEntry;
  localPackage?: ResolvedLocalSkillPackage;
  existingSkill?: Skill;
}

/**
 * 判断捕获到的异常是否携带指定文件系统错误码（如 `ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @param code - 期望匹配的文件系统错误码
 * @returns 命中时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function hasErrnoCode(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }

  return (error as NodeJS.ErrnoException).code === code;
}

/**
 * 规范化远端仓库 URL 以便跨来源比对同一 Skill 坐标。
 *
 * @param rawUrl - 原始远端 URL
 * @returns 归一化后的小写仓库坐标，无法识别时返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function normalizeSourceComparisonUrl(
  rawUrl: string | undefined,
): string | undefined {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return undefined;
  }

  const parsedRepo = parseGitRepo(rawUrl);
  if (parsedRepo !== null) {
    return `${parsedRepo.host}/${parsedRepo.owner}/${parsedRepo.repo}`.toLowerCase();
  }

  const checked = validateSafeNpxRemoteUrl(rawUrl);
  if (!checked.ok) {
    return undefined;
  }

  return checked.url.replace(/\.git$/iu, "").toLowerCase();
}

/**
 * 规范化仓库内子目录路径以便进行来源坐标等价比较。
 *
 * @param rawDir - 原始子目录路径
 * @returns 规范化相对目录（根级时返回空字符串）
 * @throws {never} 本函数不主动抛出异常
 */
function normalizeDirectoryComparison(rawDir: string | undefined): string {
  if (typeof rawDir !== "string") {
    return "";
  }

  const trimmed = rawDir
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\/+/u, "")
    .replace(/\/+$/u, "");
  if (trimmed === "." || trimmed.length === 0) {
    return "";
  }

  return trimmed.toLowerCase();
}

/**
 * 按名称、逻辑名/Slug 及远端坐标在现有 Skill 库中匹配潜在冲突记录。
 *
 * @param existingSkills - 当前 SQLite 中的全部 Skill
 * @param candidateName - 规范化后的候选 Skill 名称
 * @param candidateKey - 原始锁文件键名
 * @param sourceUrl - 候选远端仓库 URL
 * @param sourceDirectory - 候选仓库内相对目录
 * @returns 命中的既有 Skill；无冲突时返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function findMatchingExistingSkill(
  existingSkills: readonly Skill[],
  candidateName: string,
  candidateKey: string,
  sourceUrl: string | undefined,
  sourceDirectory: string | undefined,
): Skill | undefined {
  const lowerName = candidateName.toLowerCase();
  const lowerKey = candidateKey.toLowerCase();

  for (const skill of existingSkills) {
    if (skill.name.toLowerCase() === lowerName) {
      return skill;
    }
  }

  for (const skill of existingSkills) {
    if (
      (skill.logical_name !== undefined &&
        skill.logical_name.toLowerCase() === lowerName) ||
      (skill.registry_slug !== undefined &&
        (skill.registry_slug.toLowerCase() === lowerName ||
          skill.registry_slug.toLowerCase() === lowerKey))
    ) {
      return skill;
    }
  }

  const normalizedCandidateUrl = normalizeSourceComparisonUrl(sourceUrl);
  if (normalizedCandidateUrl === undefined) {
    return undefined;
  }

  // 仅当锁条目显式声明了子目录（skillPath 非空）时才允许按 (source_url, source_directory) 归并；
  // 同仓库多 Skill 均省略 skillPath 时绝不能互相匹配，防止 overwrite 把同名仓库的其他 Skill 覆写掉。
  const normalizedCandidateDir = normalizeDirectoryComparison(sourceDirectory);
  if (normalizedCandidateDir.length === 0) {
    return undefined;
  }

  for (const skill of existingSkills) {
    const existingUrl = normalizeSourceComparisonUrl(skill.source_url);
    if (existingUrl !== normalizedCandidateUrl) {
      continue;
    }

    const existingDir = normalizeDirectoryComparison(skill.source_directory);
    if (existingDir === normalizedCandidateDir) {
      return skill;
    }
  }

  return undefined;
}

/**
 * 读取既有 Skill 的受管包 SHA-256（带缓存，避免多条比对重复扫盘）。
 *
 * @param existing - 既有 Skill 记录
 * @param cache - 按 Skill ID 缓存的 SHA-256 映射
 * @returns 计算出的 SHA-256；无法读取目录包时返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
async function getExistingSkillPackageSha256(
  existing: Skill,
  cache: Map<string, string | null>,
): Promise<string | undefined> {
  if (cache.has(existing.id)) {
    const cached = cache.get(existing.id);
    if (cached === null || cached === undefined) {
      return undefined;
    }
    return cached;
  }

  if (
    typeof existing.local_repo_path !== "string" ||
    existing.local_repo_path.trim().length === 0
  ) {
    cache.set(existing.id, null);
    return undefined;
  }

  try {
    const files = await readSkillFileSnapshots(existing.local_repo_path);
    const sha256 = computeNpxSkillPackageSha256(files);
    cache.set(existing.id, sha256);
    return sha256;
  } catch {
    cache.set(existing.id, null);
    return undefined;
  }
}

/**
 * 比对候选条目与既有 Skill 的内容指纹/哈希，判定 `new` / `unchanged` / `conflict`。
 *
 * @param existing - 命中的既有 Skill
 * @param localPackage - 本地物理包解析结果（若存在）
 * @param lockComputedHash - 锁文件记录的 `computedHash`
 * @param lockFolderHash - 锁文件记录的 `skillFolderHash`
 * @param existingShaCache - 既有 Skill 包 SHA-256 缓存
 * @returns 增量比对状态
 * @throws {never} 本函数不主动抛出异常
 */
async function resolveConflictStatus(
  existing: Skill | undefined,
  localPackage: ResolvedLocalSkillPackage | undefined,
  lockComputedHash: string | undefined,
  lockFolderHash: string | undefined,
  existingShaCache: Map<string, string | null>,
): Promise<NpxSkillConflictStatus> {
  if (existing === undefined) {
    return "new";
  }

  if (localPackage !== undefined) {
    if (
      existing.directory_fingerprint !== undefined &&
      existing.directory_fingerprint === localPackage.directoryFingerprint
    ) {
      return "unchanged";
    }

    const existingSha = await getExistingSkillPackageSha256(
      existing,
      existingShaCache,
    );
    if (existingSha !== undefined && existingSha === localPackage.computedHash) {
      return "unchanged";
    }

    return "conflict";
  }

  const existingSha = await getExistingSkillPackageSha256(
    existing,
    existingShaCache,
  );
  if (
    lockComputedHash !== undefined &&
    existingSha !== undefined &&
    lockComputedHash.toLowerCase() === existingSha.toLowerCase()
  ) {
    return "unchanged";
  }

  if (
    lockFolderHash !== undefined &&
    existing.installed_directory_fingerprint !== undefined &&
    lockFolderHash.toLowerCase() ===
      existing.installed_directory_fingerprint.toLowerCase()
  ) {
    return "unchanged";
  }

  return "conflict";
}

/**
 * 统计扫描预览结果的各项汇总计数。
 *
 * @param entries - 扫描发现的全部条目
 * @returns 扫描汇总计数
 * @throws {never} 本函数不主动抛出异常
 */
function buildScanSummary(
  entries: readonly DiscoveredNpxSkillEntry[],
): ScanNpxSkillsSummary {
  let newCount = 0;
  let conflictCount = 0;
  let unchangedCount = 0;
  let localCount = 0;
  let remoteOnlyCount = 0;
  let invalidCount = 0;

  for (const entry of entries) {
    if (entry.availability === "local") {
      localCount += 1;
    } else if (entry.availability === "remote-only") {
      remoteOnlyCount += 1;
    } else {
      invalidCount += 1;
    }

    if (entry.availability === "invalid") {
      continue;
    }

    if (entry.conflictStatus === "new") {
      newCount += 1;
    } else if (entry.conflictStatus === "conflict") {
      conflictCount += 1;
    } else {
      unchangedCount += 1;
    }
  }

  return {
    total: entries.length,
    newCount,
    conflictCount,
    unchangedCount,
    localCount,
    remoteOnlyCount,
    invalidCount,
  };
}

/**
 * 构造稳定的内部扫描结果（同时携带可复用的本地包解析缓存与命中 Skill 引用）。
 *
 * @param skillDb - SQLite Skill 数据访问对象
 * @param request - 扫描请求
 * @param deps - 可注入外部依赖
 * @returns 来源摘要列表与内部扫描记录数组
 * @throws {NpxSkillsLockError} 当锁文件不存在（显式指定）、畸形 JSON、非对象或路径不安全时抛出
 */
async function scanNpxSkillsInternal(
  skillDb: SkillDB,
  request: ScanNpxSkillsRequest,
  deps: NpxSkillsImportDeps = {},
): Promise<{
  sources: NpxSkillLockSourceSummary[];
  records: ScannedInternalRecord[];
}> {
  let discovery;
  try {
    discovery = await resolveNpxSkillDiscoveryTargets(request, deps.env);
  } catch (error) {
    let message = "Failed to resolve npx skills discovery targets";
    if (error instanceof Error && error.message.trim().length > 0) {
      message = error.message;
    }
    throw new NpxSkillsLockError("INVALID_LOCK_PATH", message);
  }

  const existingSkills = skillDb.getAll();
  const existingShaCache = new Map<string, string | null>();
  const sources: NpxSkillLockSourceSummary[] = [];
  const records: ScannedInternalRecord[] = [];
  const seenEntryIds = new Set<string>();

  for (const lockTarget of discovery.lockTargets) {
    let rawText: string;
    try {
      rawText = await readBoundedNpxLockfileText(
        lockTarget.filePath,
        lockTarget.allowedRoot,
      );
    } catch (error) {
      let message = "Failed to read lockfile";
      if (error instanceof Error && error.message.trim().length > 0) {
        message = error.message;
      }
      throw new NpxSkillsLockError(
        "LOCKFILE_READ_ERROR",
        `${lockTarget.filePath}: ${message}`,
      );
    }

    const parsed = parseNpxSkillLockJson(rawText);
    if (parsed.ok === false) {
      throw new NpxSkillsLockError(
        "INVALID_LOCKFILE",
        `${lockTarget.filePath}: ${parsed.error}`,
      );
    }

    sources.push({
      path: lockTarget.filePath,
      scope: lockTarget.scope,
      version: parsed.version,
      entryCount: parsed.entries.length,
    });

    for (const lockEntry of parsed.entries) {
      const entryId = `${lockTarget.filePath}::${lockEntry.key}`;
      if (seenEntryIds.has(entryId)) {
        continue;
      }
      seenEntryIds.add(entryId);

      if (!lockEntry.valid) {
        records.push({
          entry: {
            entryId,
            key: lockEntry.key,
            name: lockEntry.normalizedName,
            originalName: lockEntry.key,
            scope: lockTarget.scope,
            lockFilePath: lockTarget.filePath,
            availability: "invalid",
            conflictStatus: "new",
            sourceType: lockEntry.sourceType,
            error: lockEntry.error,
          },
        });
        continue;
      }

      const candidateDirNames = [lockEntry.key, lockEntry.normalizedName];
      if (lockEntry.sourceDirectory !== undefined) {
        const dirBase = path.posix.basename(lockEntry.sourceDirectory);
        if (dirBase.length > 0) {
          candidateDirNames.push(dirBase);
        }
      }

      const foundLocal = await findSafeLocalSkillDirectory(
        lockTarget.localSearchRoots,
        candidateDirNames,
      );

      if (foundLocal.status === "unsafe") {
        records.push({
          entry: {
            entryId,
            key: lockEntry.key,
            name: lockEntry.normalizedName,
            originalName: lockEntry.key,
            scope: lockTarget.scope,
            lockFilePath: lockTarget.filePath,
            availability: "invalid",
            conflictStatus: "new",
            source: lockEntry.source,
            sourceType: lockEntry.sourceType,
            sourceUrl: lockEntry.sourceUrl,
            sourceDirectory: lockEntry.sourceDirectory,
            sourceBranch: lockEntry.sourceBranch,
            ref: lockEntry.sourceRef,
            computedHash: lockEntry.entry.computedHash,
            skillFolderHash: lockEntry.entry.skillFolderHash,
            commit: lockEntry.entry.commit,
            installedAt: lockEntry.entry.installedAt,
            updatedAt: lockEntry.entry.updatedAt,
            error: foundLocal.error,
          },
        });
        continue;
      }

      let localPackage: ResolvedLocalSkillPackage | undefined;
      if (foundLocal.status === "found") {
        try {
          localPackage = await readAndValidateLocalSkillPackage(
            foundLocal.dirPath,
            foundLocal.searchRoot,
          );
        } catch (error) {
          let message = "Local skill package validation failed";
          if (error instanceof Error && error.message.trim().length > 0) {
            message = error.message;
          }
          records.push({
            entry: {
              entryId,
              key: lockEntry.key,
              name: lockEntry.normalizedName,
              originalName: lockEntry.key,
              scope: lockTarget.scope,
              lockFilePath: lockTarget.filePath,
              localDirPath: foundLocal.dirPath,
              availability: "invalid",
              conflictStatus: "new",
              source: lockEntry.source,
              sourceType: lockEntry.sourceType,
              sourceUrl: lockEntry.sourceUrl,
              sourceDirectory: lockEntry.sourceDirectory,
              sourceBranch: lockEntry.sourceBranch,
              computedHash: lockEntry.entry.computedHash,
              skillFolderHash: lockEntry.entry.skillFolderHash,
              commit: lockEntry.entry.commit,
              installedAt: lockEntry.entry.installedAt,
              updatedAt: lockEntry.entry.updatedAt,
              error: message,
            },
          });
          continue;
        }
      }

      if (localPackage === undefined && lockEntry.sourceUrl === undefined) {
        records.push({
          entry: {
            entryId,
            key: lockEntry.key,
            name: lockEntry.normalizedName,
            originalName: lockEntry.key,
            scope: lockTarget.scope,
            lockFilePath: lockTarget.filePath,
            availability: "invalid",
            conflictStatus: "new",
            source: lockEntry.source,
            sourceType: lockEntry.sourceType,
            sourceDirectory: lockEntry.sourceDirectory,
            sourceBranch: lockEntry.sourceBranch,
            ref: lockEntry.sourceRef,
            computedHash: lockEntry.entry.computedHash,
            skillFolderHash: lockEntry.entry.skillFolderHash,
            commit: lockEntry.entry.commit,
            installedAt: lockEntry.entry.installedAt,
            updatedAt: lockEntry.entry.updatedAt,
            error: LOCAL_MISSING_NO_REMOTE_MESSAGE,
          },
        });
        continue;
      }

      let resolvedName = lockEntry.normalizedName;
      let originalName = lockEntry.key;
      let description: string | undefined;
      let version: string | undefined;
      let author: string | undefined;
      let tags: string[] | undefined;
      let fileCount: number | undefined;
      let computedHash = lockEntry.entry.computedHash;

      if (localPackage !== undefined) {
        const frontmatter = localPackage.parsedSkillMd.frontmatter;
        const normalizedFrontmatterName = normalizeNpxSkillName(
          frontmatter.name,
        );
        if (normalizedFrontmatterName.length > 0) {
          resolvedName = normalizedFrontmatterName;
          originalName = frontmatter.name;
        }
        description = frontmatter.description;
        version = frontmatter.version;
        author = frontmatter.author;
        tags = frontmatter.tags;
        fileCount = localPackage.files.length;
        computedHash = localPackage.computedHash;
      }

      const existing = findMatchingExistingSkill(
        existingSkills,
        resolvedName,
        lockEntry.key,
        lockEntry.sourceUrl,
        lockEntry.sourceDirectory,
      );
      const conflictStatus = await resolveConflictStatus(
        existing,
        localPackage,
        lockEntry.entry.computedHash,
        lockEntry.entry.skillFolderHash,
        existingShaCache,
      );

      let availability: DiscoveredNpxSkillEntry["availability"] = "remote-only";
      if (localPackage !== undefined) {
        availability = "local";
      }

      records.push({
        entry: {
          entryId,
          key: lockEntry.key,
          name: resolvedName,
          originalName,
          description,
          version,
          author,
          tags,
          scope: lockTarget.scope,
          lockFilePath: lockTarget.filePath,
          localDirPath: localPackage?.dirPath,
          availability,
          conflictStatus,
          existingSkillId: existing?.id,
          existingSkillName: existing?.name,
          source: lockEntry.source,
          sourceType: lockEntry.sourceType,
          sourceUrl: lockEntry.sourceUrl,
          sourceDirectory: lockEntry.sourceDirectory,
          sourceBranch: lockEntry.sourceBranch,
          ref: lockEntry.sourceRef,
          computedHash,
          skillFolderHash: lockEntry.entry.skillFolderHash,
          commit: lockEntry.sourceCommit,
          installedAt: lockEntry.entry.installedAt,
          updatedAt: lockEntry.entry.updatedAt,
          fileCount,
          safetyReport: localPackage?.safetyReport,
        },
        localPackage,
        existingSkill: existing,
      });
    }
  }

  for (const dirTarget of discovery.directoryTargets) {
    let subEntries;
    try {
      subEntries = await listDirectSkillSubdirectories(dirTarget.directoryPath);
    } catch (error) {
      let message = "Failed to scan skill directory";
      if (error instanceof Error && error.message.trim().length > 0) {
        message = error.message;
      }
      throw new NpxSkillsLockError(
        "SKILL_DIR_SCAN_ERROR",
        `${dirTarget.directoryPath}: ${message}`,
      );
    }

    sources.push({
      path: dirTarget.directoryPath,
      scope: dirTarget.scope,
      entryCount: subEntries.length,
    });

    for (const subEntry of subEntries) {
      const entryId = `${dirTarget.directoryPath}::${subEntry.name}`;
      if (seenEntryIds.has(entryId)) {
        continue;
      }
      seenEntryIds.add(entryId);

      if (subEntry.status === "unsafe") {
        records.push({
          entry: {
            entryId,
            key: subEntry.name,
            name: normalizeNpxSkillName(subEntry.name),
            originalName: subEntry.name,
            scope: dirTarget.scope,
            availability: "invalid",
            conflictStatus: "new",
            sourceType: "local",
            error: subEntry.error,
          },
        });
        continue;
      }

      let localPackage: ResolvedLocalSkillPackage;
      try {
        localPackage = await readAndValidateLocalSkillPackage(
          subEntry.dirPath,
          dirTarget.directoryPath,
        );
      } catch (error) {
        let message = "Local skill package validation failed";
        if (error instanceof Error && error.message.trim().length > 0) {
          message = error.message;
        }
        records.push({
          entry: {
            entryId,
            key: subEntry.name,
            name: subEntry.normalizedName,
            originalName: subEntry.name,
            scope: dirTarget.scope,
            localDirPath: subEntry.dirPath,
            availability: "invalid",
            conflictStatus: "new",
            sourceType: "local",
            error: message,
          },
        });
        continue;
      }

      const frontmatter = localPackage.parsedSkillMd.frontmatter;
      let resolvedName = subEntry.normalizedName;
      let originalName = subEntry.name;
      const normalizedFrontmatterName = normalizeNpxSkillName(frontmatter.name);
      if (normalizedFrontmatterName.length > 0) {
        resolvedName = normalizedFrontmatterName;
        originalName = frontmatter.name;
      }

      const existing = findMatchingExistingSkill(
        existingSkills,
        resolvedName,
        subEntry.name,
        undefined,
        undefined,
      );
      const conflictStatus = await resolveConflictStatus(
        existing,
        localPackage,
        undefined,
        undefined,
        existingShaCache,
      );

      records.push({
        entry: {
          entryId,
          key: subEntry.name,
          name: resolvedName,
          originalName,
          description: frontmatter.description,
          version: frontmatter.version,
          author: frontmatter.author,
          tags: frontmatter.tags,
          scope: dirTarget.scope,
          localDirPath: localPackage.dirPath,
          availability: "local",
          conflictStatus,
          existingSkillId: existing?.id,
          existingSkillName: existing?.name,
          source: resolvedName,
          sourceType: "local",
          computedHash: localPackage.computedHash,
          fileCount: localPackage.files.length,
          safetyReport: localPackage.safetyReport,
        },
        localPackage,
        existingSkill: existing,
      });
    }
  }

  return {
    sources,
    records,
  };
}

/**
 * 扫描并预览 `npx skills` 锁文件与本地物理包，执行全链路安全校验与增量冲突比对。
 * 本操作严格只读，不会修改 SQLite 数据库或任何磁盘目录。
 *
 * @param skillDb - SQLite Skill 数据访问对象
 * @param request - 扫描参数
 * @param deps - 可注入外部依赖
 * @returns 扫描来源摘要、条目列表与分类计数
 * @throws {NpxSkillsLockError} 锁文件畸形、路径不安全或读取失败时抛出
 */
export async function scanNpxSkills(
  skillDb: SkillDB,
  request: ScanNpxSkillsRequest = {},
  deps: NpxSkillsImportDeps = {},
): Promise<ScanNpxSkillsResult> {
  const { sources, records } = await scanNpxSkillsInternal(
    skillDb,
    request,
    deps,
  );
  const entries = records.map((record) => record.entry);

  return {
    sources,
    entries,
    summary: buildScanSummary(entries),
  };
}

/**
 * 默认远端压缩包下载器（复用 PromptHub 现有主机绑定 GitLab/GitHub 凭据边界与有界网络策略）。
 *
 * @param source - 归档下载地址
 * @returns 归档字节数组
 * @throws {Error} 远程抓取失败或违反安全网络边界时抛出
 */
async function defaultFetchArchive(source: string): Promise<Uint8Array> {
  const settings = readSkillNetworkSettings();
  const parsedUrl = new URL(source);
  let target = source;
  if (parsedUrl.hostname === "codeload.github.com") {
    const match = parsedUrl.pathname.match(/^\/([^/]+)\/([^/]+)\/zip\/(.+)$/u);
    if (match !== null && settings.githubToken) {
      target = `https://api.github.com/repos/${match[1]}/${match[2]}/zipball/${match[3]}`;
    }
  }

  const fetchOptions = skillFetchOptions(settings);
  const configuredGitlabHost = normalizeGitLabHost(settings.gitlabHost);
  const targetUrl = new URL(target);
  if (
    configuredGitlabHost.length > 0 &&
    configuredGitlabHost !== DEFAULT_GITLAB_HOST &&
    targetUrl.host.toLowerCase() === configuredGitlabHost
  ) {
    fetchOptions.allowPrivateNetwork = true;
    if (targetUrl.protocol === "http:") {
      fetchOptions.allowInsecurePrivateNetworkHttp = true;
    }
  }

  return fetchRemoteBytes(target, 0, fetchOptions);
}

/**
 * 为 `remote-only` 锁文件条目通过现有安全 Git / HTTPS 归档链路拉取完整目录包并执行校验。
 *
 * @param entry - 候选锁文件条目
 * @param deps - 可注入外部依赖
 * @returns 经过安全校验与预检扫描的远端包解析结果
 * @throws {Error} 远端 URL 非法、拉取失败或包内容未通过校验时抛出
 */
async function fetchAndValidateRemoteNpxSkill(
  entry: DiscoveredNpxSkillEntry,
  deps: NpxSkillsImportDeps,
): Promise<ResolvedLocalSkillPackage> {
  if (entry.sourceUrl === undefined) {
    throw new Error("Remote-only skill is missing a validated sourceUrl");
  }

  const urlCheck = validateSafeNpxRemoteUrl(entry.sourceUrl);
  if (urlCheck.ok === false) {
    throw new Error(urlCheck.error);
  }

  const gitSource = resolveSkillGitSource(urlCheck.url, {
    branch: entry.sourceBranch,
    directory: entry.sourceDirectory,
  });
  if (gitSource === null) {
    throw new Error(`Unsupported remote Git repository URL: ${urlCheck.url}`);
  }

  const parsedRepo = parseGitRepo(gitSource.cloneUrl);
  if (parsedRepo === null) {
    throw new Error(`Unsupported remote Git repository URL: ${urlCheck.url}`);
  }

  const settings = readSkillNetworkSettings();
  const configuredGitlabHost = normalizeGitLabHost(settings.gitlabHost);
  const isCustomHttpGitLab =
    configuredGitlabHost.length > 0 &&
    configuredGitlabHost !== DEFAULT_GITLAB_HOST &&
    parsedRepo.protocol === "http" &&
    parsedRepo.host.toLowerCase() === configuredGitlabHost;

  let gitlabHostOption: string | undefined;
  if (configuredGitlabHost.length > 0) {
    gitlabHostOption = configuredGitlabHost;
  }

  const fetchArchiveImpl = deps.fetchArchive ?? defaultFetchArchive;
  const cloneImpl: typeof cloneSkillRepository =
    deps.gitCloneImpl ??
    ((repoUrl, destination, branch, directory) =>
      cloneSkillRepository(
        repoUrl,
        destination,
        branch,
        directory,
        undefined,
        skillGitEnvironment(repoUrl, settings),
        {
          isGitLabTarget:
            gitlabHostOption !== undefined &&
            parsedRepo.host.toLowerCase() === gitlabHostOption,
        },
      ));

  const checkoutRefCheck = resolveEffectiveNpxCheckoutRef({
    commit: entry.commit,
    ref: entry.ref,
    branch: gitSource.branch,
  });
  if (checkoutRefCheck.ok === false) {
    throw new Error(checkoutRefCheck.error);
  }
  const checkoutRef = checkoutRefCheck.ref;

  await fs.mkdir(getOperationsDir(), { recursive: true });
  const tempRoot = await fs.mkdtemp(
    path.join(getOperationsDir(), REMOTE_STAGE_PREFIX),
  );

  try {
    const checkoutDir = await materializeRemoteGitRepository(
      parsedRepo,
      checkoutRef,
      tempRoot,
      fetchArchiveImpl,
      gitSource.directory,
      cloneImpl,
      {
        gitlabHost: gitlabHostOption,
        allowInsecureHttpArchive: isCustomHttpGitLab,
      },
    );

    let selectedDir: string;
    if (gitSource.directory !== undefined) {
      selectedDir = await resolveSelectedSkillDirectory(
        checkoutDir,
        gitSource.directory,
      );
    } else {
      const repoSkillDirs = await collectSkillDirsFromRepo(checkoutDir);
      if (repoSkillDirs.length === 0) {
        throw new Error("Remote repository does not contain a valid SKILL.md");
      }

      if (repoSkillDirs.length === 1) {
        selectedDir = repoSkillDirs[0];
      } else {
        const matchedByName = repoSkillDirs.find(
          (dir) =>
            normalizeNpxSkillName(path.basename(dir)) === entry.name.toLowerCase(),
        );
        if (matchedByName === undefined) {
          throw new Error(
            `Remote repository contains multiple skills; unable to disambiguate "${entry.name}"`,
          );
        }
        selectedDir = matchedByName;
      }
    }

    const fetchedPackage = await readAndValidateLocalSkillPackage(
      selectedDir,
      checkoutDir,
    );
    if (
      entry.computedHash !== undefined &&
      entry.computedHash.trim().length > 0 &&
      fetchedPackage.computedHash.toLowerCase() !==
        entry.computedHash.trim().toLowerCase()
    ) {
      throw new Error(
        `Remote skill package hash mismatch for "${entry.name}"`,
      );
    }

    return fetchedPackage;
  } finally {
    await cleanupSkillAcquisitionDirectory(tempRoot);
  }
}

/**
 * 将校验完成的 Skill 包复制到 PromptHub 临时 staging 目录并提交至受管存储。
 * 全程确保 `local_repo_path` 归属 PromptHub 受管目录，绝不指向用户原始外部路径。
 *
 * @param skillDb - SQLite Skill 数据访问对象
 * @param finalName - 最终写入数据库的 Skill 名称
 * @param entry - 扫描发现的原始元数据条目
 * @param pkg - 校验完成的本地或远端包数据
 * @param existing - 若为 `overwrite` 则传入待更新的既有 Skill
 * @param now - 时间戳生成器
 * @returns 落盘后的受管 Skill 记录
 * @throws {Error} 落盘失败或托管路径校验不通过时抛出
 */
async function persistManagedNpxSkillPackage(
  skillDb: SkillDB,
  finalName: string,
  entry: DiscoveredNpxSkillEntry,
  pkg: ResolvedLocalSkillPackage,
  existing: Skill | undefined,
  now: () => number,
): Promise<Skill> {
  const needsEntrypointRename =
    normalizeNpxSkillName(pkg.parsedSkillMd.frontmatter.name) !== finalName;

  let finalEntryContent = pkg.entryContent;
  let stagedFiles: readonly SkillFileSnapshot[] = pkg.files;
  if (needsEntrypointRename) {
    finalEntryContent = serializeSkillMd({
      name: finalName,
      instructions: pkg.parsedSkillMd.body,
      preservedFrontmatter: pkg.parsedSkillMd.rawFrontmatter,
    });
    stagedFiles = pkg.files.map((file) => {
      if (file.relativePath.toLowerCase() === "skill.md") {
        return {
          relativePath: file.relativePath,
          content: finalEntryContent,
        };
      }
      return file;
    });
  }

  const finalParsed = parseSkillMd(finalEntryContent);
  const frontmatter = finalParsed?.frontmatter ?? pkg.parsedSkillMd.frontmatter;
  const fingerprintResult = computeSkillPackageFingerprintV1Sync(
    stagedFiles.map((file) => ({
      path: file.relativePath,
      data: decodeSkillFileSnapshot(file),
    })),
  );
  const contentHash = computeStableTextHash(finalEntryContent);

  let safeSourceUrl: string | undefined;
  if (entry.sourceUrl !== undefined) {
    const urlCheck = validateSafeNpxRemoteUrl(entry.sourceUrl);
    if (urlCheck.ok) {
      safeSourceUrl = urlCheck.url;
    }
  }

  let sourceBindingState: Skill["source_binding_state"];
  if (safeSourceUrl !== undefined) {
    sourceBindingState = SOURCE_BINDING_STATE_BOUND;
  }

  const timestamp = now();
  await fs.mkdir(getOperationsDir(), { recursive: true });
  const stageDir = await fs.mkdtemp(
    path.join(getOperationsDir(), IMPORT_STAGE_PREFIX),
  );

  let savedSkill: Skill | null = null;
  try {
    await writeSkillFileSnapshots(stageDir, stagedFiles);

    const persistedRefCheck = resolveEffectiveNpxCheckoutRef({
      commit: entry.commit,
      ref: entry.ref,
      branch: entry.sourceBranch,
    });
    let persistedSourceBranch: string | undefined;
    if (persistedRefCheck.ok) {
      persistedSourceBranch = persistedRefCheck.ref;
    }

    if (existing !== undefined) {
      let previousFiles: SkillFileSnapshot[] | undefined;
      if (
        typeof existing.local_repo_path === "string" &&
        existing.local_repo_path.trim().length > 0
      ) {
        try {
          previousFiles = await readSkillFileSnapshots(existing.local_repo_path);
        } catch (error) {
          // 仅允许在原托管目录确实不存在（ENOENT）时缺省旧快照；
          // 超限附件、权限或软链读取失败一律 fail-closed 终止覆写，保全原包与版本历史。
          if (hasErrnoCode(error, "ENOENT")) {
            previousFiles = undefined;
          } else {
            throw error;
          }
        }
      }

      const updateParams: UpdateSkillParams = {
        description: frontmatter.description ?? existing.description,
        version: frontmatter.version ?? existing.version,
        author: frontmatter.author ?? existing.author,
        tags: frontmatter.tags ?? existing.tags,
        content: finalEntryContent,
        instructions: finalEntryContent,
        local_repo_path: stageDir,
        directory_fingerprint: fingerprintResult.fingerprint,
        installed_directory_fingerprint: fingerprintResult.fingerprint,
        installed_content_hash: contentHash,
        fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
        source_url: safeSourceUrl ?? existing.source_url,
        source_label: SOURCE_LABEL_NPX_SKILLS,
        source_branch: persistedSourceBranch ?? existing.source_branch,
        source_directory: entry.sourceDirectory ?? existing.source_directory,
        source_binding_state:
          sourceBindingState ?? existing.source_binding_state,
        installed_version: frontmatter.version ?? existing.installed_version,
        updated_from_store_at: timestamp,
        safetyReport: pkg.safetyReport,
      };

      const finalized = skillDb.finalizePackageUpdate(
        existing.id,
        updateParams,
        OVERWRITE_VERSION_NOTE,
        previousFiles,
        existing,
      );
      if (finalized === null) {
        throw new Error(`Existing skill disappeared during overwrite: ${existing.id}`);
      }
      savedSkill = finalized.skill;
    } else {
      const createParams: CreateSkillParams = {
        name: finalName,
        description: frontmatter.description,
        version: frontmatter.version,
        author: frontmatter.author,
        tags: frontmatter.tags ?? [],
        original_tags: frontmatter.tags ?? [],
        is_favorite: false,
        protocol_type: PROTOCOL_TYPE_SKILL,
        content: finalEntryContent,
        instructions: finalEntryContent,
        local_repo_path: stageDir,
        directory_fingerprint: fingerprintResult.fingerprint,
        installed_directory_fingerprint: fingerprintResult.fingerprint,
        installed_content_hash: contentHash,
        fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
        source_url: safeSourceUrl,
        source_label: SOURCE_LABEL_NPX_SKILLS,
        source_branch: persistedSourceBranch,
        source_directory: entry.sourceDirectory,
        logical_name: finalName,
        source_binding_state: sourceBindingState,
        installed_version: frontmatter.version,
        installed_at: timestamp,
        safetyReport: pkg.safetyReport,
      };

      savedSkill = skillDb.create(createParams);
    }

    if (
      entry.localDirPath !== undefined &&
      savedSkill.local_repo_path !== undefined &&
      path.resolve(savedSkill.local_repo_path) === path.resolve(entry.localDirPath)
    ) {
      throw new Error(
        "Managed skill import must never link directly to the external source directory",
      );
    }

    return savedSkill;
  } finally {
    const retainedByDb =
      savedSkill !== null &&
      savedSkill.local_repo_path !== undefined &&
      path.resolve(savedSkill.local_repo_path) === path.resolve(stageDir);
    if (!retainedByDb) {
      await fs.rm(stageDir, {
        recursive: true,
        force: true,
      });
    }
  }
}

/**
 * 统计导入结果汇总计数。
 *
 * @param items - 全部单条导入结果
 * @returns 汇总统计对象
 * @throws {never} 本函数不主动抛出异常
 */
function buildImportSummary(
  items: readonly ImportNpxSkillItemResult[],
): ImportNpxSkillsSummary {
  let imported = 0;
  let overwritten = 0;
  let renamed = 0;
  let skipped = 0;
  let failed = 0;

  for (const item of items) {
    if (item.action === "imported") {
      imported += 1;
    } else if (item.action === "overwritten") {
      overwritten += 1;
    } else if (item.action === "renamed") {
      renamed += 1;
    } else if (item.action === "skipped") {
      skipped += 1;
    } else {
      failed += 1;
    }
  }

  return {
    total: items.length,
    imported,
    overwritten,
    renamed,
    skipped,
    failed,
  };
}

/**
 * 执行 `npx skills` 增量导入：支持 `skip` / `overwrite` / `rename` 冲突策略、
 * 按名称白名单过滤、显式勾选拉取 `remote-only` 以及 `dryRun` 无副作用演练。
 *
 * @param skillDb - SQLite Skill 数据访问对象
 * @param request - 导入请求配置
 * @param deps - 可注入外部依赖
 * @returns 逐条执行结果与汇总统计
 * @throws {NpxSkillsLockError} 冲突策略非法或锁文件无法解析时抛出
 */
export async function importNpxSkills(
  skillDb: SkillDB,
  request: ImportNpxSkillsRequest = {},
  deps: NpxSkillsImportDeps = {},
): Promise<ImportNpxSkillsResult> {
  let strategy: NpxSkillConflictStrategy = DEFAULT_NPX_SKILL_CONFLICT_STRATEGY;
  if (request.strategy !== undefined) {
    if (!isValidNpxSkillConflictStrategy(request.strategy)) {
      throw new NpxSkillsLockError(
        "INVALID_STRATEGY",
        "Conflict strategy must be skip, overwrite, or rename",
      );
    }
    strategy = request.strategy;
  }

  const dryRun = request.dryRun === true;
  const includeRemote = request.includeRemote === true;
  const now = deps.now ?? Date.now;

  const { sources, records } = await scanNpxSkillsInternal(
    skillDb,
    request,
    deps,
  );

  // 严格区分未传过滤（undefined = 全部）与显式传入空数组（[] = 空选集，绝不退化为全量导入）。
  let requestedEntryIdSet: Set<string> | undefined;
  if (request.entryIds !== undefined) {
    requestedEntryIdSet = new Set<string>();
    for (const rawEntryId of request.entryIds) {
      const trimmed = rawEntryId.trim();
      if (trimmed.length > 0) {
        requestedEntryIdSet.add(trimmed);
      }
    }
  }

  let requestedFilterSet: Set<string> | undefined;
  if (request.skillNames !== undefined) {
    requestedFilterSet = new Set<string>();
    for (const rawName of request.skillNames) {
      const trimmed = rawName.trim().toLowerCase();
      if (trimmed.length > 0) {
        requestedFilterSet.add(trimmed);
      }
      const normalized = normalizeNpxSkillName(rawName);
      if (normalized.length > 0) {
        requestedFilterSet.add(normalized);
      }
    }
  }

  const reservedNamesLower = new Set<string>(
    skillDb.getAll().map((skill) => skill.name.toLowerCase()),
  );
  const items: ImportNpxSkillItemResult[] = [];

  for (const record of records) {
    const { entry } = record;
    if (
      requestedEntryIdSet !== undefined &&
      !requestedEntryIdSet.has(entry.entryId)
    ) {
      continue;
    }

    if (requestedFilterSet !== undefined) {
      const matchesFilter =
        requestedFilterSet.has(entry.name.toLowerCase()) ||
        requestedFilterSet.has(entry.key.toLowerCase()) ||
        requestedFilterSet.has(entry.originalName.toLowerCase());
      if (!matchesFilter) {
        continue;
      }
    }

    if (entry.availability === "invalid") {
      items.push({
        entryId: entry.entryId,
        key: entry.key,
        name: entry.name,
        action: "failed",
        conflictStatus: entry.conflictStatus,
        availability: entry.availability,
        sourceUrl: entry.sourceUrl,
        error: entry.error ?? "Invalid skill lock entry",
      });
      continue;
    }

    if (entry.availability === "remote-only" && !includeRemote) {
      items.push({
        entryId: entry.entryId,
        key: entry.key,
        name: entry.name,
        action: "skipped",
        conflictStatus: entry.conflictStatus,
        availability: entry.availability,
        sourceUrl: entry.sourceUrl,
        error: REMOTE_SKIPPED_MESSAGE,
      });
      continue;
    }

    const nameAlreadyTaken = reservedNamesLower.has(entry.name.toLowerCase());
    let effectiveExisting = record.existingSkill;
    if (effectiveExisting === undefined && nameAlreadyTaken) {
      const byName = skillDb.getByName(entry.name);
      if (byName !== null) {
        effectiveExisting = byName;
      }
    }

    if (effectiveExisting !== undefined || nameAlreadyTaken) {
      if (strategy === "skip") {
        items.push({
          entryId: entry.entryId,
          key: entry.key,
          name: entry.name,
          finalName: effectiveExisting?.name ?? entry.name,
          action: "skipped",
          conflictStatus: entry.conflictStatus,
          availability: entry.availability,
          skillId: effectiveExisting?.id,
          sourceUrl: entry.sourceUrl,
          safetyLevel: entry.safetyReport?.level,
        });
        continue;
      }
    }

    let plannedAction: ImportNpxSkillItemResult["action"] = "imported";
    let finalName = entry.name;
    let overwriteTarget: Skill | undefined;

    if (effectiveExisting !== undefined && strategy === "overwrite") {
      plannedAction = "overwritten";
      finalName = effectiveExisting.name;
      overwriteTarget = effectiveExisting;
    } else if ((effectiveExisting !== undefined || nameAlreadyTaken) && strategy === "rename") {
      plannedAction = "renamed";
      finalName = computeRenamedSkillName(entry.name, reservedNamesLower);
    }

    if (dryRun) {
      reservedNamesLower.add(finalName.toLowerCase());
      items.push({
        entryId: entry.entryId,
        key: entry.key,
        name: entry.name,
        finalName,
        action: plannedAction,
        conflictStatus: entry.conflictStatus,
        availability: entry.availability,
        skillId: overwriteTarget?.id,
        sourceUrl: entry.sourceUrl,
        safetyLevel: entry.safetyReport?.level,
      });
      continue;
    }

    try {
      let resolvedPackage = record.localPackage;
      if (resolvedPackage === undefined) {
        resolvedPackage = await fetchAndValidateRemoteNpxSkill(entry, deps);
      }

      const savedSkill = await persistManagedNpxSkillPackage(
        skillDb,
        finalName,
        entry,
        resolvedPackage,
        overwriteTarget,
        now,
      );

      reservedNamesLower.add(savedSkill.name.toLowerCase());
      items.push({
        entryId: entry.entryId,
        key: entry.key,
        name: entry.name,
        finalName: savedSkill.name,
        action: plannedAction,
        conflictStatus: entry.conflictStatus,
        availability: entry.availability,
        skillId: savedSkill.id,
        managedRepoPath: savedSkill.local_repo_path,
        sourceUrl: savedSkill.source_url,
        safetyLevel: resolvedPackage.safetyReport.level,
      });
    } catch (error) {
      let message = "Failed to import skill package";
      if (error instanceof Error && error.message.trim().length > 0) {
        message = error.message;
      }
      items.push({
        entryId: entry.entryId,
        key: entry.key,
        name: entry.name,
        finalName,
        action: "failed",
        conflictStatus: entry.conflictStatus,
        availability: entry.availability,
        sourceUrl: entry.sourceUrl,
        error: message,
      });
    }
  }

  return {
    dryRun,
    strategy,
    sources,
    items,
    summary: buildImportSummary(items),
  };
}
