import fs from "node:fs";
import path from "node:path";

import { getPlatformById } from "@prompthub/shared/constants/platforms";
import { PROJECT_RULE_FILE_TEMPLATES } from "@prompthub/shared/constants/rules";
import type {
  ImportScannedProjectRulesInput,
  ImportScannedProjectRulesSkippedItem,
  RuleFileId,
  RulePlatformId,
  RuleRecord,
  ScannedProjectRuleCandidate,
  ScannedProjectRuleFormat,
} from "@prompthub/shared/types";

import { hasUnsafeEnvironmentRootSymlink } from "./platform-paths";
import { pathsEqual } from "./rules-workspace-support";

const MAX_PROJECT_ROOT_PATH_BYTES = 4096;
const MAX_PROJECT_SCAN_DEPTH = 16;
const MAX_PROJECT_SCAN_CANDIDATES = 500;
const POSIX_SEPARATOR = "/";
const DOT_SEGMENT = ".";
const PARENT_SEGMENT = "..";
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/u;
const INVALID_RELATIVE_CHAR_PATTERN = /[\u0000-\u001f\u007f\\:]/u;
const SKIPPED_DIRECTORY_NAMES = new Set(["node_modules", ".git"]);
const WORKSPACE_PLATFORM_ID: RulePlatformId = "workspace";
const WORKSPACE_PLATFORM_NAME = "Workspace";
const STRICT_PROJECT_RULE_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * 项目级单文件规则白名单条目定义。
 */
export interface ProjectSingleFileRuleSpec {
  readonly kind: "file";
  readonly platformId: RulePlatformId;
  readonly platformOrder: number;
  readonly relativePath: string;
  readonly format: ScannedProjectRuleFormat;
}

/**
 * 项目级递归目录规则白名单条目定义。
 */
export interface ProjectDirectoryRuleSpec {
  readonly kind: "directory";
  readonly platformId: RulePlatformId;
  readonly platformOrder: number;
  readonly directoryRelativePath: string;
  readonly extension: string;
  readonly format: ScannedProjectRuleFormat;
}

export type ProjectRuleWhitelistSpec =
  | ProjectSingleFileRuleSpec
  | ProjectDirectoryRuleSpec;

/**
 * 项目级白名单匹配元数据（不含数据库冲突/纳管状态）。
 */
export interface MatchedProjectRuleFile {
  readonly relativePath: string;
  readonly targetPath: string;
  readonly platformId: RulePlatformId;
  readonly platformName: string;
  readonly platformIcon: string;
  readonly platformOrder: number;
  readonly format: ScannedProjectRuleFormat;
}

/**
 * 已校验的项目根目录规范化结果。
 */
export interface ValidatedProjectRoot {
  readonly projectRootPath: string;
  readonly realRootPath: string;
}

/**
 * 严格的项目级 Rules 白名单注册表（按平台确定性顺序排列）：
 * - Claude Code: `CLAUDE.md`、`.claude/rules/**\/*.md`
 * - Grok Build (Cursor): `.cursor/rules/**\/*.mdc`、`.cursorrules`
 * - Devin Desktop (Windsurf): `.devin/rules/**\/*.md`（新首选）、`.windsurf/rules/**\/*.md`（旧目录兼容）、`.windsurfrules`（根级旧文件兼容）
 * - Cline: `.clinerules`（常规文件）、`.clinerules/**\/*.md`（目录）
 * - Kilo Code: `.kilocode/rules/**\/*.md`
 * - GitHub Copilot: `.github/copilot-instructions.md`、`.github/instructions/**\/*.instructions.md`
 * - 通用工作区: `AGENTS.md`
 *
 * 严格排除 `docs/rules/`、`rules/`、`node_modules/`、`.git/` 与未内置平台目录（如 `.roo/rules/`）。
 */
export const PROJECT_RULE_WHITELIST_SPECS: readonly ProjectRuleWhitelistSpec[] =
  [
    {
      kind: "file",
      platformId: "claude",
      platformOrder: 0,
      relativePath: "CLAUDE.md",
      format: "md",
    },
    {
      kind: "directory",
      platformId: "claude",
      platformOrder: 0,
      directoryRelativePath: ".claude/rules",
      extension: ".md",
      format: "md",
    },
    {
      kind: "directory",
      platformId: "cursor",
      platformOrder: 1,
      directoryRelativePath: ".cursor/rules",
      extension: ".mdc",
      format: "mdc",
    },
    {
      kind: "file",
      platformId: "cursor",
      platformOrder: 1,
      relativePath: ".cursorrules",
      format: "cursorrules",
    },
    {
      kind: "directory",
      platformId: "windsurf",
      platformOrder: 2,
      directoryRelativePath: ".devin/rules",
      extension: ".md",
      format: "md",
    },
    {
      kind: "directory",
      platformId: "windsurf",
      platformOrder: 2,
      directoryRelativePath: ".windsurf/rules",
      extension: ".md",
      format: "md",
    },
    {
      kind: "file",
      platformId: "windsurf",
      platformOrder: 2,
      relativePath: ".windsurfrules",
      format: "windsurfrules",
    },
    {
      kind: "file",
      platformId: "cline",
      platformOrder: 3,
      relativePath: ".clinerules",
      format: "md",
    },
    {
      kind: "directory",
      platformId: "cline",
      platformOrder: 3,
      directoryRelativePath: ".clinerules",
      extension: ".md",
      format: "md",
    },
    {
      kind: "directory",
      platformId: "kilo",
      platformOrder: 4,
      directoryRelativePath: ".kilocode/rules",
      extension: ".md",
      format: "md",
    },
    {
      kind: "file",
      platformId: "copilot",
      platformOrder: 5,
      relativePath: ".github/copilot-instructions.md",
      format: "md",
    },
    {
      kind: "directory",
      platformId: "copilot",
      platformOrder: 5,
      directoryRelativePath: ".github/instructions",
      extension: ".instructions.md",
      format: "instructions-md",
    },
    {
      kind: "file",
      platformId: "workspace",
      platformOrder: 6,
      relativePath: "AGENTS.md",
      format: "md",
    },
  ] as const;

/**
 * 与运行环境语言设置无关的确定性字典序比较函数。
 *
 * @param left - 左侧字符串
 * @param right - 右侧字符串
 * @returns 比较结果（`-1`、`0` 或 `1`）
 * @throws {never} 本函数不主动抛出异常
 */
function compareDeterministic(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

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
 * 校验物理路径是否严格位于允许的项目根目录内，拦截一切符号链接逃逸与目录穿越。
 *
 * @param realRoot - 项目根目录物理路径
 * @param realCandidate - 待校验物理路径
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
 * 解析项目规则平台展示名称与图标。
 *
 * @param platformId - 平台 ID
 * @returns 展示名称与图标标识
 * @throws {Error} 当非 workspace 平台未在内置平台表中注册时抛出异常
 */
function resolveProjectRulePlatformPresentation(platformId: RulePlatformId): {
  platformName: string;
  platformIcon: string;
} {
  if (platformId === WORKSPACE_PLATFORM_ID) {
    return {
      platformName: WORKSPACE_PLATFORM_NAME,
      platformIcon: PROJECT_RULE_FILE_TEMPLATES.workspace.platformIcon,
    };
  }
  const platform = getPlatformById(platformId);
  if (!platform) {
    throw new Error(`Missing project rule platform metadata: ${platformId}`);
  }
  return {
    platformName: platform.name,
    platformIcon: platform.icon,
  };
}

/**
 * 严格校验并规范化项目根目录路径：拒绝空白、控制字符、超长路径、不存在目录与符号链接根目录。
 *
 * @param rootPath - 待扫描或纳管的项目根目录路径
 * @returns 规范化绝对路径与物理真实路径
 * @throws {Error} 当路径非法、不存在、非目录或命中不安全符号链接时抛出异常
 */
export function assertValidProjectRootDirectory(
  rootPath: string,
): ValidatedProjectRoot {
  if (typeof rootPath !== "string") {
    throw new Error("Project rootPath must be a non-empty string");
  }
  const trimmed = rootPath.trim();
  if (
    trimmed.length === 0 ||
    Buffer.byteLength(trimmed, "utf8") > MAX_PROJECT_ROOT_PATH_BYTES ||
    CONTROL_CHAR_PATTERN.test(trimmed)
  ) {
    throw new Error("Project rootPath is invalid");
  }

  const resolvedRoot = path.resolve(trimmed);
  if (hasUnsafeEnvironmentRootSymlink(resolvedRoot)) {
    throw new Error(
      "Refusing to access project rules through a symbolic link",
    );
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedRoot);
  } catch (error) {
    if (isNotFoundError(error)) {
      throw new Error(`Project root directory does not exist: ${resolvedRoot}`);
    }
    throw error;
  }

  if (stat.isSymbolicLink()) {
    throw new Error(
      "Refusing to access project rules through a symbolic link",
    );
  }
  if (!stat.isDirectory()) {
    throw new Error(`Project root path must be a directory: ${resolvedRoot}`);
  }

  return {
    projectRootPath: resolvedRoot,
    realRootPath: fs.realpathSync(resolvedRoot),
  };
}

/**
 * 校验并规范化 POSIX 相对路径，拦截空路径、绝对路径、反斜杠、控制字符、NTFS 流分隔符与 `.`/`..` 段。
 *
 * @param relativePath - 待校验的相对路径
 * @returns 通过校验的 POSIX 相对路径
 * @throws {Error} 路径格式非法或包含不安全字符时抛出异常
 */
export function assertSafePosixRelativePath(relativePath: string): string {
  if (typeof relativePath !== "string") {
    throw new Error("Project rule relativePath must be a string");
  }
  const trimmed = relativePath.trim();
  if (
    trimmed.length === 0 ||
    INVALID_RELATIVE_CHAR_PATTERN.test(trimmed) ||
    path.isAbsolute(trimmed)
  ) {
    throw new Error(`Invalid project rule relativePath: ${relativePath}`);
  }

  const segments = trimmed.split(POSIX_SEPARATOR);
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === DOT_SEGMENT ||
      segment === PARENT_SEGMENT ||
      SKIPPED_DIRECTORY_NAMES.has(segment)
    ) {
      throw new Error(`Invalid project rule relativePath: ${relativePath}`);
    }
  }

  return trimmed;
}

/**
 * 判断相对路径是否匹配项目级 Rules 严格白名单并返回对应平台与格式元数据。
 *
 * @param relativePath - 已通过基础校验的 POSIX 相对路径
 * @returns 白名单匹配结果；不在白名单内时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function matchProjectRuleWhitelistPath(relativePath: string): {
  platformId: RulePlatformId;
  platformName: string;
  platformIcon: string;
  platformOrder: number;
  format: ScannedProjectRuleFormat;
  specKind: "file" | "directory";
} | null {
  for (const spec of PROJECT_RULE_WHITELIST_SPECS) {
    if (spec.kind === "file") {
      if (relativePath === spec.relativePath) {
        const presentation = resolveProjectRulePlatformPresentation(
          spec.platformId,
        );
        return {
          platformId: spec.platformId,
          platformName: presentation.platformName,
          platformIcon: presentation.platformIcon,
          platformOrder: spec.platformOrder,
          format: spec.format,
          specKind: "file",
        };
      }
      continue;
    }

    const prefix = `${spec.directoryRelativePath}${POSIX_SEPARATOR}`;
    if (!relativePath.startsWith(prefix)) {
      continue;
    }
    const baseName = path.posix.basename(relativePath);
    if (
      baseName.endsWith(spec.extension) &&
      baseName.length > spec.extension.length
    ) {
      const presentation = resolveProjectRulePlatformPresentation(
        spec.platformId,
      );
      return {
        platformId: spec.platformId,
        platformName: presentation.platformName,
        platformIcon: presentation.platformIcon,
        platformOrder: spec.platformOrder,
        format: spec.format,
        specKind: "directory",
      };
    }
  }

  return null;
}

/**
 * 逐段校验相对路径下每个已存在节点均无符号链接且满足目录/常规文件类型约束，并用 `realpathSync` 验证未逃逸根目录。
 *
 * @param validatedRoot - 已校验的项目根目录
 * @param relativePath - 安全 POSIX 相对路径
 * @returns 通过全部安全校验的目标文件绝对路径
 * @throws {Error} 当文件缺失、遇符号链接、非常规文件或物理路径逃逸根目录时抛出异常
 */
export function assertSafeProjectRuleTargetFile(
  validatedRoot: ValidatedProjectRoot,
  relativePath: string,
): string {
  const segments = relativePath.split(POSIX_SEPARATOR);
  let cursor = validatedRoot.projectRootPath;

  for (let index = 0; index < segments.length; index += 1) {
    cursor = path.join(cursor, segments[index]);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (error) {
      if (isNotFoundError(error)) {
        throw new Error(
          `Project rule target file does not exist: ${relativePath}`,
        );
      }
      throw error;
    }

    if (stat.isSymbolicLink()) {
      throw new Error(
        `Refusing to access project rule through a symbolic link: ${relativePath}`,
      );
    }

    const isLeaf = index === segments.length - 1;
    if (isLeaf && !stat.isFile()) {
      throw new Error(
        `Project rule target must be a regular file: ${relativePath}`,
      );
    }
    if (!isLeaf && !stat.isDirectory()) {
      throw new Error(
        `Project rule parent path must be a regular directory: ${relativePath}`,
      );
    }
  }

  const realTarget = fs.realpathSync(cursor);
  if (!isRealPathWithinRoot(validatedRoot.realRootPath, realTarget)) {
    throw new Error(
      `Project rule path escapes project root: ${relativePath}`,
    );
  }

  return cursor;
}

/**
 * 严格 UTF-8 只读读取项目规则文件，遇非法 UTF-8 字节序列立即 fail-closed 抛错。
 *
 * @param filePath - 已通过安全校验的目标文件绝对路径
 * @returns 严格解码后的 UTF-8 文本
 * @throws {Error} 当包含非法 UTF-8 字节或读取失败时抛出异常
 */
export function readProjectRuleFileStrictUtf8(filePath: string): string {
  const rawBuffer = fs.readFileSync(filePath);
  try {
    return STRICT_PROJECT_RULE_UTF8_DECODER.decode(rawBuffer);
  } catch {
    throw new Error(
      `Rule target file contains invalid UTF-8 bytes: ${filePath}`,
    );
  }
}

/**
 * 校验并验证单个项目内相对路径的目录祖先链无符号链接，返回目标目录路径；不存在、遇软链或非目录时返回 `null`。
 *
 * @param validatedRoot - 已校验的项目根目录
 * @param directoryRelativePath - 目录的 POSIX 相对路径
 * @returns 安全目录绝对路径；不可用时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function resolveSafeProjectDirectoryForScan(
  validatedRoot: ValidatedProjectRoot,
  directoryRelativePath: string,
): string | null {
  const segments = directoryRelativePath.split(POSIX_SEPARATOR);
  let cursor = validatedRoot.projectRootPath;

  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch {
      return null;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return null;
    }
  }

  try {
    const realDirectory = fs.realpathSync(cursor);
    if (!isRealPathWithinRoot(validatedRoot.realRootPath, realDirectory)) {
      return null;
    }
  } catch {
    return null;
  }

  return cursor;
}

/**
 * 只读检查单文件白名单条目是否存在且为安全常规文件。
 *
 * @param validatedRoot - 已校验的项目根目录
 * @param spec - 单文件白名单条目规格
 * @returns 匹配到的项目规则文件；不存在或遇符号链接时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function scanSingleFileRuleSpec(
  validatedRoot: ValidatedProjectRoot,
  spec: ProjectSingleFileRuleSpec,
): MatchedProjectRuleFile | null {
  try {
    const targetPath = assertSafeProjectRuleTargetFile(
      validatedRoot,
      spec.relativePath,
    );
    const presentation = resolveProjectRulePlatformPresentation(
      spec.platformId,
    );
    return {
      relativePath: spec.relativePath,
      targetPath,
      platformId: spec.platformId,
      platformName: presentation.platformName,
      platformIcon: presentation.platformIcon,
      platformOrder: spec.platformOrder,
      format: spec.format,
    };
  } catch {
    return null;
  }
}

/**
 * 只读递归扫描单个白名单规则目录（严禁跟随符号链接，严格限制深度与候选上限）。
 *
 * @param validatedRoot - 已校验的项目根目录
 * @param spec - 目录白名单条目规格
 * @param remainingQuota - 当前剩余候选容量上限
 * @returns 该目录下发现的有序匹配文件列表
 * @throws {never} 单个子目录不可读或遇软链时安全跳过
 */
function scanDirectoryRuleSpec(
  validatedRoot: ValidatedProjectRoot,
  spec: ProjectDirectoryRuleSpec,
  remainingQuota: number,
): MatchedProjectRuleFile[] {
  if (remainingQuota <= 0) {
    return [];
  }

  const rootDir = resolveSafeProjectDirectoryForScan(
    validatedRoot,
    spec.directoryRelativePath,
  );
  if (!rootDir) {
    return [];
  }

  const presentation = resolveProjectRulePlatformPresentation(spec.platformId);
  const discovered: MatchedProjectRuleFile[] = [];
  const stack: Array<{ directory: string; depth: number }> = [
    {
      directory: rootDir,
      depth: 0,
    },
  ];

  while (stack.length > 0 && discovered.length < remainingQuota) {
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

    entries.sort((left, right) => compareDeterministic(left.name, right.name));

    for (const entry of entries) {
      if (discovered.length >= remainingQuota) {
        break;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(current.directory, entry.name);
      if (entry.isDirectory()) {
        if (
          SKIPPED_DIRECTORY_NAMES.has(entry.name) ||
          current.depth >= MAX_PROJECT_SCAN_DEPTH
        ) {
          continue;
        }
        try {
          const dirStat = fs.lstatSync(fullPath);
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            continue;
          }
          const realDir = fs.realpathSync(fullPath);
          if (!isRealPathWithinRoot(validatedRoot.realRootPath, realDir)) {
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
      if (
        !entry.name.endsWith(spec.extension) ||
        entry.name.length <= spec.extension.length
      ) {
        continue;
      }

      const relativePath = path
        .relative(validatedRoot.projectRootPath, fullPath)
        .split(path.sep)
        .join(POSIX_SEPARATOR);

      try {
        assertSafePosixRelativePath(relativePath);
        const fileStat = fs.lstatSync(fullPath);
        if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
          continue;
        }
        const realFile = fs.realpathSync(fullPath);
        if (!isRealPathWithinRoot(validatedRoot.realRootPath, realFile)) {
          continue;
        }
      } catch {
        continue;
      }

      discovered.push({
        relativePath,
        targetPath: fullPath,
        platformId: spec.platformId,
        platformName: presentation.platformName,
        platformIcon: presentation.platformIcon,
        platformOrder: spec.platformOrder,
        format: spec.format,
      });
    }
  }

  return discovered;
}

/**
 * 按严格白名单只读扫描项目根目录下的所有受支持 AI Agent 规则文件，返回确定性排序结果（按平台顺序 + POSIX 相对路径）。
 * 严禁创建任何目录或改写磁盘文件，严禁跟随符号链接，严格排除 `docs/rules/`、`rules/`、`node_modules/`、`.git/` 等非白名单路径。
 *
 * @param rootPath - 待扫描的项目根目录路径
 * @returns 规范化后的根目录路径与有序白名单候选文件列表
 * @throws {Error} 当项目根目录非法、不存在、非目录或经由符号链接时抛出异常
 */
export function scanProjectRuleFiles(rootPath: string): {
  projectRootPath: string;
  files: MatchedProjectRuleFile[];
} {
  const validatedRoot = assertValidProjectRootDirectory(rootPath);
  const byRelativePath = new Map<string, MatchedProjectRuleFile>();

  for (const spec of PROJECT_RULE_WHITELIST_SPECS) {
    if (byRelativePath.size >= MAX_PROJECT_SCAN_CANDIDATES) {
      break;
    }

    if (spec.kind === "file") {
      const matched = scanSingleFileRuleSpec(validatedRoot, spec);
      if (matched && !byRelativePath.has(matched.relativePath)) {
        byRelativePath.set(matched.relativePath, matched);
      }
      continue;
    }

    const remaining = MAX_PROJECT_SCAN_CANDIDATES - byRelativePath.size;
    const matchedFiles = scanDirectoryRuleSpec(validatedRoot, spec, remaining);
    for (const matched of matchedFiles) {
      if (!byRelativePath.has(matched.relativePath)) {
        byRelativePath.set(matched.relativePath, matched);
      }
    }
  }

  const orderedFiles = [...byRelativePath.values()].sort((left, right) => {
    if (left.platformOrder !== right.platformOrder) {
      return left.platformOrder - right.platformOrder;
    }
    return compareDeterministic(left.relativePath, right.relativePath);
  });

  return {
    projectRootPath: validatedRoot.projectRootPath,
    files: orderedFiles,
  };
}

/**
 * 全局规则目标路径条目（用于同路径冲突判定）。
 */
export interface GlobalRuleTargetEntry {
  readonly id: RuleFileId;
  readonly targetPath: string;
}

/**
 * 通过全部安全与白名单校验、待原子入库的项目规则项。
 */
export interface PreparedScannedProjectRuleImportItem {
  readonly relativePath: string;
  readonly targetPath: string;
  readonly platformId: RulePlatformId;
  readonly platformName: string;
  readonly platformIcon: string;
  readonly format: ScannedProjectRuleFormat;
  readonly content: string;
}

/**
 * 物理文件身份解析函数类型，返回 `<dev>:<ino>` 标识；文件不存在或底层不支持 inode 时返回 `null`。
 */
export type PhysicalFileIdentityResolver = (
  targetPath: string,
) => string | null;

/**
 * 读取目标文件的底层物理身份（`dev:ino`），用于识别大小写不敏感卷别名、硬链接及大小写敏感卷上同名异大小写独立文件。
 * 当目标路径不存在、不可访问或底层文件系统不提供有效 inode（`ino === 0n`）时返回 `null`。
 *
 * @param targetPath - 待解析的文件路径
 * @returns `<dev>:<ino>` 物理标识；不可用时返回 `null`
 * @throws {never} 本函数不主动抛出异常，读取失败时返回 `null`
 */
export function resolvePhysicalFileIdentity(targetPath: string): string | null {
  if (!targetPath || targetPath.trim().length === 0) {
    return null;
  }
  try {
    const stat = fs.statSync(targetPath, { bigint: true });
    if (stat.ino === 0n) {
      return null;
    }
    return `${stat.dev.toString()}:${stat.ino.toString()}`;
  } catch {
    return null;
  }
}

/**
 * 创建单次扫描或导入流程内复用的物理文件身份缓存解析器，避免循环比对中重复调用 `fs.statSync`。
 *
 * @param resolver - 底层物理身份解析函数，默认使用 `resolvePhysicalFileIdentity`
 * @returns 带结果缓存的身份解析函数
 * @throws {never} 本函数不主动抛出异常
 */
function createCachedIdentityResolver(
  resolver: PhysicalFileIdentityResolver = resolvePhysicalFileIdentity,
): PhysicalFileIdentityResolver {
  const cache = new Map<string, string | null>();
  return (targetPath: string): string | null => {
    if (cache.has(targetPath)) {
      return cache.get(targetPath) ?? null;
    }
    const identity = resolver(targetPath);
    cache.set(targetPath, identity);
    return identity;
  };
}

/**
 * 统一判断两条规则文件路径是否指向同一物理规则文件：
 * 1. 当两侧文件均能读取到真实物理文件身份（`${stat.dev}:${stat.ino}`）时，严格以物理身份是否相等为准
 *    （解决区分大小写卷上同名异大小写不同 inode 文件被误合并，同时保留不区分大小写卷与硬链接去重）；
 * 2. 仅当任一侧文件不存在或物理身份不可读时，回退至共享 `pathsEqual(leftPath, rightPath)` 路径比对。
 *
 * @param leftPath - 左侧规则文件路径
 * @param rightPath - 右侧规则文件路径
 * @param resolveIdentity - 可选物理身份解析器（默认读取真实文件 `dev:ino`）
 * @returns 两条路径是否指向同一份规则文件
 * @throws {never} 本函数不主动抛出异常
 */
export function areSameRuleFile(
  leftPath: string,
  rightPath: string,
  resolveIdentity: PhysicalFileIdentityResolver = resolvePhysicalFileIdentity,
): boolean {
  const leftIdentity = resolveIdentity(leftPath);
  const rightIdentity = resolveIdentity(rightPath);
  if (leftIdentity !== null && rightIdentity !== null) {
    return leftIdentity === rightIdentity;
  }
  return pathsEqual(leftPath, rightPath);
}

/**
 * 在已有项目规则与全局规则目标快照中，为白名单扫描候选文件标注 `new` / `already-managed` / `global-conflict` 状态。
 *
 * @param files - 白名单扫描得到的有序候选文件
 * @param existingProjectRecords - 当前数据库中已托管的项目规则记录
 * @param globalRuleTargets - 当前已注册的全局规则目标路径集合
 * @param resolveIdentity - 可选物理文件身份解析器（默认读取真实 `dev:ino`）
 * @returns 带状态标注的有序候选列表
 * @throws {never} 本函数不主动抛出异常
 */
export function classifyScannedProjectCandidates(
  files: readonly MatchedProjectRuleFile[],
  existingProjectRecords: readonly RuleRecord[],
  globalRuleTargets: readonly GlobalRuleTargetEntry[],
  resolveIdentity: PhysicalFileIdentityResolver = resolvePhysicalFileIdentity,
): ScannedProjectRuleCandidate[] {
  const cachedResolveIdentity = createCachedIdentityResolver(resolveIdentity);
  const candidates: ScannedProjectRuleCandidate[] = [];

  for (const file of files) {
    const conflictingGlobal = globalRuleTargets.find((entry) =>
      areSameRuleFile(entry.targetPath, file.targetPath, cachedResolveIdentity),
    );
    if (conflictingGlobal) {
      candidates.push({
        relativePath: file.relativePath,
        targetPath: file.targetPath,
        platformId: file.platformId,
        platformName: file.platformName,
        platformIcon: file.platformIcon,
        format: file.format,
        status: "global-conflict",
        conflictingGlobalRuleId: conflictingGlobal.id,
      });
      continue;
    }

    const existingProject = existingProjectRecords.find(
      (record) =>
        record.scope === "project" &&
        record.targetPath.length > 0 &&
        areSameRuleFile(
          record.targetPath,
          file.targetPath,
          cachedResolveIdentity,
        ),
    );
    if (existingProject) {
      candidates.push({
        relativePath: file.relativePath,
        targetPath: file.targetPath,
        platformId: file.platformId,
        platformName: file.platformName,
        platformIcon: file.platformIcon,
        format: file.format,
        status: "already-managed",
        existingRuleId: existingProject.id,
      });
      continue;
    }

    candidates.push({
      relativePath: file.relativePath,
      targetPath: file.targetPath,
      platformId: file.platformId,
      platformName: file.platformName,
      platformIcon: file.platformIcon,
      format: file.format,
      status: "new",
    });
  }

  return candidates;
}

/**
 * 批量校验待纳管项目规则的相对路径清单：
 * 1. 二次校验项目根目录、相对路径安全与严格白名单；
 * 2. 校验每条路径无符号链接且物理路径未逃逸项目根；
 * 3. 命中全局规则同一文件冲突时直接 fail-closed 抛错拒绝重复纳管；
 * 4. 已被项目规则托管或与本批次先前项指向同一物理文件（`areSameRuleFile`）的条目去重记入 `skipped`；
 * 5. 以严格 UTF-8 只读读取待入库文件正文（绝不改写磁盘原文件）。
 *
 * @param input - 批量纳管输入参数
 * @param existingProjectRecords - 当前数据库中已托管的项目规则记录
 * @param globalRuleTargets - 当前已注册的全局规则目标路径集合
 * @param resolveIdentity - 可选物理文件身份解析器（默认读取真实 `dev:ino`）
 * @returns 已通过全部校验的待入库项与跳过项
 * @throws {Error} 当根目录非法、路径不在白名单、遇软链/越界、非法 UTF-8 或命中全局规则冲突时抛出异常
 */
export function prepareScannedProjectImportItems(
  input: ImportScannedProjectRulesInput,
  existingProjectRecords: readonly RuleRecord[],
  globalRuleTargets: readonly GlobalRuleTargetEntry[],
  resolveIdentity: PhysicalFileIdentityResolver = resolvePhysicalFileIdentity,
): {
  projectRootPath: string;
  projectDisplayName: string;
  itemsToImport: PreparedScannedProjectRuleImportItem[];
  skipped: ImportScannedProjectRulesSkippedItem[];
} {
  if (!Array.isArray(input.relativePaths) || input.relativePaths.length === 0) {
    throw new Error(
      "Importing scanned project rules requires at least one relativePath",
    );
  }

  const validatedRoot = assertValidProjectRootDirectory(input.rootPath);
  const customProjectName = input.projectName?.trim() ?? "";
  let projectDisplayName = customProjectName;
  if (projectDisplayName.length === 0) {
    projectDisplayName =
      path.basename(validatedRoot.projectRootPath) || "Project";
  }

  const cachedResolveIdentity = createCachedIdentityResolver(resolveIdentity);
  const seenRelativePaths = new Set<string>();
  const itemsToImport: PreparedScannedProjectRuleImportItem[] = [];
  const skipped: ImportScannedProjectRulesSkippedItem[] = [];

  for (const rawRelativePath of input.relativePaths) {
    const relativePath = assertSafePosixRelativePath(rawRelativePath);
    if (seenRelativePaths.has(relativePath)) {
      continue;
    }
    seenRelativePaths.add(relativePath);

    const matched = matchProjectRuleWhitelistPath(relativePath);
    if (!matched) {
      throw new Error(
        `Project rule path is not in the supported whitelist: ${relativePath}`,
      );
    }

    const targetPath = assertSafeProjectRuleTargetFile(
      validatedRoot,
      relativePath,
    );

    const conflictingGlobal = globalRuleTargets.find((entry) =>
      areSameRuleFile(entry.targetPath, targetPath, cachedResolveIdentity),
    );
    if (conflictingGlobal) {
      throw new Error(
        `Project rule "${relativePath}" conflicts with global rule "${conflictingGlobal.id}". Manage it directly in Global Rules instead.`,
      );
    }

    const existingProject = existingProjectRecords.find(
      (record) =>
        record.scope === "project" &&
        record.targetPath.length > 0 &&
        areSameRuleFile(record.targetPath, targetPath, cachedResolveIdentity),
    );
    if (existingProject) {
      skipped.push({
        relativePath,
        reason: "already-managed",
        ruleId: existingProject.id,
      });
      continue;
    }

    const isSameBatchDuplicate = itemsToImport.some((item) =>
      areSameRuleFile(item.targetPath, targetPath, cachedResolveIdentity),
    );
    if (isSameBatchDuplicate) {
      skipped.push({
        relativePath,
        reason: "already-managed",
      });
      continue;
    }

    const content = readProjectRuleFileStrictUtf8(targetPath);
    itemsToImport.push({
      relativePath,
      targetPath,
      platformId: matched.platformId,
      platformName: matched.platformName,
      platformIcon: matched.platformIcon,
      format: matched.format,
      content,
    });
  }

  return {
    projectRootPath: validatedRoot.projectRootPath,
    projectDisplayName,
    itemsToImport,
    skipped,
  };
}
