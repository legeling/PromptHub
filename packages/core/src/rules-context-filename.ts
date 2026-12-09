import fs from "node:fs";
import path from "node:path";

import { parseMcpJsonConfigContent } from "@prompthub/shared/utils/mcp-jsonc";

const MAX_SETTINGS_CONTEXT_FILE_BYTES = 1024 * 1024;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;

/**
 * 校验 `settings.json` 中 `context.fileName` 指定的全局规则文件名是否安全。
 * 仅允许单级常规文件名，严格拒绝空串、`.`/`..`、路径分隔符 `/` 或 `\`、盘符前缀 `:` 与控制字符。
 *
 * @param candidate - 待校验的文件名字符串
 * @returns 是否为安全的单级文件名
 * @throws {Error} 本函数不主动抛出异常
 */
export function isSafeContextRuleFileName(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") {
    return false;
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    return false;
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes(":") ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(trimmed)
  ) {
    return false;
  }
  return true;
}

/**
 * 判断未知值是否为普通 JSON 对象（非 `null`、非数组）。
 *
 * @param value - 待判定值
 * @returns 是否为普通键值对象
 * @throws {Error} 本函数不主动抛出异常
 */
function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 从已解析的 `settings.json` 对象中提取 `context.fileName` 指定的安全文件名。
 * 支持单个字符串或字符串数组（跳过空白串，取首个有效安全文件名；遇到非法路径或穿越项直接返回 `null`）。
 *
 * @param parsed - 已解析的 JSON/JSONC 对象
 * @returns 校验通过的文件名，无有效配置时返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function extractContextRuleFileName(parsed: unknown): string | null {
  if (!isPlainJsonObject(parsed)) {
    return null;
  }
  const context = parsed.context;
  if (!isPlainJsonObject(context)) {
    return null;
  }
  const rawFileName = context.fileName;
  if (typeof rawFileName === "string") {
    if (!isSafeContextRuleFileName(rawFileName)) {
      return null;
    }
    return rawFileName.trim();
  }
  if (!Array.isArray(rawFileName)) {
    return null;
  }
  for (const item of rawFileName) {
    if (typeof item !== "string") {
      return null;
    }
    const trimmed = item.trim();
    if (!trimmed) {
      continue;
    }
    if (!isSafeContextRuleFileName(trimmed)) {
      return null;
    }
    return trimmed;
  }
  return null;
}

/**
 * 安全读取指定 Agent 根目录下的设置文件（如 `settings.json`）中的 `context.fileName`，
 * 用于确定 Qoder / Qoder CN 全局规则文件名；若目录或设置文件不存在、为符号链接、体积超限、
 * JSON 损坏或字段含路径穿越/绝对路径，均安全回退为 `defaultFileName` 且不抛异常。
 *
 * @param rootDir - Agent 根目录绝对路径
 * @param settingsRelativePath - 设置文件相对路径（如 `settings.json`）
 * @param defaultFileName - 默认全局规则文件名（如 `AGENTS.md`）
 * @returns 解析并校验后的安全全局规则文件名
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveSettingsContextRuleFileName(
  rootDir: string,
  settingsRelativePath: string,
  defaultFileName: string,
): string {
  const rootStat = fs.lstatSync(rootDir, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return defaultFileName;
  }

  const relativeSegments = settingsRelativePath
    .trim()
    .split(/[\\/]+/)
    .filter(Boolean);
  if (relativeSegments.length === 0) {
    return defaultFileName;
  }

  let cursor = rootDir;
  for (let index = 0; index < relativeSegments.length; index += 1) {
    const segment = relativeSegments[index];
    if (segment === "." || segment === "..") {
      return defaultFileName;
    }
    cursor = path.join(cursor, segment);
    const nodeStat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!nodeStat || nodeStat.isSymbolicLink()) {
      return defaultFileName;
    }
    const isLastSegment = index === relativeSegments.length - 1;
    if (isLastSegment) {
      if (
        !nodeStat.isFile() ||
        nodeStat.size > MAX_SETTINGS_CONTEXT_FILE_BYTES
      ) {
        return defaultFileName;
      }
    } else if (!nodeStat.isDirectory()) {
      return defaultFileName;
    }
  }

  let parsed: unknown;
  try {
    const raw = fs.readFileSync(cursor, "utf8");
    parsed = parseMcpJsonConfigContent(raw);
  } catch {
    return defaultFileName;
  }

  const resolvedFileName = extractContextRuleFileName(parsed);
  if (!resolvedFileName) {
    return defaultFileName;
  }
  return resolvedFileName;
}
