/**
 * Skill Platform Configuration
 * 技能平台配置
 *
 * Defines the skills directory paths for various AI coding tools
 * 定义各种 AI 编程工具的 skills 目录路径
 */

import { AGENT_DEFINITIONS } from "@prompthub/shared/constants/agent-definitions";
import type {
  SkillPlatform,
  SkillPlatformOsKey,
} from "@prompthub/shared/types/agent-platform";

export type {
  AgentCliDescriptor,
  AgentCliUpdateDescriptor,
  SkillPlatform,
  SkillPlatformOsKey,
} from "@prompthub/shared/types/agent-platform";

const CURRENT_DIR_SEGMENT = ".";
const PARENT_DIR_SEGMENT = "..";
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PREFIX = "\\\\";
const POSIX_UNC_PREFIX = "//";
const PROTECTED_TEMPLATE_ROOT_DEPTH = 1;
const PROTECTED_UNC_ROOT_DEPTH = 2;

/**
 * 将平台根目录模板与相对路径拼接并规范化折叠 `.` 与 `..` 路径段，
 * 保护 `~`、`%VAR%`、Windows 盘符与 Windows UNC `\\server\share` 根节点不被回退越界，
 * 确保跨平台模板展示与解析一致。
 *
 * @param basePath - 平台根目录模板（如 `~/.gemini/antigravity-cli` 或 `\\server\share\.gemini\antigravity-cli`）
 * @param relativePath - 相对路径（可含 `../config/...` 等上级相对段）
 * @returns 规范化拼接后的路径模板
 * @throws {Error} 本函数不主动抛出异常
 */
export function joinPlatformPath(
  basePath: string,
  relativePath: string,
): string {
  const trimmedRelative = relativePath.trim();
  if (!trimmedRelative) {
    return basePath;
  }

  let separator = "/";
  if (basePath.includes("\\")) {
    separator = "\\";
  }

  const normalizedBase = basePath.replace(/[\\/]+$/, "");
  const isUncPath =
    normalizedBase.startsWith(WINDOWS_UNC_PREFIX) ||
    normalizedBase.startsWith(POSIX_UNC_PREFIX);
  const combined = `${normalizedBase}${separator}${trimmedRelative}`;
  const rawSegments = combined.split(/[\\/]+/).filter(Boolean);
  const normalizedSegments: string[] = [];

  let protectedDepth = 0;
  if (isUncPath) {
    protectedDepth = PROTECTED_UNC_ROOT_DEPTH;
  } else if (
    normalizedBase.startsWith("~") ||
    normalizedBase.startsWith("%") ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(normalizedBase)
  ) {
    protectedDepth = PROTECTED_TEMPLATE_ROOT_DEPTH;
  }

  for (const segment of rawSegments) {
    if (segment === CURRENT_DIR_SEGMENT) {
      continue;
    }
    if (segment === PARENT_DIR_SEGMENT) {
      if (normalizedSegments.length > protectedDepth) {
        normalizedSegments.pop();
      }
      continue;
    }
    normalizedSegments.push(segment);
  }

  let leadingSeparator = "";
  if (isUncPath) {
    leadingSeparator = `${separator}${separator}`;
  } else if (normalizedBase.startsWith(separator)) {
    leadingSeparator = separator;
  }
  return `${leadingSeparator}${normalizedSegments.join(separator)}`;
}

function stripTrailingRelativePath(
  fullPath: string,
  relativePath: string,
): string {
  const trimmed = fullPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed || !relativePath.trim()) {
    return trimmed;
  }

  const pattern = relativePath
    .trim()
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\\\/]+");
  const nextValue = trimmed.replace(new RegExp(`[\\\\/]+${pattern}$`, "i"), "");

  return nextValue || trimmed;
}

export function getPlatformRootTemplate(
  platform: SkillPlatform,
  osKey: SkillPlatformOsKey,
): string {
  return platform.rootDir[osKey] || platform.rootDir.linux;
}

/**
 * 获取平台声明的根目录环境变量候选列表（按优先级从高到低去重排列）。
 * 若声明了 `rootEnvironmentVariables`，按其顺序优先返回并追加未包含的 `rootEnvironmentVariable`；
 * 其余单变量平台维持原 `[rootEnvironmentVariable]` 语义不变。
 *
 * @param platform - 平台定义或含根目录环境变量声明的对象
 * @returns 去重后的非空环境变量名有序列表
 * @throws {never} 本函数不主动抛出异常
 */
export function getPlatformRootEnvironmentVariables(
  platform: Pick<
    SkillPlatform,
    "rootEnvironmentVariable" | "rootEnvironmentVariables"
  >,
): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  if (platform.rootEnvironmentVariables) {
    for (const variableName of platform.rootEnvironmentVariables) {
      const trimmed = variableName.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) {
        continue;
      }
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  }

  const singleVariable = platform.rootEnvironmentVariable?.trim();
  if (singleVariable && !seen.has(singleVariable)) {
    candidates.push(singleVariable);
  }

  return candidates;
}

export function getPlatformSkillsTemplate(
  platform: SkillPlatform,
  osKey: SkillPlatformOsKey,
): string {
  return joinPlatformPath(
    getPlatformRootTemplate(platform, osKey),
    platform.skillsRelativePath,
  );
}

export function getPlatformGlobalRuleTemplate(
  platform: SkillPlatform,
  osKey: SkillPlatformOsKey,
): string | null {
  if (!platform.globalRuleFile) {
    return null;
  }

  let ruleRootTemplate = getPlatformRootTemplate(platform, osKey);
  const osRuleRoot = platform.globalRuleRootDirByOs?.[osKey];
  if (osRuleRoot && osRuleRoot.trim().length > 0) {
    ruleRootTemplate = osRuleRoot;
  }

  return joinPlatformPath(ruleRootTemplate, platform.globalRuleFile);
}

function detectCurrentPlatformOsKey(): SkillPlatformOsKey {
  const runtimeGlobal = globalThis as {
    process?: { platform?: unknown };
  };
  const runtimePlatform = runtimeGlobal.process?.platform;
  if (runtimePlatform === "darwin") {
    return "darwin";
  }
  if (runtimePlatform === "win32") {
    return "win32";
  }
  return "linux";
}

/**
 * 解析平台在指定操作系统上的实际 Skill 分发模式（优先 `skillDistributionModeByOs[osKey]`，
 * 其次 `skillDistributionMode`，默认 `"default"`）。
 *
 * @param platform - 平台定义或含分发策略字段的对象
 * @param osKey - 目标操作系统键（默认当前运行平台）
 * @returns 生效的 Skill 分发模式（`"default"` 或 `"copy-only"`）
 * @throws {never} 本函数不主动抛出异常
 */
export function resolvePlatformSkillDistributionMode(
  platform: Pick<
    SkillPlatform,
    "skillDistributionMode" | "skillDistributionModeByOs"
  >,
  osKey: SkillPlatformOsKey = detectCurrentPlatformOsKey(),
): "default" | "copy-only" {
  const byOs = platform.skillDistributionModeByOs?.[osKey];
  if (byOs === "copy-only" || byOs === "default") {
    return byOs;
  }
  if (platform.skillDistributionMode === "copy-only") {
    return "copy-only";
  }
  return "default";
}

/**
 * 将历史 `customSkillPlatformPaths` 中的 Skills 目录路径反推为平台根目录模板；
 * 对 `skillsRelativePath` 包含 `..` 的平台（如 `antigravity-cli` 的 `../config/skills`），
 * 同时兼容剥离历史直属 `.../skills` 与共享 `.../config/skills` 并归位到正确 CLI 根目录。
 *
 * @param platform - 内置平台定义
 * @param skillPath - 历史自定义 Skills 目录路径
 * @returns 归位后的平台根目录路径
 * @throws {Error} 本函数不主动抛出异常
 */
export function normalizeLegacySkillPathToRootTemplate(
  platform: SkillPlatform,
  skillPath: string,
): string {
  const relativeSegments = platform.skillsRelativePath
    .trim()
    .split(/[\\/]+/)
    .filter(Boolean);
  if (!relativeSegments.includes(PARENT_DIR_SEGMENT)) {
    return stripTrailingRelativePath(skillPath, platform.skillsRelativePath);
  }

  const trimmed = skillPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) {
    return trimmed;
  }

  const trailingSegments = relativeSegments.filter(
    (segment) =>
      segment !== PARENT_DIR_SEGMENT && segment !== CURRENT_DIR_SEGMENT,
  );
  if (trailingSegments.length > 0) {
    const trailingRelative = trailingSegments.join("/");
    const strippedShared = stripTrailingRelativePath(trimmed, trailingRelative);
    if (strippedShared !== trimmed) {
      const defaultRootSegments = (
        platform.rootDir.linux ||
        platform.rootDir.darwin ||
        platform.rootDir.win32
      )
        .split(/[\\/]+/)
        .filter(Boolean);
      const defaultRootLeaf =
        defaultRootSegments[defaultRootSegments.length - 1];
      if (defaultRootLeaf) {
        return joinPlatformPath(strippedShared, defaultRootLeaf);
      }
      return strippedShared;
    }

    const leafSegment = trailingSegments[trailingSegments.length - 1];
    return stripTrailingRelativePath(trimmed, leafSegment);
  }

  return trimmed;
}

export function getPlatformMcpRelativePath(
  platformOrId: SkillPlatform | string | undefined,
  configuredRoot = false,
  osKey?: SkillPlatformOsKey,
): string | undefined {
  let platform: SkillPlatform | undefined;
  if (typeof platformOrId === "string") {
    platform = getPlatformById(platformOrId);
  } else {
    platform = platformOrId;
  }
  if (!platform) {
    return undefined;
  }
  if (configuredRoot && platform.configuredRootMcpRelativePath) {
    return platform.configuredRootMcpRelativePath;
  }
  if (osKey && platform.mcpRelativePathByOs?.[osKey]) {
    return platform.mcpRelativePathByOs[osKey];
  }
  return platform.mcpRelativePath;
}

export function getPlatformPluginsRelativePath(
  platformOrId: SkillPlatform | string | undefined,
): string | undefined {
  const platform =
    typeof platformOrId === "string"
      ? getPlatformById(platformOrId)
      : platformOrId;

  return platform?.pluginsRelativePath;
}

export const DEFAULT_SKILL_PLATFORM_ORDER = [
  "claude",
  "claude-desktop",
  "codex",
  "deepseek-harness",
  "kimi",
  "reasonix",
  "augment",
  "zcode",
  "antigravity",
  "antigravity-cli",
  "gemini",
  "opencode",
  "pi",
  "oh-my-pi",
  "cline",
  "cursor",
  "zed",
  "goose",
  "devin",
  "droid",
  "alma",
  "crush",
  "deveco",
  "pi-desktop",
  "grok",
  "grok-app",
  "qwen",
  "qwen-work",
  "cherry-studio",
  "doubao",
  "windsurf",
  "kiro",
  "kilo",
  "trae",
  "trae-work",
  "trae-cn",
  "trae-work-cn",
  "openclaw",
  "copaw",
  "autoclaw",
  "nanoclaw",
  "qclaw",
  "qoder",
  "qoder-cn",
  "qoderwork",
  "workbuddy",
  "workbuddy-ai",
  "codebuddy",
  "hermes",
] as const;

/**
 * Agent product family for UI grouping.
 * - code-work: coding IDE / CLI workbenches (Claude Code, Codex, Cursor, …)
 * - claw: Claw-family agent runtimes (OpenClaw, QClaw, Hermes, …) — aka 龙虾系
 */
export type AgentPlatformFamily = "code-work" | "claw";

export const CLAW_PLATFORM_IDS = [
  "openclaw",
  "copaw",
  "autoclaw",
  "nanoclaw",
  "qclaw",
  "hermes",
] as const;

const CLAW_PLATFORM_ID_SET = new Set<string>(CLAW_PLATFORM_IDS);

export function getAgentPlatformFamily(
  platformId: string,
): AgentPlatformFamily {
  if (!platformId) {
    return "code-work";
  }

  if (CLAW_PLATFORM_ID_SET.has(platformId) || /claw$/i.test(platformId)) {
    return "claw";
  }

  return "code-work";
}

export function isClawPlatformId(platformId: string): boolean {
  return getAgentPlatformFamily(platformId) === "claw";
}

/**
 * Supported skill platforms
 * 支持的技能平台列表
 */
export const SKILL_PLATFORMS: SkillPlatform[] = AGENT_DEFINITIONS.map(
  ({ platform }) => platform,
);

/**
 * 判断指定平台是否支持本地文件级 Skills 目录（未显式声明 `skillsSupported: false` 时默认为支持）。
 *
 * @param platform - 平台定义
 * @returns 支持本地 Skills 目录时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isPlatformSkillsSupported(platform: SkillPlatform): boolean {
  return platform.skillsSupported !== false;
}

/**
 * Get platform by ID
 * 根据 ID 获取平台配置
 */
export function getPlatformById(id: string): SkillPlatform | undefined {
  return SKILL_PLATFORMS.find((p) => p.id === id);
}

/**
 * 返回指定内置平台 ID 对应的共享检索词集合（包含平台 ID、当前展示名及声明的历史/品牌别名），
 * 供 CLI 与桌面端规则/Agent 搜索过滤统一复用，避免各端维护散落的硬编码映射表。
 *
 * @param platformId - 平台标识（如 `cursor`、`windsurf`、`grok`、`devin`）
 * @returns 去重后的非空检索词列表；未知平台或自定义工作区返回空数组
 * @throws {never} 本函数不主动抛出异常
 */
export function getPlatformSearchTerms(platformId: string): string[] {
  const platform = getPlatformById(platformId);
  if (!platform) {
    return [];
  }

  const candidates: string[] = [
    platform.id,
    platform.name,
  ];
  if (platform.searchAliases) {
    for (const alias of platform.searchAliases) {
      candidates.push(alias);
    }
  }

  const seen = new Set<string>();
  const terms: string[] = [];
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const normalized = trimmed.toLowerCase();
    if (seen.has(normalized)) {
      continue;
    }

    seen.add(normalized);
    terms.push(trimmed);
  }

  return terms;
}
