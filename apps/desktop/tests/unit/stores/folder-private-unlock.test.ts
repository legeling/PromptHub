import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, PromptSummary } from "@prompthub/shared/types";
import {
  collectPrivateAncestorChainIds,
  isFolderLockedByPrivatePolicy,
} from "@prompthub/shared/utils/folder-visibility";
import { filterVisiblePrompts } from "../../../src/renderer/services/prompt-filter";
import { useFolderStore } from "../../../src/renderer/stores/folder.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";

const TIMESTAMP_ISO = "2026-12-17T00:00:00.000Z";

function createTestFolder(
  id: string,
  name: string,
  overrides: Partial<Folder> = {},
): Folder {
  return {
    id,
    name,
    order: 0,
    isPrivate: false,
    hideInAll: false,
    createdAt: TIMESTAMP_ISO,
    updatedAt: TIMESTAMP_ISO,
    ...overrides,
  };
}

function createTestPrompt(
  id: string,
  title: string,
  folderId: string | null,
): PromptSummary {
  return {
    id,
    title,
    description: "",
    tags: [],
    folderId,
    promptType: "text",
    isFavorite: false,
    isPinned: false,
    usageCount: 0,
    version: 1,
    currentVersion: 1,
    createdAt: TIMESTAMP_ISO,
    updatedAt: TIMESTAMP_ISO,
  };
}

describe("folder.store private unlock and auto-relock boundaries", () => {
  const publicFolder = createTestFolder("folder-public", "Public");
  const privateFolderA = createTestFolder("folder-private-a", "Private A", {
    isPrivate: true,
  });
  const privateFolderB = createTestFolder("folder-private-b", "Private B", {
    isPrivate: true,
  });
  const nestedChildOfA = createTestFolder(
    "folder-private-a-child",
    "Child Under Private A",
    {
      parentId: "folder-private-a",
      isPrivate: false,
    },
  );
  const nestedPrivateChildOfA = createTestFolder(
    "folder-private-a-secret-child",
    "Private Child Under Private A",
    {
      parentId: "folder-private-a",
      isPrivate: true,
    },
  );

  const folders: Folder[] = [
    publicFolder,
    privateFolderA,
    privateFolderB,
    nestedChildOfA,
    nestedPrivateChildOfA,
  ];

  const promptInA = createTestPrompt(
    "prompt-in-a",
    "Secret Prompt A",
    "folder-private-a",
  );
  const promptInChildOfA = createTestPrompt(
    "prompt-in-child-a",
    "Nested Child Prompt",
    "folder-private-a-child",
  );
  const promptInB = createTestPrompt(
    "prompt-in-b",
    "Secret Prompt B",
    "folder-private-b",
  );
  const promptInPublic = createTestPrompt(
    "prompt-in-public",
    "Public Prompt",
    "folder-public",
  );

  beforeEach(() => {
    useFolderStore.setState({
      folders,
      selectedFolderId: null,
      expandedIds: new Set<string>(),
      unlockedFolderIds: new Set<string>(),
    });
    useSettingsStore.setState({
      lastActiveFolderId: null,
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);
  });

  it("atomically unlocks and selects a private folder on first attempt from All Prompts and from a public folder", () => {
    const snapshots: Array<{
      selectedFolderId: string | null;
      unlocked: string[];
    }> = [];
    const unsubscribe = useFolderStore.subscribe((state) => {
      snapshots.push({
        selectedFolderId: state.selectedFolderId,
        unlocked: Array.from(state.unlockedFolderIds),
      });
    });

    try {
      // 从「全部提示词」（selectedFolderId = null）首次解锁私密目录 A：单次原子更新一次生效
      useFolderStore.getState().unlockAndSelectFolder("folder-private-a");

      expect(snapshots).toEqual([
        {
          selectedFolderId: "folder-private-a",
          unlocked: ["folder-private-a"],
        },
      ]);
      expect(useSettingsStore.getState().lastActiveFolderId).toBe(
        "folder-private-a",
      );

      // 切到普通目录自动上锁后，从普通目录首次解锁私密目录 B 同样单次原子生效
      useFolderStore.getState().selectFolder("folder-public");
      expect(useFolderStore.getState().unlockedFolderIds.size).toBe(0);

      snapshots.length = 0;
      useFolderStore.getState().unlockAndSelectFolder("folder-private-b");

      expect(snapshots).toEqual([
        {
          selectedFolderId: "folder-private-b",
          unlocked: ["folder-private-b"],
        },
      ]);
    } finally {
      unsubscribe();
    }
  });

  it("relocks private folder A atomically when unlocking private folder B, and relocks all when switching to All, Favorites, or public folders", () => {
    useFolderStore.getState().unlockAndSelectFolder("folder-private-a");
    expect(Array.from(useFolderStore.getState().unlockedFolderIds)).toEqual([
      "folder-private-a",
    ]);

    const transitionSnapshots: Array<string[]> = [];
    const unsubscribe = useFolderStore.subscribe((state) => {
      transitionSnapshots.push(Array.from(state.unlockedFolderIds));
    });

    try {
      // 从已解锁的私密目录 A 解锁切往私密目录 B：单次变更内仅保留 B，A 立即自动重锁
      useFolderStore.getState().unlockAndSelectFolder("folder-private-b");
      expect(transitionSnapshots).toEqual([["folder-private-b"]]);
      expect(useFolderStore.getState().selectedFolderId).toBe(
        "folder-private-b",
      );
      expect(
        useFolderStore.getState().unlockedFolderIds.has("folder-private-a"),
      ).toBe(false);

      // 切回「全部」自动清空所有解锁状态
      useFolderStore.getState().selectFolder(null);
      expect(useFolderStore.getState().unlockedFolderIds.size).toBe(0);

      // 切回「收藏夹」自动清空所有解锁状态
      useFolderStore.getState().unlockAndSelectFolder("folder-private-a");
      useFolderStore.getState().selectFolder("favorites");
      expect(useFolderStore.getState().unlockedFolderIds.size).toBe(0);

      // 切往普通目录自动清空所有解锁状态
      useFolderStore.getState().unlockAndSelectFolder("folder-private-a");
      useFolderStore.getState().selectFolder("folder-public");
      expect(useFolderStore.getState().unlockedFolderIds.size).toBe(0);

      // 直接 selectFolder 到另一未解锁私密目录时，原私密目录自动重锁且新私密目录维持锁定
      useFolderStore.getState().unlockAndSelectFolder("folder-private-a");
      useFolderStore.getState().selectFolder("folder-private-b");
      expect(useFolderStore.getState().unlockedFolderIds.size).toBe(0);
    } finally {
      unsubscribe();
    }
  });

  it("handles nested private subfolders cleanly while guarding cyclic parent references", () => {
    // 锁定状态下，私密父目录下的普通子目录与私密子目录均应被判定为锁定态
    expect(
      isFolderLockedByPrivatePolicy(
        folders,
        "folder-private-a-child",
        new Set<string>(),
      ),
    ).toBe(true);
    expect(
      isFolderLockedByPrivatePolicy(
        folders,
        "folder-private-a-secret-child",
        new Set<string>(),
      ),
    ).toBe(true);

    // 直接解锁私密父目录下的普通子目录：整条私密祖先链一次性解锁
    useFolderStore.getState().unlockAndSelectFolder("folder-private-a-child");
    expect(useFolderStore.getState().selectedFolderId).toBe(
      "folder-private-a-child",
    );
    expect(Array.from(useFolderStore.getState().unlockedFolderIds)).toEqual([
      "folder-private-a",
    ]);

    // 从普通子目录切回已解锁的私密父目录，再切入普通子目录均保持父目录解锁态不误锁
    useFolderStore.getState().selectFolder("folder-private-a");
    expect(Array.from(useFolderStore.getState().unlockedFolderIds)).toEqual([
      "folder-private-a",
    ]);
    useFolderStore.getState().selectFolder("folder-private-a-child");
    expect(Array.from(useFolderStore.getState().unlockedFolderIds)).toEqual([
      "folder-private-a",
    ]);

    // 解锁嵌套私密子目录会解锁父子双层；切回父目录时自动重锁该私密子目录并保留父目录解锁态
    useFolderStore
      .getState()
      .unlockAndSelectFolder("folder-private-a-secret-child");
    expect(
      Array.from(useFolderStore.getState().unlockedFolderIds).sort(),
    ).toEqual(["folder-private-a", "folder-private-a-secret-child"]);
    useFolderStore.getState().selectFolder("folder-private-a");
    expect(Array.from(useFolderStore.getState().unlockedFolderIds)).toEqual([
      "folder-private-a",
    ]);

    // 循环 parentId 脏数据必须安全终止不死循环
    const cyclicFolders: Folder[] = [
      createTestFolder("cycle-1", "Cycle 1", {
        parentId: "cycle-2",
        isPrivate: true,
      }),
      createTestFolder("cycle-2", "Cycle 2", {
        parentId: "cycle-1",
        isPrivate: false,
      }),
    ];
    expect(collectPrivateAncestorChainIds(cyclicFolders, "cycle-2")).toEqual([
      "cycle-1",
    ]);
  });

  it("reveals private folder prompts and allows fulltext search hits immediately after first unlock, then hides them upon relock", () => {
    const allPrompts = [
      promptInA,
      promptInChildOfA,
      promptInB,
      promptInPublic,
    ];
    const fullTextMatchedIds = new Set<string>([
      "prompt-in-a",
      "prompt-in-child-a",
      "prompt-in-b",
    ]);

    // 首次解锁前在「全部」视图下，即使全文搜索返回私密 ID 也绝不泄露
    expect(
      filterVisiblePrompts({
        prompts: allPrompts,
        selectedFolderId: useFolderStore.getState().selectedFolderId,
        folders,
        unlockedFolderIds: useFolderStore.getState().unlockedFolderIds,
        searchQuery: "PRIVATE_SECRET_BODY",
        promptTypeFilter: "all",
        fullTextMatchedIds,
      }),
    ).toEqual([]);

    // 首次解锁私密目录 A 后，目录内条目立即可见且全文搜索命中 A 与其子目录，绝不泄露 B
    useFolderStore.getState().unlockAndSelectFolder("folder-private-a");
    const visibleAfterUnlock = filterVisiblePrompts({
      prompts: allPrompts,
      selectedFolderId: useFolderStore.getState().selectedFolderId,
      folders,
      unlockedFolderIds: useFolderStore.getState().unlockedFolderIds,
      searchQuery: "PRIVATE_SECRET_BODY",
      promptTypeFilter: "all",
      fullTextMatchedIds,
    });
    expect(visibleAfterUnlock.map((prompt) => prompt.id)).toEqual([
      "prompt-in-a",
      "prompt-in-child-a",
    ]);

    // 切回普通目录后，A 自动上锁，私密条目再次不可见
    useFolderStore.getState().selectFolder("folder-public");
    expect(
      filterVisiblePrompts({
        prompts: allPrompts,
        selectedFolderId: useFolderStore.getState().selectedFolderId,
        folders,
        unlockedFolderIds: useFolderStore.getState().unlockedFolderIds,
        searchQuery: "PRIVATE_SECRET_BODY",
        promptTypeFilter: "all",
        fullTextMatchedIds,
      }),
    ).toEqual([]);

    const recordSpy = vi.spyOn(
      useSettingsStore.getState(),
      "recordLastActiveFolder",
    );
    useFolderStore.getState().unlockAndSelectFolder("folder-private-b");
    expect(recordSpy).toHaveBeenCalledWith("folder-private-b");
  });
});
