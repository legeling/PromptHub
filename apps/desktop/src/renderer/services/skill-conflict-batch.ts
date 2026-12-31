import type {
  ResolveSkillSameNameConflictRequest as Request,
  ResolveSkillSameNameConflictResult as Result,
  SkillSameNameConflictDecision as Decision,
} from "@prompthub/shared/types";

export const RETRY = "retry";
export const RUNNING = "running";
export const FAILED = "failed";
export const RESOLVED = "resolved";

export type ConflictAction = Decision | typeof RETRY;
export type ConflictProgress =
  | { status: typeof RUNNING }
  | {
      status: typeof FAILED;
      decision: Decision;
      error: unknown;
    }
  | {
      status: typeof RESOLVED;
      result: Result;
    };

type Target = Pick<Request, "skillId" | "platformId">;

/**
 * 一次只处理同一个 Skill，避免重复的平台记录导致二次备份。
 * @throws {never} 只读取目标标识，不改写原列表。
 */
export function uniqueConflictTargets<T extends Target>(
  targets: readonly T[],
): T[] {
  const seen = new Set<string>();

  return targets.filter(({ skillId, platformId }) => {
    if (skillId !== targets[0].skillId || seen.has(platformId)) {
      return false;
    }

    seen.add(platformId);
    return true;
  });
}

/**
 * 按弹窗顺序冻结本次选择。重试只复用已勾选失败项的原决定，不自动扩大范围。
 * @throws {never} 没有可处理的目标时返回空列表。
 */
export function planSkillConflicts(
  targets: readonly Target[],
  selected: ReadonlySet<string>,
  progress: ReadonlyMap<string, ConflictProgress>,
  action: ConflictAction,
): Request[] {
  const plan: Request[] = [];

  for (const { skillId, platformId } of uniqueConflictTargets(targets)) {
    const previous = progress.get(platformId);
    if (!selected.has(platformId) || (previous && previous.status !== FAILED)) {
      continue;
    }

    let decision = action;
    if (decision === RETRY) {
      if (previous?.status !== FAILED) {
        continue;
      }

      decision = previous.decision;
    }

    plan.push({
      skillId,
      platformId,
      decision,
    });
  }

  return plan;
}

/**
 * 串行复用主进程的单平台备份与替换。单项失败不影响后续目标，退出弹窗后不再发起新请求。
 * @throws {Error} 仅进度回调自身异常会向上抛出，IPC 异常作为对应平台的失败结果返回。
 */
export async function resolveSkillConflicts(
  plan: readonly Request[],
  onProgress: (platformId: string, progress: ConflictProgress) => void,
  resolve: (request: Request) => Promise<Result>,
  isActive: () => boolean = () => true,
): Promise<Result[]> {
  const successes: Result[] = [];

  for (const request of plan) {
    if (!isActive()) {
      break;
    }

    const { platformId, decision } = request;
    onProgress(platformId, { status: RUNNING });

    let result: Result;
    try {
      result = await resolve(request);
    } catch (error) {
      onProgress(platformId, {
        status: FAILED,
        decision,
        error,
      });
      continue;
    }

    successes.push(result);
    onProgress(platformId, {
      status: RESOLVED,
      result,
    });
  }

  return successes;
}
