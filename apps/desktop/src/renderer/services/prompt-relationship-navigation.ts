import type { Folder, PromptSummary } from "@prompthub/shared/types";
import {
  collectPrivateFolderScopeIds,
  filterVisiblePrompts,
} from "./prompt-filter";

export interface PromptRelationshipScope {
  prompts: PromptSummary[];
  folders: Folder[];
  selectedFolderId: string | null;
  unlockedFolderIds: Set<string>;
}

interface PromptRevealPlan {
  folderId: string | null;
  ancestorIds: string[];
}

export function getPromptRevealPlan(
  promptId: string,
  scope: PromptRelationshipScope,
): PromptRevealPlan | null {
  const promptById = new Map(scope.prompts.map((prompt) => [prompt.id, prompt]));
  const target = promptById.get(promptId);
  if (!target) {
    return null;
  }

  let folderId: string | null = scope.selectedFolderId;
  if (scope.selectedFolderId === "favorites") {
    folderId = null;
  }

  const options = {
    ...scope,
    selectedFolderId: folderId,
    prompts: [target],
    promptTypeFilter: "all" as const,
  };
  if (filterVisiblePrompts(options).length === 0) {
    folderId = null;
    if (filterVisiblePrompts({ ...options, selectedFolderId: null }).length === 0) {
      const targetFolderId = target.folderId;
      const privateFolderIds = collectPrivateFolderScopeIds(scope.folders);
      // 非私密但标记了 hideInAll 的文件夹在「全部提示词」中默认不可见，跳转关联 Prompt 时显式切入其所属文件夹。
      if (
        !targetFolderId ||
        privateFolderIds.has(targetFolderId) ||
        filterVisiblePrompts({ ...options, selectedFolderId: targetFolderId }).length === 0
      ) {
        return null;
      }
      folderId = targetFolderId;
    }
  }

  const ancestorIds: string[] = [];
  const visited = new Set([promptId]);
  for (let id = target.parentId; id && !visited.has(id); ) {
    visited.add(id);
    ancestorIds.push(id);
    id = promptById.get(id)?.parentId;
  }
  return { folderId, ancestorIds };
}
