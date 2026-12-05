import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MainContent } from "../../../src/renderer/components/layout/MainContent";
import { promptToSummary } from "@prompthub/shared/utils/prompt-summary";
import type { Prompt } from "@prompthub/shared/types";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const promptStoreMock = vi.fn();
const useFolderStoreMock = vi.fn();
const settingsStoreMock = vi.fn();
const useUIStoreMock = vi.fn();
const useToastMock = vi.fn();

vi.mock("../../../src/renderer/stores/prompt.store", () => ({
  usePromptStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) =>
      promptStoreMock(selector),
    {
      getState: () =>
        promptStoreMock((state: Record<string, unknown>) => state),
    },
  ),
}));

vi.mock("../../../src/renderer/stores/folder.store", async () => {
  const actual = await vi.importActual(
    "../../../src/renderer/stores/folder.store",
  );
  return {
    ...(actual as Record<string, unknown>),
    useFolderStore: (selector: (state: Record<string, unknown>) => unknown) =>
      useFolderStoreMock(selector),
  };
});

vi.mock("../../../src/renderer/stores/settings.store", async () => {
  const actual = await vi.importActual(
    "../../../src/renderer/stores/settings.store",
  );
  return {
    ...(actual as Record<string, unknown>),
    useSettingsStore: Object.assign(
      (selector: (state: Record<string, unknown>) => unknown) =>
        settingsStoreMock(selector),
      {
        getState: () =>
          settingsStoreMock((state: Record<string, unknown>) => state),
      },
    ),
  };
});

vi.mock("../../../src/renderer/stores/ui.store", () => ({
  useUIStore: (selector: (state: Record<string, unknown>) => unknown) =>
    useUIStoreMock(selector),
  PROMPT_LIST_PANE_WIDTH_DEFAULT: 320,
  PROMPT_LIST_PANE_WIDTH_MIN: 240,
  PROMPT_LIST_PANE_WIDTH_MAX: 720,
}));

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => useToastMock(),
}));

vi.mock("../../../src/renderer/services/ai", () => ({
  chatCompletion: vi.fn(),
  generateImage: vi.fn(),
  buildMessagesFromPrompt: vi.fn(),
  multiModelCompare: vi.fn(),
}));

vi.mock("../../../src/renderer/components/prompt", () => ({
  EditPromptModal: () => null,
  VersionHistoryModal: () => null,
  VariableInputModal: () => null,
  PromptListHeader: ({ count }: { count: number }) => <div>count:{count}</div>,
  PromptTableView: () => <div>table-view</div>,
  AiTestModal: () => null,
  PromptDetailModal: () => null,
  PromptGalleryView: () => <div>gallery-view</div>,
  PromptKanbanView: () => <div>kanban-view</div>,
}));

function createPrompt(overrides?: Partial<Prompt>): Prompt {
  return {
    id: "prompt-1",
    title: "Original Title",
    description: "Original description",
    promptType: "text",
    systemPrompt: "System text",
    userPrompt: "Original user prompt",
    variables: [],
    tags: ["tag-a"],
    isFavorite: false,
    isPinned: false,
    version: 1,
    currentVersion: 1,
    usageCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function createPromptState(
  prompt: Prompt,
  overrides?: Record<string, unknown>,
) {
  return {
    prompts: [prompt],
    promptDetailCache: { [prompt.id]: prompt },
    getPromptDetail: vi.fn().mockResolvedValue(prompt),
    selectedId: prompt.id,
    selectedIds: [prompt.id],
    selectPrompt: vi.fn(),
    setSelectedIds: vi.fn(),
    toggleFavorite: vi.fn().mockResolvedValue(undefined),
    togglePinned: vi.fn().mockResolvedValue(undefined),
    deletePrompt: vi.fn().mockResolvedValue(undefined),
    updatePrompt: vi.fn().mockResolvedValue(undefined),
    searchQuery: "",
    filterTags: [],
    sortBy: "updatedAt",
    sortOrder: "desc",
    viewMode: "card",
    incrementUsageCount: vi.fn().mockResolvedValue(undefined),
    promptTypeFilter: "all",
    setPromptTypeFilter: vi.fn(),
    setViewMode: vi.fn(),
    ...overrides,
  };
}

function createSettingsState(overrides?: Record<string, unknown>) {
  return {
    renderMarkdown: true,
    setRenderMarkdown: vi.fn(),
    aiProvider: "openai",
    aiApiKey: "",
    aiApiUrl: "",
    aiModel: "",
    aiModels: [],
    scenarioModelDefaults: {},
    showCopyNotification: true,
    showLineNumbers: false,
    ...overrides,
  };
}

function hasHiddenSvgAncestor(element: Element): boolean {
  let current: Element | null = element;

  while (current) {
    if (current.getAttribute("aria-hidden") === "true") {
      return true;
    }
    current = current.parentElement;
  }

  return false;
}

describe("MainContent inline edit component contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installWindowMocks();

    useToastMock.mockReturnValue({ showToast: vi.fn() });
    useFolderStoreMock.mockImplementation((selector) =>
      selector({
        selectedFolderId: null,
        unlockedFolderIds: new Set<string>(),
        folders: [],
      }),
    );
    settingsStoreMock.mockImplementation((selector) =>
      selector(createSettingsState()),
    );
    useUIStoreMock.mockImplementation((selector) =>
      selector({
        viewMode: "prompt",
        promptListPaneWidth: 320,
        setPromptListPaneWidth: vi.fn(),
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("saves title and user prompt from the card detail inline editor", async () => {
    const promptState = createPromptState(createPrompt());
    const showToast = vi.fn();

    promptStoreMock.mockImplementation((selector) => selector(promptState));
    useToastMock.mockReturnValue({ showToast });

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    fireEvent.doubleClick(
      screen.getByRole("heading", { name: "Original Title", level: 2 }),
    );

    const titleInput = screen.getByRole("textbox", { name: "Title" });
    const userPromptInput = screen.getByRole("textbox", {
      name: "User Prompt",
    });

    fireEvent.change(titleInput, { target: { value: "Updated Title" } });
    fireEvent.change(userPromptInput, {
      target: { value: "Updated user prompt" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(promptState.updatePrompt).toHaveBeenCalledWith("prompt-1", {
        title: "Updated Title",
        userPrompt: "Updated user prompt",
      });
    });

    expect(showToast).toHaveBeenCalledWith(
      "Saved successfully",
      "success",
      undefined,
    );
  });

  it("renames a system-only Prompt from inline editing (#225)", async () => {
    const promptState = createPromptState(createPrompt({ userPrompt: "" }));
    promptStoreMock.mockImplementation((selector) => selector(promptState));
    await renderWithI18n(<MainContent />, { language: "en" });
    fireEvent.doubleClick(
      screen.getByRole("heading", { name: "Original Title", level: 2 }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
      target: { value: "Renamed system-only" },
    });
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(promptState.updatePrompt).toHaveBeenCalledWith("prompt-1", {
        title: "Renamed system-only",
      }),
    );
  });

  it("rejects clearing both Prompt fields in inline editing (#225)", async () => {
    const promptState = createPromptState(createPrompt());
    promptStoreMock.mockImplementation((selector) => selector(promptState));
    await renderWithI18n(<MainContent />, { language: "en" });
    fireEvent.doubleClick(
      screen.getByRole("heading", { name: "Original Title", level: 2 }),
    );
    for (const name of ["System Prompt", "User Prompt"]) {
      fireEvent.change(screen.getByRole("textbox", { name }), {
        target: { value: " \n " },
      });
    }
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(
      screen.getByText("Fill in at least one system or user prompt."),
    ).toBeVisible();
    expect(promptState.updatePrompt).not.toHaveBeenCalled();
  });

  it("saves a changed title when Enter is pressed in the detail title field", async () => {
    const promptState = createPromptState(createPrompt());

    promptStoreMock.mockImplementation((selector) => selector(promptState));

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    fireEvent.doubleClick(
      screen.getByRole("heading", { name: "Original Title", level: 2 }),
    );

    const titleInput = screen.getByRole("textbox", { name: "Title" });
    fireEvent.change(titleInput, { target: { value: "Enter Saved Title" } });
    fireEvent.keyDown(titleInput, { key: "Enter" });

    await waitFor(() => {
      expect(promptState.updatePrompt).toHaveBeenCalledWith("prompt-1", {
        title: "Enter Saved Title",
      });
    });
  });

  it("adds a description from the empty detail description area and saves on Enter", async () => {
    const promptState = createPromptState(
      createPrompt({ description: undefined }),
    );

    promptStoreMock.mockImplementation((selector) => selector(promptState));

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Add description" }));

    const descriptionInput = screen.getByRole("textbox", {
      name: "Description",
    });
    fireEvent.change(descriptionInput, {
      target: { value: "A searchable usage note" },
    });
    fireEvent.keyDown(descriptionInput, { key: "Enter" });

    await waitFor(() => {
      expect(promptState.updatePrompt).toHaveBeenCalledWith("prompt-1", {
        description: "A searchable usage note",
      });
    });
  });

  it("changes the selected prompt folder from the detail metadata row", async () => {
    const promptState = createPromptState(
      createPrompt({ folderId: "folder-a" }),
    );

    promptStoreMock.mockImplementation((selector) => selector(promptState));
    useFolderStoreMock.mockImplementation((selector) =>
      selector({
        selectedFolderId: null,
        unlockedFolderIds: new Set<string>(),
        folders: [
          {
            id: "folder-a",
            name: "Folder A",
            order: 0,
            icon: "",
            createdAt: "",
            updatedAt: "",
          },
          {
            id: "folder-b",
            name: "Folder B",
            order: 1,
            icon: "",
            createdAt: "",
            updatedAt: "",
          },
        ],
      }),
    );

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    expect(
      screen.queryByRole("combobox", { name: "Folder (Optional)" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Folder (Optional)" }));
    fireEvent.click(await screen.findByText("Folder B"));

    await waitFor(() => {
      expect(promptState.updatePrompt).toHaveBeenCalledWith("prompt-1", {
        folderId: "folder-b",
      });
    });
  }, 60_000);

  it("allows changing the detail folder while inline editing", async () => {
    const promptState = createPromptState(
      createPrompt({ folderId: "folder-a" }),
    );

    promptStoreMock.mockImplementation((selector) => selector(promptState));
    useFolderStoreMock.mockImplementation((selector) =>
      selector({
        selectedFolderId: null,
        unlockedFolderIds: new Set<string>(),
        folders: [
          {
            id: "folder-a",
            name: "Folder A",
            order: 0,
            icon: "",
            createdAt: "",
            updatedAt: "",
          },
          {
            id: "folder-b",
            name: "Folder B",
            order: 1,
            icon: "",
            createdAt: "",
            updatedAt: "",
          },
        ],
      }),
    );

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    fireEvent.doubleClick(
      screen.getByRole("heading", { name: "Original Title", level: 2 }),
    );

    expect(screen.getByRole("textbox", { name: "Title" })).toBeInTheDocument();

    const folderButton = screen.getByRole("button", {
      name: "Folder (Optional)",
    });
    expect(folderButton).not.toBeDisabled();

    fireEvent.click(folderButton);
    fireEvent.click(await screen.findByText("Folder B"));

    await waitFor(() => {
      expect(promptState.updatePrompt).toHaveBeenCalledWith("prompt-1", {
        folderId: "folder-b",
      });
    });
  }, 60_000);

  it("discards inline draft changes on cancel", async () => {
    const promptState = createPromptState(createPrompt());

    promptStoreMock.mockImplementation((selector) => selector(promptState));

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    fireEvent.doubleClick(
      screen.getByRole("heading", { name: "Original Title", level: 2 }),
    );

    fireEvent.change(screen.getByRole("textbox", { name: "Title" }), {
      target: { value: "Transient title" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "User Prompt" }), {
      target: { value: "Transient prompt" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(
      screen.queryByRole("textbox", { name: "Title" }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByText("Original Title").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Original user prompt").length).toBeGreaterThan(
      0,
    );
    expect(promptState.updatePrompt).not.toHaveBeenCalled();
  });

  it("opens inline edit when the user prompt content is double-clicked", async () => {
    const promptState = createPromptState(createPrompt());

    promptStoreMock.mockImplementation((selector) => selector(promptState));

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    fireEvent.doubleClick(
      screen.getByRole("button", {
        name: "Double-click to edit user prompt",
      }),
    );

    expect(screen.getByRole("textbox", { name: "Title" })).toBeInTheDocument();
    expect(
      screen.getByRole("textbox", { name: "User Prompt" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "User Prompt" })).toHaveFocus();
  });

  it("loads full prompt content before opening title edit from a summary card", async () => {
    const fullPrompt = createPrompt();
    const {
      userPrompt: _userPrompt,
      systemPrompt: _systemPrompt,
      ...summary
    } = fullPrompt;
    const promptState = createPromptState(fullPrompt, {
      prompts: [summary],
      promptDetailCache: {},
    });

    promptStoreMock.mockImplementation((selector) => selector(promptState));

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    const cardTitle = screen
      .getAllByTestId("prompt-card-title")
      .find((title) => title.textContent === "Original Title");
    const card = cardTitle?.closest('[role="button"]');

    if (!card) {
      throw new Error("Prompt card was not rendered");
    }

    fireEvent.doubleClick(card);

    expect(promptState.selectPrompt).toHaveBeenCalledWith("prompt-1");
    expect(promptState.getPromptDetail).toHaveBeenCalledWith("prompt-1");
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Title" })).toHaveFocus(),
    );
    expect(screen.getByRole("textbox", { name: "User Prompt" })).toHaveValue(
      "Original user prompt",
    );
  });

  it.each(["missing", "selection changed"])(
    "does not open or write a stale draft when %s",
    async (scenario) => {
      const full = createPrompt();
      const state = createPromptState(full);
      promptStoreMock.mockImplementation((selector) => selector(state));
      await renderWithI18n(<MainContent />, { language: "en" });
      const card = screen
        .getByTestId("prompt-card-title")
        .closest('[role="button"]');
      if (!card) throw new Error("Missing prompt card");
      state.getPromptDetail.mockImplementationOnce(async () => {
        if (scenario === "missing") return null;
        state.selectedId = "different-prompt";
        return full;
      });
      await act(async () => {
        fireEvent.doubleClick(card);
      });
      expect(screen.queryByRole("textbox", { name: "Title" })).toBeNull();
      expect(state.updatePrompt).not.toHaveBeenCalled();
    },
  );

  it("keeps inline editors visually unobtrusive", async () => {
    const promptState = createPromptState(createPrompt());

    promptStoreMock.mockImplementation((selector) => selector(promptState));
    settingsStoreMock.mockImplementation((selector) =>
      selector(
        createSettingsState({
          aiModels: [
            {
              id: "m1",
              provider: "openai",
              model: "gpt-4o",
              enabled: true,
              type: "chat",
            },
          ],
        }),
      ),
    );

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    fireEvent.doubleClick(
      screen.getByRole("button", {
        name: "Double-click to edit user prompt",
      }),
    );

    expect(screen.getByRole("textbox", { name: "Title" }).className).toContain(
      "bg-card",
    );
    expect(screen.getByRole("textbox", { name: "Title" }).className).toContain(
      "h-10",
    );
    expect(
      screen.getByRole("textbox", { name: "User Prompt" }).className,
    ).toContain("bg-card");
    expect(
      screen.getByRole("textbox", { name: "User Prompt" }).className,
    ).toContain("rounded-none");
    expect(
      screen.getByRole("textbox", { name: "User Prompt" }).className,
    ).not.toContain("font-mono");
    expect(
      screen.getByRole("button", { name: "Show Plain Text" }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: /Run Comparison/i }),
    ).not.toBeInTheDocument();
  });

  it("keeps selected prompt detail actions from submitting surrounding forms", async () => {
    const promptState = createPromptState(
      createPrompt({
        systemPromptEn: "English system text",
        userPromptEn: "English user prompt",
      }),
    );
    const handleSubmit = vi.fn();

    promptStoreMock.mockImplementation((selector) => selector(promptState));
    settingsStoreMock.mockImplementation((selector) =>
      selector(
        createSettingsState({
          aiModels: [
            {
              id: "m1",
              provider: "openai",
              apiProtocol: "openai",
              apiKey: "test-key",
              apiUrl: "https://example.invalid/v1",
              model: "gpt-4o",
              enabled: true,
              type: "chat",
            },
          ],
        }),
      ),
    );

    const { container } = await renderWithI18n(
      <form
        onSubmit={(event) => {
          event.preventDefault();
          handleSubmit();
        }}
      >
        <MainContent />
      </form>,
      { language: "zh" },
    );

    const form = container.querySelector("form");

    expect(form).not.toBeNull();

    const buttons = Array.from(form?.querySelectorAll("button") ?? []);
    const implicitButtons = buttons.filter(
      (button) => button.getAttribute("type") !== "button",
    );
    const exposedButtonIcons = buttons
      .flatMap((button) => Array.from(button.querySelectorAll("svg")))
      .filter((icon) => !hasHiddenSvgAncestor(icon));

    const implicitButtonMarkup = implicitButtons.map(
      (button) => button.outerHTML,
    );

    expect(implicitButtonMarkup, implicitButtonMarkup.join("\n")).toHaveLength(
      0,
    );
    const exposedButtonIconMarkup = exposedButtonIcons.map(
      (icon) => icon.outerHTML,
    );

    expect(
      exposedButtonIconMarkup,
      exposedButtonIconMarkup.join("\n"),
    ).toHaveLength(0);

    fireEvent.click(buttons[0]);

    expect(handleSubmit).not.toHaveBeenCalled();
  });

  it("renders selected prompt tags without runtime icon errors", async () => {
    const promptState = createPromptState(
      createPrompt({ tags: ["tag-a", "tag-b"] }),
    );

    promptStoreMock.mockImplementation((selector) => selector(promptState));

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    expect(screen.getByText("tag-a")).toBeInTheDocument();
    expect(screen.getByText("tag-b")).toBeInTheDocument();
  });

  it("shows a real empty-state hint when the selected prompt has no tags", async () => {
    const promptState = createPromptState(createPrompt({ tags: [] }));

    promptStoreMock.mockImplementation((selector) => selector(promptState));

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    expect(
      screen.getByText(
        "No tags yet. Edit this Prompt or drag tags from the sidebar.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Select existing tags:")).not.toBeInTheDocument();
  });

  it("removes a tag directly from the selected prompt detail", async () => {
    const promptState = createPromptState(
      createPrompt({ tags: ["tag-a", "tag-b"] }),
    );
    const showToast = vi.fn();

    promptStoreMock.mockImplementation((selector) => selector(promptState));
    useToastMock.mockReturnValue({ showToast });

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    fireEvent.click(screen.getByRole("button", { name: "Remove tag: tag-a" }));

    await waitFor(() => {
      expect(promptState.updatePrompt).toHaveBeenCalledWith("prompt-1", {
        tags: ["tag-b"],
      });
    });

    expect(showToast).toHaveBeenCalledWith(
      "Saved successfully",
      "success",
      undefined,
    );
  }, 15000);

  it("adds a tag to the selected prompt when a sidebar tag is dropped", async () => {
    const promptState = createPromptState(createPrompt({ tags: ["tag-a"] }));
    const showToast = vi.fn();

    promptStoreMock.mockImplementation((selector) => selector(promptState));
    useToastMock.mockReturnValue({ showToast });

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    const dataTransfer = {
      getData: vi.fn((type: string) =>
        type === "application/x-prompthub-tag" ? "tag-b" : "",
      ),
      setData: vi.fn(),
      types: ["application/x-prompthub-tag"],
      dropEffect: "copy",
    };

    fireEvent.drop(screen.getByTestId("prompt-detail-tags-dropzone"), {
      dataTransfer,
    });

    await waitFor(() => {
      expect(promptState.updatePrompt).toHaveBeenCalledWith("prompt-1", {
        tags: ["tag-a", "tag-b"],
      });
    });

    expect(showToast).toHaveBeenCalledWith(
      "Saved successfully",
      "success",
      undefined,
    );
  });

  it("keeps a stable bordered dropzone while a sidebar tag is dragged over the detail tags area", async () => {
    const promptState = createPromptState(
      createPrompt({ tags: ["tag-a", "tag-b"] }),
    );

    promptStoreMock.mockImplementation((selector) => selector(promptState));

    await act(async () => {
      await renderWithI18n(<MainContent />, { language: "en" });
    });

    const dropzone = screen.getByTestId("prompt-detail-tags-dropzone");
    const dataTransfer = {
      getData: vi.fn(),
      setData: vi.fn(),
      types: ["application/x-prompthub-tag"],
      dropEffect: "copy",
    };

    expect(dropzone.className).toContain("border-transparent");
    expect(dropzone.className).not.toContain("px-1.5");

    fireEvent.dragOver(dropzone, { dataTransfer });

    expect(dropzone.className).toContain("border-primary/25");
    expect(dropzone.className).toContain("bg-primary/6");
    expect(dropzone.className).toContain(
      "shadow-[0_0_0_1px_rgba(59,130,246,0.18)]",
    );
  });

  it("updates a neutral label when mapped content enters the detail cache", async () => {
    const source = createPrompt({ userPrompt: "{{ignored}}" });
    const target = createPrompt({ id: "target", userPrompt: "{{page}}" });
    const state = createPromptState(source, {
      prompts: [source, target].map(promptToSummary),
      outputFormatItems: [
        { sourcePromptId: source.id, targetPromptId: target.id, sortOrder: 0 },
      ],
    });
    promptStoreMock.mockImplementation((select) => select(state));
    const view = await renderWithI18n(<MainContent />, { language: "en" });
    expect(
      screen.getByRole("button", { name: "Copy" }),
    ).toHaveTextContent("Copy");
    expect(state.getPromptDetail).not.toHaveBeenCalledWith(target.id);
    state.promptDetailCache = {
      ...state.promptDetailCache,
      [target.id]: target,
    };
    view.rerender(<MainContent />);
    const button = screen.getByRole("button", { name: "Fill & Copy" });
    expect(button).toHaveAttribute("title", "Fill & Copy");
    expect(button).toHaveTextContent("Fill & Copy");
    expect(state.getPromptDetail).not.toHaveBeenCalledWith(target.id);
  });

  it.each(["海盐", "栎木", "映射"] as const)(
    "labels and copies the actual output from the detail button (%s)",
    async (sample) => {
      const salt = createPrompt({
        id: "salt",
        title: "海盐设计评审",
        userPrompt:
          "评审示例界面的{{页面:预约页}}。沿首次使用路径，指出信息层级、主按钮文案和错误提示各一处改进，并写出替换文案。",
      });
      const oak = createPrompt({
        id: "oak",
        title: "栎木代码审查",
        userPrompt:
          "审查示例购物车的总价函数。检查空购物车、重复商品和金额舍入，按影响排序，每项给出一个最小测试。",
      });
      const source = sample === "海盐" ? salt : oak;
      const mapped = sample === "映射";
      const state = createPromptState(source, {
        prompts: [salt, oak].map(promptToSummary),
        promptDetailCache: { salt, oak },
        getPromptDetail: vi.fn(async (id: string) =>
          id === salt.id ? salt : oak,
        ),
        outputFormatItems: mapped
          ? [
              {
                id: "first",
                sourcePromptId: oak.id,
                targetPromptId: null,
                sortOrder: 0,
              },
              {
                id: "second",
                sourcePromptId: oak.id,
                targetPromptId: salt.id,
                sortOrder: 1,
              },
            ]
          : [],
      });
      promptStoreMock.mockImplementation((select) => select(state));
      const write = vi
        .spyOn(navigator.clipboard, "writeText")
        .mockResolvedValue(undefined);
      await renderWithI18n(<MainContent />, { language: "zh" });
      const needsInput = sample !== "栎木";
      const label = needsInput ? "填充并复制" : "复制";
      const button = screen.getByRole("button", { name: label });
      expect(button).toHaveTextContent(label);
      expect(button).toHaveAttribute("title", label);
      fireEvent.click(button);
      if (needsInput) {
        await screen.findByPlaceholderText(/页面/);
        fireEvent.click(
          screen.getByRole("button", { name: "取消" }),
        );
        expect(write).not.toHaveBeenCalled();
        expect(state.incrementUsageCount).not.toHaveBeenCalled();
        fireEvent.click(button);
        fireEvent.change(await screen.findByPlaceholderText(/页面/), {
          target: { value: "预约确认页" },
        });
        expect(write).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "复制结果" }));
      }
      const filled = salt.userPrompt.replace("{{页面:预约页}}", "预约确认页");
      const expected = mapped
        ? [oak.userPrompt, filled].join("\n\n")
        : needsInput
          ? filled
          : oak.userPrompt;
      await waitFor(() => expect(write.mock.calls).toEqual([[expected]]));
      expect(state.incrementUsageCount.mock.calls).toEqual([[source.id]]);
      expect(button).toHaveAccessibleName("已复制");
      expect(button).toHaveAttribute("title", "已复制");
      expect(button).toHaveTextContent("已复制");
    },
  );

  it("clears copied feedback timers when unmounted after copying", async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");
    const promptState = createPromptState(createPrompt());

    promptStoreMock.mockImplementation((selector) => selector(promptState));

    const { unmount } = await renderWithI18n(<MainContent />, {
      language: "en",
    });

    await act(async () => {
      const copyButtons = screen.getAllByRole("button", {
        name: "Copy",
      });
      fireEvent.click(copyButtons[copyButtons.length - 1]);
      await Promise.resolve();
    });

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      "Original user prompt",
    );
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2000);

    clearTimeoutSpy.mockClear();
    unmount();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(expect.anything());
  });
});
