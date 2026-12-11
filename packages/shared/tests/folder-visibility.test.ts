import assert from "node:assert/strict";
import test from "node:test";

import {
  collectFolderSubtreeIds,
  collectHiddenInAllFolderIds,
  collectPrivateFolderIds,
  countHiddenPromptsInAllView,
  filterPromptsHiddenInAllView,
  isAllPromptsDefaultView,
  isPromptHiddenInAllView,
  type FolderHierarchyNode,
} from "@prompthub/shared/utils/folder-visibility";

test("collectHiddenInAllFolderIds cascades across multi-level descendants and leaves siblings untouched", () => {
  const folders: FolderHierarchyNode[] = [
    {
      id: "root-hidden",
      hideInAll: true,
    },
    {
      id: "child-hidden",
      parentId: "root-hidden",
      hideInAll: false,
    },
    {
      id: "grandchild-hidden",
      parentId: "child-hidden",
    },
    {
      id: "root-visible",
      hideInAll: false,
    },
    {
      id: "child-visible",
      parentId: "root-visible",
    },
  ];

  const hiddenIds = collectHiddenInAllFolderIds(folders);

  assert.deepEqual(
    Array.from(hiddenIds).sort(),
    ["child-hidden", "grandchild-hidden", "root-hidden"],
  );
  assert.equal(hiddenIds.has("root-visible"), false);
  assert.equal(hiddenIds.has("child-visible"), false);
});

test("collectFolderSubtreeIds and collectHiddenInAllFolderIds terminate safely on parent cycles", () => {
  const cyclicFolders: FolderHierarchyNode[] = [
    {
      id: "self-cycle",
      parentId: "self-cycle",
      hideInAll: true,
    },
    {
      id: "loop-a",
      parentId: "loop-c",
      hideInAll: true,
    },
    {
      id: "loop-b",
      parentId: "loop-a",
    },
    {
      id: "loop-c",
      parentId: "loop-b",
    },
    {
      id: "loop-leaf",
      parentId: "loop-c",
    },
    {
      id: "unrelated",
    },
  ];

  const hiddenIds = collectHiddenInAllFolderIds(cyclicFolders);

  assert.deepEqual(
    Array.from(hiddenIds).sort(),
    ["loop-a", "loop-b", "loop-c", "loop-leaf", "self-cycle"],
  );
  assert.deepEqual(
    Array.from(collectFolderSubtreeIds(cyclicFolders, ["loop-b"])).sort(),
    ["loop-a", "loop-b", "loop-c", "loop-leaf"],
  );
});

test("filterPromptsHiddenInAllView applies only in default All Prompts view and never hides unfoldered prompts", () => {
  const folders: FolderHierarchyNode[] = [
    {
      id: "archive",
      hideInAll: true,
    },
    {
      id: "archive-2025",
      parentId: "archive",
    },
    {
      id: "active",
      hideInAll: false,
    },
  ];

  const prompts = [
    {
      id: "p-unfoldered-null",
      folderId: null,
    },
    {
      id: "p-unfoldered-undefined",
      folderId: undefined,
    },
    {
      id: "p-active",
      folderId: "active",
    },
    {
      id: "p-archive",
      folderId: "archive",
    },
    {
      id: "p-archive-child",
      folderId: "archive-2025",
    },
  ];

  assert.equal(isAllPromptsDefaultView(), true);
  assert.equal(isAllPromptsDefaultView({ selectedFolderId: null }), true);
  assert.equal(
    isAllPromptsDefaultView({
      selectedFolderId: null,
      includeHiddenFolders: true,
    }),
    false,
  );
  assert.equal(
    isAllPromptsDefaultView({ selectedFolderId: "favorites" }),
    false,
  );
  assert.equal(isAllPromptsDefaultView({ selectedFolderId: "trash" }), false);
  assert.equal(isAllPromptsDefaultView({ selectedFolderId: "archive" }), false);

  const defaultAllIds = filterPromptsHiddenInAllView(prompts, folders, {
    selectedFolderId: null,
  }).map((prompt) => prompt.id);
  assert.deepEqual(defaultAllIds, [
    "p-unfoldered-null",
    "p-unfoldered-undefined",
    "p-active",
  ]);

  const revealedAllIds = filterPromptsHiddenInAllView(prompts, folders, {
    selectedFolderId: null,
    includeHiddenFolders: true,
  }).map((prompt) => prompt.id);
  assert.equal(revealedAllIds.length, prompts.length);

  const favoritesIds = filterPromptsHiddenInAllView(prompts, folders, {
    selectedFolderId: "favorites",
  }).map((prompt) => prompt.id);
  assert.equal(favoritesIds.length, prompts.length);

  const explicitFolderIds = filterPromptsHiddenInAllView(prompts, folders, {
    selectedFolderId: "archive-2025",
  }).map((prompt) => prompt.id);
  assert.equal(explicitFolderIds.length, prompts.length);

  const hiddenFolderIds = collectHiddenInAllFolderIds(folders);
  assert.equal(
    isPromptHiddenInAllView(
      { folderId: null },
      hiddenFolderIds,
      { selectedFolderId: null },
    ),
    false,
  );
  assert.equal(
    isPromptHiddenInAllView(
      { folderId: "archive-2025" },
      hiddenFolderIds,
      { selectedFolderId: null },
    ),
    true,
  );
});

test("countHiddenPromptsInAllView excludes private folder overlap when provided", () => {
  const folders: FolderHierarchyNode[] = [
    {
      id: "hidden-normal",
      hideInAll: true,
    },
    {
      id: "hidden-private",
      hideInAll: true,
      isPrivate: true,
    },
    {
      id: "hidden-private-child",
      parentId: "hidden-private",
    },
    {
      id: "normal",
    },
  ];

  const prompts = [
    { folderId: "hidden-normal" },
    { folderId: "hidden-private" },
    { folderId: "hidden-private-child" },
    { folderId: "normal" },
    { folderId: null },
  ];

  const privateIds = collectPrivateFolderIds(folders);

  assert.equal(countHiddenPromptsInAllView(prompts, folders), 3);
  assert.equal(countHiddenPromptsInAllView(prompts, folders, privateIds), 1);
});
