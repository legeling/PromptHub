/**
 * `npx skills` 锁文件与本地物理包文件系统安全访问层。
 *
 * 负责全局/项目/显式路径探测、fail-closed 目录穿越与软链逃逸拦截、
 * 有界锁文件读取、`SKILL.md` 校验与多文件包确定性 SHA-256 计算。
 */

import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  NpxSkillLockScope,
  ScanNpxSkillsRequest,
  SkillFileSnapshot,
  SkillSafetyReport,
} from "@prompthub/shared/types";
import { decodeSkillFileSnapshot } from "@prompthub/shared/utils/skill-file-snapshot";
import { scanSkillContent } from "@prompthub/shared/utils/skill-content-scan";
import {
  computeSkillPackageFingerprintV1Sync,
  SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
} from "@prompthub/shared/utils/skill-source-update";
import { normalizeNpxSkillName } from "@prompthub/shared/utils/npx-skills";
import { hasUnsafeEnvironmentRootSymlink } from "../platform-paths";
import { readSkillFileSnapshots } from "./file-snapshot";
import { parseSkillMd, type ParsedSkillMd } from "./skill-frontmatter";

export const NPX_GLOBAL_LOCK_FILENAME = ".skill-lock.json";
export const NPX_PROJECT_LOCK_FILENAME = "skills-lock.json";
const MAX_LOCKFILE_BYTES = 2 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const AGENTS_DIR_NAME = ".agents";
const SKILLS_DIR_NAME = "skills";
const LEGACY_HOME_SKILLS_DIR_NAME = ".skills";
const SKILL_ENTRYPOINT_FILENAME = "SKILL.md";
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:[\\/]/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

const EXCLUDED_HASH_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".prompthub",
  ".package-lifecycle",
  ".canonical-bundle-hash",
]);

/** 可注入的环境变量与宿主主目录，用于测试隔离宿主机真实配置。 */
export interface NpxSkillsFsEnvironment {
  homeDir?: string;
  xdgStateHome?: string;
}

/** 探测到的锁文件源目标描述。 */
export interface DiscoveredLockfileTarget {
  filePath: string;
  scope: NpxSkillLockScope;
  allowedRoot?: string;
  explicit: boolean;
  localSearchRoots: string[];
}

/** 探测到的目录型 Skill 来源目标（用于显式传入 skills 目录但无锁文件时）。 */
export interface DiscoveredSkillDirectoryTarget {
  directoryPath: string;
  scope: NpxSkillLockScope;
}

/** 本地物理 Skill 目录解析结果。 */
export interface ResolvedLocalSkillPackage {
  dirPath: string;
  files: SkillFileSnapshot[];
  entryContent: string;
  parsedSkillMd: ParsedSkillMd;
  directoryFingerprint: string;
  fingerprintAlgorithm: typeof SKILL_PACKAGE_FINGERPRINT_ALGORITHM;
  computedHash: string;
  safetyReport: SkillSafetyReport;
}

/** 查找本地物理目录的结果（区分命中、缺失与安全违规）。 */
export type FindLocalSkillDirectoryResult =
  | {
      status: "found";
      dirPath: string;
      searchRoot: string;
    }
  | {
      status: "missing";
    }
  | {
      status: "unsafe";
      error: string;
    };

/**
 * 判断异常是否带有指定 Node.js 错误码（如 `ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @param code - 期望匹配的错误码
 * @returns 命中指定错误码时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function hasErrnoCode(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }

  return (error as NodeJS.ErrnoException).code === code;
}

/**
 * 校验外部路径输入且不触发三元表达式的辅助实现。
 *
 * @param rawPath - 已裁剪的路径字符串
 * @returns 剥离 Windows 盘符前缀后的剩余片段
 * @throws {never} 本函数不主动抛出异常
 */
function stripWindowsDrivePrefix(rawPath: string): string {
  if (WINDOWS_DRIVE_PREFIX_PATTERN.test(rawPath)) {
    return rawPath.slice(2);
  }

  return rawPath;
}

/**
 * 校验路径语法安全（拒绝空字节、控制字符与非法冒号）。
 *
 * @param rawPath - 原始路径字符串
 * @param label - 错误信息中的字段名称
 * @returns 裁剪后的安全路径字符串
 * @throws {Error} 路径为空或含非法字符时抛出
 */
export function validatePathSyntax(rawPath: string, label: string): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new Error(`${label} must be a non-empty path string`);
  }

  const trimmed = rawPath.trim();
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error(`${label} contains unsafe control characters`);
  }

  const stripped = stripWindowsDrivePrefix(trimmed);
  if (stripped.includes(":")) {
    throw new Error(`${label} contains an unsafe stream separator`);
  }

  return trimmed;
}

/**
 * 判断 `candidatePath` 是否严格位于 `rootPath` 内部（含相等）。
 *
 * @param rootPath - 授权根目录绝对路径
 * @param candidatePath - 待检查目标绝对路径
 * @returns 目标仍在根目录内部时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isPathContainedWithin(
  rootPath: string,
  candidatePath: string,
): boolean {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedCandidate = path.resolve(candidatePath);
  const relative = path.relative(resolvedRoot, resolvedCandidate);

  if (relative.length === 0) {
    return true;
  }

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
 * 逐级校验目标路径所有已存在的非系统祖先组件与末级节点均不为符号链接
 * （合法放行 macOS `/var`、`/tmp`、`/etc` 系统符号根，复用平台路径安全护栏）。
 *
 * @param targetPath - 待校验绝对或相对路径
 * @param label - 错误消息中的参数标签
 * @returns 解析后的绝对路径
 * @throws {Error} 任意非系统祖先或目标自身命中符号链接时抛出
 */
export function assertNoUnsafeAncestorSymlinks(
  targetPath: string,
  label: string,
): string {
  const resolved = path.resolve(targetPath);
  if (hasUnsafeEnvironmentRootSymlink(resolved)) {
    throw new Error(
      `Refusing to traverse symbolic link in ${label}: ${resolved}`,
    );
  }

  return resolved;
}

/**
 * 校验从 `rootDir` 到 `targetPath` 的每一级路径段均不包含符号链接，
 * 且 `realpath` 仍严格约束在 `realpath(rootDir)` 内部，防止目录穿越与软链逃逸。
 *
 * @param rootDir - 授权根目录路径
 * @param targetPath - 目标文件或目录路径
 * @returns 校验通过时返回目标路径的解析绝对路径
 * @throws {Error} 目标越界、缺失或任一中间组件为符号链接时抛出
 */
export async function assertNoSymlinkEscapeWithinRoot(
  rootDir: string,
  targetPath: string,
): Promise<string> {
  const resolvedRoot = assertNoUnsafeAncestorSymlinks(rootDir, "rootDir");
  const resolvedTarget = path.resolve(targetPath);

  if (!isPathContainedWithin(resolvedRoot, resolvedTarget)) {
    throw new Error("Target path escapes allowed root directory");
  }

  const rootStat = await fs.lstat(resolvedRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("Root directory is a symbolic link or not a directory");
  }

  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (relative.length > 0) {
    const segments = relative.split(path.sep);
    let currentPath = resolvedRoot;

    for (const segment of segments) {
      if (segment === "..") {
        throw new Error("Target path contains parent traversal");
      }

      currentPath = path.join(currentPath, segment);
      const segmentStat = await fs.lstat(currentPath);
      if (segmentStat.isSymbolicLink()) {
        throw new Error("Refusing to follow symbolic link inside target path");
      }
    }
  }

  const realRoot = await fs.realpath(resolvedRoot);
  const realTarget = await fs.realpath(resolvedTarget);
  if (!isPathContainedWithin(realRoot, realTarget)) {
    throw new Error("Resolved path escapes allowed root directory");
  }

  return resolvedTarget;
}

/**
 * 校验单级目录/文件自身非符号链接且为普通目录。
 *
 * @param dirPath - 目标目录路径
 * @returns 目录解析后的绝对路径
 * @throws {Error} 路径不存在、为软链或非目录时抛出
 */
export async function assertSafeNonSymlinkDirectory(
  dirPath: string,
): Promise<string> {
  const validated = validatePathSyntax(dirPath, "directoryPath");
  const resolved = assertNoUnsafeAncestorSymlinks(validated, "directoryPath");
  const stat = await fs.lstat(resolved);

  if (stat.isSymbolicLink()) {
    throw new Error("Refusing to access symbolic link directory");
  }

  if (!stat.isDirectory()) {
    throw new Error("Target path is not a directory");
  }

  return resolved;
}

/**
 * 使用 `O_NOFOLLOW` 有界读取锁文件 UTF-8 文本，阻断软链与超大文件内存耗尽。
 *
 * @param filePath - 锁文件路径
 * @param allowedRoot - 可选授权根目录；提供时附加全路径软链逃逸校验
 * @returns 锁文件 UTF-8 文本内容
 * @throws {Error} 文件为软链、逃逸授权目录、超限或非合法 UTF-8 时抛出
 */
export async function readBoundedNpxLockfileText(
  filePath: string,
  allowedRoot?: string,
): Promise<string> {
  const validated = validatePathSyntax(filePath, "lockPath");
  const resolved = assertNoUnsafeAncestorSymlinks(validated, "lockPath");

  if (allowedRoot !== undefined) {
    await assertNoSymlinkEscapeWithinRoot(allowedRoot, resolved);
  } else {
    const stat = await fs.lstat(resolved);
    if (stat.isSymbolicLink()) {
      throw new Error("Refusing to read symbolic link lockfile");
    }
    if (!stat.isFile()) {
      throw new Error("Lockfile path is not a regular file");
    }
  }

  const handle = await fs.open(
    resolved,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error("Lockfile path is not a regular file");
    }

    if (stat.size > MAX_LOCKFILE_BYTES) {
      throw new Error("Lockfile exceeds maximum supported file size");
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;

    while (totalBytes <= MAX_LOCKFILE_BYTES) {
      const remaining = MAX_LOCKFILE_BYTES + 1 - totalBytes;
      const chunkLength = Math.min(READ_CHUNK_BYTES, remaining);
      const buffer = Buffer.allocUnsafe(chunkLength);
      const readResult = await handle.read(buffer, 0, chunkLength, totalBytes);
      if (readResult.bytesRead === 0) {
        const merged = Buffer.concat(chunks, totalBytes);
        const text = merged.toString("utf8");
        if (!Buffer.from(text, "utf8").equals(merged)) {
          throw new Error("Lockfile must be valid UTF-8");
        }
        return text;
      }

      totalBytes += readResult.bytesRead;
      chunks.push(buffer.subarray(0, readResult.bytesRead));
    }

    throw new Error("Lockfile exceeds maximum supported file size");
  } finally {
    await handle.close();
  }
}

/**
 * 判断相对路径是否属于需要排除在 `computedHash` 之外的内部托管或 Git 元数据。
 *
 * @param relativePath - POSIX 相对路径
 * @returns 属于排除路径返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isExcludedFromNpxPackageHash(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (EXCLUDED_HASH_SEGMENTS.has(segment)) {
      return true;
    }
  }

  return false;
}

/**
 * 针对真实多文件 Skill 快照计算确定性 SHA-256 哈希，严格对齐上游 `vercel-labs/skills` v1
 * `computeSkillFolderHash` 算法：排除 `.git`、`node_modules` 与 PromptHub 内部托管元数据，
 * 按 POSIX 相对路径排序后依次喂入 `relativePath` UTF-8 字节与文件原始字节（无 `\0` 分隔符）。
 *
 * @param files - 多文件快照列表
 * @returns 64 位小写十六进制 SHA-256 字符串
 * @throws {never} 本函数不主动抛出异常
 */
export function computeNpxSkillPackageSha256(
  files: readonly SkillFileSnapshot[],
): string {
  const included = files
    .filter((file) => !isExcludedFromNpxPackageHash(file.relativePath))
    .slice()
    .sort((left, right) => {
      if (left.relativePath < right.relativePath) {
        return -1;
      }
      if (left.relativePath > right.relativePath) {
        return 1;
      }
      return 0;
    });

  const hash = crypto.createHash("sha256");
  for (const file of included) {
    hash.update(file.relativePath, "utf8");
    hash.update(decodeSkillFileSnapshot(file));
  }

  return hash.digest("hex");
}

/**
 * 安全读取并校验本地物理 Skill 包目录：验证全路径无软链逃逸、`SKILL.md` 可解析且有效、
 * 多文件快照符合包容量与安全边界，并产出指纹、SHA-256 与静态安全预检报告。
 *
 * @param skillDirPath - 本地物理 Skill 目录路径
 * @param allowedRoot - 可选授权父目录；提供时强化逐级软链逃逸检查
 * @returns 完整本地 Skill 包解析结果
 * @throws {Error} 目录不安全、包含软链、缺少合法 `SKILL.md` 或超限时抛出
 */
export async function readAndValidateLocalSkillPackage(
  skillDirPath: string,
  allowedRoot?: string,
): Promise<ResolvedLocalSkillPackage> {
  const validated = validatePathSyntax(skillDirPath, "skillDirPath");
  const resolvedDir = path.resolve(validated);

  if (allowedRoot !== undefined) {
    await assertNoSymlinkEscapeWithinRoot(allowedRoot, resolvedDir);
  } else {
    await assertSafeNonSymlinkDirectory(resolvedDir);
  }

  const files = await readSkillFileSnapshots(resolvedDir);
  const entryFile = files.find(
    (file) => file.relativePath.toLowerCase() === SKILL_ENTRYPOINT_FILENAME.toLowerCase(),
  );
  if (!entryFile || entryFile.encoding === "base64") {
    throw new Error("Skill package requires a UTF-8 SKILL.md entrypoint");
  }

  const parsedSkillMd = parseSkillMd(entryFile.content);
  if (!parsedSkillMd) {
    throw new Error("Failed to parse SKILL.md frontmatter");
  }

  const fingerprintResult = computeSkillPackageFingerprintV1Sync(
    files.map((file) => ({
      path: file.relativePath,
      data: decodeSkillFileSnapshot(file),
    })),
  );
  const computedHash = computeNpxSkillPackageSha256(files);
  const safetyReport = scanSkillContent({
    content: entryFile.content,
    files,
  });

  return {
    dirPath: resolvedDir,
    files,
    entryContent: entryFile.content,
    parsedSkillMd,
    directoryFingerprint: fingerprintResult.fingerprint,
    fingerprintAlgorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
    computedHash,
    safetyReport,
  };
}

/**
 * 在候选搜索根目录列表中定位与锁文件条目匹配的本地物理 Skill 目录。
 * 一旦命中软链逃逸或非法目录名立即返回 `status: "unsafe"`，绝不静默放行或忽略安全违规。
 *
 * @param searchRoots - 有序的本地物理 Skill 根目录列表
 * @param candidateNames - 候选子目录名称（按优先级排序，如原始 key、规范化名称、skillPath 末段）
 * @returns 定位结果（找到、缺失或不安全）
 * @throws {never} 本函数不主动抛出异常
 */
export async function findSafeLocalSkillDirectory(
  searchRoots: readonly string[],
  candidateNames: readonly string[],
): Promise<FindLocalSkillDirectoryResult> {
  const uniqueNames: string[] = [];
  const seenNames = new Set<string>();
  for (const rawName of candidateNames) {
    const trimmed = rawName.trim();
    if (trimmed.length === 0 || seenNames.has(trimmed)) {
      continue;
    }
    if (
      trimmed.includes("/") ||
      trimmed.includes("\\") ||
      trimmed.includes("..") ||
      trimmed.includes(":") ||
      CONTROL_CHAR_PATTERN.test(trimmed)
    ) {
      return {
        status: "unsafe",
        error: `Unsafe skill directory name: ${trimmed}`,
      };
    }
    seenNames.add(trimmed);
    uniqueNames.push(trimmed);
  }

  for (const searchRoot of searchRoots) {
    if (hasUnsafeEnvironmentRootSymlink(path.resolve(searchRoot))) {
      return {
        status: "unsafe",
        error: `Refusing to traverse symbolic link in skill search root: ${searchRoot}`,
      };
    }

    let rootStat;
    try {
      rootStat = await fs.lstat(searchRoot);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        continue;
      }
      return {
        status: "unsafe",
        error: "Unable to inspect skill search root safely",
      };
    }

    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      continue;
    }

    for (const candidateName of uniqueNames) {
      const candidatePath = path.join(searchRoot, candidateName);
      let candidateStat;
      try {
        candidateStat = await fs.lstat(candidatePath);
      } catch (error) {
        if (hasErrnoCode(error, "ENOENT")) {
          continue;
        }
        return {
          status: "unsafe",
          error: "Unable to inspect candidate skill directory safely",
        };
      }

      if (candidateStat.isSymbolicLink()) {
        return {
          status: "unsafe",
          error: `Refusing to follow symbolic link skill directory: ${candidateName}`,
        };
      }

      if (!candidateStat.isDirectory()) {
        continue;
      }

      try {
        await assertNoSymlinkEscapeWithinRoot(searchRoot, candidatePath);
      } catch (error) {
        let message = "Skill directory failed path containment check";
        if (error instanceof Error && error.message.trim().length > 0) {
          message = error.message;
        }
        return {
          status: "unsafe",
          error: message,
        };
      }

      return {
        status: "found",
        dirPath: path.resolve(candidatePath),
        searchRoot: path.resolve(searchRoot),
      };
    }
  }

  return {
    status: "missing",
  };
}

/**
 * 解析安全 `$XDG_STATE_HOME` 根目录（必须是绝对路径、无非法字符且非软链）。
 *
 * @param rawValue - 环境变量原始值
 * @returns 合法绝对路径或 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
async function resolveSafeXdgStateHome(
  rawValue: string | undefined,
): Promise<string | undefined> {
  if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
    return undefined;
  }

  let validated: string;
  try {
    validated = validatePathSyntax(rawValue, "XDG_STATE_HOME");
  } catch {
    return undefined;
  }

  if (!path.isAbsolute(validated)) {
    return undefined;
  }

  if (hasUnsafeEnvironmentRootSymlink(path.resolve(validated))) {
    return undefined;
  }

  try {
    const stat = await fs.lstat(validated);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return undefined;
    }
    return path.resolve(validated);
  } catch {
    return undefined;
  }
}

/**
 * 收集去重后的目录列表，保留声明优先级。
 *
 * @param paths - 候选目录路径
 * @returns 去重后的绝对路径列表
 * @throws {never} 本函数不主动抛出异常
 */
function deduplicateResolvedPaths(paths: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of paths) {
    const resolved = path.resolve(item);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      result.push(resolved);
    }
  }
  return result;
}

/**
 * 检查普通文件是否存在（遇到 `ENOENT` 返回 `false`，遇到软链返回 `true` 交由后续 fail-closed 拦截）。
 *
 * @param targetPath - 目标路径
 * @returns 路径是否存在（含软链）
 * @throws {never} 本函数不主动抛出异常
 */
async function pathEntryExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析 `ScanNpxSkillsRequest` 对应的全部锁文件目标与直接 Skill 目录目标。
 *
 * @param request - 扫描请求参数
 * @param env - 可选宿主环境覆盖（测试用于隔离用户真实主目录）
 * @returns 待解析的锁文件目标列表与目录目标列表
 * @throws {Error} 显式传入的 `lockPath`、`projectDir` 或 `searchDirs` 语法非法时抛出
 */
export async function resolveNpxSkillDiscoveryTargets(
  request: ScanNpxSkillsRequest,
  env: NpxSkillsFsEnvironment = {},
): Promise<{
  lockTargets: DiscoveredLockfileTarget[];
  directoryTargets: DiscoveredSkillDirectoryTarget[];
}> {
  let homeDir = os.homedir();
  if (env.homeDir !== undefined) {
    homeDir = path.resolve(validatePathSyntax(env.homeDir, "homeDir"));
  }

  const globalSearchRoots = deduplicateResolvedPaths([
    path.join(homeDir, AGENTS_DIR_NAME, SKILLS_DIR_NAME),
    path.join(homeDir, LEGACY_HOME_SKILLS_DIR_NAME),
  ]);

  const extraSearchRoots: string[] = [];
  if (request.searchDirs !== undefined) {
    for (const dir of request.searchDirs) {
      const validatedDir = validatePathSyntax(dir, "searchDirs item");
      const resolvedDir = assertNoUnsafeAncestorSymlinks(
        validatedDir,
        "searchDirs item",
      );
      extraSearchRoots.push(resolvedDir);
    }
  }

  const lockTargets: DiscoveredLockfileTarget[] = [];
  const directoryTargets: DiscoveredSkillDirectoryTarget[] = [];
  const seenLockFiles = new Set<string>();

  const pushLockTarget = (target: DiscoveredLockfileTarget): void => {
    const normalizedPath = path.resolve(target.filePath);
    if (seenLockFiles.has(normalizedPath)) {
      return;
    }
    seenLockFiles.add(normalizedPath);
    lockTargets.push({
      ...target,
      filePath: normalizedPath,
      localSearchRoots: deduplicateResolvedPaths(target.localSearchRoots),
    });
  };

  const hasExplicitScope =
    request.lockPath !== undefined || request.projectDir !== undefined;
  let shouldIncludeGlobal = !hasExplicitScope;
  if (request.includeGlobal !== undefined) {
    shouldIncludeGlobal = request.includeGlobal;
  }

  if (request.lockPath !== undefined) {
    const validatedLockPath = validatePathSyntax(request.lockPath, "lockPath");
    const resolvedLockPath = assertNoUnsafeAncestorSymlinks(
      validatedLockPath,
      "lockPath",
    );
    let stat;
    try {
      stat = await fs.lstat(resolvedLockPath);
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        throw new Error(`Specified lockfile or directory not found: ${resolvedLockPath}`);
      }
      throw error;
    }

    if (stat.isSymbolicLink()) {
      throw new Error("Refusing to follow symbolic link for lockPath");
    }

    if (stat.isFile()) {
      const lockDir = path.dirname(resolvedLockPath);
      const localRoots = [
        ...extraSearchRoots,
        path.join(lockDir, SKILLS_DIR_NAME),
        path.join(lockDir, AGENTS_DIR_NAME, SKILLS_DIR_NAME),
      ];
      pushLockTarget({
        filePath: resolvedLockPath,
        scope: "custom",
        explicit: true,
        localSearchRoots: localRoots,
      });
    } else if (stat.isDirectory()) {
      const projectLockCandidate = path.join(
        resolvedLockPath,
        NPX_PROJECT_LOCK_FILENAME,
      );
      const globalLockCandidate = path.join(
        resolvedLockPath,
        NPX_GLOBAL_LOCK_FILENAME,
      );
      const agentsGlobalLockCandidate = path.join(
        resolvedLockPath,
        AGENTS_DIR_NAME,
        NPX_GLOBAL_LOCK_FILENAME,
      );
      const localRoots = [
        ...extraSearchRoots,
        path.join(resolvedLockPath, AGENTS_DIR_NAME, SKILLS_DIR_NAME),
        path.join(resolvedLockPath, SKILLS_DIR_NAME),
        resolvedLockPath,
      ];

      let matchedLock = false;
      for (const candidate of [
        projectLockCandidate,
        globalLockCandidate,
        agentsGlobalLockCandidate,
      ]) {
        if (await pathEntryExists(candidate)) {
          matchedLock = true;
          pushLockTarget({
            filePath: candidate,
            scope: "custom",
            allowedRoot: resolvedLockPath,
            explicit: true,
            localSearchRoots: localRoots,
          });
        }
      }

      if (!matchedLock) {
        directoryTargets.push({
          directoryPath: resolvedLockPath,
          scope: "custom",
        });
      }
    } else {
      throw new Error("lockPath must be a regular file or directory");
    }
  }

  if (request.projectDir !== undefined) {
    const resolvedProjectDir = await assertSafeNonSymlinkDirectory(
      request.projectDir,
    );
    const projectLockFile = path.join(
      resolvedProjectDir,
      NPX_PROJECT_LOCK_FILENAME,
    );
    // 项目级锁文件严格限定在项目本地物理目录（及调用方显式 searchDirs），
    // 禁止隐式借用全局同名目录，避免把不同内容的全局包错误绑定到项目声明的远端来源。
    const projectSearchRoots = [
      ...extraSearchRoots,
      path.join(resolvedProjectDir, AGENTS_DIR_NAME, SKILLS_DIR_NAME),
      path.join(resolvedProjectDir, SKILLS_DIR_NAME),
    ];

    if (await pathEntryExists(projectLockFile)) {
      pushLockTarget({
        filePath: projectLockFile,
        scope: "project",
        allowedRoot: resolvedProjectDir,
        explicit: true,
        localSearchRoots: projectSearchRoots,
      });
    } else {
      const projectAgentsSkills = path.join(
        resolvedProjectDir,
        AGENTS_DIR_NAME,
        SKILLS_DIR_NAME,
      );
      if (await pathEntryExists(projectAgentsSkills)) {
        directoryTargets.push({
          directoryPath: projectAgentsSkills,
          scope: "project",
        });
      }
    }
  }

  if (shouldIncludeGlobal) {
    const homeAgentsDir = path.join(homeDir, AGENTS_DIR_NAME);
    const homeGlobalLock = path.join(homeAgentsDir, NPX_GLOBAL_LOCK_FILENAME);
    const mergedGlobalRoots = [...extraSearchRoots, ...globalSearchRoots];

    if (await pathEntryExists(homeGlobalLock)) {
      pushLockTarget({
        filePath: homeGlobalLock,
        scope: "global",
        allowedRoot: homeDir,
        explicit: false,
        localSearchRoots: mergedGlobalRoots,
      });
    }

    const xdgRaw = env.xdgStateHome ?? process.env.XDG_STATE_HOME;
    const safeXdgStateHome = await resolveSafeXdgStateHome(xdgRaw);
    if (safeXdgStateHome !== undefined) {
      const xdgLock = path.join(
        safeXdgStateHome,
        SKILLS_DIR_NAME,
        NPX_GLOBAL_LOCK_FILENAME,
      );
      if (await pathEntryExists(xdgLock)) {
        pushLockTarget({
          filePath: xdgLock,
          scope: "global",
          allowedRoot: safeXdgStateHome,
          explicit: false,
          localSearchRoots: [
            ...mergedGlobalRoots,
            path.join(safeXdgStateHome, SKILLS_DIR_NAME),
          ],
        });
      }
    }
  }

  return {
    lockTargets,
    directoryTargets,
  };
}

/**
 * 扫描直接传入的物理 skills 目录（每个子目录对应一个 Skill 包）。
 * 跳过以 `.` 开头的隐藏项，但遇到符号链接子目录时返回明确的不安全条目而非静默忽略。
 *
 * @param directoryPath - 物理 skills 根目录路径
 * @returns 目录内的直接子条目列表（含合法目录与不安全软链告警）
 * @throws {Error} 根目录自身非法或为软链时抛出
 */
export async function listDirectSkillSubdirectories(
  directoryPath: string,
): Promise<
  Array<
    | {
        status: "directory";
        name: string;
        normalizedName: string;
        dirPath: string;
      }
    | {
        status: "unsafe";
        name: string;
        error: string;
      }
  >
> {
  const resolvedRoot = await assertSafeNonSymlinkDirectory(directoryPath);
  const dirents = await fs.readdir(resolvedRoot, { withFileTypes: true });
  const results: Array<
    | {
        status: "directory";
        name: string;
        normalizedName: string;
        dirPath: string;
      }
    | {
        status: "unsafe";
        name: string;
        error: string;
      }
  > = [];

  const sortedDirents = dirents
    .slice()
    .sort((left, right) => left.name.localeCompare(right.name));

  for (const dirent of sortedDirents) {
    if (dirent.name.startsWith(".")) {
      continue;
    }

    const childPath = path.join(resolvedRoot, dirent.name);
    if (dirent.isSymbolicLink()) {
      results.push({
        status: "unsafe",
        name: dirent.name,
        error: `Refusing to follow symbolic link skill directory: ${dirent.name}`,
      });
      continue;
    }

    if (!dirent.isDirectory()) {
      continue;
    }

    const skillMdPath = path.join(childPath, SKILL_ENTRYPOINT_FILENAME);
    if (!(await pathEntryExists(skillMdPath))) {
      continue;
    }

    const normalizedName = normalizeNpxSkillName(dirent.name);
    if (normalizedName.length === 0) {
      results.push({
        status: "unsafe",
        name: dirent.name,
        error: `Skill directory name "${dirent.name}" cannot be normalized to a valid skill name`,
      });
      continue;
    }

    results.push({
      status: "directory",
      name: dirent.name,
      normalizedName,
      dirPath: childPath,
    });
  }

  return results;
}
