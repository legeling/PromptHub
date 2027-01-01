import { createRef } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prompt } from "@prompthub/shared/types";

import { PromptDetailHeader } from "../../../src/renderer/components/layout/PromptDetailHeader";
import { PromptDetailFields } from "../../../src/renderer/components/layout/PromptDetailFields";
import { PromptWorkspaceDetailProvider } from "../../../src/renderer/components/layout/PromptWorkspaceDetailContext";
import type { PromptWorkspaceDetailPaneProps } from "../../../src/renderer/components/layout/prompt-workspace-detail-types";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { renderWithI18n } from "../../helpers/i18n";

const basePrompt: Prompt = {
  id: "detail-prompt-1",
  title: "System Prompt Copy Test",
  description: "Verify system prompt quick copy in workspace detail view",
  promptType: "text",
  systemPrompt: "你是严谨的代码审查专家。",
  systemPromptEn: "You are a rigorous code reviewer.",
  userPrompt: "请审查这段变更",
  userPromptEn: "Please review this diff",
  variables: [],
  tags: ["review"],
  folderId: null,
  isFavorite: false,
  isPinned: false,
  version: 1,
  currentVersion: 1,
  usageCount: 0,
  createdAt: "2026-12-12T00:00:00.000Z",
  updatedAt: "2026-12-12T00:00:00.000Z",
};

function createDetailContextValue(
  overrides: Partial<PromptWorkspaceDetailPaneProps> = {},
): PromptWorkspaceDetailPaneProps {
  const selectedPrompt = overrides.selectedPrompt ?? basePrompt;
  return {
    aiResponse: null,
    aiResponseModelLabel: "",
    aiThinking: null,
    cancelDetailInlineEdit: vi.fn(),
    canSaveDetailInlineEdit: true,
    hasDetailInlineContent: true,
    childPrompts: [],
    copied: false,
    copyNeedsInput: false,
    detailDescriptionInputRef: createRef<HTMLInputElement>(),
    detailInlineDraft: {
      title: selectedPrompt.title,
      description: selectedPrompt.description ?? "",
      systemPrompt: selectedPrompt.systemPrompt ?? "",
      userPrompt: selectedPrompt.userPrompt,
    },
    detailSystemPromptTextareaRef: createRef<HTMLTextAreaElement>(),
    detailTitleInputRef: createRef<HTMLInputElement>(),
    detailUserPromptTextareaRef: createRef<HTMLTextAreaElement>(),
    filterTags: [],
    folderOptions: [],
    handleAiTest: vi.fn(),
    handleCopyPrompt: vi.fn().mockResolvedValue(undefined),
    handleDeletePrompt: vi.fn(),
    handleDetailInlineEditKeyDown: vi.fn(),
    handleDetailRemoveTag: vi.fn().mockResolvedValue(undefined),
    handleDetailTagDragLeave: vi.fn(),
    handleDetailTagDragOver: vi.fn(),
    handleDetailTagDrop: vi.fn(),
    handleMovePrompt: vi.fn().mockResolvedValue(undefined),
    handleSharePrompt: vi.fn().mockResolvedValue(undefined),
    handleTagFilterClick: vi.fn(),
    handleVersionHistory: vi.fn(),
    highlightTerms: [],
    isAiResponseImage: false,
    isDetailInlineEditing: false,
    isDetailInlineSaving: false,
    isDetailOutputFormatOpen: false,
    isDetailRelationshipsOpen: false,
    isTagDropActive: false,
    isTestingAI: false,
    onCreateRelation: vi.fn(),
    onDeleteRelation: vi.fn(),
    onDetachPrompt: vi.fn().mockResolvedValue(undefined),
    onRevealPrompt: vi.fn().mockReturnValue(true),
    openDetailInlineEdit: vi.fn(),
    outputFormatCount: 0,
    parentPrompt: null,
    relations: [],
    relationshipCount: 0,
    renderMarkdownEnabled: false,
    toggleRenderMarkdown: vi.fn(),
    saveDetailInlineEdit: vi.fn().mockResolvedValue(undefined),
    selectedPrompt,
    setDetailInlineDraft: vi.fn(),
    setEditingPrompt: vi.fn(),
    setIsDetailOutputFormatOpen: vi.fn(),
    setIsDetailRelationshipsOpen: vi.fn(),
    setIsVariableModalOpen: vi.fn(),
    setPreviewImage: vi.fn(),
    setQuickRewritePrompt: vi.fn(),
    setShowEnglish: vi.fn(),
    shared: false,
    showEnglish: false,
    triggerCopied: vi.fn(),
    uiLangTag: "ZH",
    ...overrides,
  };
}

function installClipboardMock(
  writeText: ReturnType<typeof vi.fn>,
): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
}

describe("PromptDetailHeader search results", () => {
  it("keeps every highlighted fragment in a single title item beside the icon", async () => {
    const selectedPrompt = {
      ...basePrompt,
      title: "Hello Cafe\u0301 and CAFÉ World",
      description: "Try Cafe\u0301 here",
    };
    const detail = createDetailContextValue({
      selectedPrompt,
      highlightTerms: ["café"],
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptWorkspaceDetailProvider value={detail}>
          <PromptDetailHeader />
        </PromptWorkspaceDetailProvider>
      </ToastProvider>,
      {
        language: "en",
        settleAsyncEffects: true,
      },
    );

    const heading = await screen.findByRole("heading", { level: 2 });
    expect(heading.childNodes).toHaveLength(2);
    expect(heading.firstElementChild?.tagName).toBe("svg");
    const title = heading.querySelector(":scope > span");
    expect(title).not.toHaveClass("flex");
    expect(title).not.toHaveClass("inline-flex");
    expect(title?.textContent).toBe(selectedPrompt.title);
    expect(
      Array.from(
        heading.querySelectorAll(":scope > span > span"),
        (hit) => hit.textContent,
      ),
    ).toEqual(["Cafe\u0301", "CAFÉ"]);

    const description = screen.getByRole("button", {
      name: selectedPrompt.description,
    });
    expect(description.querySelector("span")?.textContent).toBe("Cafe\u0301");
    fireEvent.doubleClick(heading);
    expect(detail.openDetailInlineEdit).toHaveBeenCalledWith("title");
  });
});

describe("PromptDetailFields system prompt quick copy", () => {
  beforeEach(() => {
    useSettingsStore.setState({ showCopyNotification: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("copies localized system prompt, shows copied state and toast, and does not enter inline edit", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    installClipboardMock(writeText);
    const openDetailInlineEdit = vi.fn();
    const context = createDetailContextValue({ openDetailInlineEdit });

    await renderWithI18n(
      <ToastProvider>
        <PromptWorkspaceDetailProvider value={context}>
          <PromptDetailFields />
        </PromptWorkspaceDetailProvider>
      </ToastProvider>,
      { language: "zh" },
    );

    const copyButton = screen.getByRole("button", { name: "复制系统提示词" });
    fireEvent.doubleClick(copyButton);
    expect(openDetailInlineEdit).not.toHaveBeenCalled();

    fireEvent.click(copyButton);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("你是严谨的代码审查专家。");
    });
    expect(
      await screen.findByRole("button", { name: "已复制" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("已复制到剪贴板")).toBeInTheDocument();
    expect(openDetailInlineEdit).not.toHaveBeenCalled();
  });

  it("copies the English system prompt when showEnglish is enabled and resets copied state on language change", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    installClipboardMock(writeText);
    const englishContext = createDetailContextValue({ showEnglish: true });

    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <PromptWorkspaceDetailProvider value={englishContext}>
          <PromptDetailFields />
        </PromptWorkspaceDetailProvider>
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: "复制系统提示词" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "You are a rigorous code reviewer.",
      );
    });
    expect(
      await screen.findByRole("button", { name: "已复制" }),
    ).toBeInTheDocument();

    const localizedContext = createDetailContextValue({ showEnglish: false });
    await act(async () => {
      rerender(
        <ToastProvider>
          <PromptWorkspaceDetailProvider value={localizedContext}>
            <PromptDetailFields />
          </PromptWorkspaceDetailProvider>
        </ToastProvider>,
      );
    });

    expect(
      screen.getByRole("button", { name: "复制系统提示词" }),
    ).toBeInTheDocument();
  });

  it("hides system prompt copy button when content is empty or whitespace only", async () => {
    const emptyPrompt: Prompt = {
      ...basePrompt,
      systemPrompt: "",
      systemPromptEn: "",
    };
    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <PromptWorkspaceDetailProvider
          value={createDetailContextValue({ selectedPrompt: emptyPrompt })}
        >
          <PromptDetailFields />
        </PromptWorkspaceDetailProvider>
      </ToastProvider>,
      { language: "en" },
    );

    expect(
      screen.queryByRole("button", { name: "Copy System Prompt" }),
    ).not.toBeInTheDocument();

    const whitespacePrompt: Prompt = {
      ...basePrompt,
      systemPrompt: "   \n  ",
      systemPromptEn: "",
    };
    await act(async () => {
      rerender(
        <ToastProvider>
          <PromptWorkspaceDetailProvider
            value={createDetailContextValue({
              selectedPrompt: whitespacePrompt,
            })}
          >
            <PromptDetailFields />
          </PromptWorkspaceDetailProvider>
        </ToastProvider>,
      );
    });

    expect(
      screen.queryByRole("button", { name: "Copy System Prompt" }),
    ).not.toBeInTheDocument();

    const missingEnglishPrompt: Prompt = {
      ...basePrompt,
      systemPrompt: "有中文系统提示词",
      systemPromptEn: "",
    };
    await act(async () => {
      rerender(
        <ToastProvider>
          <PromptWorkspaceDetailProvider
            value={createDetailContextValue({
              selectedPrompt: missingEnglishPrompt,
              showEnglish: true,
              isDetailInlineEditing: true,
            })}
          >
            <PromptDetailFields />
          </PromptWorkspaceDetailProvider>
        </ToastProvider>,
      );
    });

    expect(
      screen.queryByRole("button", { name: "Copy System Prompt" }),
    ).not.toBeInTheDocument();
  });

  it("disables copy button while inline editing and shows error toast when clipboard fails", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard denied"));
    installClipboardMock(writeText);
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <PromptWorkspaceDetailProvider
          value={createDetailContextValue({ isDetailInlineEditing: true })}
        >
          <PromptDetailFields />
        </PromptWorkspaceDetailProvider>
      </ToastProvider>,
      { language: "en" },
    );

    const disabledButton = screen.getByRole("button", {
      name: "Copy System Prompt",
    });
    expect(disabledButton).toBeDisabled();

    await act(async () => {
      rerender(
        <ToastProvider>
          <PromptWorkspaceDetailProvider
            value={createDetailContextValue({ isDetailInlineEditing: false })}
          >
            <PromptDetailFields />
          </PromptWorkspaceDetailProvider>
        </ToastProvider>,
      );
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Copy System Prompt" }),
    );

    expect(await screen.findByText("Copy failed")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy System Prompt" }),
    ).toBeInTheDocument();
    expect(consoleErrorSpy).toHaveBeenCalled();
  });
});
