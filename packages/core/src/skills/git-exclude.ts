import * as fs from "node:fs/promises";
import * as path from "node:path";

const GIT_EXCLUDE_BLOCK_START = "# >>> PromptHub managed skills";
const GIT_EXCLUDE_BLOCK_END = "# <<< PromptHub managed skills";
const MAX_GIT_ROOT_SEARCH_DEPTH = 32;

export interface ProjectGitExcludeUpdateResult {
  updated: boolean;
  excludeFilePath?: string;
  pattern?: string;
}

/**
 * 提取文件系统异常中的错误码。
 *
 * @param {unknown} error 捕获到的未知异常
 * @returns {string | undefined} 错误码字符串
 * @throws {Error} 本函数不主动抛出异常
 */
function readFsErrorCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return undefined;
}

/**
 * 规范化比较两个文件系统路径是否一致（优先经 `realpath` 解析软链接以兼容 macOS `/var` -> `/private/var`）。
 *
 * @param {string} leftPath 左侧路径
 * @param {string} rightPath 右侧路径
 * @returns {Promise<boolean>} 同一路径返回 true
 * @throws {Error} 本函数不主动抛出异常
 */
async function isSameNormalizedPath(
  leftPath: string,
  rightPath: string,
): Promise<boolean> {
  const resolveCanonical = async (target: string): Promise<string> => {
    try {
      return await fs.realpath(target);
    } catch {
      return path.resolve(target);
    }
  };
  const left = await resolveCanonical(leftPath);
  const right = await resolveCanonical(rightPath);
  if (process.platform === "win32") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

/**
 * 校验目标路径是否为真实有效的完整 Git 目录（存在 `HEAD` 常规文件，且存在 `objects` 目录或 `config` 常规文件）。
 *
 * @param {string} dirPath 待校验目录路径
 * @returns {Promise<boolean>} 为真实 Git 目录返回 true
 * @throws {Error} 本函数不主动抛出异常
 */
async function isValidFullGitDirectory(dirPath: string): Promise<boolean> {
  try {
    const dirStat = await fs.stat(dirPath);
    if (!dirStat.isDirectory()) {
      return false;
    }
    const headStat = await fs.lstat(path.join(dirPath, "HEAD"));
    if (!headStat.isFile()) {
      return false;
    }
  } catch {
    return false;
  }

  let hasObjectsDir = false;
  try {
    const objectsStat = await fs.stat(path.join(dirPath, "objects"));
    hasObjectsDir = objectsStat.isDirectory();
  } catch {
    hasObjectsDir = false;
  }
  if (hasObjectsDir) {
    return true;
  }

  try {
    const configStat = await fs.lstat(path.join(dirPath, "config"));
    return configStat.isFile();
  } catch {
    return false;
  }
}

/**
 * 校验目标路径自身及其父 `info` 目录均不是符号链接，防止畸形仓库通过符号链接篡改无关文件。
 *
 * @param {string} excludeFilePath 目标 `info/exclude` 绝对路径
 * @returns {Promise<void>}
 * @throws {Error} 当 `info` 目录或 `exclude` 文件本身是符号链接时抛出异常
 */
async function assertExcludePathNotSymlink(
  excludeFilePath: string,
): Promise<void> {
  const candidates = [path.dirname(excludeFilePath), excludeFilePath];
  for (const candidate of candidates) {
    try {
      const stat = await fs.lstat(candidate);
      if (stat.isSymbolicLink()) {
        throw new Error(`拒绝读写符号链接形式的 Git exclude 路径: ${candidate}`);
      }
    } catch (error: unknown) {
      if (readFsErrorCode(error) === "ENOENT") {
        continue;
      }
      throw error;
    }
  }
}

/**
 * 解析项目目录对应的 `.git/info/exclude` 绝对路径，完整校验标准 `.git` 目录、Git worktree `.git` 文件、`gitdir` 反向指针及 `commondir`。
 *
 * @param {string} projectRoot 项目根目录绝对路径
 * @returns {Promise<string | null>} 若目录属于有效 Git 仓库且排除路径安全则返回 `info/exclude` 路径，否则返回 null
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
    if (readFsErrorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }

  if (typeof stat.isDirectory === "function" && stat.isDirectory()) {
    if (!(await isValidFullGitDirectory(dotGitPath))) {
      return null;
    }
    return path.join(dotGitPath, "info", "exclude");
  }

  if (typeof stat.isFile !== "function" || !stat.isFile()) {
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

  try {
    const gitDirStat = await fs.stat(resolvedGitDir);
    if (!gitDirStat.isDirectory()) {
      return null;
    }
    const headStat = await fs.lstat(path.join(resolvedGitDir, "HEAD"));
    if (!headStat.isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  const backPointerPath = path.join(resolvedGitDir, "gitdir");
  try {
    const backPointerStat = await fs.lstat(backPointerPath);
    if (backPointerStat.isFile()) {
      const backPointerRaw = (
        await fs.readFile(backPointerPath, "utf8")
      ).trim();
      if (backPointerRaw.length === 0) {
        return null;
      }
      const resolvedBackPointer = path.resolve(resolvedGitDir, backPointerRaw);
      const matchesDotGit = await isSameNormalizedPath(
        resolvedBackPointer,
        dotGitPath,
      );
      if (!matchesDotGit) {
        let canonicalRoot = resolvedRoot;
        let canonicalBack = resolvedBackPointer;
        try {
          canonicalRoot = await fs.realpath(resolvedRoot);
        } catch {
          // 保留绝对路径
        }
        try {
          canonicalBack = await fs.realpath(resolvedBackPointer);
        } catch {
          // 保留绝对路径
        }
        const relToRoot = path.relative(canonicalRoot, canonicalBack);
        if (
          relToRoot.length === 0 ||
          relToRoot.startsWith("..") ||
          path.isAbsolute(relToRoot)
        ) {
          return null;
        }
      }
    }
  } catch (error: unknown) {
    if (readFsErrorCode(error) !== "ENOENT") {
      throw error;
    }
  }

  const commonDirPointer = path.join(resolvedGitDir, "commondir");
  try {
    const commonDirRaw = (await fs.readFile(commonDirPointer, "utf8")).trim();
    if (commonDirRaw.length > 0) {
      const resolvedCommonDir = path.resolve(resolvedGitDir, commonDirRaw);
      if (!(await isValidFullGitDirectory(resolvedCommonDir))) {
        return null;
      }
      return path.join(resolvedCommonDir, "info", "exclude");
    }
  } catch (error: unknown) {
    if (readFsErrorCode(error) !== "ENOENT") {
      throw error;
    }
  }

  if (!(await isValidFullGitDirectory(resolvedGitDir))) {
    return null;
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
  await assertExcludePathNotSymlink(excludeFilePath);
  const parentDir = path.dirname(excludeFilePath);
  await fs.mkdir(parentDir, { recursive: true });
  await assertExcludePathNotSymlink(excludeFilePath);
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
  await assertExcludePathNotSymlink(excludeFilePath);

  let existingContent = "";
  try {
    existingContent = await fs.readFile(excludeFilePath, "utf8");
  } catch (error: unknown) {
    if (readFsErrorCode(error) !== "ENOENT") {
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
  await assertExcludePathNotSymlink(excludeFilePath);

  let existingContent = "";
  try {
    existingContent = await fs.readFile(excludeFilePath, "utf8");
  } catch (error: unknown) {
    if (readFsErrorCode(error) === "ENOENT") {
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

/**
 * 从目标路径向上逐级查找所属的合法 Git 仓库根目录（严格复用 `resolveGitInfoExcludePath` 的目录、worktree 指针安全校验）。
 *
 * @param {string} targetPath 项目内分发或待清理的目标路径
 * @returns {Promise<string | null>} 若位于合法 Git 仓库内则返回仓库根目录绝对路径，否则返回 null
 * @throws {Error} 当探测 `.git` 遇到非 `ENOENT` 系统异常时抛出异常
 */
export async function findEnclosingGitProjectRoot(
  targetPath: string,
): Promise<string | null> {
  let currentDir = path.dirname(path.resolve(targetPath));
  for (let depth = 0; depth < MAX_GIT_ROOT_SEARCH_DEPTH; depth += 1) {
    const excludePath = await resolveGitInfoExcludePath(currentDir);
    if (excludePath !== null) {
      return currentDir;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }
  return null;
}

/**
 * 解析目标路径的父目录真实路径并拼接末级名称（既识别父路径符号链接逃逸，又保留目标自身作为目录软链的路径语义）。
 *
 * @param {string} targetPath 原始目标路径
 * @returns {Promise<string>} 规范化后的目标路径
 * @throws {Error} 本函数不主动抛出异常
 */
async function resolveTargetPathWithCanonicalParent(
  targetPath: string,
): Promise<string> {
  const resolved = path.resolve(targetPath);
  const parentDir = path.dirname(resolved);
  const baseName = path.basename(resolved);
  try {
    const realParent = await fs.realpath(parentDir);
    return path.join(realParent, baseName);
  } catch {
    return resolved;
  }
}

/**
 * 校验逻辑目标路径与真实父目录解析路径同属一个合法 Git 仓库（防止父目录软链接逃逸篡改外部仓库），并返回仓库根与规范化目标路径。
 *
 * @param {string} targetPath 项目内 Skill 目标路径
 * @returns {Promise<{ gitRoot: string; canonicalTargetPath: string } | null>} 同属合法 Git 仓库时返回上下文，否则返回 null
 * @throws {Error} 当探测 `.git` 遇到非 `ENOENT` 系统异常时抛出异常
 */
async function resolveVerifiedEnclosingGitTarget(
  targetPath: string,
): Promise<{ gitRoot: string; canonicalTargetPath: string } | null> {
  const logicalTargetPath = path.resolve(targetPath);
  const canonicalTargetPath =
    await resolveTargetPathWithCanonicalParent(logicalTargetPath);
  const logicalGitRoot = await findEnclosingGitProjectRoot(logicalTargetPath);
  if (logicalGitRoot === null) {
    return null;
  }
  const canonicalGitRoot =
    await findEnclosingGitProjectRoot(canonicalTargetPath);
  if (canonicalGitRoot === null) {
    return null;
  }
  const sameRepo = await isSameNormalizedPath(logicalGitRoot, canonicalGitRoot);
  if (!sameRepo) {
    return null;
  }
  return {
    gitRoot: canonicalGitRoot,
    canonicalTargetPath,
  };
}

/**
 * 自动识别目标路径所属的合法 Git 仓库并将该路径加入 `.git/info/exclude` 托管块；非 Git 目录或跨仓软链逃逸时静默跳过。
 *
 * @param {string} targetPath 已分发的项目级 Skill 目标目录路径
 * @returns {Promise<ProjectGitExcludeUpdateResult>} 是否更新及对应排除文件路径与规则
 * @throws {Error} 当目标仓库的 `info/exclude` 为符号链接或写入失败时抛出异常
 */
export async function ensureGitExcludeForTargetPath(
  targetPath: string,
): Promise<ProjectGitExcludeUpdateResult> {
  const verified = await resolveVerifiedEnclosingGitTarget(targetPath);
  if (verified === null) {
    return { updated: false };
  }
  return ensureProjectGitExclude(verified.gitRoot, verified.canonicalTargetPath);
}

/**
 * 自动识别被移除目标路径所属的合法 Git 仓库，并从 `.git/info/exclude` 托管块干净回收对应条目（保留用户原有忽略规则）。
 *
 * @param {string} targetPath 已被移除的项目级 Skill 目标目录路径
 * @returns {Promise<ProjectGitExcludeUpdateResult>} 是否更新及对应排除文件路径与规则
 * @throws {Error} 当目标仓库的 `info/exclude` 为符号链接或写入失败时抛出异常
 */
export async function removeGitExcludeForTargetPath(
  targetPath: string,
): Promise<ProjectGitExcludeUpdateResult> {
  const verified = await resolveVerifiedEnclosingGitTarget(targetPath);
  if (verified === null) {
    return { updated: false };
  }
  return removeProjectGitExclude(verified.gitRoot, verified.canonicalTargetPath);
}
