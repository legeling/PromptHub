import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Prompt, PromptSummary } from "@prompthub/shared/types";
import { renderWithI18n } from "../../helpers/i18n";

const SUMMARY_PROMPT: PromptSummary = {
  id: "prompt-summary-1",
  title: "Summary Only Entry",
  description: "Loaded from list projection",
  promptType: "text",
  tags: ["web"],
  folderId: null,
  parentId: null,
  order: 0,
  images: [],
  videos: [],
  isFavorite: false,
  isPinned: false,
  usageCount: 2,
  source: null,
  version: 3,
  currentVersion: 3,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};

const FULL_PROMPT: Prompt = {
  ...SUMMARY_PROMPT,
  systemPrompt: "Loaded system instruction",
  userPrompt: "Loaded full user prompt {{target}}",
  variables: [
    {
      name: "target",
      type: "text",
      required: true,
    },
  ],
  notes: "Hydrated notes",
};

const { getPromptDetailMock, setEditingPromptMock } = vi.hoisted(() => ({
  getPromptDetailMock: vi.fn<(id: string) => Promise<Prompt | null>>(),
  setEditingPromptMock: vi.fn<(prompt: Prompt | null) => void>(),
}));

vi.mock("../../../src/renderer/components/layout/PromptWorkspaceContext", () => ({
  usePromptWorkspaceContext: () => ({
    stores: {
      promptData: {
        viewMode: "list",
        prompts: [SUMMARY_PROMPT],
        relations: [],
        selectedId: null,
      },
      promptActions: {
        selectPrompt: vi.fn(),
        toggleFavorite: vi.fn(),
        getPromptDetail: getPromptDetailMock,
      },
      folderData: {
        folders: [],
        unlockedFolderIds: new Set<string>(),
      },
      preferences: {
        showHiddenFoldersInAll: false,
      },
    },
    derived: {
      sortedPrompts: [SUMMARY_PROMPT],
      visiblePrompts: [SUMMARY_PROMPT],
      highlightTerms: [],
    },
    actions: {
      handleCopyPrompt: vi.fn(),
      handleDeletePrompt: vi.fn(),
      handleAiTestFromTable: vi.fn(),
      handleVersionHistory: vi.fn(),
      handleViewDetail: vi.fn(),
      handleContextMenu: vi.fn(),
      handleBatchFavorite: vi.fn(),
      handleBatchMove: vi.fn(),
      handleBatchDelete: vi.fn(),
      openQuickTagForIds: vi.fn(),
      handleMovePromptInTree: vi.fn(),
    },
    state: {
      dialogs: {
        setEditingPrompt: setEditingPromptMock,
        setDetailPrompt: vi.fn(),
        setIsDetailModalOpen: vi.fn(),
      },
      ai: {
        aiResponseCache: {},
      },
      detail: {
        collapsedPromptIds: new Set<string>(),
        setCollapsedPromptIds: vi.fn(),
      },
    },
  }),
}));

vi.mock("../../../src/renderer/components/prompt/PromptViewContainers", () => ({
  PromptViewContainers: ({
    cardActions,
    sortedPrompts,
  }: {
    cardActions: { onEdit: (prompt: PromptSummary) => void };
    sortedPrompts: PromptSummary[];
  }) => (
    <button
      type="button"
      onClick={() => cardActions.onEdit(sortedPrompts[0])}
    >
      Trigger Edit
    </button>
  ),
}));

import { PromptWorkspaceViewRoutes } from "../../../src/renderer/components/layout/PromptWorkspaceViewRoutes";

describe("PromptWorkspaceViewRoutes edit hydration", () => {
  it("hydrates PromptSummary via getPromptDetail before opening EditPromptModal", async () => {
    getPromptDetailMock.mockReset();
    setEditingPromptMock.mockReset();
    getPromptDetailMock.mockResolvedValue(FULL_PROMPT);

    await renderWithI18n(<PromptWorkspaceViewRoutes />);
    fireEvent.click(screen.getByRole("button", { name: "Trigger Edit" }));

    await waitFor(() => {
      expect(getPromptDetailMock).toHaveBeenCalledWith(SUMMARY_PROMPT.id);
      expect(setEditingPromptMock).toHaveBeenCalledWith(FULL_PROMPT);
    });
    expect(setEditingPromptMock.mock.calls[0]?.[0]?.userPrompt).toBe(
      FULL_PROMPT.userPrompt,
    );
  });
});
