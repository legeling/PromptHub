import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parseTree,
  type ParseError,
} from "jsonc-parser";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import { hasUnsafeEnvironmentRootSymlink } from "./platform-paths";

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * 校验 JSON 字段规则目标文件及其全部已存在祖先目录均无符号链接且节点类型合法（fail-closed）。
 *
 * @param targetPath - 目标 JSON 配置文件路径
 * @returns 目标常规文件存在时返回 `true`，不存在（`ENOENT`）时返回 `false`
 * @throws {Error} 命中符号链接或非常规节点时抛出异常
 */
export function assertJsonFieldTargetSafe(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const parentDir = path.dirname(resolved);
  if (hasUnsafeEnvironmentRootSymlink(parentDir)) {
    throw new Error(
      `Refusing to access JSON rule target through a symbolic link: ${resolved}`,
    );
  }
  try {
    const parentStat = fs.lstatSync(parentDir);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new Error(
        `JSON rule parent path must be a regular directory: ${parentDir}`,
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
        `Refusing to access JSON rule target through a symbolic link: ${resolved}`,
      );
    }
    if (!fileStat.isFile()) {
      throw new Error(`JSON rule target must be a regular file: ${resolved}`);
    }
    return true;
  } catch (error) {
    if (isNotFoundError(error)) {
      return false;
    }
    throw error;
  }
}

export interface JsonFieldRuleReadResult {
  exists: boolean;
  content: string | null;
  invalid: boolean;
}

/**
 * 以严格 UTF-8 解码原始字节流，遇非法字节序列直接抛出异常，杜绝静默替换 `U+FFFD`。
 *
 * @param bytes 原始文件字节
 * @returns 严格校验通过的 UTF-8 字符串
 * @throws {TypeError} 当字节流包含非法 UTF-8 序列时抛出
 */
function decodeStrictUtf8(bytes: Buffer): string {
  return STRICT_UTF8_DECODER.decode(bytes);
}

/**
 * 查询平台是否声明将全局指令写入 JSON 配置文件的某个字段（例如 WorkBuddy 的 `personalization.customPrompt`）。
 *
 * @param platformId 平台 ID
 * @returns 点分 JSON 字段路径；非 JSON 字段规则平台返回 `null`
 * @throws 不抛出异常
 */
export function getGlobalRuleJsonField(platformId: string): string | null {
  const platform = getPlatformById(platformId);
  if (!platform?.globalRuleJsonField) {
    return null;
  }
  const trimmed = platform.globalRuleJsonField.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed;
}

function parseFieldSegments(fieldPath: string): string[] {
  return fieldPath
    .split(".")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * 从严格 UTF-8 解码后的 JSON/JSONC 文本中只读解析指定字段路径的字符串值。
 * 若文本为空白、损坏、根节点非对象或目标字段存在但非字符串（含 `null`），返回 `invalid: true`。
 *
 * @param raw - 严格 UTF-8 原始 JSON/JSONC 文本
 * @param fieldPath - 点分字段路径（如 `personalization.customPrompt`）
 * @returns 字段值与合法性标记
 * @throws {never} 本函数不主动抛出异常
 */
export function parseJsonFieldRuleRawText(
  raw: string,
  fieldPath: string,
): { content: string | null; invalid: boolean } {
  if (raw.trim().length === 0) {
    return { content: null, invalid: true };
  }
  const parseErrors: ParseError[] = [];
  const root = parseTree(raw, parseErrors, {
    disallowComments: false,
    allowTrailingComma: true,
  });
  if (!root || parseErrors.length > 0 || root.type !== "object") {
    return { content: null, invalid: true };
  }
  const segments = parseFieldSegments(fieldPath);
  const node = findNodeAtLocation(root, segments);
  if (!node) {
    return { content: "", invalid: false };
  }
  if (node.type !== "string" || typeof node.value !== "string") {
    return { content: null, invalid: true };
  }
  return { content: node.value, invalid: false };
}

/**
 * 从目标 JSON/JSONC 配置文件读取指定字段路径的指令文本。
 * 若文件含非法 UTF-8 字节、空白非合法 JSON、损坏、根节点非对象，或目标字段存在但非字符串（含 `null`），
 * 均返回 `invalid: true` 触发 fail-closed，绝不覆盖未知数据。
 *
 * @param targetPath 目标 JSON 配置文件路径
 * @param fieldPath 点分字段路径（如 `personalization.customPrompt`）
 * @returns 包含文件存在性、字段文本与合法性标记的结果对象
 * @throws 不抛出异常（IO、编码或语法异常均归类为 `invalid: true`）
 */
export function readJsonFieldRuleTarget(
  targetPath: string,
  fieldPath: string,
): JsonFieldRuleReadResult {
  let exists: boolean;
  try {
    exists = assertJsonFieldTargetSafe(targetPath);
  } catch {
    return { exists: true, content: null, invalid: true };
  }
  if (!exists) {
    return { exists: false, content: null, invalid: false };
  }
  let raw: string;
  try {
    raw = decodeStrictUtf8(fs.readFileSync(targetPath));
  } catch {
    return { exists: true, content: null, invalid: true };
  }
  const parsed = parseJsonFieldRuleRawText(raw, fieldPath);
  return { exists: true, content: parsed.content, invalid: parsed.invalid };
}

/**
 * 在纯内存中将目标 JSON/JSONC 原文的指定字段更新为新正文，完整保留其余键、顺序与格式；
 * 当正文为空白时移除该字段并按需清理空父对象。若原文非法或目标字段非字符串则 fail-closed 抛错。
 *
 * @param existingRaw - 磁盘原文（文件不存在时传 `null`）
 * @param fieldPath - 点分字段路径
 * @param content - 待写入的指令正文
 * @param targetPathForError - 用于错误上下文的目标路径
 * @returns 合并后的最终 UTF-8 JSON 文本（带末尾换行）
 * @throws {Error} 当字段路径为空、原文损坏或目标字段非字符串时抛出异常
 */
export function renderJsonFieldRuleContent(
  existingRaw: string | null,
  fieldPath: string,
  content: string,
  targetPathForError = "<json-rule-target>",
): string {
  const segments = parseFieldSegments(fieldPath);
  if (segments.length === 0) {
    throw new Error("JSON rule field path must not be empty");
  }

  let raw = "{}\n";
  if (existingRaw !== null) {
    if (existingRaw.trim().length === 0) {
      throw new Error(
        `Refusing to overwrite empty or invalid JSON rule target: ${targetPathForError}`,
      );
    }
    const parseErrors: ParseError[] = [];
    const root = parseTree(existingRaw, parseErrors, {
      disallowComments: false,
      allowTrailingComma: true,
    });
    if (!root || parseErrors.length > 0 || root.type !== "object") {
      throw new Error(
        `Refusing to overwrite non-JSON-object rule target: ${targetPathForError}`,
      );
    }
    const existingNode = findNodeAtLocation(root, segments);
    if (
      existingNode &&
      (existingNode.type !== "string" || typeof existingNode.value !== "string")
    ) {
      throw new Error(
        `Refusing to overwrite non-string JSON rule field "${fieldPath}" in ${targetPathForError}`,
      );
    }
    raw = existingRaw;
  }

  const formattingOptions = {
    insertSpaces: true,
    tabSize: 2,
    eol: "\n",
  };
  const trimmedContent = content.trim();
  let nextRaw: string;

  if (trimmedContent.length > 0) {
    const edits = modify(raw, segments, trimmedContent, {
      formattingOptions,
    });
    nextRaw = applyEdits(raw, edits);
  } else {
    const removeEdits = modify(raw, segments, undefined, {
      formattingOptions,
    });
    nextRaw = applyEdits(raw, removeEdits);
    if (segments.length > 1) {
      const parentSegments = segments.slice(0, -1);
      const nextTree = parseTree(nextRaw, [], {
        disallowComments: false,
        allowTrailingComma: true,
      });
      let parentNode;
      if (nextTree) {
        parentNode = findNodeAtLocation(nextTree, parentSegments);
      }
      if (
        parentNode &&
        parentNode.type === "object" &&
        (!parentNode.children || parentNode.children.length === 0)
      ) {
        const pruneEdits = modify(nextRaw, parentSegments, undefined, {
          formattingOptions,
        });
        nextRaw = applyEdits(nextRaw, pruneEdits);
      }
    }
  }

  if (!nextRaw.endsWith("\n")) {
    nextRaw = `${nextRaw}\n`;
  }
  return nextRaw;
}

/**
 * 以进程唯一临时文件（`pid` + `randomUUID()`）原子写入 UTF-8 配置文件，避免并发写碰撞。
 *
 * @param targetPath 目标文件路径
 * @param content 完整 UTF-8 文本内容
 * @returns 写入完成 Promise
 * @throws {Error} 当创建目录、写临时文件或原子重命名失败时抛出
 */
async function writeAtomicUtf8(targetPath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fsp.writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
    await fsp.rename(tempPath, targetPath);
  } finally {
    await fsp.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * 仅更新目标 JSON 配置文件中指定字段路径的指令文本，完整保留该文件其余键、顺序与格式。
 * 文件不存在时正常创建；若已有文件包含非法 UTF-8 字节、为空白非合法 JSON、损坏、根节点非对象，
 * 或已有目标字段为非字符串（含 `null`/数字/对象），则 fail-closed 抛错并拒绝覆写。
 * 当正文为空白时移除该字段，并在父对象已无其他键时顺带清理空父对象。
 *
 * @param targetPath 目标 JSON 配置文件路径
 * @param fieldPath 点分字段路径（如 `personalization.customPrompt`）
 * @param content 待写入的指令正文
 * @returns 写入完成 Promise
 * @throws {Error} 当现有文件编码非法、非合法 JSON 对象、目标字段非字符串或写入失败时抛出
 */
export async function writeJsonFieldRuleTarget(
  targetPath: string,
  fieldPath: string,
  content: string,
): Promise<void> {
  let existingRaw: string | null = null;
  const exists = assertJsonFieldTargetSafe(targetPath);
  if (exists) {
    const existingBytes = await fsp.readFile(targetPath);
    existingRaw = decodeStrictUtf8(existingBytes);
  }
  const nextRaw = renderJsonFieldRuleContent(
    existingRaw,
    fieldPath,
    content,
    targetPath,
  );
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  assertJsonFieldTargetSafe(targetPath);
  await writeAtomicUtf8(targetPath, nextRaw);
}
