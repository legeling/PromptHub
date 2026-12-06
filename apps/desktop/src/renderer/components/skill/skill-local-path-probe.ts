import type { Skill, SkillLocalPathStatus } from "@prompthub/shared/types";

/** 可见列表本地路径探测的最大并发数，防止切换筛选时瞬时 IPC 风暴。 */
export const SKILL_LOCAL_PATH_PROBE_CONCURRENCY = 4;

/** 列表层本地路径探测短缓存时长（毫秒），仅用于避免高频筛选切换重复探测，不影响操作前权威复查。 */
export const SKILL_LOCAL_PATH_PROBE_CACHE_TTL_MS = 10_000;

/** 按去重后的本地路径聚合出的技能分组。 */
export interface SkillLocalPathGroup {
  path: string;
  skillIds: string[];
}

/** 单条本地路径探测的短时缓存记录。 */
export interface SkillLocalPathCacheEntry {
  status: SkillLocalPathStatus;
  checkedAt: number;
}

/** 本地路径探测执行参数。 */
export interface ProbeSkillLocalPathGroupsOptions {
  groups: readonly SkillLocalPathGroup[];
  probePath: (localPath: string) => Promise<SkillLocalPathStatus>;
  onPathStatus: (skillIds: readonly string[], status: SkillLocalPathStatus) => void;
  isCancelled: () => boolean;
  cache?: Map<string, SkillLocalPathCacheEntry>;
  getCacheEpoch?: () => number;
  concurrency?: number;
  cacheTtlMs?: number;
  now?: () => number;
}

/**
 * 按去重后的 `local_repo_path` 归并可见 Skill 列表，避免同路径重复发起 IPC。
 *
 * @param {readonly Pick<Skill, "id" | "local_repo_path">[]} skills 当前可见的 Skill 列表
 * @returns {SkillLocalPathGroup[]} 按路径去重后的技能分组数组
 * @throws {never} 纯函数不抛出异常
 */
export function groupVisibleSkillsByLocalPath(
  skills: readonly Pick<Skill, "id" | "local_repo_path">[],
): SkillLocalPathGroup[] {
  const skillIdsByPath = new Map<string, string[]>();

  for (const skill of skills) {
    const rawPath = skill.local_repo_path;
    if (typeof rawPath !== "string") {
      continue;
    }

    const trimmedPath = rawPath.trim();
    if (trimmedPath.length === 0) {
      continue;
    }

    const existingIds = skillIdsByPath.get(trimmedPath);
    if (existingIds) {
      existingIds.push(skill.id);
    } else {
      skillIdsByPath.set(trimmedPath, [skill.id]);
    }
  }

  const groups: SkillLocalPathGroup[] = [];
  for (const [localPath, skillIds] of skillIdsByPath.entries()) {
    groups.push({
      path: localPath,
      skillIds,
    });
  }
  return groups;
}

/**
 * 生成路径分组的稳定签名，避免与本地路径无关的列表状态更新重复触发探测。
 *
 * @param {readonly SkillLocalPathGroup[]} groups 去重后的路径分组
 * @returns {string} 稳定字符串签名
 * @throws {never} 纯函数不抛出异常
 */
export function buildSkillLocalPathGroupSignature(
  groups: readonly SkillLocalPathGroup[],
): string {
  const parts: string[] = [];
  for (const group of groups) {
    parts.push(`${group.path}\t${group.skillIds.join(",")}`);
  }
  return parts.join("\n");
}

/**
 * 解析有效的限并发工作协程上限，确保至少为 1 且不超过待探测队列长度。
 *
 * @param {number | undefined} requestedConcurrency 调用方期望并发数
 * @param {number} pendingCount 待探测路径总数
 * @returns {number} 实际启动的工作协程数量
 * @throws {never} 纯函数不抛出异常
 */
function resolveWorkerCount(
  requestedConcurrency: number | undefined,
  pendingCount: number,
): number {
  let limit = SKILL_LOCAL_PATH_PROBE_CONCURRENCY;
  if (
    typeof requestedConcurrency === "number" &&
    Number.isFinite(requestedConcurrency) &&
    requestedConcurrency >= 1
  ) {
    limit = Math.trunc(requestedConcurrency);
  }
  return Math.min(limit, pendingCount);
}

/**
 * 对去重后的 Skill 本地路径分组执行限并发探测，支持取消丢弃旧结果与短缓存复查隔离。
 * 权限异常等单路径错误不会误判为断链，也不会阻断队列中其他路径探测。
 *
 * @param {ProbeSkillLocalPathGroupsOptions} options 探测队列、回调、取消检查与限并发配置
 * @returns {Promise<void>} 全部未取消任务完成或中止后结束
 * @throws {never} 单条路径探测异常已在内部隔离，不向外抛出
 */
export async function probeSkillLocalPathGroups(
  options: ProbeSkillLocalPathGroupsOptions,
): Promise<void> {
  const {
    groups,
    probePath,
    onPathStatus,
    isCancelled,
    cache,
    getCacheEpoch,
    concurrency,
    cacheTtlMs,
    now,
  } = options;

  let initialCacheEpoch: number | undefined = undefined;
  if (getCacheEpoch) {
    initialCacheEpoch = getCacheEpoch();
  }

  const isStaleEpoch = (): boolean => {
    if (!getCacheEpoch) {
      return false;
    }
    return getCacheEpoch() !== initialCacheEpoch;
  };

  if (groups.length === 0 || isCancelled() || isStaleEpoch()) {
    return;
  }

  let effectiveTtlMs = SKILL_LOCAL_PATH_PROBE_CACHE_TTL_MS;
  if (typeof cacheTtlMs === "number" && cacheTtlMs >= 0) {
    effectiveTtlMs = cacheTtlMs;
  }

  let getNow = Date.now;
  if (now) {
    getNow = now;
  }

  const pendingGroups: SkillLocalPathGroup[] = [];
  const currentTime = getNow();

  for (const group of groups) {
    if (isCancelled()) {
      return;
    }

    const cached = cache?.get(group.path);
    if (cached && currentTime - cached.checkedAt < effectiveTtlMs) {
      onPathStatus(group.skillIds, cached.status);
      continue;
    }

    pendingGroups.push(group);
  }

  if (pendingGroups.length === 0 || isCancelled()) {
    return;
  }

  let nextIndex = 0;
  const workerCount = resolveWorkerCount(concurrency, pendingGroups.length);

  const runWorker = async (): Promise<void> => {
    while (true) {
      if (isCancelled() || isStaleEpoch()) {
        return;
      }

      const currentIndex = nextIndex;
      if (currentIndex >= pendingGroups.length) {
        return;
      }
      nextIndex = currentIndex + 1;

      const group = pendingGroups[currentIndex];
      try {
        const status = await probePath(group.path);
        // 取消或显式刷新递增缓存代际后，旧在途探测结果必须丢弃，不得回填缓存或覆写状态。
        if (isCancelled() || isStaleEpoch()) {
          return;
        }
        if (status && typeof status.exists === "boolean") {
          if (cache) {
            cache.set(group.path, {
              status,
              checkedAt: getNow(),
            });
          }
          onPathStatus(group.skillIds, status);
        }
      } catch {
        // 权限错误（如 EACCES）或其他临时探测失败不归类为断链，也不缓存错误结果。
      }
    }
  };

  const workers: Promise<void>[] = [];
  for (let index = 0; index < workerCount; index += 1) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
}
