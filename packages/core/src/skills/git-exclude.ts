import * as fs from "node:fs/promises";
import * as path from "node:path";

const GIT_EXCLUDE_BLOCK_START = "# >>> PromptHub managed skills";
const GIT_EXCLUDE_BLOCK_END = "# <<< PromptHub managed skills";

export interface ProjectGitExcludeUpdateResult {
  updated: boolean;
  excludeFilePath?: string;
  pattern?: string;
}

/**
 * 解析项目目录对应的 `.git/info/exclude` 绝对路径，完整支持标准 `.git` 目录、Git worktree `.git` 文件及 `commondir` 指针。
 *
 * @param {string} projectRoot 项目根目录绝对路径
 * @returns {Promise<string | null>} 若目录属于 Git 仓库则返回 `info/exclude` 路径，否则返回 null
 * @throws {Error} 当读取 `.git` 遇到非 `ENOENT` 文件系统错误时抛出异常
 */
export async function resolveGitInfoExcludePath(
  projectRoot: string,
): Promise<string | null> {
  const resolvedRoot = path.resolve(projectRoot);
  const dotGitPath = path.join(resolvedRoot, ".git");

  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(dotGitPath);
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }

  if (stat.isDirectory()) {
    return path.join(dotGitPath, "info", "exclude");
  }

  if (!stat.isFile()) {
    return null;
  }

  const pointerContent = await fs.readFile(dotGitPath, "utf8");
  const gitdirMatch = /^gitdir:\s*(.+)$/mu.exec(pointerContent);
  if (gitdirMatch === null) {
    return null;
  }

  const rawGitDir = gitdirMatch[1].trim();
  if (rawGitDir.length === 0) {
    return null;
  }
  const resolvedGitDir = path.resolve(resolvedRoot, rawGitDir);
  const commonDirPointer = path.join(resolvedGitDir, "commondir");

  try {
    const commonDirRaw = (await fs.readFile(commonDirPointer, "utf8")).trim();
    if (commonDirRaw.length > 0) {
      const resolvedCommonDir = path.resolve(resolvedGitDir, commonDirRaw);
      return path.join(resolvedCommonDir, "info", "exclude");
    }
  } catch (error: unknown) {
    if (
      !(
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      )
    ) {
      throw error;
    }
  }

  return path.join(resolvedGitDir, "info", "exclude");
}

/**
 * 将项目内分发的目标路径转换为根锚定的 `.git/info/exclude` 忽略规则（如 `/.agents/skills/my-skill`）。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} targetPath 项目内已分发的 Skill 路径
 * @returns {string | null} 规范化忽略条目，若路径不在项目目录内则返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
export function toGitExcludePattern(
  projectRoot: string,
  targetPath: string,
): string | null {
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (
    relative.length === 0 ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    return null;
  }
  const posixRelative = relative.split(path.sep).join("/").replace(/^\/+|\/+$/gu, "");
  if (posixRelative.length === 0) {
    return null;
  }
  return `/${posixRelative}`;
}

/**
 * 将现有 `.git/info/exclude` 文件拆分为用户自定义区域与 PromptHub 托管条目集合。
 *
 * @param {string} content 原始文件内容
 * @returns {{ beforeLines: string[]; managedPatterns: string[]; afterLines: string[]; hadBlock: boolean }} 解析结果
 * @throws {Error} 本函数不主动抛出异常
 */
function parseManagedExcludeContent(content: string): {
  beforeLines: string[];
  managedPatterns: string[];
  afterLines: string[];
  hadBlock: boolean;
} {
  if (content.length === 0) {
    return {
      beforeLines: [],
      managedPatterns: [],
      afterLines: [],
      hadBlock: false,
    };
  }

  const normalized = content.replace(/\r\n/gu, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const startIndex = lines.findIndex(
    (line) => line.trim() === GIT_EXCLUDE_BLOCK_START,
  );
  const endIndex = lines.findIndex(
    (line, idx) => idx > startIndex && line.trim() === GIT_EXCLUDE_BLOCK_END,
  );

  if (startIndex < 0 || endIndex < 0) {
    return {
      beforeLines: lines,
      managedPatterns: [],
      afterLines: [],
      hadBlock: false,
    };
  }

  const managedPatterns: string[] = [];
  for (const rawLine of lines.slice(startIndex + 1, endIndex)) {
    const trimmed = rawLine.trim();
    if (trimmed.length > 0 && !trimmed.startsWith("#")) {
      managedPatterns.push(trimmed);
    }
  }

  return {
    beforeLines: lines.slice(0, startIndex),
    managedPatterns,
    afterLines: lines.slice(endIndex + 1),
    hadBlock: true,
  };
}

/**
 * 根据用户保留行与 PromptHub 托管条目集合重新拼装完整的 `.git/info/exclude` 文本。
 *
 * @param {string[]} beforeLines 托管块之前的用户行
 * @param {string[]} managedPatterns 去重排序后的托管忽略规则
 * @param {string[]} afterLines 托管块之后的用户行
 * @returns {string} 规范化换行后的文件内容
 * @throws {Error} 本函数不主动抛出异常
 */
function formatManagedExcludeContent(
  beforeLines: string[],
  managedPatterns: string[],
  afterLines: string[],
): string {
  const outputLines: string[] = [...beforeLines];
  if (managedPatterns.length > 0) {
    if (
      outputLines.length > 0 &&
      outputLines[outputLines.length - 1].trim().length > 0
    ) {
      outputLines.push("");
    }
    outputLines.push(GIT_EXCLUDE_BLOCK_START);
    for (const pattern of managedPatterns) {
      outputLines.push(pattern);
    }
    outputLines.push(GIT_EXCLUDE_BLOCK_END);
  }
  if (afterLines.length > 0) {
    outputLines.push(...afterLines);
  }
  while (
    outputLines.length > 0 &&
    outputLines[outputLines.length - 1].trim().length === 0
  ) {
    outputLines.pop();
  }
  if (outputLines.length === 0) {
    return "";
  }
  return `${outputLines.join("\n")}\n`;
}

/**
 * 原子写入 `.git/info/exclude` 文件，避免半写破坏仓库排除配置。
 *
 * @param {string} excludeFilePath 目标 `info/exclude` 路径
 * @param {string} content 待写入内容
 * @returns {Promise<void>}
 * @throws {Error} 当目录创建或文件写入失败时抛出异常
 */
async function writeExcludeFileAtomic(
  excludeFilePath: string,
  content: string,
): Promise<void> {
  const parentDir = path.dirname(excludeFilePath);
  await fs.mkdir(parentDir, { recursive: true });
  const tempPath = `${excludeFilePath}.prompthub-${process.pid}-${Date.now()}.tmp`;
  await fs.writeFile(tempPath, content, "utf8");
  try {
    await fs.rename(tempPath, excludeFilePath);
  } catch (error: unknown) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
}

/**
 * 在不修改项目 `.gitignore` 的前提下，向 `.git/info/exclude` 的 PromptHub 托管区块写入项目级 Skill 忽略条目，实现零 Git 污染。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} targetPath 项目内分发的 Skill 目录路径
 * @returns {Promise<ProjectGitExcludeUpdateResult>} 是否发生更新及对应文件路径与规则
 * @throws {Error} 当读写 `.git/info/exclude` 发生系统级 I/O 错误时抛出异常
 */
export async function ensureProjectGitExclude(
  projectRoot: string,
  targetPath: string,
): Promise<ProjectGitExcludeUpdateResult> {
  const pattern = toGitExcludePattern(projectRoot, targetPath);
  if (pattern === null) {
    return { updated: false };
  }
  const excludeFilePath = await resolveGitInfoExcludePath(projectRoot);
  if (excludeFilePath === null) {
    return { updated: false };
  }

  let existingContent = "";
  try {
    existingContent = await fs.readFile(excludeFilePath, "utf8");
  } catch (error: unknown) {
    if (
      !(
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ENOENT"
      )
    ) {
      throw error;
    }
  }

  const parsed = parseManagedExcludeContent(existingContent);
  const patternSet = new Set(parsed.managedPatterns);
  if (patternSet.has(pattern)) {
    return { updated: false, excludeFilePath, pattern };
  }
  patternSet.add(pattern);
  const sortedPatterns = Array.from(patternSet).sort();
  const nextContent = formatManagedExcludeContent(
    parsed.beforeLines,
    sortedPatterns,
    parsed.afterLines,
  );
  await writeExcludeFileAtomic(excludeFilePath, nextContent);
  return { updated: true, excludeFilePath, pattern };
}

/**
 * 卸载项目级 Skill 时从 `.git/info/exclude` 的 PromptHub 托管区块移除对应条目；
 * 若托管区块已空则同步清理标记块，同时完整保留用户手动编写的所有规则。
 *
 * @param {string} projectRoot 项目根目录
 * @param {string} targetPath 项目内被卸载的 Skill 目录路径
 * @returns {Promise<ProjectGitExcludeUpdateResult>} 是否发生更新及对应文件路径与规则
 * @throws {Error} 当读写 `.git/info/exclude` 发生系统级 I/O 错误时抛出异常
 */
export async function removeProjectGitExclude(
  projectRoot: string,
  targetPath: string,
): Promise<ProjectGitExcludeUpdateResult> {
  const pattern = toGitExcludePattern(projectRoot, targetPath);
  if (pattern === null) {
    return { updated: false };
  }
  const excludeFilePath = await resolveGitInfoExcludePath(projectRoot);
  if (excludeFilePath === null) {
    return { updated: false };
  }

  let existingContent = "";
  try {
    existingContent = await fs.readFile(excludeFilePath, "utf8");
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return { updated: false, excludeFilePath, pattern };
    }
    throw error;
  }

  const parsed = parseManagedExcludeContent(existingContent);
  if (!parsed.hadBlock || !parsed.managedPatterns.includes(pattern)) {
    return { updated: false, excludeFilePath, pattern };
  }

  const remainingPatterns = parsed.managedPatterns.filter(
    (item) => item !== pattern,
  );
  const nextContent = formatManagedExcludeContent(
    parsed.beforeLines,
    remainingPatterns,
    parsed.afterLines,
  );
  await writeExcludeFileAtomic(excludeFilePath, nextContent);
  return { updated: true, excludeFilePath, pattern };
}
