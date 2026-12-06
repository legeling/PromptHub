import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prompt, PromptSummary } from "@prompthub/shared/types";

const databaseMock = vi.hoisted(() => ({
  getAllPromptSummaries: vi.fn(),
  listPromptRelations: vi.fn(),
  listOutputFormatItems: vi.fn(),
  getPromptById: vi.fn(),
  createPrompt: vi.fn(),
  updatePrompt: vi.fn(),
  deletePrompt: vi.fn(),
  movePrompts: vi.fn(),
  movePrompt: vi.fn(),
  listPromptRelationsByPromptId: vi.fn(),
  createPromptRelation: vi.fn(),
  updatePromptRelation: vi.fn(),
  deletePromptRelation: vi.fn(),
  createOutputFormatItem: vi.fn(),
  deleteOutputFormatItem: vi.fn(),
  reorderOutputFormatItem: vi.fn(),
  promptToSummary: vi.fn(
    (prompt: {
      id: string;
      title: string;
      tags?: string[];
      description?: string | null;
      promptType?: string;
      folderId?: string | null;
      parentId?: string | null;
      order?: number;
      images?: string[];
      videos?: string[];
      isFavorite?: boolean;
      isPinned?: boolean;
      usageCount?: number;
      version?: number;
      currentVersion?: number;
      createdAt?: string;
      updatedAt?: string;
    }) => ({
      id: prompt.id,
      title: prompt.title,
      description: prompt.description ?? "",
      promptType: prompt.promptType ?? "text",
      tags: prompt.tags ?? [],
      folderId: prompt.folderId ?? null,
      parentId: prompt.parentId ?? null,
      order: prompt.order ?? 0,
      images: prompt.images ?? [],
      videos: prompt.videos ?? [],
      isFavorite: prompt.isFavorite ?? false,
      isPinned: prompt.isPinned ?? false,
      usageCount: prompt.usageCount ?? 0,
      version: prompt.version ?? 1,
      currentVersion: prompt.currentVersion ?? 1,
      createdAt: prompt.createdAt ?? "2026-09-05T00:00:00.000Z",
      updatedAt: prompt.updatedAt ?? "2026-09-05T00:00:00.000Z",
    }),
  ),
}));

vi.mock("../../../src/renderer/services/database", () => databaseMock);
vi.mock("../../../src/renderer/services/webdav-save-sync", () => ({
  scheduleAllSaveSync: vi.fn(),
}));

import * as db from "../../../src/renderer/services/database";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";

const BASE_TIME = "2026-09-05T00:00:00.000Z";

function makePromptSummary(
  id: string,
  title = id,
  overrides: Partial<PromptSummary> = {},
): PromptSummary {
  return {
    id,
    title,
    description: "",
    promptType: "text",
    tags: [],
    isFavorite: false,
    isPinned: false,
    usageCount: 0,
    version: 1,
    currentVersion: 1,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

function makePrompt(
  id: string,
  title = id,
  overrides: Partial<Prompt> = {},
): Prompt {
  return {
    id,
    title,
    description: "",
    promptType: "text",
    systemPrompt: "",
    userPrompt: `${id} body`,
    variables: [],
    tags: [],
    isFavorite: false,
    isPinned: false,
    version: 1,
    currentVersion: 1,
    usageCount: 0,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function resetStore() {
  usePromptStore.setState({
    prompts: [],
    promptDetailCache: {},
    relations: [],
    outputFormatItems: [],
    selectedId: null,
    selectedIds: [],
    lastSelectedId: null,
    isLoading: false,
    searchQuery: "",
    filterTags: [],
    promptTypeFilter: "all",
    sortBy: "updatedAt",
    sortOrder: "desc",
    viewMode: "card",
    galleryImageSize: "medium",
    kanbanColumns: 3,
  });
}

function resetDatabaseMocks() {
  vi.clearAllMocks();
  vi.mocked(db.getAllPromptSummaries).mockResolvedValue([]);
  vi.mocked(db.listPromptRelations).mockResolvedValue([]);
  vi.mocked(db.listOutputFormatItems).mockResolvedValue([]);
  vi.mocked(db.getPromptById).mockResolvedValue(undefined);
  vi.mocked(db.createPrompt).mockResolvedValue(makePrompt("created"));
  vi.mocked(db.updatePrompt).mockResolvedValue(makePrompt("updated"));
  vi.mocked(db.deletePrompt).mockResolvedValue(undefined);
  vi.mocked(db.movePrompts).mockResolvedValue(undefined);
  vi.mocked(db.movePrompt).mockResolvedValue(undefined);
  vi.mocked(db.createPromptRelation).mockResolvedValue({} as never);
  vi.mocked(db.updatePromptRelation).mockResolvedValue(null);
  vi.mocked(db.deletePromptRelation).mockResolvedValue(false);
  vi.mocked(db.createOutputFormatItem).mockResolvedValue({} as never);
  vi.mocked(db.deleteOutputFormatItem).mockResolvedValue(false);
  vi.mocked(db.reorderOutputFormatItem).mockResolvedValue(undefined);
}

describe("prompt store read consistency", () => {
  beforeEach(() => {
    resetDatabaseMocks();
    resetStore();
  });

  it("refreshes external changes, clears detail cache, and removes missing selections", async () => {
    const oldPrompt = makePrompt("prompt-old", "Old title");
    usePromptStore.setState({
      prompts: [makePromptSummary("prompt-old", "Old title")],
      promptDetailCache: { "prompt-old": oldPrompt },
      selectedId: "prompt-old",
      selectedIds: ["prompt-old"],
      lastSelectedId: "prompt-old",
    });
    vi.mocked(db.getAllPromptSummaries).mockResolvedValue([
      makePromptSummary("prompt-new", "New title"),
    ]);

    await usePromptStore.getState().fetchPrompts();

    expect(usePromptStore.getState().prompts).toEqual([
      makePromptSummary("prompt-new", "New title"),
    ]);
    expect(usePromptStore.getState().promptDetailCache).toEqual({});
    expect(usePromptStore.getState().selectedId).toBeNull();
    expect(usePromptStore.getState().selectedIds).toEqual([]);
    expect(usePromptStore.getState().lastSelectedId).toBeNull();

    const externallyUpdated = makePrompt("prompt-old", "External title");
    vi.mocked(db.getPromptById).mockResolvedValue(externallyUpdated);
    await expect(
      usePromptStore.getState().getPromptDetail("prompt-old"),
    ).resolves.toEqual(externallyUpdated);
    expect(db.getPromptById).toHaveBeenCalledWith("prompt-old");
  });

  it("keeps the latest fetch result and loading state when an older fetch settles late", async () => {
    const first = deferred<PromptSummary[]>();
    const second = deferred<PromptSummary[]>();
    vi.mocked(db.getAllPromptSummaries)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const firstFetch = usePromptStore.getState().fetchPrompts();
    const secondFetch = usePromptStore.getState().fetchPrompts();
    expect(usePromptStore.getState().isLoading).toBe(true);

    second.resolve([makePromptSummary("latest", "Latest")]);
    await secondFetch;
    expect(
      usePromptStore.getState().prompts.map((prompt) => prompt.id),
    ).toEqual(["latest"]);
    expect(usePromptStore.getState().isLoading).toBe(false);

    first.resolve([makePromptSummary("stale", "Stale")]);
    await firstFetch;
    expect(
      usePromptStore.getState().prompts.map((prompt) => prompt.id),
    ).toEqual(["latest"]);
    expect(usePromptStore.getState().isLoading).toBe(false);
  });

  it("fences a late list fetch after a prompt mutation", async () => {
    const pendingList = deferred<PromptSummary[]>();
    const before = makePrompt("prompt-1", "Before");
    const updated = makePrompt("prompt-1", "Updated");
    usePromptStore.setState({
      prompts: [makePromptSummary("prompt-1", "Before")],
      promptDetailCache: { "prompt-1": before },
    });
    vi.mocked(db.getAllPromptSummaries).mockReturnValue(pendingList.promise);
    vi.mocked(db.updatePrompt).mockResolvedValue(updated);

    const fetch = usePromptStore.getState().fetchPrompts();
    await usePromptStore.getState().updatePrompt("prompt-1", {
      title: "Updated",
    });
    expect(usePromptStore.getState().prompts[0].title).toBe("Updated");
    expect(usePromptStore.getState().promptDetailCache["prompt-1"]).toEqual(
      updated,
    );

    pendingList.resolve([makePromptSummary("prompt-1", "Stale list")]);
    await fetch;
    expect(usePromptStore.getState().prompts[0].title).toBe("Updated");
    expect(usePromptStore.getState().isLoading).toBe(false);
  });

  it("keeps valid state when the latest fetch fails", async () => {
    const validSummary = makePromptSummary("prompt-1", "Valid");
    const validDetail = makePrompt("prompt-1", "Valid");
    usePromptStore.setState({
      prompts: [validSummary],
      promptDetailCache: { "prompt-1": validDetail },
      selectedId: "prompt-1",
      selectedIds: ["prompt-1"],
      lastSelectedId: "prompt-1",
    });
    vi.mocked(db.getAllPromptSummaries).mockRejectedValue(
      new Error("database unavailable"),
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(usePromptStore.getState().fetchPrompts()).rejects.toThrow("database unavailable");

    expect(usePromptStore.getState().prompts).toEqual([validSummary]);
    expect(usePromptStore.getState().promptDetailCache).toEqual({
      "prompt-1": validDetail,
    });
    expect(usePromptStore.getState().selectedId).toBe("prompt-1");
    expect(usePromptStore.getState().isLoading).toBe(false);
    errorSpy.mockRestore();
  });

  it("merges same-generation detail requests and fences a late response after update", async () => {
    const pendingDetail = deferred<Prompt | undefined>();
    const oldDetail = makePrompt("prompt-1", "Old");
    const updatedDetail = makePrompt("prompt-1", "Updated");
    usePromptStore.setState({
      prompts: [makePromptSummary("prompt-1", "Old")],
    });
    vi.mocked(db.getPromptById).mockReturnValue(pendingDetail.promise);
    vi.mocked(db.updatePrompt).mockResolvedValue(updatedDetail);

    const firstRequest = usePromptStore.getState().getPromptDetail("prompt-1");
    const secondRequest = usePromptStore.getState().getPromptDetail("prompt-1");
    expect(db.getPromptById).toHaveBeenCalledTimes(1);

    await usePromptStore.getState().updatePrompt("prompt-1", {
      title: "Updated",
    });
    expect(usePromptStore.getState().promptDetailCache["prompt-1"]).toEqual(
      updatedDetail,
    );

    pendingDetail.resolve(oldDetail);
    await expect(firstRequest).resolves.toEqual(updatedDetail);
    await expect(secondRequest).resolves.toEqual(updatedDetail);
    expect(usePromptStore.getState().promptDetailCache["prompt-1"]).toEqual(
      updatedDetail,
    );
  });

  it("updates hierarchy locally on movePrompt without clearing unrelated detail cache or refetching relations", async () => {
    const parentTarget = makePromptSummary("parent-b", "Parent B", {
      folderId: "folder-b",
      parentId: null,
      order: 0,
    });
    const movedNode = makePromptSummary("node-a", "Node A", {
      folderId: "folder-a",
      parentId: null,
      order: 1,
    });
    const descendantNode = makePromptSummary("child-a1", "Child A1", {
      folderId: "folder-a",
      parentId: "node-a",
      order: 0,
    });
    const siblingRoot = makePromptSummary("root-c", "Root C", {
      folderId: "folder-a",
      parentId: null,
      order: 2,
    });
    const untouchedPrompt = makePromptSummary("untouched-d", "Untouched D", {
      folderId: "folder-z",
      parentId: "other-parent",
      order: 0,
    });

    const movedDetail = makePrompt("node-a", "Node A", {
      folderId: "folder-a",
      parentId: null,
      order: 1,
    });
    const descendantDetail = makePrompt("child-a1", "Child A1", {
      folderId: "folder-a",
      parentId: "node-a",
      order: 0,
    });
    const siblingDetail = makePrompt("root-c", "Root C", {
      folderId: "folder-a",
      parentId: null,
      order: 2,
    });
    const untouchedDetail = makePrompt("untouched-d", "Untouched D", {
      folderId: "folder-z",
      parentId: "other-parent",
      order: 0,
    });

    usePromptStore.setState({
      prompts: [
        parentTarget,
        movedNode,
        descendantNode,
        siblingRoot,
        untouchedPrompt,
      ],
      promptDetailCache: {
        "node-a": movedDetail,
        "child-a1": descendantDetail,
        "root-c": siblingDetail,
        "untouched-d": untouchedDetail,
      },
    });

    const pendingUntouchedFetch = deferred<Prompt | undefined>();
    const pendingListFetch = deferred<PromptSummary[]>();
    vi.mocked(db.getAllPromptSummaries).mockReturnValueOnce(
      pendingListFetch.promise,
    );
    vi.mocked(db.getPromptById).mockReturnValueOnce(
      pendingUntouchedFetch.promise,
    );

    const lateListFetch = usePromptStore.getState().fetchPrompts();
    const inFlightParentDetail = usePromptStore
      .getState()
      .getPromptDetail("parent-b");

    await usePromptStore.getState().movePrompt("node-a", "parent-b", 0);

    expect(db.movePrompt).toHaveBeenCalledWith("node-a", "parent-b", 0);
    // 除测试提前手动发起的 lateListFetch 外，movePrompt 本身不应重拉摘要、关联或输出格式。
    expect(db.getAllPromptSummaries).toHaveBeenCalledTimes(1);
    expect(db.listPromptRelations).toHaveBeenCalledTimes(1);
    expect(db.listOutputFormatItems).toHaveBeenCalledTimes(1);

    const stateAfterMove = usePromptStore.getState();
    const movedSummary = stateAfterMove.prompts.find((p) => p.id === "node-a");
    const childSummary = stateAfterMove.prompts.find((p) => p.id === "child-a1");
    const rootCSummary = stateAfterMove.prompts.find((p) => p.id === "root-c");

    expect(movedSummary?.parentId).toBe("parent-b");
    expect(movedSummary?.folderId).toBe("folder-b");
    expect(movedSummary?.order).toBe(0);
    expect(childSummary?.folderId).toBe("folder-b");
    expect(rootCSummary?.order).toBe(1);

    expect(stateAfterMove.promptDetailCache["node-a"]).toBeUndefined();
    expect(stateAfterMove.promptDetailCache["child-a1"]).toBeUndefined();
    expect(stateAfterMove.promptDetailCache["untouched-d"]).toBe(untouchedDetail);
    expect(stateAfterMove.promptDetailCache["root-c"]?.order).toBe(1);

    // 迟到的旧列表拉取被代际围栏丢弃，不能覆盖已移动的层级；未改节点的在途详情仍可正常落盘。
    const parentDetailResult = makePrompt("parent-b", "Parent B", {
      folderId: "folder-b",
    });
    pendingUntouchedFetch.resolve(parentDetailResult);
    await expect(inFlightParentDetail).resolves.toEqual(parentDetailResult);
    expect(usePromptStore.getState().promptDetailCache["parent-b"]).toEqual(
      parentDetailResult,
    );

    pendingListFetch.resolve([makePromptSummary("stale", "Stale")]);
    await lateListFetch;
    expect(
      usePromptStore.getState().prompts.find((p) => p.id === "node-a")?.parentId,
    ).toBe("parent-b");
  });

  it("falls back to summary-only refresh when movePrompt target is absent locally while keeping unrelated detail cache", async () => {
    const untouchedDetail = makePrompt("untouched-1", "Untouched 1");
    usePromptStore.setState({
      prompts: [makePromptSummary("untouched-1", "Untouched 1")],
      promptDetailCache: {
        "untouched-1": untouchedDetail,
      },
    });
    vi.mocked(db.getAllPromptSummaries).mockResolvedValueOnce([
      makePromptSummary("untouched-1", "Untouched 1"),
      makePromptSummary("missing-node", "Missing Node", {
        parentId: null,
        order: 0,
      }),
    ]);

    await usePromptStore.getState().movePrompt("missing-node", null, 0);

    expect(db.getAllPromptSummaries).toHaveBeenCalledTimes(1);
    expect(db.listPromptRelations).not.toHaveBeenCalled();
    expect(db.listOutputFormatItems).not.toHaveBeenCalled();
    expect(usePromptStore.getState().promptDetailCache["untouched-1"]).toBe(
      untouchedDetail,
    );
  });

  it("fences in-flight sibling detail reads during movePrompt so stale sort_order cannot pollute cache", async () => {
    const movedNode = makePromptSummary("node-a", "Node A", {
      parentId: null,
      order: 0,
    });
    const siblingB = makePromptSummary("sibling-b", "Sibling B", {
      parentId: null,
      order: 1,
    });
    const untouchedNode = makePromptSummary("untouched-x", "Untouched X", {
      parentId: "other-parent",
      order: 0,
    });
    const untouchedDetail = makePrompt("untouched-x", "Untouched X", {
      parentId: "other-parent",
      order: 0,
    });

    usePromptStore.setState({
      prompts: [movedNode, siblingB, untouchedNode],
      promptDetailCache: {
        "untouched-x": untouchedDetail,
      },
    });

    const pendingSiblingDetail = deferred<Prompt | undefined>();
    vi.mocked(db.getPromptById).mockReturnValueOnce(
      pendingSiblingDetail.promise,
    );

    const inFlightSibling = usePromptStore
      .getState()
      .getPromptDetail("sibling-b");

    await usePromptStore.getState().movePrompt("node-a", null, 1);

    pendingSiblingDetail.resolve(
      makePrompt("sibling-b", "Sibling B", {
        parentId: null,
        order: 1,
      }),
    );
    await expect(inFlightSibling).resolves.toBeNull();

    expect(usePromptStore.getState().promptDetailCache["sibling-b"]).toBeUndefined();
    expect(usePromptStore.getState().promptDetailCache["untouched-x"]).toBe(
      untouchedDetail,
    );
  });

  it("clears isLoading when movePrompt summary fallback supersedes an in-flight fetchPrompts on both success and failure", async () => {
    const pendingListFirst = deferred<PromptSummary[]>();
    const pendingListSecond = deferred<PromptSummary[]>();
    vi.mocked(db.getAllPromptSummaries)
      .mockReturnValueOnce(pendingListFirst.promise)
      .mockResolvedValueOnce([
        makePromptSummary("remote-node", "Remote Node", {
          parentId: null,
          order: 0,
        }),
      ])
      .mockReturnValueOnce(pendingListSecond.promise)
      .mockRejectedValueOnce(new Error("fallback summary failed"));

    const firstFetch = usePromptStore.getState().fetchPrompts();
    expect(usePromptStore.getState().isLoading).toBe(true);

    await usePromptStore.getState().movePrompt("remote-node", null, 0);
    expect(usePromptStore.getState().isLoading).toBe(false);

    pendingListFirst.resolve([]);
    await firstFetch;
    expect(usePromptStore.getState().isLoading).toBe(false);

    const secondFetch = usePromptStore.getState().fetchPrompts();
    expect(usePromptStore.getState().isLoading).toBe(true);

    await expect(
      usePromptStore.getState().movePrompt("absent-node", null, 0),
    ).rejects.toThrow("fallback summary failed");
    expect(usePromptStore.getState().isLoading).toBe(false);

    pendingListSecond.resolve([]);
    await secondFetch;
    expect(usePromptStore.getState().isLoading).toBe(false);
  });

  it("does not write a late detail response after delete", async () => {
    const pendingDetail = deferred<Prompt | undefined>();
    const oldDetail = makePrompt("prompt-delete", "To delete");
    usePromptStore.setState({
      prompts: [makePromptSummary("prompt-delete", "To delete")],
    });
    vi.mocked(db.getPromptById).mockReturnValue(pendingDetail.promise);

    const detailRequest = usePromptStore
      .getState()
      .getPromptDetail("prompt-delete");
    await usePromptStore.getState().deletePrompt("prompt-delete");
    expect(usePromptStore.getState().prompts).toEqual([]);
    expect(usePromptStore.getState().promptDetailCache).toEqual({});

    pendingDetail.resolve(oldDetail);
    await expect(detailRequest).resolves.toBeNull();
    expect(usePromptStore.getState().promptDetailCache).toEqual({});
  });

  it("fences an invalidated request when a replacement request completes first", async () => {
    const firstDetail = deferred<Prompt | undefined>();
    const replacementDetail = deferred<Prompt | undefined>();
    const updateResult = deferred<Prompt>();
    const oldDetail = makePrompt("prompt-aba", "Old");
    const replacement = makePrompt("prompt-aba", "Replacement");
    const updated = makePrompt("prompt-aba", "Updated");
    usePromptStore.setState({
      prompts: [makePromptSummary("prompt-aba", "Old")],
    });
    vi.mocked(db.getPromptById)
      .mockReturnValueOnce(firstDetail.promise)
      .mockReturnValueOnce(replacementDetail.promise);
    vi.mocked(db.updatePrompt).mockReturnValue(updateResult.promise);

    const firstRequest = usePromptStore
      .getState()
      .getPromptDetail("prompt-aba");
    const update = usePromptStore.getState().updatePrompt("prompt-aba", {
      title: "Updated",
    });
    const replacementRequest = usePromptStore
      .getState()
      .getPromptDetail("prompt-aba");

    replacementDetail.resolve(replacement);
    await expect(replacementRequest).resolves.toEqual(replacement);

    updateResult.resolve(updated);
    await update;
    expect(usePromptStore.getState().promptDetailCache["prompt-aba"]).toEqual(
      updated,
    );

    firstDetail.resolve(oldDetail);
    await expect(firstRequest).resolves.toEqual(updated);
    expect(usePromptStore.getState().promptDetailCache["prompt-aba"]).toEqual(
      updated,
    );
  });

  it("bounds the detail cache to 100 entries", async () => {
    vi.mocked(db.getPromptById).mockImplementation((id: string) =>
      Promise.resolve(makePrompt(id)),
    );

    for (let index = 0; index <= 100; index += 1) {
      await usePromptStore.getState().getPromptDetail(`prompt-${index}`);
    }

    const cache = usePromptStore.getState().promptDetailCache;
    expect(Object.keys(cache)).toHaveLength(100);
    expect(cache["prompt-0"]).toBeUndefined();
    expect(cache["prompt-100"]).toEqual(makePrompt("prompt-100"));
  });

  it("limits distinct in-flight detail requests before calling the database", async () => {
    const ids = Array.from(
      { length: 100 },
      (_, index) => `prompt-in-flight-${index}`,
    );
    const pendingDetails = ids.map(() => deferred<Prompt | undefined>());
    vi.mocked(db.getPromptById).mockImplementation((id: string) => {
      const index = ids.indexOf(id);
      return pendingDetails[index].promise;
    });

    const pendingRequests = ids.map((id) =>
      usePromptStore.getState().getPromptDetail(id),
    );
    expect(db.getPromptById).toHaveBeenCalledTimes(100);

    await expect(
      usePromptStore.getState().getPromptDetail("prompt-in-flight-overflow"),
    ).rejects.toThrow("maximum 100");
    expect(db.getPromptById).toHaveBeenCalledTimes(100);

    pendingDetails.forEach((detail, index) => {
      detail.resolve(makePrompt(ids[index]));
    });
    await Promise.all(pendingRequests);
  });

  it("also bounds superseded requests for the same id", async () => {
    const pending = deferred<Prompt | undefined>();
    vi.mocked(db.getPromptById).mockReturnValue(pending.promise);
    const requests: Array<Promise<Prompt | null>> = [];
    for (let index = 0; index < 100; index += 1) {
      await usePromptStore.getState().fetchPrompts();
      requests.push(usePromptStore.getState().getPromptDetail("repeated-id"));
    }
    await usePromptStore.getState().fetchPrompts();
    await expect(
      usePromptStore.getState().getPromptDetail("repeated-id"),
    ).rejects.toThrow("maximum 100");
    expect(db.getPromptById).toHaveBeenCalledTimes(100);
    pending.resolve(makePrompt("repeated-id"));
    await Promise.all(requests);
  });
});
