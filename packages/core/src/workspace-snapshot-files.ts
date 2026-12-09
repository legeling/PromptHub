import crypto from "node:crypto";
import fs from "node:fs";
import { createSkillPackageIgnoreMatcher } from "@prompthub/shared/utils/skill-package-policy";
import path from "node:path";
import type { DatabaseAdapter } from "@prompthub/db";
import { encodeCanonicalResourceDirectory } from "./canonical-resource-path";

interface SnapshotSkillRow {
  id: string;
  local_repo_path: string;
  canonical_skill_path: string | null;
}

/**
 * 将相对路径归一化为 POSIX 分隔形式，便于跨平台比对目录重叠。
 *
 * @param relativePath - 相对路径
 * @returns 归一化后的 POSIX 相对路径
 * @throws {Error} 本函数不主动抛出异常
 */
function toPosixRelative(relativePath: string): string {
  return relativePath.split(path.sep).join("/").replace(/\/+$/, "");
}

/**
 * 返回当前平台是否默认使用大小写不敏感文件系统（macOS / Windows）。
 *
 * @returns 是否大小写不敏感
 * @throws {Error} 本函数不主动抛出异常
 */
function isCaseInsensitiveFilesystem(): boolean {
  return process.platform === "darwin" || process.platform === "win32";
}

/**
 * 将相对路径按大小写策略归一化，防止大小写不敏感文件系统上的路径碰撞绕过。
 *
 * @param relativePosix - POSIX 形式相对路径
 * @param caseInsensitive - 是否按大小写不敏感语义折叠
 * @returns 归一化比对键
 * @throws {Error} 本函数不主动抛出异常
 */
function normalizeOverlapKey(
  relativePosix: string,
  caseInsensitive: boolean,
): string {
  const trimmed = relativePosix.replace(/\/+$/, "");
  if (caseInsensitive) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

/**
 * 判断两条归一化相对路径是否存在相等或父子包含重叠。
 * 在 macOS / Windows 大小写不敏感文件系统上默认折叠大小写，防止仅大小写差异绕过碰撞校验。
 *
 * @param first - 第一条 POSIX 相对路径
 * @param second - 第二条 POSIX 相对路径
 * @param caseInsensitive - 可选的大小写不敏感开关，默认随运行平台决定
 * @returns 是否重叠
 * @throws {Error} 本函数不主动抛出异常
 */
export function pathsOverlap(
  first: string,
  second: string,
  caseInsensitive: boolean = isCaseInsensitiveFilesystem(),
): boolean {
  const left = normalizeOverlapKey(first, caseInsensitive);
  const right = normalizeOverlapKey(second, caseInsensitive);
  return (
    left === right ||
    left.startsWith(`${right}/`) ||
    right.startsWith(`${left}/`)
  );
}

/**
 * 判断 `local_repo_path` 是否位于工作区根目录下。
 *
 * @param sourceRoot - 当前工作区根目录
 * @param resolvedPath - 已解析的绝对路径
 * @returns 相对路径及是否内部路径
 * @throws {Error} 本函数不主动抛出异常
 */
function classifySkillPath(
  sourceRoot: string,
  resolvedPath: string,
): { relative: string; internal: boolean } {
  const relative = path.relative(sourceRoot, resolvedPath);
  const internal =
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative);
  return { relative, internal };
}

/**
 * 将外部权威 Skill 目录安全复制到候选快照中的目标托管路径，保留忽略规则与符号链接拒收守卫。
 *
 * 当候选快照中已存在同一 Skill ID 自身的预创建托管目录（如链接模式导入残留）且非符号链接时，
 * 先复制到同级暂存目录校验通过后再原子替换，避免误报冲突或残留陈旧文件；绝不修改外部源目录。
 *
 * @param source - 外部权威 Skill 目录绝对路径
 * @param destinationPath - 候选快照中的目标目录绝对路径
 * @param skillId - 当前处理的 Skill ID
 * @throws {Error} 当源目录/目标路径为符号链接、存在非法符号链接文件或复制失败时抛出异常
 */
function copyExternalSkillIntoCandidate(
  source: string,
  destinationPath: string,
  skillId: string,
): void {
  const sourceStat = fs.lstatSync(source);
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw new Error("Symbolic link in external Skill package");
  }
  const ignoreFile = path.join(source, ".prompthubignore");
  let ignoreContent = "";
  if (fs.existsSync(ignoreFile)) {
    if (fs.lstatSync(ignoreFile).isSymbolicLink()) {
      throw new Error("Symbolic link in Skill ignore rules");
    }
    ignoreContent = fs.readFileSync(ignoreFile, "utf8");
  }
  const ignore = createSkillPackageIgnoreMatcher(ignoreContent);
  const hasExistingDestination = fs.existsSync(destinationPath);
  if (hasExistingDestination) {
    const existingStat = fs.lstatSync(destinationPath);
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw new Error(`Conflicting Skill package: ${skillId}`);
    }
  }
  const parentDir = path.dirname(destinationPath);
  fs.mkdirSync(parentDir, { recursive: true });
  const stagedDestination = `${destinationPath}.staging-${crypto.randomUUID()}`;
  try {
    fs.cpSync(source, stagedDestination, {
      recursive: true,
      dereference: false,
      filter(file) {
        if (fs.lstatSync(file).isSymbolicLink()) {
          throw new Error("Symbolic link in external Skill package");
        }
        return !ignore(path.relative(source, file).split(path.sep).join("/"));
      },
    });
    if (hasExistingDestination) {
      fs.rmSync(destinationPath, { recursive: true, force: true });
    }
    fs.renameSync(stagedDestination, destinationPath);
  } catch (error) {
    fs.rmSync(stagedDestination, { recursive: true, force: true });
    throw error;
  }
}

/**
 * 捕获工作区数据库引用的外部 Skill 目录并落盘到快照暂存目录，同时保持内部 Skill 原地只读校验。
 *
 * @param db - 可写快照数据库实例
 * @param sourceRoot - 当前活跃工作区根目录
 * @param candidateRoot - 外部 Skill 落盘的快照暂存根目录
 * @param options - 可选校验参数（直写模式下内部 Skill 根目录为 sourceRoot 而非 candidateRoot）
 * @returns 被外部权威包接管覆盖的相对 POSIX 路径前缀列表
 * @throws {Error} 当内部 Skill 缺失、存在符号链接或发生跨 Skill 目录冲突时抛出异常
 */
export function captureSnapshotSkillPackages(
  db: DatabaseAdapter.Database,
  sourceRoot: string,
  candidateRoot: string,
  options: { internalCheckRoot?: string } = {},
): string[] {
  const internalCheckRoot = options.internalCheckRoot ?? candidateRoot;
  const rows = db.all(
    "SELECT id,local_repo_path,canonical_skill_path FROM skills WHERE local_repo_path IS NOT NULL",
  ) as SnapshotSkillRow[];
  const internalPaths: Array<{ id: string; relativePosix: string }> = [];
  for (const row of rows) {
    const source = path.resolve(row.local_repo_path);
    const classified = classifySkillPath(sourceRoot, source);
    if (classified.internal) {
      internalPaths.push({
        id: row.id,
        relativePosix: toPosixRelative(classified.relative),
      });
    }
  }
  const claimedExternalDestinations = new Set<string>();
  const overriddenPrefixes: string[] = [];
  for (const row of rows) {
    const source = path.resolve(row.local_repo_path);
    const classified = classifySkillPath(sourceRoot, source);
    if (classified.internal) {
      if (!fs.existsSync(path.join(internalCheckRoot, classified.relative))) {
        throw new Error(`Skill package missing from snapshot: ${row.id}`);
      }
      continue;
    }
    const destination = path.join(
      "data",
      "skills",
      encodeCanonicalResourceDirectory(row.id),
      "files",
    );
    const destinationPosix = toPosixRelative(destination);
    const destinationClaimKey = normalizeOverlapKey(
      destinationPosix,
      isCaseInsensitiveFilesystem(),
    );
    const hasCrossSkillConflict =
      claimedExternalDestinations.has(destinationClaimKey) ||
      internalPaths.some(
        (entry) =>
          entry.id !== row.id &&
          pathsOverlap(entry.relativePosix, destinationPosix),
      );
    if (hasCrossSkillConflict) {
      throw new Error(`Conflicting Skill package: ${row.id}`);
    }
    const destinationPath = path.join(candidateRoot, destination);
    copyExternalSkillIntoCandidate(source, destinationPath, row.id);
    claimedExternalDestinations.add(destinationClaimKey);
    overriddenPrefixes.push(destinationPosix);
    const target = path.join(sourceRoot, destination);
    db.run("UPDATE skills SET local_repo_path=? WHERE id=?", target, row.id);
    if (row.canonical_skill_path && path.isAbsolute(row.canonical_skill_path)) {
      const nested = path.relative(source, row.canonical_skill_path);
      if (!nested.startsWith("..") && !path.isAbsolute(nested)) {
        db.run(
          "UPDATE skills SET canonical_skill_path=? WHERE id=?",
          path.join(target, nested),
          row.id,
        );
      }
    }
  }
  return overriddenPrefixes;
}
