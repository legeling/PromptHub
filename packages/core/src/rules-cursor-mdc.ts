import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const CURSOR_PLATFORM_ID = "cursor";
const CURSOR_MDC_EXTENSION = ".mdc";
const CURSOR_RULES_DIR_NAME = "rules";
const FRONTMATTER_DELIMITER = "---";
const FRONTMATTER_OPENING = "---\n";
const FRONTMATTER_CLOSING = "\n---\n";
const FRONTMATTER_TRAILING_CLOSING = "\n---";
const EMPTY_FRONTMATTER = "---\n---\n";
const UTF8_BOM = "\uFEFF";
const PRIVATE_FILE_MODE = 0o600;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/**
 * Cursor `.mdc` 规则默认 YAML frontmatter。
 * Cursor 要求 `.cursor/rules/*.mdc` 包含 `alwaysApply: true` 的 YAML frontmatter 才会在所有对话自动生效。
 */
export const DEFAULT_CURSOR_MDC_FRONTMATTER =
  "---\ndescription: Shared Cursor rules managed by PromptHub\nalwaysApply: true\n---\n";

/** YAML frontmatter 切分结果。 */
export interface ParsedYamlFrontmatter {
  frontmatter: string;
  body: string;
}

/** Cursor `.mdc` 目标文件只读读取结果。 */
export interface CursorMdcRuleReadResult {
  exists: boolean;
  content: string | null;
  invalid: boolean;
}

/**
 * 判断错误对象是否为文件系统缺失错误（`ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 是否为 `ENOENT`
 * @throws {Error} 本函数不主动抛出异常
 */
function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * 判断错误对象是否为文件已存在错误（`EEXIST`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 是否为 `EEXIST`
 * @throws {Error} 本函数不主动抛出异常
 */
function isAlreadyExistsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EEXIST"
  );
}

/**
 * 规范化换行符为 LF 并去除可选 UTF-8 BOM。
 *
 * @param value - 原始文本
 * @returns 规范化后的文本
 * @throws {Error} 本函数不主动抛出异常
 */
function normalizeLineEndings(value: string): string {
  let normalized = value;
  if (normalized.startsWith(UTF8_BOM)) {
    normalized = normalized.slice(UTF8_BOM.length);
  }
  return normalized.replace(/\r\n/gu, "\n");
}

/**
 * 判断规则元数据是否指向 Cursor 的 `.mdc` 规则目标（覆盖全局 `~/.cursor/rules/prompthub.mdc` 与项目级 `.cursor/rules/prompthub.mdc`）。
 *
 * @param meta - 包含 `platformId` 与 `targetPath` 的规则元数据
 * @returns 是否需要应用 Cursor `.mdc` frontmatter 与路径防护策略
 * @throws {Error} 本函数不主动抛出异常
 */
export function isCursorMdcRuleTarget(meta: {
  platformId: string;
  targetPath: string;
}): boolean {
  if (meta.platformId !== CURSOR_PLATFORM_ID) {
    return false;
  }
  const trimmedPath = meta.targetPath.trim();
  if (trimmedPath.length === 0) {
    return false;
  }
  return trimmedPath.toLowerCase().endsWith(CURSOR_MDC_EXTENSION);
}

/**
 * 切分文本头部的 YAML frontmatter 与正文（保留闭合 `---\n`；未闭合或无 frontmatter 时返回空字符串与完整正文）。
 * 正文末尾出现的 Markdown 分隔线 `---` 不会被误判为 frontmatter 结束边界。
 *
 * @param content - 待解析文本
 * @returns `frontmatter` 与 `body` 切分结果
 * @throws {Error} 本函数不主动抛出异常
 */
export function cutYamlFrontmatter(content: string): ParsedYamlFrontmatter {
  const normalized = normalizeLineEndings(content);
  if (!normalized.startsWith(FRONTMATTER_OPENING)) {
    return { frontmatter: "", body: normalized };
  }

  const rest = normalized.slice(FRONTMATTER_OPENING.length);
  if (rest.startsWith(FRONTMATTER_OPENING)) {
    return {
      frontmatter: EMPTY_FRONTMATTER,
      body: rest.slice(FRONTMATTER_OPENING.length),
    };
  }
  if (rest === FRONTMATTER_DELIMITER) {
    return {
      frontmatter: EMPTY_FRONTMATTER,
      body: "",
    };
  }

  const closingIndex = rest.indexOf(FRONTMATTER_CLOSING);
  if (closingIndex >= 0) {
    const bodyStart = closingIndex + FRONTMATTER_CLOSING.length;
    return {
      frontmatter: normalized.slice(
        0,
        FRONTMATTER_OPENING.length + bodyStart,
      ),
      body: rest.slice(bodyStart),
    };
  }

  if (rest.endsWith(FRONTMATTER_TRAILING_CLOSING)) {
    return {
      frontmatter: `${normalized}\n`,
      body: "",
    };
  }

  return { frontmatter: "", body: normalized };
}

/**
 * 为 Cursor `.mdc` 规则目标生成最终落盘文本：
 * - 若待写入内容已包含有效 YAML frontmatter，原样保留不重复嵌套；
 * - 若待写入内容不含 YAML frontmatter，优先沿用目标文件已有的用户自定义 frontmatter（如 `globs` / `alwaysApply`），
 *   否则自动补齐标准 `DEFAULT_CURSOR_MDC_FRONTMATTER`。
 *
 * @param managedContent - PromptHub 托管规则正文
 * @param existingTargetContent - 可选的现有目标文件内容（用于保留用户手工修改的 frontmatter）
 * @returns 符合 Cursor `.mdc` 规范的完整落盘文本
 * @throws {Error} 本函数不主动抛出异常
 */
export function formatCursorMdcRuleContent(
  managedContent: string,
  existingTargetContent?: string | null,
): string {
  const parsedManaged = cutYamlFrontmatter(managedContent);
  if (parsedManaged.frontmatter.length > 0) {
    return managedContent;
  }

  let frontmatter = DEFAULT_CURSOR_MDC_FRONTMATTER;
  if (typeof existingTargetContent === "string") {
    const parsedTarget = cutYamlFrontmatter(existingTargetContent);
    if (parsedTarget.frontmatter.length > 0) {
      frontmatter = parsedTarget.frontmatter;
    }
  }
  return `${frontmatter}${managedContent}`;
}

/**
 * 校验 Cursor `.mdc` 目标文件正文与 PromptHub 托管副本是否处于同步状态。
 *
 * @param managedContent - PromptHub 托管正文
 * @param targetContent - 磁盘上的 `.mdc` 目标文件内容
 * @returns 是否与期望落盘内容一致
 * @throws {Error} 本函数不主动抛出异常
 */
export function areCursorMdcContentsSynced(
  managedContent: string,
  targetContent: string,
): boolean {
  const expected = formatCursorMdcRuleContent(managedContent, targetContent);
  return normalizeLineEndings(targetContent) === normalizeLineEndings(expected);
}

/**
 * 校验单个路径节点不是符号链接且类型符合预期（不存在则放行）。
 *
 * @param targetPath - 待校验绝对路径
 * @param expectedKind - 期望节点类型（`"file"` 或 `"directory"`）
 * @throws {Error} 节点为符号链接或类型不符时抛出 fail-closed 异常
 */
function assertPathSegmentNotSymlink(
  targetPath: string,
  expectedKind: "file" | "directory",
): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return;
    }
    throw error;
  }

  if (stat.isSymbolicLink()) {
    throw new Error(
      "Refusing to access Cursor rule path through a symbolic link",
    );
  }
  if (expectedKind === "file" && !stat.isFile()) {
    throw new Error("Cursor rule target path must be a regular file");
  }
  if (expectedKind === "directory" && !stat.isDirectory()) {
    throw new Error("Cursor rule parent path must be a regular directory");
  }
}

/**
 * 严格校验 Cursor `.mdc` 规则目标路径及其归属目录（`prompthub.mdc`、`rules/` 及 `.cursor/`）均无符号链接，
 * 避免跨符号链接误写或越界读取用户文件，同时兼容 macOS `/var` 等系统根目录软链。
 *
 * @param targetPath - Cursor `.mdc` 目标文件绝对路径
 * @throws {Error} 当目标文件或其归属目录包含符号链接或非常规类型时抛出异常
 */
export function assertCursorMdcPathNotSymlink(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  const rulesDir = path.dirname(resolved);
  const cursorDir = path.dirname(rulesDir);

  if (path.basename(rulesDir).toLowerCase() === CURSOR_RULES_DIR_NAME) {
    assertPathSegmentNotSymlink(cursorDir, "directory");
  }
  assertPathSegmentNotSymlink(rulesDir, "directory");
  assertPathSegmentNotSymlink(resolved, "file");
}

/**
 * 只读读取 Cursor `.mdc` 目标文件，遇符号链接、非常规文件或非法 UTF-8 字节时返回 `invalid: true`（fail-closed）。
 *
 * @param targetPath - 目标 `.mdc` 文件绝对路径
 * @returns 包含存在性、内容与非法标记的只读结果
 * @throws {Error} 本函数不主动抛出异常
 */
export function readCursorMdcRuleTarget(
  targetPath: string,
): CursorMdcRuleReadResult {
  try {
    assertCursorMdcPathNotSymlink(targetPath);
  } catch {
    return { exists: true, content: null, invalid: true };
  }

  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(targetPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return { exists: false, content: null, invalid: false };
    }
    return { exists: true, content: null, invalid: true };
  }

  try {
    const content = STRICT_UTF8_DECODER.decode(bytes);
    return { exists: true, content, invalid: false };
  } catch {
    return { exists: true, content: null, invalid: true };
  }
}

/**
 * 原子写入 Cursor `.mdc` 规则目标文件：
 * 1. 写入前后严格校验目标与归属目录无符号链接；
 * 2. 自动补齐或保留有效 YAML frontmatter，绝不重复嵌套；
 * 3. 通过进程唯一临时文件原子重命名替换，绝不影响同目录其他用户 `.mdc` 文件。
 *
 * @param targetPath - 目标 `.mdc` 文件绝对路径
 * @param managedContent - PromptHub 托管正文
 * @returns 写入完成 Promise
 * @throws {Error} 遇到符号链接、损坏目标文件或落盘失败时抛出异常
 */
export async function writeCursorMdcRuleTarget(
  targetPath: string,
  managedContent: string,
): Promise<void> {
  assertCursorMdcPathNotSymlink(targetPath);

  const existing = readCursorMdcRuleTarget(targetPath);
  if (existing.invalid) {
    throw new Error(
      `Refusing to overwrite unsafe or invalid Cursor rule file: ${targetPath}`,
    );
  }

  const finalContent = formatCursorMdcRuleContent(
    managedContent,
    existing.content,
  );

  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  assertCursorMdcPathNotSymlink(targetPath);

  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tempPath, finalContent, {
      encoding: "utf8",
      flag: "wx",
      mode: PRIVATE_FILE_MODE,
    });
    assertCursorMdcPathNotSymlink(targetPath);
    await fsp.rename(tempPath, targetPath);
  } finally {
    await fsp.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * 以排他方式向缺失目标部署 Cursor `.mdc` 规则（自动补齐 frontmatter，带符号链接 fail-closed 校验）。
 * 若部署瞬间目标已出现（`EEXIST`），不覆盖现有文件以交由外层转入冲突对比。
 *
 * @param targetPath - 目标 `.mdc` 文件绝对路径
 * @param managedContent - PromptHub 托管正文
 * @returns 部署完成 Promise
 * @throws {Error} 遇到符号链接或其他文件系统错误时抛出异常
 */
export async function deployCursorMdcRuleTarget(
  targetPath: string,
  managedContent: string,
): Promise<void> {
  assertCursorMdcPathNotSymlink(targetPath);
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  assertCursorMdcPathNotSymlink(targetPath);

  const finalContent = formatCursorMdcRuleContent(managedContent);
  try {
    await fsp.writeFile(targetPath, finalContent, {
      encoding: "utf8",
      flag: "wx",
      mode: PRIVATE_FILE_MODE,
    });
  } catch (error) {
    if (!isAlreadyExistsError(error)) {
      throw error;
    }
  }
}
