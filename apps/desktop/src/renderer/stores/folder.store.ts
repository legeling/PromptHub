import type { PreparedWorkspaceRefresh } from "../services/local-data-refresh";
import { create } from "zustand";
import type {
  Folder,
  CreateFolderDTO,
  UpdateFolderDTO,
} from "@prompthub/shared/types";
import { collectPrivateAncestorChainIds } from "@prompthub/shared/utils/folder-visibility";
import * as db from "../services/database";
import { scheduleAllSaveSync } from "../services/webdav-save-sync";
import { useSettingsStore } from "./settings.store";

const FAVORITES_FOLDER_ID = "favorites";

interface FolderState {
  folders: Folder[];
  selectedFolderId: string | null;
  expandedIds: Set<string>;
  unlockedFolderIds: Set<string>;

  // Actions
  // 操作
  fetchFolders: () => Promise<void>;
  prepareWorkspaceRefresh: () => Promise<PreparedWorkspaceRefresh>;
  createFolder: (data: CreateFolderDTO) => Promise<Folder>;
  updateFolder: (id: string, data: UpdateFolderDTO) => Promise<void>;
  deleteFolder: (id: string) => Promise<void>;
  selectFolder: (id: string | null) => void;
  unlockAndSelectFolder: (id: string) => void;
  toggleExpand: (id: string) => void;
  unlockFolder: (id: string) => void;
  lockFolder: (id: string) => void;
  reorderFolders: (ids: string[]) => Promise<void>;
  moveFolder: (
    id: string,
    newParentId: string | null,
    newIndex: number,
  ) => Promise<void>;
}

export const useFolderStore = create<FolderState>((set, get) => ({
  folders: [],
  selectedFolderId: null,
  expandedIds: new Set(),
  unlockedFolderIds: new Set(),

  prepareWorkspaceRefresh: async () => {
    const before = get().folders;
    const folders = await db.getAllFolders();
    const ids = new Set(folders.map((folder) => folder.id));
    return {
      isCurrent: () => get().folders === before,
      commit: () => {
        const state = get();
        const removed =
          !!state.selectedFolderId &&
          state.selectedFolderId !== "favorites" &&
          !ids.has(state.selectedFolderId);
        set({
          folders,
          selectedFolderId: removed ? null : state.selectedFolderId,
          expandedIds: new Set(
            [...state.expandedIds].filter((id) => ids.has(id)),
          ),
          unlockedFolderIds: new Set(
            [...state.unlockedFolderIds].filter((id) => ids.has(id)),
          ),
        });
        return removed;
      },
    };
  },

  fetchFolders: async () => {
    const folders = await db.getAllFolders();
    set({ folders });
  },

  createFolder: async (data) => {
    const folder = await db.createFolder({
      ...data,
      order: get().folders.length,
    });
    set((state) => ({ folders: [...state.folders, folder] }));
    scheduleAllSaveSync("folder:create");
    return folder;
  },

  updateFolder: async (id, data) => {
    try {
      const updated = await db.updateFolder(id, data);
      set((state) => ({
        folders: state.folders.map((f) => (f.id === id ? updated : f)),
      }));
      scheduleAllSaveSync("folder:update");
    } catch (error) {
      console.error("Failed to update folder:", error);
      throw error;
    }
  },

  deleteFolder: async (id) => {
    await db.deleteFolder(id);
    set((state) => ({
      folders: state.folders.filter((f) => f.id !== id),
      selectedFolderId:
        state.selectedFolderId === id ? null : state.selectedFolderId,
    }));
    scheduleAllSaveSync("folder:delete");
  },

  selectFolder: (id) => {
    set((state) => {
      if (id === state.selectedFolderId) {
        return { selectedFolderId: id };
      }

      if (id === null || id === FAVORITES_FOLDER_ID) {
        return {
          selectedFolderId: id,
          unlockedFolderIds: new Set(),
        };
      }

      // 切换目录时按安全边界收紧解锁集：仅保留目标目录私密祖先链上已经解锁的目录，
      // 切换到普通目录、全部/收藏或其他未解锁私密目录时，原有私密目录均自动重新上锁；
      // 在已解锁私密父目录与其普通子目录之间切换时保持父目录解锁态不误锁。
      const requiredPrivateIds = collectPrivateAncestorChainIds(
        state.folders,
        id,
      );
      const retainedUnlocked = new Set<string>();
      for (const requiredId of requiredPrivateIds) {
        if (state.unlockedFolderIds.has(requiredId)) {
          retainedUnlocked.add(requiredId);
        }
      }

      return {
        selectedFolderId: id,
        unlockedFolderIds: retainedUnlocked,
      };
    });
    // v0.6.2 #74: remember real folder activations for "restore last folder"
    // startup mode. Root selection (null) keeps the previous memory.
    // 记录真实激活的文件夹；选择“全部”（null）不覆盖记忆。
    useSettingsStore.getState().recordLastActiveFolder(id);
  },

  unlockAndSelectFolder: (id) => {
    set((state) => {
      // 单次原子更新选中目录与解锁集合，避免先 unlock 再 selectFolder 触发清空竞态或中间帧闪烁；
      // 同时仅保留目标目录必需的私密祖先链，确保从私密目录 A 切到私密目录 B 时 A 立即自动重锁。
      const requiredPrivateIds = collectPrivateAncestorChainIds(
        state.folders,
        id,
      );
      const nextUnlocked = new Set<string>(requiredPrivateIds);
      const targetExists = state.folders.some((folder) => folder.id === id);
      if (!targetExists && id !== FAVORITES_FOLDER_ID) {
        nextUnlocked.add(id);
      }

      return {
        selectedFolderId: id,
        unlockedFolderIds: nextUnlocked,
      };
    });
    useSettingsStore.getState().recordLastActiveFolder(id);
  },

  toggleExpand: (id) =>
    set((state) => {
      const newExpanded = new Set(state.expandedIds);
      if (newExpanded.has(id)) {
        newExpanded.delete(id);
      } else {
        newExpanded.add(id);
      }
      return { expandedIds: newExpanded };
    }),

  unlockFolder: (id) =>
    set((state) => {
      const newUnlocked = new Set(state.unlockedFolderIds);
      const requiredPrivateIds = collectPrivateAncestorChainIds(
        state.folders,
        id,
      );
      if (requiredPrivateIds.length > 0) {
        for (const requiredId of requiredPrivateIds) {
          newUnlocked.add(requiredId);
        }
      } else {
        newUnlocked.add(id);
      }

      return { unlockedFolderIds: newUnlocked };
    }),

  lockFolder: (id) =>
    set((state) => {
      const newUnlocked = new Set(state.unlockedFolderIds);
      newUnlocked.delete(id);
      return { unlockedFolderIds: newUnlocked };
    }),

  moveFolder: async (id, newParentId, newIndex) => {
    const { folders } = get();
    const folderToMove = folders.find((f) => f.id === id);
    if (!folderToMove) return;
    if (newParentId && !canSetParent(folders, id, newParentId)) return;

    const now = new Date().toISOString();
    const nextFolder = {
      ...folderToMove,
      parentId: newParentId || undefined,
      order: newIndex,
      updatedAt: now,
    };

    // 1. Get all folders that will be siblings in the new parent
    const otherFolders = folders.filter((f) => f.id !== id);
    const newSiblings = otherFolders
      .filter((f) => (newParentId ? f.parentId === newParentId : !f.parentId))
      .sort((a, b) => (a.order || 0) - (b.order || 0));

    // 2. Insert the moved folder at the new index
    newSiblings.splice(newIndex, 0, nextFolder);

    // 3. Update orders for all siblings
    const orderUpdates = newSiblings.map((f, index) => ({
      id: f.id,
      order: index,
    }));

    // 4. Save previous state for rollback
    const previousFolders = folders;

    // 5. Optimistically update local state for smoother drag end
    set((state) => ({
      folders: state.folders.map((f) => {
        if (f.id === id) return nextFolder;
        const update = orderUpdates.find((u) => u.id === f.id);
        if (update) return { ...f, order: update.order };
        return f;
      }),
    }));

    try {
      // 6. Persist changes
      await db.updateFolder(id, { parentId: newParentId || undefined });
      await db.updateFolderOrders(orderUpdates);
      scheduleAllSaveSync("folder:move");
    } catch (error) {
      // 7. Rollback to previous state on failure
      console.error("Failed to move folder:", error);
      set({ folders: previousFolders });
    }
  },

  reorderFolders: async (ids) => {
    try {
      const updates = ids.map((id, index) => ({ id, order: index }));
      await db.updateFolderOrders(updates);

      set((state) => {
        const orderMap = new Map(ids.map((id, index) => [id, index]));
        return {
          folders: state.folders.map((folder) => {
            const newOrder = orderMap.get(folder.id);
            return newOrder !== undefined
              ? { ...folder, order: newOrder }
              : folder;
          }),
        };
      });
      scheduleAllSaveSync("folder:reorder");
    } catch (error) {
      console.error("Failed to reorder folders:", error);
    }
  },
}));

// ============================================
// 多层级文件夹工具函数 (Issue #14)
// Multi-level folder utility functions
// ============================================

/**
 * 树形文件夹节点
 * Tree folder node
 */
export interface FolderTreeNode extends Folder {
  children: FolderTreeNode[];
  depth: number;
}

/**
 * 将扁平文件夹列表转换为树形结构
 * Convert flat folder list to tree structure
 */
export function buildFolderTree(folders: Folder[]): FolderTreeNode[] {
  const folderMap = new Map<string, FolderTreeNode>();
  const rootNodes: FolderTreeNode[] = [];

  // First pass: create all nodes
  // 第一遍：创建所有节点
  folders.forEach((folder) => {
    folderMap.set(folder.id, { ...folder, children: [], depth: 0 });
  });

  // Second pass: build tree structure
  // 第二遍：构建树形结构
  folders.forEach((folder) => {
    const node = folderMap.get(folder.id)!;
    if (folder.parentId && folderMap.has(folder.parentId)) {
      const parent = folderMap.get(folder.parentId)!;
      parent.children.push(node);
    } else {
      rootNodes.push(node);
    }
  });

  // Third pass: calculate depths and sort children (with cycle protection)
  // 第三遍：计算深度并排序子节点（含循环引用防护）
  function setDepth(
    nodes: FolderTreeNode[],
    depth: number,
    visited: Set<string>,
  ) {
    nodes.forEach((node) => {
      if (visited.has(node.id)) return; // Prevent infinite loop on circular parentId
      visited.add(node.id);
      node.depth = depth;
      node.children.sort((a, b) => a.order - b.order);
      setDepth(node.children, depth + 1, visited);
    });
  }
  rootNodes.sort((a, b) => a.order - b.order);
  setDepth(rootNodes, 0, new Set());

  return rootNodes;
}

/**
 * 获取根级文件夹（没有 parentId 的）
 * Get root level folders (those without parentId)
 */
export function getRootFolders(folders: Folder[]): Folder[] {
  return folders.filter((f) => !f.parentId).sort((a, b) => a.order - b.order);
}

/**
 * 获取指定文件夹的子文件夹
 * Get child folders of a specific folder
 */
export function getChildFolders(folders: Folder[], parentId: string): Folder[] {
  return folders
    .filter((f) => f.parentId === parentId)
    .sort((a, b) => a.order - b.order);
}

/**
 * 获取文件夹的完整路径（用于面包屑导航）
 * Get full path of a folder (for breadcrumb navigation)
 */
export function getFolderPath(folders: Folder[], folderId: string): Folder[] {
  const path: Folder[] = [];
  const visited = new Set<string>();
  let current = folders.find((f) => f.id === folderId);

  while (current) {
    if (visited.has(current.id)) break; // Prevent infinite loop on circular parentId
    visited.add(current.id);
    path.unshift(current);
    current = current.parentId
      ? folders.find((f) => f.id === current!.parentId)
      : undefined;
  }

  return path;
}

/**
 * 获取文件夹的深度（0 = 根级）
 * Get folder depth (0 = root level)
 */
export function getFolderDepth(folders: Folder[], folderId: string): number {
  return getFolderPath(folders, folderId).length - 1;
}

/**
 * 获取文件夹的所有后代 ID（用于防止循环引用）
 * Get all descendant IDs of a folder (to prevent circular references)
 */
export function getAllDescendantIds(
  folders: Folder[],
  folderId: string,
): Set<string> {
  const descendants = new Set<string>();

  function collectDescendants(parentId: string) {
    folders.forEach((folder) => {
      // The `!descendants.has(folder.id)` check both avoids duplicate work
      // and prevents infinite recursion if parentId references form a cycle.
      if (folder.parentId === parentId && !descendants.has(folder.id)) {
        descendants.add(folder.id);
        collectDescendants(folder.id);
      }
    });
  }

  collectDescendants(folderId);
  return descendants;
}

/**
 * 获取文件夹子树的最大相对深度（用于嵌套限制）
 * Get max descendant depth relative to the folder (for nesting limits)
 */
export function getMaxDescendantDepth(
  folders: Folder[],
  folderId: string,
): number {
  let maxDepth = 0;
  const visited = new Set<string>();
  function walk(parentId: string, depth: number) {
    folders.forEach((folder) => {
      if (folder.parentId === parentId && !visited.has(folder.id)) {
        visited.add(folder.id);
        if (depth > maxDepth) maxDepth = depth;
        walk(folder.id, depth + 1);
      }
    });
  }
  walk(folderId, 1);
  return maxDepth;
}

/**
 * 检查是否可以将文件夹设为某个父级（防止循环引用）
 * Check if a folder can be set as a child of another folder (prevent circular references)
 */
export function canSetParent(
  folders: Folder[],
  folderId: string,
  newParentId: string | undefined,
): boolean {
  if (!newParentId) return true; // Can always move to root / 总是可以移到根级
  if (folderId === newParentId) return false; // Can't be its own parent / 不能是自己的父级

  // Check if newParentId is a descendant of folderId
  // 检查 newParentId 是否是 folderId 的后代
  const descendants = getAllDescendantIds(folders, folderId);
  if (descendants.has(newParentId)) return false;

  const parentDepth = getFolderDepth(folders, newParentId);
  const maxDescendantDepth = getMaxDescendantDepth(folders, folderId);
  return parentDepth + 1 + maxDescendantDepth <= MAX_FOLDER_DEPTH - 1;
}

/**
 * 最大嵌套深度限制（根目录 + 一层子文件夹）
 * Maximum nesting depth limit (root + one child level)
 */
export const MAX_FOLDER_DEPTH = 2;

/**
 * 检查是否可以在指定父级下创建新文件夹（深度限制）
 * Check if a new folder can be created under the specified parent (depth limit)
 */
export function canCreateInParent(
  folders: Folder[],
  parentId: string | undefined,
): boolean {
  if (!parentId) return true; // Root level is always OK / 根级总是可以
  const depth = getFolderDepth(folders, parentId);
  return depth < MAX_FOLDER_DEPTH - 1; // -1 because we're adding a child
}
