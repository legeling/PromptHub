import * as fs from "fs/promises";
import path from "path";
import type {
  ScannedSkill,
  Skill,
  SkillManifest,
} from "@prompthub/shared/types";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import { collectSkillDirsFromRepo } from "@prompthub/core/skills/directory-discovery";
export {
  collectSkillDirs,
  collectSkillDirsFromRepo,
  collectSkillDirsStrict,
} from "@prompthub/core/skills/directory-discovery";
import {
  discoverClaudeDesktopSkillScanRoots,
  isClaudeDesktopPlatform,
} from "./claude-desktop-skill-platform";
import { sanitizeImportedSkillDraft } from "./skill-import-sanitize";
import { fileExists, getErrorCode } from "./skill-installer-internal";
import { isManagedRepoPath } from "./skill-installer-repo";
import {
  getPlatformRootDir,
  getPlatformSkillsDir,
} from "./skill-installer-utils";
import { parseSkillMd } from "./skill-validator";

export interface DefaultSkillScanEntry {
  path: string;
  platformName: string;
  strictNoSymlinks?: boolean;
}

/**
 * 构建去重后的默认本地 Skill 扫描目录列表；对 Claude Desktop 复用已初始化 Cowork 账号发现与严格无软链口径，
 * 确保桌面通用扫描与 Agent 专页发现 100% 同口径。
 *
 * @param managedSkillsDir - PromptHub 受管 Skills 根目录
 * @returns 待扫描目录及平台归属元数据列表
 * @throws {never} 本函数不主动抛出异常
 */
export async function getDefaultSkillScanEntries(
  managedSkillsDir: string,
): Promise<DefaultSkillScanEntry[]> {
  const entries: DefaultSkillScanEntry[] = [
    { path: managedSkillsDir, platformName: "PromptHub" },
  ];
  for (const platform of SKILL_PLATFORMS) {
    if (platform.skillsSupported === false) {
      continue;
    }
    if (isClaudeDesktopPlatform(platform.id)) {
      const accountSkillRoots = await discoverClaudeDesktopSkillScanRoots(
        getPlatformRootDir(platform),
      );
      for (const accountSkillsDir of accountSkillRoots) {
        if (!entries.some((entry) => entry.path === accountSkillsDir)) {
          entries.push({
            path: accountSkillsDir,
            platformName: platform.name,
            strictNoSymlinks: true,
          });
        }
      }
      continue;
    }
    const resolved = getPlatformSkillsDir(platform);
    if (!entries.some((entry) => entry.path === resolved)) {
      entries.push({ path: resolved, platformName: platform.name });
    }
  }
  return entries;
}

/**
 * 判断真实路径是否严格位于指定真实基准目录内（或与其完全相同）。
 *
 * @param realBaseDir - 已解析的真实基准目录
 * @param realTargetPath - 待校验目标的真实路径
 * @returns 位于基准目录内时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isRealPathInsideBase(
  realBaseDir: string,
  realTargetPath: string,
): boolean {
  if (realTargetPath === realBaseDir) {
    return true;
  }
  let prefix = `${realBaseDir}${path.sep}`;
  if (realBaseDir.endsWith(path.sep)) {
    prefix = realBaseDir;
  }
  return realTargetPath.startsWith(prefix);
}

/**
 * 在读取 `SKILL.md` 前执行符号链接与真实路径边界校验：
 * 1. 通过 `lstat` 拒绝 `SKILL.md` 为符号链接或非常规文件；
 * 2. 校验 `SKILL.md` 的 `realpath` 严格位于当前 Skill 目录真实路径内；
 * 3. 若处于严格只读兼容扫描根（`strictRealScanRoot !== null`），额外校验 Skill 目录自身非符号链接，
 *    且 Skill 目录与 `SKILL.md` 的 `realpath` 均严格位于该扫描根真实路径内，杜绝越界读盘。
 *
 * @param skillMdPath - `SKILL.md` 绝对路径
 * @param skillFolderPath - 所属 Skill 目录绝对路径
 * @param strictRealScanRoot - 严格模式扫描根真实路径；普通模式为 `null`
 * @returns 校验通过时返回 resolved Promise
 * @throws {Error} 命中符号链接、非常规文件或真实路径逃逸边界时抛出异常
 */
export async function assertSafeSkillEntryFileRead(
  skillMdPath: string,
  skillFolderPath: string,
  strictRealScanRoot: string | null,
): Promise<void> {
  if (strictRealScanRoot !== null) {
    const folderStat = await fs.lstat(skillFolderPath);
    if (folderStat.isSymbolicLink() || !folderStat.isDirectory()) {
      throw new Error(
        `Refusing to scan symlinked skill directory inside strict root: ${skillFolderPath}`,
      );
    }
  }
  const entryStat = await fs.lstat(skillMdPath);
  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    throw new Error(
      `Refusing to read symlinked or non-regular SKILL.md: ${skillMdPath}`,
    );
  }
  const [realFolder, realEntry] = await Promise.all([
    fs.realpath(skillFolderPath),
    fs.realpath(skillMdPath),
  ]);
  if (!isRealPathInsideBase(realFolder, realEntry)) {
    throw new Error(
      `SKILL.md realpath escapes skill directory boundary: ${skillMdPath}`,
    );
  }
  if (strictRealScanRoot !== null) {
    if (
      !isRealPathInsideBase(strictRealScanRoot, realFolder) ||
      !isRealPathInsideBase(strictRealScanRoot, realEntry)
    ) {
      throw new Error(
        `Skill entry realpath escapes strict scan root boundary: ${skillMdPath}`,
      );
    }
  }
}

/** Read the optional manifest without hiding permission, I/O, or JSON errors. */
export async function readSkillManifest(dir: string): Promise<SkillManifest> {
  const manifestPath = path.join(dir, "manifest.json");
  let content: string;
  try {
    const manifestStat = await fs.lstat(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new Error(
        `Refusing to read symlinked or non-regular manifest.json: ${manifestPath}`,
      );
    }
    const [realDir, realManifest] = await Promise.all([
      fs.realpath(dir),
      fs.realpath(manifestPath),
    ]);
    if (!isRealPathInsideBase(realDir, realManifest)) {
      throw new Error(
        `manifest.json realpath escapes skill directory boundary: ${manifestPath}`,
      );
    }
    content = await fs.readFile(manifestPath, "utf-8");
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") return {};
    throw new Error(
      `Failed to read manifest at ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const skill = sanitizeImportedSkillDraft(parsed, { defaultTags: [] });
    return {
      name: skill.name,
      description: skill.description,
      version: skill.version,
      author: skill.author,
      tags: skill.tags.length > 0 ? skill.tags : undefined,
      instructions: skill.instructions,
    };
  } catch (error: unknown) {
    throw new Error(
      `Failed to parse manifest.json in ${dir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function normalizeSkillLookupValue(value: string | null | undefined): string {
  return (value || "")
    .normalize("NFKC")
    .toLocaleLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
}

export async function getScannedSkillInstallMetadata(
  skillFolderPath: string,
): Promise<{
  installMode: ScannedSkill["installMode"];
  symlinkTargetPath?: string;
  isPromptHubManagedLink?: boolean;
}> {
  const stat = await fs.lstat(skillFolderPath).catch(() => null);
  if (!stat?.isSymbolicLink()) return { installMode: "copy" };
  const rawTarget = await fs.readlink(skillFolderPath).catch(() => null);
  const symlinkTargetPath = rawTarget
    ? path.isAbsolute(rawTarget)
      ? rawTarget
      : path.resolve(path.dirname(skillFolderPath), rawTarget)
    : undefined;
  const isPromptHubManagedLink = symlinkTargetPath
    ? await isManagedRepoPath(symlinkTargetPath).catch(() => false)
    : false;
  return {
    installMode: "symlink",
    symlinkTargetPath,
    isPromptHubManagedLink,
  };
}

export async function resolveSingleSkillDirFromRepo(
  repoDir: string,
): Promise<string> {
  const skillDirs = await collectSkillDirsFromRepo(repoDir);
  if (skillDirs.length === 0) {
    throw new Error("Repository does not contain a SKILL.md file.");
  }
  if (skillDirs.length > 1) {
    throw new Error(
      "Repository contains multiple skills. Import it as a local skill folder instead.",
    );
  }
  return skillDirs[0];
}

function getCandidateSkillNames(skillDir: string): string[] {
  return [normalizeSkillLookupValue(path.basename(skillDir))];
}

interface SkillDirectoryMatch {
  directory: string;
  priority: number;
}

const STANDARD_SKILLS_PREFIXES = ["skills", "data/skills"];

function pathUsesPrefix(relativePath: string, prefix: string): boolean {
  return relativePath === prefix || relativePath.startsWith(`${prefix}/`);
}

function isHiddenAgentSkillsPath(relativePath: string): boolean {
  const parts = relativePath.split("/");
  const skillsIndex = parts.lastIndexOf("skills");
  return (
    parts[0]?.startsWith(".") === true &&
    skillsIndex >= 1 &&
    skillsIndex < parts.length - 1
  );
}

function getSkillDirectoryPriority(repoDir: string, skillDir: string): number {
  const relativePath = path
    .relative(repoDir, skillDir)
    .replace(/\\/g, "/")
    .toLocaleLowerCase();
  if (!relativePath) return 0;
  if (
    STANDARD_SKILLS_PREFIXES.some((prefix) =>
      pathUsesPrefix(relativePath, prefix),
    )
  ) {
    return 1;
  }
  if (isHiddenAgentSkillsPath(relativePath)) {
    return 2;
  }
  return 3;
}

async function getParsedSkillName(skillDir: string): Promise<string> {
  const content = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf-8");
  return normalizeSkillLookupValue(parseSkillMd(content)?.frontmatter.name);
}

function selectRankedSkillMatch(
  repoDir: string,
  matches: string[],
  displayName: string,
): string | null {
  if (matches.length === 0) return null;
  const ranked: SkillDirectoryMatch[] = matches.map((directory) => ({
    directory,
    priority: getSkillDirectoryPriority(repoDir, directory),
  }));
  const bestPriority = Math.min(...ranked.map((match) => match.priority));
  const bestMatches = ranked.filter((match) => match.priority === bestPriority);
  if (bestMatches.length === 1) return bestMatches[0].directory;
  throw new Error(
    `Repository contains multiple skills matching "${displayName}". Specify a skill directory.`,
  );
}

async function findMatchingSkillDirectories(
  skillDirs: string[],
  targetNames: Set<string>,
): Promise<{ frontmatter: string[]; directory: string[] }> {
  const frontmatter: string[] = [];
  const directory: string[] = [];
  for (const candidate of skillDirs) {
    const parsedName = await getParsedSkillName(candidate);
    if (parsedName && targetNames.has(parsedName)) {
      frontmatter.push(candidate);
      continue;
    }
    if (
      getCandidateSkillNames(candidate).some((name) => targetNames.has(name))
    ) {
      directory.push(candidate);
    }
  }
  return { frontmatter, directory };
}

async function resolveMatchingSkillDir(
  repoDir: string,
  skillDirs: string[],
  skill: Pick<Skill, "name" | "logical_name" | "variant_key">,
): Promise<string> {
  const targetNames = new Set(
    [skill.name, skill.logical_name, skill.variant_key]
      .map(normalizeSkillLookupValue)
      .filter(Boolean),
  );
  const matches = await findMatchingSkillDirectories(skillDirs, targetNames);
  const frontmatterMatch = selectRankedSkillMatch(
    repoDir,
    matches.frontmatter,
    skill.name,
  );
  if (frontmatterMatch) return frontmatterMatch;
  const directoryMatch = selectRankedSkillMatch(
    repoDir,
    matches.directory,
    skill.name,
  );
  if (directoryMatch) return directoryMatch;
  throw new Error(
    `Repository contains multiple skills or a mismatched package, but none matches "${skill.name}". Specify a skill directory.`,
  );
}

/** Resolve an exact selector without accepting an unrelated single package. */
export async function resolveSkillDirBySelectorFromRepo(
  repoDir: string,
  skillName: string,
): Promise<string> {
  const skillDirs = await collectSkillDirsFromRepo(repoDir);
  if (skillDirs.length === 0) {
    throw new Error("Repository does not contain a SKILL.md file.");
  }
  return resolveMatchingSkillDir(repoDir, skillDirs, { name: skillName });
}

export async function resolveSkillDirFromRepo(
  repoDir: string,
  skill: Pick<Skill, "name" | "logical_name" | "variant_key">,
): Promise<string> {
  const skillDirs = await collectSkillDirsFromRepo(repoDir);
  if (skillDirs.length <= 1) return resolveSingleSkillDirFromRepo(repoDir);
  return resolveMatchingSkillDir(repoDir, skillDirs, skill);
}
