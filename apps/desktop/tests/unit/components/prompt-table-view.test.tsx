import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prompt } from "@prompthub/shared/types";

import { PromptTableView } from "../../../src/renderer/components/prompt/PromptTableView";
import { renderWithI18n } from "../../helpers/i18n";

// Table rows read content columns from the prompt detail cache; tests populate
// it with full prompt content before rendering.
// 表格行从详情缓存读取内容列，测试在渲染前填充完整内容。
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";

const prompt: Prompt = {
  id: "prompt-table-1",
  title: "Release notes",
  description: "Draft the release summary",
  promptType: "text",
  systemPrompt: "You are a concise editor.",
  userPrompt: "Summarize {{changes}}",
  variables: [],
  tags: ["release"],
  folderId: null,
  isFavorite: false,
  isPinned: false,
  version: 1,
  currentVersion: 1,
  usageCount: 0,
  lastAiResponse: "Looks good.",
  createdAt: "2026-05-29T00:00:00.000Z",
  updatedAt: "2026-05-29T00:00:00.000Z",
};

function createPrompt(id: number): Prompt {
  return {
    ...prompt,
    id: `prompt-table-${id}`,
    title: `Prompt ${id}`,
  };
}

function renderTableView({
  onCopy = vi.fn<(copiedPrompt: Prompt) => void>(),
  onAiTest = vi.fn<(testedPrompt: Prompt) => void>(),
  onVersionHistory = vi.fn<(historyPrompt: Prompt) => void>(),
  onToggleFavorite = vi.fn<(promptId: string) => void>(),
  onEdit = vi.fn<(editedPrompt: Prompt) => void>(),
  onDelete = vi.fn<(deletedPrompt: Prompt) => void>(),
  onMovePrompt,
  prompts = [prompt],
}: {
  onCopy?: (copiedPrompt: Prompt) => void;
  onAiTest?: (testedPrompt: Prompt) => void;
  onVersionHistory?: (historyPrompt: Prompt) => void;
  onToggleFavorite?: (promptId: string) => void;
  onEdit?: (editedPrompt: Prompt) => void;
  onDelete?: (deletedPrompt: Prompt) => void;
  onMovePrompt?: (
    promptId: string,
    newParentId: string | null,
    newOrder: number,
  ) => Promise<void> | void;
  prompts?: Prompt[];
} = {}) {
  // Populate the detail cache so content columns render from the cache.
  // 填充详情缓存，内容列从缓存渲染。
  usePromptStore.setState({
    promptDetailCache: Object.fromEntries(
      prompts.map((item) => [item.id, item]),
    ),
    selectedIds: [],
    isBatchSelectionActive: false,
  });
  return renderWithI18n(
    <PromptTableView
      prompts={prompts}
      onSelect={vi.fn()}
      onToggleFavorite={onToggleFavorite}
      onCopy={onCopy}
      onEdit={onEdit}
      onDelete={onDelete}
      onAiTest={onAiTest}
      onVersionHistory={onVersionHistory}
      onViewDetail={vi.fn()}
      onContextMenu={vi.fn()}
      onMovePrompt={onMovePrompt}
    />,
    { language: "en" },
  );
}

function createDataTransfer() {
  const store = new Map<string, string>();
  return {
    effectAllowed: "",
    dropEffect: "",
    setData: vi.fn((type: string, value: string) => {
      store.set(type, value);
    }),
    getData: vi.fn((type: string) => store.get(type) ?? ""),
  };
}

async function clickCopyButton() {
  await act(async () => {
    fireEvent.click(screen.getByTitle("Copy Prompt"));
    await Promise.resolve();
  });
}

describe("PromptTableView", () => {
  beforeEach(() => localStorage.removeItem("prompthub-table-config"));
  afterEach(() => {
    localStorage.removeItem("prompthub-table-config");
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("clears the copy feedback timer when unmounted after copying", async () => {
    vi.useFakeTimers();
    const onCopy = vi.fn<(copiedPrompt: Prompt) => void>();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

    const { unmount } = await renderTableView({ onCopy });

    await clickCopyButton();

    expect(onCopy).toHaveBeenCalledWith(prompt);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2000);

    clearTimeoutSpy.mockClear();
    unmount();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(expect.anything());
  });

  it("replaces the pending copy feedback timer on repeated copy", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");
    const clearTimeoutSpy = vi.spyOn(window, "clearTimeout");

    await renderTableView();

    await clickCopyButton();
    const firstCopyTimer = setTimeoutSpy.mock.results.find(
      (_, index) => setTimeoutSpy.mock.calls[index]?.[1] === 2000,
    )?.value;
    expect(firstCopyTimer).toBeDefined();

    clearTimeoutSpy.mockClear();
    await clickCopyButton();

    expect(clearTimeoutSpy).toHaveBeenCalledWith(firstCopyTimer);
    expect(
      setTimeoutSpy.mock.calls.filter(([, delay]) => delay === 2000),
    ).toHaveLength(2);
  });

  it("exposes accessible names and checked state for row selection controls", async () => {
    await renderTableView();

    act(() => usePromptStore.getState().enterBatchSelection());
    const selectAll = screen.getByRole("checkbox", {
      name: "Select all prompts",
    });
    const selectRow = screen.getByRole("checkbox", {
      name: "Select Release notes",
    });

    expect(selectAll).toHaveAttribute("aria-checked", "false");
    expect(selectRow).toHaveAttribute("aria-checked", "false");

    fireEvent.click(selectRow);

    expect(selectRow).toHaveAttribute("aria-checked", "true");
    expect(selectAll).toHaveAttribute("aria-checked", "true");
  });

  it("exposes accessible names for pagination controls", async () => {
    await renderTableView();

    expect(
      screen.getByRole("combobox", { name: "Per page" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Previous page" }),
    ).toBeDisabled();
    expect(screen.getByRole("button", { name: "Next page" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Page 1" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("exposes accessible names for icon-only row actions", async () => {
    await renderTableView();

    expect(screen.getByRole("button", { name: "Copy Prompt" })).toHaveAttribute(
      "aria-label",
      "Copy Prompt",
    );
    expect(screen.getByRole("button", { name: "AI Test" })).toHaveAttribute(
      "aria-label",
      "AI Test",
    );
    expect(
      screen.getByRole("button", { name: "Version History" }),
    ).toHaveAttribute("aria-label", "Version History");
    expect(
      screen.getByRole("button", { name: "Add to Favorites" }),
    ).toHaveAttribute("aria-label", "Add to Favorites");
    expect(screen.getByRole("button", { name: "Edit" })).toHaveAttribute(
      "aria-label",
      "Edit",
    );
    expect(screen.getByRole("button", { name: "Delete" })).toHaveAttribute(
      "aria-label",
      "Delete",
    );
  });

  it("keeps row action clicks isolated from ancestor click handlers", async () => {
    const handleAncestorClick = vi.fn();
    const onCopy = vi.fn<(copiedPrompt: Prompt) => void>();
    const onAiTest = vi.fn<(testedPrompt: Prompt) => void>();
    const onVersionHistory = vi.fn<(historyPrompt: Prompt) => void>();
    const onToggleFavorite = vi.fn<(promptId: string) => void>();
    const onEdit = vi.fn<(editedPrompt: Prompt) => void>();
    const onDelete = vi.fn<(deletedPrompt: Prompt) => void>();

    await renderWithI18n(
      <div onClick={handleAncestorClick}>
        <PromptTableView
          prompts={[prompt]}
          onSelect={vi.fn()}
          onToggleFavorite={onToggleFavorite}
          onCopy={onCopy}
          onEdit={onEdit}
          onDelete={onDelete}
          onAiTest={onAiTest}
          onVersionHistory={onVersionHistory}
          onViewDetail={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </div>,
      { language: "en" },
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy Prompt" }));
      fireEvent.click(screen.getByRole("button", { name: "AI Test" }));
      fireEvent.click(screen.getByRole("button", { name: "Version History" }));
      fireEvent.click(screen.getByRole("button", { name: "Add to Favorites" }));
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await Promise.resolve();
    });

    expect(onCopy).toHaveBeenCalledWith(prompt);
    expect(onAiTest).toHaveBeenCalledWith(prompt);
    expect(onVersionHistory).toHaveBeenCalledWith(prompt);
    expect(onToggleFavorite).toHaveBeenCalledWith(prompt.id);
    expect(onEdit).toHaveBeenCalledWith(prompt);
    expect(onDelete).toHaveBeenCalledWith(prompt);
    expect(handleAncestorClick).not.toHaveBeenCalled();
  });

  it("moves a dragged prompt under the dropped table row", async () => {
    const onMovePrompt = vi.fn();
    const prompts = [createPrompt(1), createPrompt(2)];

    await renderTableView({ prompts, onMovePrompt });

    const sourceRow = screen.getByText("Prompt 1").closest("tr");
    const targetRow = screen.getByText("Prompt 2").closest("tr");
    expect(sourceRow).not.toBeNull();
    expect(targetRow).not.toBeNull();

    const dataTransfer = createDataTransfer();
    fireEvent.dragStart(sourceRow!, { dataTransfer });
    fireEvent.dragEnter(targetRow!, { clientY: 0, dataTransfer });
    fireEvent.drop(targetRow!, { clientY: 0, dataTransfer });

    expect(onMovePrompt).toHaveBeenCalledWith(
      "prompt-table-1",
      "prompt-table-2",
      0,
    );
  });

  it("shows visible hierarchy cues for parent and child prompts", async () => {
    const parent = createPrompt(1);
    const child = {
      ...createPrompt(2),
      parentId: parent.id,
      order: 0,
    };

    await renderTableView({ prompts: [parent, child] });

    expect(
      screen.getByRole("button", { name: parent.title }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: child.title }),
    ).toBeInTheDocument();
    expect(screen.getByText("Parent")).toBeInTheDocument();
    expect(
      screen.getByText(parent.title, { selector: "span" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Children 1")).toBeInTheDocument();
  });

  it("collapses and expands child prompt rows from the hierarchy control", async () => {
    const parent = createPrompt(1);
    const child = {
      ...createPrompt(2),
      parentId: parent.id,
      order: 0,
    };

    await renderTableView({ prompts: [parent, child] });

    fireEvent.click(screen.getByRole("button", { name: "Collapse Prompt 1" }));

    expect(
      screen.getByRole("button", { name: parent.title }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: child.title }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Expand Prompt 1" }));

    expect(
      screen.getByRole("button", { name: child.title }),
    ).toBeInTheDocument();
  });

  it("clamps the active page when the prompt list shrinks", async () => {
    const prompts = Array.from({ length: 11 }, (_, index) =>
      createPrompt(index + 1),
    );
    const { rerender } = await renderTableView({ prompts });

    fireEvent.click(screen.getByRole("button", { name: "Page 2" }));

    expect(
      screen.getByRole("button", { name: "Prompt 11" }),
    ).toBeInTheDocument();

    rerender(
      <PromptTableView
        prompts={[prompts[0]]}
        onSelect={vi.fn()}
        onToggleFavorite={vi.fn()}
        onCopy={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onAiTest={vi.fn()}
        onVersionHistory={vi.fn()}
        onViewDetail={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: "Prompt 1" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Page 1" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("removes selected ids that no longer exist after a prompt refresh", async () => {
    const prompts = [createPrompt(1), createPrompt(2)];
    const { rerender } = await renderTableView({ prompts });

    act(() => usePromptStore.getState().enterBatchSelection());
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Prompt 2" }));

    expect(screen.getByText("1 of 2 selected")).toBeInTheDocument();

    rerender(
      <PromptTableView
        prompts={[prompts[0]]}
        onSelect={vi.fn()}
        onToggleFavorite={vi.fn()}
        onCopy={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onAiTest={vi.fn()}
        onVersionHistory={vi.fn()}
        onViewDetail={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );

    expect(screen.queryByText("1 of 2 selected")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("toolbar", { name: "Batch actions" }),
    ).not.toBeInTheDocument();
  });

  it("opens the batch tag dialog for the current selection (v0.6.2 restored entry)", async () => {
    const onBatchTags = vi.fn<(ids: string[]) => void>();
    const prompts = [createPrompt(1), createPrompt(2)];
    await renderWithI18n(
      <PromptTableView
        prompts={prompts}
        onSelect={vi.fn()}
        onToggleFavorite={vi.fn()}
        onCopy={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onAiTest={vi.fn()}
        onVersionHistory={vi.fn()}
        onViewDetail={vi.fn()}
        onContextMenu={vi.fn()}
        onBatchTags={onBatchTags}
      />,
      { language: "en" },
    );

    act(() => usePromptStore.getState().enterBatchSelection());
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Prompt 2" }));
    expect(screen.getByText("1 of 2 selected")).toBeInTheDocument();
    const toolbar = screen.getByRole("toolbar", { name: "Batch actions" });
    expect(toolbar.parentElement).toContainElement(
      screen.getByRole("button", { name: "Column Settings" }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Tags/ }));
    expect(onBatchTags).toHaveBeenCalledWith(["prompt-table-2"]);
  });

  it("selects the current page even when another page has the same selected count", async () => {
    const prompts = Array.from({ length: 11 }, (_, index) =>
      createPrompt(index + 1),
    );
    await renderTableView({ prompts });

    act(() => usePromptStore.getState().enterBatchSelection());
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Prompt 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Page 2" }));

    const selectAll = screen.getByRole("checkbox", {
      name: "Select all prompts",
    });
    expect(selectAll).toHaveAttribute("aria-checked", "false");

    fireEvent.click(selectAll);

    expect(screen.getByText("2 of 11 selected")).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: "Select Prompt 11" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  it("selects and inverts only the current page while retaining other page selections", async () => {
    const prompts = Array.from({ length: 11 }, (_, index) =>
      createPrompt(index + 1),
    );
    await renderTableView({ prompts });
    act(() => usePromptStore.getState().enterBatchSelection());
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Prompt 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Page 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Select All" }));
    expect(screen.getByText("2 of 11 selected")).toBeVisible();
    expect(
      screen.getByRole("checkbox", { name: "Select Prompt 11" }),
    ).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("button", { name: "Invert Selection" }));
    expect(screen.getByText("1 of 11 selected")).toBeVisible();
    expect(
      screen.getByRole("checkbox", { name: "Select Prompt 11" }),
    ).toHaveAttribute("aria-checked", "false");
    fireEvent.click(screen.getByRole("button", { name: "Page 1" }));
    expect(
      screen.getByRole("checkbox", { name: "Select Prompt 1" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  it("normalizes default-value variables in the variables column count", async () => {
    await renderTableView({
      prompts: [
        {
          ...prompt,
          systemPrompt: "Act as {{ role : planner }}.",
          userPrompt: "Summarize {{topic:release notes}} for {{role}}.",
          userPromptEn: "Summarize {{topic}}.",
        },
      ],
    });

    fireEvent.click(screen.getByRole("button", { name: "Column Settings" }));
    fireEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Variables" }),
    );
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.queryByText("3")).not.toBeInTheDocument();
  });

  it("keeps AI responses optional and opens image thumbnails without selecting a row", async () => {
    await renderTableView({
      prompts: [
        {
          ...prompt,
          promptType: "image",
          images: ["data:image/png;base64,aGVsbG8="],
        },
      ],
    });
    expect(
      screen.queryByRole("columnheader", { name: "AI Response" }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    act(() => usePromptStore.getState().enterBatchSelection());
    expect(
      screen.getByRole("checkbox", { name: "Select Release notes" }),
    ).toHaveAttribute("aria-checked", "false");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Column Settings" }));
    fireEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "AI Response" }),
    );
    expect(
      screen.getByRole("columnheader", { name: "AI Response" }),
    ).toBeInTheDocument();
  });

  it("does not offer an empty preview for an image prompt without images", async () => {
    await renderTableView({
      prompts: [{ ...prompt, promptType: "image", images: [] }],
    });
    expect(
      screen.queryByRole("button", { name: "Preview" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: prompt.title }),
    ).toBeInTheDocument();
  });

  it("switches the table date column header and cell value to createdAt when sorted by createdAt", async () => {
    const datedPrompt: Prompt = {
      ...prompt,
      id: "table-dated-1",
      createdAt: "2026-01-15T12:00:00.000Z",
      updatedAt: "2026-06-25T12:00:00.000Z",
    };

    usePromptStore.setState({
      sortBy: "updatedAt",
      sortOrder: "desc",
    });

    await renderTableView({
      prompts: [datedPrompt],
    });

    fireEvent.click(screen.getByRole("button", { name: "Column Settings" }));
    fireEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Updated" }),
    );

    expect(
      screen.getByRole("columnheader", { name: "Updated" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("table-row-date")).toHaveAttribute(
      "data-date-field",
      "updatedAt",
    );
    expect(screen.getByTestId("table-row-date")).toHaveTextContent(
      new Date(datedPrompt.updatedAt).toLocaleDateString(),
    );

    act(() => {
      usePromptStore.setState({
        sortBy: "createdAt",
        sortOrder: "desc",
      });
    });

    expect(
      screen.getByRole("columnheader", { name: "Created" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("table-row-date")).toHaveAttribute(
      "data-date-field",
      "createdAt",
    );
    expect(screen.getByTestId("table-row-date")).toHaveTextContent(
      new Date(datedPrompt.createdAt).toLocaleDateString(),
    );
  });

  it("syncs the column settings date menu label with createdAt / updatedAt sort while preserving storage column id", async () => {
    const datedPrompt: Prompt = {
      ...prompt,
      id: "table-menu-dated-1",
      createdAt: "2026-01-15T12:00:00.000Z",
      updatedAt: "2026-06-25T12:00:00.000Z",
    };

    usePromptStore.setState({
      sortBy: "createdAt",
      sortOrder: "desc",
    });

    await renderTableView({
      prompts: [datedPrompt],
    });

    fireEvent.click(screen.getByRole("button", { name: "Column Settings" }));
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Created" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Updated" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Created" }));
    expect(
      screen.getByRole("columnheader", { name: "Created" }),
    ).toBeInTheDocument();

    const savedRaw = localStorage.getItem("prompthub-table-config");
    expect(savedRaw).not.toBeNull();
    const savedConfig = JSON.parse(savedRaw!) as {
      columns: Array<{ id: string; visible: boolean }>;
    };
    const savedDateColumn = savedConfig.columns.find(
      (column) => column.id === "updatedAt",
    );
    expect(savedDateColumn).toMatchObject({
      id: "updatedAt",
      visible: true,
    });

    act(() => {
      usePromptStore.setState({
        sortBy: "updatedAt",
        sortOrder: "desc",
      });
    });

    expect(
      screen.getByRole("menuitemcheckbox", { name: "Updated" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Created" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("columnheader", { name: "Updated" }),
    ).toBeInTheDocument();
  });

  it("auto-navigates across pages when selectedId moves to page 2 and back to page 1", async () => {
    const prompts = Array.from({ length: 15 }, (_, index) =>
      createPrompt(index + 1),
    );
    usePromptStore.setState({
      selectedId: prompts[0].id,
      selectedIds: [prompts[0].id],
      isBatchSelectionActive: false,
    });

    await renderTableView({ prompts });

    expect(
      screen.getByRole("button", { name: "Prompt 1" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Page 1" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    // 模拟顶栏 Tab 导航到第 11 条（索引 10 -> 第 2 页）
    act(() => {
      usePromptStore.getState().selectPrompt(prompts[10].id);
    });

    expect(
      screen.getByRole("button", { name: "Prompt 11" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Page 2" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByRole("button", { name: "Prompt 11" }).closest("tr"),
    ).toHaveAttribute("data-selected", "true");

    // 模拟 Shift+Tab 回到第 10 条（索引 9 -> 第 1 页）
    act(() => {
      usePromptStore.getState().selectPrompt(prompts[9].id);
    });

    expect(
      screen.getByRole("button", { name: "Prompt 10" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Page 1" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("keeps the active page instead of snapping back to page 1 when search results append while selectedId remains visible", async () => {
    const initialPrompts = Array.from({ length: 12 }, (_, index) =>
      createPrompt(index + 1),
    );
    usePromptStore.setState({
      selectedId: initialPrompts[10].id,
      selectedIds: [initialPrompts[10].id],
      isBatchSelectionActive: false,
    });

    const { rerender } = await renderTableView({ prompts: initialPrompts });

    expect(screen.getByRole("button", { name: "Page 2" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByRole("button", { name: "Prompt 11" }),
    ).toBeInTheDocument();

    // 模拟异步全文搜索追加第 13 条（promptOrderKey 变化，但 Prompt 11 仍在第 2 页）
    const appendedPrompts = [...initialPrompts, createPrompt(13)];
    rerender(
      <PromptTableView
        prompts={appendedPrompts}
        onSelect={vi.fn()}
        onToggleFavorite={vi.fn()}
        onCopy={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onAiTest={vi.fn()}
        onVersionHistory={vi.fn()}
        onViewDetail={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Page 2" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByRole("button", { name: "Prompt 11" }),
    ).toBeInTheDocument();
  });

  it("calls onSelect when clicking a table row outside batch selection mode", async () => {
    const onSelect = vi.fn<(id: string) => void>();
    const prompts = [createPrompt(1), createPrompt(2)];

    usePromptStore.setState({
      promptDetailCache: Object.fromEntries(
        prompts.map((item) => [item.id, item]),
      ),
      selectedId: prompts[0].id,
      selectedIds: [prompts[0].id],
      isBatchSelectionActive: false,
    });

    await renderWithI18n(
      <PromptTableView
        prompts={prompts}
        onSelect={onSelect}
        onToggleFavorite={vi.fn()}
        onCopy={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onAiTest={vi.fn()}
        onVersionHistory={vi.fn()}
        onViewDetail={vi.fn()}
        onContextMenu={vi.fn()}
      />,
      { language: "en" },
    );

    const secondRow = screen
      .getByRole("button", { name: "Prompt 2" })
      .closest("tr");
    expect(secondRow).not.toBeNull();
    fireEvent.click(secondRow!);

    expect(onSelect).toHaveBeenCalledWith("prompt-table-2");

    // 批选模式下点击行空白区不触发单选 onSelect
    onSelect.mockClear();
    act(() => {
      usePromptStore.getState().enterBatchSelection();
    });
    fireEvent.click(secondRow!);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("recalculates the page for the active selectedId when pageSize changes", async () => {
    const prompts = Array.from({ length: 23 }, (_, index) =>
      createPrompt(index + 1),
    );
    usePromptStore.setState({
      selectedId: prompts[22].id,
      selectedIds: [prompts[22].id],
      isBatchSelectionActive: false,
    });

    await renderTableView({ prompts });

    expect(screen.getByRole("button", { name: "Page 3" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByRole("button", { name: "Prompt 23" }).closest("tr"),
    ).toHaveAttribute("data-selected", "true");

    fireEvent.change(screen.getByRole("combobox", { name: "Per page" }), {
      target: { value: "20" },
    });

    expect(screen.getByRole("button", { name: "Page 2" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByRole("button", { name: "Prompt 23" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Prompt 23" }).closest("tr"),
    ).toHaveAttribute("data-selected", "true");
  });

  it("defers batch selection pruning while batchPruningAllowedIdSet still retains pending items", async () => {
    const prompts = [createPrompt(1), createPrompt(2)];
    const pendingAllowedIds = new Set<string>([prompts[0].id, prompts[1].id]);

    usePromptStore.setState({
      promptDetailCache: Object.fromEntries(
        prompts.map((item) => [item.id, item]),
      ),
      selectedId: null,
      selectedIds: [prompts[1].id],
      isBatchSelectionActive: true,
    });

    const { rerender } = await renderWithI18n(
      <PromptTableView
        prompts={[prompts[0]]}
        batchPruningAllowedIdSet={pendingAllowedIds}
        onSelect={vi.fn()}
        onToggleFavorite={vi.fn()}
        onCopy={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onAiTest={vi.fn()}
        onVersionHistory={vi.fn()}
        onViewDetail={vi.fn()}
        onContextMenu={vi.fn()}
      />,
      { language: "en" },
    );

    expect(usePromptStore.getState().isBatchSelectionActive).toBe(true);
    expect(usePromptStore.getState().selectedIds).toEqual([prompts[1].id]);

    // 待全文就绪且允许集合收敛为仅剩 Prompt 1 时，再正式裁剪并退出批选
    rerender(
      <PromptTableView
        prompts={[prompts[0]]}
        batchPruningAllowedIdSet={new Set<string>([prompts[0].id])}
        onSelect={vi.fn()}
        onToggleFavorite={vi.fn()}
        onCopy={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onAiTest={vi.fn()}
        onVersionHistory={vi.fn()}
        onViewDetail={vi.fn()}
        onContextMenu={vi.fn()}
      />,
    );

    expect(usePromptStore.getState().isBatchSelectionActive).toBe(false);
    expect(usePromptStore.getState().selectedIds).toEqual([]);
  });
});
