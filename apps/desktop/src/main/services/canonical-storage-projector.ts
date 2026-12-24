import { SkillStorageDB as SkillDB } from "@prompthub/core/skill-storage";
import { collectGenerationResources } from "@prompthub/core/generation-storage";
import crypto from "crypto";
import fs from "fs";
import path from "path";

import {
  getDataDir,
  getMcpLibraryFilePath,
  getRuntimeStorageContext,
  LEGACY_LAYOUT_EPOCH,
  readMcpLibraryRecoverySource,
  copyMcpHistoricalContents,
  exportMcpStorageSnapshot,
  MCP_STORAGE_SNAPSHOT_FILE,
  collectPromptCanonicalGraph,
  getUserDataPath,
  materializeCanonicalStorageShadow,
  resolveDisplayedRuleFileName,
  resolveManagedPromptMediaSource,
  resolveRuntimeStorageContext,
  ruleGroupForKnownId,
  stageCanonicalStorageDatabase,
  type CanonicalGenerationShadowInput,
  type CanonicalAgentProviderShadowInput,
  type CanonicalPluginShadowInput,
  type CanonicalSkillShadowInput,
  type MaterializeCanonicalStorageShadowResult,
  type MissingPromptMediaWarning,
  type PromptMediaSourceResolution,
  type RuntimeStorageContext,
  type StageCanonicalStorageDatabaseResult,
} from "@prompthub/core";
import { PluginStorage } from "@prompthub/core/plugin-storage";
import {
  AgentProviderProfileDB,
  SkillDB as LegacySkillDB,
  FolderDB,
  PromptDB,
  McpDB,
  RuleDB,
  cleanupOwnedTemporaryDatabase,
  createOwnedTemporaryDatabasePath,
} from "@prompthub/db";
import type {
  McpLibraryFile,
  PluginLibraryEntry,
  PluginVersion,
  RuleFileContent,
} from "@prompthub/shared/types";

import type DatabaseAdapter from "../database/sqlite";

const MAX_PACKAGE_FILES = 50_000;
const MAX_PACKAGE_BYTES = 10 * 1024 * 1024 * 1024;
const MAX_DOMAIN_RESOURCES = 100_000;
const MAX_RULE_FILE_BYTES = 16 * 1024 * 1024;
const IGNORED_PACKAGE_DIRECTORIES = new Set([
  ".git",
  ".package-lifecycle",
  "node_modules",
  ".venv",
  "__pycache__",
  ".cache",
]);

export interface CanonicalStorageProjectorOptions {
  database: DatabaseAdapter.Database;
  targetPath: string;
  activeRoot?: string;
  readRules?: () => RuleFileContent[];
  skills?: readonly CanonicalSkillShadowInput[];
  mcpLibrary?: McpLibraryFile;
  mcpResourceBundles?: readonly string[];
  mcpHistorySourcePath?: string;
  includeMcpSnapshot?: boolean;
  plugins?: readonly PluginLibraryEntry[];
  pluginVersions?: ReadonlyMap<string, readonly PluginVersion[]>;
  generations?: readonly CanonicalGenerationShadowInput[];
  agentProviders?: readonly CanonicalAgentProviderShadowInput[];
  deviceId?: string;
  operationalSourceDatabasePath?: string;
  publishedCanonicalRootPath?: string;
  resolvePromptMediaSource?: (
    prompt: unknown,
    kind: "image" | "video",
    reference: string,
  ) => PromptMediaSourceResolution;
  onMissingPromptMedia?: (warning: MissingPromptMediaWarning) => void;
}

export interface CanonicalStorageProjectionResult {
  targetPath: string;
  verificationDatabasePath: string;
  materialized: MaterializeCanonicalStorageShadowResult;
  stagedDatabase: StageCanonicalStorageDatabaseResult;
}

function compareText(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}
function hasAdoptedMcp(database: DatabaseAdapter.Database): boolean {
  return Boolean(
    database.get(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      "mcp_storage_state",
    ) && new McpDB(database).state()?.adoptedAt,
  );
}

function assertSafeDirectory(rootPath: string): string {
  const stats = fs.lstatSync(rootPath);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(
      `Canonical package source is not a regular directory: ${rootPath}`,
    );
  }
  return path.resolve(rootPath);
}

function collectPackageFiles(rootPath: string): Array<{
  path: string;
  sourcePath: string;
}> {
  const root = assertSafeDirectory(rootPath);
  const files: Array<{ path: string; sourcePath: string }> = [];
  const queue = [root];
  let totalBytes = 0;
  while (queue.length > 0) {
    const directory = queue.shift();
    if (!directory) break;
    const entries = fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => compareText(left.name, right.name));
    for (const entry of entries) {
      if (IGNORED_PACKAGE_DIRECTORIES.has(entry.name)) continue;
      const sourcePath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Canonical package source contains a symbolic link: ${sourcePath}`,
        );
      }
      if (entry.isDirectory()) {
        queue.push(sourcePath);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(
          `Canonical package source contains a special file: ${sourcePath}`,
        );
      }
      const size = fs.statSync(sourcePath).size;
      totalBytes += size;
      if (files.length >= MAX_PACKAGE_FILES || totalBytes > MAX_PACKAGE_BYTES) {
        throw new Error("Canonical package source exceeds bounded scan limits");
      }
      files.push({
        path: path.relative(root, sourcePath).split(path.sep).join("/"),
        sourcePath,
      });
    }
  }
  return files.sort((left, right) => compareText(left.path, right.path));
}

function collectSkills(
  database: DatabaseAdapter.Database,
): CanonicalSkillShadowInput[] {
  // Bootstrap projection can precede payload migration; current profiles use only the file owner.
  const migrated = database.get(
    "SELECT name FROM schema_migrations WHERE name = ?",
    "skill-payload-files-v1",
  );
  const skillDb = migrated
    ? new SkillDB(database)
    : new LegacySkillDB(database);
  const skills = skillDb.getAll();
  if (skills.length > MAX_DOMAIN_RESOURCES) {
    throw new Error("Canonical Skill inventory exceeds bounded scan limits");
  }
  return skills.map((skill) => ({
    skill,
    versions: skillDb.getVersions(skill.id),
    packageFiles:
      skill.local_repo_path && fs.existsSync(skill.local_repo_path)
        ? collectPackageFiles(skill.local_repo_path)
        : [],
  }));
}

function readOptionalRuleFile(filePath: string): string | undefined {
  try {
    const stats = fs.lstatSync(filePath);
    if (
      !stats.isFile() ||
      stats.isSymbolicLink() ||
      stats.size > MAX_RULE_FILE_BYTES
    ) {
      throw new Error(`Canonical Rule source is invalid: ${filePath}`);
    }
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function readRequiredRuleFile(filePath: string): string {
  const content = readOptionalRuleFile(filePath);
  if (content === undefined) {
    throw new Error(`Canonical Rule version source is missing: ${filePath}`);
  }
  return content;
}

export function collectPortableRules(
  database: DatabaseAdapter.Database,
): RuleFileContent[] {
  const ruleDb = new RuleDB(database);
  const records = ruleDb.getAll();
  if (records.length > MAX_DOMAIN_RESOURCES) {
    throw new Error("Canonical Rule inventory exceeds bounded scan limits");
  }
  let versionCount = 0;
  const rules: RuleFileContent[] = [];
  for (const record of records) {
    const managedContent = readOptionalRuleFile(record.managedPath);
    const versions = ruleDb
      .getVersions(record.id)
      .sort((left, right) => left.version - right.version);
    const isUnmaterializedPlaceholder =
      record.syncStatus === "target-missing" &&
      record.currentVersion === 0 &&
      record.scope === "global" &&
      managedContent === undefined &&
      versions.length === 0;
    if (isUnmaterializedPlaceholder) continue;
    versionCount += versions.length;
    if (versionCount > MAX_DOMAIN_RESOURCES) {
      throw new Error(
        "Canonical Rule version inventory exceeds bounded scan limits",
      );
    }
    rules.push({
      id: record.id,
      platformId: record.platformId,
      platformName: record.platformName,
      platformIcon: record.platformIcon,
      platformDescription: record.platformDescription,
      name: resolveDisplayedRuleFileName(
        record.canonicalFileName,
        record.targetPath,
      ),
      description: record.description,
      path: record.targetPath,
      targetPath: record.targetPath,
      managedPath: record.managedPath,
      projectRootPath: record.projectRootPath ?? null,
      exists: record.syncStatus !== "target-missing",
      group:
        record.scope === "project"
          ? "workspace"
          : ruleGroupForKnownId(record.id),
      syncStatus: record.syncStatus,
      content: managedContent ?? readRequiredRuleFile(record.managedPath),
      versions: versions.map((version) => ({
        id: version.id,
        savedAt: version.createdAt,
        content: readRequiredRuleFile(version.filePath),
        source: version.source,
      })),
    });
  }
  return rules;
}

function collectPlugins(
  plugins: readonly PluginLibraryEntry[],
  versions: ReadonlyMap<string, readonly PluginVersion[]>,
): CanonicalPluginShadowInput[] {
  if (plugins.length > MAX_DOMAIN_RESOURCES) {
    throw new Error("Canonical Plugin inventory exceeds bounded scan limits");
  }
  return plugins.map((plugin) => {
    const sourcePath =
      plugin.localPackagePath ||
      plugin.source.localPackagePath ||
      plugin.managedPath ||
      plugin.localRepositoryPath ||
      plugin.source.localRepositoryPath;
    return {
      plugin,
      versions: versions.get(plugin.id) ?? [],
      packageFiles:
        sourcePath && fs.existsSync(sourcePath)
          ? collectPackageFiles(sourcePath)
          : [],
    };
  });
}

const MEDIA_KIND_IMAGE = "image" as const;
const MANAGED_IMAGES_DIR_NAME = "images";
const MANAGED_VIDEOS_DIR_NAME = "videos";
const CANONICAL_ASSETS_DIR_NAME = "assets";
const MEDIA_ROOT_ESCAPE_ERROR_MESSAGE =
  "Managed prompt media root escapes boundary";
const MISSING_PROMPT_MEDIA_WARN_MESSAGE =
  "[canonical-storage] Skipped missing prompt media source during snapshot materialization";

/**
 * 获取当前投影所对应的存储上下文：显式传入 `activeRoot` 时直接按该根目录解析实际布局，
 * 避免关闭数据库直接建点时受默认运行时路径缓存影响；未传入时沿用当前运行时存储上下文。
 *
 * @param activeRoot - 可选的活动存储根目录
 * @returns 已解析的运行时存储上下文
 * @throws {Error} 根目录布局状态损坏或存在混合布局冲突时抛出
 */
function resolveProjectorStorageContext(
  activeRoot?: string,
): RuntimeStorageContext {
  if (activeRoot !== undefined) {
    return resolveRuntimeStorageContext(activeRoot);
  }

  return getRuntimeStorageContext();
}

/**
 * 按当前存储布局解析受管媒体目录中的本地媒体文件，并执行可信根边界与软链校验。
 * 旧布局（`layoutEpoch === 0`）受管媒体位于 `<activeRoot>/images` 与 `<activeRoot>/videos`，
 * 必须以 `activeRoot` 作为可信边界起点并严格限定仅允许这两个受管子目录；
 * 新布局（`layoutEpoch === 1`）继续以 `data` 作为可信边界并限定为 `<data>/assets/{images,videos}`。
 * 仅在路径合法且磁盘上确认缺失（`ENOENT`）时返回缺失状态，符号链接、目录、越界与权限错误一律抛错阻断。
 *
 * @param storageContext - 当前活动工作区已解析的存储上下文
 * @param kind - 媒体类型（`image` 或 `video`）
 * @param reference - 逻辑相对媒体引用
 * @returns 校验后的存在路径或确认缺失状态
 * @throws {Error} 媒体根目录越界、路径穿越、命中软链/非普通文件或文件系统权限异常时抛出
 */
function resolvePromptMediaSourceForContext(
  storageContext: RuntimeStorageContext,
  kind: "image" | "video",
  reference: string,
): PromptMediaSourceResolution {
  let mediaRoot = storageContext.videosPath;
  let managedMediaDirName = MANAGED_VIDEOS_DIR_NAME;
  if (kind === MEDIA_KIND_IMAGE) {
    mediaRoot = storageContext.imagesPath;
    managedMediaDirName = MANAGED_IMAGES_DIR_NAME;
  }

  let boundaryRoot = storageContext.dataPath;
  let expectedMediaRoot = path.join(
    storageContext.dataPath,
    CANONICAL_ASSETS_DIR_NAME,
    managedMediaDirName,
  );
  if (storageContext.layoutEpoch === LEGACY_LAYOUT_EPOCH) {
    // 旧布局尚未迁移到 data/assets，媒体直接位于 activeRoot 下；仍强制核对确切受管子目录，绝不放宽到任意路径。
    boundaryRoot = storageContext.activeRoot;
    expectedMediaRoot = path.join(
      storageContext.activeRoot,
      managedMediaDirName,
    );
  }

  if (path.resolve(mediaRoot) !== path.resolve(expectedMediaRoot)) {
    throw new Error(MEDIA_ROOT_ESCAPE_ERROR_MESSAGE);
  }

  return resolveManagedPromptMediaSource(mediaRoot, reference, {
    boundaryRoot,
  });
}

/**
 * 构造默认受管媒体解析函数，供 canonical 投影阶段按当前工作区实际布局校验并读取媒体文件。
 *
 * @param activeRoot - 可选的活动存储根目录
 * @returns 绑定目标存储上下文的受管媒体解析器
 * @throws {Error} 内部解析遇到非法布局、路径越界、软链或权限异常时抛出
 */
function createDefaultPromptMediaSourceResolver(
  activeRoot?: string,
): (
  prompt: unknown,
  kind: "image" | "video",
  reference: string,
) => PromptMediaSourceResolution {
  return (_prompt, kind, reference) => {
    const storageContext = resolveProjectorStorageContext(activeRoot);
    return resolvePromptMediaSourceForContext(storageContext, kind, reference);
  };
}

/**
 * 记录 canonical 投影期间跳过的磁盘缺失本地媒体结构化告警，严格禁止输出宿主机绝对路径。
 *
 * @param warning - 脱敏缺失媒体告警详情
 * @throws {never} 本函数不主动抛出异常
 */
function logMissingPromptMediaWarning(warning: MissingPromptMediaWarning): void {
  console.warn(MISSING_PROMPT_MEDIA_WARN_MESSAGE, {
    promptId: warning.promptId,
    kind: warning.kind,
    reference: warning.reference,
    reason: warning.reason,
  });
}

function assertProjectionCounts(
  materialized: MaterializeCanonicalStorageShadowResult,
  staged: StageCanonicalStorageDatabaseResult,
  sourceDatabase: DatabaseAdapter.Database,
): void {
  for (const [domain, count] of Object.entries(materialized.domainCounts)) {
    // Adopted MCP records live in SQLite; their history files are not a second
    // inventory of current servers.
    const expectedCount =
      domain === "mcp-servers" && hasAdoptedMcp(sourceDatabase)
        ? new McpDB(sourceDatabase).servers().length
        : count;
    if (staged.domainCounts[domain] !== expectedCount) {
      throw new Error(`Canonical storage projection count mismatch: ${domain}`);
    }
  }
}

function collectCanonicalStorageInput(
  options: CanonicalStorageProjectorOptions,
) {
  const pluginStorage =
    options.plugins === undefined
      ? new PluginStorage(options.database, getUserDataPath())
      : undefined;
  const plugins = options.plugins ?? pluginStorage!.read();
  const histories =
    options.pluginVersions === undefined
      ? (pluginStorage?.readVersions() ?? [])
      : [];
  const groupedVersions = new Map<string, PluginVersion[]>();
  for (const version of histories) {
    const group = groupedVersions.get(version.pluginId) ?? [];
    group.push(version);
    groupedVersions.set(version.pluginId, group);
  }
  const pluginVersions = options.pluginVersions ?? groupedVersions;
  const agentDb = new AgentProviderProfileDB(options.database);
  const profiles = agentDb.listProfiles({ includeArchived: true });
  if (profiles.length > MAX_DOMAIN_RESOURCES) {
    throw new Error("Canonical Agent inventory exceeds bounded scan limits");
  }
  return {
    prompts: collectPromptCanonicalGraph(
      new PromptDB(options.database),
      new FolderDB(options.database),
      options.database,
    ),
    skills: options.skills ?? collectSkills(options.database),
    rules: options.readRules
      ? options.readRules()
      : collectPortableRules(options.database),
    ...(hasAdoptedMcp(options.database)
      ? { mcpResourceBundles: [] }
      : options.mcpResourceBundles !== undefined
        ? {
            mcpResourceBundles: options.mcpResourceBundles,
            mcpLibrary: options.mcpLibrary,
          }
        : {
            mcpLibrary:
              options.mcpLibrary ??
              readMcpLibraryRecoverySource({
                supersededPath: getMcpLibraryFilePath(),
              }),
          }),
    plugins: collectPlugins(plugins, pluginVersions),
    agentProviders:
      options.agentProviders ??
      profiles.map((profile) => ({
        profile,
        modelMappings: agentDb.listModelMappings(profile.id),
      })),
    generations:
      options.generations ??
      collectGenerationResources(options.database, getUserDataPath()),
  };
}

export async function projectCanonicalStorageShadow(
  options: CanonicalStorageProjectorOptions,
): Promise<CanonicalStorageProjectionResult> {
  const targetPath = path.resolve(options.targetPath);
  if (fs.existsSync(targetPath)) {
    throw new Error(
      `Canonical storage projection target already exists: ${targetPath}`,
    );
  }
  const verificationDatabasePath = createOwnedTemporaryDatabasePath(
    path.dirname(targetPath),
    "canonical-catalog",
  );
  try {
    // Capture and materialize without yielding between rows and their files.
    const storage = collectCanonicalStorageInput(options);
    let resolvePromptMediaSource = options.resolvePromptMediaSource;
    if (resolvePromptMediaSource === undefined) {
      resolvePromptMediaSource = createDefaultPromptMediaSourceResolver(
        options.activeRoot,
      );
    }

    let onMissingPromptMedia = options.onMissingPromptMedia;
    if (onMissingPromptMedia === undefined) {
      onMissingPromptMedia = logMissingPromptMediaWarning;
    }

    const materialized = materializeCanonicalStorageShadow({
      targetPath,
      ...storage,
      deviceId: options.deviceId,
      resolvePromptMediaSource,
      onMissingPromptMedia,
    });
    if (hasAdoptedMcp(options.database)) {
      const destination = path.join(targetPath, "mcp");
      fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
      copyMcpHistoricalContents(
        options.database,
        options.mcpHistorySourcePath ?? path.join(getDataDir(), "mcp"),
        destination,
      );
      if (options.includeMcpSnapshot)
        exportMcpStorageSnapshot(
          path.join(destination, MCP_STORAGE_SNAPSHOT_FILE),
          { database: options.database },
        );
    }
    const stagedDatabase = stageCanonicalStorageDatabase(
      targetPath,
      verificationDatabasePath,
      {
        operationalSourceDatabasePath: options.operationalSourceDatabasePath,
        publishedCanonicalRootPath: options.publishedCanonicalRootPath,
      },
    );
    assertProjectionCounts(materialized, stagedDatabase, options.database);
    return {
      targetPath,
      verificationDatabasePath,
      materialized,
      stagedDatabase,
    };
  } catch (error) {
    fs.rmSync(targetPath, { recursive: true, force: true });
    cleanupOwnedTemporaryDatabase(verificationDatabasePath);
    throw error;
  }
}
