import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { safeSessionFile } from "./agent-session-adapter-utils";
import { isSessionId, MAX_SESSION_SCAN_FILES } from "./agent-session-storage";

export const CLAUDE_SESSION_MAX_DEPTH = 8;

const CLAUDE_SESSION_FILE_EXTENSION = ".jsonl";
const CLAUDE_SESSION_SCAN_LIMIT_ERROR = "AGENT_SESSION_SCAN_LIMIT";
const CLAUDE_SESSION_SCAN_CANCELLED_ERROR = "AGENT_SESSION_SCAN_CANCELLED";
const CLAUDE_ABORT_ERROR_NAME = "AbortError";
const CLAUDE_MISSING_ERROR_CODE = "ENOENT";
const MIN_PROJECT_RELATIVE_SEGMENTS = 2;
const INITIAL_SCAN_DEPTH = 0;

const CLAUDE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CLAUDE_EXCLUDED_DIR_NAMES = new Set<string>([
  "subagents",
  "tool-results",
]);

const CLAUDE_EXCLUDED_FILE_NAMES = new Set<string>([
  "journal.jsonl",
]);

export interface ClaudeSessionFile {
  id: string;
  path: string;
  projectLabel: string;
  projectPath: string | null;
  size: number;
  updatedAt: number;
}

interface WalkClaudeDirectoryContext {
  root: string;
  projectLabel: string;
  maxFiles: number;
  signal?: AbortSignal;
  files: ClaudeSessionFile[];
}

/**
 * 判断文件系统异常是否为目录或文件不存在（ENOENT）。
 *
 * @throws {never} 仅做属性检查，不会抛出异常。
 */
function isMissingPathError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return false;
  }

  return (error as { code?: unknown }).code === CLAUDE_MISSING_ERROR_CODE;
}

/**
 * 在扫描关键节点检查取消信号，确保长扫描可及时中断。
 *
 * @throws {Error} 当 `signal.aborted` 为真时抛出名为 `AbortError` 的异常。
 */
function throwIfScanAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }

  const error = new Error(CLAUDE_SESSION_SCAN_CANCELLED_ERROR);
  error.name = CLAUDE_ABORT_ERROR_NAME;
  throw error;
}

/**
 * 按字节序稳定排序目录项，避免不同文件系统的 readdir 顺序差异影响扫描结果。
 *
 * @throws {never} 仅做字符串比较，不会抛出异常。
 */
function compareEntryNames(left: Dirent, right: Dirent): number {
  if (left.name < right.name) {
    return -1;
  }

  if (left.name > right.name) {
    return 1;
  }

  return 0;
}

/**
 * 按更新时间降序排序扫描到的 Claude 会话文件；时间戳相同时以路径字典序兜底。
 *
 * @throws {never} 仅做数值与字符串比较，不会抛出异常。
 */
function compareClaudeSessionFiles(
  left: ClaudeSessionFile,
  right: ClaudeSessionFile,
): number {
  if (left.updatedAt !== right.updatedAt) {
    return right.updatedAt - left.updatedAt;
  }

  if (left.path < right.path) {
    return -1;
  }

  if (left.path > right.path) {
    return 1;
  }

  return 0;
}

/**
 * 判断目录名是否符合 Claude Code 会话 UUID 格式（8-4-4-4-12 十六进制）。
 *
 * @throws {never} 仅做正则匹配，不会抛出异常。
 */
function isClaudeSessionUuid(name: string): boolean {
  return CLAUDE_UUID_PATTERN.test(name);
}

/**
 * 收集当前目录下所有非软链同级 `.jsonl` 文件名集合，用于识别同名伴生目录。
 * 刻意不排除 `journal.jsonl` 等非会话文件，确保 `box/journal/` 与 `box/journal.jsonl`
 * 同级共存时仍按伴生目录跳过，避免误扫或误删伴生子树内的文件。
 *
 * @throws {never} 仅遍历内存中的目录项，不会抛出异常。
 */
function collectSiblingJsonlFileNames(entries: Dirent[]): Set<string> {
  const fileNames = new Set<string>();

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) {
      continue;
    }

    if (!entry.name.endsWith(CLAUDE_SESSION_FILE_EXTENSION)) {
      continue;
    }

    if (entry.name.length <= CLAUDE_SESSION_FILE_EXTENSION.length) {
      continue;
    }

    fileNames.add(entry.name);
  }

  return fileNames;
}

/**
 * 判断子目录是否需要跳过。
 * 伴生目录（UUID 命名或存在同级 `<dirName>.jsonl`）与 `subagents`/`tool-results`
 * 内部仅存放子代理轨迹、工具输出或工作流日志，不能作为顶层用户会话展示。
 *
 * @throws {never} 仅做集合与正则判断，不会抛出异常。
 */
function shouldSkipClaudeDirectory(
  dirName: string,
  siblingJsonlFileNames: Set<string>,
): boolean {
  if (CLAUDE_EXCLUDED_DIR_NAMES.has(dirName)) {
    return true;
  }

  if (isClaudeSessionUuid(dirName)) {
    return true;
  }

  const companionFileName = `${dirName}${CLAUDE_SESSION_FILE_EXTENSION}`;
  return siblingJsonlFileNames.has(companionFileName);
}

/**
 * 从文件名提取合法的顶层 Claude 会话 ID；不符合后缀、属于排除文件或不满足会话 ID 契约时返回 `null`。
 *
 * @throws {never} 仅做字符串与格式校验，不会抛出异常。
 */
function extractClaudeSessionId(fileName: string): string | null {
  if (!fileName.endsWith(CLAUDE_SESSION_FILE_EXTENSION)) {
    return null;
  }

  if (CLAUDE_EXCLUDED_FILE_NAMES.has(fileName)) {
    return null;
  }

  const sessionId = fileName.slice(0, -CLAUDE_SESSION_FILE_EXTENSION.length);
  if (!isSessionId(sessionId)) {
    return null;
  }

  return sessionId;
}

/**
 * 校验 Claude `projects` 扫描根本身非符号链接，并确认候选会话文件真实路径位于该根目录边界内。
 *
 * @throws {never} 根目录不存在、为符号链接或候选文件越界时统一返回 `null`。
 */
export async function safeClaudeSessionFile(
  claudeProjectsRoot: string,
  candidatePath: string,
): Promise<string | null> {
  const rootStat = await fs.lstat(claudeProjectsRoot).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return null;
  }

  return safeSessionFile(claudeProjectsRoot, candidatePath);
}

/**
 * 在单个 Claude 项目目录下递归收集用户会话 `.jsonl` 文件，严格执行深度上限与软链防护。
 *
 * @throws {Error} 取消扫描时抛出 `AbortError`，超过文件上限时抛出 `AGENT_SESSION_SCAN_LIMIT`。
 */
async function walkClaudeProjectDirectory(
  context: WalkClaudeDirectoryContext,
  currentDir: string,
  depth: number,
): Promise<void> {
  throwIfScanAborted(context.signal);

  const entries = await fs
    .readdir(currentDir, { withFileTypes: true })
    .catch(() => []);
  entries.sort(compareEntryNames);

  const siblingJsonlFileNames = collectSiblingJsonlFileNames(entries);

  for (const entry of entries) {
    throwIfScanAborted(context.signal);

    // 显式跳过一切符号链接目录与文件，防止软链环与逃逸至授权根目录外。
    if (entry.isSymbolicLink()) {
      continue;
    }

    if (entry.isDirectory()) {
      if (shouldSkipClaudeDirectory(entry.name, siblingJsonlFileNames)) {
        continue;
      }

      if (depth >= CLAUDE_SESSION_MAX_DEPTH) {
        continue;
      }

      await walkClaudeProjectDirectory(
        context,
        path.join(currentDir, entry.name),
        depth + 1,
      );
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    const sessionId = extractClaudeSessionId(entry.name);
    if (!sessionId) {
      continue;
    }

    const filePath = path.join(currentDir, entry.name);
    const stat = await fs.lstat(filePath).catch(() => null);
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
      continue;
    }

    const verifiedPath = await safeClaudeSessionFile(context.root, filePath);
    if (!verifiedPath) {
      continue;
    }

    if (context.files.length >= context.maxFiles) {
      throw new Error(CLAUDE_SESSION_SCAN_LIMIT_ERROR);
    }

    context.files.push({
      id: sessionId,
      path: filePath,
      projectLabel: context.projectLabel,
      projectPath: null,
      size: stat.size,
      updatedAt: Math.trunc(stat.mtimeMs),
    });
  }
}

/**
 * 递归扫描 `~/.claude/projects/<project>/` 下的合法顶层 Claude Code 会话文件。
 * 保持 `projectLabel` 为顶层项目目录名，跳过伴生目录、子代理、工具输出、`journal.jsonl` 与软链接，
 * 并按更新时间降序 + 路径字典序稳定排序。
 *
 * @throws {Error} 根目录非 `ENOENT` 读取失败时原样抛出；取消时抛 `AbortError`；超限时抛 `AGENT_SESSION_SCAN_LIMIT`。
 */
export async function scanClaudeFiles(
  root: string,
  maxFiles = MAX_SESSION_SCAN_FILES,
  signal?: AbortSignal,
): Promise<ClaudeSessionFile[]> {
  throwIfScanAborted(signal);

  // 先对 `projects` 扫描根本身执行 lstat，若为符号链接直接拒绝跟随，与子目录软链防线一致。
  const rootStat = await fs.lstat(root).catch((error: unknown) => {
    if (isMissingPathError(error)) {
      return null;
    }

    throw error;
  });

  if (!rootStat || rootStat.isSymbolicLink()) {
    return [];
  }

  const projectEntries = await fs
    .readdir(root, { withFileTypes: true })
    .catch((error: unknown) => {
      if (isMissingPathError(error)) {
        return null;
      }

      throw error;
    });

  if (!projectEntries) {
    return [];
  }

  projectEntries.sort(compareEntryNames);

  const rootSiblingJsonlFileNames = collectSiblingJsonlFileNames(projectEntries);
  const files: ClaudeSessionFile[] = [];

  for (const projectEntry of projectEntries) {
    throwIfScanAborted(signal);

    if (!projectEntry.isDirectory() || projectEntry.isSymbolicLink()) {
      continue;
    }

    if (shouldSkipClaudeDirectory(projectEntry.name, rootSiblingJsonlFileNames)) {
      continue;
    }

    const projectDir = path.join(root, projectEntry.name);
    const context: WalkClaudeDirectoryContext = {
      root,
      projectLabel: projectEntry.name,
      maxFiles,
      signal,
      files,
    };

    await walkClaudeProjectDirectory(context, projectDir, INITIAL_SCAN_DEPTH);
  }

  return files.sort(compareClaudeSessionFiles);
}

/**
 * 对已按优先级排序的 Claude 会话列表按 `id` 去重，保留首条（最新且路径字典序最小）记录。
 * 用于实时列表与本地索引同步保持同一主副本口径，并防止同 ID 多路径触发索引唯一约束冲突。
 *
 * @throws {never} 仅遍历内存数组，不会抛出异常。
 */
export function deduplicateClaudeSessionFiles(
  files: ClaudeSessionFile[],
): ClaudeSessionFile[] {
  const seenIds = new Set<string>();
  const uniqueFiles: ClaudeSessionFile[] = [];

  for (const file of files) {
    if (seenIds.has(file.id)) {
      continue;
    }

    seenIds.add(file.id);
    uniqueFiles.push(file);
  }

  return uniqueFiles;
}

/**
 * 从 Claude 会话源路径提取顶层 `<project>` 目录名，确保嵌套子目录不污染 `projectLabel`。
 *
 * @throws {never} 仅做路径字符串解析，不会抛出异常。
 */
export function extractClaudeProjectLabel(
  claudeProjectsRoot: string,
  sourcePath: string,
): string {
  const relativePath = path.relative(claudeProjectsRoot, sourcePath);
  const isInsideRoot =
    relativePath.length > 0 &&
    !path.isAbsolute(relativePath) &&
    relativePath !== ".." &&
    !relativePath.startsWith(`..${path.sep}`);

  if (isInsideRoot) {
    const segments = relativePath.split(path.sep).filter(Boolean);
    if (segments.length >= MIN_PROJECT_RELATIVE_SEGMENTS) {
      return segments[0];
    }
  }

  return path.basename(path.dirname(sourcePath));
}
