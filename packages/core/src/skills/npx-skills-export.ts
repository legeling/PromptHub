/**
 * PromptHub 托管 Skill 反向导出为标准 `npx skills` 兼容 `skills-lock.json` 引擎。
 *
 * 严格对真实目录包计算确定性 SHA-256（排除 `.git` 与托管元数据），
 * 本地自建 Skill 标记为 `sourceType: "local"`，严禁导出任何凭据、Token 或本机私密路径。
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type { SkillDB } from "@prompthub/db";
import type {
  ExportNpxSkillsLockRequest,
  ExportNpxSkillsLockResult,
  NpxSkillLockDocument,
  NpxSkillLockEntry,
  Skill,
  SkillFileSnapshot,
  SkippedNpxSkillExportItem,
} from "@prompthub/shared/types";
import { parseGitRepo } from "@prompthub/shared/utils/git-repo";
import { isConfiguredGitLabRepoHost } from "@prompthub/shared/utils/gitlab-auth";
import {
  NPX_SKILL_EXPORT_LOCK_VERSION,
  normalizeNpxSkillName,
  normalizeNpxSkillRelativeDirectory,
  serializeNpxSkillLockDocument,
  validateOptionalNpxBranch,
  validateOptionalNpxCommit,
  validateSafeNpxRemoteUrl,
} from "@prompthub/shared/utils/npx-skills";
import { encodeSkillFileSnapshot } from "@prompthub/shared/utils/skill-file-snapshot";
import { hasUnsafeEnvironmentRootSymlink } from "../platform-paths";
import { readSkillFileSnapshots } from "./file-snapshot";
import { readSkillNetworkSettings } from "./network-settings";
import {
  computeNpxSkillPackageSha256,
  validatePathSyntax,
} from "./npx-skills-fs";
import { NpxSkillsLockError } from "./npx-skills-import";

const SKILL_ENTRYPOINT_FILENAME = "SKILL.md";
const GITHUB_HOST = "github.com";
const TEMP_EXPORT_FILE_PREFIX = ".prompthub-skills-lock-";
const TEMP_EXPORT_FILE_SUFFIX = ".tmp";
const EXPORT_FILE_MODE = 0o600;

/**
 * 判断异常是否携带指定文件系统错误码。
 *
 * @param error - 捕获到的异常
 * @param code - 目标错误码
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
 * 按请求过滤目标 Skill 列表；若显式指定的 ID 或名称在库中不存在，立即 fail-closed 报错。
 *
 * @param skillDb - SQLite Skill 数据访问对象
 * @param request - 导出请求
 * @returns 待导出的 Skill 数组（按名称稳定排序）
 * @throws {NpxSkillsLockError} 指定的 Skill 不存在时抛出 `NOT_FOUND`
 */
function selectSkillsForExport(
  skillDb: SkillDB,
  request: ExportNpxSkillsLockRequest,
): Skill[] {
  const allSkills = skillDb.getAll();
  const hasExplicitIdFilter = request.skillIds !== undefined;
  const hasExplicitNameFilter = request.skillNames !== undefined;

  if (!hasExplicitIdFilter && !hasExplicitNameFilter) {
    return allSkills
      .slice()
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  // 严格区分未传过滤与显式空数组：显式传入 [] 返回空选集，绝不退化为全量导出。
  const selectedMap = new Map<string, Skill>();
  if (request.skillIds !== undefined) {
    for (const rawId of request.skillIds) {
      const id = rawId.trim();
      const matched = allSkills.find((skill) => skill.id === id);
      if (matched === undefined) {
        throw new NpxSkillsLockError(
          "NOT_FOUND",
          `Skill not found for export: ${id}`,
        );
      }
      selectedMap.set(matched.id, matched);
    }
  }

  if (request.skillNames !== undefined) {
    for (const rawName of request.skillNames) {
      const needle = rawName.trim().toLowerCase();
      const normalizedNeedle = normalizeNpxSkillName(rawName);
      const matched = allSkills.find((skill) => {
        const lowerName = skill.name.toLowerCase();
        if (lowerName === needle) {
          return true;
        }
        if (normalizedNeedle.length > 0 && lowerName === normalizedNeedle) {
          return true;
        }
        if (skill.id === rawName.trim()) {
          return true;
        }
        return false;
      });
      if (matched === undefined) {
        throw new NpxSkillsLockError(
          "NOT_FOUND",
          `Skill not found for export: ${rawName}`,
        );
      }
      selectedMap.set(matched.id, matched);
    }
  }

  return Array.from(selectedMap.values()).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

/**
 * 读取单个 Skill 的真实包文件快照用于计算 `computedHash`。
 * 优先读取受管物理目录包；若无物理目录但有 `SKILL.md` 正文，则以单文件快照兜底。
 *
 * @param skillDb - SQLite Skill 数据访问对象
 * @param skill - 目标 Skill 记录
 * @returns 用于哈希计算的快照列表；缺失可用内容时返回 `null`
 * @throws {Error} 物理目录读取违反安全边界（如软链或超限）时抛出
 */
async function readExportableSkillFiles(
  skillDb: SkillDB,
  skill: Skill,
): Promise<SkillFileSnapshot[] | null> {
  if (
    typeof skill.local_repo_path === "string" &&
    skill.local_repo_path.trim().length > 0
  ) {
    try {
      const files = await readSkillFileSnapshots(skill.local_repo_path);
      if (files.length > 0) {
        return files;
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
    }
  }

  const hydrated = skillDb.getById(skill.id) ?? skill;
  const body = hydrated.content ?? hydrated.instructions;
  if (typeof body !== "string" || body.trim().length === 0) {
    return null;
  }

  return [
    encodeSkillFileSnapshot(
      SKILL_ENTRYPOINT_FILENAME,
      Buffer.from(body, "utf8"),
    ),
  ];
}

/**
 * 依据 Skill 的来源字段构造符合 `npx skills` 规范且零私密泄露的锁文件条目。
 * 若 `source_url` 为本机绝对路径、含凭据或非法协议，则一律降级为 `sourceType: "local"`，
 * 绝不把本机目录或认证凭据写入导出文件。
 *
 * @param exportKey - 归一化后的锁文件键名
 * @param skill - 目标 Skill 记录
 * @param computedHash - 基于真实多文件包计算的 SHA-256 哈希
 * @param configuredGitlabHost - 用户配置的自托管 GitLab 主机（可选）
 * @returns 标准化后的锁文件条目
 * @throws {never} 本函数不主动抛出异常
 */
function buildExportLockEntry(
  exportKey: string,
  skill: Skill,
  computedHash: string,
  configuredGitlabHost: string | undefined,
): NpxSkillLockEntry {
  const entry: NpxSkillLockEntry = {
    source: exportKey,
    sourceType: "local",
    computedHash,
  };

  if (
    typeof skill.source_url === "string" &&
    skill.source_url.trim().length > 0
  ) {
    const safeUrl = validateSafeNpxRemoteUrl(skill.source_url);
    if (safeUrl.ok) {
      const parsedRepo = parseGitRepo(safeUrl.url);
      if (parsedRepo !== null) {
        const repoShorthand = `${parsedRepo.owner}/${parsedRepo.repo}`;
        if (parsedRepo.host === GITHUB_HOST) {
          entry.source = repoShorthand;
          entry.sourceType = "github";
          entry.sourceUrl = `${parsedRepo.repositoryUrl}.git`;
        } else if (
          isConfiguredGitLabRepoHost(parsedRepo.host, configuredGitlabHost)
        ) {
          entry.source = repoShorthand;
          entry.sourceType = "gitlab";
          entry.sourceUrl = parsedRepo.repositoryUrl;
        } else {
          entry.source = repoShorthand;
          entry.sourceType = "git";
          entry.sourceUrl = parsedRepo.repositoryUrl;
        }
      } else {
        entry.source = safeUrl.url;
        entry.sourceType = "custom";
        entry.sourceUrl = safeUrl.url;
      }

      if (
        typeof skill.source_directory === "string" &&
        skill.source_directory.trim().length > 0
      ) {
        const safeDir = normalizeNpxSkillRelativeDirectory(
          skill.source_directory,
        );
        if (safeDir.ok && safeDir.directory !== undefined) {
          entry.skillPath = `${safeDir.directory}/${SKILL_ENTRYPOINT_FILENAME}`;
        }
      }

      if (
        typeof skill.source_branch === "string" &&
        skill.source_branch.trim().length > 0
      ) {
        const commitCheck = validateOptionalNpxCommit(skill.source_branch);
        if (commitCheck.ok && commitCheck.commit !== undefined) {
          entry.commit = commitCheck.commit;
        } else {
          const branchCheck = validateOptionalNpxBranch(skill.source_branch);
          if (branchCheck.ok && branchCheck.branch !== undefined) {
            entry.branch = branchCheck.branch;
          }
        }
      }
    }
  }

  if (typeof skill.installed_at === "number" && Number.isFinite(skill.installed_at)) {
    entry.installedAt = new Date(skill.installed_at).toISOString();
  }

  if (typeof skill.updated_at === "number" && Number.isFinite(skill.updated_at)) {
    entry.updatedAt = new Date(skill.updated_at).toISOString();
  }

  return entry;
}

/**
 * 先逐级校验输出目标全部已存在的非系统祖先无符号链接，再按段安全创建缺失父目录，
 * 杜绝在软链祖先下误调用 `mkdir -p` 往外部目标建目录。
 *
 * @param parentDir - 目标文件所在父目录绝对路径
 * @returns 校验并准备完毕后正常返回
 * @throws {NpxSkillsLockError} 任意祖先命中软链或非目录文件时抛出 `UNSAFE_OUTPUT_PATH`
 */
async function ensureSafeExportParentDirectory(parentDir: string): Promise<void> {
  if (hasUnsafeEnvironmentRootSymlink(parentDir)) {
    throw new NpxSkillsLockError(
      "UNSAFE_OUTPUT_PATH",
      "Refusing to write lockfile under a symbolic link ancestor directory",
    );
  }

  const normalized = path.normalize(parentDir);
  const parsed = path.parse(normalized);
  const remainder = normalized.slice(parsed.root.length);
  const segments = remainder.split(path.sep).filter((segment) => segment.length > 0);

  let cursor = parsed.root;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    if (hasUnsafeEnvironmentRootSymlink(cursor)) {
      throw new NpxSkillsLockError(
        "UNSAFE_OUTPUT_PATH",
        "Refusing to write lockfile under a symbolic link ancestor directory",
      );
    }

    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink()) {
        // 合法 macOS 系统符号根已由 hasUnsafeEnvironmentRootSymlink 放行，其余软链已在上方拦截。
        continue;
      }
      if (!stat.isDirectory()) {
        throw new NpxSkillsLockError(
          "INVALID_OUTPUT_PATH",
          "Export parent path component is not a directory",
        );
      }
    } catch (error) {
      if (error instanceof NpxSkillsLockError) {
        throw error;
      }
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
      await fs.mkdir(cursor);
    }
  }
}

/**
 * 以防软链、防静默覆盖与原子替换方式写出导出的 `skills-lock.json` 文件。
 *
 * @param rawOutputPath - 目标输出路径
 * @param content - 序列化后的 JSON 字符串
 * @param overwrite - 目标文件已存在时是否允许覆盖
 * @returns 写入后的解析绝对路径
 * @throws {NpxSkillsLockError} 路径非法、命中软链或目标已存在且未允许覆盖时抛出
 */
async function writeExportLockfileAtomically(
  rawOutputPath: string,
  content: string,
  overwrite: boolean,
): Promise<string> {
  let validated: string;
  try {
    validated = validatePathSyntax(rawOutputPath, "outputPath");
  } catch (error) {
    let message = "Invalid export output path";
    if (error instanceof Error && error.message.trim().length > 0) {
      message = error.message;
    }
    throw new NpxSkillsLockError("INVALID_OUTPUT_PATH", message);
  }

  const targetPath = path.resolve(validated);
  const parentDir = path.dirname(targetPath);

  if (hasUnsafeEnvironmentRootSymlink(targetPath)) {
    throw new NpxSkillsLockError(
      "UNSAFE_OUTPUT_PATH",
      "Refusing to write lockfile through or onto a symbolic link path",
    );
  }

  await ensureSafeExportParentDirectory(parentDir);

  if (hasUnsafeEnvironmentRootSymlink(targetPath)) {
    throw new NpxSkillsLockError(
      "UNSAFE_OUTPUT_PATH",
      "Refusing to write lockfile through or onto a symbolic link path",
    );
  }

  if (hasUnsafeEnvironmentRootSymlink(parentDir)) {
    throw new NpxSkillsLockError(
      "UNSAFE_OUTPUT_PATH",
      "Refusing to write lockfile into a symbolic link directory",
    );
  }

  const parentStat = await fs.stat(parentDir);
  if (!parentStat.isDirectory()) {
    throw new NpxSkillsLockError(
      "INVALID_OUTPUT_PATH",
      "Export parent path is not a directory",
    );
  }

  try {
    const existingStat = await fs.lstat(targetPath);
    if (existingStat.isSymbolicLink()) {
      throw new NpxSkillsLockError(
        "UNSAFE_OUTPUT_PATH",
        "Refusing to overwrite a symbolic link export target",
      );
    }
    if (existingStat.isDirectory()) {
      throw new NpxSkillsLockError(
        "INVALID_OUTPUT_PATH",
        "Export output path points to an existing directory",
      );
    }
    if (!overwrite) {
      throw new NpxSkillsLockError(
        "OUTPUT_EXISTS",
        `Export target already exists: ${targetPath}`,
      );
    }
  } catch (error) {
    if (error instanceof NpxSkillsLockError) {
      throw error;
    }
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }

  const tempPath = path.join(
    parentDir,
    `${TEMP_EXPORT_FILE_PREFIX}${crypto.randomUUID()}${TEMP_EXPORT_FILE_SUFFIX}`,
  );
  try {
    await fs.writeFile(tempPath, content, {
      encoding: "utf8",
      flag: "wx",
      mode: EXPORT_FILE_MODE,
    });
    await fs.rename(tempPath, targetPath);
    return targetPath;
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * 将指定或全部 PromptHub 托管 Skill 反向导出为 `npx skills` 兼容 `skills-lock.json`。
 *
 * @param skillDb - SQLite Skill 数据访问对象
 * @param request - 导出请求参数
 * @returns 导出的锁文件文档、确定性 JSON 字符串、计数与跳过清单
 * @throws {NpxSkillsLockError} 指定 Skill 不存在或输出路径不安全/冲突时抛出
 */
export async function exportNpxSkillsLock(
  skillDb: SkillDB,
  request: ExportNpxSkillsLockRequest = {},
): Promise<ExportNpxSkillsLockResult> {
  const skills = selectSkillsForExport(skillDb, request);
  let configuredGitlabHost: string | undefined;
  try {
    const rawGitlabHost = readSkillNetworkSettings().gitlabHost;
    if (typeof rawGitlabHost === "string") {
      configuredGitlabHost = rawGitlabHost;
    }
  } catch {
    configuredGitlabHost = undefined;
  }

  const lockSkills: Record<string, NpxSkillLockEntry> = {};
  const skippedSkills: SkippedNpxSkillExportItem[] = [];

  for (const skill of skills) {
    const exportKey = normalizeNpxSkillName(skill.name);
    if (exportKey.length === 0) {
      skippedSkills.push({
        id: skill.id,
        name: skill.name,
        reason: "Skill name cannot be normalized to a valid npx skills key",
      });
      continue;
    }

    if (Object.hasOwn(lockSkills, exportKey)) {
      skippedSkills.push({
        id: skill.id,
        name: skill.name,
        reason: `Duplicate normalized lockfile key: ${exportKey}`,
      });
      continue;
    }

    let files: SkillFileSnapshot[] | null;
    try {
      files = await readExportableSkillFiles(skillDb, skill);
    } catch (error) {
      let reason = "Unable to read managed skill package files";
      if (error instanceof Error && error.message.trim().length > 0) {
        reason = error.message;
      }
      skippedSkills.push({
        id: skill.id,
        name: skill.name,
        reason,
      });
      continue;
    }

    if (files === null) {
      skippedSkills.push({
        id: skill.id,
        name: skill.name,
        reason: "Skill has no readable package files or SKILL.md content",
      });
      continue;
    }

    const computedHash = computeNpxSkillPackageSha256(files);
    lockSkills[exportKey] = buildExportLockEntry(
      exportKey,
      skill,
      computedHash,
      configuredGitlabHost,
    );
  }

  const document: NpxSkillLockDocument = {
    version: NPX_SKILL_EXPORT_LOCK_VERSION,
    skills: lockSkills,
  };
  const json = serializeNpxSkillLockDocument(document);

  let writtenOutputPath: string | undefined;
  if (request.outputPath !== undefined) {
    writtenOutputPath = await writeExportLockfileAtomically(
      request.outputPath,
      json,
      request.overwrite === true,
    );
  }

  return {
    document,
    json,
    exportedCount: Object.keys(lockSkills).length,
    outputPath: writtenOutputPath,
    skippedSkills,
  };
}
