/**
 * 文件夹可见性与「在全部提示词中隐藏（hideInAll）」纯逻辑契约。
 *
 * 供桌面端渲染层、Web 端及测试共享，避免多端各自维护父子级联与循环引用防护规则而产生漂移。
 */

export interface FolderHierarchyNode {
  id: string;
  parentId?: string | null;
  isPrivate?: boolean;
  hideInAll?: boolean;
}

export interface FolderPromptVisibilityTarget {
  folderId?: string | null;
}

export interface AllPromptsVisibilityOptions {
  /**
   * 当前选中的文件夹或独立视图标识：
   * - `null` / `undefined` / `""` 表示「全部提示词」默认视图；
   * - `"favorites"` / `"trash"` 或具体文件夹 ID 表示非默认「全部」视图。
   */
  selectedFolderId?: string | null;
  /** 是否在默认「全部提示词」视图中临时显示已隐藏文件夹下的提示词，默认为 `false`。 */
  includeHiddenFolders?: boolean;
}

const EMPTY_FOLDER_ID = "";

/**
 * 构建 `parentId -> childIds` 邻接索引，便于在线性时间内展开任意子树。
 *
 * @param folders - 文件夹列表
 * @returns 以父文件夹 ID 为键的子文件夹 ID 映射表
 * @throws {never} 本函数为纯内存遍历，不抛出异常
 */
function buildChildrenIndex(
  folders: readonly FolderHierarchyNode[],
): Map<string, string[]> {
  const childrenByParent = new Map<string, string[]>();

  for (const folder of folders) {
    const parentId = folder.parentId;
    if (!parentId || parentId === EMPTY_FOLDER_ID) {
      continue;
    }

    const siblings = childrenByParent.get(parentId);
    if (siblings) {
      siblings.push(folder.id);
    } else {
      childrenByParent.set(parentId, [folder.id]);
    }
  }

  return childrenByParent;
}

/**
 * 收集指定根文件夹集合及其全部后代子文件夹 ID。
 *
 * 通过显式 `visited` 集合与显式队列实现广度优先遍历，确保在脏数据出现自环或互指环路
 * （如 `A -> B -> A`）时依然以 `O(V + E)` 终止而不发生死循环或调用栈溢出。
 *
 * @param folders - 全部文件夹节点
 * @param rootIds - 作为起点的文件夹 ID 集合
 * @returns 包含起点及全部后代子文件夹 ID 的集合
 * @throws {never} 本函数为纯集合遍历，不抛出异常
 */
export function collectFolderSubtreeIds(
  folders: readonly FolderHierarchyNode[],
  rootIds: Iterable<string>,
): Set<string> {
  const collected = new Set<string>();
  const queue: string[] = [];

  for (const rootId of rootIds) {
    if (!rootId || rootId === EMPTY_FOLDER_ID || collected.has(rootId)) {
      continue;
    }
    collected.add(rootId);
    queue.push(rootId);
  }

  if (queue.length === 0 || folders.length === 0) {
    return collected;
  }

  const childrenByParent = buildChildrenIndex(folders);
  let cursor = 0;

  while (cursor < queue.length) {
    const currentId = queue[cursor];
    cursor += 1;

    const children = childrenByParent.get(currentId);
    if (!children) {
      continue;
    }

    for (const childId of children) {
      if (!childId || childId === EMPTY_FOLDER_ID || collected.has(childId)) {
        continue;
      }
      collected.add(childId);
      queue.push(childId);
    }
  }

  return collected;
}

/**
 * 计算「在全部提示词中隐藏（`hideInAll`）」的生效文件夹 ID 集合。
 *
 * 任一文件夹开启 `hideInAll === true` 时，其自身及全部后代子文件夹均归入隐藏集合；
 * 即使存在循环父级引用也能安全终止。
 *
 * @param folders - 全部文件夹节点
 * @returns 所有在「全部提示词」默认视图中应隐藏的文件夹 ID 集合
 * @throws {never} 本函数为纯计算，不抛出异常
 */
export function collectHiddenInAllFolderIds(
  folders: readonly FolderHierarchyNode[],
): Set<string> {
  const hiddenRootIds: string[] = [];

  for (const folder of folders) {
    if (folder.hideInAll === true) {
      hiddenRootIds.push(folder.id);
    }
  }

  if (hiddenRootIds.length === 0) {
    return new Set<string>();
  }

  return collectFolderSubtreeIds(folders, hiddenRootIds);
}

/**
 * 计算全部私密文件夹及其后代子文件夹 ID 集合。
 *
 * @param folders - 全部文件夹节点
 * @returns 所有私密作用域内的文件夹 ID 集合
 * @throws {never} 本函数为纯计算，不抛出异常
 */
export function collectPrivateFolderIds(
  folders: readonly FolderHierarchyNode[],
): Set<string> {
  const privateRootIds: string[] = [];

  for (const folder of folders) {
    if (folder.isPrivate === true) {
      privateRootIds.push(folder.id);
    }
  }

  if (privateRootIds.length === 0) {
    return new Set<string>();
  }

  return collectFolderSubtreeIds(folders, privateRootIds);
}

/**
 * 收集目标文件夹及其祖先链上所有标记为私密（`isPrivate === true`）的文件夹 ID。
 *
 * 通过显式 `visited` 集合防止循环 `parentId` 导致死循环；结果可用于在解锁嵌套私密子目录时
 * 一次性解锁整条必需私密链，并在切换目录时仅保留目标路径所需的既有解锁状态。
 *
 * @param folders - 全部文件夹节点
 * @param folderId - 目标文件夹 ID
 * @returns 目标节点至根路径上所有私密文件夹 ID（由近及远）
 * @throws {never} 本函数为纯遍历计算，不抛出异常
 */
export function collectPrivateAncestorChainIds(
  folders: readonly FolderHierarchyNode[],
  folderId: string,
): string[] {
  if (!folderId || folderId === EMPTY_FOLDER_ID || folders.length === 0) {
    return [];
  }

  const folderById = new Map<string, FolderHierarchyNode>();
  for (const folder of folders) {
    folderById.set(folder.id, folder);
  }

  const privateChainIds: string[] = [];
  const visited = new Set<string>();
  let currentId: string | null | undefined = folderId;

  while (currentId && currentId !== EMPTY_FOLDER_ID && !visited.has(currentId)) {
    visited.add(currentId);
    const currentFolder = folderById.get(currentId);
    if (!currentFolder) {
      break;
    }

    if (currentFolder.isPrivate === true) {
      privateChainIds.push(currentFolder.id);
    }

    currentId = currentFolder.parentId;
  }

  return privateChainIds;
}

/**
 * 判断目标文件夹在当前已解锁集合下是否仍处于锁定态。
 *
 * 只要目标文件夹自身或其任意祖先文件夹为私密目录且未在 `unlockedFolderIds` 中，
 * 即判定为锁定态，防止跳过锁定的私密父目录直接进入子目录。
 *
 * @param folders - 全部文件夹节点
 * @param folderId - 目标文件夹 ID
 * @param unlockedFolderIds - 当前已解锁的私密文件夹 ID 集合
 * @returns 若仍需密码解锁则返回 `true`
 * @throws {never} 本函数为纯布尔判定，不抛出异常
 */
export function isFolderLockedByPrivatePolicy(
  folders: readonly FolderHierarchyNode[],
  folderId: string,
  unlockedFolderIds: ReadonlySet<string>,
): boolean {
  const requiredPrivateIds = collectPrivateAncestorChainIds(folders, folderId);
  if (requiredPrivateIds.length === 0) {
    return false;
  }

  for (const requiredId of requiredPrivateIds) {
    if (!unlockedFolderIds.has(requiredId)) {
      return true;
    }
  }

  return false;
}

/**
 * 收集当前仍处于锁定态的全部私密文件夹及其后代子文件夹 ID 集合。
 *
 * 任一私密文件夹未出现在 `unlockedFolderIds` 中时，其自身及整棵后代子树均归入锁定集合，
 * 与 `isFolderLockedByPrivatePolicy` 在嵌套私密目录及循环引用场景下保持语义等价，
 * 便于在线性时间 `O(V + E + N)` 内批量过滤 Prompt 列表。
 *
 * @param folders - 全部文件夹节点
 * @param unlockedFolderIds - 当前已解锁的私密文件夹 ID 集合
 * @returns 当前处于锁定态的文件夹 ID 集合
 * @throws {never} 本函数为纯集合计算，不抛出异常
 */
export function collectLockedPrivateFolderIds(
  folders: readonly FolderHierarchyNode[],
  unlockedFolderIds: ReadonlySet<string>,
): Set<string> {
  const lockedPrivateRootIds: string[] = [];

  for (const folder of folders) {
    if (folder.isPrivate === true && !unlockedFolderIds.has(folder.id)) {
      lockedPrivateRootIds.push(folder.id);
    }
  }

  if (lockedPrivateRootIds.length === 0) {
    return new Set<string>();
  }

  return collectFolderSubtreeIds(folders, lockedPrivateRootIds);
}

/**
 * 判断单条 Prompt 在当前已解锁集合下是否因所属目录（或祖先目录）为上锁私密目录而被禁止访问。
 *
 * @param prompt - 待判定的 Prompt（仅需 `folderId`）
 * @param folders - 全部文件夹节点
 * @param unlockedFolderIds - 当前已解锁的私密文件夹 ID 集合
 * @returns 若归属于上锁私密目录或其嵌套子目录则返回 `true`
 * @throws {never} 本函数为纯布尔判定，不抛出异常
 */
export function isPromptLockedByPrivatePolicy(
  prompt: FolderPromptVisibilityTarget,
  folders: readonly FolderHierarchyNode[],
  unlockedFolderIds: ReadonlySet<string>,
): boolean {
  const folderId = prompt.folderId;
  if (!folderId || folderId === EMPTY_FOLDER_ID) {
    return false;
  }

  return isFolderLockedByPrivatePolicy(folders, folderId, unlockedFolderIds);
}

/**
 * 过滤掉归属于上锁私密文件夹及其后代子目录的 Prompt。
 *
 * 未归属文件夹或位于公开目录/已完整解锁私密链下的 Prompt 将被保留。
 *
 * @param prompts - 待过滤的 Prompt 列表
 * @param folders - 全部文件夹节点
 * @param unlockedFolderIds - 当前已解锁的私密文件夹 ID 集合
 * @returns 排除上锁私密目录后的新数组（不修改入参数组）
 * @throws {never} 本函数为纯函数，不抛出异常
 */
export function filterUnlockedPrompts<T extends FolderPromptVisibilityTarget>(
  prompts: readonly T[],
  folders: readonly FolderHierarchyNode[],
  unlockedFolderIds: ReadonlySet<string>,
): T[] {
  const lockedFolderIds = collectLockedPrivateFolderIds(
    folders,
    unlockedFolderIds,
  );
  if (lockedFolderIds.size === 0) {
    return [...prompts];
  }

  return prompts.filter((prompt) => {
    const folderId = prompt.folderId;
    if (!folderId || folderId === EMPTY_FOLDER_ID) {
      return true;
    }
    return !lockedFolderIds.has(folderId);
  });
}

/**
 * 判断当前是否处于应应用 `hideInAll` 过滤的「全部提示词」默认视图。
 *
 * 仅当未选定任何具体文件夹或独立视图（如收藏夹/回收站），且未开启临时显示隐藏项时返回 `true`。
 *
 * @param options - 当前视图上下文选项
 * @returns 是否应应用 `hideInAll` 默认隐藏规则
 * @throws {never} 本函数为纯布尔判定，不抛出异常
 */
export function isAllPromptsDefaultView(
  options?: AllPromptsVisibilityOptions,
): boolean {
  if (options?.includeHiddenFolders === true) {
    return false;
  }

  const selectedFolderId = options?.selectedFolderId;
  if (
    selectedFolderId === undefined ||
    selectedFolderId === null ||
    selectedFolderId === EMPTY_FOLDER_ID
  ) {
    return true;
  }

  return false;
}

/**
 * 判断单条 Prompt 在当前视图下是否因文件夹 `hideInAll` 规则而被隐藏。
 *
 * 未归属任何文件夹（`folderId == null` 或空字符串）的 Prompt 永远不受 `hideInAll` 影响。
 *
 * @param prompt - 待判定的 Prompt（仅需 `folderId`）
 * @param hiddenFolderIds - 已计算的隐藏文件夹 ID 集合
 * @param options - 当前视图上下文选项
 * @returns 当且仅当当前处于默认「全部提示词」视图且 Prompt 归属于隐藏文件夹集合时返回 `true`
 * @throws {never} 本函数为纯判定，不抛出异常
 */
export function isPromptHiddenInAllView(
  prompt: FolderPromptVisibilityTarget,
  hiddenFolderIds: ReadonlySet<string>,
  options?: AllPromptsVisibilityOptions,
): boolean {
  if (!isAllPromptsDefaultView(options)) {
    return false;
  }

  if (hiddenFolderIds.size === 0) {
    return false;
  }

  const folderId = prompt.folderId;
  if (!folderId || folderId === EMPTY_FOLDER_ID) {
    return false;
  }

  return hiddenFolderIds.has(folderId);
}

/**
 * 按 `hideInAll` 规则过滤 Prompt 列表。
 *
 * - 处于「全部提示词」默认视图（`selectedFolderId` 为空且未开启 `includeHiddenFolders`）时，
 *   过滤掉归属任一隐藏文件夹及其后代子文件夹的 Prompt，保留无文件夹 Prompt。
 * - 显式进入特定文件夹、收藏夹、回收站或开启临时显示隐藏项时，不做 `hideInAll` 过滤。
 *
 * @param prompts - 待过滤的 Prompt 列表
 * @param folders - 全部文件夹节点
 * @param options - 当前视图上下文选项
 * @returns 过滤后的新数组（不修改入参数组）
 * @throws {never} 本函数为纯函数，不抛出异常
 */
export function filterPromptsHiddenInAllView<
  T extends FolderPromptVisibilityTarget,
>(
  prompts: readonly T[],
  folders: readonly FolderHierarchyNode[],
  options?: AllPromptsVisibilityOptions,
): T[] {
  if (!isAllPromptsDefaultView(options)) {
    return [...prompts];
  }

  const hiddenFolderIds = collectHiddenInAllFolderIds(folders);
  if (hiddenFolderIds.size === 0) {
    return [...prompts];
  }

  return prompts.filter((prompt) => {
    return !isPromptHiddenInAllView(prompt, hiddenFolderIds, options);
  });
}

/**
 * 统计在「全部提示词」默认视图中因 `hideInAll` 规则被隐藏的 Prompt 数量。
 *
 * 可传入 `excludedFolderIds`（如私密文件夹集合），避免将已由其他规则隐藏的 Prompt 重复计入提示栏数量。
 *
 * @param prompts - 待统计的 Prompt 列表
 * @param folders - 全部文件夹节点
 * @param excludedFolderIds - 需排除不重复计数的文件夹 ID 集合（可选）
 * @returns 仅因 `hideInAll` 被隐藏的 Prompt 数量
 * @throws {never} 本函数为纯计算，不抛出异常
 */
export function countHiddenPromptsInAllView(
  prompts: readonly FolderPromptVisibilityTarget[],
  folders: readonly FolderHierarchyNode[],
  excludedFolderIds?: ReadonlySet<string>,
): number {
  const hiddenFolderIds = collectHiddenInAllFolderIds(folders);
  if (hiddenFolderIds.size === 0) {
    return 0;
  }

  let hiddenCount = 0;

  for (const prompt of prompts) {
    const folderId = prompt.folderId;
    if (!folderId || folderId === EMPTY_FOLDER_ID) {
      continue;
    }

    if (!hiddenFolderIds.has(folderId)) {
      continue;
    }

    if (excludedFolderIds && excludedFolderIds.has(folderId)) {
      continue;
    }

    hiddenCount += 1;
  }

  return hiddenCount;
}
