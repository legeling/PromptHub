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
  ImportScannedProjectRulesInput,
  ImportScannedProjectRulesResult,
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
  ScanProjectRulesResult,
} from "@prompthub/shared/types";
import { migrateRuleHistoryV1 } from "./migrations/rule-history-v1";
import {
  getRuleManagedPath,
  getRuleVersionDirectory,
  type RuleStorageGraph,
} from "./rule-storage";
import { mergeImportedRuleVersions } from "./rules-workspace-import";
import {
  discoverScopedRules,
  scopedRuleTarget,
  scopedRuleTemplate,
} from "./scoped-rules-registry";
import {
  classifyScannedProjectCandidates,
  prepareScannedProjectImportItems,
  scanProjectRuleFiles,
  type GlobalRuleTargetEntry,
} from "./project-rules-scanner";
import { validateRuleVersionSnapshot } from "./rule-resource-schema";
import {
  getGlobalRuleJsonField,
  readJsonFieldRuleTarget,
  writeJsonFieldRuleTarget,
} from "./rules-json-field";
import {
  deployCursorMdcRuleTarget,
  isCursorMdcRuleTarget,
  readCursorMdcRuleTarget,
} from "./rules-cursor-mdc";
import {
  deployAlmaProfileRuleTarget,
  isAlmaProfileRuleTarget,
  readAlmaProfileRuleTarget,
} from "./rules-alma-profile";
import {
  RULE_OUT_OF_SYNC_ERROR_CODE,
  RULE_VERSION_LIMIT,
  RuleOutOfSyncError,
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
  type ReadRuleContentOptions,
  type ResolveRuleConflictContentOptions,
  type RuleSyncInspection,
  type RulesWorkspaceService,
  type RulesWorkspaceServiceDeps,
  type SaveRuleContentOptions,
  type StoredRuleMeta,
} from "./rules-workspace-support";
import { reconcileQuarantinedPriorsForRule } from "./rules-prior-quarantine";
import {
  applyReadonlyQuarantineLateWrite,
  captureRuleTargetSnapshot,
  commitTargetRuleWithBaseline,
  evaluateSaveBaselineConflict,
  inspectRuleSyncFromSnapshot,
  resolveRuleTargetLockKey,
  withRuleTargetLock,
} from "./rules-target-commit";
import {
  assertPlainRuleTargetNotSymlink,
  detectGlobalRuleOverrideMetadata,
  hasNonEmptyDirectoryContent,
  inspectPlainRulePathSafety,
  readPlainRuleTargetSafe,
  readRuleFileStrictUtf8,
} from "./rules-target-safety";
export type {
  ExtraGlobalRuleTemplate,
  ReadRuleContentOptions,
  ResolveRuleConflictContentOptions,
  RulesWorkspaceService,
  RulesWorkspaceServiceDeps,
  SaveRuleContentOptions,
} from "./rules-workspace-support";
export {
  RULE_OUT_OF_SYNC_ERROR_CODE,
  RuleOutOfSyncError,
  resolveDisplayedRuleFileName,
  ruleGroupForKnownId,
} from "./rules-workspace-support";
export { RuleRollbackIncompleteError } from "./rules-target-commit";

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
      ...discoverScopedRules(deps, allRecords),
    ];
  }
  function baseGlobalMeta(
    ruleId: KnownRuleFileId | CustomRuleFileId,
  ): StoredRuleMeta {
    let template;
    if (isCustomRuleFileId(ruleId)) {
      const scopedTemplate = scopedRuleTemplate(ruleId);
      if (scopedTemplate) {
        template = scopedTemplate;
      } else {
        template = deps
          .getExtraGlobalRuleTemplates?.()
          .find((candidate) => candidate.id === ruleId);
      }
    } else {
      template = KNOWN_RULE_FILE_TEMPLATES[ruleId];
    }
    if (!template) {
      throw new Error(`Unknown rule file id: ${ruleId}`);
    }
    const platform = getPlatformById(template.platformId);
    const managedPath = getRuleManagedPath(
      { id: ruleId, scope: "global", canonicalFileName: template.name },
      deps.getRulesDir(),
    );
    let targetPath: string | null = null;
    if (isCustomRuleFileId(ruleId)) {
      const resolvedScoped = scopedRuleTarget(ruleId, deps);
      if (resolvedScoped) {
        targetPath = resolvedScoped;
      } else {
        const extraTarget = deps.getExtraGlobalRuleTargetPath?.({
          ...template,
          id: ruleId,
        });
        if (extraTarget) {
          targetPath = extraTarget;
        } else {
          targetPath = managedPath;
        }
      }
    } else if (platform) {
      targetPath = deps.getPlatformGlobalRulePath(platform);
    }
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
   * 检测目标规则文件与托管正文之间的同步状态，并在读取成功时附带目标正文与只读版本指纹供详情差异复用，
   * 避免同一轮详情读取对目标文件执行二次同步读。
   *
   * @param meta 规则元数据
   * @param managedContent 托管规则正文
   * @returns 包含存在性、同步状态、可选目标正文与版本指纹的检测结果
   * @throws 不抛出异常，目标读取异常归类为 `sync-error`
   */
  function inspectRuleSyncState(
    meta: StoredRuleMeta,
    managedContent: string,
  ): RuleSyncInspection {
    const snapshot = captureRuleTargetSnapshot(meta);
    return inspectRuleSyncFromSnapshot(snapshot, managedContent);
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
      // Deployment locations and built-in platform labels follow the current device & platform registry.
      const metadataChanged =
        current.targetPath !== base.targetPath ||
        current.platformName !== base.platformName ||
        current.platformDescription !== base.platformDescription ||
        current.description !== base.description;
      if (metadataChanged) {
        const refreshed: RuleRecord = {
          ...current,
          targetPath: base.targetPath,
          platformName: base.platformName,
          platformDescription: base.platformDescription,
          description: base.description,
        };
        assertStorageAvailable();
        repository.upsert(refreshed);
        return refreshed;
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
      await reconcileQuarantinedPriorsForRule(deps.getRulesDir(), meta);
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
      await reconcileQuarantinedPriorsForRule(deps.getRulesDir(), meta);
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
   * 仅在内存中只读解析规则候选元数据与现有数据库记录，绝不物化未入库规则或写回数据库。
   *
   * @param ruleId - 规则 ID
   * @param repository - 规则数据库实例
   * @returns 现有记录（可为 `null`）与最新元数据视图
   * @throws {Error} 规则不存在时抛出
   */
  function resolveCandidateMetaReadonly(
    ruleId: RuleFileId,
    repository = getRuleDb(),
  ): { existingRecord: RuleRecord | null; candidateMeta: StoredRuleMeta } {
    const existingRecord = repository.getById(ruleId);
    if (isProjectRuleFileId(ruleId)) {
      if (!existingRecord) {
        throw new Error(`Unknown rule file id: ${ruleId}`);
      }
      return { existingRecord, candidateMeta: existingRecord };
    }
    const base = baseGlobalMeta(ruleId);
    const candidateMeta: StoredRuleMeta = existingRecord
      ? {
          ...existingRecord,
          targetPath: base.targetPath,
          platformName: base.platformName,
          platformDescription: base.platformDescription,
          description: base.description,
        }
      : base;
    return { existingRecord, candidateMeta };
  }

  /**
   * 读取单条规则的详情、版本历史、同步差异与只读外部版本指纹。
   * 当 `options?.readonly === true` 时严格只读（绝不物化未入库规则或更新数据库状态），用于桌面端重开冲突弹窗刷新最新磁盘内容。
   *
   * @param ruleId 规则 ID
   * @param options 可选读取控制参数
   * @returns 包含正文、版本历史、可选冲突目标正文与版本指纹的规则详情
   * @throws {Error} 当规则不存在或托管正文读取失败时抛出
   */
  async function readRuleContent(
    ruleId: RuleFileId,
    options?: ReadRuleContentOptions,
  ): Promise<RuleFileContent> {
    const repository = getRuleDb();
    if (options?.readonly === true) {
      const { existingRecord, candidateMeta } = resolveCandidateMetaReadonly(
        ruleId,
        repository,
      );
      const managedExists = Boolean(
        existingRecord && fs.existsSync(existingRecord.managedPath),
      );
      const content = managedExists
        ? readManaged(existingRecord!, repository, existingRecord!)
        : "";
      const versions = existingRecord ? repository.readVersions(ruleId) : [];
      const state = applyReadonlyQuarantineLateWrite(
        deps.getRulesDir(),
        candidateMeta,
        content,
        inspectRuleSyncState(candidateMeta, content),
      );
      return {
        ...descriptor(candidateMeta, state),
        content,
        versions,
        managedExists,
        targetContent:
          state.syncStatus === "out-of-sync" ? state.targetContent : undefined,
        targetFingerprint: state.targetFingerprint,
      };
    }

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
    await withRuleTargetLock(
      resolveRuleTargetLockKey(meta.id, meta.targetPath),
      () => reconcileQuarantinedPriorsForRule(deps.getRulesDir(), meta),
    );
    const state = updateSyncStatus(meta, content, repository, meta);
    const targetContent =
      state.syncStatus === "out-of-sync" ? state.targetContent : undefined;
    return {
      ...descriptor(meta, state),
      content,
      versions,
      managedExists: fs.existsSync(meta.managedPath),
      targetContent,
      targetFingerprint: state.targetFingerprint,
    };
  }
  /**
   * 保存规则托管正文并按目标路径串行原子写回外部目标文件。
   * - 保存开始时只读采集目标基线并在落盘前通过同步临界区复验同一基线，绝不提前写入托管副本或历史版本；
   * - 当 `options?.rejectOutOfSync === true` 且外部文件已偏离或首次保存命中外部非空手工文件，
   *   或当 `options?.expectedTargetFingerprint` 与磁盘最新外部内容不一致（含保存期间的并发外改）时，
   *   均抛出携带最新 `targetContent` 与 `targetFingerprint` 的 `RuleOutOfSyncError`，零写库、零覆盖磁盘；
   * - 软链、只读 `0444`、非法 UTF-8、损坏 JSON 或残缺 Alma 标记维持 fail-closed 返回 `sync-error` 且不改写外部字节。
   *
   * @param ruleId - 规则 ID
   * @param content - 待保存的规则正文
   * @param options - 可选冲突保护与版本绑定选项
   * @returns 保存后的规则详情与最新同步状态
   * @throws {RuleOutOfSyncError} 检测到外部改动冲突或保存/覆盖期间外部再次变更时抛出
   * @throws {Error} 当规则不存在、托管读取失败或存储不可用时抛出
   */
  async function saveRuleContent(
    ruleId: RuleFileId,
    content: string,
    options?: SaveRuleContentOptions,
  ): Promise<RuleFileContent> {
    const preflight = resolveCandidateMetaReadonly(ruleId);
    const lockKey = resolveRuleTargetLockKey(
      ruleId,
      preflight.candidateMeta.targetPath,
    );

    return withRuleTargetLock(lockKey, async () => {
      const repository = getRuleDb();
      const { existingRecord, candidateMeta } = resolveCandidateMetaReadonly(
        ruleId,
        repository,
      );
      const hadManagedCopy = Boolean(
        existingRecord && fs.existsSync(existingRecord.managedPath),
      );
      // 提前读取现有托管正文，确保历史记录异常时不会静默丢弃，同时作为冲突检测基线。
      const previousManagedContent = existingRecord
        ? readManaged(existingRecord, repository, existingRecord)
        : "";
      await reconcileQuarantinedPriorsForRule(deps.getRulesDir(), candidateMeta);
      const baseline = captureRuleTargetSnapshot(candidateMeta);
      const policy = {
        hadManagedCopy,
        previousManagedContent,
        rejectOutOfSync: options?.rejectOutOfSync === true,
        expectedTargetFingerprint: options?.expectedTargetFingerprint,
      };
      const initialConflict = evaluateSaveBaselineConflict(baseline, policy);
      if (initialConflict) {
        const conflictState: RuleSyncInspection = {
          exists: initialConflict.targetExists,
          syncStatus: "out-of-sync",
          targetContent: initialConflict.targetContent,
          targetFingerprint: initialConflict.targetFingerprint,
        };
        throw new RuleOutOfSyncError(
          candidateMeta.id,
          candidateMeta.targetPath,
          initialConflict.targetContent,
          descriptor(candidateMeta, conflictState),
          initialConflict.targetFingerprint,
        );
      }

      assertStorageAvailable();
      const existingVersions = existingRecord
        ? repository.readVersions(ruleId)
        : [];
      const versionSource: RuleVersionSnapshot["source"] = hadManagedCopy
        ? "manual-save"
        : "create";
      const versionsAscending = (
        existingVersions[0]?.content === content
          ? existingVersions
          : [createVersion(content, versionSource), ...existingVersions].slice(
              0,
              RULE_VERSION_LIMIT,
            )
      ).reverse();

      const commitHandle = await commitTargetRuleWithBaseline(
        candidateMeta,
        content,
        baseline,
        {
          ...policy,
          rulesDir: deps.getRulesDir(),
          onBeforeTargetCommit: options?.onBeforeTargetCommit,
          buildConflictDescriptor: (state) => descriptor(candidateMeta, state),
        },
      );

      const next: StoredRuleMeta = {
        ...candidateMeta,
        updatedAt: new Date().toISOString(),
        syncStatus: commitHandle.status,
      };
      try {
        publish([graph(next, content, versionsAscending)]);
      } catch (publishError) {
        await commitHandle.rollbackOnPublishFailure(publishError);
        throw publishError;
      }
      await commitHandle.finalizeAfterPublish();

      const postSnapshot = captureRuleTargetSnapshot(next);
      const postInspection = inspectRuleSyncFromSnapshot(postSnapshot, content);
      const finalSyncStatus: RuleSyncStatus =
        commitHandle.status === "synced"
          ? postInspection.syncStatus
          : commitHandle.status;
      if (finalSyncStatus !== commitHandle.status) {
        const publishedRecord = repository.getById(ruleId);
        if (publishedRecord) {
          repository.upsert({
            ...publishedRecord,
            syncStatus: finalSyncStatus,
          });
        }
      }

      return {
        ...descriptor(next, {
          exists: postInspection.exists,
          syncStatus: finalSyncStatus,
          targetContent:
            finalSyncStatus === "out-of-sync"
              ? postInspection.targetContent
              : undefined,
          targetFingerprint: postInspection.targetFingerprint,
        }),
        content,
        managedExists: fs.existsSync(next.managedPath),
        targetContent:
          finalSyncStatus === "out-of-sync"
            ? postInspection.targetContent
            : undefined,
        targetFingerprint: postInspection.targetFingerprint,
        versions: [...versionsAscending].reverse(),
      };
    });
  }
  async function deployRuleContent(
    ruleId: RuleFileId,
  ): Promise<RuleFileContent> {
    const preflight = resolveCandidateMetaReadonly(ruleId);
    const lockKey = resolveRuleTargetLockKey(
      ruleId,
      preflight.candidateMeta.targetPath,
    );
    return withRuleTargetLock(lockKey, async () => {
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
        const existingField = readJsonFieldRuleTarget(
          meta.targetPath,
          jsonField,
        );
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
          !(
            error instanceof Error &&
            "code" in error &&
            error.code === "EEXIST"
          )
        )
          throw error;
      }
      return readRuleContent(ruleId);
    });
  }
  async function resolveRuleConflict(
    ruleId: RuleFileId,
    strategy: RuleConflictResolutionStrategy,
    options?: ResolveRuleConflictContentOptions,
  ): Promise<RuleFileContent> {
    if (strategy !== "use-managed" && strategy !== "use-target")
      throw new Error(`Unknown rule conflict resolution strategy: ${strategy}`);
    const preflight = resolveCandidateMetaReadonly(ruleId);
    const lockKey = resolveRuleTargetLockKey(
      ruleId,
      preflight.candidateMeta.targetPath,
    );
    return withRuleTargetLock(lockKey, async () => {
      const meta = await resolveRuleMeta(ruleId);
      await reconcileQuarantinedPriorsForRule(deps.getRulesDir(), meta);
      const managed = readManaged(meta);
      if (strategy === "use-managed") {
        assertStorageAvailable();
        const baseline = captureRuleTargetSnapshot(meta);
        const policy = {
          hadManagedCopy: fs.existsSync(meta.managedPath),
          previousManagedContent: managed,
          rejectOutOfSync: false,
          expectedTargetFingerprint: options?.expectedTargetFingerprint,
        };
        const initialConflict = evaluateSaveBaselineConflict(baseline, policy);
        if (initialConflict) {
          const conflictState: RuleSyncInspection = {
            exists: initialConflict.targetExists,
            syncStatus: "out-of-sync",
            targetContent: initialConflict.targetContent,
            targetFingerprint: initialConflict.targetFingerprint,
          };
          throw new RuleOutOfSyncError(
            meta.id,
            meta.targetPath,
            initialConflict.targetContent,
            descriptor(meta, conflictState),
            initialConflict.targetFingerprint,
          );
        }

        const commitHandle = await commitTargetRuleWithBaseline(
          meta,
          managed,
          baseline,
          {
            ...policy,
            rulesDir: deps.getRulesDir(),
            buildConflictDescriptor: (state) => descriptor(meta, state),
          },
        );
        const repository = getRuleDb();
        try {
          const current = repository.getById(ruleId)!;
          repository.upsert({ ...current, syncStatus: commitHandle.status });
        } catch (dbError) {
          await commitHandle.rollbackOnPublishFailure(dbError);
          throw dbError;
        }
        await commitHandle.finalizeAfterPublish();

        const postSnapshot = captureRuleTargetSnapshot(meta);
        const postInspection = inspectRuleSyncFromSnapshot(
          postSnapshot,
          managed,
        );
        const finalSyncStatus: RuleSyncStatus =
          commitHandle.status === "synced"
            ? postInspection.syncStatus
            : commitHandle.status;
        if (finalSyncStatus !== commitHandle.status) {
          const current = repository.getById(ruleId);
          if (current) {
            repository.upsert({ ...current, syncStatus: finalSyncStatus });
          }
        }

        return {
          ...descriptor(meta, {
            exists: postInspection.exists,
            syncStatus: finalSyncStatus,
            targetContent:
              finalSyncStatus === "out-of-sync"
                ? postInspection.targetContent
                : undefined,
            targetFingerprint: postInspection.targetFingerprint,
          }),
          content: managed,
          managedExists: fs.existsSync(meta.managedPath),
          targetContent:
            finalSyncStatus === "out-of-sync"
              ? postInspection.targetContent
              : undefined,
          targetFingerprint: postInspection.targetFingerprint,
          versions: repository.readVersions(ruleId),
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
    });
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
   * 收集当前所有已注册全局规则（含数据库记录、内置单文件全局模板、自定义 Agent 及多平台作用域规则）的目标路径快照，
   * 供 `createProjectRule`、`scanProjectRules` 与 `importScannedProjectRules` 单轮复用。
   *
   * @param repository - 规则数据库实例
   * @param existingRecords - 已有规则记录快照
   * @returns 全局规则 ID 与目标路径列表
   * @throws {never} 单个模板目标路径不可解析时安全跳过
   */
  function collectGlobalRuleTargetEntries(
    repository: ReturnType<typeof getRuleDb>,
    existingRecords: RuleRecord[],
  ): GlobalRuleTargetEntry[] {
    const entries: GlobalRuleTargetEntry[] = [];
    for (const record of existingRecords) {
      if (record.scope === "global" && record.targetPath) {
        entries.push({
          id: record.id,
          targetPath: record.targetPath,
        });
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
      if (globalTargetPath) {
        entries.push({
          id: template.id,
          targetPath: globalTargetPath,
        });
      }
    }
    return entries;
  }

  /**
   * 校验候选项目规则落盘路径是否与任一已注册全局规则（含 `cursor-global`、用户级作用域规则等）路径冲突，
   * 避免将用户主目录误添为项目后与全局规则互写覆盖。
   *
   * @param targetPath - 候选项目规则目标落盘路径
   * @param repository - 规则数据库实例
   * @param existingRecords - 已有规则记录快照
   * @returns 冲突的全局规则 ID，无冲突时返回 `null`
   * @throws {never} 本函数不主动抛出异常
   */
  function findConflictingGlobalRuleId(
    targetPath: string,
    repository: ReturnType<typeof getRuleDb>,
    existingRecords: RuleRecord[],
  ): RuleFileId | null {
    const entries = collectGlobalRuleTargetEntries(repository, existingRecords);
    for (const entry of entries) {
      if (pathsEqual(entry.targetPath, targetPath)) {
        return entry.id;
      }
    }
    return null;
  }

  /**
   * 按严格白名单只读扫描指定项目根目录下的受支持 AI Agent 规则文件，
   * 并标注每条候选的已纳管与全局规则同路径冲突状态（绝不改写磁盘或数据库）。
   *
   * @param rootPath - 待扫描的项目根目录路径
   * @returns 规范化项目根路径与确定性排序的候选清单
   * @throws {Error} 当项目根目录无效、不存在、非目录或命中符号链接时抛出异常
   */
  async function scanProjectRules(
    rootPath: string,
  ): Promise<ScanProjectRulesResult> {
    const scanned = scanProjectRuleFiles(rootPath);
    const repository = getRuleDb();
    const existingRecords = repository.getAll();
    const globalTargets = collectGlobalRuleTargetEntries(
      repository,
      existingRecords,
    );
    const candidates = classifyScannedProjectCandidates(
      scanned.files,
      existingRecords,
      globalTargets,
    );
    return {
      projectRootPath: scanned.projectRootPath,
      candidates,
    };
  }

  /**
   * 批量纳管用户显式选中的项目规则候选相对路径：
   * 二次校验白名单、软链/越界与严格 UTF-8，拒绝全局规则同路径冲突，
   * 以单次原子事务将托管副本与初始版本入库，绝不静默改写磁盘原文件。
   *
   * @param input - 项目根路径、可选项目展示名与待纳管相对路径列表
   * @returns 本次成功纳管的规则描述符与去重跳过列表
   * @throws {Error} 当路径非法、不在白名单、遇软链/越界、非法 UTF-8 或命中全局冲突时抛出异常
   */
  async function importScannedProjectRules(
    input: ImportScannedProjectRulesInput,
  ): Promise<ImportScannedProjectRulesResult> {
    const repository = getRuleDb();
    const existingRecords = repository.getAll();
    const globalTargets = collectGlobalRuleTargetEntries(
      repository,
      existingRecords,
    );
    const prepared = prepareScannedProjectImportItems(
      input,
      existingRecords,
      globalTargets,
    );
    if (prepared.itemsToImport.length === 0) {
      return {
        projectRootPath: prepared.projectRootPath,
        imported: [],
        skipped: prepared.skipped,
      };
    }

    const now = new Date().toISOString();
    const graphs: RuleStorageGraph[] = [];
    const descriptors: RuleFileDescriptor[] = [];

    for (const item of prepared.itemsToImport) {
      const projectId = crypto.randomUUID();
      assertSafeProjectId(projectId);
      const id: ProjectRuleId = `project:${projectId}`;
      let platformName = prepared.projectDisplayName;
      if (item.platformId !== "workspace") {
        platformName = `${prepared.projectDisplayName} / ${item.platformName}`;
      }
      const meta: StoredRuleMeta = {
        id,
        scope: "project",
        platformId: item.platformId,
        platformName,
        platformIcon: item.platformIcon,
        platformDescription: `Project rules from ${prepared.projectRootPath}`,
        canonicalFileName: item.relativePath,
        description: `Project rule imported from ${item.relativePath} (${item.platformName}).`,
        managedPath: getRuleManagedPath(
          {
            id,
            scope: "project",
            canonicalFileName: item.relativePath,
          },
          deps.getRulesDir(),
        ),
        targetPath: item.targetPath,
        projectRootPath: prepared.projectRootPath,
        syncStatus: "synced",
        createdAt: now,
        updatedAt: now,
      };
      const state = inspectRuleSyncState(meta, item.content);
      meta.syncStatus = state.syncStatus;
      graphs.push(
        graph(meta, item.content, [createVersion(item.content, "create")]),
      );
      descriptors.push(descriptor(meta, state));
    }

    publish(graphs);
    return {
      projectRootPath: prepared.projectRootPath,
      imported: descriptors,
      skipped: prepared.skipped,
    };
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
    let projectPlatformName = name;
    if (input.kind === "cursor") {
      const cursorPlatform = getPlatformById("cursor");
      let cursorLabel = "Grok Build (Cursor)";
      if (cursorPlatform) {
        cursorLabel = cursorPlatform.name;
      }
      projectPlatformName = `${name} / ${cursorLabel}`;
    }
    const now = new Date().toISOString();
    const meta: StoredRuleMeta = {
      id,
      scope: "project",
      platformId: template.platformId,
      platformName: projectPlatformName,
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
    scanProjectRules,
    importScannedProjectRules,
    bootstrapRuleWorkspace,
    removeProjectRule,
    removeMissingProjectRules,
    exportRuleBackupRecords,
    importRuleBackupRecords,
  };
}
