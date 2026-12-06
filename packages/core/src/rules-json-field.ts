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

export interface JsonFieldRuleReadResult {
  exists: boolean;
  content: string | null;
  invalid: boolean;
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
 * 从目标 JSON/JSONC 配置文件读取指定字段路径的指令文本。
 * 若文件损坏、根节点非对象或目标字段不是字符串，返回 `invalid: true` 触发 fail-closed，绝不覆盖未知数据。
 *
 * @param targetPath 目标 JSON 配置文件路径
 * @param fieldPath 点分字段路径（如 `personalization.customPrompt`）
 * @returns 包含文件存在性、字段文本与合法性标记的结果对象
 * @throws 不抛出异常（IO 或语法异常归类为 `invalid: true`）
 */
export function readJsonFieldRuleTarget(
  targetPath: string,
  fieldPath: string,
): JsonFieldRuleReadResult {
  if (!fs.existsSync(targetPath)) {
    return { exists: false, content: null, invalid: false };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(targetPath, "utf8");
  } catch {
    return { exists: true, content: null, invalid: true };
  }
  if (raw.trim().length === 0) {
    return { exists: true, content: "", invalid: false };
  }
  const parseErrors: ParseError[] = [];
  const root = parseTree(raw, parseErrors, {
    disallowComments: false,
    allowTrailingComma: true,
  });
  if (!root || parseErrors.length > 0 || root.type !== "object") {
    return { exists: true, content: null, invalid: true };
  }
  const segments = parseFieldSegments(fieldPath);
  const node = findNodeAtLocation(root, segments);
  if (!node || node.type === "null") {
    return { exists: true, content: "", invalid: false };
  }
  if (node.type !== "string" || typeof node.value !== "string") {
    return { exists: true, content: null, invalid: true };
  }
  return { exists: true, content: node.value, invalid: false };
}

async function writeAtomicUtf8(targetPath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
    await fsp.rename(tempPath, targetPath);
  } finally {
    await fsp.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * 仅更新目标 JSON 配置文件中指定字段路径的指令文本，完整保留该文件其余键、顺序与格式。
 * 当正文为空白时移除该字段，并在父对象已无其他键时顺带清理空父对象；
 * 若原文件损坏、根节点非对象或原字段非字符串，则 fail-closed 抛错并拒绝覆写。
 *
 * @param targetPath 目标 JSON 配置文件路径
 * @param fieldPath 点分字段路径（如 `personalization.customPrompt`）
 * @param content 待写入的指令正文
 * @returns 写入完成 Promise
 * @throws {Error} 当现有文件不是合法 JSON 对象或目标字段非字符串，或写入失败时抛出
 */
export async function writeJsonFieldRuleTarget(
  targetPath: string,
  fieldPath: string,
  content: string,
): Promise<void> {
  const segments = parseFieldSegments(fieldPath);
  if (segments.length === 0) {
    throw new Error("JSON rule field path must not be empty");
  }

  let raw = "{}\n";
  if (fs.existsSync(targetPath)) {
    const existing = await fsp.readFile(targetPath, "utf8");
    if (existing.trim().length > 0) {
      const parseErrors: ParseError[] = [];
      const root = parseTree(existing, parseErrors, {
        disallowComments: false,
        allowTrailingComma: true,
      });
      if (!root || parseErrors.length > 0 || root.type !== "object") {
        throw new Error(
          `Refusing to overwrite non-JSON-object rule target: ${targetPath}`,
        );
      }
      const existingNode = findNodeAtLocation(root, segments);
      if (
        existingNode &&
        existingNode.type !== "null" &&
        existingNode.type !== "string"
      ) {
        throw new Error(
          `Refusing to overwrite non-string JSON rule field "${fieldPath}" in ${targetPath}`,
        );
      }
      raw = existing;
    }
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
  await writeAtomicUtf8(targetPath, nextRaw);
}
