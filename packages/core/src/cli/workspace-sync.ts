import {
  exportMcpStorageFiles,
  restoreMcpStorageFiles,
} from "../mcp-storage-file-snapshot";
import {
  exportPluginStorageFiles,
  restorePluginStorageFiles,
} from "../plugin-storage-file-snapshot";
import fs from "fs";
import path from "path";
import { republishReclaimedPromptMedia, type PromptMediaKind } from "@prompthub/db";

import {
  PromptOutputFormatDB,
  PromptRelationDB,
  type DatabaseAdapter,
  type FolderDB,
  type PromptDB,
  SkillDB,
} from "../database";
import { CoreMcpLibraryService } from "../mcp-library";
import { CorePluginLibraryService } from "../plugin-library";
import { listLegacyRuleHistoryFiles } from "../migrations/rule-history-v1";
import { coreRulesWorkspaceService } from "../rules-workspace-default";
import { getImagesDir, getVideosDir } from "../runtime-paths";
import {
  hasEncodedSkillSnapshots,
  SKILL_SNAPSHOT_SYNC_VERSION,
  validateSkillFileSnapshots,
} from "@prompthub/shared/utils/skill-file-snapshot";
import type {
  AgentAssetFilesSnapshot,
  SyncSnapshot,
} from "@prompthub/shared/types/sync";
import type {
  OutputFormatItem,
  PromptRelation,
  PromptVersion,
  SkillFileSnapshot,
} from "@prompthub/shared/types";
import {
  mergeMcpLibraryFromTransport,
  redactMcpLibraryForTransport,
} from "@prompthub/shared/utils/mcp-config";
import { coreCliSkillService, type CliSkillService } from "./skill";

const WORKSPACE_BUNDLE_KIND = "prompthub-cli-workspace";
const WORKSPACE_BUNDLE_VERSION = 2;
const BINARY_BUNDLE_VERSION = 3;
const SNAPSHOT_VERSION = "prompthub-cli-workspace-v2";
const MEDIA_ENCODING = "base64";

export interface CliWorkspaceBundleV2 {
  kind: typeof WORKSPACE_BUNDLE_KIND;
  version: typeof WORKSPACE_BUNDLE_VERSION | 3;
  exportedAt: string;
  payload: SyncSnapshot;
}

interface LegacyCliWorkspaceBundleV1 {
  kind: typeof WORKSPACE_BUNDLE_KIND;
  version: 1;
  exportedAt: string;
  prompts: SyncSnapshot["prompts"];
  folders: SyncSnapshot["folders"];
  versions: PromptVersion[];
}

export interface CliWorkspaceSummary {
  prompts: number;
  folders: number;
  versions: number;
  rules: number;
  skills: number;
  skillVersions: number;
  skillFiles: number;
  promptRelations: number;
  outputFormatItems: number;
  mcpServers: number;
  plugins: number;
}

export interface ParsedCliWorkspaceBundle {
  exportedAt: string;
  payload: SyncSnapshot;
  legacyVersion: 1 | 2 | 3 | "raw-sync";
}

/**
 * 识别可按键访问的工作区对象。
 * @throws {never} 只检查值类型。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 规范化导入路径并限制在工作区内。
 * @throws {Error} 相对路径不合法。
 */
function normalizeRelativePath(relativePath: string): string {
  if (/[\u0000-\u001F\u007F]/u.test(relativePath)) {
    throw new Error(
      `Agent asset path contains control characters: ${relativePath}`,
    );
  }

  const normalized = path.posix.normalize(relativePath.replace(/\\/g, "/"));
  const withoutPrefix = normalized.replace(/^\.\//, "");
  if (
    !withoutPrefix ||
    withoutPrefix === "." ||
    withoutPrefix === ".." ||
    withoutPrefix.startsWith("../") ||
    path.posix.isAbsolute(withoutPrefix) ||
    /^[a-zA-Z]:/u.test(relativePath)
  ) {
    throw new Error(`Unsafe agent asset path: ${relativePath}`);
  }
  return withoutPrefix;
}

/**
 * 把常规文件编码为工作区快照，忽略暂存子目录。
 * @throws {Error} 无法枚举目录或读取文件。
 */
function readMediaDirectory(dir: string): Record<string, string> | undefined {
  if (!fs.existsSync(dir)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }
    const filePath = path.join(dir, entry.name);
    result[entry.name] = fs.readFileSync(filePath).toString(MEDIA_ENCODING);
  }
  return nonemptySnapshot(result);
}

/**
 * 旧工作区按记录、媒体分两阶段导入。仅对已回收的裸名提前独占写回随包实物。
 * 其他文件维持原顺序。这里不清状态，必须由提交事务验证文件身份后清除。
 * @throws {Error} 发布失败先停止本次导入，禁止带着已知缺件提交。
 */
function prepareWorkspaceMedia(
  db: DatabaseAdapter.Database | undefined,
  kind: PromptMediaKind,
  dir: string,
  files: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!db || !files) {
    return files;
  }

  const remaining = { ...files };
  for (const [fileName, encoded] of Object.entries(files)) {
    const published = republishReclaimedPromptMedia(
      db,
      {
        kind,
        fileName,
      },
      dir,
      () => Buffer.from(encoded, MEDIA_ENCODING),
    );
    if (published) {
      delete remaining[fileName];
    }
  }
  return remaining;
}

/**
 * 空快照省略可选字段，沿用旧版本的传输格式。
 * @throws {never} 仅读取对象键。
 */
function nonemptySnapshot<T extends object>(value: T): T | undefined {
  if (Object.keys(value).length > 0) {
    return value;
  }
  return undefined;
}

/**
 * 按旧导入协议还原剩余媒体，禁止使用嵌套路径。
 * @throws {Error} 路径不合法或写盘失败。
 */
function writeMediaDirectory(
  dir: string,
  files: Record<string, string> | undefined,
): void {
  if (!files) {
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const [fileName, contentBase64] of Object.entries(files)) {
    const relativePath = normalizeRelativePath(fileName);
    if (relativePath.includes("/")) {
      throw new Error(`Unsafe media file name: ${fileName}`);
    }
    fs.writeFileSync(
      path.join(dir, relativePath),
      Buffer.from(contentBase64, MEDIA_ENCODING),
    );
  }
}

/**
 * 汇总工作区关联的 MCP 和插件文件。
 * @throws {Error} 读取托管文件失败。
 */
function createAgentAssetFilesSnapshot(): AgentAssetFilesSnapshot | undefined {
  const mcp = exportMcpStorageFiles();
  const plugins = exportPluginStorageFiles();
  const snapshot: AgentAssetFilesSnapshot = {};
  if (mcp.length > 0) {
    snapshot.mcp = mcp;
  }
  if (plugins.length > 0) {
    snapshot.plugins = plugins;
  }
  return nonemptySnapshot(snapshot);
}

/**
 * 统计工作区导入和导出的条目数量。
 * @throws {never} 只汇总已解析的快照。
 */
export function createCliWorkspaceSummary(
  snapshot: SyncSnapshot,
): CliWorkspaceSummary {
  const skillFileCount = Object.values(snapshot.skillFiles ?? {}).reduce(
    (total, files) => total + (files?.length ?? 0),
    0,
  );
  return {
    prompts: snapshot.prompts.length,
    folders: snapshot.folders.length,
    versions: (snapshot.versions ?? snapshot.promptVersions).length,
    rules: snapshot.rules?.length ?? 0,
    skills: snapshot.skills.length,
    skillVersions: snapshot.skillVersions.length,
    skillFiles: skillFileCount,
    promptRelations: snapshot.promptRelations?.length ?? 0,
    outputFormatItems: snapshot.outputFormatItems?.length ?? 0,
    mcpServers: snapshot.mcpLibrary?.servers.length ?? 0,
    plugins: snapshot.pluginLibrary?.plugins.length ?? 0,
  };
}

/**
 * 按技能收集可携带的托管文件。
 * @throws {Error} 无法读取托管内容。
 */
async function collectSkillFilesSnapshot(
  skillDb: SkillDB,
  skillService: CliSkillService,
): Promise<Record<string, SkillFileSnapshot[]> | undefined> {
  const skills = skillDb.getAll();
  const skillFiles: Record<string, SkillFileSnapshot[]> = {};
  for (const skill of skills) {
    const files = await skillService.readCurrentFilesSnapshot(
      skillDb,
      skill.id,
    );
    if (files && files.length > 0) {
      skillFiles[skill.id] = files;
    }
  }
  return nonemptySnapshot(skillFiles);
}

/**
 * 生成可同步的工作区数据包。
 * @throws {Error} 读取本地数据或编码快照失败。
 */
export async function createCliWorkspaceBundle(
  promptDb: PromptDB,
  folderDb: FolderDB,
  skillDb: SkillDB,
  skillService: CliSkillService = coreCliSkillService,
  db?: DatabaseAdapter.Database,
): Promise<CliWorkspaceBundleV2> {
  await coreRulesWorkspaceService.bootstrapRuleWorkspace();
  const prompts = promptDb.getAll();
  const promptVersions = prompts.flatMap((prompt) =>
    promptDb.getVersions(prompt.id),
  );
  const skills = skillDb.getAll();
  const skillVersions = skills.flatMap((skill) =>
    skillDb.getVersions(skill.id),
  );
  const pluginSnapshot = new CorePluginLibraryService().exportSnapshot();
  const skillFiles = await collectSkillFilesSnapshot(skillDb, skillService);
  let promptRelations: PromptRelation[] = [];
  let outputFormatItems: OutputFormatItem[] = [];
  if (db) {
    promptRelations = new PromptRelationDB(db).list();
    outputFormatItems = new PromptOutputFormatDB(db).list();
  }
  const exportedAt = new Date().toISOString();
  let snapshotVersion = SNAPSHOT_VERSION;
  if (hasEncodedSkillSnapshots({
    skillFiles,
    skillVersions,
  })) {
    snapshotVersion = SKILL_SNAPSHOT_SYNC_VERSION;
  }
  const payload: SyncSnapshot = {
    version: snapshotVersion,
    exportedAt,
    prompts,
    promptVersions,
    versions: promptVersions,
    folders: folderDb.getAll(),
    rules: await coreRulesWorkspaceService.exportRuleBackupRecords(),
    skills,
    skillVersions,
    ...(skillFiles && { skillFiles }),
    ...(promptRelations.length > 0 && { promptRelations }),
    ...(outputFormatItems.length > 0 && { outputFormatItems }),
    mcpLibrary: redactMcpLibraryForTransport(
      new CoreMcpLibraryService().readForTransport(),
    ),
    pluginLibrary: pluginSnapshot.library,
    pluginPackages: pluginSnapshot.packages,
    agentAssetFiles: createAgentAssetFilesSnapshot(),
    images: readMediaDirectory(getImagesDir()),
    videos: readMediaDirectory(getVideosDir()),
  };

  let version: CliWorkspaceBundleV2["version"] = WORKSPACE_BUNDLE_VERSION;
  if (hasEncodedSkillSnapshots(payload)) {
    version = BINARY_BUNDLE_VERSION;
  }
  return {
    kind: WORKSPACE_BUNDLE_KIND,
    version,
    exportedAt,
    payload,
  };
}

/**
 * 将旧数据包映射到当前同步快照。
 * @throws {Error} 旧快照格式无法转换。
 */
function snapshotFromLegacyBundle(
  bundle: LegacyCliWorkspaceBundleV1,
): SyncSnapshot {
  return {
    version: "prompthub-cli-workspace-v1",
    exportedAt: bundle.exportedAt,
    prompts: bundle.prompts,
    promptVersions: bundle.versions,
    versions: bundle.versions,
    folders: bundle.folders,
    rules: [],
    skills: [],
    skillVersions: [],
  };
}

/**
 * 验证同步快照的必要字段和集合。
 * @throws {Error} 缺少必要字段或字段类型不合法。
 */
function assertSyncSnapshotShape(value: Record<string, unknown>): SyncSnapshot {
  const skillFiles = value.skillFiles as SyncSnapshot["skillFiles"];
  for (const files of Object.values(skillFiles ?? {})) {
    validateSkillFileSnapshots(files);
  }
  if (Array.isArray(value.skillVersions)) {
    for (const version of value.skillVersions) {
      if (version.filesSnapshot !== undefined) {
        validateSkillFileSnapshots(version.filesSnapshot);
      }
    }
  }
  if (
    typeof value.version !== "string" ||
    typeof value.exportedAt !== "string" ||
    !Array.isArray(value.prompts) ||
    !Array.isArray(value.folders) ||
    !Array.isArray(value.skills)
  ) {
    throw new Error("workspace import file has invalid SyncSnapshot shape");
  }
  let promptVersions: PromptVersion[] = [];
  if (Array.isArray(value.promptVersions)) {
    promptVersions = value.promptVersions;
  } else if (Array.isArray(value.versions)) {
    promptVersions = value.versions;
  }
  let versions = promptVersions;
  if (Array.isArray(value.versions)) {
    versions = value.versions;
  }
  let skillVersions: SyncSnapshot["skillVersions"] = [];
  if (Array.isArray(value.skillVersions)) {
    skillVersions = value.skillVersions;
  }
  return {
    ...(value as unknown as SyncSnapshot),
    promptVersions,
    versions,
    skillVersions,
  };
}

/**
 * 解析工作区数据包并识别兼容的历史格式。
 * @throws {Error} 输入不受支持或内容不合法。
 */
export function parseCliWorkspaceBundle(
  text: string,
): ParsedCliWorkspaceBundle {
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed)) {
    throw new Error("workspace import file must be a JSON object");
  }

  if (
    parsed.kind === WORKSPACE_BUNDLE_KIND &&
    parsed.version === 1 &&
    Array.isArray(parsed.prompts) &&
    Array.isArray(parsed.folders) &&
    Array.isArray(parsed.versions)
  ) {
    const legacy = parsed as unknown as LegacyCliWorkspaceBundleV1;
    return {
      exportedAt: legacy.exportedAt,
      payload: snapshotFromLegacyBundle(legacy),
      legacyVersion: 1,
    };
  }

  if (
    parsed.kind === WORKSPACE_BUNDLE_KIND &&
    (parsed.version === 2 || parsed.version === 3) &&
    isRecord(parsed.payload)
  ) {
    const payload = assertSyncSnapshotShape(parsed.payload);
    let exportedAt = payload.exportedAt;
    if (typeof parsed.exportedAt === "string") {
      exportedAt = parsed.exportedAt;
    }
    return {
      exportedAt,
      payload,
      legacyVersion: parsed.version,
    };
  }

  if (typeof parsed.version === "string" && Array.isArray(parsed.prompts)) {
    const payload = assertSyncSnapshotShape(parsed);
    return {
      exportedAt: payload.exportedAt,
      payload,
      legacyVersion: "raw-sync",
    };
  }

  throw new Error("workspace import file format is unsupported");
}

/**
 * 按外键依赖顺序清空导入目标记录，保留存储发布状态。
 * @throws {Error} 清理目标数据失败。
 */
export function clearCliWorkspaceData(db: DatabaseAdapter.Database): void {
  new SkillDB(db).deleteAll();
  const transaction = db.transaction(() => {
    // Child tables first when FK is enabled.
    db.prepare("DELETE FROM prompt_relations").run();
    db.prepare("DELETE FROM prompt_output_format_items").run();
    db.prepare("DELETE FROM prompt_versions").run();
    db.prepare("DELETE FROM prompts").run();
    db.prepare("DELETE FROM folders").run();
    db.prepare("DELETE FROM skill_versions").run();
    db.prepare("DELETE FROM skills").run();
  });
  transaction();
}

// 全局规则扫描会写入没有正文和版本的空模板，不能仅凭模板行拒绝首次恢复。
const WORKSPACE_DATA_QUERY = `SELECT 1 WHERE
  EXISTS (SELECT 1 FROM prompts)
  OR EXISTS (SELECT 1 FROM folders)
  OR EXISTS (SELECT 1 FROM skills)
  OR EXISTS (SELECT 1 FROM rules
    WHERE scope = 'project' OR current_version > 0 OR content_hash <> '')
  OR EXISTS (SELECT 1 FROM rule_versions)
  OR EXISTS (SELECT 1 FROM mcp_servers)
  OR EXISTS (SELECT 1 FROM plugins)`;

/**
 * 导入和同步拉取仅检查目标工作区。导出会扫描并纳管宿主规则，不能用于判空。
 * @throws {Error} 查询目标库或枚举旧版规则历史失败时阻止覆盖。
 */
export async function hasCliWorkspaceData(
  db: DatabaseAdapter.Database,
): Promise<boolean> {
  if (db.get(WORKSPACE_DATA_QUERY)) {
    return true;
  }

  return listLegacyRuleHistoryFiles().length > 0;
}

/**
 * 在提示词导入后还原关系。
 * @throws {Error} 关系写入失败。
 */
function restorePromptRelations(
  db: DatabaseAdapter.Database,
  relations: PromptRelation[] | undefined,
): void {
  if (!relations?.length) {
    return;
  }
  const relationDb = new PromptRelationDB(db);
  for (const relation of relations) {
    relationDb.insertRelationDirect(relation);
  }
}

/**
 * 还原提示词输出格式项。
 * @throws {Error} 目标无效或写入失败。
 */
function restoreOutputFormatItems(
  db: DatabaseAdapter.Database,
  items: OutputFormatItem[] | undefined,
): void {
  if (!items?.length) {
    return;
  }
  const outputFormatDb = new PromptOutputFormatDB(db);
  for (const item of items) {
    outputFormatDb.insertItemDirect(item);
  }
}

/**
 * 在技能元数据恢复后还原托管文件。
 * @throws {Error} 本地文件恢复失败。
 */
async function restoreSkillFiles(
  skillDb: SkillDB,
  skillFiles: Record<string, SkillFileSnapshot[]> | undefined,
  skillService: CliSkillService,
): Promise<void> {
  if (!skillFiles) {
    return;
  }
  for (const [skillId, files] of Object.entries(skillFiles)) {
    if (!files?.length) {
      continue;
    }
    if (!skillDb.getById(skillId)) {
      continue;
    }
    await skillService.replaceRepoFiles(skillDb, skillId, files);
  }
}

/**
 * 按父项优先排列待恢复记录。
 * @throws {Error} 输入关系无法处理。
 */
function orderByParentFirst<T extends { id: string; parentId?: string | null }>(
  items: T[],
): T[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: T[] = [];

  const visit = (id: string): void => {
    if (visited.has(id) || !byId.has(id)) {
      return;
    }
    if (visiting.has(id)) {
      // Cycle: insert remaining nodes without parent ordering.
      return;
    }
    visiting.add(id);
    const item = byId.get(id);
    if (item?.parentId) {
      visit(item.parentId);
    }
    visiting.delete(id);
    visited.add(id);
    if (item) {
      ordered.push(item);
    }
  };

  for (const item of items) {
    visit(item.id);
  }
  return ordered;
}

/**
 * 只提前写回受回收保护的缺失实物，再恢复记录及剩余文件。
 * @throws {Error} 文件不可用、媒体冲突或任一还原步骤失败。
 */
export async function restoreCliWorkspaceSnapshot(
  snapshot: SyncSnapshot,
  dbs: {
    promptDb: PromptDB;
    folderDb: FolderDB;
    skillDb: SkillDB;
  },
  options: {
    db?: DatabaseAdapter.Database;
    skillService?: CliSkillService;
  } = {},
): Promise<CliWorkspaceSummary> {
  const skillService = options.skillService ?? coreCliSkillService;
  const images = prepareWorkspaceMedia(
    options.db,
    "images",
    getImagesDir(),
    snapshot.images,
  );
  const videos = prepareWorkspaceMedia(
    options.db,
    "videos",
    getVideosDir(),
    snapshot.videos,
  );

  for (const folder of orderByParentFirst(snapshot.folders)) {
    dbs.folderDb.insertFolderDirect(folder);
  }
  for (const prompt of orderByParentFirst(snapshot.prompts)) {
    dbs.promptDb.insertPromptDirect(prompt);
  }
  for (const version of snapshot.versions ?? snapshot.promptVersions) {
    dbs.promptDb.insertVersionDirect(version);
  }
  for (const skill of snapshot.skills) {
    // Drop host-specific paths; skillFiles restore recreates managed repos.
    dbs.skillDb.insertSkillDirect({
      ...skill,
      local_repo_path: undefined,
    });
  }
  for (const version of snapshot.skillVersions) {
    dbs.skillDb.insertVersionDirect(version);
  }

  if (options.db) {
    restorePromptRelations(options.db, snapshot.promptRelations);
    restoreOutputFormatItems(options.db, snapshot.outputFormatItems);
  }

  await restoreSkillFiles(dbs.skillDb, snapshot.skillFiles, skillService);

  if (snapshot.rules) {
    await coreRulesWorkspaceService.importRuleBackupRecords(snapshot.rules, {
      replace: true,
    });
  }

  const currentMcpLibrary = new CoreMcpLibraryService().read();
  if (snapshot.agentAssetFiles?.mcp) {
    restoreMcpStorageFiles(snapshot.agentAssetFiles.mcp);
  }
  if (snapshot.agentAssetFiles?.plugins) {
    let pluginSnapshot;
    if (snapshot.pluginLibrary) {
      pluginSnapshot = {
        library: snapshot.pluginLibrary,
        packages: snapshot.pluginPackages,
      };
    }
    restorePluginStorageFiles(snapshot.agentAssetFiles.plugins, pluginSnapshot);
  }
  if (snapshot.mcpLibrary) {
    new CoreMcpLibraryService().write(
      mergeMcpLibraryFromTransport(currentMcpLibrary, snapshot.mcpLibrary),
    );
  }
  if (snapshot.pluginLibrary && !snapshot.agentAssetFiles?.plugins) {
    new CorePluginLibraryService().restoreSnapshot({
      library: snapshot.pluginLibrary,
      packages: snapshot.pluginPackages,
    });
  }
  writeMediaDirectory(getImagesDir(), images);
  writeMediaDirectory(getVideosDir(), videos);

  return createCliWorkspaceSummary(snapshot);
}
