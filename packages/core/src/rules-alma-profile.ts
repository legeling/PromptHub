import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { hasUnsafeEnvironmentRootSymlink } from "./platform-paths";

const ALMA_PLATFORM_ID = "alma";
const LF_LINE_ENDING = "\n";
const CRLF_LINE_ENDING = "\r\n";
const UTF8_BOM = "\uFEFF";
const PRIVATE_FILE_MODE = 0o600;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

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

interface ParsedManagedBlockSpan {
  kind: "none" | "valid" | "invalid";
  startOffset: number;
  endOffset: number;
  managedContent: string;
}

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
 * 提取文本前导 UTF-8 BOM 与行尾风格（LF 或 CRLF），用于写回时保持用户原有 BOM 偏移与行尾风格。
 *
 * @param value - 原始文本
 * @returns 是否含前导 BOM、剥离 BOM 后的 LF 正文与原始行尾
 * @throws {never} 本函数不主动抛出异常
 */
function extractBomAndNormalizeLf(value: string): {
  hasBom: boolean;
  normalized: string;
  lineEnding: string;
} {
  let hasBom = false;
  let withoutBom = value;
  if (withoutBom.startsWith(UTF8_BOM)) {
    hasBom = true;
    withoutBom = withoutBom.slice(UTF8_BOM.length);
  }
  let lineEnding = LF_LINE_ENDING;
  if (withoutBom.includes(CRLF_LINE_ENDING)) {
    lineEnding = CRLF_LINE_ENDING;
  }
  const normalized = withoutBom.replace(/\r\n/gu, LF_LINE_ENDING);
  return { hasBom, normalized, lineEnding };
}

/**
 * 将 LF 规范化文本还原为原始行尾与前导 BOM。
 *
 * @param normalizedText - 已规范化为 LF 且无 BOM 的文本
 * @param hasBom - 是否恢复前导 UTF-8 BOM
 * @param lineEnding - 目标行尾（LF 或 CRLF）
 * @returns 最终落盘文本
 * @throws {never} 本函数不主动抛出异常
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
 * 规范化托管规则正文用于幂等比对与写入（统一 LF、去前导 BOM 与末尾纯换行差异）。
 *
 * @param content - 托管规则正文
 * @returns 规范化后的正文
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeAlmaManagedRuleBody(content: string): string {
  const { normalized } = extractBomAndNormalizeLf(content);
  return normalized.replace(/\n+$/u, "");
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
 * 在 LF 规范化文本中定位唯一合法的 PromptHub 受管规则块边界；
 * 若开始/结束标记缺失任一侧、顺序颠倒、未独占整行或重复出现，一律 fail-closed 返回 `invalid`。
 *
 * @param normalized - 已规范化为 LF 的文件内容
 * @returns 受管块解析结果
 * @throws {never} 本函数不主动抛出异常
 */
function locateManagedBlockSpan(normalized: string): ParsedManagedBlockSpan {
  const startMatches: Array<{ start: number; afterLine: number }> = [];
  const endMatches: Array<{ start: number; afterLine: number }> = [];
  const lines = normalized.split(LF_LINE_ENDING);
  let cursor = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineEnd = cursor + line.length;
    let afterLine = lineEnd;
    if (index < lines.length - 1) {
      afterLine = lineEnd + LF_LINE_ENDING.length;
    }

    if (line === ALMA_MANAGED_RULE_BLOCK_START) {
      startMatches.push({ start: cursor, afterLine });
    } else if (line.includes(ALMA_MANAGED_RULE_BLOCK_START)) {
      return { kind: "invalid", startOffset: -1, endOffset: -1, managedContent: "" };
    }

    if (line === ALMA_MANAGED_RULE_BLOCK_END) {
      endMatches.push({ start: cursor, afterLine });
    } else if (line.includes(ALMA_MANAGED_RULE_BLOCK_END)) {
      return { kind: "invalid", startOffset: -1, endOffset: -1, managedContent: "" };
    }

    cursor = afterLine;
  }

  if (startMatches.length === 0 && endMatches.length === 0) {
    return { kind: "none", startOffset: -1, endOffset: -1, managedContent: "" };
  }
  if (startMatches.length !== 1 || endMatches.length !== 1) {
    return { kind: "invalid", startOffset: -1, endOffset: -1, managedContent: "" };
  }

  const startMarker = startMatches[0];
  const endMarker = endMatches[0];
  if (startMarker.afterLine > endMarker.start) {
    return { kind: "invalid", startOffset: -1, endOffset: -1, managedContent: "" };
  }

  const rawInner = normalized.slice(startMarker.afterLine, endMarker.start);
  const managedContent = rawInner.replace(/\n$/u, "");
  return {
    kind: "valid",
    startOffset: startMarker.start,
    endOffset: endMarker.afterLine,
    managedContent,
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

  const { normalized } = extractBomAndNormalizeLf(rawText);
  const span = locateManagedBlockSpan(normalized);
  if (span.kind === "invalid") {
    return {
      exists: true,
      content: null,
      invalid: true,
      hasManagedBlock: false,
    };
  }
  if (span.kind === "none") {
    return {
      exists: true,
      content: "",
      invalid: false,
      hasManagedBlock: false,
    };
  }
  return {
    exists: true,
    content: span.managedContent,
    invalid: false,
    hasManagedBlock: true,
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
 * - 文件顶部 YAML frontmatter 与用户自写 Profile 段落保持逐字节不动；
 * - 已有受管块时仅原地替换块内文本；若托管正文清空则干净移除受管块并还原用户原文件；
 * - 无受管块且托管正文非空时，在原文件末尾追加受管块（保留原 BOM 与行尾风格）。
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
  const renderedBlock = `${ALMA_MANAGED_RULE_BLOCK_START}\n${normalizedManaged}\n${ALMA_MANAGED_RULE_BLOCK_END}\n`;

  if (existingRawContent === null) {
    if (!hasManagedText) {
      return "";
    }
    return renderedBlock;
  }

  const { hasBom, normalized, lineEnding } =
    extractBomAndNormalizeLf(existingRawContent);
  const span = locateManagedBlockSpan(normalized);
  if (span.kind === "invalid") {
    throw new Error(
      "Alma USER.md contains malformed PromptHub managed block markers; refusing to modify file",
    );
  }

  if (span.kind === "valid") {
    const before = normalized.slice(0, span.startOffset);
    const after = normalized.slice(span.endOffset);
    if (!hasManagedText) {
      let cleanedBefore = before;
      if (after.length === 0 && cleanedBefore.endsWith("\n\n")) {
        cleanedBefore = cleanedBefore.slice(0, -1);
      }
      const restored = `${cleanedBefore}${after}`;
      return applyBomAndLineEnding(restored, hasBom, lineEnding);
    }
    const nextNormalized = `${before}${renderedBlock}${after}`;
    return applyBomAndLineEnding(nextNormalized, hasBom, lineEnding);
  }

  if (!hasManagedText) {
    return existingRawContent;
  }

  if (normalized.length === 0) {
    return applyBomAndLineEnding(renderedBlock, hasBom, lineEnding);
  }

  let prefix = normalized;
  if (!prefix.endsWith(LF_LINE_ENDING)) {
    prefix = `${prefix}${LF_LINE_ENDING}`;
  }
  const combined = `${prefix}${LF_LINE_ENDING}${renderedBlock}`;
  return applyBomAndLineEnding(combined, hasBom, lineEnding);
}

/**
 * 受保护地原子写入 Alma `USER.md`：
 * 1. 写入前后严格校验目标与全部祖先目录无符号链接；
 * 2. 若目标文件已存在，校验其可写权限（拒绝绕过 `0444` 只读位）、严格 UTF-8 与受管块完整性；
 * 3. 无损保留文件头部 YAML frontmatter 与用户 Profile 段落，仅更新受管块并通过临时文件原子替换。
 *
 * @param targetPath - `USER.md` 目标绝对路径
 * @param managedContent - PromptHub 托管正文
 * @returns 写入完成 Promise
 * @throws {Error} 遇软链、只读文件、非法 UTF-8、残缺标记或落盘失败时抛出异常
 */
export async function writeAlmaProfileRuleTarget(
  targetPath: string,
  managedContent: string,
): Promise<void> {
  const exists = assertAlmaProfilePathNotSymlink(targetPath);
  let existingRaw: string | null = null;
  let existingMode: number | null = null;

  if (exists) {
    const stat = fs.lstatSync(targetPath);
    existingMode = stat.mode & 0o777;
    try {
      fs.accessSync(targetPath, fs.constants.W_OK);
    } catch {
      throw new Error(
        `Refusing to overwrite read-only Alma USER.md: ${targetPath}`,
      );
    }
    let rawBytes: Buffer;
    try {
      rawBytes = fs.readFileSync(targetPath);
      existingRaw = STRICT_UTF8_DECODER.decode(rawBytes);
    } catch {
      throw new Error(
        `Alma USER.md contains invalid UTF-8 bytes or cannot be read: ${targetPath}`,
      );
    }
  }

  const finalContent = mergeAlmaProfileRuleContent(existingRaw, managedContent);

  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  assertAlmaProfilePathNotSymlink(targetPath);

  let writeMode = PRIVATE_FILE_MODE;
  if (existingMode !== null) {
    writeMode = existingMode;
  }

  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tempPath, finalContent, {
      encoding: "utf8",
      flag: "wx",
      mode: writeMode,
    });
    assertAlmaProfilePathNotSymlink(targetPath);
    await fsp.rename(tempPath, targetPath);
    if (existingMode !== null) {
      await fsp.chmod(targetPath, existingMode);
    }
  } catch (error) {
    try {
      await fsp.unlink(tempPath);
    } catch {
      // Ignore cleanup error when temporary file was already removed.
    }
    throw error;
  }
}

/**
 * 为 Alma `USER.md` 执行安全部署：
 * 即使磁盘上已存在用户原生 `USER.md`（含 YAML frontmatter 与个人 Profile），也会在完整保留原内容的前提下
 * 无损追加或更新 PromptHub 受管规则段，绝不覆写破坏 owner frontmatter。
 *
 * @param targetPath - `USER.md` 目标绝对路径
 * @param managedContent - PromptHub 托管正文
 * @returns 部署完成 Promise
 * @throws {Error} 遇软链、只读文件、非法 UTF-8 或残缺标记时抛出异常
 */
export async function deployAlmaProfileRuleTarget(
  targetPath: string,
  managedContent: string,
): Promise<void> {
  await writeAlmaProfileRuleTarget(targetPath, managedContent);
}
