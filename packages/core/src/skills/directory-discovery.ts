import * as fs from "node:fs/promises";
import path from "node:path";
import { shouldIgnoreSkillDirectoryEntry } from "@prompthub/shared/utils/skill-identity";

// Existing discovery bounds shared by Desktop and Git imports in the CLI.
const MAX_SKILL_DISCOVERY_DEPTH = 8;
const MAX_SKILL_DISCOVERY_DIRECTORIES = 1_000;
const SKILL_ENTRY_FILE_NAME = "SKILL.md";

interface SkillDirectoryDiscoveryOptions {
  followSymlinks: boolean;
  tolerateReadErrors: boolean;
  restrictToScanRoot: boolean;
}

/**
 * 判断真实路径是否严格位于指定真实根目录之内（或与根目录相同）。
 *
 * @param realRoot - 已解析的扫描根真实路径
 * @param candidateRealPath - 待校验目标的真实路径
 * @returns 处于扫描根边界内时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isRealPathWithinRoot(
  realRoot: string,
  candidateRealPath: string,
): boolean {
  if (candidateRealPath === realRoot) {
    return true;
  }
  let prefix = `${realRoot}${path.sep}`;
  if (realRoot.endsWith(path.sep)) {
    prefix = realRoot;
  }
  return candidateRealPath.startsWith(prefix);
}

/**
 * 检查目录内是否存在合法且非符号链接的 `SKILL.md` 文件；
 * 当启用 `restrictToScanRoot` 时额外确保 `SKILL.md` 真实路径不越界逃逸扫描根目录。
 *
 * @param directoryPath - 候选 Skill 目录路径
 * @param realScanRoot - 扫描根目录真实路径
 * @param restrictToScanRoot - 是否将文件真实路径严格限定在扫描根目录内
 * @returns 存在安全可读的 `SKILL.md` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
async function hasSafeSkillEntryFile(
  directoryPath: string,
  realScanRoot: string,
  restrictToScanRoot: boolean,
): Promise<boolean> {
  const entryPath = path.join(directoryPath, SKILL_ENTRY_FILE_NAME);
  try {
    const stat = await fs.lstat(entryPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return false;
    }
    const realEntry = await fs.realpath(entryPath);
    if (restrictToScanRoot) {
      return isRealPathWithinRoot(realScanRoot, realEntry);
    }
    const realDirectory = await fs.realpath(directoryPath);
    return isRealPathWithinRoot(realDirectory, realEntry);
  } catch {
    return false;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function getChildDirectories(
  scanPath: string,
  followSymlinks: boolean,
): Promise<string[]> {
  const entries = await fs.readdir(scanPath, { withFileTypes: true });
  const directories: string[] = [];
  for (const entry of entries) {
    const candidate = path.join(scanPath, entry.name);
    if (entry.isDirectory()) {
      directories.push(candidate);
      continue;
    }
    if (followSymlinks && entry.isSymbolicLink()) {
      try {
        const stat = await fs.stat(candidate);
        if (stat.isDirectory()) directories.push(candidate);
      } catch (error: unknown) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        )
          continue;
        console.warn(
          `Failed resolving skill symlink: ${candidate}, skipping`,
          error,
        );
      }
    }
  }
  return directories.sort((left, right) => left.localeCompare(right));
}

async function readChildDirectories(
  directory: string,
  options: SkillDirectoryDiscoveryOptions,
): Promise<string[]> {
  try {
    return await getChildDirectories(directory, options.followSymlinks);
  } catch (error: unknown) {
    if (!options.tolerateReadErrors) throw error;
    console.warn(
      `Failed reading skill directory: ${directory}, skipping`,
      error,
    );
    return [];
  }
}

async function resolveDirectoryIdentity(
  directory: string,
  tolerateReadErrors: boolean,
): Promise<string | null> {
  try {
    return await fs.realpath(directory);
  } catch (error: unknown) {
    if (!tolerateReadErrors) throw error;
    console.warn(
      `Failed resolving skill directory: ${directory}, skipping`,
      error,
    );
    return null;
  }
}

async function collectSkillDirsWithin(
  scanPath: string,
  options: SkillDirectoryDiscoveryOptions,
): Promise<string[]> {
  if (!(await fileExists(scanPath))) return [];
  if (options.restrictToScanRoot) {
    try {
      const rootStat = await fs.lstat(scanPath);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return [];
      }
    } catch {
      return [];
    }
  }
  const scanIdentity = await resolveDirectoryIdentity(
    scanPath,
    options.tolerateReadErrors,
  );
  if (!scanIdentity) return [];
  const result: string[] = [];
  if (
    await hasSafeSkillEntryFile(
      scanPath,
      scanIdentity,
      options.restrictToScanRoot,
    )
  ) {
    result.push(scanPath);
  }
  const pending = [{ directory: scanPath, depth: 0 }];
  const visitedDirectories = new Set([scanIdentity]);
  let cursor = 0;
  let inspectedDirectories = 0;
  while (cursor < pending.length) {
    const current = pending[cursor++];
    if (current.depth >= MAX_SKILL_DISCOVERY_DEPTH) continue;
    for (const child of await readChildDirectories(
      current.directory,
      options,
    )) {
      const relativePath = path.relative(scanPath, child);
      if (shouldIgnoreSkillDirectoryEntry(relativePath)) continue;
      const identity = await resolveDirectoryIdentity(
        child,
        options.tolerateReadErrors,
      );
      if (!identity || visitedDirectories.has(identity)) continue;
      if (
        options.restrictToScanRoot &&
        !isRealPathWithinRoot(scanIdentity, identity)
      ) {
        continue;
      }
      visitedDirectories.add(identity);
      inspectedDirectories += 1;
      if (inspectedDirectories > MAX_SKILL_DISCOVERY_DIRECTORIES) {
        throw new Error("Skill discovery exceeded the directory limit");
      }
      if (
        await hasSafeSkillEntryFile(
          child,
          scanIdentity,
          options.restrictToScanRoot,
        )
      ) {
        result.push(child);
      } else {
        pending.push({ directory: child, depth: current.depth + 1 });
      }
    }
  }
  return result;
}

/**
 * 在有界本地源目录树中递归发现 Skill 包（支持合法受管目录软链，但严禁 `SKILL.md` 本身软链逃逸）。
 *
 * @param scanPath - 扫描根路径
 * @returns 发现的 Skill 目录列表
 * @throws {Error} 超过最大目录扫描上限时抛出异常
 */
export async function collectSkillDirs(scanPath: string): Promise<string[]> {
  return collectSkillDirsWithin(scanPath, {
    followSymlinks: true,
    tolerateReadErrors: true,
    restrictToScanRoot: false,
  });
}

/**
 * 严格模式递归发现 Skill 包：不跟随任何符号链接子目录，且要求目录与 `SKILL.md` 的真实路径均严格位于扫描根目录内。
 * 适用于只读兼容历史目录（如 Kimi 1.x `~/.kimi/skills`）等不可信边界扫描。
 *
 * @param scanPath - 扫描根路径
 * @returns 位于扫描根边界内的合法 Skill 目录列表
 * @throws {Error} 超过最大目录扫描上限时抛出异常
 */
export async function collectSkillDirsStrict(
  scanPath: string,
): Promise<string[]> {
  return collectSkillDirsWithin(scanPath, {
    followSymlinks: false,
    tolerateReadErrors: true,
    restrictToScanRoot: true,
  });
}

/**
 * 在克隆仓库中递归发现 Skill 包，严禁跟随符号链接与越界逃逸扫描根目录。
 *
 * @param scanPath - 仓库扫描根路径
 * @returns 仓库内合法 Skill 目录列表
 * @throws {Error} 目录读取失败或超过扫描上限时抛出异常
 */
export async function collectSkillDirsFromRepo(
  scanPath: string,
): Promise<string[]> {
  return collectSkillDirsWithin(scanPath, {
    followSymlinks: false,
    tolerateReadErrors: false,
    restrictToScanRoot: true,
  });
}
