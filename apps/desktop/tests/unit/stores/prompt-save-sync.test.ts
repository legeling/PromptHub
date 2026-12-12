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
