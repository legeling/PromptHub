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
const LF_LINE_ENDING = "\n";
const CRLF_LINE_ENDING = "\r\n";
const UTF8_BOM = "\uFEFF";
const YAML_COMMENT_PREFIX = "#";
const PRIVATE_FILE_MODE = 0o600;
const YAML_UNQUOTED_MAPPING_KEY_PATTERN =
  /^[ \t]*[A-Za-z_][A-Za-z0-9_.-]*[ \t]*:(?:[ \t].*|[ \t]*)$/u;
const YAML_DOUBLE_QUOTED_MAPPING_KEY_PATTERN =
  /^[ \t]*"(?:[^"\\]|\\.)+"[ \t]*:(?:[ \t].*|[ \t]*)$/u;
const YAML_SINGLE_QUOTED_MAPPING_KEY_PATTERN =
  /^[ \t]*'(?:[^']|'')+'[ \t]*:(?:[ \t].*|[ \t]*)$/u;
const YAML_SEQUENCE_ITEM_PATTERN = /^[ \t]*-[ \t]+.+$/u;
const YAML_INDENTED_CONTINUATION_PATTERN = /^(?:  +|\t).+$/u;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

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
 * 规范化换行符为 LF 并去除可选 UTF-8 BOM（仅用于内容比对与 frontmatter 解析，不直接写盘）。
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
  return normalized.replace(/\r\n/gu, LF_LINE_ENDING);
}

/**
 * 提取文本前导 UTF-8 BOM 与行尾风格，用于在补齐 frontmatter 后将 BOM 保持在绝对偏移 0 并保留原始换行符。
 *
 * @param value - 原始文本
 * @returns 是否含前导 BOM、剥离 BOM 后的正文与检测到的行尾字符串
 * @throws {Error} 本函数不主动抛出异常
 */
function extractBomAndLineEnding(value: string): {
  hasBom: boolean;
  bodyWithoutBom: string;
  lineEnding: string;
} {
  let hasBom = false;
  let bodyWithoutBom = value;
  if (bodyWithoutBom.startsWith(UTF8_BOM)) {
    hasBom = true;
    bodyWithoutBom = bodyWithoutBom.slice(UTF8_BOM.length);
  }

  let lineEnding = LF_LINE_ENDING;
  if (bodyWithoutBom.includes(CRLF_LINE_ENDING)) {
    lineEnding = CRLF_LINE_ENDING;
  }

  return { hasBom, bodyWithoutBom, lineEnding };
}

/**
 * 将已按 LF 规范化的完整文本按原始行尾与前导 BOM 还原，确保 BOM 始终位于偏移 0 且不混入正文中间。
 *
 * @param normalizedText - 已按 LF 规范化且无 BOM 的文本
 * @param hasBom - 是否需要恢复前导 UTF-8 BOM
 * @param lineEnding - 目标行尾（LF 或 CRLF）
 * @returns 恢复行尾与 BOM 后的最终落盘文本
 * @throws {Error} 本函数不主动抛出异常
 */
function applyBomAndLineEnding(
  normalizedText: string,
  hasBom: boolean,
  lineEnding: string,
): string {
  let formatted = normalizedText;
  if (lineEnding === CRLF_LINE_ENDING) {
    formatted = formatted.replace(/\n/gu, CRLF_LINE_ENDING);
  }
  if (hasBom) {
    return `${UTF8_BOM}${formatted}`;
  }
  return formatted;
}

/**
 * 判断单行文本是否为合法的 YAML 映射键值对（支持无引号键、双引号键及单引号键）。
 *
 * @param line - 待校验的单行文本
 * @returns 是否匹配合法 YAML 键值对语法
 * @throws {Error} 本函数不主动抛出异常
 */
function isYamlMappingKeyLine(line: string): boolean {
  if (YAML_UNQUOTED_MAPPING_KEY_PATTERN.test(line)) {
    return true;
  }
  if (YAML_DOUBLE_QUOTED_MAPPING_KEY_PATTERN.test(line)) {
    return true;
  }
  return YAML_SINGLE_QUOTED_MAPPING_KEY_PATTERN.test(line);
}

/**
 * 严格校验 `---` 首尾包裹的内部块是否为合法 YAML frontmatter：
 * - 块内必须包含至少一条合法键值对（支持无引号、`"` 双引号与 `'` 单引号 YAML 键，拒绝空块或纯注释块）；
 * - 每条非空非注释行必须是合法 YAML 键值对，或在已有键值对后的序列项/缩进续行；
 * - 防止以普通 Markdown 水平线 `---` 开头的规则文档被误判为已含 frontmatter。
 *
 * @param rawBlock - 首尾 `---` 之间的内部文本（LF 规范化）
 * @returns 是否为合法 YAML frontmatter 块
 * @throws {Error} 本函数不主动抛出异常
 */
function isValidYamlFrontmatterBlock(rawBlock: string): boolean {
  const lines = rawBlock.split(LF_LINE_ENDING);
  let hasMappingKey = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (trimmed.startsWith(YAML_COMMENT_PREFIX)) {
      continue;
    }
    if (isYamlMappingKeyLine(line)) {
      hasMappingKey = true;
      continue;
    }
    if (
      hasMappingKey &&
      (YAML_SEQUENCE_ITEM_PATTERN.test(line) ||
        YAML_INDENTED_CONTINUATION_PATTERN.test(line))
    ) {
      continue;
    }
    return false;
  }

  return hasMappingKey;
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
 * 切分文本头部的有效 YAML frontmatter 与正文（保留闭合 `---\n`；未闭合、空块、普通 Markdown 水平线或非 YAML 键值对块均返回空 frontmatter 与完整正文）。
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
  if (rest.startsWith(FRONTMATTER_OPENING) || rest === FRONTMATTER_DELIMITER) {
    return { frontmatter: "", body: normalized };
  }

  const closingIndex = rest.indexOf(FRONTMATTER_CLOSING);
  if (closingIndex >= 0) {
    const innerBlock = rest.slice(0, closingIndex);
    if (!isValidYamlFrontmatterBlock(innerBlock)) {
      return { frontmatter: "", body: normalized };
    }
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
    const innerBlock = rest.slice(
      0,
      rest.length - FRONTMATTER_TRAILING_CLOSING.length,
    );
    if (!isValidYamlFrontmatterBlock(innerBlock)) {
      return { frontmatter: "", body: normalized };
    }
    return {
      frontmatter: `${normalized}${LF_LINE_ENDING}`,
      body: "",
    };
  }

  return { frontmatter: "", body: normalized };
}

/**
 * 为 Cursor `.mdc` 规则目标生成确定性的最终落盘文本：
 * - 若托管内容已包含有效 YAML frontmatter，原样保留（包含偏移 0 的 BOM 与原行尾），绝不重复嵌套；
 * - 若托管内容不含有效 YAML frontmatter，自动补齐标准 `DEFAULT_CURSOR_MDC_FRONTMATTER`，
 *   并将前导 UTF-8 BOM 置于绝对偏移 0、完整保留原始 CRLF/LF 行尾风格；
 * - 不静默复用磁盘上未入库的自定义 frontmatter，确保托管副本、同步状态与跨机备份完全一致。
 *
 * @param managedContent - PromptHub 托管规则正文
 * @returns 符合 Cursor `.mdc` 规范的完整落盘文本
 * @throws {Error} 本函数不主动抛出异常
 */
export function formatCursorMdcRuleContent(managedContent: string): string {
  const parsedManaged = cutYamlFrontmatter(managedContent);
  if (parsedManaged.frontmatter.length > 0) {
    return managedContent;
  }

  const { hasBom, bodyWithoutBom, lineEnding } =
    extractBomAndLineEnding(managedContent);
  const normalizedBody = bodyWithoutBom.replace(/\r\n/gu, LF_LINE_ENDING);
  const combined = `${DEFAULT_CURSOR_MDC_FRONTMATTER}${normalizedBody}`;
  return applyBomAndLineEnding(combined, hasBom, lineEnding);
}

/**
 * 校验 Cursor `.mdc` 磁盘目标文件与 PromptHub 托管副本预期落盘全文是否完全同步。
 * 若磁盘文件在外部被修改为非默认自定义 frontmatter（例如 `alwaysApply: false` 或自定义 `globs`）而托管副本仍为纯正文，
 * 将明确判定为不同步（`false`），避免自定义作用域未入库而在恢复部署后静默扩大为 `alwaysApply: true`。
 *
 * @param managedContent - PromptHub 托管正文
 * @param targetContent - 磁盘上的 `.mdc` 目标文件内容
 * @returns 规范化后是否与预期完整落盘内容一致
 * @throws {Error} 本函数不主动抛出异常
 */
export function areCursorMdcContentsSynced(
  managedContent: string,
  targetContent: string,
): boolean {
  const expected = formatCursorMdcRuleContent(managedContent);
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

  const finalContent = formatCursorMdcRuleContent(managedContent);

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
