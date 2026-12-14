import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { hasUnsafeEnvironmentRootSymlink } from "./platform-paths";

const ALMA_PLATFORM_ID = "alma";
const LF_LINE_ENDING = "\n";
const CRLF_LINE_ENDING = "\r\n";
const CR_CHAR = "\r";
const UTF8_BOM = "\uFEFF";
const PRIVATE_FILE_MODE = 0o600;
const PERMISSION_BITS_MASK = 0o777;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

const almaProfileWriteLocks = new Map<string, Promise<void>>();

/** PromptHub 在 Alma `USER.md` 末尾维护的受管规则开始标记。 */
export const ALMA_MANAGED_RULE_BLOCK_START =
  "<!-- prompthub:managed-rules:start -->";

/** PromptHub 在 Alma `USER.md` 末尾维护的受管规则结束标记。 */
export const ALMA_MANAGED_RULE_BLOCK_END =
  "<!-- prompthub:managed-rules:end -->";

/** Alma `USER.md` Profile 目标文件只读解析结果。 */
export interface AlmaProfileRuleReadResult {
  exists: boolean;
  content: string | null;
  invalid: boolean;
  hasManagedBlock: boolean;
}

/** Alma `USER.md` 写入控制选项（用于并发冲突测试注入同步点）。 */
export interface AlmaProfileWriteOptions {
  onBeforeCommit?: () => Promise<void> | void;
}

interface ParsedManagedBlockSpan {
  kind: "none" | "valid" | "invalid";
  startOffset: number;
  endOffset: number;
  managedContent: string;
  markerLineEnding: string | null;
}

type AlmaFileSnapshot =
  | {
      exists: false;
    }
  | {
      exists: true;
      sha256: string;
      size: number;
      ino: number;
      mode: number;
      rawText: string;
    };

/**
 * 判断错误对象是否为文件系统缺失错误（`ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 是否为 `ENOENT`
 * @throws {never} 本函数不主动抛出异常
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
 * 计算原始字节缓冲区的 SHA-256 十六进制摘要，用于并发写入前检测磁盘内容漂移。
 *
 * @param bytes - 文件原始字节
 * @returns SHA-256 十六进制字符串
 * @throws {never} 本函数不主动抛出异常
 */
function computeSha256Hex(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * 规范化托管规则正文用于幂等比对与写入（统一 LF、去前导 BOM 与末尾纯换行差异）。
 *
 * @param content - 托管规则正文
 * @returns 规范化后的正文
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeAlmaManagedRuleBody(content: string): string {
  let withoutBom = content;
  if (withoutBom.startsWith(UTF8_BOM)) {
    withoutBom = withoutBom.slice(UTF8_BOM.length);
  }
  const normalizedLf = withoutBom.replace(/\r\n/gu, LF_LINE_ENDING);
  return normalizedLf.replace(/\n+$/u, "");
}

/**
 * 判断规则元数据是否指向 Alma 全局 Profile 规则文件（`~/.config/alma/USER.md`）。
 *
 * @param meta - 规则元数据
 * @returns 需要应用 Alma `USER.md` Profile 保护策略时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isAlmaProfileRuleTarget(meta: {
  platformId: string;
  scope: "global" | "project";
}): boolean {
  return meta.platformId === ALMA_PLATFORM_ID && meta.scope === "global";
}

/**
 * 检测用于新建/更新 PromptHub 受管规则块的行尾风格（仅作用于受管块及紧邻的 1 个分隔换行，
 * 绝不改写未触碰的用户 Profile 前缀或后缀的原始换行符）。
 *
 * @param rawText - 磁盘原始文件内容
 * @param markerLineEnding - 现有受管块标记行使用的行尾风格（如存在）
 * @returns 受管块行尾风格（LF 或 CRLF）
 * @throws {never} 本函数不主动抛出异常
 */
function detectManagedBlockLineEnding(
  rawText: string,
  markerLineEnding: string | null,
): string {
  if (
    markerLineEnding === CRLF_LINE_ENDING ||
    markerLineEnding === LF_LINE_ENDING
  ) {
    return markerLineEnding;
  }
  if (rawText.includes(CRLF_LINE_ENDING)) {
    return CRLF_LINE_ENDING;
  }
  return LF_LINE_ENDING;
}

/**
 * 使用指定行尾风格渲染 PromptHub 受管规则块。
 *
 * @param normalizedManaged - 已规范化为 LF 的受管规则正文
 * @param lineEnding - 受管块行尾风格
 * @returns 渲染后的受管规则块文本
 * @throws {never} 本函数不主动抛出异常
 */
function renderManagedBlock(
  normalizedManaged: string,
  lineEnding: string,
): string {
  let formattedBody = normalizedManaged;
  if (lineEnding === CRLF_LINE_ENDING) {
    formattedBody = normalizedManaged.replace(/\n/gu, CRLF_LINE_ENDING);
  }
  return `${ALMA_MANAGED_RULE_BLOCK_START}${lineEnding}${formattedBody}${lineEnding}${ALMA_MANAGED_RULE_BLOCK_END}${lineEnding}`;
}

/**
 * 精确剥离字符串末尾单个换行符（优先匹配 CRLF，再匹配 LF），绝不触碰更早的字节。
 *
 * @param value - 原始字符串
 * @returns 剥离单个末尾换行后的字符串
 * @throws {never} 本函数不主动抛出异常
 */
function stripOneTrailingLineBreak(value: string): string {
  if (value.endsWith(CRLF_LINE_ENDING)) {
    return value.slice(0, value.length - CRLF_LINE_ENDING.length);
  }
  if (value.endsWith(LF_LINE_ENDING)) {
    return value.slice(0, value.length - LF_LINE_ENDING.length);
  }
  return value;
}

/**
 * 判断字符串末尾是否连续存在两个换行符（兼容 LF/CRLF 任意混合）。
 *
 * @param value - 原始字符串
 * @returns 末尾至少有两个连续换行时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function hasTwoTrailingLineBreaks(value: string): boolean {
  const afterFirst = stripOneTrailingLineBreak(value);
  if (afterFirst.length === value.length) {
    return false;
  }
  const afterSecond = stripOneTrailingLineBreak(afterFirst);
  return afterSecond.length < afterFirst.length;
}

/**
 * 直接在原始字符串切片上定位唯一合法的 PromptHub 受管规则块边界，
 * 不对全文做换行或 BOM 改写，从而完整保留混合 LF/CRLF 与前导 UTF-8 BOM 的精确偏移；
 * 若开始/结束标记缺失任一侧、顺序颠倒、未独占整行或重复出现，一律 fail-closed 返回 `invalid`。
 *
 * @param rawText - 原始文件内容（未做换行标准化，可含前导 UTF-8 BOM）
 * @returns 受管块在原始字符串中的精确偏移与解析结果
 * @throws {never} 本函数不主动抛出异常
 */
function locateManagedBlockSpan(rawText: string): ParsedManagedBlockSpan {
  const startMatches: Array<{
    start: number;
    afterLine: number;
    lineBreak: string;
  }> = [];
  const endMatches: Array<{
    start: number;
    afterLine: number;
    lineBreak: string;
  }> = [];

  let cursor = 0;
  let lineIndex = 0;
  const totalLength = rawText.length;

  while (cursor <= totalLength) {
    if (cursor === totalLength && lineIndex > 0) {
      break;
    }

    const lfIndex = rawText.indexOf(LF_LINE_ENDING, cursor);
    let contentEnd: number;
    let afterLine: number;
    let lineBreak: string;

    if (lfIndex === -1) {
      contentEnd = totalLength;
      afterLine = totalLength;
      lineBreak = "";
    } else if (lfIndex > cursor && rawText[lfIndex - 1] === CR_CHAR) {
      contentEnd = lfIndex - 1;
      afterLine = lfIndex + LF_LINE_ENDING.length;
      lineBreak = CRLF_LINE_ENDING;
    } else {
      contentEnd = lfIndex;
      afterLine = lfIndex + LF_LINE_ENDING.length;
      lineBreak = LF_LINE_ENDING;
    }

    let markerLineStart = cursor;
    let comparableLine = rawText.slice(cursor, contentEnd);
    if (lineIndex === 0 && comparableLine.startsWith(UTF8_BOM)) {
      markerLineStart = cursor + UTF8_BOM.length;
      comparableLine = comparableLine.slice(UTF8_BOM.length);
    }

    if (comparableLine === ALMA_MANAGED_RULE_BLOCK_START) {
      startMatches.push({ start: markerLineStart, afterLine, lineBreak });
    } else if (comparableLine.includes(ALMA_MANAGED_RULE_BLOCK_START)) {
      return {
        kind: "invalid",
        startOffset: -1,
        endOffset: -1,
        managedContent: "",
        markerLineEnding: null,
      };
    }

    if (comparableLine === ALMA_MANAGED_RULE_BLOCK_END) {
      endMatches.push({ start: markerLineStart, afterLine, lineBreak });
    } else if (comparableLine.includes(ALMA_MANAGED_RULE_BLOCK_END)) {
      return {
        kind: "invalid",
        startOffset: -1,
        endOffset: -1,
        managedContent: "",
        markerLineEnding: null,
      };
    }

    lineIndex += 1;
    if (lfIndex === -1) {
      break;
    }
    cursor = afterLine;
  }

  if (startMatches.length === 0 && endMatches.length === 0) {
    return {
      kind: "none",
      startOffset: -1,
      endOffset: -1,
      managedContent: "",
      markerLineEnding: null,
    };
  }
  if (startMatches.length !== 1 || endMatches.length !== 1) {
    return {
      kind: "invalid",
      startOffset: -1,
      endOffset: -1,
      managedContent: "",
      markerLineEnding: null,
    };
  }

  const startMarker = startMatches[0];
  const endMarker = endMatches[0];
  if (startMarker.afterLine > endMarker.start) {
    return {
      kind: "invalid",
      startOffset: -1,
      endOffset: -1,
      managedContent: "",
      markerLineEnding: null,
    };
  }

  const rawInner = rawText.slice(startMarker.afterLine, endMarker.start);
  const managedContent = rawInner
    .replace(/\r\n/gu, LF_LINE_ENDING)
    .replace(/\n$/u, "");
  let markerLineEnding: string | null = null;
  if (
    startMarker.lineBreak === CRLF_LINE_ENDING ||
    startMarker.lineBreak === LF_LINE_ENDING
  ) {
    markerLineEnding = startMarker.lineBreak;
  }

  return {
    kind: "valid",
    startOffset: startMarker.start,
    endOffset: endMarker.afterLine,
    managedContent,
    markerLineEnding,
  };
}

/**
 * 严格校验 Alma `USER.md` 目标文件及其全部已存在祖先目录均无符号链接且节点类型合法。
 *
 * @param targetPath - 目标 `USER.md` 绝对路径
 * @returns 目标文件存在时返回 `true`，不存在（`ENOENT`）时返回 `false`
 * @throws {Error} 路径命中符号链接或非常规节点时抛出 fail-closed 异常
 */
export function assertAlmaProfilePathNotSymlink(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const parentDir = path.dirname(resolved);
  if (hasUnsafeEnvironmentRootSymlink(parentDir)) {
    throw new Error(
      `Refusing to access Alma USER.md through a symbolic link: ${resolved}`,
    );
  }
  try {
    const parentStat = fs.lstatSync(parentDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new Error(
        `Alma USER.md parent path must be a regular directory: ${parentDir}`,
      );
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      throw error;
    }
  }

  try {
    const fileStat = fs.lstatSync(resolved);
    if (fileStat.isSymbolicLink()) {
      throw new Error(
        `Refusing to access Alma USER.md through a symbolic link: ${resolved}`,
      );
    }
    if (!fileStat.isFile()) {
      throw new Error(`Alma USER.md path must be a regular file: ${resolved}`);
    }
    return true;
  } catch (error) {
    if (isNotFoundError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * 只读解析 Alma `USER.md` 中的 PromptHub 受管规则段：
 * - 绝不把文件头部的 YAML frontmatter（供 Alma Telegram/Discord Bot 读取 owner 身份）或用户自写 Profile 行拉入托管正文；
 * - 目标含软链、非法 UTF-8 字节或残缺受管标记时返回 `invalid: true`（fail-closed）；
 * - 若文件存在但尚未包含 PromptHub 受管块，返回 `{ exists: true, content: "", invalid: false, hasManagedBlock: false }`。
 *
 * @param targetPath - `USER.md` 目标绝对路径
 * @returns 只读解析结果
 * @throws {never} 本函数不主动抛出异常
 */
/**
 * 从严格 UTF-8 原始文本中纯只读解析 Alma `USER.md` 的受管规则段。
 *
 * @param rawText - 严格 UTF-8 解码后的 `USER.md` 原文
 * @returns 受管正文、非法标记与是否包含受管块
 * @throws {never} 本函数不主动抛出异常
 */
export function parseAlmaProfileRawText(rawText: string): {
  content: string | null;
  invalid: boolean;
  hasManagedBlock: boolean;
} {
  const span = locateManagedBlockSpan(rawText);
  if (span.kind === "invalid") {
    return {
      content: null,
      invalid: true,
      hasManagedBlock: false,
    };
  }
  if (span.kind === "none") {
    return {
      content: "",
      invalid: false,
      hasManagedBlock: false,
    };
  }
  return {
    content: span.managedContent,
    invalid: false,
    hasManagedBlock: true,
  };
}

export function readAlmaProfileRuleTarget(
  targetPath: string,
): AlmaProfileRuleReadResult {
  let exists: boolean;
  try {
    exists = assertAlmaProfilePathNotSymlink(targetPath);
  } catch {
    return {
      exists: true,
      content: null,
      invalid: true,
      hasManagedBlock: false,
    };
  }
  if (!exists) {
    return {
      exists: false,
      content: null,
      invalid: false,
      hasManagedBlock: false,
    };
  }

  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(targetPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return {
        exists: false,
        content: null,
        invalid: false,
        hasManagedBlock: false,
      };
    }
    return {
      exists: true,
      content: null,
      invalid: true,
      hasManagedBlock: false,
    };
  }

  let rawText: string;
  try {
    rawText = STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return {
      exists: true,
      content: null,
      invalid: true,
      hasManagedBlock: false,
    };
  }

  const parsed = parseAlmaProfileRawText(rawText);
  return {
    exists: true,
    content: parsed.content,
    invalid: parsed.invalid,
    hasManagedBlock: parsed.hasManagedBlock,
  };
}

/**
 * 校验托管规则正文与 Alma `USER.md` 磁盘目标文件是否已同步。
 *
 * @param managedContent - PromptHub 托管正文
 * @param readResult - 磁盘 `USER.md` 只读解析结果
 * @returns 是否处于已同步状态
 * @throws {never} 本函数不主动抛出异常
 */
export function areAlmaProfileContentsSynced(
  managedContent: string,
  readResult: AlmaProfileRuleReadResult,
): boolean {
  if (!readResult.exists || readResult.invalid || readResult.content === null) {
    return false;
  }
  const normalizedManaged = normalizeAlmaManagedRuleBody(managedContent);
  if (!readResult.hasManagedBlock) {
    return normalizedManaged.trim().length === 0;
  }
  return (
    normalizedManaged === normalizeAlmaManagedRuleBody(readResult.content)
  );
}

/**
 * 将 PromptHub 托管正文无损合入 Alma `USER.md`：
 * - 严格在原始字符串切片上操作，绝不改写未触碰的用户 Profile 前缀/后缀的 BOM 与任意混合 LF/CRLF 换行；
 * - 已有受管块时仅原地替换受管块；托管正文清空时精确剥离受管块与紧邻的单个分隔换行，
 *   确保「带 BOM + 混合 LF/CRLF」与「无尾换行」等原文件在写入并清空后逐字节一致；
 * - 无受管块且托管正文非空时，在非空原文件末尾前插 1 个受管块 EOL 并追加受管块。
 *
 * @param existingRawContent - 磁盘现有 `USER.md` 原文（不存在时传 `null`）
 * @param managedContent - PromptHub 托管规则正文
 * @returns 合并后的最终 `USER.md` 全文
 * @throws {Error} 当托管正文包含非法嵌套边界标记或原文件标记块损坏时抛出异常
 */
export function mergeAlmaProfileRuleContent(
  existingRawContent: string | null,
  managedContent: string,
): string {
  const normalizedManaged = normalizeAlmaManagedRuleBody(managedContent);
  if (
    normalizedManaged.includes(ALMA_MANAGED_RULE_BLOCK_START) ||
    normalizedManaged.includes(ALMA_MANAGED_RULE_BLOCK_END)
  ) {
    throw new Error(
      "Managed Alma rule content must not contain PromptHub block boundary markers",
    );
  }

  const hasManagedText = normalizedManaged.trim().length > 0;

  if (existingRawContent === null) {
    if (!hasManagedText) {
      return "";
    }
    return renderManagedBlock(normalizedManaged, LF_LINE_ENDING);
  }

  const span = locateManagedBlockSpan(existingRawContent);
  if (span.kind === "invalid") {
    throw new Error(
      "Alma USER.md contains malformed PromptHub managed block markers; refusing to modify file",
    );
  }

  const blockLineEnding = detectManagedBlockLineEnding(
    existingRawContent,
    span.markerLineEnding,
  );

  if (span.kind === "valid") {
    const before = existingRawContent.slice(0, span.startOffset);
    const after = existingRawContent.slice(span.endOffset);
    if (!hasManagedText) {
      let cleanedBefore = before;
      if (after.length === 0) {
        cleanedBefore = stripOneTrailingLineBreak(before);
      } else if (hasTwoTrailingLineBreaks(before)) {
        cleanedBefore = stripOneTrailingLineBreak(before);
      }
      return `${cleanedBefore}${after}`;
    }
    const renderedBlock = renderManagedBlock(
      normalizedManaged,
      blockLineEnding,
    );
    return `${before}${renderedBlock}${after}`;
  }

  if (!hasManagedText) {
    return existingRawContent;
  }

  const renderedBlock = renderManagedBlock(normalizedManaged, blockLineEnding);
  if (existingRawContent.length === 0 || existingRawContent === UTF8_BOM) {
    return `${existingRawContent}${renderedBlock}`;
  }

  return `${existingRawContent}${blockLineEnding}${renderedBlock}`;
}

/**
 * 同步采集 Alma `USER.md` 的读取前快照（存在性、权限位、inode、长度、SHA-256 与严格 UTF-8 原文），
 * 用于提交前 TOCTOU 并发漂移校验。
 *
 * @param resolvedPath - 目标 `USER.md` 绝对路径
 * @returns 文件只读快照
 * @throws {Error} 遇软链、只读文件或非法 UTF-8 字节时抛出 fail-closed 异常
 */
function captureAlmaFileSnapshot(resolvedPath: string): AlmaFileSnapshot {
  const exists = assertAlmaProfilePathNotSymlink(resolvedPath);
  if (!exists) {
    return { exists: false };
  }
  const stat = fs.lstatSync(resolvedPath);
  const mode = stat.mode & PERMISSION_BITS_MASK;
  try {
    fs.accessSync(resolvedPath, fs.constants.W_OK);
  } catch {
    throw new Error(
      `Refusing to overwrite read-only Alma USER.md: ${resolvedPath}`,
    );
  }
  let rawBytes: Buffer;
  let rawText: string;
  try {
    rawBytes = fs.readFileSync(resolvedPath);
    rawText = STRICT_UTF8_DECODER.decode(rawBytes);
  } catch {
    throw new Error(
      `Alma USER.md contains invalid UTF-8 bytes or cannot be read: ${resolvedPath}`,
    );
  }
  return {
    exists: true,
    sha256: computeSha256Hex(rawBytes),
    size: stat.size,
    ino: stat.ino,
    mode,
    rawText,
  };
}

/**
 * 在同步原子替换前校验磁盘上的 Alma `USER.md` 未发生并发修改（存在性、inode、字节长度与 SHA-256 一致），
 * 若发生外部并发改写则 fail-closed 拒写，绝不静默覆写用户新改动的 Profile。
 *
 * @param resolvedPath - 目标 `USER.md` 绝对路径
 * @param expected - 写入前采集的基线快照
 * @returns 校验通过时正常返回
 * @throws {Error} 检测到并发修改、权限收紧或软链替换时抛出异常
 */
function assertAlmaFileSnapshotUnchanged(
  resolvedPath: string,
  expected: AlmaFileSnapshot,
): void {
  const currentExists = assertAlmaProfilePathNotSymlink(resolvedPath);
  if (!expected.exists) {
    if (currentExists) {
      throw new Error(
        `Alma USER.md was modified concurrently during save; refusing to overwrite newer content: ${resolvedPath}`,
      );
    }
    return;
  }
  if (!currentExists) {
    throw new Error(
      `Alma USER.md was modified concurrently during save; refusing to overwrite newer content: ${resolvedPath}`,
    );
  }
  try {
    fs.accessSync(resolvedPath, fs.constants.W_OK);
  } catch {
    throw new Error(
      `Refusing to overwrite read-only Alma USER.md: ${resolvedPath}`,
    );
  }
  const currentStat = fs.lstatSync(resolvedPath);
  if (
    currentStat.ino !== expected.ino ||
    currentStat.size !== expected.size
  ) {
    throw new Error(
      `Alma USER.md was modified concurrently during save; refusing to overwrite newer content: ${resolvedPath}`,
    );
  }
  const currentBytes = fs.readFileSync(resolvedPath);
  if (computeSha256Hex(currentBytes) !== expected.sha256) {
    throw new Error(
      `Alma USER.md was modified concurrently during save; refusing to overwrite newer content: ${resolvedPath}`,
    );
  }
}

/**
 * 按目标路径串行化进程内对 Alma `USER.md` 的异步写入，防止同进程并发保存相互竞态。
 *
 * @param lockKey - 规范化后的目标文件绝对路径
 * @param task - 需在互斥锁内执行的异步写入函数
 * @returns 任务返回值
 * @throws {Error} 透传任务内部抛出的异常
 */
async function withAlmaProfileWriteLock<T>(
  lockKey: string,
  task: () => Promise<T>,
): Promise<T> {
  const previous = almaProfileWriteLocks.get(lockKey);
  let releaseCurrent: (() => void) | undefined;
  const current = new Promise<void>((resolve) => {
    releaseCurrent = resolve;
  });
  let chained: Promise<void>;
  if (previous) {
    chained = previous.then(() => current);
  } else {
    chained = current;
  }
  almaProfileWriteLocks.set(lockKey, chained);

  if (previous) {
    await previous;
  }
  try {
    return await task();
  } finally {
    if (releaseCurrent) {
      releaseCurrent();
    }
    if (almaProfileWriteLocks.get(lockKey) === chained) {
      almaProfileWriteLocks.delete(lockKey);
    }
  }
}

/**
 * 受保护地原子写入 Alma `USER.md`：
 * 1. 通过同路径互斥锁串行化进程内并发写入；
 * 2. 写入前采集严格 UTF-8 原文、权限位、inode 与 SHA-256 指纹，拒绝软链、只读 `0444` 与残缺标记；
 * 3. 在同步临界区内（校验与 `renameSync` 之间零 `await` 间隙）复验软链与 SHA-256 快照未漂移，
 *    遇外部并发改写 fail-closed 拒写并清理临时文件，绝不静默丢弃用户新修改的 Profile。
 *
 * @param targetPath - `USER.md` 目标绝对路径
 * @param managedContent - PromptHub 托管正文
 * @param options - 可选写入钩子（供并发测试注入确定性改写点）
 * @returns 写入完成 Promise
 * @throws {Error} 遇软链、只读文件、非法 UTF-8、残缺标记、并发修改或落盘失败时抛出异常
 */
export async function writeAlmaProfileRuleTarget(
  targetPath: string,
  managedContent: string,
  options?: AlmaProfileWriteOptions,
): Promise<void> {
  const resolvedPath = path.resolve(targetPath);
  await withAlmaProfileWriteLock(resolvedPath, async () => {
    const snapshot = captureAlmaFileSnapshot(resolvedPath);
    let existingRaw: string | null = null;
    let writeMode = PRIVATE_FILE_MODE;
    if (snapshot.exists) {
      existingRaw = snapshot.rawText;
      writeMode = snapshot.mode;
    }

    const finalContent = mergeAlmaProfileRuleContent(
      existingRaw,
      managedContent,
    );

    await fsp.mkdir(path.dirname(resolvedPath), { recursive: true });
    assertAlmaProfilePathNotSymlink(resolvedPath);

    const tempPath = `${resolvedPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await fsp.writeFile(tempPath, finalContent, {
        encoding: "utf8",
        flag: "wx",
        mode: writeMode,
      });
      if (options?.onBeforeCommit) {
        await options.onBeforeCommit();
      }
      assertAlmaFileSnapshotUnchanged(resolvedPath, snapshot);
      fs.renameSync(tempPath, resolvedPath);
      if (snapshot.exists) {
        fs.chmodSync(resolvedPath, snapshot.mode);
      }
    } catch (error) {
      try {
        await fsp.unlink(tempPath);
      } catch {
        // Ignore cleanup error when temporary file was already removed.
      }
      throw error;
    }
  });
}

/**
 * 为 Alma `USER.md` 执行安全部署：
 * 即使磁盘上已存在用户原生 `USER.md`（含 YAML frontmatter 与个人 Profile），也会在完整保留原内容的前提下
 * 无损追加或更新 PromptHub 受管规则段，绝不覆写破坏 owner frontmatter。
 *
 * @param targetPath - `USER.md` 目标绝对路径
 * @param managedContent - PromptHub 托管正文
 * @param options - 可选写入钩子
 * @returns 部署完成 Promise
 * @throws {Error} 遇软链、只读文件、非法 UTF-8、残缺标记或并发修改时抛出异常
 */
export async function deployAlmaProfileRuleTarget(
  targetPath: string,
  managedContent: string,
  options?: AlmaProfileWriteOptions,
): Promise<void> {
  await writeAlmaProfileRuleTarget(targetPath, managedContent, options);
}
