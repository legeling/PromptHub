import fs from "node:fs";
import path from "node:path";

import { getPlatformById } from "@prompthub/shared/constants/platforms";
import type {
  CustomRuleFileId,
  RuleFileGroup,
  RulePlatformId,
  RuleRecord,
} from "@prompthub/shared/types";

import { hasUnsafeEnvironmentRootSymlink } from "./platform-paths";
import {
  hashContent,
  type ExtraGlobalRuleTemplate,
  type RulesWorkspaceServiceDeps,
} from "./rules-workspace-support";

export const CLAUDE_SCOPED_RULE_ID_PREFIX = "custom:claude-rule:" as const;
export const CURSOR_SCOPED_RULE_ID_PREFIX = "custom:cursor-rule:" as const;
export const KILO_SCOPED_RULE_ID_PREFIX = "custom:kilo-rule:" as const;
export const CLINE_SCOPED_RULE_ID_PREFIX = "custom:cline-rule:" as const;

const MAX_SCOPED_RULE_SCAN_DEPTH = 16;
const MAX_SCOPED_RULE_SCAN_FILES = 500;
const SKIPPED_DIRECTORY_NAMES = new Set(["node_modules", ".git"]);
const INVALID_PATH_CHAR_PATTERN = /[\u0000-\u001f\u007f\\:]/u;
const POSIX_SEPARATOR = "/";
const DOT_SEGMENT = ".";
const PARENT_SEGMENT = "..";

/**
 * 用户级多文件作用域 Rules 目录白名单规格。
 */
export interface ScopedRuleDirectorySpec {
  readonly platformId: "claude" | "cursor" | "kilo" | "cline";
  readonly idPrefix:
    | typeof CLAUDE_SCOPED_RULE_ID_PREFIX
    | typeof CURSOR_SCOPED_RULE_ID_PREFIX
    | typeof KILO_SCOPED_RULE_ID_PREFIX
    | typeof CLINE_SCOPED_RULE_ID_PREFIX;
  readonly storagePrefix: string;
  readonly relativeDirSegments: readonly string[];
  readonly displayDirPrefix: string;
  readonly extensions: readonly string[];
  readonly excludedRelativePaths: readonly string[];
  readonly group: RuleFileGroup;
  readonly errorLabel: string;
}

/**
 * 解析后的用户级作用域规则标识。
 */
export interface ParsedScopedRuleIdentity {
  readonly spec: ScopedRuleDirectorySpec;
  readonly relativePath: string;
  readonly canonicalId: CustomRuleFileId;
}

/**
 * 严格白名单驱动的用户级多文件 Rules 目录注册表：
 * - Claude Code: `~/.claude/rules/**\/*.md`（完整保留既有 `custom:claude-rule:<base64url>` ID 与存储目录格式）
 * - Cursor: `~/.cursor/rules/**\/*.mdc`（显式跳过由 `cursor-global` 管理的 `prompthub.mdc`）
 * - Kilo Code: `~/.kilo/rules/**\/*.md`（显式跳过由 `kilo-global` 管理的 `global.md`）
 * - Cline: `~/.cline/data/settings/rules/**\/*.md`（显式跳过由 `cline-global` 管理的 `AGENTS.md`）
 */
export const SCOPED_RULE_DIRECTORY_SPECS: readonly ScopedRuleDirectorySpec[] = [
  {
    platformId: "claude",
    idPrefix: CLAUDE_SCOPED_RULE_ID_PREFIX,
    storagePrefix: "claude-scoped-",
    relativeDirSegments: ["rules"],
    displayDirPrefix: "rules",
    extensions: [".md"],
    excludedRelativePaths: [],
    group: "assistant",
    errorLabel: "Claude",
  },
  {
    platformId: "cursor",
    idPrefix: CURSOR_SCOPED_RULE_ID_PREFIX,
    storagePrefix: "cursor-scoped-",
    relativeDirSegments: ["rules"],
    displayDirPrefix: "rules",
    extensions: [".mdc"],
    excludedRelativePaths: ["prompthub.mdc"],
    group: "assistant",
    errorLabel: "Grok Build (Cursor)",
  },
  {
    platformId: "kilo",
    idPrefix: KILO_SCOPED_RULE_ID_PREFIX,
    storagePrefix: "kilo-scoped-",
    relativeDirSegments: ["rules"],
    displayDirPrefix: "rules",
    extensions: [".md"],
    excludedRelativePaths: ["global.md"],
    group: "tooling",
    errorLabel: "Kilo Code",
  },
  {
    platformId: "cline",
    idPrefix: CLINE_SCOPED_RULE_ID_PREFIX,
    storagePrefix: "cline-scoped-",
    relativeDirSegments: ["data", "settings", "rules"],
    displayDirPrefix: "data/settings/rules",
    extensions: [".md"],
    excludedRelativePaths: ["AGENTS.md"],
    group: "tooling",
    errorLabel: "Cline",
  },
] as const;

/**
 * 判断错误对象是否为文件不存在（`ENOENT`）。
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
 * 判断相对路径是否命中该平台已由单文件全局规则管理的排除项（大小写不敏感，防止跨平台大小写别名重复注册）。
 *
 * @param spec - 作用域规则目录规格
 * @param relativePath - POSIX 相对路径
 * @returns 命中排除列表时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isExcludedRelativePath(
  spec: ScopedRuleDirectorySpec,
  relativePath: string,
): boolean {
  const normalized = relativePath.toLowerCase();
  for (const excluded of spec.excludedRelativePaths) {
    if (excluded.toLowerCase() === normalized) {
      return true;
    }
  }
  return false;
}

/**
 * 判断相对路径是否具备允许的扩展名。
 *
 * @param spec - 作用域规则目录规格
 * @param relativePath - POSIX 相对路径
 * @returns 扩展名合法时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function hasAllowedExtension(
  spec: ScopedRuleDirectorySpec,
  relativePath: string,
): boolean {
  for (const extension of spec.extensions) {
    if (relativePath.endsWith(extension)) {
      return true;
    }
  }
  return false;
}

/**
 * 校验相对路径段合法性，拦截目录穿越、控制字符、反斜杠、空段与 NTFS 流分隔符。
 *
 * @param relativePath - 待校验 POSIX 相对路径
 * @returns 合法时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isSafeScopedRelativePath(relativePath: string): boolean {
  if (relativePath.length === 0) {
    return false;
  }
  if (INVALID_PATH_CHAR_PATTERN.test(relativePath)) {
    return false;
  }
  if (path.isAbsolute(relativePath)) {
    return false;
  }
  const segments = relativePath.split(POSIX_SEPARATOR);
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === DOT_SEGMENT ||
      segment === PARENT_SEGMENT
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 校验真实路径是否严格位于允许的根目录内，拦截一切符号链接逃逸。
 *
 * @param realRoot - 已解析的根目录物理路径
 * @param realCandidate - 待检验的物理路径
 * @returns 位于根目录内返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isRealPathWithinRoot(
  realRoot: string,
  realCandidate: string,
): boolean {
  const relative = path.relative(realRoot, realCandidate);
  if (relative === PARENT_SEGMENT) {
    return false;
  }
  if (relative.startsWith(`${PARENT_SEGMENT}${path.sep}`)) {
    return false;
  }
  if (path.isAbsolute(relative)) {
    return false;
  }
  return true;
}

/**
 * 按 ID 前缀查找对应的用户级作用域规则目录规格。
 *
 * @param id - 规则 ID
 * @returns 匹配的目录规格；不属于注册表时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function findScopedRuleSpecById(
  id: string,
): ScopedRuleDirectorySpec | null {
  for (const spec of SCOPED_RULE_DIRECTORY_SPECS) {
    if (id.startsWith(spec.idPrefix)) {
      return spec;
    }
  }
  return null;
}

/**
 * 构造用户级作用域规则的规范 `CustomRuleFileId`。
 *
 * @param spec - 作用域规则目录规格
 * @param relativePath - POSIX 相对路径
 * @returns 规范化的自定义规则 ID
 * @throws {never} 本函数不主动抛出异常
 */
export function buildScopedRuleId(
  spec: ScopedRuleDirectorySpec,
  relativePath: string,
): CustomRuleFileId {
  const encoded = Buffer.from(relativePath, "utf8").toString("base64url");
  return `${spec.idPrefix}${encoded}`;
}

/**
 * 解析并严格校验用户级作用域规则 ID（兼容 Claude 既有错误文案，同时覆盖 Cursor / Kilo / Cline）。
 *
 * @param id - 待解析的规则 ID
 * @returns 解析结果；不属于任何作用域规则前缀时返回 `null`
 * @throws {Error} 当前缀匹配但编码、路径、扩展名非法或命中平台已管理单文件排除项时抛出异常
 */
export function parseScopedRuleIdentity(
  id: string,
): ParsedScopedRuleIdentity | null {
  const spec = findScopedRuleSpecById(id);
  if (!spec) {
    return null;
  }

  const encoded = id.slice(spec.idPrefix.length);
  const relativePath = Buffer.from(encoded, "base64url").toString("utf8");
  const roundTripped = Buffer.from(relativePath, "utf8").toString("base64url");

  if (
    roundTripped !== encoded ||
    !hasAllowedExtension(spec, relativePath) ||
    !isSafeScopedRelativePath(relativePath) ||
    isExcludedRelativePath(spec, relativePath)
  ) {
    throw new Error(`Invalid ${spec.errorLabel} scoped Rule identity`);
  }

  return {
    spec,
    relativePath,
    canonicalId: `${spec.idPrefix}${encoded}` as CustomRuleFileId,
  };
}

/**
 * 提取用户级作用域规则的相对路径；非作用域规则返回 `null`。
 *
 * @param id - 规则 ID
 * @returns POSIX 相对路径或 `null`
 * @throws {Error} 当 ID 命中作用域前缀但编码或路径非法时抛出异常
 */
export function scopedRuleRelativePath(id: string): string | null {
  const parsed = parseScopedRuleIdentity(id);
  if (!parsed) {
    return null;
  }
  return parsed.relativePath;
}

/**
 * 计算用户级作用域规则在受管存储目录与版本目录中的有界目录名。
 * Claude 保持既有 `claude-scoped-<sha256>` 格式以 100% 向后兼容存量数据库与本地目录。
 *
 * @param id - 规则 ID
 * @returns 受管目录标识；非作用域规则返回 `null`
 * @throws {Error} 当 ID 命中作用域前缀但非法时抛出异常
 */
export function scopedRuleStorageDirectoryId(id: string): string | null {
  const parsed = parseScopedRuleIdentity(id);
  if (!parsed) {
    return null;
  }
  return `${parsed.spec.storagePrefix}${hashContent(parsed.canonicalId)}`;
}

/**
 * 按规则 ID 前缀返回对应的规则分组（避免在纯查询阶段触发重复校验）。
 *
 * @param id - 规则 ID
 * @returns 对应的 `RuleFileGroup`；非注册表作用域规则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function scopedRuleGroupById(id: string): RuleFileGroup | null {
  const spec = findScopedRuleSpecById(id);
  if (!spec) {
    return null;
  }
  return spec.group;
}

/**
 * 解析并安全校验用户级作用域规则对应的外部目标文件绝对路径。
 * 拒绝任何祖先、中间目录或目标文件上的符号链接，并通过 `realpathSync` 防止目录穿越逃逸。
 *
 * @param id - 规则 ID
 * @param deps - 规则工作区依赖
 * @returns 目标文件绝对路径；非作用域规则返回 `null`
 * @throws {Error} 当 ID 非法、平台缺失或路径经由符号链接逃逸目录时抛出异常
 */
export function scopedRuleTarget(
  id: string,
  deps: RulesWorkspaceServiceDeps,
): string | null {
  const parsed = parseScopedRuleIdentity(id);
  if (!parsed) {
    return null;
  }

  const platform = getPlatformById(parsed.spec.platformId);
  if (!platform) {
    throw new Error(`${parsed.spec.errorLabel} platform is missing`);
  }

  const platformRoot = deps.getPlatformRootDir(platform);
  const root = path.join(platformRoot, ...parsed.spec.relativeDirSegments);
  const relativeSegments = parsed.relativePath.split(POSIX_SEPARATOR);
  const target = path.join(root, ...relativeSegments);

  if (hasUnsafeEnvironmentRootSymlink(root)) {
    throw new Error(`${parsed.spec.errorLabel} scoped Rule escapes its directory`);
  }

  let rootStat: fs.Stats | null = null;
  try {
    rootStat = fs.lstatSync(root);
  } catch (error) {
    if (!isNotFoundError(error)) {
      throw error;
    }
  }

  if (rootStat !== null) {
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new Error(
        `${parsed.spec.errorLabel} scoped Rule escapes its directory`,
      );
    }

    let cursor = root;
    for (let index = 0; index < relativeSegments.length; index += 1) {
      cursor = path.join(cursor, relativeSegments[index]);
      let nodeStat: fs.Stats;
      try {
        nodeStat = fs.lstatSync(cursor);
      } catch (error) {
        if (isNotFoundError(error)) {
          break;
        }
        throw error;
      }

      if (nodeStat.isSymbolicLink()) {
        throw new Error(
          `${parsed.spec.errorLabel} scoped Rule escapes its directory`,
        );
      }
      const isLeaf = index === relativeSegments.length - 1;
      if (isLeaf && !nodeStat.isFile()) {
        throw new Error(
          `${parsed.spec.errorLabel} scoped Rule target must be a regular file`,
        );
      }
      if (!isLeaf && !nodeStat.isDirectory()) {
        throw new Error(
          `${parsed.spec.errorLabel} scoped Rule escapes its directory`,
        );
      }
    }

    const realRoot = fs.realpathSync(root);
    let existing = target;
    while (!fs.existsSync(existing) && existing !== root) {
      existing = path.dirname(existing);
    }
    const realExisting = fs.realpathSync(existing);
    if (!isRealPathWithinRoot(realRoot, realExisting)) {
      throw new Error(
        `${parsed.spec.errorLabel} scoped Rule escapes its directory`,
      );
    }
  }

  return target;
}

/**
 * 为已注册的用户级作用域规则构造全局规则模板。
 *
 * @param id - 自定义规则 ID
 * @returns 模板对象；非作用域规则返回 `null`
 * @throws {Error} 当 ID 非法或所属平台缺失时抛出异常
 */
export function scopedRuleTemplate(
  id: CustomRuleFileId,
): ExtraGlobalRuleTemplate | null {
  const parsed = parseScopedRuleIdentity(id);
  if (!parsed) {
    return null;
  }

  const platform = getPlatformById(parsed.spec.platformId);
  if (!platform) {
    throw new Error(`${parsed.spec.errorLabel} platform is missing`);
  }

  return {
    id: parsed.canonicalId,
    platformId: parsed.spec.platformId as RulePlatformId,
    platformName: platform.name,
    platformIcon: platform.icon,
    platformDescription: "",
    name: `${parsed.spec.displayDirPrefix}/${parsed.relativePath}`,
    description: "",
    group: parsed.spec.group,
  };
}

/**
 * 只读扫描单个白名单作用域规则目录，严格跳过符号链接并限制深度与条目数，绝不创建任何目录。
 *
 * @param spec - 作用域规则目录规格
 * @param rootDir - 待扫描的绝对根目录
 * @returns 发现的规范规则 ID 有序列表
 * @throws {never} 单个目录不可读或遇不安全路径时安全跳过
 */
function scanScopedRuleDirectory(
  spec: ScopedRuleDirectorySpec,
  rootDir: string,
): CustomRuleFileId[] {
  if (hasUnsafeEnvironmentRootSymlink(rootDir)) {
    return [];
  }

  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(rootDir);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch {
    return [];
  }

  const discoveredPaths: string[] = [];
  const stack: Array<{ directory: string; depth: number }> = [
    {
      directory: rootDir,
      depth: 0,
    },
  ];

  while (
    stack.length > 0 &&
    discoveredPaths.length < MAX_SCOPED_RULE_SCAN_FILES
  ) {
    const current = stack.pop();
    if (!current) {
      continue;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.directory, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
      if (discoveredPaths.length >= MAX_SCOPED_RULE_SCAN_FILES) {
        break;
      }
      // 严禁跟随目录或文件软链，避免越界读取宿主其他路径或形成循环遍历。
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(current.directory, entry.name);
      if (entry.isDirectory()) {
        if (
          SKIPPED_DIRECTORY_NAMES.has(entry.name) ||
          current.depth >= MAX_SCOPED_RULE_SCAN_DEPTH
        ) {
          continue;
        }
        try {
          const dirStat = fs.lstatSync(fullPath);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            continue;
          }
          const realDir = fs.realpathSync(fullPath);
          if (!isRealPathWithinRoot(realRoot, realDir)) {
            continue;
          }
        } catch {
          continue;
        }
        stack.push({
          directory: fullPath,
          depth: current.depth + 1,
        });
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const relativePath = path
        .relative(rootDir, fullPath)
        .split(path.sep)
        .join(POSIX_SEPARATOR);
      if (
        !hasAllowedExtension(spec, relativePath) ||
        !isSafeScopedRelativePath(relativePath) ||
        isExcludedRelativePath(spec, relativePath)
      ) {
        continue;
      }

      try {
        const fileStat = fs.lstatSync(fullPath);
        if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
          continue;
        }
        const realFile = fs.realpathSync(fullPath);
        if (!isRealPathWithinRoot(realRoot, realFile)) {
          continue;
        }
      } catch {
        continue;
      }

      discoveredPaths.push(relativePath);
    }
  }

  discoveredPaths.sort((left, right) => left.localeCompare(right));
  return discoveredPaths.map((relativePath) =>
    buildScopedRuleId(spec, relativePath),
  );
}

/**
 * 只读发现所有已注册白名单平台（Claude / Cursor / Kilo Code / Cline）的用户级作用域规则，
 * 同时保留 SQLite 中既有受管作用域记录以便缺失文件以 `target-missing` 可见。
 *
 * @param deps - 规则工作区依赖
 * @param records - 当前数据库中的规则记录快照
 * @returns 确定性排序的全局规则模板列表
 * @throws {Error} 当数据库既有记录包含非法作用域 ID 时抛出异常
 */
export function discoverScopedRules(
  deps: RulesWorkspaceServiceDeps,
  records: RuleRecord[],
  onlyPlatformId?: ScopedRuleDirectorySpec["platformId"],
): ExtraGlobalRuleTemplate[] {
  const templates: ExtraGlobalRuleTemplate[] = [];

  for (const spec of SCOPED_RULE_DIRECTORY_SPECS) {
    if (onlyPlatformId && spec.platformId !== onlyPlatformId) {
      continue;
    }

    const platform = getPlatformById(spec.platformId);
    if (!platform) {
      continue;
    }

    const relativePaths = new Set<string>();
    for (const record of records) {
      if (!record.id.startsWith(spec.idPrefix)) {
        continue;
      }
      const parsed = parseScopedRuleIdentity(record.id);
      if (parsed) {
        relativePaths.add(parsed.relativePath);
      }
    }

    const rootDir = path.join(
      deps.getPlatformRootDir(platform),
      ...spec.relativeDirSegments,
    );
    const scannedIds = scanScopedRuleDirectory(spec, rootDir);
    for (const scannedId of scannedIds) {
      const parsed = parseScopedRuleIdentity(scannedId);
      if (parsed) {
        relativePaths.add(parsed.relativePath);
      }
    }

    const sortedRelativePaths = [...relativePaths].sort((left, right) =>
      left.localeCompare(right),
    );
    for (const relativePath of sortedRelativePaths) {
      const id = buildScopedRuleId(spec, relativePath);
      const template = scopedRuleTemplate(id);
      if (template) {
        templates.push(template);
      }
    }
  }

  return templates;
}
