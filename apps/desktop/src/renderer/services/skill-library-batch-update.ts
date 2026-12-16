import type {
  CommunitySharePackageRemoteDetail,
  RegistrySkill,
  Skill,
  SkillPackageSnapshot,
} from "@prompthub/shared/types";
import {
  buildSkillSourceUpdateCheck,
  computeSkillPackageFingerprintV1Sync,
  SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
} from "@prompthub/shared/utils/skill-source-update";
import {
  getCloudSkillMarkdown,
  getCloudStorePackage,
  isCloudRegistrySkill,
} from "./cloud-store";
import { normalizeSkill } from "./skill-normalize";
import {
  computeSingleFileSkillPackageFingerprint,
  isLinkedLocalSkill,
  isLocalRegistrySkill,
  resolveRegistrySkillGitPackage,
  shouldCloneRegistrySkillPackage,
  type ResolvedRegistrySkillGitPackage,
} from "./skill-source-resolver";
import { isLikelyLocalSource } from "./skill-store-source";
import {
  areSkillStoreVersionsEqual,
  getRegistrySkillUpdateStatus,
  type RegistrySkillUpdateStatus,
} from "./skill-store-update";
import { sanitizeSourceUpdateError } from "../stores/skill/skill-store-domain";
import { findInstalledSkillSourceCandidate } from "../stores/skill/skill-source-update-workflow";
import type { SkillState } from "../stores/skill/skill-store-types";

export const SKILL_REMOTE_UPDATE_CACHE_TTL_MS = 30 * 60 * 1000;
export const SKILL_REMOTE_UPDATE_MAX_CONCURRENCY = 3;
export const SKILL_REMOTE_UPDATE_TIMEOUT_MS = 15_000;

const COMMUNITY_SHARE_SKILL_SOURCE_ID_PATTERN =
  /^community-share:skill:([a-zA-Z0-9_-]+)$/i;

export type SkillBatchRegistryState = Pick<
  SkillState,
  "registrySkills" | "remoteStoreEntries"
>;

export type SkillBatchUpdateStatus = Exclude<
  RegistrySkillUpdateStatus,
  "not-installed"
>;

export interface SkillRemoteUpdateCacheEntry {
  skillId: string;
  status: SkillBatchUpdateStatus;
  checkedAt: number;
  sourceSignature: string;
  remoteVersion?: string;
  sourceError?: string;
}

export interface SkillBatchUpdateCheckOptions {
  force?: boolean;
  concurrency?: number;
  ttlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

export interface SkillBatchUpdateSummary {
  checkedCount: number;
  cachedCount: number;
  skippedCount: number;
  trackableCount: number;
  updatableIds: string[];
  unavailableCount: number;
  baselineMissingCount: number;
}

type RemoteProbeTarget =
  | { kind: "community-share"; shareId: string }
  | { kind: "cloud-store"; candidate: RegistrySkill }
  | { kind: "remote-zip"; candidate: RegistrySkill; zipUrl: string }
  | {
      kind: "remote-git";
      candidate: RegistrySkill;
      gitPackage: ResolvedRegistrySkillGitPackage;
    }
  | { kind: "content-url"; candidate: RegistrySkill; contentUrl: string };

interface InFlightSourceFetch<T> {
  startedPromise: Promise<void>;
  resultPromise: Promise<T>;
}

interface SemaphoreWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const remoteUpdateCache = new Map<string, SkillRemoteUpdateCacheEntry>();
const inFlightSkillChecks = new Map<
  string,
  Promise<SkillRemoteUpdateCacheEntry>
>();
const inFlightSourceFetches = new Map<string, InFlightSourceFetch<unknown>>();
const skillInvalidationEpochs = new Map<string, number>();
const cacheListeners = new Set<() => void>();

let globalCacheVersion = 0;
let dismissedUpdatableSkillIds: Set<string> | null = null;
let semaphoreGeneration = 0;
let activeSourceFetches = 0;
const sourceFetchWaiters: SemaphoreWaiter[] = [];

function notifyCacheListeners(): void {
  globalCacheVersion += 1;
  for (const listener of cacheListeners) {
    listener();
  }
}

function getSkillEpoch(skillId: string): number {
  return skillInvalidationEpochs.get(skillId) ?? 0;
}

function bumpSkillEpoch(skillId: string): void {
  skillInvalidationEpochs.set(skillId, getSkillEpoch(skillId) + 1);
}

async function acquireSourceFetchSlot(queueTimeoutMs: number): Promise<number> {
  const generation = semaphoreGeneration;
  if (activeSourceFetches < SKILL_REMOTE_UPDATE_MAX_CONCURRENCY) {
    activeSourceFetches += 1;
    return generation;
  }

  await new Promise<void>((resolve, reject) => {
    const waiter: SemaphoreWaiter = {
      resolve: () => {
        if (waiter.timer !== undefined) {
          clearTimeout(waiter.timer);
        }
        resolve();
      },
      reject: (error: Error) => {
        if (waiter.timer !== undefined) {
          clearTimeout(waiter.timer);
        }
        reject(error);
      },
    };
    if (Number.isFinite(queueTimeoutMs) && queueTimeoutMs > 0) {
      waiter.timer = setTimeout(() => {
        const index = sourceFetchWaiters.indexOf(waiter);
        if (index !== -1) {
          sourceFetchWaiters.splice(index, 1);
        }
        reject(
          new Error(
            `Skill remote update queue timed out (${queueTimeoutMs}ms)`,
          ),
        );
      }, queueTimeoutMs);
    }
    sourceFetchWaiters.push(waiter);
  });

  return generation;
}

function releaseSourceFetchSlot(generation: number): void {
  if (generation !== semaphoreGeneration) {
    return;
  }
  const next = sourceFetchWaiters.shift();
  if (next) {
    // Transfer the occupied slot directly so activeSourceFetches stays <= max concurrency.
    next.resolve();
    return;
  }
  activeSourceFetches = Math.max(0, activeSourceFetches - 1);
}

/**
 * Subscribe to changes in the session-level remote Skill update cache and banner state.
 *
 * @param listener Callback invoked whenever cache or banner dismissal state changes
 * @returns Unsubscribe function
 */
export function subscribeSkillRemoteUpdateCache(
  listener: () => void,
): () => void {
  cacheListeners.add(listener);
  return () => {
    cacheListeners.delete(listener);
  };
}

/**
 * Return the monotonically increasing cache revision for React snapshots.
 *
 * @returns Current cache revision number
 */
export function getSkillRemoteUpdateCacheVersion(): number {
  return globalCacheVersion;
}

/**
 * Remember banner dismissal for the current set of updatable Skill IDs across
 * view unmounts within the same session.
 *
 * @param updatableIds Current updatable Skill IDs being dismissed
 */
export function dismissSkillUpdateBannerForSession(
  updatableIds: Iterable<string>,
): void {
  dismissedUpdatableSkillIds = new Set(updatableIds);
  notifyCacheListeners();
}

/**
 * Clear session-level banner dismissal so newly detected or manually checked
 * updates display the banner again.
 */
export function clearSkillUpdateBannerDismissal(): void {
  if (dismissedUpdatableSkillIds === null) {
    return;
  }
  dismissedUpdatableSkillIds = null;
  notifyCacheListeners();
}

/**
 * Return `true` when the banner has been dismissed for this session and no new
 * updatable Skill IDs have appeared since dismissal.
 *
 * @param currentUpdatableIds Current set of updatable Skill IDs
 * @returns Whether the banner should remain hidden
 */
export function isSkillUpdateBannerDismissedForSet(
  currentUpdatableIds: ReadonlySet<string>,
): boolean {
  if (!dismissedUpdatableSkillIds || currentUpdatableIds.size === 0) {
    return false;
  }
  for (const id of currentUpdatableIds) {
    if (!dismissedUpdatableSkillIds.has(id)) {
      return false;
    }
  }
  return true;
}

/**
 * Extract the 12-char community share ID from a Skill installed via Community Share.
 *
 * @param skill Installed Skill metadata
 * @returns Share ID when matched, otherwise `null`
 */
export function extractCommunityShareSkillId(
  skill: Pick<Skill, "source_id">,
): string | null {
  const sourceId = skill.source_id?.trim();
  if (!sourceId) return null;
  const match = sourceId.match(COMMUNITY_SHARE_SKILL_SOURCE_ID_PATTERN);
  return match?.[1] ?? null;
}

/**
 * Compute a deterministic signature for a Skill's tracked source and baseline.
 * Any change to source binding or installed baseline invalidates prior cache entries.
 *
 * @param skill Installed Skill metadata
 * @returns Stable source-and-baseline signature string
 */
export function buildSkillUpdateSourceSignature(skill: Skill): string {
  return [
    skill.source_id ?? "",
    skill.source_url ?? "",
    skill.content_url ?? "",
    skill.source_branch ?? "",
    skill.source_directory ?? "",
    skill.source_binding_state ?? "",
    skill.registry_slug ?? "",
    skill.installed_version ?? "",
    skill.version ?? "",
    skill.installed_content_hash ?? "",
    skill.installed_directory_fingerprint ?? "",
    skill.directory_fingerprint ?? "",
  ].join("\u001f");
}

/**
 * Return true only for statuses that represent an upstream update to surface.
 * Local-only modifications (`local-modified`), `baseline-missing`, `source-unavailable`,
 * `up-to-date`, and `no-source` are explicitly excluded.
 *
 * @param status Update reconciliation status
 * @returns Whether the status indicates an available upstream update
 */
export function isSkillUpdateStatusActionable(
  status: SkillBatchUpdateStatus | RegistrySkillUpdateStatus | null | undefined,
): boolean {
  return status === "update-available" || status === "conflict";
}

function resolveRemoteProbeTarget(
  skill: Skill,
  state: SkillBatchRegistryState,
): RemoteProbeTarget | null {
  if (skill.source_binding_state === "detached") {
    return null;
  }
  if (isLinkedLocalSkill(skill)) {
    return null;
  }
  if (
    typeof skill.source_url === "string" &&
    skill.source_url.trim() &&
    isLikelyLocalSource(skill.source_url)
  ) {
    return null;
  }
  if (
    typeof skill.content_url === "string" &&
    skill.content_url.trim() &&
    isLikelyLocalSource(skill.content_url)
  ) {
    return null;
  }

  const communityShareId = extractCommunityShareSkillId(skill);
  if (communityShareId) {
    return { kind: "community-share", shareId: communityShareId };
  }

  const candidate = findInstalledSkillSourceCandidate(state, skill);
  if (!candidate || isLocalRegistrySkill(candidate)) {
    return null;
  }
  if (isCloudRegistrySkill(candidate)) {
    return { kind: "cloud-store", candidate };
  }
  if (candidate.package_url?.trim()) {
    return {
      kind: "remote-zip",
      candidate,
      zipUrl: candidate.package_url.trim(),
    };
  }
  const gitPackage = shouldCloneRegistrySkillPackage(candidate)
    ? resolveRegistrySkillGitPackage(candidate)
    : null;
  if (gitPackage) {
    return { kind: "remote-git", candidate, gitPackage };
  }
  if (
    candidate.content_url?.trim() &&
    !isLikelyLocalSource(candidate.content_url)
  ) {
    return {
      kind: "content-url",
      candidate,
      contentUrl: candidate.content_url.trim(),
    };
  }
  return null;
}

/**
 * Determine whether an installed Skill has a remote trackable upstream source
 * eligible for read-only batch update probing.
 * Pure local (`no-source`), detached, and local-linked (`local_repo_path`) skills
 * always return `false`.
 *
 * @param skill Installed Skill
 * @param state Registry and remote store catalogs
 * @returns `true` if the skill should be included in remote batch checks
 */
export function isSkillTrackableForRemoteUpdate(
  skill: Skill,
  state: SkillBatchRegistryState,
): boolean {
  return resolveRemoteProbeTarget(skill, state) !== null;
}

/**
 * Read a cached entry if it matches the skill's current source signature and TTL.
 *
 * @param skill Installed Skill
 * @param now Current timestamp in milliseconds
 * @param ttlMs Cache TTL in milliseconds
 * @returns Valid cache entry or `null`
 */
export function getFreshSkillRemoteUpdateEntry(
  skill: Skill,
  now = Date.now(),
  ttlMs = SKILL_REMOTE_UPDATE_CACHE_TTL_MS,
): SkillRemoteUpdateCacheEntry | null {
  const entry = remoteUpdateCache.get(skill.id);
  if (!entry) return null;
  if (entry.sourceSignature !== buildSkillUpdateSourceSignature(skill)) {
    return null;
  }
  if (now - entry.checkedAt >= ttlMs) {
    return null;
  }
  return entry;
}

/**
 * Check whether any remote-trackable Skill is missing a fresh cache entry.
 *
 * @param skills Installed skills
 * @param state Registry and remote store catalogs
 * @param options Optional clock and TTL override
 * @returns `true` if a silent background check is needed
 */
export function hasStaleTrackableSkills(
  skills: Skill[],
  state: SkillBatchRegistryState,
  options: { now?: number; ttlMs?: number } = {},
): boolean {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? SKILL_REMOTE_UPDATE_CACHE_TTL_MS;
  return skills.some(
    (skill) =>
      isSkillTrackableForRemoteUpdate(skill, state) &&
      !getFreshSkillRemoteUpdateEntry(skill, now, ttlMs),
  );
}

/**
 * Merge catalog-based updatable Skill IDs with session-cached remote probe results.
 * Filters out deleted, detached, or signature-mismatched skills automatically.
 *
 * @param skills Current installed skills
 * @param catalogUpdatableIds Updatable IDs from `getSkillsWithStoreUpdates`
 * @returns Unified set of Skill IDs with available upstream updates
 */
export function mergeSkillsWithUpdates(
  skills: Skill[],
  catalogUpdatableIds: ReadonlySet<string>,
): Set<string> {
  const merged = new Set<string>();
  for (const skill of skills) {
    if (skill.source_binding_state === "detached") {
      continue;
    }
    if (catalogUpdatableIds.has(skill.id)) {
      merged.add(skill.id);
      continue;
    }
    const cached = remoteUpdateCache.get(skill.id);
    if (
      cached &&
      cached.sourceSignature === buildSkillUpdateSourceSignature(skill) &&
      isSkillUpdateStatusActionable(cached.status)
    ) {
      merged.add(skill.id);
    }
  }
  return merged;
}

/**
 * Record an already-computed single-skill update check result into the session cache.
 *
 * @param skill Installed Skill
 * @param status Resolved update status
 * @param options Optional remote version / error / clock
 */
export function recordSkillRemoteUpdateCacheEntry(
  skill: Skill,
  status: RegistrySkillUpdateStatus,
  options: { remoteVersion?: string; sourceError?: string; now?: number } = {},
): void {
  if (status === "not-installed") {
    invalidateSkillRemoteUpdateCache(skill.id);
    return;
  }
  bumpSkillEpoch(skill.id);
  remoteUpdateCache.set(skill.id, {
    skillId: skill.id,
    status,
    checkedAt: options.now ?? Date.now(),
    sourceSignature: buildSkillUpdateSourceSignature(skill),
    ...(options.remoteVersion ? { remoteVersion: options.remoteVersion } : {}),
    ...(options.sourceError ? { sourceError: options.sourceError } : {}),
  });
  notifyCacheListeners();
}

/**
 * Mark a freshly updated Skill as `up-to-date` in the session cache so badges
 * and banner counts decrement immediately without waiting for another probe.
 *
 * @param skill Updated Skill
 * @param now Optional clock timestamp
 */
export function markSkillUpToDateInRemoteUpdateCache(
  skill: Skill,
  now = Date.now(),
): void {
  recordSkillRemoteUpdateCacheEntry(skill, "up-to-date", { now });
}

/**
 * Precisely invalidate one Skill's cached update status, or clear all entries when omitted.
 *
 * @param skillId Optional target Skill ID
 */
export function invalidateSkillRemoteUpdateCache(skillId?: string): void {
  if (skillId) {
    bumpSkillEpoch(skillId);
    const existed = remoteUpdateCache.delete(skillId);
    if (existed) {
      notifyCacheListeners();
    }
    return;
  }
  for (const id of remoteUpdateCache.keys()) {
    bumpSkillEpoch(id);
  }
  if (remoteUpdateCache.size > 0) {
    remoteUpdateCache.clear();
    notifyCacheListeners();
  }
}

/**
 * Reset all cache, dismissal, semaphore, and in-flight state for isolated unit tests.
 */
export function resetSkillRemoteUpdateCacheForTests(): void {
  remoteUpdateCache.clear();
  inFlightSkillChecks.clear();
  inFlightSourceFetches.clear();
  skillInvalidationEpochs.clear();
  dismissedUpdatableSkillIds = null;
  semaphoreGeneration += 1;
  activeSourceFetches = 0;
  while (sourceFetchWaiters.length > 0) {
    const waiter = sourceFetchWaiters.shift();
    if (waiter?.timer !== undefined) {
      clearTimeout(waiter.timer);
    }
  }
  globalCacheVersion = 0;
}

async function withProbeTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(`Skill remote update probe timed out (${timeoutMs}ms)`),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function normalizeGitRepoKey(repoUrl: string): string {
  return repoUrl
    .trim()
    .replace(/\/+$/u, "")
    .replace(/\.git$/iu, "")
    .toLowerCase();
}

function normalizeGitDirectoryKey(directory?: string): string {
  return (directory ?? "").trim().replace(/^\/+|\/+$/gu, "");
}

function buildRemoteGitSourceKey(
  mode: "fingerprint" | "snapshot",
  gitPackage: ResolvedRegistrySkillGitPackage,
): string {
  const dir = normalizeGitDirectoryKey(gitPackage.directory);
  const skillNameKey = dir ? "" : (gitPackage.skillName ?? "").trim().toLowerCase();
  return [
    "remote-git",
    mode,
    normalizeGitRepoKey(gitPackage.repoUrl),
    (gitPackage.branch ?? "").trim(),
    dir,
    skillNameKey,
  ].join("\u001f");
}

function buildTaskSourceGroupKey(
  skill: Skill,
  target: RemoteProbeTarget,
): string {
  switch (target.kind) {
    case "community-share":
      return `community-share\u001f${target.shareId.trim().toLowerCase()}`;
    case "remote-git": {
      const canUseFingerprint = Boolean(
        skill.installed_directory_fingerprint &&
          skill.directory_fingerprint &&
          skill.fingerprint_algorithm === SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
      );
      return buildRemoteGitSourceKey(
        canUseFingerprint ? "fingerprint" : "snapshot",
        target.gitPackage,
      );
    }
    case "remote-zip":
      return `remote-zip\u001f${target.zipUrl.trim()}`;
    case "cloud-store":
      return `cloud-store\u001f${(target.candidate.source_id || target.candidate.slug).trim().toLowerCase()}`;
    case "content-url":
      return `content-url\u001f${target.contentUrl.trim()}`;
  }
}

async function fetchRemoteSourceWithConcurrencyAndDedupe<T>(
  sourceKey: string,
  fetchFn: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let record = inFlightSourceFetches.get(sourceKey) as
    | InFlightSourceFetch<T>
    | undefined;

  if (!record) {
    const queueTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs * 2 : 0;
    let markStarted: () => void = () => {};
    const startedPromise = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const resultPromise = (async (): Promise<T> => {
      let slotGeneration: number | null = null;
      try {
        slotGeneration = await acquireSourceFetchSlot(queueTimeoutMs);
        markStarted();
        return await fetchFn();
      } finally {
        markStarted();
        if (slotGeneration !== null) {
          releaseSourceFetchSlot(slotGeneration);
        }
        if (inFlightSourceFetches.get(sourceKey)?.resultPromise === resultPromise) {
          inFlightSourceFetches.delete(sourceKey);
        }
      }
    })();

    // Prevent unhandled rejections if a caller stops waiting due to probe timeout.
    resultPromise.catch(() => {});
    record = { startedPromise, resultPromise };
    inFlightSourceFetches.set(sourceKey, record as InFlightSourceFetch<unknown>);
  }

  // Wait for semaphore acquisition (or queue error) before starting the active probe timer.
  await Promise.race([
    record.startedPromise,
    record.resultPromise.then(
      () => undefined,
      () => undefined,
    ),
  ]);
  return withProbeTimeout(record.resultPromise, timeoutMs);
}

async function hydrateSkillReadOnlyIfNeeded(skill: Skill): Promise<Skill> {
  if (skill.content !== undefined || skill.instructions !== undefined) {
    return skill;
  }
  if (
    skill.installed_directory_fingerprint &&
    skill.directory_fingerprint &&
    skill.fingerprint_algorithm === SKILL_PACKAGE_FINGERPRINT_ALGORITHM
  ) {
    return skill;
  }
  const skillApi = window.api?.skill;
  if (!skillApi || typeof skillApi.get !== "function") {
    return skill;
  }
  try {
    const full = await skillApi.get(skill.id);
    if (!full) return skill;
    const normalized = normalizeSkill(full);
    return {
      ...skill,
      content: normalized.content,
      instructions: normalized.instructions,
    };
  } catch {
    return skill;
  }
}

function hasLocalDirectoryChange(skill: Skill): boolean {
  return Boolean(
    skill.directory_fingerprint &&
      skill.installed_directory_fingerprint &&
      skill.directory_fingerprint !== skill.installed_directory_fingerprint,
  );
}

async function probeCommunityShareSkill(
  skill: Skill,
  shareId: string,
  timeoutMs: number,
): Promise<{ status: SkillBatchUpdateStatus; remoteVersion?: string }> {
  const fetchDetail = window.api?.communityShare?.fetchPackageShareDetail;
  if (typeof fetchDetail !== "function") {
    throw new Error("Community share detail API is unavailable");
  }
  const sourceKey = `community-share\u001f${shareId.trim().toLowerCase()}`;
  const detail = await fetchRemoteSourceWithConcurrencyAndDedupe<CommunitySharePackageRemoteDetail>(
    sourceKey,
    () => fetchDetail("skill", shareId),
    timeoutMs,
  );
  const remoteVersion = `v${detail.version}`;
  const localModified = hasLocalDirectoryChange(skill);

  if (
    detail.existingImport &&
    (!detail.existingImport.assetId ||
      detail.existingImport.assetId === skill.id)
  ) {
    if (detail.existingImport.hasUpdate) {
      return {
        status: localModified ? "conflict" : "update-available",
        remoteVersion,
      };
    }
    return {
      status: localModified ? "local-modified" : "up-to-date",
      remoteVersion,
    };
  }

  const installedVersion = skill.installed_version ?? skill.version;
  if (!installedVersion?.trim()) {
    return { status: "baseline-missing", remoteVersion };
  }
  const remoteChanged = !areSkillStoreVersionsEqual(
    installedVersion,
    String(detail.version),
  );
  if (remoteChanged) {
    return {
      status: localModified ? "conflict" : "update-available",
      remoteVersion,
    };
  }
  return {
    status: localModified ? "local-modified" : "up-to-date",
    remoteVersion,
  };
}

async function probeRemoteGitSkill(
  skill: Skill,
  candidate: RegistrySkill,
  gitPackage: ResolvedRegistrySkillGitPackage,
  timeoutMs: number,
): Promise<{ status: SkillBatchUpdateStatus; remoteVersion?: string }> {
  const skillApi = window.api?.skill;
  if (
    skill.installed_directory_fingerprint &&
    skill.directory_fingerprint &&
    skill.fingerprint_algorithm === SKILL_PACKAGE_FINGERPRINT_ALGORITHM &&
    typeof skillApi?.getRemoteGitPackageFingerprint === "function"
  ) {
    const fingerprintKey = buildRemoteGitSourceKey("fingerprint", gitPackage);
    const snapshotKey = buildRemoteGitSourceKey("snapshot", gitPackage);
    let remoteDirectoryFingerprint: string;
    if (inFlightSourceFetches.has(snapshotKey)) {
      const snapshot =
        await fetchRemoteSourceWithConcurrencyAndDedupe<SkillPackageSnapshot>(
          snapshotKey,
          () => skillApi.getRemoteGitPackageSnapshot(gitPackage),
          timeoutMs,
        );
      remoteDirectoryFingerprint = snapshot.directoryFingerprint;
    } else {
      remoteDirectoryFingerprint =
        await fetchRemoteSourceWithConcurrencyAndDedupe<string>(
          fingerprintKey,
          () => skillApi.getRemoteGitPackageFingerprint(gitPackage),
          timeoutMs,
        );
    }
    const check = buildSkillSourceUpdateCheck({
      skillId: skill.id,
      sourceIdentity:
        candidate.source_id || skill.source_id || gitPackage.repoUrl,
      localDirectoryFingerprint: skill.directory_fingerprint,
      installedDirectoryFingerprint: skill.installed_directory_fingerprint,
      remoteDirectoryFingerprint,
      fingerprintAlgorithm: skill.fingerprint_algorithm,
      localVersion: skill.version,
      installedVersion: skill.installed_version,
      remoteVersion: candidate.version,
    });
    return { status: check.status, remoteVersion: candidate.version };
  }

  if (typeof skillApi?.getRemoteGitPackageSnapshot !== "function") {
    throw new Error("Remote git package snapshot API is unavailable");
  }
  const hydratedSkill = await hydrateSkillReadOnlyIfNeeded(skill);
  const snapshotKey = buildRemoteGitSourceKey("snapshot", gitPackage);
  const snapshot =
    await fetchRemoteSourceWithConcurrencyAndDedupe<SkillPackageSnapshot>(
      snapshotKey,
      () => skillApi.getRemoteGitPackageSnapshot(gitPackage),
      timeoutMs,
    );
  const check = await getRegistrySkillUpdateStatus(
    hydratedSkill,
    { ...candidate, directory_fingerprint: snapshot.directoryFingerprint },
    snapshot.content,
  );
  return {
    status: check.status === "not-installed" ? "no-source" : check.status,
    remoteVersion: candidate.version,
  };
}

async function probeRemoteZipSkill(
  skill: Skill,
  candidate: RegistrySkill,
  zipUrl: string,
  timeoutMs: number,
): Promise<{ status: SkillBatchUpdateStatus; remoteVersion?: string }> {
  const getSnapshot = window.api?.skill?.getRemoteZipPackageSnapshot;
  if (typeof getSnapshot !== "function") {
    throw new Error("Remote zip package snapshot API is unavailable");
  }
  const hydratedSkill = await hydrateSkillReadOnlyIfNeeded(skill);
  const sourceKey = `remote-zip\u001f${zipUrl.trim()}`;
  const snapshot =
    await fetchRemoteSourceWithConcurrencyAndDedupe<SkillPackageSnapshot>(
      sourceKey,
      () => getSnapshot({ zipUrl }),
      timeoutMs,
    );
  const check = await getRegistrySkillUpdateStatus(
    hydratedSkill,
    { ...candidate, directory_fingerprint: snapshot.directoryFingerprint },
    snapshot.content,
  );
  return {
    status: check.status === "not-installed" ? "no-source" : check.status,
    remoteVersion: candidate.version,
  };
}

async function probeCloudStoreSkill(
  skill: Skill,
  candidate: RegistrySkill,
  timeoutMs: number,
): Promise<{ status: SkillBatchUpdateStatus; remoteVersion?: string }> {
  const sourceKey = `cloud-store\u001f${(candidate.source_id || candidate.slug).trim().toLowerCase()}`;
  const cloudPackage = await fetchRemoteSourceWithConcurrencyAndDedupe(
    sourceKey,
    () => getCloudStorePackage(candidate),
    timeoutMs,
  );
  const remoteContent = getCloudSkillMarkdown(cloudPackage);
  const remoteFingerprint = computeSkillPackageFingerprintV1Sync(
    cloudPackage.package.files.map((file) => ({
      path: file.path,
      content: file.content,
    })),
  ).fingerprint;
  const remoteVersion = cloudPackage.release.versionLabel || candidate.version;
  const hydratedSkill = await hydrateSkillReadOnlyIfNeeded(skill);
  const check = await getRegistrySkillUpdateStatus(
    hydratedSkill,
    {
      ...candidate,
      version: remoteVersion,
      directory_fingerprint: remoteFingerprint,
    },
    remoteContent,
  );
  return {
    status: check.status === "not-installed" ? "no-source" : check.status,
    remoteVersion,
  };
}

async function probeContentUrlSkill(
  skill: Skill,
  candidate: RegistrySkill,
  contentUrl: string,
  timeoutMs: number,
): Promise<{ status: SkillBatchUpdateStatus; remoteVersion?: string }> {
  const fetchRemoteContent = window.api?.skill?.fetchRemoteContent;
  if (typeof fetchRemoteContent !== "function") {
    throw new Error("Remote content fetch API is unavailable");
  }
  const sourceKey = `content-url\u001f${contentUrl.trim()}`;
  const remoteContent = await fetchRemoteSourceWithConcurrencyAndDedupe(
    sourceKey,
    () => fetchRemoteContent(contentUrl),
    timeoutMs,
  );
  if (typeof remoteContent !== "string" || !remoteContent.trim()) {
    throw new Error("Remote content response is empty");
  }
  const hydratedSkill = await hydrateSkillReadOnlyIfNeeded(skill);
  const remoteDirectoryFingerprint =
    computeSingleFileSkillPackageFingerprint(remoteContent);
  const check = await getRegistrySkillUpdateStatus(
    hydratedSkill,
    { ...candidate, directory_fingerprint: remoteDirectoryFingerprint },
    remoteContent,
  );
  return {
    status: check.status === "not-installed" ? "no-source" : check.status,
    remoteVersion: candidate.version,
  };
}

async function executeReadOnlyProbe(
  skill: Skill,
  target: RemoteProbeTarget,
  timeoutMs: number,
): Promise<{ status: SkillBatchUpdateStatus; remoteVersion?: string }> {
  switch (target.kind) {
    case "community-share":
      return probeCommunityShareSkill(skill, target.shareId, timeoutMs);
    case "remote-git":
      return probeRemoteGitSkill(
        skill,
        target.candidate,
        target.gitPackage,
        timeoutMs,
      );
    case "remote-zip":
      return probeRemoteZipSkill(
        skill,
        target.candidate,
        target.zipUrl,
        timeoutMs,
      );
    case "cloud-store":
      return probeCloudStoreSkill(skill, target.candidate, timeoutMs);
    case "content-url":
      return probeContentUrlSkill(
        skill,
        target.candidate,
        target.contentUrl,
        timeoutMs,
      );
  }
}

async function checkSingleSkillWithDedupe(
  skill: Skill,
  target: RemoteProbeTarget,
  options: { timeoutMs: number; now: () => number },
): Promise<SkillRemoteUpdateCacheEntry> {
  const sourceSignature = buildSkillUpdateSourceSignature(skill);
  const dedupeKey = `${skill.id}:${sourceSignature}`;
  const existingInFlight = inFlightSkillChecks.get(dedupeKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const epochBefore = getSkillEpoch(skill.id);
  const promise = (async (): Promise<SkillRemoteUpdateCacheEntry> => {
    try {
      const result = await executeReadOnlyProbe(
        skill,
        target,
        options.timeoutMs,
      );
      const entry: SkillRemoteUpdateCacheEntry = {
        skillId: skill.id,
        status: result.status,
        checkedAt: options.now(),
        sourceSignature,
        ...(result.remoteVersion ? { remoteVersion: result.remoteVersion } : {}),
      };
      if (getSkillEpoch(skill.id) === epochBefore) {
        remoteUpdateCache.set(skill.id, entry);
        notifyCacheListeners();
      }
      return entry;
    } catch (error) {
      const entry: SkillRemoteUpdateCacheEntry = {
        skillId: skill.id,
        status: "source-unavailable",
        checkedAt: options.now(),
        sourceSignature,
        sourceError: sanitizeSourceUpdateError(error),
      };
      if (getSkillEpoch(skill.id) === epochBefore) {
        remoteUpdateCache.set(skill.id, entry);
        notifyCacheListeners();
      }
      return entry;
    } finally {
      inFlightSkillChecks.delete(dedupeKey);
    }
  })();

  inFlightSkillChecks.set(dedupeKey, promise);
  return promise;
}

/**
 * Run a non-mutating, bounded-concurrency batch update check across installed
 * Skills that have remote trackable sources.
 * Never mutates SQLite, never triggers sync, and never overwrites installed Skill files
 * (main-process remote Git/ZIP snapshot probes may use cleaned temporary staging folders).
 *
 * @param skills Installed skills to inspect
 * @param state Registry and remote store catalogs
 * @param options Concurrency, cache TTL, force flag, and timeout overrides
 * @returns Batch summary including updatable IDs, unavailable sources, and baseline-missing count
 */
export async function checkInstalledSkillsRemoteUpdatesBatch(
  skills: Skill[],
  state: SkillBatchRegistryState,
  options: SkillBatchUpdateCheckOptions = {},
): Promise<SkillBatchUpdateSummary> {
  const nowFn = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? SKILL_REMOTE_UPDATE_CACHE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? SKILL_REMOTE_UPDATE_TIMEOUT_MS;
  const force = options.force === true;
  const requestedConcurrency =
    options.concurrency ?? SKILL_REMOTE_UPDATE_MAX_CONCURRENCY;
  const maxConcurrency = Math.max(
    1,
    Math.min(SKILL_REMOTE_UPDATE_MAX_CONCURRENCY, requestedConcurrency),
  );

  let skippedCount = 0;
  let cachedCount = 0;
  const entriesBySkillId = new Map<string, SkillRemoteUpdateCacheEntry>();
  const pendingTasks: Array<{ skill: Skill; target: RemoteProbeTarget }> = [];

  for (const skill of skills) {
    const target = resolveRemoteProbeTarget(skill, state);
    if (!target) {
      skippedCount += 1;
      continue;
    }
    if (!force) {
      const cached = getFreshSkillRemoteUpdateEntry(skill, nowFn(), ttlMs);
      if (cached) {
        cachedCount += 1;
        entriesBySkillId.set(skill.id, cached);
        continue;
      }
    }
    pendingTasks.push({ skill, target });
  }

  let checkedCount = 0;
  if (pendingTasks.length > 0) {
    const groupedTasks = new Map<
      string,
      Array<{ skill: Skill; target: RemoteProbeTarget }>
    >();
    for (const task of pendingTasks) {
      const groupKey = buildTaskSourceGroupKey(task.skill, task.target);
      const group = groupedTasks.get(groupKey);
      if (group) {
        group.push(task);
      } else {
        groupedTasks.set(groupKey, [task]);
      }
    }
    const groups = Array.from(groupedTasks.values());
    const workerCount = Math.min(maxConcurrency, groups.length);
    let cursor = 0;
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < groups.length) {
        const index = cursor;
        cursor += 1;
        const group = groups[index];
        await Promise.all(
          group.map(async ({ skill, target }) => {
            const entry = await checkSingleSkillWithDedupe(skill, target, {
              timeoutMs,
              now: nowFn,
            });
            checkedCount += 1;
            entriesBySkillId.set(skill.id, entry);
          }),
        );
      }
    });
    await Promise.all(workers);
  }

  const updatableIds: string[] = [];
  let unavailableCount = 0;
  let baselineMissingCount = 0;
  for (const entry of entriesBySkillId.values()) {
    if (isSkillUpdateStatusActionable(entry.status)) {
      updatableIds.push(entry.skillId);
    } else if (entry.status === "source-unavailable") {
      unavailableCount += 1;
    } else if (entry.status === "baseline-missing") {
      baselineMissingCount += 1;
    }
  }

  return {
    checkedCount,
    cachedCount,
    skippedCount,
    trackableCount: entriesBySkillId.size,
    updatableIds,
    unavailableCount,
    baselineMissingCount,
  };
}
