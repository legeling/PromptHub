import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  PROJECT_RULE_FILE_TEMPLATES,
} from "@prompthub/shared/constants/rules";
import { isRuleFileId, isRulePlatformId } from "@prompthub/shared";
import type {
  CreateRuleProjectInput,
  CustomRuleFileId,
  KnownRuleFileId,
  RuleBackupRecord,
  RuleConflictResolutionStrategy,
  RuleFileContent,
  RuleFileDescriptor,
  RuleFileId,
  RuleMissingCleanupResult,
  RuleRecord,
  RuleSyncStatus,
  RuleVersionSnapshot,
} from "@prompthub/shared/types";
import { hasUnsafeEnvironmentRootSymlink } from "./platform-paths";
import { migrateRuleHistoryV1 } from "./migrations/rule-history-v1";
import {
  getRuleManagedPath,
  getRuleVersionDirectory,
  type RuleStorageGraph,
} from "./rule-storage";
import { mergeImportedRuleVersions } from "./rules-workspace-import";
import {
  claudeScopedRuleTemplate,
  claudeScopedRuleTarget,
  discoverClaudeScopedRules,
} from "./claude-scoped-rules";
import { validateRuleVersionSnapshot } from "./rule-resource-schema";
import {
  getGlobalRuleJsonField,
  readJsonFieldRuleTarget,
  writeJsonFieldRuleTarget,
} from "./rules-json-field";
import {
  areCursorMdcContentsSynced,
  deployCursorMdcRuleTarget,
  isCursorMdcRuleTarget,
  readCursorMdcRuleTarget,
  writeCursorMdcRuleTarget,
} from "./rules-cursor-mdc";
import {
  areAlmaProfileContentsSynced,
  deployAlmaProfileRuleTarget,
  isAlmaProfileRuleTarget,
  readAlmaProfileRuleTarget,
  writeAlmaProfileRuleTarget,
} from "./rules-alma-profile";
import {
  RULE_VERSION_LIMIT,
  SAFE_PROJECT_ID_PATTERN,
  assertSafeProjectId,
  fileExists,
  hashContent,
  isCustomRuleFileId,
  isProjectRuleFileId,
  pathsEqual,
  resolveDisplayedRuleFileName,
  ruleGroupForKnownId,
  type ProjectRuleId,
  type RuleSyncInspection,
  type RulesWorkspaceService,
  type RulesWorkspaceServiceDeps,
  type StoredRuleMeta,
} from "./rules-workspace-support";
export type {
  ExtraGlobalRuleTemplate,
  RulesWorkspaceService,
  RulesWorkspaceServiceDeps,
} from "./rules-workspace-support";
export {
  resolveDisplayedRuleFileName,
  ruleGroupForKnownId,
} from "./rules-workspace-support";

const MAX_ROOT_ACTIVITY_SCAN_DEPTH = 3;
const ANTIGRAVITY_GLOBAL_RULE_ID: KnownRuleFileId = "antigravity-global";
const STRICT_RULE_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/**
 * 以严格 UTF-8 模式读取已有规则文件，遇 `0xFF` 等非法 UTF-8 字节序列立即 fail-closed 抛错，
 * 杜绝静默替换为 `U+FFFD` 后覆盖原始文件。
 *
 * @param filePath - 规则文件绝对路径
 * @returns 严格解码后的 UTF-8 文本内容
 * @throws {Error} 当文件包含非法 UTF-8 字节序列或读取失败时抛出异常
 */
function readRuleFileStrictUtf8(filePath: string): string {
  const rawBuffer = fs.readFileSync(filePath);
  try {
    return STRICT_RULE_UTF8_DECODER.decode(rawBuffer);
  } catch {
    throw new Error(
      `Rule target file contains invalid UTF-8 bytes: ${filePath}`,
    );
  }
}

/**
 * 判断错误对象是否为文件不存在（`ENOENT`）。
 *
 * @param error - 捕获到的异常对象
 * @returns 是否为 `ENOENT`
 * @throws {Error} 本函数不主动抛出异常
 */
function isNotFoundFsError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * 校验单个路径节点不存在或不是符号链接且节点类型符合预期（fail-closed），并返回节点是否存在。
 *
 * @param candidatePath - 待校验绝对路径
 * @param expectedKind - 期望节点类型（`"file"` 或 `"directory"`）
 * @returns 节点存在且安全时返回 `true`，节点不存在（`ENOENT`）时返回 `false`
 * @throws {Error} 节点为符号链接或类型不符时抛出异常
 */
function assertRuleNodeNotSymlink(
  candidatePath: string,
  expectedKind: "file" | "directory",
): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(candidatePath);
  } catch (error) {
    if (isNotFoundFsError(error)) {
      return false;
    }
    throw error;
  }

  if (stat.isSymbolicLink()) {
    throw new Error(
      `Refusing to access rule path through a symbolic link: ${candidatePath}`,
    );
  }
  if (expectedKind === "file" && !stat.isFile()) {
    throw new Error(`Rule target path must be a regular file: ${candidatePath}`);
  }
  if (expectedKind === "directory" && !stat.isDirectory()) {
    throw new Error(
      `Rule parent path must be a regular directory: ${candidatePath}`,
    );
  }
  return true;
}

/**
 * 校验非 Cursor 规则目标文件及其全部已存在祖先目录均无符号链接，防止通过任意高层或直接父目录软链越界读写。
 *
 * @param meta - 规则元数据
 * @returns 目标常规文件存在时返回 `true`，不存在（`ENOENT`）时返回 `false`
 * @throws {Error} 当目标文件或其任意祖先目录为符号链接或非常规类型时抛出异常
 */
function assertPlainRuleTargetNotSymlink(meta: StoredRuleMeta): boolean {
  const resolved = path.resolve(meta.targetPath);
  const parentDir = path.dirname(resolved);
  if (hasUnsafeEnvironmentRootSymlink(parentDir)) {
    throw new Error(
      `Refusing to access rule path through a symbolic link: ${resolved}`,
    );
  }
  if (meta.id === ANTIGRAVITY_GLOBAL_RULE_ID) {
    assertRuleNodeNotSymlink(path.dirname(parentDir), "directory");
  }
  assertRuleNodeNotSymlink(parentDir, "directory");
  return assertRuleNodeNotSymlink(resolved, "file");
}

/**
 * 受保护地读取普通规则目标文件正文：先执行目标文件及归属父目录符号链接校验，
 * 遇到软链、悬空软链或非常规节点时 fail-closed 抛错，杜绝越界读入托管正文与版本历史。
 *
 * @param meta - 规则元数据
 * @returns 目标文件 UTF-8 文本内容
 * @throws {Error} 当目标文件或其归属目录为符号链接、非常规节点或文件缺失时抛出异常
 */
function readPlainRuleTargetSafe(meta: StoredRuleMeta): string {
  const exists = assertPlainRuleTargetNotSymlink(meta);
  if (!exists) {
    throw new Error(
      `Cannot resolve rule conflict because target file is missing: ${meta.targetPath}`,
    );
  }
  return readRuleFileStrictUtf8(meta.targetPath);
}

/**
 * 检查普通规则目标文件是否存在（使用单次 `lstatSync` 识别悬空软链与非常规节点），并判断是否可安全读写。
 *
 * @param meta - 规则元数据
 * @returns 包含是否存在与路径安全校验结果的状态
 * @throws {Error} 本函数不主动抛出异常
 */
function inspectPlainRulePathSafety(meta: StoredRuleMeta): {
  exists: boolean;
  unsafe: boolean;
} {
  try {
    const exists = assertPlainRuleTargetNotSymlink(meta);
    return { exists, unsafe: false };
  } catch {
    return { exists: true, unsafe: true };
  }
}

/**
 * 判断目录或其浅层子目录内是否存在至少一个常规文件，用于区分“空占位平台根目录”与“用户已实际初始化的平台目录”。
 * 跳过符号链接以避免越界或循环遍历，空目录与不存在目录均返回 `false`。
 *
 * @param dirPath - 待检查目录路径
 * @param depth - 剩余可下钻的目录深度
 * @returns 目录树中是否存在常规文件
 * @throws {Error} 本函数不主动抛出异常
 */
function hasNonEmptyDirectoryContent(
  dirPath: string,
  depth = MAX_ROOT_ACTIVITY_SCAN_DEPTH,
): boolean {
  const resolvedDir = path.resolve(dirPath);
  if (hasUnsafeEnvironmentRootSymlink(resolvedDir)) {
    return false;
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolvedDir);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return false;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isFile()) {
      return true;
    }
    if (entry.isDirectory() && depth > 1) {
      if (
        hasNonEmptyDirectoryContent(path.join(dirPath, entry.name), depth - 1)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 检查与全局规则文件同目录的只读覆写规则文件（如 Codex / Pi 的 `AGENTS.override.md`）是否真实存在且非符号链接。
 * 当文件缺失、为符号链接、非常规文件、与目标规则本身同路径，或遇到无权限等文件系统错误时，安全返回 `null` 不抛出异常。
 *
 * @param meta - 当前规则元数据
 * @returns 覆写规则文件绝对路径与文件名；不存在或不可读时返回 `null`
 * @throws {Error} 本函数不主动抛出异常
 */
function detectGlobalRuleOverrideMetadata(
  meta: StoredRuleMeta,
): { overrideRulePath: string; overriddenByFileName: string } | null {
  if (meta.scope !== "global" || !meta.targetPath) {
    return null;
  }
  const platform = getPlatformById(meta.platformId);
  const overrideFileName = platform?.globalRuleOverrideFile?.trim();
  if (
    !overrideFileName ||
    overrideFileName === "." ||
    overrideFileName === ".." ||
    overrideFileName.includes("/") ||
    overrideFileName.includes("\\") ||
    overrideFileName.includes("\0")
  ) {
    return null;
  }
  const targetDir = path.dirname(path.resolve(meta.targetPath));
  const overridePath = path.join(targetDir, overrideFileName);
  if (pathsEqual(meta.targetPath, overridePath)) {
    return null;
  }
  try {
    if (hasUnsafeEnvironmentRootSymlink(overridePath)) {
      return null;
    }
    const dirStat = fs.lstatSync(targetDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return null;
    }
    const fileStat = fs.lstatSync(overridePath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return null;
    }
    fs.accessSync(overridePath, fs.constants.R_OK);
  } catch {
    return null;
  }
  return {
    overrideRulePath: overridePath,
    overriddenByFileName: overrideFileName,
  };
}

export function createRulesWorkspaceService(
  deps: RulesWorkspaceServiceDeps,
): RulesWorkspaceService {
  const getRuleDb = deps.createRuleDb;
  function assertStorageAvailable(): void {
    deps.assertStorageAvailable?.();
  }
  function getAllGlobalRuleTemplates(
    repository = getRuleDb(),
    preloadedRecords?: RuleRecord[],
  ) {
    let allRecords = preloadedRecords;
    if (!allRecords) {
      allRecords = repository.getAll();
    }
    return [
      ...Object.values(KNOWN_RULE_FILE_TEMPLATES),
      ...(deps.getExtraGlobalRuleTemplates?.() ?? []),
      ...discoverClaudeScopedRules(deps, allRecords),
    ];
  }
  function baseGlobalMeta(
    ruleId: KnownRuleFileId | CustomRuleFileId,
  ): StoredRuleMeta {
    const template = isCustomRuleFileId(ruleId)
      ? (claudeScopedRuleTemplate(ruleId) ??
        deps
          .getExtraGlobalRuleTemplates?.()
          .find((candidate) => candidate.id === ruleId))
      : KNOWN_RULE_FILE_TEMPLATES[ruleId];
    if (!template) throw new Error(`Unknown rule file id: ${ruleId}`);
    const platform = getPlatformById(template.platformId);
    const managedPath = getRuleManagedPath(
      { id: ruleId, scope: "global", canonicalFileName: template.name },
      deps.getRulesDir(),
    );
    const targetPath = isCustomRuleFileId(ruleId)
      ? (claudeScopedRuleTarget(ruleId, deps) ??
        deps.getExtraGlobalRuleTargetPath?.({ ...template, id: ruleId }) ??
        managedPath)
      : platform
        ? deps.getPlatformGlobalRulePath(platform)
        : null;
    if (!targetPath)
      throw new Error(
        `Rules file path is not defined for platform: ${template.platformId}`,
      );
    const now = new Date().toISOString();
    return {
      id: ruleId,
      scope: "global",
      platformId: template.platformId,
      platformName: template.platformName,
      platformIcon: template.platformIcon,
      platformDescription: template.platformDescription,
      canonicalFileName: template.name,
      description: template.description,
      managedPath,
      targetPath,
      syncStatus: "target-missing",
      createdAt: now,
      updatedAt: now,
    };
  }
  function toRecord(
    meta: StoredRuleMeta,
    content: string | null,
    currentVersion: number,
  ): RuleRecord {
    return {
      ...meta,
      projectRootPath: meta.projectRootPath ?? null,
      syncStatus: meta.syncStatus ?? "target-missing",
      contentHash: content === null ? "" : hashContent(content),
      currentVersion,
    };
  }
  function graph(
    meta: StoredRuleMeta,
    content: string | null,
    versions: RuleVersionSnapshot[],
  ): RuleStorageGraph {
    return {
      rule: toRecord(meta, content, versions.length),
      content,
      versions,
    };
  }
  function publish(
    graphs: RuleStorageGraph[],
    deletedIds: RuleFileId[] = [],
  ): void {
    assertStorageAvailable();
    getRuleDb().publishGraphs(graphs, deletedIds);
  }
  function createVersion(
    content: string,
    source: RuleVersionSnapshot["source"],
  ): RuleVersionSnapshot {
    return {
      id: crypto.randomUUID(),
      content,
      source,
      savedAt: new Date().toISOString(),
    };
  }
  function nextVersions(
    ruleId: RuleFileId,
    content: string,
    source: RuleVersionSnapshot["source"],
  ): RuleVersionSnapshot[] {
    const current = getRuleDb().readVersions(ruleId);
    return (
      current[0]?.content === content
        ? current
        : [createVersion(content, source), ...current].slice(
            0,
            RULE_VERSION_LIMIT,
          )
    ).reverse();
  }
  /**
   * 检测目标规则文件与托管正文之间的同步状态，并在读取成功时附带目标正文供详情差异复用，
   * 避免同一轮详情读取对目标文件执行二次同步读。
   *
   * @param meta 规则元数据
   * @param managedContent 托管规则正文
   * @returns 包含存在性、同步状态及可选目标正文的检测结果
   * @throws 不抛出异常，目标读取异常归类为 `sync-error`
   */
  function inspectRuleSyncState(
    meta: StoredRuleMeta,
    managedContent: string,
  ): RuleSyncInspection {
    if (!meta.targetPath) {
      return { exists: false, syncStatus: "target-missing" };
    }
    if (isAlmaProfileRuleTarget(meta)) {
      const readResult = readAlmaProfileRuleTarget(meta.targetPath);
      if (!readResult.exists) {
        return { exists: false, syncStatus: "target-missing" };
      }
      if (readResult.invalid || readResult.content === null) {
        return { exists: true, syncStatus: "sync-error" };
      }
      let syncStatus: RuleSyncStatus = "out-of-sync";
      if (areAlmaProfileContentsSynced(managedContent, readResult)) {
        syncStatus = "synced";
      }
      return {
        exists: true,
        syncStatus,
        targetContent: readResult.content,
      };
    }
    if (isCursorMdcRuleTarget(meta)) {
      const readResult = readCursorMdcRuleTarget(meta.targetPath);
      if (!readResult.exists) {
        return { exists: false, syncStatus: "target-missing" };
      }
      if (readResult.invalid || readResult.content === null) {
        return { exists: true, syncStatus: "sync-error" };
      }
      let syncStatus: RuleSyncStatus = "out-of-sync";
      if (areCursorMdcContentsSynced(managedContent, readResult.content)) {
        syncStatus = "synced";
      }
      return {
        exists: true,
        syncStatus,
        targetContent: readResult.content,
      };
    }
    const jsonField = getGlobalRuleJsonField(meta.platformId);
    if (jsonField && meta.scope === "global") {
      if (!fs.existsSync(meta.targetPath)) {
        return { exists: false, syncStatus: "target-missing" };
      }
      const readResult = readJsonFieldRuleTarget(meta.targetPath, jsonField);
      if (!readResult.exists) {
        return { exists: false, syncStatus: "target-missing" };
      }
      if (readResult.invalid || readResult.content === null) {
        return { exists: true, syncStatus: "sync-error" };
      }
      let syncStatus: RuleSyncStatus = "out-of-sync";
      if (readResult.content.trim() === managedContent.trim()) {
        syncStatus = "synced";
      }
      return {
        exists: true,
        syncStatus,
        targetContent: readResult.content,
      };
    }
    const pathSafety = inspectPlainRulePathSafety(meta);
    if (pathSafety.unsafe) {
      return { exists: true, syncStatus: "sync-error" };
    }
    if (!pathSafety.exists) {
      return { exists: false, syncStatus: "target-missing" };
    }
    try {
      const target = readRuleFileStrictUtf8(meta.targetPath);
      let syncStatus: RuleSyncStatus = "out-of-sync";
      if (target === managedContent) {
        syncStatus = "synced";
      }
      return {
        exists: true,
        syncStatus,
        targetContent: target,
      };
    } catch {
      return { exists: true, syncStatus: "sync-error" };
    }
  }

  /**
   * 校验目标同步状态并在状态变化时写回数据库。
   * 当调用方已传入同轮查询出的记录且同步状态未变化时直接跳过冗余 `getById`；
   * 一旦检测到外部修改导致状态变化，写回前重新按 ID 读取最新记录以保证并发安全。
   *
   * @param meta 规则元数据
   * @param content 托管正文
   * @param repository 规则数据库实例
   * @param preloadedRecord 同轮查询已获取的规则记录（可选）
   * @returns 同步状态检测结果（含已读目标正文）
   * @throws {Error} 当存储不可用或数据库写入失败时抛出
   */
  function updateSyncStatus(
    meta: StoredRuleMeta,
    content: string,
    repository = getRuleDb(),
    preloadedRecord?: RuleRecord,
  ): RuleSyncInspection {
    const state = inspectRuleSyncState(meta, content);
    if (preloadedRecord && preloadedRecord.syncStatus === state.syncStatus) {
      return state;
    }
    const current = repository.getById(meta.id);
    if (current && current.syncStatus !== state.syncStatus) {
      assertStorageAvailable();
      repository.upsert({ ...current, syncStatus: state.syncStatus });
    }
    return state;
  }
  function descriptor(
    meta: StoredRuleMeta,
    state: RuleSyncInspection,
  ): RuleFileDescriptor {
    let group: RuleFileDescriptor["group"] = "workspace";
    if (meta.scope !== "project") {
      group = ruleGroupForKnownId(meta.id);
    }
    const baseDescriptor: RuleFileDescriptor = {
      id: meta.id,
      platformId: meta.platformId,
      platformName: meta.platformName,
      platformIcon: meta.platformIcon,
      platformDescription: meta.platformDescription,
      name: resolveDisplayedRuleFileName(
        meta.canonicalFileName,
        meta.targetPath,
      ),
      description: meta.description,
      path: meta.targetPath,
      targetPath: meta.targetPath,
      managedPath: meta.managedPath,
      projectRootPath: meta.projectRootPath ?? null,
      exists: state.exists,
      group,
      syncStatus: state.syncStatus,
    };
    const overrideMeta = detectGlobalRuleOverrideMetadata(meta);
    if (overrideMeta) {
      baseDescriptor.overrideRulePath = overrideMeta.overrideRulePath;
      baseDescriptor.overriddenByFileName = overrideMeta.overriddenByFileName;
    }
    return baseDescriptor;
  }
  function materializeGlobalRule(
    ruleId: KnownRuleFileId | CustomRuleFileId,
    repository = getRuleDb(),
    preloadedRecord?: RuleRecord | null,
  ): RuleRecord {
    const base = baseGlobalMeta(ruleId);
    let current: RuleRecord | null;
    if (preloadedRecord !== undefined) {
      current = preloadedRecord;
    } else {
      current = repository.getById(ruleId);
    }
    if (
      current &&
      !(
        current.currentVersion === 0 &&
        current.contentHash === "" &&
        !fs.existsSync(current.managedPath) &&
        fs.existsSync(base.targetPath)
      )
    ) {
      // Deployment locations follow this device's current platform configuration.
      if (current.targetPath !== base.targetPath) {
        assertStorageAvailable();
        repository.upsert({ ...current, targetPath: base.targetPath });
        return { ...current, targetPath: base.targetPath };
      }
      return current;
    }
    let content: string | null = null;
    let targetInvalid = false;
    if (fs.existsSync(base.targetPath)) {
      const jsonField = getGlobalRuleJsonField(base.platformId);
      if (jsonField) {
        const readResult = readJsonFieldRuleTarget(base.targetPath, jsonField);
        if (readResult.invalid) {
          targetInvalid = true;
        } else if (readResult.content !== null) {
          content = readResult.content;
        }
      } else if (isAlmaProfileRuleTarget(base)) {
        const readResult = readAlmaProfileRuleTarget(base.targetPath);
        if (readResult.invalid) {
          targetInvalid = true;
        } else if (readResult.hasManagedBlock && readResult.content !== null) {
          content = readResult.content;
        }
      } else if (isCursorMdcRuleTarget(base)) {
        const readResult = readCursorMdcRuleTarget(base.targetPath);
        if (readResult.invalid) {
          targetInvalid = true;
        } else if (readResult.content !== null) {
          content = readResult.content;
        }
      } else {
        const pathSafety = inspectPlainRulePathSafety(base);
        if (pathSafety.unsafe) {
          targetInvalid = true;
        } else if (pathSafety.exists) {
          try {
            content = readRuleFileStrictUtf8(base.targetPath);
          } catch {
            targetInvalid = true;
          }
        }
      }
    }
    let versions: RuleVersionSnapshot[] = [];
    if (content !== null) {
      versions = [createVersion(content, "create")];
      base.syncStatus = "synced";
    } else if (targetInvalid) {
      base.syncStatus = "sync-error";
    } else {
      base.syncStatus = "target-missing";
    }
    const next = graph(
      current
        ? {
            ...current,
            targetPath: base.targetPath,
            syncStatus: base.syncStatus,
          }
        : base,
      content,
      versions,
    );
    assertStorageAvailable();
    repository.publishGraphs([next]);
    return next.rule;
  }
  async function getProjectMetaById(
    ruleId: ProjectRuleId,
  ): Promise<StoredRuleMeta | null> {
    return getRuleDb().getById(ruleId);
  }
  async function resolveRuleMeta(ruleId: RuleFileId): Promise<RuleRecord> {
    if (!isProjectRuleFileId(ruleId)) return materializeGlobalRule(ruleId);
    const record = getRuleDb().getById(ruleId);
    if (!record) throw new Error(`Unknown rule file id: ${ruleId}`);
    return record;
  }

  /**
   * 读取规则托管正文；当同轮查询已获得完整 `RuleRecord` 时直接复用，避免循环内重复 `getById`。
   *
   * @param meta 规则元数据
   * @param repository 规则数据库实例
   * @param preloadedRecord 同轮查询已获取的规则记录（可选）
   * @returns 托管规则正文内容
   * @throws {Error} 当规则不存在或正文读取失败时抛出
   */
  function readManaged(
    meta: StoredRuleMeta,
    repository = getRuleDb(),
    preloadedRecord?: RuleRecord,
  ): string {
    if (preloadedRecord) {
      return repository.readContent(preloadedRecord);
    }
    const record = repository.getById(meta.id);
    if (!record) throw new Error(`Unknown rule file id: ${meta.id}`);
    return repository.readContent(record);
  }

  /**
   * 扫描全部全局与项目级规则描述符。
   * 单轮仅执行一次 `repository.getAll()`，在全局模板与项目规则循环中复用该批元数据，
   * 消除项目列表循环内的 `2N` 次 `getById` 与重复全表查询。
   *
   * @returns 规则描述符列表
   * @throws {Error} 当规则库读取或写回同步状态失败时抛出
   */
  async function scanRuleDescriptors(): Promise<RuleFileDescriptor[]> {
    const repository = getRuleDb();
    const allRecords = repository.getAll();
    const recordsById = new Map<RuleFileId, RuleRecord>();
    for (const record of allRecords) {
      recordsById.set(record.id, record);
    }
    const result: RuleFileDescriptor[] = [];
    for (const template of getAllGlobalRuleTemplates(repository, allRecords)) {
      const existingRecord = recordsById.get(template.id) ?? null;
      const meta = materializeGlobalRule(
        template.id,
        repository,
        existingRecord,
      );
      const state = updateSyncStatus(
        meta,
        readManaged(meta, repository, meta),
        repository,
        meta,
      );
      const platform = getPlatformById(meta.platformId);
      let hasInitializedPlatformDirectory = false;
      if (platform) {
        const platformRootDir = deps.getPlatformRootDir(platform);
        if (hasNonEmptyDirectoryContent(platformRootDir)) {
          hasInitializedPlatformDirectory = true;
        } else if (meta.targetPath) {
          hasInitializedPlatformDirectory = hasNonEmptyDirectoryContent(
            path.dirname(meta.targetPath),
          );
        }
      }
      if (
        state.exists ||
        fs.existsSync(meta.managedPath) ||
        meta.platformId.startsWith("custom:") ||
        hasInitializedPlatformDirectory
      ) {
        result.push(descriptor(meta, state));
      }
    }
    for (const meta of allRecords) {
      if (meta.scope !== "project") {
        continue;
      }
      result.push(
        descriptor(
          meta,
          updateSyncStatus(
            meta,
            readManaged(meta, repository, meta),
            repository,
            meta,
          ),
        ),
      );
    }
    return result;
  }

  /**
   * 读取单条规则的详情、版本历史与同步差异，复用检测阶段已读的目标文件正文避免重复同步 IO。
   *
   * @param ruleId 规则 ID
   * @returns 包含正文、版本历史与可选冲突目标正文的规则详情
   * @throws {Error} 当规则不存在或托管正文读取失败时抛出
   */
  async function readRuleContent(ruleId: RuleFileId): Promise<RuleFileContent> {
    const repository = getRuleDb();
    let meta: RuleRecord;
    if (!isProjectRuleFileId(ruleId)) {
      meta = materializeGlobalRule(ruleId, repository);
    } else {
      const record = repository.getById(ruleId);
      if (!record) throw new Error(`Unknown rule file id: ${ruleId}`);
      meta = record;
    }
    const content = readManaged(meta, repository, meta);
    const versions = repository.readVersions(ruleId);
    const state = updateSyncStatus(meta, content, repository, meta);
    let targetContent: string | undefined;
    if (state.syncStatus === "out-of-sync") {
      if (state.targetContent !== undefined) {
        targetContent = state.targetContent;
      } else {
        const jsonField = getGlobalRuleJsonField(meta.platformId);
        if (jsonField && meta.scope === "global") {
          const readResult = readJsonFieldRuleTarget(meta.targetPath, jsonField);
          if (!readResult.invalid && readResult.content !== null) {
            targetContent = readResult.content;
          }
        } else if (isAlmaProfileRuleTarget(meta)) {
          const readResult = readAlmaProfileRuleTarget(meta.targetPath);
          if (!readResult.invalid && readResult.content !== null) {
            targetContent = readResult.content;
          }
        } else if (isCursorMdcRuleTarget(meta)) {
          const readResult = readCursorMdcRuleTarget(meta.targetPath);
          if (!readResult.invalid && readResult.content !== null) {
            targetContent = readResult.content;
          }
        } else {
          try {
            targetContent = readPlainRuleTargetSafe(meta);
          } catch {
            targetContent = undefined;
          }
        }
      }
    }
    return {
      ...descriptor(meta, state),
      content,
      versions,
      managedExists: fs.existsSync(meta.managedPath),
      targetContent,
    };
  }
  async function writeTargetRule(
    meta: StoredRuleMeta,
    content: string,
  ): Promise<RuleSyncStatus> {
    assertStorageAvailable();
    if (!meta.targetPath) return "target-missing";
    if (pathsEqual(meta.targetPath, meta.managedPath)) return "synced";
    const jsonField = getGlobalRuleJsonField(meta.platformId);
    if (jsonField && meta.scope === "global") {
      try {
        await writeJsonFieldRuleTarget(meta.targetPath, jsonField, content);
        return "synced";
      } catch {
        return "sync-error";
      }
    }
    if (isAlmaProfileRuleTarget(meta)) {
      try {
        await writeAlmaProfileRuleTarget(meta.targetPath, content);
        return "synced";
      } catch {
        return "sync-error";
      }
    }
    if (isCursorMdcRuleTarget(meta)) {
      try {
        await writeCursorMdcRuleTarget(meta.targetPath, content);
        return "synced";
      } catch {
        return "sync-error";
      }
    }
    try {
      assertPlainRuleTargetNotSymlink(meta);
      if (fs.existsSync(meta.targetPath)) {
        readRuleFileStrictUtf8(meta.targetPath);
      }
      await fsp.mkdir(path.dirname(meta.targetPath), { recursive: true });
      assertPlainRuleTargetNotSymlink(meta);
      if (fs.existsSync(meta.targetPath)) {
        readRuleFileStrictUtf8(meta.targetPath);
      }
      await fsp.writeFile(meta.targetPath, content, "utf8");
      return "synced";
    } catch {
      return "sync-error";
    }
  }
  async function saveRuleContent(
    ruleId: RuleFileId,
    content: string,
  ): Promise<RuleFileContent> {
    const meta = await resolveRuleMeta(ruleId);
    const existed = fs.existsSync(meta.managedPath);
    // Read the existing files before committing, so missing history cannot be silently discarded.
    readManaged(meta);
    const versions = nextVersions(
      ruleId,
      content,
      existed ? "manual-save" : "create",
    );
    const next = {
      ...meta,
      updatedAt: new Date().toISOString(),
      syncStatus: inspectRuleSyncState(meta, content).syncStatus,
    };
    publish([graph(next, content, versions)]);
    const status = await writeTargetRule(next, content);
    const repository = getRuleDb();
    const current = repository.getById(ruleId)!;
    repository.upsert({ ...current, syncStatus: status });
    return {
      ...descriptor(next, {
        exists: fs.existsSync(next.targetPath),
        syncStatus: status,
      }),
      content,
      versions: [...versions].reverse(),
    };
  }
  async function deployRuleContent(
    ruleId: RuleFileId,
  ): Promise<RuleFileContent> {
    assertStorageAvailable();
    const meta = await resolveRuleMeta(ruleId);
    if (!meta.targetPath || !fs.existsSync(meta.managedPath)) {
      throw new Error(
        "Rule deployment requires a saved rule and a target path",
      );
    }
    if (isAlmaProfileRuleTarget(meta)) {
      await deployAlmaProfileRuleTarget(meta.targetPath, readManaged(meta));
      return readRuleContent(ruleId);
    }
    // Cursor `.mdc` 必须先做 `.cursor/`、`rules/` 与目标文件软链校验，通过后再创建父目录，严禁先通过软链在远端建目录。
    if (isCursorMdcRuleTarget(meta)) {
      await deployCursorMdcRuleTarget(meta.targetPath, readManaged(meta));
      return readRuleContent(ruleId);
    }
    const jsonField = getGlobalRuleJsonField(meta.platformId);
    if (jsonField && meta.scope === "global") {
      await fsp.mkdir(path.dirname(meta.targetPath), { recursive: true });
      const existingField = readJsonFieldRuleTarget(meta.targetPath, jsonField);
      if (existingField.invalid) {
        throw new Error(
          `Cannot deploy JSON field rule because target file is invalid: ${meta.targetPath}`,
        );
      }
      if (!existingField.exists || !existingField.content?.trim()) {
        const managed = readManaged(meta);
        await writeJsonFieldRuleTarget(meta.targetPath, jsonField, managed);
      }
      return readRuleContent(ruleId);
    }
    assertPlainRuleTargetNotSymlink(meta);
    if (fs.existsSync(meta.targetPath)) {
      readRuleFileStrictUtf8(meta.targetPath);
    }
    await fsp.mkdir(path.dirname(meta.targetPath), { recursive: true });
    assertPlainRuleTargetNotSymlink(meta);
    if (fs.existsSync(meta.targetPath)) {
      readRuleFileStrictUtf8(meta.targetPath);
    }
    try {
      await fsp.copyFile(
        meta.managedPath,
        meta.targetPath,
        fs.constants.COPYFILE_EXCL,
      );
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "EEXIST")
      )
        throw error;
    }
    return readRuleContent(ruleId);
  }
  async function resolveRuleConflict(
    ruleId: RuleFileId,
    strategy: RuleConflictResolutionStrategy,
  ): Promise<RuleFileContent> {
    if (strategy !== "use-managed" && strategy !== "use-target")
      throw new Error(`Unknown rule conflict resolution strategy: ${strategy}`);
    const meta = await resolveRuleMeta(ruleId);
    const managed = readManaged(meta);
    if (strategy === "use-managed") {
      const status = await writeTargetRule(meta, managed);
      const current = getRuleDb().getById(ruleId)!;
      getRuleDb().upsert({ ...current, syncStatus: status });
      return {
        ...descriptor(meta, {
          exists: fs.existsSync(meta.targetPath),
          syncStatus: status,
        }),
        content: managed,
        versions: getRuleDb().readVersions(ruleId),
      };
    }
    const jsonField = getGlobalRuleJsonField(meta.platformId);
    let content: string;
    if (jsonField && meta.scope === "global") {
      if (!fs.existsSync(meta.targetPath)) {
        throw new Error(
          `Cannot resolve rule conflict because target file is missing: ${meta.targetPath}`,
        );
      }
      const readResult = readJsonFieldRuleTarget(meta.targetPath, jsonField);
      if (readResult.invalid || readResult.content === null) {
        throw new Error(
          `Cannot read JSON rule field "${jsonField}" from ${meta.targetPath}`,
        );
      }
      content = readResult.content;
    } else if (isAlmaProfileRuleTarget(meta)) {
      const readResult = readAlmaProfileRuleTarget(meta.targetPath);
      if (!readResult.exists) {
        throw new Error(
          `Cannot resolve rule conflict because target file is missing: ${meta.targetPath}`,
        );
      }
      if (readResult.invalid || readResult.content === null) {
        throw new Error(
          `Cannot read unsafe or invalid Alma USER.md file: ${meta.targetPath}`,
        );
      }
      content = readResult.content;
    } else if (isCursorMdcRuleTarget(meta)) {
      const readResult = readCursorMdcRuleTarget(meta.targetPath);
      if (!readResult.exists) {
        throw new Error(
          `Cannot resolve rule conflict because target file is missing: ${meta.targetPath}`,
        );
      }
      if (readResult.invalid || readResult.content === null) {
        throw new Error(
          `Cannot read unsafe or invalid Cursor rule file: ${meta.targetPath}`,
        );
      }
      content = readResult.content;
    } else {
      content = readPlainRuleTargetSafe(meta);
    }
    const versions = nextVersions(ruleId, content, "manual-save");
    publish([
      graph(
        { ...meta, syncStatus: "synced", updatedAt: new Date().toISOString() },
        content,
        versions,
      ),
    ]);
    return readRuleContent(ruleId);
  }
  async function deleteRuleVersion(
    ruleId: RuleFileId,
    versionId: string,
  ): Promise<RuleVersionSnapshot[]> {
    const meta = await resolveRuleMeta(ruleId);
    const content = readManaged(meta);
    const versions = getRuleDb().readVersions(ruleId);
    if (!versions.some((version) => version.id === versionId)) return versions;
    const remaining = versions.filter((version) => version.id !== versionId);
    publish([graph(meta, content, [...remaining].reverse())]);
    return remaining;
  }
  /**
   * 校验候选项目规则落盘路径是否与任一已注册全局规则（含 `cursor-global` 等）路径冲突，
   * 避免将用户主目录误添为项目后与全局规则互写覆盖。
   *
   * @param targetPath - 候选项目规则目标落盘路径
   * @param repository - 规则数据库实例
   * @param existingRecords - 已有规则记录快照
   * @returns 冲突的全局规则 ID，无冲突时返回 `null`
   * @throws {Error} 本函数不主动抛出异常
   */
  function findConflictingGlobalRuleId(
    targetPath: string,
    repository: ReturnType<typeof getRuleDb>,
    existingRecords: RuleRecord[],
  ): RuleFileId | null {
    for (const record of existingRecords) {
      if (
        record.scope === "global" &&
        record.targetPath &&
        pathsEqual(record.targetPath, targetPath)
      ) {
        return record.id;
      }
    }
    for (const template of getAllGlobalRuleTemplates(
      repository,
      existingRecords,
    )) {
      let globalTargetPath: string | null = null;
      try {
        globalTargetPath = baseGlobalMeta(template.id).targetPath;
      } catch {
        globalTargetPath = null;
      }
      if (globalTargetPath && pathsEqual(globalTargetPath, targetPath)) {
        return template.id;
      }
    }
    return null;
  }

  async function createProjectRule(
    input: CreateRuleProjectInput,
  ): Promise<RuleFileDescriptor> {
    const name = input.name.trim();
    const rootPath = input.rootPath.trim();
    if (!name || !rootPath)
      throw new Error("Rule project name and rootPath are required");
    const template = PROJECT_RULE_FILE_TEMPLATES[input.kind ?? "workspace"];
    const targetPath = path.join(rootPath, ...template.relativePath.split("/"));
    const projectId = input.id ?? crypto.randomUUID();
    assertSafeProjectId(projectId);
    const id: ProjectRuleId = `project:${projectId}`;
    const repository = getRuleDb();
    const existing = repository.getAll();
    if (existing.some((record) => record.id === id))
      throw new Error("Rule project id already exists");
    if (
      existing.some(
        (record) =>
          record.scope === "project" &&
          pathsEqual(record.targetPath, targetPath),
      )
    )
      throw new Error("Rule project target path already exists");
    const conflictingGlobalRuleId = findConflictingGlobalRuleId(
      targetPath,
      repository,
      existing,
    );
    if (conflictingGlobalRuleId) {
      throw new Error(
        `Rule project target path conflicts with global rule "${conflictingGlobalRuleId}". Manage it directly in Global Rules instead.`,
      );
    }
    const now = new Date().toISOString();
    const meta: StoredRuleMeta = {
      id,
      scope: "project",
      platformId: template.platformId,
      platformName: input.kind === "cursor" ? `${name} / Cursor` : name,
      platformIcon: template.platformIcon,
      platformDescription: `Project rules from ${rootPath}`,
      canonicalFileName: template.canonicalFileName,
      description: template.description,
      managedPath: getRuleManagedPath(
        { id, scope: "project", canonicalFileName: template.canonicalFileName },
        deps.getRulesDir(),
      ),
      targetPath,
      projectRootPath: rootPath,
      syncStatus: "target-missing",
      createdAt: now,
      updatedAt: now,
    };
    let content = "";
    if (isCursorMdcRuleTarget(meta)) {
      const readResult = readCursorMdcRuleTarget(targetPath);
      if (readResult.invalid) {
        throw new Error(
          `Refusing to load unsafe or invalid Cursor rule file: ${targetPath}`,
        );
      }
      if (readResult.exists && readResult.content !== null) {
        content = readResult.content;
      }
    } else {
      const pathSafety = inspectPlainRulePathSafety(meta);
      if (pathSafety.unsafe) {
        throw new Error(
          `Refusing to load unsafe rule file through a symbolic link: ${targetPath}`,
        );
      }
      if (pathSafety.exists) {
        content = readPlainRuleTargetSafe(meta);
      }
    }
    const state = inspectRuleSyncState(meta, content);
    meta.syncStatus = state.syncStatus;
    publish([
      graph(
        meta,
        content,
        content.trim() ? [createVersion(content, "create")] : [],
      ),
    ]);
    return descriptor(meta, state);
  }
  async function bootstrapRuleWorkspace(): Promise<void> {
    assertStorageAvailable();
    const repository = getRuleDb();
    repository.recoverPublication();
    migrateRuleHistoryV1({
      getRules: () =>
        getAllGlobalRuleTemplates(repository).map(
          (template) =>
            repository.getById(template.id) ?? baseGlobalMeta(template.id),
        ),
      getVersionsDir: (id) => getRuleVersionDirectory(id, deps.getRulesDir()),
      getCurrentVersions: () => repository.getAllVersions(),
      commit: (name, records, entries) =>
        repository.commitHistoryMigration(
          name,
          records.map(({ meta, content, index }) => ({
            rule: toRecord(meta, content, index.length),
            versions: index.map((entry, position) => ({
              id: entry.id,
              ruleId: meta.id,
              version: index.length - position,
              filePath: path.join(
                getRuleVersionDirectory(meta.id, deps.getRulesDir()),
                entry.fileName,
              ),
              source: entry.source,
              createdAt: entry.savedAt,
            })),
          })),
          entries,
        ),
    });
  }
  async function removeProjectRule(projectId: string): Promise<void> {
    assertStorageAvailable();
    assertSafeProjectId(projectId);
    getRuleDb().delete(`project:${projectId}`);
  }
  async function removeMissingProjectRules(
    ruleIds: string[],
  ): Promise<RuleMissingCleanupResult> {
    const result: RuleMissingCleanupResult = {
      removed: [],
      skipped: [],
      failed: [],
    };
    for (const ruleId of new Set(ruleIds)) {
      const projectId = ruleId.startsWith("project:")
        ? ruleId.slice("project:".length)
        : "";
      if (!SAFE_PROJECT_ID_PATTERN.test(projectId)) {
        result.skipped.push(ruleId);
        continue;
      }
      try {
        const meta = getRuleDb().getById(ruleId);
        if (!meta || (await fileExists(meta.targetPath))) {
          result.skipped.push(ruleId);
          continue;
        }
        await removeProjectRule(projectId);
        result.removed.push(meta.id);
      } catch {
        result.failed.push(ruleId);
      }
    }
    return result;
  }
  async function exportRuleBackupRecords(): Promise<RuleBackupRecord[]> {
    await scanRuleDescriptors();
    return getRuleDb()
      .getAll()
      .filter(
        (record) =>
          record.scope === "project" || fs.existsSync(record.managedPath),
      )
      .map((record) => {
        const content = getRuleDb().readContent(record);
        return {
          ...descriptor(record, inspectRuleSyncState(record, content)),
          content,
          versions: getRuleDb().readVersions(record.id),
        };
      })
      .filter(
        (record) =>
          record.id.startsWith("project:") || record.content.trim().length > 0,
      );
  }
  function importedMeta(record: RuleBackupRecord): StoredRuleMeta {
    const existing = getRuleDb().getById(record.id);
    if (existing) return existing;
    if (!isProjectRuleFileId(record.id)) return baseGlobalMeta(record.id);
    assertSafeProjectId(record.id.slice("project:".length));
    const now = new Date().toISOString();
    return {
      id: record.id,
      scope: "project",
      platformId: record.platformId,
      platformName: record.platformName,
      platformIcon: record.platformIcon,
      platformDescription: record.platformDescription,
      canonicalFileName: record.name,
      description: record.description,
      managedPath: getRuleManagedPath(
        { id: record.id, scope: "project", canonicalFileName: record.name },
        deps.getRulesDir(),
      ),
      targetPath: "",
      projectRootPath: null,
      syncStatus: "target-missing",
      createdAt: now,
      updatedAt: now,
    };
  }
  async function importRuleBackupRecords(
    records: RuleBackupRecord[],
    options: { replace?: boolean } = {},
  ): Promise<void> {
    await bootstrapRuleWorkspace();
    const seen = new Set<RuleFileId>();
    const plans = records.map((record) => {
      if (
        !isRuleFileId(record.id) ||
        !isRulePlatformId(record.platformId) ||
        typeof record.content !== "string" ||
        !Array.isArray(record.versions) ||
        seen.has(record.id)
      )
        throw new Error("Invalid or duplicate imported Rule");
      seen.add(record.id);
      const meta = importedMeta(record);
      const current = getRuleDb().getById(record.id);
      const content = current ? getRuleDb().readContent(current) : "";
      const versions = mergeImportedRuleVersions(
        record.id,
        content,
        current ? getRuleDb().readVersions(record.id) : [],
        record.versions.map(validateRuleVersionSnapshot),
        record.content,
      ).sort(
        (left, right) => Date.parse(left.savedAt) - Date.parse(right.savedAt),
      );
      return graph(
        {
          ...meta,
          syncStatus: inspectRuleSyncState(meta, record.content).syncStatus,
          updatedAt: new Date().toISOString(),
        },
        record.content,
        versions,
      );
    });
    const removed = options.replace
      ? getRuleDb()
          .getAll()
          .filter(
            (record) => record.scope === "project" && !seen.has(record.id),
          )
          .map((record) => record.id)
      : [];
    publish(plans, removed);
  }
  return {
    listRuleDescriptors: scanRuleDescriptors,
    listCachedRuleDescriptors: scanRuleDescriptors,
    scanRuleDescriptors,
    getProjectMetaById,
    resolveRuleMeta,
    readRuleContent,
    deployRuleContent,
    saveRuleContent,
    resolveRuleConflict,
    deleteRuleVersion,
    createProjectRule,
    bootstrapRuleWorkspace,
    removeProjectRule,
    removeMissingProjectRules,
    exportRuleBackupRecords,
    importRuleBackupRecords,
  };
}
