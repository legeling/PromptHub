import fs from "node:fs";
import path from "node:path";

import type { SkillPlatform } from "@prompthub/shared/constants/platforms";
import { parseMcpJsonConfigContent } from "@prompthub/shared/utils/mcp-jsonc";

const MAX_SETTINGS_CONTEXT_FILE_BYTES = 1024 * 1024;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const BLOCKED_CONFIG_EXTENSIONS = [
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
] as const;

/**
 * 安全调用 `fs.lstatSync`，遇到不存在、无访问权限（`EACCES`/`EPERM`）或其他文件系统错误时
 * 统一返回 `null`，避免单个无权目录拖垮整次规则扫描。
 *
 * @param targetPath - 待检测路径
 * @returns 节点状态对象，无法读取或不存在时返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function safeLstatSync(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

/**
 * 将候选受保护配置路径列表规范化为小写单级文件名集合，供 `context.fileName` 拦截原生配置覆写。
 *
 * @param protectedFileNames - 可选的受保护配置相对路径或文件名列表
 * @returns 小写单级文件名集合
 * @throws {Error} 本函数不主动抛出异常
 */
function normalizeProtectedFileNames(
  protectedFileNames?: Iterable<string>,
): Set<string> {
  const result = new Set<string>();
  if (!protectedFileNames) {
    return result;
  }
  for (const entry of protectedFileNames) {
    const segments = entry
      .trim()
      .split(/[\\/]+/)
      .filter((segment) => segment.length > 0 && segment !== ".");
    if (segments.length === 1) {
      result.add(segments[0].toLowerCase());
    }
  }
  return result;
}

/**
 * 收集平台声明的原生配置文件名（含 `configFiles`、`mcpRelativePath`、`mcpRelativePathByOs`、
 * `configuredRootMcpRelativePath` 与 `globalRuleSettingsContextFile`），防止 `context.fileName`
 * 指向原生配置导致扫描或保存时覆写模型、MCP 或凭据配置。
 *
 * @param platform - 平台定义中的配置文件字段子集
 * @returns 受保护配置相对路径列表
 * @throws {Error} 本函数不主动抛出异常
 */
export function collectProtectedContextRuleFileNames(
  platform: Pick<
    SkillPlatform,
    | "configFiles"
    | "mcpRelativePath"
    | "mcpRelativePathByOs"
    | "configuredRootMcpRelativePath"
    | "globalRuleSettingsContextFile"
  >,
): string[] {
  const collected: string[] = [];
  if (platform.configFiles) {
    collected.push(...platform.configFiles);
  }
  if (platform.mcpRelativePath) {
    collected.push(platform.mcpRelativePath);
  }
  if (platform.configuredRootMcpRelativePath) {
    collected.push(platform.configuredRootMcpRelativePath);
  }
  if (platform.mcpRelativePathByOs) {
    for (const value of Object.values(platform.mcpRelativePathByOs)) {
      if (value) {
        collected.push(value);
      }
    }
  }
  if (platform.globalRuleSettingsContextFile) {
    collected.push(platform.globalRuleSettingsContextFile);
  }
  return collected;
}

/**
 * 校验 `settings.json` 中 `context.fileName` 指定的全局规则文件名是否安全。
 * 仅允许单级常规非配置文件名，严格拒绝空串、`.`/`..`、路径分隔符 `/` 或 `\`、盘符前缀 `:`、
 * 控制字符、结构化配置扩展名（`.json`/`.jsonc`/`.yaml`/`.yml`/`.toml`）以及平台原生配置文件名。
 *
 * @param candidate - 待校验的文件名字符串
 * @param protectedFileNames - 可选的受保护原生配置文件名列表
 * @returns 是否为安全的单级规则文件名
 * @throws {Error} 本函数不主动抛出异常
 */
export function isSafeContextRuleFileName(
  candidate: string,
  protectedFileNames?: Iterable<string>,
): boolean {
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
  const lower = trimmed.toLowerCase();
  for (const extension of BLOCKED_CONFIG_EXTENSIONS) {
    if (lower.endsWith(extension)) {
      return false;
    }
  }
  const protectedSet = normalizeProtectedFileNames(protectedFileNames);
  if (protectedSet.has(lower)) {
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
 * 支持单个字符串或字符串数组（跳过空白串，取首个有效安全文件名；遇到非法路径、穿越项或原生配置文件名直接返回 `null`）。
 *
 * @param parsed - 已解析的 JSON/JSONC 对象
 * @param protectedFileNames - 受保护原生配置文件名集合
 * @returns 校验通过的文件名，无有效配置时返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function extractContextRuleFileName(
  parsed: unknown,
  protectedFileNames: ReadonlySet<string>,
): string | null {
  if (!isPlainJsonObject(parsed)) {
    return null;
  }
  const context = parsed.context;
  if (!isPlainJsonObject(context)) {
    return null;
  }
  const rawFileName = context.fileName;
  if (typeof rawFileName === "string") {
    if (!isSafeContextRuleFileName(rawFileName, protectedFileNames)) {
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
    if (!isSafeContextRuleFileName(trimmed, protectedFileNames)) {
      return null;
    }
    return trimmed;
  }
  return null;
}

/**
 * 安全读取指定 Agent 根目录下的设置文件（如 `settings.json`）中的 `context.fileName`，
 * 用于确定 Qoder / Qoder CN 全局规则文件名；若目录或设置文件不存在、无访问权限、为符号链接、体积超限、
 * JSON 损坏、字段含路径穿越/绝对路径或命中原生配置文件，均安全回退为 `defaultFileName` 且不抛异常。
 *
 * @param rootDir - Agent 根目录绝对路径
 * @param settingsRelativePath - 设置文件相对路径（如 `settings.json`）
 * @param defaultFileName - 默认全局规则文件名（如 `AGENTS.md`）
 * @param protectedFileNames - 可选的平台受保护配置文件名列表
 * @returns 解析并校验后的安全全局规则文件名
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveSettingsContextRuleFileName(
  rootDir: string,
  settingsRelativePath: string,
  defaultFileName: string,
  protectedFileNames?: Iterable<string>,
): string {
  const rootStat = safeLstatSync(rootDir);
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
    const nodeStat = safeLstatSync(cursor);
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

  const protectedSet = normalizeProtectedFileNames(protectedFileNames);
  if (relativeSegments.length === 1) {
    protectedSet.add(relativeSegments[0].toLowerCase());
  }
  const resolvedFileName = extractContextRuleFileName(parsed, protectedSet);
  if (!resolvedFileName) {
    return defaultFileName;
  }
  return resolvedFileName;
}
