import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prompt } from "@prompthub/shared/types";

vi.mock("../../../src/renderer/services/webdav-save-sync", () => ({
  scheduleAllSaveSync: vi.fn(),
}));

vi.mock("../../../src/renderer/services/database", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../src/renderer/services/database")
    >();
  return {
    ...actual,
    createPrompt: vi.fn(),
    updatePrompt: vi.fn(),
    incrementPromptUsage: vi.fn(),
    movePrompts: vi.fn(),
    deletePrompt: vi.fn(),
    getAllPrompts: vi.fn().mockResolvedValue([]),
    getAllPromptSummaries: vi.fn().mockResolvedValue([]),
  };
});

import { scheduleAllSaveSync } from "../../../src/renderer/services/webdav-save-sync";
import * as db from "../../../src/renderer/services/database";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";

interface DeferredPromise<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

/**
 * 创建可手动控制决议时机的 Promise，用于确定性复现异步响应逆序或迟到竞态。
 *
 * @returns 包含 promise 与 resolve 触发器的延迟对象
 * @throws {Error} 构造器未初始化 resolve 回调时抛出异常
 */
function createDeferred<T>(): DeferredPromise<T> {
  let resolveFn: ((value: T) => void) | null = null;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });

  if (!resolveFn) {
    throw new Error("Deferred promise resolver was not initialized");
  }

  return {
    promise,
    resolve: resolveFn,
  };
}

const prompt: Prompt = {
  id: "prompt-1",
  title: "Prompt",
  description: "",
  promptType: "text",
  systemPrompt: "",
  userPrompt: "Hello",
  variables: [],
  tags: [],
  isFavorite: false,
  isPinned: false,
  usageCount: 0,
  currentVersion: 1,
  version: 1,
  createdAt: "2026-05-11T00:00:00.000Z",
  updatedAt: "2026-05-11T00:00:00.000Z",
};

describe("prompt store save-sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePromptStore.setState({
      prompts: [],
      promptDetailCache: {},
      selectedId: null,
      selectedIds: [],
      lastSelectedId: null,
      selectionRevision: 0,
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
  });

  it("schedules save-sync for prompt creation", async () => {
    vi.mocked(db.createPrompt).mockResolvedValue({
      ...prompt,
      title: "New Prompt",
    });

    await usePromptStore.getState().createPrompt({
      title: "New Prompt",
      promptType: "text",
      userPrompt: "Hello",
      variables: [],
      tags: [],
    });

    expect(scheduleAllSaveSync).toHaveBeenCalledWith("prompt:create");
  });

  it("increments usage count via dedicated incrementPromptUsage without touching updatedAt or scheduling save-sync", async () => {
    usePromptStore.setState({
      prompts: [db.promptToSummary(prompt)],
      promptDetailCache: {
        [prompt.id]: prompt,
      },
    });
    vi.mocked(db.incrementPromptUsage).mockResolvedValue({
      ...prompt,
      usageCount: 1,
    });

    await usePromptStore.getState().incrementUsageCount("prompt-1");

    expect(db.incrementPromptUsage).toHaveBeenCalledWith("prompt-1");
    expect(db.updatePrompt).not.toHaveBeenCalled();
    expect(scheduleAllSaveSync).not.toHaveBeenCalled();
    expect(usePromptStore.getState().prompts[0]).toMatchObject({
      id: "prompt-1",
      usageCount: 1,
      updatedAt: prompt.updatedAt,
    });
    expect(usePromptStore.getState().promptDetailCache["prompt-1"]).toMatchObject(
      {
        id: "prompt-1",
        usageCount: 1,
        updatedAt: prompt.updatedAt,
      },
    );
  });

  it("keeps usageCount monotonic in both list and detail cache when incrementUsageCount responses arrive out of order", async () => {
    const initialPrompt: Prompt = {
      ...prompt,
      usageCount: 1,
    };
    usePromptStore.setState({
      prompts: [db.promptToSummary(initialPrompt)],
      promptDetailCache: {
        [initialPrompt.id]: initialPrompt,
      },
    });

    const slowerResponse = createDeferred<Prompt>();
    const fasterResponse = createDeferred<Prompt>();
    vi.mocked(db.incrementPromptUsage)
      .mockReturnValueOnce(slowerResponse.promise)
      .mockReturnValueOnce(fasterResponse.promise);

    const firstCall = usePromptStore.getState().incrementUsageCount("prompt-1");
    const secondCall = usePromptStore.getState().incrementUsageCount("prompt-1");

    fasterResponse.resolve({
      ...initialPrompt,
      usageCount: 3,
    });
    await secondCall;

    expect(usePromptStore.getState().prompts[0]?.usageCount).toBe(3);
    expect(
      usePromptStore.getState().promptDetailCache["prompt-1"]?.usageCount,
    ).toBe(3);

    slowerResponse.resolve({
      ...initialPrompt,
      usageCount: 2,
    });
    await firstCall;

    expect(usePromptStore.getState().prompts[0]).toMatchObject({
      id: "prompt-1",
      title: initialPrompt.title,
      usageCount: 3,
      updatedAt: initialPrompt.updatedAt,
    });
    expect(usePromptStore.getState().promptDetailCache["prompt-1"]).toMatchObject(
      {
        id: "prompt-1",
        title: initialPrompt.title,
        userPrompt: initialPrompt.userPrompt,
        systemPrompt: initialPrompt.systemPrompt,
        usageCount: 3,
        updatedAt: initialPrompt.updatedAt,
      },
    );
  });

  it("preserves edited content and updatedAt while monotonically merging usageCount when a stale usage response arrives after updatePrompt", async () => {
    const baselinePrompt: Prompt = {
      ...prompt,
      title: "baseline",
      systemPrompt: "sys-v1",
      userPrompt: "original",
      usageCount: 1,
      updatedAt: "2026-05-11T00:00:00.000Z",
    };
    const editedPrompt: Prompt = {
      ...baselinePrompt,
      title: "edited",
      systemPrompt: "sys-v2",
      userPrompt: "changed body",
      usageCount: 1,
      updatedAt: "2026-05-12T00:00:00.000Z",
    };

    usePromptStore.setState({
      prompts: [db.promptToSummary(baselinePrompt)],
      promptDetailCache: {
        [baselinePrompt.id]: baselinePrompt,
      },
    });

    const delayedUsage = createDeferred<Prompt>();
    vi.mocked(db.incrementPromptUsage).mockReturnValueOnce(delayedUsage.promise);
    vi.mocked(db.updatePrompt).mockResolvedValueOnce(editedPrompt);

    const usageCall = usePromptStore.getState().incrementUsageCount("prompt-1");

    await usePromptStore.getState().updatePrompt("prompt-1", {
      title: "edited",
      systemPrompt: "sys-v2",
      userPrompt: "changed body",
    });

    // 迟到的计数响应携带编辑前的旧字段快照，仅允许单调合并 usageCount
    delayedUsage.resolve({
      ...baselinePrompt,
      usageCount: 2,
    });
    await usageCall;

    expect(usePromptStore.getState().prompts[0]).toMatchObject({
      id: "prompt-1",
      title: "edited",
      usageCount: 2,
      updatedAt: editedPrompt.updatedAt,
    });
    expect(usePromptStore.getState().promptDetailCache["prompt-1"]).toMatchObject(
      {
        id: "prompt-1",
        title: "edited",
        systemPrompt: "sys-v2",
        userPrompt: "changed body",
        usageCount: 2,
        updatedAt: editedPrompt.updatedAt,
      },
    );
  });

  it("does not hydrate promptDetailCache when incrementUsageCount completes for an uncached prompt", async () => {
    usePromptStore.setState({
      prompts: [db.promptToSummary(prompt)],
      promptDetailCache: {},
    });
    vi.mocked(db.incrementPromptUsage).mockResolvedValueOnce({
      ...prompt,
      usageCount: 2,
    });

    await usePromptStore.getState().incrementUsageCount("prompt-1");

    expect(usePromptStore.getState().prompts[0]?.usageCount).toBe(2);
    expect(usePromptStore.getState().promptDetailCache["prompt-1"]).toBeUndefined();
  });

  it("keeps lastSelectedId when the current selection is cleared", () => {
    usePromptStore.getState().selectPrompt("prompt-1");
    usePromptStore.getState().selectPrompt(null);

    expect(usePromptStore.getState().selectedId).toBeNull();
    expect(usePromptStore.getState().selectedIds).toEqual([]);
    expect(usePromptStore.getState().lastSelectedId).toBe("prompt-1");
  });

  it("bumps selectionRevision for every explicit single selection and leaves multi-select unchanged", () => {
    const before = usePromptStore.getState().selectionRevision;
    usePromptStore.getState().selectPrompt("prompt-1");
    const first = usePromptStore.getState().selectionRevision;
    expect(first).toBe(before + 1);
    // repeat click on the already selected prompt still counts as an interaction
    usePromptStore.getState().selectPrompt("prompt-1");
    expect(usePromptStore.getState().selectionRevision).toBe(first + 1);
    usePromptStore.getState().setSelectedIds(["prompt-1", "prompt-2"]);
    expect(usePromptStore.getState().selectionRevision).toBe(first + 1);
    usePromptStore.getState().setSelectedIds(["prompt-2"]);
    expect(usePromptStore.getState().selectionRevision).toBe(first + 2);
    usePromptStore.getState().selectPrompt(null);
    expect(usePromptStore.getState().selectionRevision).toBe(first + 2);
  });

  it("updates lastSelectedId only for single explicit selections", () => {
    usePromptStore.getState().selectPrompt("prompt-1");
    usePromptStore.getState().setSelectedIds(["prompt-1", "prompt-2"]);

    expect(usePromptStore.getState().selectedId).toBe("prompt-1");
    expect(usePromptStore.getState().lastSelectedId).toBe("prompt-1");

    usePromptStore.getState().setSelectedIds(["prompt-2"]);

    expect(usePromptStore.getState().selectedId).toBe("prompt-2");
    expect(usePromptStore.getState().lastSelectedId).toBe("prompt-2");
  });
});
