import fs from "node:fs";
import path from "node:path";

import {
  isRuleFileId,
  MARKET_DEFAULTS,
  type CommunityPackageShareKind,
  type CommunityShareLicense,
  type CommunityShareLocalRecord,
  type PluginLibraryEntry,
  type RuleFileId,
} from "@prompthub/shared/types";

import {
  normalizeOptionalPackageBranch,
  normalizeOptionalPackageSubpath,
  parseStandalonePackageAssetPath,
  parseStandaloneRuleAssetPath,
  readStandalonePluginShareDirectory,
  readStandaloneRuleShareFile,
  readStandaloneSkillShareDirectory,
  resolveSecureEdgeEndpoint,
  sanitizeAutoPackageDescription,
  StandaloneShareAssetError,
} from "../community-share";
import { PromptDB, SkillDB } from "../database";
import { CoreMcpLibraryService } from "../mcp-library";
import { CorePluginLibraryService } from "../plugin-library";
import { coreRulesWorkspaceService } from "../rules-workspace-default";
import { getConfigDir } from "../runtime-paths";
import { resolveMcpServerIds } from "./mcp-utils";
import {
  findRankedMatches,
  findSkillMatches,
  hasExactSearchMatch,
  resolvePromptIdentifier,
  resolveRuleIdentifier,
} from "./select";
import {
  CliError,
  EXIT_CODES,
  type CliContext,
  type CliDatabaseHooks,
} from "./types";

const MARKET_PREFERENCES_FILENAME = "market-preferences.json";

/** CLI `share rule` 解析结果（支持工作区纳管规则与本地规则文件直投）。 */
export type ResolvedShareRuleTarget =
  | {
      source: "workspace";
      assetId: RuleFileId;
    }
  | {
      source: "file";
      assetId: string;
      filePath: string;
      fileName: string;
      content: string;
      targetFormat?: string;
    };

/** CLI `share skill` / `share plugin` 解析结果（支持托管资产与本地目录直投）。 */
export interface ResolvedSharePackageTarget {
  kind: CommunityPackageShareKind;
  source: "managed" | "directory";
  assetId: string;
  name: string;
  description: string;
  packageDir: string;
  sourceUrl?: string;
  branch?: string;
  subpath?: string;
  defaultTags?: string[];
  defaultAuthor?: string;
  defaultLicense?: CommunityShareLicense;
}

function isExplicitFilesystemPath(identifier: string): boolean {
  const trimmed = identifier.trim();
  return (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith(".\\") ||
    trimmed.startsWith("..\\") ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  );
}

function lstatSafe(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw new CliError(
      "IO_ERROR",
      `无法访问路径: ${targetPath}`,
      EXIT_CODES.IO,
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }
}

function mapStandaloneAssetError(error: unknown): never {
  if (error instanceof CliError) {
    throw error;
  }
  if (error instanceof StandaloneShareAssetError) {
    if (error.reason === "not_found") {
      throw new CliError("NOT_FOUND", error.message, EXIT_CODES.NOT_FOUND);
    }
    if (error.reason === "security_blocked") {
      throw new CliError(
        "SHARE_SECURITY_BLOCKED",
        error.message,
        EXIT_CODES.CONFLICT,
        error.suggestion ? { suggestion: error.suggestion } : undefined,
      );
    }
    if (error.reason === "usage") {
      throw new CliError("USAGE_ERROR", error.message, EXIT_CODES.USAGE);
    }
    throw new CliError("IO_ERROR", error.message, EXIT_CODES.IO);
  }
  throw error;
}

function readStandaloneRuleFile(
  rawFilePath: string,
): Extract<ResolvedShareRuleTarget, { source: "file" }> {
  try {
    const file = readStandaloneRuleShareFile(rawFilePath);
    return {
      source: "file",
      ...file,
    };
  } catch (error) {
    mapStandaloneAssetError(error);
  }
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readStandaloneSkillDirectory(
  rawDirPath: string,
): ResolvedSharePackageTarget {
  try {
    const target = readStandaloneSkillShareDirectory(rawDirPath);
    return {
      ...target,
      source: "directory",
    };
  } catch (error) {
    mapStandaloneAssetError(error);
  }
}

function readStandalonePluginDirectory(
  rawDirPath: string,
): ResolvedSharePackageTarget {
  try {
    const target = readStandalonePluginShareDirectory(rawDirPath);
    return {
      ...target,
      source: "directory",
    };
  } catch (error) {
    mapStandaloneAssetError(error);
  }
}

function buildManagedPluginTarget(
  plugin: PluginLibraryEntry,
): ResolvedSharePackageTarget {
  const packageDir =
    plugin.localPackagePath ??
    plugin.localRepositoryPath ??
    plugin.managedPath;
  if (!packageDir || !fs.existsSync(packageDir)) {
    throw new CliError(
      "NOT_FOUND",
      `Plugin 本地包目录不存在: ${plugin.name}`,
      EXIT_CODES.NOT_FOUND,
    );
  }
  return {
    kind: "plugin",
    source: "managed",
    assetId: plugin.id,
    name: plugin.displayName || plugin.name,
    description: sanitizeAutoPackageDescription(plugin.description),
    packageDir,
    sourceUrl:
      plugin.repository ?? plugin.source.url ?? plugin.source.repository,
    branch: normalizeOptionalPackageBranch(plugin.source.branch),
    subpath: normalizeOptionalPackageSubpath(plugin.source.packagePath),
    defaultTags: plugin.tags,
    defaultAuthor: asNonEmptyString(plugin.author?.name),
  };
}

/**
 * 解析 `prompthub share prompt <id|标题|关键词>` 的目标 Prompt ID。
 */
export async function resolveSharePromptAsset(
  context: CliContext,
  databaseHooks: CliDatabaseHooks,
  identifier: string | undefined,
): Promise<{ promptDb: PromptDB; assetId: string }> {
  const db = databaseHooks.initDatabase();
  const promptDb = new PromptDB(db);
  const prompt = await resolvePromptIdentifier(context, promptDb, identifier);
  return { promptDb, assetId: prompt.id };
}

/**
 * 解析 `prompthub share mcp <id|名称>` 的目标 MCP Server ID。
 */
export async function resolveShareMcpAsset(
  context: CliContext,
  databaseHooks: CliDatabaseHooks,
  identifier: string,
): Promise<{ mcpLibrary: CoreMcpLibraryService; assetId: string }> {
  const db = databaseHooks.initDatabase();
  const mcpLibrary = new CoreMcpLibraryService({ database: db });
  const exact = mcpLibrary.getServer(identifier);
  if (exact !== null) {
    return { mcpLibrary, assetId: exact.id };
  }
  const ids = await resolveMcpServerIds(context, mcpLibrary, [identifier]);
  const resolved = mcpLibrary.getServer(ids[0]);
  if (resolved === null) {
    throw new CliError(
      "NOT_FOUND",
      `MCP 服务不存在: ${identifier}`,
      EXIT_CODES.NOT_FOUND,
    );
  }
  return { mcpLibrary, assetId: resolved.id };
}

/**
 * 解析 `prompthub share rule <id|名称|文件路径>`（支持工作区规则与本地规则文件直投）。
 */
export async function resolveShareRuleAsset(
  context: CliContext,
  identifier: string,
): Promise<ResolvedShareRuleTarget> {
  if (isRuleFileId(identifier)) {
    await coreRulesWorkspaceService.bootstrapRuleWorkspace();
    return { source: "workspace", assetId: identifier };
  }
  const diskStat = lstatSafe(path.resolve(identifier));
  if (diskStat !== null) {
    return readStandaloneRuleFile(identifier);
  }
  if (isExplicitFilesystemPath(identifier)) {
    throw new CliError(
      "NOT_FOUND",
      `规则文件不存在: ${identifier}`,
      EXIT_CODES.NOT_FOUND,
    );
  }
  await coreRulesWorkspaceService.bootstrapRuleWorkspace();
  const ruleId = await resolveRuleIdentifier(context, identifier);
  return { source: "workspace", assetId: ruleId };
}

/**
 * 解析 `prompthub share skill <id|名称|本地目录路径>`（支持已托管 Skill 与本地目录直投）。
 */
export function resolveShareSkillAsset(
  databaseHooks: CliDatabaseHooks,
  identifier: string,
): ResolvedSharePackageTarget {
  if (isExplicitFilesystemPath(identifier)) {
    return readStandaloneSkillDirectory(identifier);
  }
  const db = databaseHooks.initDatabase();
  const skillDb = new SkillDB(db);
  const exact = skillDb.getById(identifier) ?? skillDb.getByName(identifier);
  if (exact !== null) {
    if (!exact.local_repo_path || !fs.existsSync(exact.local_repo_path)) {
      throw new CliError(
        "NOT_FOUND",
        `Skill 本地包目录不存在: ${exact.name}`,
        EXIT_CODES.NOT_FOUND,
      );
    }
    return {
      kind: "skill",
      source: "managed",
      assetId: exact.id,
      name: exact.name,
      description: sanitizeAutoPackageDescription(exact.description),
      packageDir: exact.local_repo_path,
      sourceUrl: exact.source_url ?? undefined,
      branch: normalizeOptionalPackageBranch(exact.source_branch),
      subpath: normalizeOptionalPackageSubpath(exact.source_directory),
      defaultTags: exact.tags,
      defaultAuthor: asNonEmptyString(exact.author),
    };
  }

  if (lstatSafe(path.resolve(identifier)) !== null) {
    return readStandaloneSkillDirectory(identifier);
  }

  const matches = findSkillMatches(skillDb.getAll(), identifier);
  if (matches.length === 0) {
    throw new CliError(
      "NOT_FOUND",
      `Skill 不存在或本地目录未找到: ${identifier}`,
      EXIT_CODES.NOT_FOUND,
    );
  }
  if (matches.length > 1) {
    throw new CliError(
      "CONFLICT",
      `Skill 查询匹配多个结果: ${identifier}`,
      EXIT_CODES.CONFLICT,
      {
        candidates: matches.map((item) => ({ id: item.id, name: item.name })),
      },
    );
  }
  const skill = matches[0];
  if (!skill.local_repo_path || !fs.existsSync(skill.local_repo_path)) {
    throw new CliError(
      "NOT_FOUND",
      `Skill 本地包目录不存在: ${skill.name}`,
      EXIT_CODES.NOT_FOUND,
    );
  }
  return {
    kind: "skill",
    source: "managed",
    assetId: skill.id,
    name: skill.name,
    description: sanitizeAutoPackageDescription(skill.description),
    packageDir: skill.local_repo_path,
    sourceUrl: skill.source_url ?? undefined,
    branch: normalizeOptionalPackageBranch(skill.source_branch),
    subpath: normalizeOptionalPackageSubpath(skill.source_directory),
    defaultTags: skill.tags,
    defaultAuthor: asNonEmptyString(skill.author),
  };
}

/**
 * 解析 `prompthub share plugin <id|名称|本地目录路径>`（支持已托管 Plugin 与本地目录直投）。
 */
export function resolveSharePluginAsset(
  databaseHooks: CliDatabaseHooks,
  identifier: string,
): ResolvedSharePackageTarget {
  if (isExplicitFilesystemPath(identifier)) {
    return readStandalonePluginDirectory(identifier);
  }
  databaseHooks.initDatabase();
  const pluginService = new CorePluginLibraryService({
    materializePackages: true,
  });
  const plugins = pluginService.read().plugins;
  const exact = plugins.find(
    (entry) => entry.id === identifier || entry.name === identifier,
  );
  if (exact !== undefined) {
    return buildManagedPluginTarget(exact);
  }

  if (lstatSafe(path.resolve(identifier)) !== null) {
    return readStandalonePluginDirectory(identifier);
  }

  const matches = findRankedMatches(
    plugins,
    identifier,
    (entry) => [entry.id, entry.name, entry.displayName, entry.description],
    (entry) => entry.displayName || entry.name,
  );
  const exactInsensitive = matches.filter((entry) =>
    hasExactSearchMatch([entry.id, entry.name, entry.displayName], identifier),
  );
  if (matches.length === 1 || exactInsensitive.length === 1) {
    return buildManagedPluginTarget(exactInsensitive[0] ?? matches[0]);
  }
  if (matches.length === 0) {
    throw new CliError(
      "NOT_FOUND",
      `Plugin 不存在或本地目录未找到: ${identifier}`,
      EXIT_CODES.NOT_FOUND,
    );
  }
  throw new CliError(
    "CONFLICT",
    `Plugin 查询匹配多个结果: ${identifier}`,
    EXIT_CODES.CONFLICT,
    {
      candidates: matches.map((entry) => ({
        id: entry.id,
        name: entry.name,
        displayName: entry.displayName,
      })),
    },
  );
}

/**
 * 根据本地台账记录重新定位原始资产，供 `prompthub share update <shareId>` 自动重新扫描。
 */
export async function resolveRecordedAssetForUpdate(
  record: CommunityShareLocalRecord,
  databaseHooks: CliDatabaseHooks,
): Promise<
  | { kind: "prompt"; promptDb: PromptDB; assetId: string }
  | { kind: "mcp"; mcpLibrary: CoreMcpLibraryService; assetId: string }
  | { kind: "rule"; ruleTarget: ResolvedShareRuleTarget }
  | { kind: "skill"; packageTarget: ResolvedSharePackageTarget }
  | { kind: "plugin"; packageTarget: ResolvedSharePackageTarget }
> {
  if (record.kind === "prompt") {
    const db = databaseHooks.initDatabase();
    const promptDb = new PromptDB(db);
    if (promptDb.getById(record.assetId) === null) {
      throw new CliError(
        "NOT_FOUND",
        `本地源 Prompt 已不存在，无法更新分享 ${record.shareId}: ${record.assetId}`,
        EXIT_CODES.NOT_FOUND,
      );
    }
    return { kind: "prompt", promptDb, assetId: record.assetId };
  }

  if (record.kind === "mcp") {
    const db = databaseHooks.initDatabase();
    const mcpLibrary = new CoreMcpLibraryService({ database: db });
    if (mcpLibrary.getServer(record.assetId) === null) {
      throw new CliError(
        "NOT_FOUND",
        `本地源 MCP 服务已不存在，无法更新分享 ${record.shareId}: ${record.assetId}`,
        EXIT_CODES.NOT_FOUND,
      );
    }
    return { kind: "mcp", mcpLibrary, assetId: record.assetId };
  }

  if (record.kind === "rule") {
    const standaloneRulePath = parseStandaloneRuleAssetPath(record.assetId);
    if (standaloneRulePath !== null) {
      return {
        kind: "rule",
        ruleTarget: readStandaloneRuleFile(standaloneRulePath),
      };
    }
    if (!isRuleFileId(record.assetId)) {
      throw new CliError(
        "USAGE_ERROR",
        `分享记录 ${record.shareId} 的源规则标识无效: ${record.assetId}`,
        EXIT_CODES.USAGE,
      );
    }
    await coreRulesWorkspaceService.bootstrapRuleWorkspace();
    return {
      kind: "rule",
      ruleTarget: { source: "workspace", assetId: record.assetId },
    };
  }

  if (record.kind === "skill") {
    const standaloneDir = parseStandalonePackageAssetPath(record.assetId);
    if (standaloneDir !== null) {
      return {
        kind: "skill",
        packageTarget: readStandaloneSkillDirectory(standaloneDir),
      };
    }
    const db = databaseHooks.initDatabase();
    const skillDb = new SkillDB(db);
    const skill = skillDb.getById(record.assetId);
    if (skill === null) {
      throw new CliError(
        "NOT_FOUND",
        `本地源 Skill 已不存在，无法更新分享 ${record.shareId}: ${record.assetId}`,
        EXIT_CODES.NOT_FOUND,
      );
    }
    if (!skill.local_repo_path || !fs.existsSync(skill.local_repo_path)) {
      throw new CliError(
        "NOT_FOUND",
        `Skill 本地包目录不存在: ${skill.name}`,
        EXIT_CODES.NOT_FOUND,
      );
    }
    return {
      kind: "skill",
      packageTarget: {
        kind: "skill",
        source: "managed",
        assetId: skill.id,
        name: skill.name,
        description: sanitizeAutoPackageDescription(skill.description),
        packageDir: skill.local_repo_path,
        sourceUrl: skill.source_url ?? undefined,
        branch: normalizeOptionalPackageBranch(skill.source_branch),
        subpath: normalizeOptionalPackageSubpath(skill.source_directory),
        defaultTags: skill.tags,
        defaultAuthor: asNonEmptyString(skill.author),
      },
    };
  }

  const standalonePluginDir = parseStandalonePackageAssetPath(record.assetId);
  if (standalonePluginDir !== null) {
    return {
      kind: "plugin",
      packageTarget: readStandalonePluginDirectory(standalonePluginDir),
    };
  }
  databaseHooks.initDatabase();
  const pluginService = new CorePluginLibraryService({
    materializePackages: true,
  });
  const plugin = pluginService
    .read()
    .plugins.find((entry) => entry.id === record.assetId);
  if (plugin === undefined) {
    throw new CliError(
      "NOT_FOUND",
      `本地源 Plugin 已不存在，无法更新分享 ${record.shareId}: ${record.assetId}`,
      EXIT_CODES.NOT_FOUND,
    );
  }
  return {
    kind: "plugin",
    packageTarget: buildManagedPluginTarget(plugin),
  };
}

/**
 * 按优先级解析社区分享边缘服务根地址：
 * 1. CLI `--service-url` 显式参数
 * 2. 环境变量 `PROMPTHUB_COMMUNITY_SHARE_API_URL`
 * 3. `<userData>/config/market-preferences.json` 中的 `edgeBaseUrl`
 * 4. 环境变量 `PROMPTHUB_MARKET_EDGE_URL` 或默认官方边缘服务地址
 */
export function resolveShareServiceBaseUrl(explicitServiceUrl?: string): string {
  if (explicitServiceUrl !== undefined) {
    const trimmed = explicitServiceUrl.trim();
    if (trimmed.length === 0) {
      throw new CliError(
        "USAGE_ERROR",
        "--service-url 不能为空",
        EXIT_CODES.USAGE,
      );
    }
    try {
      return resolveSecureEdgeEndpoint(trimmed).baseUrl;
    } catch (error) {
      throw new CliError(
        "USAGE_ERROR",
        error instanceof Error ? error.message : String(error),
        EXIT_CODES.USAGE,
      );
    }
  }

  const shareEnv = process.env.PROMPTHUB_COMMUNITY_SHARE_API_URL?.trim();
  if (shareEnv && shareEnv.length > 0) {
    return shareEnv;
  }

  const prefsPath = path.join(getConfigDir(), MARKET_PREFERENCES_FILENAME);
  if (fs.existsSync(prefsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(prefsPath, "utf8")) as {
        edgeBaseUrl?: unknown;
      };
      if (
        typeof parsed.edgeBaseUrl === "string" &&
        parsed.edgeBaseUrl.trim().length > 0
      ) {
        return parsed.edgeBaseUrl.trim();
      }
    } catch {
      // Ignore malformed preferences file and fall back to env/default edge URL.
    }
  }

  const marketEnv = process.env.PROMPTHUB_MARKET_EDGE_URL?.trim();
  if (marketEnv && marketEnv.length > 0) {
    return marketEnv;
  }

  return MARKET_DEFAULTS.DEFAULT_EDGE_BASE_URL;
}
