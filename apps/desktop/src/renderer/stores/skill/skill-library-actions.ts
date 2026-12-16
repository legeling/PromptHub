import { runSkillContentSafetyScan } from "../../services/skill-content-scan";
import type {
  ScanLocalResult,
  ScannedSkill,
  Skill,
  SkillSafetyReport,
  SkillPackageOperationRequest,
} from "@prompthub/shared/types";
import { filterVisibleSkills } from "../../services/skill-filter";
import { invalidateSkillRemoteUpdateCache } from "../../services/skill-library-batch-update";
import {
  normalizeSkill,
  normalizeSkills,
} from "../../services/skill-normalize";
import { buildSkillSourceId } from "@prompthub/shared/utils/skill-identity";
import { scheduleAllSaveSync } from "../../services/webdav-save-sync";
import { useSettingsStore } from "../settings.store";
import {
  computeSafetyScore,
  getErrorMessage,
  getSafetyScanAIConfig,
} from "./skill-store-domain";
import type {
  ScannedImportResult,
  SkillLibrarySlice,
  SkillSafetyBatchSummary,
  SkillStoreGet,
  SkillStoreSet,
} from "./skill-store-types";

const DEPLOYED_STATUS_CACHE_TTL_MS = 30_000;

let deployedStatusRefreshPromise: Promise<void> | null = null;
let deployedStatusLoadedAt = 0;
let skillListLoadGeneration = 0;
let skillBodyHydrationGeneration = 0;
let searchBodyHydrationPromise: Promise<void> | null = null;
let searchBodyHydrationTargetGeneration = -1;

/**
 * 判断轻量列表投影中的 Skill 是否尚未按需加载入口正文。
 *
 * @param skill 待检查的 Skill 对象
 * @returns 存在本地包路径且正文尚未加载时返回 `true`
 * @throws 不抛出异常
 */
function needsSkillBodyHydration(skill: Skill): boolean {
  return (
    Boolean(skill.local_repo_path) &&
    skill.instructions === undefined &&
    skill.content === undefined
  );
}

/**
 * 在选中详情时按需读取单个 Skill 的入口正文，并按代际安全合并到列表缓存中。
 *
 * @param set Store 更新函数
 * @param get Store 读取函数
 * @param skillId 目标 Skill ID
 * @returns 无返回值
 * @throws 不向外抛出异常（读取失败时保留轻量元数据供详情页显式报错）
 */
function hydrateSelectedSkillBody(
  set: SkillStoreSet,
  get: SkillStoreGet,
  skillId: string,
): void {
  const existing = get().skills.find((item) => item.id === skillId);
  if (!existing || !needsSkillBodyHydration(existing)) {
    return;
  }
  const skillApi = window.api?.skill;
  if (!skillApi || typeof skillApi.get !== "function") {
    return;
  }
  const generation = skillBodyHydrationGeneration;
  void skillApi
    .get(skillId)
    .then((raw) => {
      if (!raw || generation !== skillBodyHydrationGeneration) {
        return;
      }
      const hydrated = normalizeSkill(raw);
      set((state) => {
        let changed = false;
        const nextSkills = state.skills.map((item) => {
          if (item.id !== skillId || item.updated_at !== hydrated.updated_at) {
            return item;
          }
          if (!needsSkillBodyHydration(item)) {
            return item;
          }
          changed = true;
          return {
            ...item,
            content: hydrated.content,
            instructions: hydrated.instructions,
          };
        });
        if (!changed) {
          return {};
        }
        return { skills: nextSkills };
      });
    })
    .catch((error) => {
      console.warn(`Failed to hydrate skill detail "${skillId}":`, error);
    });
}

/**
 * 当用户输入非空搜索词且当前列表仍处于轻量投影态时，按需触发一次代际受保护的正文水合，
 * 确保全文检索语义与之前一致，同时保持首屏无搜索时零文件打开。
 *
 * @param set Store 更新函数
 * @param get Store 读取函数
 * @returns 无返回值
 * @throws 不向外抛出异常
 */
function ensureSearchBodiesHydrated(
  set: SkillStoreSet,
  get: SkillStoreGet,
): void {
  const currentSkills = get().skills;
  if (!currentSkills.some(needsSkillBodyHydration)) {
    return;
  }
  const skillApi = window.api?.skill;
  if (!skillApi || typeof skillApi.getAll !== "function") {
    return;
  }
  const generation = skillBodyHydrationGeneration;
  if (
    searchBodyHydrationPromise &&
    searchBodyHydrationTargetGeneration === generation
  ) {
    return;
  }
  searchBodyHydrationTargetGeneration = generation;
  const pending = Promise.resolve(skillApi.getAll({ includeContent: true }))
    .then((rawList) => {
      if (generation !== skillBodyHydrationGeneration) {
        return;
      }
      const hydratedList = normalizeSkills(rawList);
      const hydratedById = new Map<string, Skill>();
      for (const item of hydratedList) {
        hydratedById.set(item.id, item);
      }
      set((state) => {
        let changed = false;
        const nextSkills = state.skills.map((item) => {
          if (!needsSkillBodyHydration(item)) {
            return item;
          }
          const hydrated = hydratedById.get(item.id);
          if (!hydrated || hydrated.updated_at !== item.updated_at) {
            return item;
          }
          if (
            hydrated.content === undefined &&
            hydrated.instructions === undefined
          ) {
            return item;
          }
          changed = true;
          return {
            ...item,
            content: hydrated.content,
            instructions: hydrated.instructions,
          };
        });
        if (!changed) {
          return {};
        }
        return { skills: nextSkills };
      });
    })
    .catch((error) => {
      console.warn("Failed to hydrate skill bodies for search:", error);
    })
    .finally(() => {
      if (searchBodyHydrationPromise === pending) {
        searchBodyHydrationPromise = null;
      }
    });
  searchBodyHydrationPromise = pending;
}

function isDeployedStatusFresh(
  options: { force?: boolean } | undefined,
  get: SkillStoreGet,
): boolean {
  return Boolean(
    !options?.force &&
    deployedStatusLoadedAt > 0 &&
    Date.now() - deployedStatusLoadedAt < DEPLOYED_STATUS_CACHE_TTL_MS &&
    get().skills.every(
      (skill) => get().skillPlatformStatuses[skill.id] !== undefined,
    ),
  );
}

async function refreshDeployedStatus(
  set: SkillStoreSet,
  get: SkillStoreGet,
): Promise<void> {
  try {
    const skillIds = get().skills.map((skill) => skill.id);
    const skillPlatformStatuses: Record<string, Record<string, boolean>> = {};
    if (skillIds.length > 0) {
      const statuses = await window.api.skill.getMdInstallStatusBatch(skillIds);
      for (const [skillId, status] of Object.entries(statuses)) {
        if (status && typeof status === "object" && !Array.isArray(status)) {
          skillPlatformStatuses[skillId] = Object.fromEntries(
            Object.entries(status).filter(
              (entry): entry is [string, boolean] =>
                typeof entry[1] === "boolean",
            ),
          );
        }
      }
    }
    // Missing rows are failed/unknown checks, not proof of uninstallation.
    const next = Object.fromEntries(
      get().skills.flatMap((skill) => {
        const status =
          skillPlatformStatuses[skill.id] ??
          get().skillPlatformStatuses[skill.id];
        return status ? [[skill.id, status]] : [];
      }),
    );
    const deployedSkillNames = new Set(
      Object.entries(next)
        .filter(([, status]) => Object.values(status).some(Boolean))
        .map(([skillId]) => skillId),
    );
    const incomplete = get().skills.some(
      (skill) => skillPlatformStatuses[skill.id] === undefined,
    );
    set({
      skillPlatformStatuses: next,
      deployedSkillNames,
      distributionStatusError: incomplete
        ? "Skill target status check was incomplete"
        : null,
    });
    deployedStatusLoadedAt = incomplete ? 0 : Date.now();
  } catch (error) {
    console.warn("Failed to load deployed status:", error);
    deployedStatusLoadedAt = 0;
    set({ distributionStatusError: getErrorMessage(error) });
  }
}

async function loadDeployedStatus(
  set: SkillStoreSet,
  get: SkillStoreGet,
  options: { force?: boolean } | undefined,
): Promise<void> {
  if (deployedStatusRefreshPromise) return deployedStatusRefreshPromise;
  if (isDeployedStatusFresh(options, get)) return;
  deployedStatusRefreshPromise = refreshDeployedStatus(set, get).finally(() => {
    deployedStatusRefreshPromise = null;
  });
  return deployedStatusRefreshPromise;
}

function createLibraryLoadActions(set: SkillStoreSet, get: SkillStoreGet) {
  return {
    loadSkills: async (options) => {
      skillListLoadGeneration += 1;
      const requestGeneration = skillListLoadGeneration;
      const shouldShowLoading =
        !options?.preferCache || get().skills.length === 0;
      if (shouldShowLoading) {
        set({ isLoading: true, error: null });
      } else {
        set({ error: null });
      }
      try {
        const skills = normalizeSkills(await window.api.skill.getAll());
        if (requestGeneration !== skillListLoadGeneration) {
          return;
        }
        skillBodyHydrationGeneration += 1;
        set({ skills, isLoading: false });
        if (get().searchQuery.trim().length > 0) {
          ensureSearchBodiesHydrated(set, get);
        }
      } catch (error) {
        if (requestGeneration !== skillListLoadGeneration) {
          return;
        }
        console.error("Failed to load skills:", error);
        set({ error: String(error), isLoading: false });
      }
    },
    loadDeployedStatus: (options) => loadDeployedStatus(set, get, options),
    setSkillDangling: (skillId, dangling) => {
      set((state) => {
        const hasCurrent = state.danglingSkillIds.has(skillId);
        if (hasCurrent === dangling) {
          return {};
        }
        const next = new Set(state.danglingSkillIds);
        if (dangling) {
          next.add(skillId);
        } else {
          next.delete(skillId);
        }
        return { danglingSkillIds: next };
      });
    },
  } satisfies Pick<
    SkillLibrarySlice,
    "loadSkills" | "loadDeployedStatus" | "setSkillDangling"
  >;
}

function createLibrarySelectionActions(set: SkillStoreSet, get: SkillStoreGet) {
  return {
    selectSkill: (selectedSkillId) => {
      set({ selectedSkillId });
      if (selectedSkillId) {
        hydrateSelectedSkillBody(set, get, selectedSkillId);
      }
    },
    requestPluginChildSkillDeploy: (skillIds) => {
      const pendingPluginChildDeploySkillIds = Array.from(
        new Set(skillIds.filter((id) => id.trim().length > 0)),
      );
      set({ pendingPluginChildDeploySkillIds });
    },
    consumePluginChildSkillDeployRequest: () => {
      const pendingIds = get().pendingPluginChildDeploySkillIds;
      set({ pendingPluginChildDeploySkillIds: [] });
      return pendingIds;
    },
  } satisfies Pick<
    SkillLibrarySlice,
    | "selectSkill"
    | "requestPluginChildSkillDeploy"
    | "consumePluginChildSkillDeployRequest"
  >;
}

async function createSkill(
  set: SkillStoreSet,
  data: Parameters<SkillLibrarySlice["createSkill"]>[0],
): Promise<Skill | null> {
  set({ isLoading: true, error: null });
  try {
    const created = await window.api.skill.create(data);
    if (!created) {
      set({ isLoading: false });
      return null;
    }
    const skill = normalizeSkill(created);
    set((state) => ({
      skills: [skill, ...state.skills],
      selectedSkillId: skill.id,
      isLoading: false,
    }));
    scheduleAllSaveSync("skill:create");
    return skill;
  } catch (error) {
    console.error("Failed to create skill:", error);
    set({ error: String(error), isLoading: false });
    throw error;
  }
}

const SOURCE_OR_CONTENT_UPDATE_KEYS = new Set<string>([
  "source_id",
  "source_url",
  "content_url",
  "source_branch",
  "source_directory",
  "source_binding_state",
  "registry_slug",
  "installed_version",
  "version",
  "installed_content_hash",
  "installed_directory_fingerprint",
  "directory_fingerprint",
  "content",
  "instructions",
]);

function hasSourceOrContentUpdateField(
  data: Parameters<SkillLibrarySlice["updateSkill"]>[1],
): boolean {
  return Object.keys(data).some((key) =>
    SOURCE_OR_CONTENT_UPDATE_KEYS.has(key),
  );
}

async function updateSkill(
  set: SkillStoreSet,
  id: string,
  data: Parameters<SkillLibrarySlice["updateSkill"]>[1],
): Promise<Skill | null> {
  try {
    const updated = await window.api.skill.update(id, data);
    if (!updated) return null;
    const skill = normalizeSkill(updated);
    set((state) => ({
      skills: state.skills.map((item) => (item.id === id ? skill : item)),
    }));
    if (hasSourceOrContentUpdateField(data)) {
      invalidateSkillRemoteUpdateCache(id);
    }
    scheduleAllSaveSync("skill:update");
    return skill;
  } catch (error) {
    console.error("Failed to update skill:", error);
    throw error;
  }
}

async function syncSkillFromRepo(
  set: SkillStoreSet,
  id: string,
): Promise<Skill | null> {
  try {
    const synced = await window.api.skill.syncFromRepo(id);
    if (!synced) return null;
    const skill = normalizeSkill(synced);
    set((state) => ({
      skills: state.skills.map((item) => (item.id === id ? skill : item)),
    }));
    return skill;
  } catch (error) {
    console.error("Failed to sync skill from repo:", error);
    return null;
  }
}

async function deleteSkill(
  set: SkillStoreSet,
  id: string,
  options: Parameters<SkillLibrarySlice["deleteSkill"]>[1],
): Promise<boolean> {
  try {
    const success =
      options === undefined
        ? await window.api.skill.delete(id)
        : await window.api.skill.delete(id, options);
    if (!success) return false;
    invalidateSkillRemoteUpdateCache(id);
    set((state) => ({
      skills: state.skills.filter((skill) => skill.id !== id),
      selectedSkillId:
        state.selectedSkillId === id ? null : state.selectedSkillId,
    }));
    scheduleAllSaveSync("skill:delete");
    return true;
  } catch (error) {
    console.error("Failed to delete skill:", error);
    return false;
  }
}

function createLibraryCrudActions(set: SkillStoreSet) {
  return {
    createSkill: (data) => createSkill(set, data),
    updateSkill: (id, data) => updateSkill(set, id, data),
    syncSkillFromRepo: (id) => syncSkillFromRepo(set, id),
    deleteSkill: (id, options) => deleteSkill(set, id, options),
  } satisfies Pick<
    SkillLibrarySlice,
    "createSkill" | "updateSkill" | "syncSkillFromRepo" | "deleteSkill"
  >;
}

function createEmptyImportResult(error: unknown): ScannedImportResult {
  return {
    importedCount: 0,
    importedSkills: [],
    skipped: [],
    failed: [{ name: "scan", reason: String(error) }],
  };
}

function getScannedPlatformName(scanned: ScannedSkill): string | undefined {
  return "platformSkillPath" in scanned &&
    typeof scanned.platforms?.[0] === "string"
    ? scanned.platforms[0]
    : undefined;
}

function getImportedSourcePath(scanned: ScannedSkill): string {
  if (
    scanned.installMode === "symlink" &&
    !scanned.isPromptHubManagedLink &&
    scanned.symlinkTargetPath?.trim()
  ) {
    return scanned.symlinkTargetPath.trim();
  }
  return scanned.localPath;
}

function buildScannedSkillRequest(
  scanned: ScannedSkill,
  tags: string[],
  importMode: "copy" | "symlink",
): SkillPackageOperationRequest {
  const sourcePath = getImportedSourcePath(scanned);
  return {
    operation: "install",
    content: scanned.instructions,
    markAsBuiltin: false,
    userTags: tags,
    source: {
      kind: "local-directory",
      directory: sourcePath,
      importMode,
    },
    registrySkill: {
      slug: scanned.name,
      name: scanned.name,
      content: scanned.instructions,
      description: scanned.description ?? "",
      author: scanned.author ?? "",
      version: scanned.version ?? "source",
      tags: scanned.tags ?? [],
      category: "general",
      source_id: buildSkillSourceId({
        sourceType: "installed-source",
        sourceUrl: sourcePath,
      }),
      source_url: sourcePath,
      source_label: getScannedPlatformName(scanned),
    },
  };
}

async function importScannedSkill(
  scanned: ScannedSkill,
  tags: string[],
  importMode: "copy" | "symlink",
): Promise<Skill | null> {
  const result = await window.api.skill.runPackageOperation(
    buildScannedSkillRequest(scanned, tags, importMode),
  );
  if (result.status !== "completed")
    throw new Error(
      "failure" in result
        ? result.failure.summary
        : `Skill package import ${result.status}`,
    );
  return normalizeSkill(result.skill);
}

function recordScannedImportFailure(
  failed: ScannedImportResult["failed"],
  scanned: ScannedSkill,
  error: unknown,
): void {
  const reason = getErrorMessage(error) || "Unknown import error";
  failed.push({ name: scanned.name, reason });
  console.warn(`Failed to import skill "${scanned.name}":`, reason);
}

async function importScannedSkills(
  set: SkillStoreSet,
  get: SkillStoreGet,
  scannedSkills: ScannedSkill[],
  userTagsByPath: Record<string, string[]> | undefined,
  importMode: "copy" | "symlink",
): Promise<ScannedImportResult> {
  set({ isLoading: true, error: null });
  const result: ScannedImportResult = {
    importedCount: 0,
    importedSkills: [],
    skipped: [],
    failed: [],
  };
  try {
    for (const scanned of scannedSkills)
      await importOneScannedSkill(result, scanned, userTagsByPath, importMode);
    skillListLoadGeneration += 1;
    const refreshGeneration = skillListLoadGeneration;
    const skills = normalizeSkills(await window.api.skill.getAll());
    if (refreshGeneration === skillListLoadGeneration) {
      skillBodyHydrationGeneration += 1;
      set({
        skills,
        isLoading: false,
      });
      if (get().searchQuery.trim().length > 0) {
        ensureSearchBodiesHydrated(set, get);
      }
    }
    return result;
  } catch (error) {
    console.error("Failed to import scanned skills:", error);
    set({ error: String(error), isLoading: false });
    return createEmptyImportResult(error);
  }
}

async function importOneScannedSkill(
  result: ScannedImportResult,
  scanned: ScannedSkill,
  userTagsByPath: Record<string, string[]> | undefined,
  importMode: "copy" | "symlink",
): Promise<void> {
  if (!scanned.name || !scanned.name.trim()) {
    result.skipped.push({
      name: scanned.localPath || "unknown",
      reason: "Missing skill name",
    });
    return;
  }
  try {
    const skill = await importScannedSkill(
      scanned,
      userTagsByPath?.[scanned.localPath] ?? [],
      importMode,
    );
    if (skill) {
      result.importedCount += 1;
      result.importedSkills.push(skill);
    }
  } catch (error) {
    recordScannedImportFailure(result.failed, scanned, error);
  }
}

function createLibraryScanActions(set: SkillStoreSet, get: SkillStoreGet) {
  return {
    scanLocalSkills: async () => {
      set({ isLoading: true, error: null });
      try {
        const result: ScanLocalResult = await window.api.skill.scanLocal();
        if (result.imported > 0) {
          skillListLoadGeneration += 1;
          const refreshGeneration = skillListLoadGeneration;
          const skills = normalizeSkills(await window.api.skill.getAll());
          if (refreshGeneration === skillListLoadGeneration) {
            skillBodyHydrationGeneration += 1;
            set({ skills, isLoading: false });
            if (get().searchQuery.trim().length > 0) {
              ensureSearchBodiesHydrated(set, get);
            }
          }
        } else {
          set({ isLoading: false });
        }
        return result;
      } catch (error) {
        console.error("Failed to scan local skills:", error);
        set({ error: String(error), isLoading: false });
        return { imported: 0, skipped: [] };
      }
    },
    scanLocalPreview: async (customPaths) => {
      set({ isLoading: true, error: null });
      try {
        const scannedSkills =
          await window.api.skill.scanLocalPreview(customPaths);
        set({ isLoading: false });
        return scannedSkills;
      } catch (error) {
        console.error("Failed to preview local skills:", error);
        set({ error: String(error), isLoading: false });
        return [];
      }
    },
    importScannedSkills: (scannedSkills, userTagsByPath, importMode = "copy") =>
      importScannedSkills(set, get, scannedSkills, userTagsByPath, importMode),
  } satisfies Pick<
    SkillLibrarySlice,
    "scanLocalSkills" | "scanLocalPreview" | "importScannedSkills"
  >;
}

function updateSafetySummary(
  summary: SkillSafetyBatchSummary,
  skillId: string,
  report: SkillSafetyReport,
): void {
  summary.bySkillId[skillId] = report.level;
  if (report.level === "safe") summary.safe += 1;
  else if (report.level === "warn") summary.warn += 1;
  else if (report.level === "high-risk") summary.highRisk += 1;
  else summary.blocked += 1;
}

async function saveSafetyReportToState(
  set: SkillStoreSet,
  skillId: string,
  report: SkillSafetyReport,
  syncReason: string,
): Promise<void> {
  await window.api.skill.saveSafetyReport(skillId, report);
  set((state) => ({
    skills: state.skills.map((item) =>
      item.id === skillId ? { ...item, safetyReport: report } : item,
    ),
  }));
  scheduleAllSaveSync(syncReason);
}

async function persistScannedSafetyReport(
  set: SkillStoreSet,
  skill: Skill,
  report: SkillSafetyReport,
): Promise<void> {
  try {
    await saveSafetyReportToState(set, skill.id, report, "skill:safety-report");
  } catch (error) {
    console.warn(
      `Failed to persist safety report for skill "${skill.name}":`,
      error,
    );
  }
}

async function scanInstalledSkillSafety(
  set: SkillStoreSet,
  get: SkillStoreGet,
  skillIds: string[] | undefined,
  aiConfig: Parameters<SkillLibrarySlice["scanInstalledSkillSafety"]>[1],
): Promise<SkillSafetyBatchSummary> {
  const skills = get().skills.filter(
    (skill) => !skillIds || skillIds.includes(skill.id),
  );
  const summary: SkillSafetyBatchSummary = {
    total: skills.length,
    safe: 0,
    warn: 0,
    highRisk: 0,
    blocked: 0,
    bySkillId: {},
  };
  for (const skill of skills)
    await scanAndPersistSkillSafety(set, summary, skill, aiConfig);
  return summary;
}

async function scanAndPersistSkillSafety(
  set: SkillStoreSet,
  summary: SkillSafetyBatchSummary,
  skill: Skill,
  aiConfig: Parameters<SkillLibrarySlice["scanInstalledSkillSafety"]>[1],
): Promise<void> {
  let effectiveSkill = skill;
  if (
    needsSkillBodyHydration(skill) &&
    typeof window.api?.skill?.get === "function"
  ) {
    const hydrated = await window.api.skill.get(skill.id);
    if (hydrated) {
      effectiveSkill = normalizeSkill(hydrated);
    }
  }
  const report = await runSkillContentSafetyScan({
    name: effectiveSkill.name,
    content: effectiveSkill.instructions || effectiveSkill.content,
    sourceUrl: effectiveSkill.source_url,
    contentUrl: effectiveSkill.content_url,
    localRepoPath: effectiveSkill.local_repo_path,
    aiConfig,
  });
  const scored = { ...report, score: computeSafetyScore(report) };
  updateSafetySummary(summary, effectiveSkill.id, scored);
  await persistScannedSafetyReport(set, effectiveSkill, scored);
}

function createLibrarySafetyActions(set: SkillStoreSet, get: SkillStoreGet) {
  return {
    scanInstalledSkillSafety: (skillIds, aiConfig) =>
      scanInstalledSkillSafety(set, get, skillIds, aiConfig),
    saveSafetyReport: async (skillId, report) => {
      const scored = {
        ...report,
        score: report.score ?? computeSafetyScore(report),
      };
      await saveSafetyReportToState(
        set,
        skillId,
        scored,
        "skill:save-safety-report",
      );
    },
  } satisfies Pick<
    SkillLibrarySlice,
    "scanInstalledSkillSafety" | "saveSafetyReport"
  >;
}

function createLibraryPlatformActions() {
  return {
    installToPlatform: async (platform, name, mcpConfig) => {
      try {
        await window.api.skill.installToPlatform(platform, name, mcpConfig);
      } catch (error) {
        console.error(`Failed to install to ${platform}:`, error);
        throw error;
      }
    },
    uninstallFromPlatform: async (platform, name) => {
      try {
        await window.api.skill.uninstallFromPlatform(platform, name);
      } catch (error) {
        console.error(`Failed to uninstall from ${platform}:`, error);
        throw error;
      }
    },
    getPlatformStatus: async (name) => {
      try {
        return await window.api.skill.getPlatformStatus(name);
      } catch (error) {
        console.error(`Failed to get platform status for ${name}:`, error);
        return { claude: false, cursor: false };
      }
    },
  } satisfies Pick<
    SkillLibrarySlice,
    "installToPlatform" | "uninstallFromPlatform" | "getPlatformStatus"
  >;
}

function createLibraryFavoriteAction(set: SkillStoreSet, get: SkillStoreGet) {
  return {
    toggleFavorite: async (id) => {
      const skill = get().skills.find((item) => item.id === id);
      if (!skill) return;
      try {
        const updated = await window.api.skill.update(id, {
          is_favorite: !skill.is_favorite,
        });
        if (updated) {
          set((state) => ({
            skills: state.skills.map((item) =>
              item.id === id ? updated : item,
            ),
          }));
        }
      } catch (error) {
        console.error("Failed to toggle favorite:", error);
      }
    },
  } satisfies Pick<SkillLibrarySlice, "toggleFavorite">;
}

function createLibraryViewActions(set: SkillStoreSet, get: SkillStoreGet) {
  return {
    setViewMode: (viewMode) => set({ viewMode }),
    setGalleryColumns: (galleryColumns) => set({ galleryColumns }),
    setSearchQuery: (searchQuery) => {
      set({ searchQuery });
      if (searchQuery.trim().length > 0) {
        ensureSearchBodiesHydrated(set, get);
      }
    },
    setFilterType: (filterType) => set({ filterType }),
    toggleFilterTag: (tag) => {
      const filterTags = get().filterTags;
      set({
        filterTags: filterTags.includes(tag)
          ? filterTags.filter((item) => item !== tag)
          : [...filterTags, tag],
      });
    },
    clearFilterTags: () => set({ filterTags: [] }),
    getFilteredSkills: () => {
      const state = get();
      return filterVisibleSkills({
        deployedSkillNames: state.deployedSkillNames,
        platformStatuses: state.skillPlatformStatuses,
        filterTags: state.filterTags,
        includeFrontmatter:
          useSettingsStore.getState().skillTagFilterIncludeFrontmatter,
        filterType: state.filterType,
        searchQuery: state.searchQuery,
        skills: state.skills,
        storeView: state.storeView,
      });
    },
  } satisfies Pick<
    SkillLibrarySlice,
    | "setViewMode"
    | "setGalleryColumns"
    | "setSearchQuery"
    | "setFilterType"
    | "toggleFilterTag"
    | "clearFilterTags"
    | "getFilteredSkills"
  >;
}

export function createSkillLibraryActions(
  set: SkillStoreSet,
  get: SkillStoreGet,
): Omit<
  SkillLibrarySlice,
  | "skills"
  | "selectedSkillId"
  | "isLoading"
  | "error"
  | "viewMode"
  | "galleryColumns"
  | "searchQuery"
  | "filterType"
  | "filterTags"
  | "deployedSkillNames"
  | "danglingSkillIds"
  | "skillPlatformStatuses"
  | "distributionStatusError"
  | "pendingPluginChildDeploySkillIds"
> {
  return Object.assign(
    {},
    createLibraryLoadActions(set, get),
    createLibrarySelectionActions(set, get),
    createLibraryCrudActions(set),
    createLibraryScanActions(set, get),
    createLibrarySafetyActions(set, get),
    createLibraryPlatformActions(),
    createLibraryFavoriteAction(set, get),
    createLibraryViewActions(set, get),
  );
}
