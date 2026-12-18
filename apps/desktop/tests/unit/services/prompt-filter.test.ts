import { describe, expect, it } from "vitest";

import {
  collectLockedPrivateFolderIds,
  filterUnlockedPrompts,
  isPromptLockedByPrivatePolicy,
} from "@prompthub/shared/utils/folder-visibility";
import type { Folder, Prompt, PromptRelation } from "@prompthub/shared/types";
import {
  buildPromptStats,
  filterGraphVisiblePrompts,
  filterRelationsForVisiblePrompts,
  filterSidebarTagSourcePrompts,
  filterVisiblePrompts,
  getPromptSearchExplainSource,
  getPromptSearchMatchSources,
  isSubsequence,
  sortVisiblePrompts,
} from "../../../src/renderer/services/prompt-filter";

function createPrompt(index: number, overrides: Partial<Prompt> = {}): Prompt {
  const iso = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();

  return {
    id: `prompt-${index}`,
    title: `Prompt ${String(index).padStart(4, "0")}`,
    description:
      index === 777 ? "Special release note" : `Description ${index}`,
    promptType: index % 5 === 0 ? "image" : "text",
    systemPrompt: `System ${index}`,
    systemPromptEn: `System EN ${index}`,
    userPrompt: `User ${index} batch import`,
    userPromptEn: `User EN ${index} batch import`,
    variables: [],
    tags: [`group-${index % 10}`, ...(index === 777 ? ["focus-tag"] : [])],
    folderId: index % 2 === 0 ? "folder-a" : "folder-b",
    isFavorite: index % 8 === 0,
    isPinned: index === 999,
    version: 1,
    currentVersion: 1,
    usageCount: index,
    createdAt: iso,
    updatedAt: iso,
    ...overrides,
  };
}

const folders: Folder[] = [
  {
    id: "folder-a",
    name: "Folder A",
    order: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "folder-b",
    name: "Folder B",
    order: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

const prompts = Array.from({ length: 1000 }, (_, index) => createPrompt(index));

describe("prompt-filter large dataset", () => {
  it("separates video prompts from drawing prompts in counts and filters", () => {
    const video = createPrompt(1, { promptType: "video" });
    const image = createPrompt(2, { promptType: "image" });
    const options = { prompts: [video, image], selectedFolderId: null, folders: [], unlockedFolderIds: new Set<string>() };
    expect(buildPromptStats(options.prompts)).toMatchObject({ textCount: 0, imageCount: 1, videoCount: 1 });
    expect(filterVisiblePrompts({ ...options, promptTypeFilter: "video" })).toEqual([video]);
    expect(filterVisiblePrompts({ ...options, promptTypeFilter: "image" })).toEqual([image]);
  });

  it("hides private descendants in All, search and Favorites, and reveals them only in an unlocked folder", () => {
    const privateFolders = [
      { ...folders[0], isPrivate: true },
      { ...folders[1], parentId: folders[0].id },
    ];
    const privatePrompt = createPrompt(1, { isFavorite: true });
    const publicPrompt = createPrompt(2, { folderId: null, isFavorite: true });
    const options = {
      prompts: [privatePrompt, publicPrompt],
      folders: privateFolders,
      unlockedFolderIds: new Set<string>(),
      promptTypeFilter: "all" as const,
    };
    for (const selectedFolderId of [null, "favorites"]) {
      expect(filterVisiblePrompts({ ...options, selectedFolderId })).toEqual([
        publicPrompt,
      ]);
      expect(
        filterVisiblePrompts({
          ...options,
          selectedFolderId,
          searchQuery: privatePrompt.title,
        }),
      ).toEqual([]);
    }
    expect(
      filterVisiblePrompts({ ...options, selectedFolderId: folders[0].id }),
    ).toEqual([]);
    const unlocked = {
      ...options,
      unlockedFolderIds: new Set([folders[0].id]),
    };
    expect(
      filterVisiblePrompts({ ...unlocked, selectedFolderId: folders[0].id }),
    ).toEqual([privatePrompt]);
    expect(
      filterVisiblePrompts({ ...unlocked, selectedFolderId: "favorites" }),
    ).toEqual([publicPrompt]);
  });

  it("hides hideInAll folders and nested descendants only in default All Prompts view", () => {
    const nestedFolders: Folder[] = [
      {
        ...folders[0],
        id: "folder-hidden-parent",
        hideInAll: true,
      },
      {
        ...folders[1],
        id: "folder-hidden-child",
        parentId: "folder-hidden-parent",
        hideInAll: false,
      },
      {
        ...folders[1],
        id: "folder-hidden-grandchild",
        parentId: "folder-hidden-child",
      },
      {
        ...folders[1],
        id: "folder-visible",
        hideInAll: false,
      },
    ];
    const hiddenParentPrompt = createPrompt(1, {
      id: "p-hidden-parent",
      folderId: "folder-hidden-parent",
      isFavorite: true,
    });
    const hiddenGrandchildPrompt = createPrompt(2, {
      id: "p-hidden-grandchild",
      folderId: "folder-hidden-grandchild",
      isFavorite: true,
    });
    const visibleFolderPrompt = createPrompt(3, {
      id: "p-visible",
      folderId: "folder-visible",
      isFavorite: false,
    });
    const unfolderedPrompt = createPrompt(4, {
      id: "p-unfoldered",
      folderId: null,
      isFavorite: false,
    });
    const baseOptions = {
      prompts: [
        hiddenParentPrompt,
        hiddenGrandchildPrompt,
        visibleFolderPrompt,
        unfolderedPrompt,
      ],
      folders: nestedFolders,
      unlockedFolderIds: new Set<string>(),
      promptTypeFilter: "all" as const,
    };

    expect(
      filterVisiblePrompts({ ...baseOptions, selectedFolderId: null }).map(
        (prompt) => prompt.id,
      ),
    ).toEqual(["p-visible", "p-unfoldered"]);

    expect(
      filterVisiblePrompts({
        ...baseOptions,
        selectedFolderId: null,
        includeHiddenFolders: true,
      }).map((prompt) => prompt.id),
    ).toEqual([
      "p-hidden-parent",
      "p-hidden-grandchild",
      "p-visible",
      "p-unfoldered",
    ]);

    expect(
      filterVisiblePrompts({
        ...baseOptions,
        selectedFolderId: "favorites",
      }).map((prompt) => prompt.id),
    ).toEqual(["p-hidden-parent", "p-hidden-grandchild"]);

    expect(
      filterVisiblePrompts({
        ...baseOptions,
        selectedFolderId: "folder-hidden-parent",
      }).map((prompt) => prompt.id),
    ).toEqual(["p-hidden-parent", "p-hidden-grandchild"]);

    expect(
      filterVisiblePrompts({
        ...baseOptions,
        selectedFolderId: "folder-hidden-grandchild",
      }).map((prompt) => prompt.id),
    ).toEqual(["p-hidden-grandchild"]);
  });

  it("handles cyclic folder parent references safely when filtering hideInAll folders", () => {
    const cyclicFolders: Folder[] = [
      {
        ...folders[0],
        id: "cycle-a",
        parentId: "cycle-b",
        hideInAll: true,
      },
      {
        ...folders[1],
        id: "cycle-b",
        parentId: "cycle-a",
      },
    ];
    const cyclicPrompt = createPrompt(1, {
      id: "p-cycle",
      folderId: "cycle-b",
    });
    const unfolderedPrompt = createPrompt(2, {
      id: "p-root",
      folderId: null,
    });

    expect(
      filterVisiblePrompts({
        prompts: [cyclicPrompt, unfolderedPrompt],
        folders: cyclicFolders,
        selectedFolderId: null,
        unlockedFolderIds: new Set<string>(),
        promptTypeFilter: "all",
      }).map((prompt) => prompt.id),
    ).toEqual(["p-root"]);
  });

  it("builds aggregate stats for 1000 prompts in one pass", () => {
    const stats = buildPromptStats(prompts);

    expect(stats.totalCount).toBe(1000);
    expect(stats.imageCount).toBe(200);
    expect(stats.textCount).toBe(800);
    expect(stats.favoriteCount).toBe(125);
    expect(stats.uniqueTags).toContain("focus-tag");
    expect(stats.uniqueTags).toContain("group-0");
  });

  it("filters down a large prompt set by folder, search, tag, and type", () => {
    const result = filterVisiblePrompts({
      prompts,
      selectedFolderId: "folder-b",
      folders,
      unlockedFolderIds: new Set<string>(),
      searchQuery: "special release",
      filterTags: ["focus-tag"],
      promptTypeFilter: "text",
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.id).toBe("prompt-777");
  });

  it("keeps pinned prompts first while still sorting a large set", () => {
    const sorted = sortVisiblePrompts(prompts, "title", "asc");

    expect(sorted[0]?.id).toBe("prompt-999");
    expect(sorted[1]?.title).toBe("Prompt 0000");
    expect(sorted.at(-1)?.title).toBe("Prompt 0998");
  });

  it("sorts prompts by direct visible child count before pinned tie-breaks", () => {
    const parentA = createPrompt(1, { id: "parent-a", title: "Parent A" });
    const parentB = createPrompt(2, { id: "parent-b", title: "Parent B" });
    const leaf = createPrompt(3, { id: "leaf", title: "Leaf" });
    const pinnedLeaf = createPrompt(4, {
      id: "pinned-leaf",
      title: "Pinned Leaf",
      isPinned: true,
    });
    const childA1 = createPrompt(5, { id: "child-a-1", parentId: "parent-a" });
    const childA2 = createPrompt(6, { id: "child-a-2", parentId: "parent-a" });
    const childB1 = createPrompt(7, { id: "child-b-1", parentId: "parent-b" });
    const orphan = createPrompt(8, {
      id: "orphan",
      parentId: "missing-parent",
    });
    const visiblePrompts = [
      leaf,
      childA1,
      parentB,
      pinnedLeaf,
      childA2,
      parentA,
      childB1,
      orphan,
    ];

    expect(
      sortVisiblePrompts(visiblePrompts, "childCount", "desc").map(
        (prompt) => prompt.id,
      ),
    ).toEqual([
      "parent-a",
      "parent-b",
      "pinned-leaf",
      "leaf",
      "child-a-1",
      "child-a-2",
      "child-b-1",
      "orphan",
    ]);

    expect(
      sortVisiblePrompts(visiblePrompts, "childCount", "asc").map(
        (prompt) => prompt.id,
      ),
    ).toEqual([
      "pinned-leaf",
      "leaf",
      "child-a-1",
      "child-a-2",
      "child-b-1",
      "orphan",
      "parent-b",
      "parent-a",
    ]);
  });

  it("counts only direct visible children for child-count sorting", () => {
    const parent = createPrompt(1, { id: "parent", title: "Parent" });
    const child = createPrompt(2, { id: "child", parentId: parent.id });
    const grandchild = createPrompt(3, {
      id: "grandchild",
      parentId: child.id,
    });
    const hiddenChild = createPrompt(4, {
      id: "hidden-child",
      parentId: parent.id,
      tags: ["hidden"],
    });
    const otherParent = createPrompt(5, {
      id: "other-parent",
      title: "Other Parent",
    });
    const otherChildA = createPrompt(6, {
      id: "other-child-a",
      parentId: otherParent.id,
    });
    const otherChildB = createPrompt(7, {
      id: "other-child-b",
      parentId: otherParent.id,
    });

    const visiblePrompts = [
      parent,
      child,
      grandchild,
      otherParent,
      otherChildA,
      otherChildB,
    ];

    expect(
      sortVisiblePrompts(visiblePrompts, "childCount", "desc").map(
        (prompt) => prompt.id,
      ),
    ).toEqual([
      "other-parent",
      "parent",
      "child",
      "grandchild",
      "other-child-a",
      "other-child-b",
    ]);

    expect(
      sortVisiblePrompts(
        [...visiblePrompts, hiddenChild],
        "childCount",
        "desc",
      ).map((prompt) => prompt.id),
    ).toEqual([
      "parent",
      "other-parent",
      "child",
      "grandchild",
      "other-child-a",
      "other-child-b",
      "hidden-child",
    ]);
  });

  it("uses pinned order only as a child-count tie breaker", () => {
    const parentWithChildren = createPrompt(1, {
      id: "parent-with-children",
      isPinned: false,
    });
    const childA = createPrompt(2, {
      id: "child-a",
      parentId: parentWithChildren.id,
    });
    const childB = createPrompt(3, {
      id: "child-b",
      parentId: parentWithChildren.id,
    });
    const pinnedLeaf = createPrompt(4, {
      id: "pinned-leaf",
      isPinned: true,
    });
    const regularLeaf = createPrompt(5, {
      id: "regular-leaf",
      isPinned: false,
    });

    expect(
      sortVisiblePrompts(
        [pinnedLeaf, regularLeaf, childA, parentWithChildren, childB],
        "childCount",
        "desc",
      ).map((prompt) => prompt.id),
    ).toEqual([
      "parent-with-children",
      "pinned-leaf",
      "regular-leaf",
      "child-a",
      "child-b",
    ]);
  });

  it("sorts by createdAt ascending and descending independently of updatedAt while keeping pinned prompts first", () => {
    const oldestCreatedLatestUpdated = createPrompt(1, {
      id: "created-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
      isPinned: false,
    });
    const middleCreated = createPrompt(2, {
      id: "created-2",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      isPinned: false,
    });
    const newestCreatedEarliestUpdated = createPrompt(3, {
      id: "created-3",
      createdAt: "2026-05-01T00:00:00.000Z",
      updatedAt: "2026-05-01T00:00:00.000Z",
      isPinned: false,
    });
    const pinnedOld = createPrompt(4, {
      id: "pinned-old",
      createdAt: "2025-12-01T00:00:00.000Z",
      updatedAt: "2025-12-01T00:00:00.000Z",
      isPinned: true,
    });

    const input = [
      middleCreated,
      oldestCreatedLatestUpdated,
      pinnedOld,
      newestCreatedEarliestUpdated,
    ];

    expect(
      sortVisiblePrompts(input, "createdAt", "desc").map((item) => item.id),
    ).toEqual(["pinned-old", "created-3", "created-2", "created-1"]);

    expect(
      sortVisiblePrompts(input, "createdAt", "asc").map((item) => item.id),
    ).toEqual(["pinned-old", "created-1", "created-2", "created-3"]);

    expect(
      sortVisiblePrompts(input, "updatedAt", "desc").map((item) => item.id),
    ).toEqual(["pinned-old", "created-1", "created-3", "created-2"]);
  });

  it("matches tags locally and ranks titleExact > titlePrefix > titleContains > description > tagExact > tagContains > body without CJK subsequence noise", () => {
    const titleExact = createPrompt(1, {
      id: "title-exact",
      title: "赛博朋克",
      description: "无相关描述",
      tags: ["普通"],
      folderId: "folder-a",
    });
    const titlePrefix = createPrompt(2, {
      id: "title-prefix",
      title: "赛博朋克角色设定",
      description: "无相关描述",
      tags: ["普通"],
      folderId: "folder-a",
    });
    const titleContains = createPrompt(3, {
      id: "title-contains",
      title: "未来赛博朋克角色",
      description: "无相关描述",
      tags: ["普通"],
      folderId: "folder-a",
    });
    const titleCjkSubseq = createPrompt(4, {
      id: "title-cjk-subseq",
      title: "赛_博_朋_克",
      description: "无相关描述",
      tags: ["普通"],
      folderId: "folder-a",
    });
    const descMatch = createPrompt(5, {
      id: "desc-match",
      title: "夜景模板",
      description: "内置赛博朋克灯光配方",
      tags: ["普通"],
      folderId: "folder-a",
    });
    const tagExact = createPrompt(6, {
      id: "tag-exact",
      title: "构图模板",
      description: "无相关描述",
      tags: ["赛博朋克"],
      folderId: "folder-a",
    });
    const tagContains = createPrompt(7, {
      id: "tag-contains",
      title: "画风模板",
      description: "无相关描述",
      tags: ["未来赛博朋克风"],
      folderId: "folder-a",
    });
    const bodyOnly = createPrompt(8, {
      id: "body-only",
      title: "通用写实模板",
      description: "无相关描述",
      tags: ["摄影"],
      folderId: "folder-a",
    });
    const unmatched = createPrompt(9, {
      id: "unmatched",
      title: "无关模板",
      description: "无关描述",
      tags: ["其他"],
      folderId: "folder-a",
    });

    // 故意把正文命中放在数组最前面，验证排序权重不会让正文命中顶掉标题精确命中
    const input = [
      bodyOnly,
      unmatched,
      tagContains,
      tagExact,
      descMatch,
      titleCjkSubseq,
      titleContains,
      titlePrefix,
      titleExact,
    ];

    const ranked = filterVisiblePrompts({
      prompts: input,
      selectedFolderId: null,
      folders,
      unlockedFolderIds: new Set<string>(),
      searchQuery: "赛博朋克",
      promptTypeFilter: "all",
      fullTextMatchedIds: new Set([
        "body-only",
        "tag-exact",
        "title-exact",
      ]),
    });

    expect(ranked.map((prompt) => prompt.id)).toEqual([
      "title-exact",
      "title-prefix",
      "title-contains",
      "desc-match",
      "tag-exact",
      "tag-contains",
      "body-only",
    ]);

    // 未传 fullTextMatchedIds 时，本地标签仍可即时命中，CJK 跳字条目不误命中
    const localOnly = filterVisiblePrompts({
      prompts: [titleCjkSubseq, tagExact, bodyOnly],
      selectedFolderId: null,
      folders,
      unlockedFolderIds: new Set<string>(),
      searchQuery: "赛博朋克",
      promptTypeFilter: "all",
    });
    expect(localOnly.map((prompt) => prompt.id)).toEqual(["tag-exact"]);
  });

  it("blocks CJK subsequence false positives and bounds ASCII-only subsequence fallback below all real matches", () => {
    const cjkNoise = createPrompt(1, {
      id: "cjk-noise",
      title: "合并报表并同步",
      description: "财务流程",
      tags: ["报表"],
      folderId: "folder-a",
    });
    const cjkReal = createPrompt(2, {
      id: "cjk-real",
      title: "劳动合同审查清单",
      description: "法务模板",
      tags: ["法务"],
      folderId: "folder-a",
    });

    expect(
      filterVisiblePrompts({
        prompts: [cjkNoise, cjkReal],
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: "合同",
        promptTypeFilter: "all",
      }).map((prompt) => prompt.id),
    ).toEqual(["cjk-real"]);

    // 2 字符纯 ASCII 或含符号 ASCII 均不触发跳字子序列兜底
    const asciiCandidate = createPrompt(3, {
      id: "ascii-candidate",
      title: "PromptHub Release Guide",
      description: "unrelated",
      tags: ["docs"],
      folderId: "folder-a",
    });
    expect(
      filterVisiblePrompts({
        prompts: [asciiCandidate],
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: "ph",
        promptTypeFilter: "all",
      }),
    ).toEqual([]);
    expect(
      filterVisiblePrompts({
        prompts: [asciiCandidate],
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: "--p",
        promptTypeFilter: "all",
      }),
    ).toEqual([]);

    // >=3 纯 ASCII 字母数字单关键词可触发有界子序列兜底，但得分必须严格低于描述/标签/正文真实命中
    const asciiBodyOnly = createPrompt(4, {
      id: "ascii-body-only",
      title: "Generic Template",
      description: "unrelated",
      tags: ["misc"],
      folderId: "folder-a",
    });
    const asciiDesc = createPrompt(5, {
      id: "ascii-desc",
      title: "Generic Notes",
      description: "Includes pmh keyword",
      tags: ["misc"],
      folderId: "folder-a",
    });
    const asciiOversizedTitle = createPrompt(6, {
      id: "ascii-oversized",
      title: `Prompt ${"x".repeat(120)} Hub`,
      description: "unrelated",
      tags: ["misc"],
      folderId: "folder-a",
    });

    expect(
      filterVisiblePrompts({
        prompts: [asciiOversizedTitle, asciiCandidate, asciiBodyOnly, asciiDesc],
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: "pmh",
        promptTypeFilter: "all",
        fullTextMatchedIds: new Set(["ascii-body-only"]),
      }).map((prompt) => prompt.id),
    ).toEqual(["ascii-desc", "ascii-body-only", "ascii-candidate"]);

    // 保留导出的 isSubsequence 原始契约（供关联推荐复用）
    expect(isSubsequence("abc", "a1b2c3")).toBe(true);
    expect(isSubsequence("acb", "a1b2c3")).toBe(false);
    expect(isSubsequence("", "anything")).toBe(true);
  });

  it("enforces strict AND for multi-keyword queries with cross-field fulltext admission and density ranking", () => {
    const exactPhrase = createPrompt(1, {
      id: "exact-phrase",
      title: "翻译 合同",
      description: "无",
      tags: [],
      folderId: "folder-a",
    });
    const prefixPhrase = createPrompt(2, {
      id: "prefix-phrase",
      title: "翻译 合同审核专家",
      description: "无",
      tags: [],
      folderId: "folder-a",
    });
    const containsPhrase = createPrompt(3, {
      id: "contains-phrase",
      title: "涉外翻译 合同模板",
      description: "无",
      tags: [],
      folderId: "folder-a",
    });
    const allInTitleReordered = createPrompt(4, {
      id: "all-in-title-reordered",
      title: "合同专业翻译助手",
      description: "无",
      tags: [],
      folderId: "folder-a",
    });
    const titlePlusTag = createPrompt(5, {
      id: "title-plus-tag",
      title: "专业翻译助手",
      description: "无",
      tags: ["合同"],
      folderId: "folder-a",
    });
    const titlePlusBody = createPrompt(6, {
      id: "title-plus-body",
      title: "合同审阅清单",
      description: "无",
      tags: ["法务"],
      folderId: "folder-a",
    });
    const descOnlyBoth = createPrompt(7, {
      id: "desc-only-both",
      title: "通用模板 A",
      description: "用于双语合同翻译核对",
      tags: [],
      folderId: "folder-a",
    });
    const bodyOnlyBoth = createPrompt(8, {
      id: "body-only-both",
      title: "通用模板 B",
      description: "无",
      tags: [],
      folderId: "folder-a",
    });
    const singleTermNoise = createPrompt(9, {
      id: "single-term-noise",
      title: "合同归档说明",
      description: "仅含合同，不含另一个词",
      tags: ["合同"],
      folderId: "folder-a",
    });
    const subseqNoise = createPrompt(10, {
      id: "subseq-noise",
      title: "翻页查看合并报表并同步",
      description: "无",
      tags: [],
      folderId: "folder-a",
    });

    const ranked = filterVisiblePrompts({
      prompts: [
        singleTermNoise,
        subseqNoise,
        bodyOnlyBoth,
        descOnlyBoth,
        titlePlusBody,
        titlePlusTag,
        allInTitleReordered,
        containsPhrase,
        prefixPhrase,
        exactPhrase,
      ],
      selectedFolderId: null,
      folders,
      unlockedFolderIds: new Set<string>(),
      searchQuery: "翻译   合同",
      promptTypeFilter: "all",
      fullTextMatchedIds: new Set(["title-plus-body", "body-only-both"]),
    });

    expect(ranked.map((prompt) => prompt.id)).toEqual([
      "exact-phrase",
      "prefix-phrase",
      "contains-phrase",
      "all-in-title-reordered",
      "title-plus-tag",
      "title-plus-body",
      "desc-only-both",
      "body-only-both",
    ]);

    // 重复词元（如 "合同 合同"）按单关键词处理，不误触发多词或子序列噪声
    expect(
      filterVisiblePrompts({
        prompts: [singleTermNoise, subseqNoise],
        selectedFolderId: null,
        folders,
        unlockedFolderIds: new Set<string>(),
        searchQuery: "合同 合同",
        promptTypeFilter: "all",
      }).map((prompt) => prompt.id),
    ).toEqual(["single-term-noise"]);
  });

  it("never leaks locked private or hideInAll folder prompts even when fullTextMatchedIds includes them", () => {
    const scopedFolders: Folder[] = [
      {
        ...folders[0],
        id: "folder-private",
        isPrivate: true,
        hideInAll: false,
      },
      {
        ...folders[1],
        id: "folder-hidden",
        isPrivate: false,
        hideInAll: true,
      },
      {
        ...folders[1],
        id: "folder-public",
        isPrivate: false,
        hideInAll: false,
      },
    ];
    const privatePrompt = createPrompt(1, {
      id: "p-private-body",
      title: "Secret Note",
      folderId: "folder-private",
      promptType: "text",
      tags: ["secret"],
    });
    const hiddenPrompt = createPrompt(2, {
      id: "p-hidden-body",
      title: "Archived Note",
      folderId: "folder-hidden",
      promptType: "text",
      tags: ["archive"],
    });
    const publicPrompt = createPrompt(3, {
      id: "p-public-body",
      title: "Public Note",
      folderId: "folder-public",
      promptType: "image",
      tags: ["design"],
    });

    const allMatchedIds = new Set([
      "p-private-body",
      "p-hidden-body",
      "p-public-body",
    ]);

    // 默认全部视图：未解锁私密目录与 hideInAll 目录都绝不泄露
    const defaultAll = filterVisiblePrompts({
      prompts: [privatePrompt, hiddenPrompt, publicPrompt],
      selectedFolderId: null,
      folders: scopedFolders,
      unlockedFolderIds: new Set<string>(),
      searchQuery: "--ar 16:9",
      promptTypeFilter: "all",
      fullTextMatchedIds: allMatchedIds,
    });
    expect(defaultAll.map((prompt) => prompt.id)).toEqual(["p-public-body"]);

    // 临时显示隐藏目录后可见 hideInAll，但仍绝不泄露私密目录
    const includeHidden = filterVisiblePrompts({
      prompts: [privatePrompt, hiddenPrompt, publicPrompt],
      selectedFolderId: null,
      folders: scopedFolders,
      unlockedFolderIds: new Set<string>(),
      includeHiddenFolders: true,
      searchQuery: "--ar 16:9",
      promptTypeFilter: "all",
      fullTextMatchedIds: allMatchedIds,
    });
    expect(includeHidden.map((prompt) => prompt.id)).toEqual([
      "p-hidden-body",
      "p-public-body",
    ]);

    // 未解锁直接进入私密目录仍不可见
    const lockedFolderView = filterVisiblePrompts({
      prompts: [privatePrompt, hiddenPrompt, publicPrompt],
      selectedFolderId: "folder-private",
      folders: scopedFolders,
      unlockedFolderIds: new Set<string>(),
      searchQuery: "--ar 16:9",
      promptTypeFilter: "all",
      fullTextMatchedIds: allMatchedIds,
    });
    expect(lockedFolderView).toEqual([]);

    // 解锁后进入私密目录才可搜到
    const unlockedFolderView = filterVisiblePrompts({
      prompts: [privatePrompt, hiddenPrompt, publicPrompt],
      selectedFolderId: "folder-private",
      folders: scopedFolders,
      unlockedFolderIds: new Set(["folder-private"]),
      searchQuery: "--ar 16:9",
      promptTypeFilter: "all",
      fullTextMatchedIds: allMatchedIds,
    });
    expect(unlockedFolderView.map((prompt) => prompt.id)).toEqual([
      "p-private-body",
    ]);

    // 标签和类型筛选依然作用于 fullTextMatchedIds 结果
    const typeFiltered = filterVisiblePrompts({
      prompts: [publicPrompt],
      selectedFolderId: null,
      folders: scopedFolders,
      unlockedFolderIds: new Set<string>(),
      searchQuery: "--ar 16:9",
      filterTags: ["design"],
      promptTypeFilter: "text",
      fullTextMatchedIds: allMatchedIds,
    });
    expect(typeFiltered).toEqual([]);
  });

  it("filters graph prompts, cross-boundary relations, and sidebar tag sources consistently across locked private, nested private, and hideInAll folders", () => {
    const scopedFolders: Folder[] = [
      {
        ...folders[0],
        id: "folder-public",
        isPrivate: false,
        hideInAll: false,
      },
      {
        ...folders[1],
        id: "folder-hidden",
        isPrivate: false,
        hideInAll: true,
      },
      {
        ...folders[0],
        id: "folder-private-parent",
        isPrivate: true,
        hideInAll: false,
      },
      {
        ...folders[1],
        id: "folder-private-normal-child",
        parentId: "folder-private-parent",
        isPrivate: false,
        hideInAll: false,
      },
      {
        ...folders[1],
        id: "folder-private-nested-child",
        parentId: "folder-private-parent",
        isPrivate: true,
        hideInAll: false,
      },
    ];

    const publicPrompt = createPrompt(1, {
      id: "p-public",
      folderId: "folder-public",
      tags: ["public-tag"],
    });
    const publicPeer = createPrompt(2, {
      id: "p-public-peer",
      folderId: null,
      tags: ["peer-tag"],
    });
    const hiddenPrompt = createPrompt(3, {
      id: "p-hidden",
      folderId: "folder-hidden",
      tags: ["hidden-tag"],
    });
    const privateParentPrompt = createPrompt(4, {
      id: "p-private-parent",
      folderId: "folder-private-parent",
      tags: ["private-parent-tag"],
    });
    const privateNormalChildPrompt = createPrompt(5, {
      id: "p-private-normal-child",
      folderId: "folder-private-normal-child",
      tags: ["private-normal-child-tag"],
    });
    const privateNestedChildPrompt = createPrompt(6, {
      id: "p-private-nested-child",
      folderId: "folder-private-nested-child",
      tags: ["private-nested-child-tag"],
    });

    const allPrompts = [
      publicPrompt,
      publicPeer,
      hiddenPrompt,
      privateParentPrompt,
      privateNormalChildPrompt,
      privateNestedChildPrompt,
    ];

    const relations: PromptRelation[] = [
      {
        id: "rel-public-public",
        sourcePromptId: "p-public",
        targetPromptId: "p-public-peer",
        kind: "depends_on",
        note: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "rel-public-hidden",
        sourcePromptId: "p-public",
        targetPromptId: "p-hidden",
        kind: "related_to",
        note: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "rel-public-private",
        sourcePromptId: "p-public",
        targetPromptId: "p-private-parent",
        kind: "related_to",
        note: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "rel-private-nested",
        sourcePromptId: "p-private-parent",
        targetPromptId: "p-private-nested-child",
        kind: "depends_on",
        note: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    // 1. 全部上锁且未临时显示隐藏目录：仅公开 Prompt 和公开边可见
    const lockedSet = new Set<string>();
    expect(collectLockedPrivateFolderIds(scopedFolders, lockedSet)).toEqual(
      new Set([
        "folder-private-parent",
        "folder-private-normal-child",
        "folder-private-nested-child",
      ]),
    );
    expect(
      isPromptLockedByPrivatePolicy(privateNormalChildPrompt, scopedFolders, lockedSet),
    ).toBe(true);
    expect(
      isPromptLockedByPrivatePolicy(publicPrompt, scopedFolders, lockedSet),
    ).toBe(false);

    const lockedGraphPrompts = filterGraphVisiblePrompts({
      prompts: allPrompts,
      folders: scopedFolders,
      unlockedFolderIds: lockedSet,
      includeHiddenFolders: false,
    });
    expect(lockedGraphPrompts.map((item) => item.id)).toEqual([
      "p-public",
      "p-public-peer",
    ]);
    expect(
      filterRelationsForVisiblePrompts(
        relations,
        new Set(lockedGraphPrompts.map((item) => item.id)),
      ).map((item) => item.id),
    ).toEqual(["rel-public-public"]);

    // 2. 仅解锁嵌套子目录但私密父目录仍锁定时，父级继承锁定依旧生效
    const partialNestedUnlock = new Set(["folder-private-nested-child"]);
    expect(
      isPromptLockedByPrivatePolicy(
        privateNestedChildPrompt,
        scopedFolders,
        partialNestedUnlock,
      ),
    ).toBe(true);
    expect(
      filterUnlockedPrompts(allPrompts, scopedFolders, partialNestedUnlock).map(
        (item) => item.id,
      ),
    ).toEqual(["p-public", "p-public-peer", "p-hidden"]);

    // 3. 开启临时显示隐藏目录：hideInAll 进入图谱与边，上锁私密目录仍被排除
    const includeHiddenGraphPrompts = filterGraphVisiblePrompts({
      prompts: allPrompts,
      folders: scopedFolders,
      unlockedFolderIds: lockedSet,
      includeHiddenFolders: true,
    });
    expect(includeHiddenGraphPrompts.map((item) => item.id)).toEqual([
      "p-public",
      "p-public-peer",
      "p-hidden",
    ]);
    expect(
      filterRelationsForVisiblePrompts(
        relations,
        new Set(includeHiddenGraphPrompts.map((item) => item.id)),
      ).map((item) => item.id),
    ).toEqual(["rel-public-public", "rel-public-hidden"]);

    // 4. 解锁私密父目录：父目录与普通子目录可见，嵌套私密子目录仍锁定
    const unlockedParentSet = new Set(["folder-private-parent"]);
    const unlockedParentGraphPrompts = filterGraphVisiblePrompts({
      prompts: allPrompts,
      folders: scopedFolders,
      unlockedFolderIds: unlockedParentSet,
      includeHiddenFolders: false,
    });
    expect(unlockedParentGraphPrompts.map((item) => item.id)).toEqual([
      "p-public",
      "p-public-peer",
      "p-private-parent",
      "p-private-normal-child",
    ]);
    expect(
      filterRelationsForVisiblePrompts(
        relations,
        new Set(unlockedParentGraphPrompts.map((item) => item.id)),
      ).map((item) => item.id),
    ).toEqual(["rel-public-public", "rel-public-private"]);

    // 5. 侧栏标签来源：默认全部排除私密与 hideInAll；开启临时显示/进入隐藏目录/收藏包含 hideInAll；进入已解锁私密父目录仅含可见与已解锁私密
    expect(
      filterSidebarTagSourcePrompts({
        prompts: allPrompts,
        folders: scopedFolders,
        selectedFolderId: null,
        unlockedFolderIds: lockedSet,
        includeHiddenFolders: false,
      }).map((item) => item.id),
    ).toEqual(["p-public", "p-public-peer"]);

    expect(
      filterSidebarTagSourcePrompts({
        prompts: allPrompts,
        folders: scopedFolders,
        selectedFolderId: null,
        unlockedFolderIds: lockedSet,
        includeHiddenFolders: true,
      }).map((item) => item.id),
    ).toEqual(["p-public", "p-public-peer", "p-hidden"]);

    expect(
      filterSidebarTagSourcePrompts({
        prompts: allPrompts,
        folders: scopedFolders,
        selectedFolderId: "folder-hidden",
        unlockedFolderIds: lockedSet,
        includeHiddenFolders: false,
      }).map((item) => item.id),
    ).toEqual(["p-public", "p-public-peer", "p-hidden"]);

    expect(
      filterSidebarTagSourcePrompts({
        prompts: allPrompts,
        folders: scopedFolders,
        selectedFolderId: "folder-private-parent",
        unlockedFolderIds: unlockedParentSet,
        includeHiddenFolders: false,
      }).map((item) => item.id),
    ).toEqual([
      "p-public",
      "p-public-peer",
      "p-private-parent",
      "p-private-normal-child",
    ]);
  });
});

describe("getPromptSearchMatchSources and getPromptSearchExplainSource", () => {
  it("returns empty sources and null explain badge for empty or whitespace queries", () => {
    const item = createPrompt(1, {
      id: "p-empty-query",
      title: "Release Checklist",
      description: "Checklist for shipping builds",
      tags: ["release"],
    });

    expect(getPromptSearchMatchSources(item, "", new Set([item.id]))).toEqual(
      [],
    );
    expect(
      getPromptSearchMatchSources(item, "   \t  ", new Set([item.id])),
    ).toEqual([]);
    expect(
      getPromptSearchExplainSource(item, "   ", new Set([item.id])),
    ).toBeNull();
  });

  it("classifies single-keyword matches across title, description, tag, content, and ASCII subsequence", () => {
    const titlePrompt = createPrompt(1, {
      id: "p-title",
      title: "Cyberpunk Neon Portrait",
      description: "Cyberpunk lighting guide",
      tags: ["cyberpunk"],
    });
    const descPrompt = createPrompt(2, {
      id: "p-desc",
      title: "City Night Shot",
      description: "Cyberpunk street rain reflections",
      tags: ["photography"],
    });
    const tagPrompt = createPrompt(3, {
      id: "p-tag",
      title: "Mood Board",
      description: "Color palette reference",
      tags: ["cyberpunk-art"],
    });
    const descAndTagPrompt = createPrompt(4, {
      id: "p-desc-tag",
      title: "Scene Lighting",
      description: "Cyberpunk ambient light",
      tags: ["cyberpunk"],
    });
    const contentOnlyPrompt = createPrompt(5, {
      id: "p-content",
      title: "General Template",
      description: "Reusable writing frame",
      tags: ["writing"],
    });
    const subsequencePrompt = createPrompt(6, {
      id: "p-subseq",
      title: "Graph Prompt Designer",
      description: "",
      tags: [],
    });
    const cjkPrompt = createPrompt(7, {
      id: "p-cjk",
      title: "你好世界模板",
      description: "",
      tags: [],
    });

    const fullTextMatchedIds = new Set([
      titlePrompt.id,
      descPrompt.id,
      tagPrompt.id,
      contentOnlyPrompt.id,
    ]);

    // 标题直接命中时不应误标 content，且解释微标签应为 null（标题已显式高亮）
    expect(
      getPromptSearchMatchSources(titlePrompt, "cyberpunk", fullTextMatchedIds),
    ).toEqual(["title", "description", "tag"]);
    expect(
      getPromptSearchExplainSource(titlePrompt, "cyberpunk", fullTextMatchedIds),
    ).toBeNull();

    // 仅描述命中
    expect(
      getPromptSearchMatchSources(descPrompt, "cyberpunk", fullTextMatchedIds),
    ).toEqual(["description"]);
    expect(
      getPromptSearchExplainSource(descPrompt, "cyberpunk", fullTextMatchedIds),
    ).toBe("description");

    // 仅标签命中
    expect(
      getPromptSearchMatchSources(tagPrompt, "cyberpunk", fullTextMatchedIds),
    ).toEqual(["tag"]);
    expect(
      getPromptSearchExplainSource(tagPrompt, "cyberpunk", fullTextMatchedIds),
    ).toBe("tag");

    // 描述与标签同时命中但标题未命中时，优先解释列表默认不可见的标签来源
    expect(
      getPromptSearchMatchSources(descAndTagPrompt, "cyberpunk"),
    ).toEqual(["description", "tag"]);
    expect(
      getPromptSearchExplainSource(descAndTagPrompt, "cyberpunk"),
    ).toBe("tag");

    // 仅靠底层全文 ID 命中正文/系统提示词/备注
    expect(
      getPromptSearchMatchSources(
        contentOnlyPrompt,
        "cyberpunk",
        fullTextMatchedIds,
      ),
    ).toEqual(["content"]);
    expect(
      getPromptSearchExplainSource(
        contentOnlyPrompt,
        "cyberpunk",
        fullTextMatchedIds,
      ),
    ).toBe("content");

    // 纯 ASCII 有界子序列命中仅归类为 title，不误标 content/tag/description
    expect(getPromptSearchMatchSources(subsequencePrompt, "gpd")).toEqual([
      "title",
    ]);
    expect(getPromptSearchExplainSource(subsequencePrompt, "gpd")).toBeNull();

    // CJK 跳字子序列保持关闭
    expect(getPromptSearchMatchSources(cjkPrompt, "你世")).toEqual([]);
    expect(getPromptSearchExplainSource(cjkPrompt, "你世")).toBeNull();
  });

  it("enforces multi-keyword strict AND and marks content only when local fields miss at least one term", () => {
    const allInTitle = createPrompt(1, {
      id: "p-multi-title",
      title: "React Hook Patterns",
      description: "React hook guide",
      tags: ["react"],
    });
    const titleAndTag = createPrompt(2, {
      id: "p-multi-tag",
      title: "React Patterns",
      description: "React UI guide",
      tags: ["hook"],
    });
    const titleAndDesc = createPrompt(3, {
      id: "p-multi-desc",
      title: "React Patterns",
      description: "Custom hook patterns",
      tags: ["react"],
    });
    const titleAndContent = createPrompt(4, {
      id: "p-multi-content",
      title: "React Patterns",
      description: "UI architecture",
      tags: ["frontend"],
    });
    const contentOnly = createPrompt(5, {
      id: "p-multi-content-only",
      title: "Generic Assistant",
      description: "Daily helper",
      tags: ["misc"],
    });

    const fullTextIds = new Set([
      allInTitle.id,
      titleAndTag.id,
      titleAndContent.id,
      contentOnly.id,
    ]);

    expect(
      getPromptSearchMatchSources(allInTitle, "react hook", fullTextIds),
    ).toEqual(["title", "description", "tag"]);
    expect(
      getPromptSearchExplainSource(allInTitle, "react hook", fullTextIds),
    ).toBeNull();

    expect(
      getPromptSearchMatchSources(titleAndTag, "react hook", fullTextIds),
    ).toEqual(["title", "description", "tag"]);
    expect(
      getPromptSearchExplainSource(titleAndTag, "react hook", fullTextIds),
    ).toBe("tag");

    expect(getPromptSearchMatchSources(titleAndDesc, "react hook")).toEqual([
      "title",
      "description",
      "tag",
    ]);
    expect(getPromptSearchExplainSource(titleAndDesc, "react hook")).toBe(
      "description",
    );

    // 缺少 hook 词元但 fullTextIds 命中时，准确归因 content
    expect(
      getPromptSearchMatchSources(titleAndContent, "react hook", fullTextIds),
    ).toEqual(["title", "content"]);
    expect(
      getPromptSearchExplainSource(titleAndContent, "react hook", fullTextIds),
    ).toBe("content");

    // 缺少 hook 词元且未命中 fullTextIds 时，严格 AND 淘汰
    expect(getPromptSearchMatchSources(titleAndContent, "react hook")).toEqual(
      [],
    );
    expect(
      getPromptSearchExplainSource(titleAndContent, "react hook"),
    ).toBeNull();

    // 全词仅命中正文/备注
    expect(
      getPromptSearchMatchSources(contentOnly, "react hook", fullTextIds),
    ).toEqual(["content"]);
    expect(
      getPromptSearchExplainSource(contentOnly, "react hook", fullTextIds),
    ).toBe("content");
  });

  it("keeps locked private and hideInAll prompts strictly excluded even when fullTextMatchedIds includes them", () => {
    const scopedFolders: Folder[] = [
      {
        ...folders[0],
        id: "folder-public",
        isPrivate: false,
        hideInAll: false,
      },
      {
        ...folders[1],
        id: "folder-private",
        isPrivate: true,
        hideInAll: false,
      },
      {
        ...folders[1],
        id: "folder-hidden",
        isPrivate: false,
        hideInAll: true,
      },
    ];
    const publicBodyMatch = createPrompt(1, {
      id: "p-public-body",
      title: "Public Entry",
      description: "",
      tags: [],
      folderId: "folder-public",
    });
    const privateBodyMatch = createPrompt(2, {
      id: "p-private-body",
      title: "Secret Entry",
      description: "",
      tags: [],
      folderId: "folder-private",
    });
    const hiddenBodyMatch = createPrompt(3, {
      id: "p-hidden-body",
      title: "Hidden Entry",
      description: "",
      tags: [],
      folderId: "folder-hidden",
    });

    const fullTextMatchedIds = new Set([
      publicBodyMatch.id,
      privateBodyMatch.id,
      hiddenBodyMatch.id,
    ]);

    const visible = filterVisiblePrompts({
      prompts: [publicBodyMatch, privateBodyMatch, hiddenBodyMatch],
      selectedFolderId: null,
      folders: scopedFolders,
      unlockedFolderIds: new Set<string>(),
      includeHiddenFolders: false,
      searchQuery: "secret-token",
      promptTypeFilter: "all",
      fullTextMatchedIds,
    });

    expect(visible.map((item) => item.id)).toEqual(["p-public-body"]);
    expect(
      getPromptSearchExplainSource(
        visible[0],
        "secret-token",
        fullTextMatchedIds,
      ),
    ).toBe("content");
  });
});
