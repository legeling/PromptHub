import type { Prompt, PromptSummary } from "@prompthub/shared/types";

/** 无法在本地完整推演时的回退标记结果。 */
export interface PromptHierarchyMoveUnavailable {
  canApplyLocally: false;
}

/** 本地推演单条 Prompt 层级移动后的增量更新结果。 */
export interface PromptHierarchyMoveApplied {
  canApplyLocally: true;
  prompts: PromptSummary[];
  invalidatedDetailIds: string[];
  reorderedSiblingOrders: Map<string, number>;
}

/** 单条 Prompt 层级移动本地投影结果联合类型。 */
export type PromptHierarchyMoveResult =
  | PromptHierarchyMoveUnavailable
  | PromptHierarchyMoveApplied;

const DEFAULT_PROMPT_ORDER = 0;

/**
 * 归一化父节点标识，将 `undefined` 统一转为 `null`。
 *
 * @param {string | null | undefined} parentId 原始父节点 ID
 * @returns {string | null} 归一化后的父节点 ID
 * @throws {never} 纯函数不抛出异常
 */
function normalizeParentId(parentId: string | null | undefined): string | null {
  if (typeof parentId === "string" && parentId.length > 0) {
    return parentId;
  }
  return null;
}

/**
 * 解析 ISO 时间戳为毫秒数值，无法解析时回退为 0。
 *
 * @param {string} isoText ISO 时间字符串
 * @returns {number} 毫秒时间戳
 * @throws {never} 纯函数不抛出异常
 */
function parseUpdatedAtMs(isoText: string): number {
  const parsed = Date.parse(isoText);
  if (Number.isFinite(parsed)) {
    return parsed;
  }
  return 0;
}

/**
 * 按与数据库一致的同级排序规则（`sort_order ASC, updated_at DESC, id ASC`）比较两条摘要。
 *
 * @param {PromptSummary} left 左侧 Prompt 摘要
 * @param {PromptSummary} right 右侧 Prompt 摘要
 * @returns {number} 排序比较值
 * @throws {never} 纯函数不抛出异常
 */
function comparePromptSiblings(
  left: PromptSummary,
  right: PromptSummary,
): number {
  const leftOrder = left.order ?? DEFAULT_PROMPT_ORDER;
  const rightOrder = right.order ?? DEFAULT_PROMPT_ORDER;
  if (leftOrder !== rightOrder) {
    return leftOrder - rightOrder;
  }

  const leftTime = parseUpdatedAtMs(left.updatedAt);
  const rightTime = parseUpdatedAtMs(right.updatedAt);
  if (leftTime !== rightTime) {
    return rightTime - leftTime;
  }

  if (left.id < right.id) {
    return -1;
  }
  if (left.id > right.id) {
    return 1;
  }
  return 0;
}

/**
 * 收集以指定 Prompt 为根的整个子树节点 ID（含自身），并通过 visited 集合防御脏数据环路。
 *
 * @param {readonly PromptSummary[]} prompts 当前全部 Prompt 摘要
 * @param {string} rootId 子树根节点 ID
 * @returns {string[]} 子树全部节点 ID（首个元素为 `rootId`）
 * @throws {never} 纯函数不抛出异常
 */
export function collectPromptSubtreeIds(
  prompts: readonly PromptSummary[],
  rootId: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const prompt of prompts) {
    const parentId = normalizeParentId(prompt.parentId);
    if (parentId === null) {
      continue;
    }
    const existing = childrenByParent.get(parentId);
    if (existing) {
      existing.push(prompt.id);
    } else {
      childrenByParent.set(parentId, [prompt.id]);
    }
  }

  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  const result: string[] = [];

  while (queue.length > 0) {
    const currentId = queue.shift();
    if (!currentId) {
      continue;
    }
    result.push(currentId);

    const children = childrenByParent.get(currentId);
    if (!children) {
      continue;
    }
    for (const childId of children) {
      if (!visited.has(childId)) {
        visited.add(childId);
        queue.push(childId);
      }
    }
  }

  return result;
}

/**
 * 收集单条 Prompt 层级移动可能波及的全部兄弟节点 ID（含旧父级与目标父级下的同级节点），
 * 用于扩大详情读取代际隔离范围，避免并发在途的兄弟详情回填过期 `order`。
 *
 * @param {readonly PromptSummary[]} prompts 当前全部 Prompt 摘要
 * @param {string} promptId 被移动的 Prompt ID
 * @param {string | null} newParentId 目标父节点 ID
 * @returns {string[]} 所有受影响的兄弟节点 ID 列表（不含 `promptId` 自身）
 * @throws {never} 纯函数不抛出异常
 */
export function collectAffectedMoveSiblingIds(
  prompts: readonly PromptSummary[],
  promptId: string,
  newParentId: string | null,
): string[] {
  const movedPrompt = prompts.find((item) => item.id === promptId);
  const targetParentId = normalizeParentId(newParentId);
  let oldParentId = targetParentId;
  if (movedPrompt) {
    oldParentId = normalizeParentId(movedPrompt.parentId);
  }

  const affectedIds: string[] = [];
  for (const prompt of prompts) {
    if (prompt.id === promptId) {
      continue;
    }
    const currentParentId = normalizeParentId(prompt.parentId);
    if (
      currentParentId === targetParentId ||
      currentParentId === oldParentId
    ) {
      affectedIds.push(prompt.id);
    }
  }
  return affectedIds;
}

/**
 * 对比已缓存详情与最新摘要，判断移动回退刷新后该缓存条目是否因层级、顺序或目录变化而失效。
 *
 * @param {Prompt} cachedDetail 已缓存的 Prompt 详情
 * @param {PromptSummary} freshSummary 最新拉取的 Prompt 摘要
 * @returns {boolean} 是否发生需失效缓存的结构变更
 * @throws {never} 纯函数不抛出异常
 */
export function hasPromptHierarchySummaryChanged(
  cachedDetail: Prompt,
  freshSummary: PromptSummary,
): boolean {
  const cachedParentId = normalizeParentId(cachedDetail.parentId);
  const freshParentId = normalizeParentId(freshSummary.parentId);
  if (cachedParentId !== freshParentId) {
    return true;
  }

  const cachedOrder = cachedDetail.order ?? DEFAULT_PROMPT_ORDER;
  const freshOrder = freshSummary.order ?? DEFAULT_PROMPT_ORDER;
  if (cachedOrder !== freshOrder) {
    return true;
  }

  const cachedFolderId = normalizeParentId(cachedDetail.folderId);
  const freshFolderId = normalizeParentId(freshSummary.folderId);
  if (cachedFolderId !== freshFolderId) {
    return true;
  }

  return false;
}

/**
 * 获取某父节点下不含指定节点的全部同级摘要，并按数据库规则排序。
 *
 * @param {readonly PromptSummary[]} prompts 当前全部 Prompt 摘要
 * @param {string | null} parentId 目标父节点 ID
 * @param {string} excludedId 需要排除的 Prompt ID
 * @returns {PromptSummary[]} 排序后的同级列表
 * @throws {never} 纯函数不抛出异常
 */
function getSortedSiblingsExcluding(
  prompts: readonly PromptSummary[],
  parentId: string | null,
  excludedId: string,
): PromptSummary[] {
  const siblings: PromptSummary[] = [];
  for (const prompt of prompts) {
    if (prompt.id === excludedId) {
      continue;
    }
    if (normalizeParentId(prompt.parentId) === parentId) {
      siblings.push(prompt);
    }
  }
  siblings.sort(comparePromptSiblings);
  return siblings;
}

/**
 * 在本地精确投影单条 Prompt 的层级移动与同级重排，避免整表重拉无关集合与清空未改详情缓存。
 * 规则与 `packages/db/src/prompt.ts` 的 `movePrompt` 保持完全一致：
 * - 旧父级与新父级的同级节点重新按 0..n-1 编号；
 * - 移入非空父节点时，整个子树同步继承目标父节点的 `folderId` 与更新时间；
 * - 移至根节点时保留原 `folderId`。
 *
 * @param {readonly PromptSummary[]} prompts 移动前的 Prompt 摘要列表
 * @param {string} promptId 被移动的 Prompt ID
 * @param {string | null} newParentId 目标父节点 ID（`null` 表示移至顶层）
 * @param {number} newOrder 目标位置序号
 * @param {string} movedAtIso 移动时间戳（ISO 字符串）
 * @returns {PromptHierarchyMoveResult} 本地更新后的摘要与受影响详情集合
 * @throws {never} 纯函数不抛出异常
 */
export function applyLocalPromptHierarchyMove(
  prompts: readonly PromptSummary[],
  promptId: string,
  newParentId: string | null,
  newOrder: number,
  movedAtIso: string,
): PromptHierarchyMoveResult {
  const movedPrompt = prompts.find((item) => item.id === promptId);
  if (!movedPrompt) {
    return { canApplyLocally: false };
  }

  const targetParentId = normalizeParentId(newParentId);
  let targetFolderId: string | null | undefined = undefined;
  if (targetParentId !== null) {
    const targetParent = prompts.find((item) => item.id === targetParentId);
    if (!targetParent) {
      return { canApplyLocally: false };
    }
    targetFolderId = targetParent.folderId ?? null;
  }

  const oldParentId = normalizeParentId(movedPrompt.parentId);
  const orderById = new Map<string, number>();

  if (oldParentId !== targetParentId) {
    const oldSiblings = getSortedSiblingsExcluding(
      prompts,
      oldParentId,
      promptId,
    );
    for (let index = 0; index < oldSiblings.length; index += 1) {
      orderById.set(oldSiblings[index].id, index);
    }
  }

  const targetSiblings = getSortedSiblingsExcluding(
    prompts,
    targetParentId,
    promptId,
  );
  const clampedIndex = Math.min(
    Math.max(0, Math.trunc(newOrder)),
    targetSiblings.length,
  );
  const orderedTargetIds = targetSiblings.map((item) => item.id);
  orderedTargetIds.splice(clampedIndex, 0, promptId);
  for (let index = 0; index < orderedTargetIds.length; index += 1) {
    orderById.set(orderedTargetIds[index], index);
  }

  let subtreeIdSet = new Set<string>([promptId]);
  if (targetParentId !== null) {
    subtreeIdSet = new Set(collectPromptSubtreeIds(prompts, promptId));
  }

  const invalidatedDetailIds: string[] = [];
  const reorderedSiblingOrders = new Map<string, number>();
  const nextPrompts: PromptSummary[] = [];

  for (const prompt of prompts) {
    if (prompt.id === promptId) {
      const nextOrder = orderById.get(promptId) ?? clampedIndex;
      const updatedMoved: PromptSummary = {
        ...prompt,
        parentId: targetParentId,
        order: nextOrder,
        updatedAt: movedAtIso,
      };
      if (targetParentId !== null) {
        updatedMoved.folderId = targetFolderId ?? null;
      }
      invalidatedDetailIds.push(prompt.id);
      nextPrompts.push(updatedMoved);
      continue;
    }

    if (targetParentId !== null && subtreeIdSet.has(prompt.id)) {
      const updatedDescendant: PromptSummary = {
        ...prompt,
        folderId: targetFolderId ?? null,
        updatedAt: movedAtIso,
      };
      invalidatedDetailIds.push(prompt.id);
      nextPrompts.push(updatedDescendant);
      continue;
    }

    const updatedSiblingOrder = orderById.get(prompt.id);
    if (
      updatedSiblingOrder !== undefined &&
      prompt.order !== updatedSiblingOrder
    ) {
      reorderedSiblingOrders.set(prompt.id, updatedSiblingOrder);
      nextPrompts.push({
        ...prompt,
        order: updatedSiblingOrder,
      });
      continue;
    }

    nextPrompts.push(prompt);
  }

  return {
    canApplyLocally: true,
    prompts: nextPrompts,
    invalidatedDetailIds,
    reorderedSiblingOrders,
  };
}

/**
 * 在保留未改动 Prompt 详情缓存的前提下，同步更新发生同级序号变化的已缓存详情对象。
 *
 * @param {Record<string, Prompt>} cache 当前详情缓存映射
 * @param {ReadonlyMap<string, number>} reorderedSiblingOrders 序号变化的同级节点映射
 * @returns {Record<string, Prompt>} 更新后的详情缓存映射
 * @throws {never} 纯函数不抛出异常
 */
export function patchReorderedSiblingDetails(
  cache: Record<string, Prompt>,
  reorderedSiblingOrders: ReadonlyMap<string, number>,
): Record<string, Prompt> {
  if (reorderedSiblingOrders.size === 0) {
    return cache;
  }

  let hasChange = false;
  const nextCache: Record<string, Prompt> = { ...cache };

  for (const [id, nextOrder] of reorderedSiblingOrders.entries()) {
    const cached = nextCache[id];
    if (!cached || cached.order === nextOrder) {
      continue;
    }
    nextCache[id] = {
      ...cached,
      order: nextOrder,
    };
    hasChange = true;
  }

  if (!hasChange) {
    return cache;
  }
  return nextCache;
}
