import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Prompt } from "@prompthub/shared/types";

import { PromptKanbanView } from "../../../src/renderer/components/prompt/PromptKanbanView";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { renderWithI18n } from "../../helpers/i18n";

vi.mock("../../../src/renderer/stores/folder.store", () => ({
  useFolderStore: <T,>(selector: (state: { folders: unknown[] }) => T) =>
    selector({ folders: [] }),
}));

// Tests populate this cache with full prompt content before rendering, since
// the kanban card reads content from the detail cache (not the summary list).
// 测试在渲染前把完整内容填入详情缓存，看板卡片从缓存读取内容。
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";

const prompt: Prompt = {
  id: "kanban-prompt-1",
  title: "Kanban prompt",
  description: "A prompt shown on the kanban board",
  promptType: "text",
  systemPrompt: "You are precise.",
  userPrompt: "Summarize {{topic}}",
  variables: [],
  tags: ["kanban"],
  folderId: null,
  isFavorite: false,
  isPinned: false,
  version: 1,
  currentVersion: 1,
  usageCount: 0,
  createdAt: "2026-05-29T00:00:00.000Z",
  updatedAt: "2026-05-29T00:00:00.000Z",
};

async function renderKanbanView(
  override: Partial<Prompt> = {},
  highlightTerms: string[] = [],
) {
  const merged = { ...prompt, ...override };
  // Populate the detail cache so the card renders content from the cache.
  // 填充详情缓存，卡片从缓存渲染内容。
  usePromptStore.setState({
    kanbanColumns: 3,
    promptDetailCache: { [merged.id]: merged },
    selectedIds: [],
    isBatchSelectionActive: false,
  });
  const result = await renderWithI18n(
    <PromptKanbanView
      prompts={[merged]}
      highlightTerms={highlightTerms}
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

  await act(async () => {
    await Promise.resolve();
  });

  return result;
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

describe("PromptKanbanView", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("highlights the original title and description on the board", async () => {
    await renderKanbanView(
      { title: "Cafe\u0301 noir", description: "A CAFÉ" },
      ["café"],
    );

    const card = screen.getByRole("article");
    expect(card.querySelector("h3 span[class]")?.textContent).toBe("Cafe\u0301");
    expect(card.querySelector("p span[class]")?.textContent).toBe("CAFÉ");

    fireEvent.click(screen.getByRole("button", { name: "Pin" }));
    const pinnedCard = screen.getByRole("article");
    expect(pinnedCard.querySelector("h3 span[class]")?.textContent).toBe("Cafe\u0301");
  });

  it("exposes explicit accessible names for icon-only card actions", async () => {
    await renderKanbanView();

    expect(screen.getByRole("button", { name: "Pin" })).toHaveAttribute(
      "aria-label",
      "Pin",
    );
    expect(
      screen.getByRole("button", { name: "Add to Favorites" }),
    ).toHaveAttribute("aria-label", "Add to Favorites");
    expect(screen.getByRole("button", { name: "Copy Prompt" })).toHaveAttribute(
      "aria-label",
      "Copy Prompt",
    );
    expect(screen.getByRole("button", { name: "Edit" })).toHaveAttribute(
      "aria-label",
      "Edit",
    );
    expect(screen.getByRole("button", { name: "AI Test" })).toHaveAttribute(
      "aria-label",
      "AI Test",
    );
  });

  it("keeps rendered kanban actions from submitting surrounding forms", async () => {
    const handleSubmit = vi.fn();

    await renderWithI18n(
      <form
        onSubmit={(event) => {
          event.preventDefault();
          handleSubmit();
        }}
      >
        <PromptKanbanView
          prompts={[prompt]}
          onSelect={vi.fn()}
          onToggleFavorite={vi.fn()}
          onCopy={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onAiTest={vi.fn()}
          onVersionHistory={vi.fn()}
          onViewDetail={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </form>,
      { language: "en" },
    );

    await act(async () => {
      await Promise.resolve();
    });

    const buttons = Array.from(document.body.querySelectorAll("button"));
    const implicitButtonMarkup = buttons
      .filter((button) => button.getAttribute("type") !== "button")
      .map((button) => button.outerHTML);
    const exposedIconMarkup = buttons
      .flatMap((button) => Array.from(button.querySelectorAll("svg")))
      .filter((icon) => !hasHiddenSvgAncestor(icon))
      .map((icon) => icon.outerHTML);

    expect(implicitButtonMarkup, implicitButtonMarkup.join("\n")).toHaveLength(
      0,
    );
    expect(exposedIconMarkup, exposedIconMarkup.join("\n")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Copy Prompt" }));

    expect(handleSubmit).not.toHaveBeenCalled();
  });

  it("exposes disclosure state for the pinned section", async () => {
    await renderKanbanView();

    fireEvent.click(screen.getByRole("button", { name: "Pin" }));

    const pinnedSectionToggle = screen.getByRole("button", {
      name: /Pinned Prompts/,
    });
    expect(pinnedSectionToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: "Unpin" })).toHaveAttribute(
      "aria-label",
      "Unpin",
    );

    fireEvent.click(pinnedSectionToggle);

    expect(pinnedSectionToggle).toHaveAttribute("aria-expanded", "false");
  });

  it("exposes accessible names for pinned bulk actions", async () => {
    await renderKanbanView();

    fireEvent.click(screen.getByRole("button", { name: "Pin" }));

    const expandAllButton = screen.getByRole("button", { name: "Expand All" });
    expect(expandAllButton).toHaveAttribute("aria-label", "Expand All");
    expect(screen.getByRole("button", { name: "Clear All" })).toHaveAttribute(
      "aria-label",
      "Clear All",
    );

    fireEvent.click(expandAllButton);

    expect(
      screen.getByRole("button", { name: "Collapse All" }),
    ).toHaveAttribute("aria-label", "Collapse All");
  });

  it("normalizes default-value variables in card badges", async () => {
    await renderKanbanView({
      systemPrompt: "Act as {{ role : planner }}.",
      userPrompt: "Summarize {{topic:release notes}} for {{role}}.",
    });

    expect(screen.getByText("{{role}}")).toBeInTheDocument();
    expect(screen.getByText("{{topic}}")).toBeInTheDocument();
    expect(
      screen.queryByText("{{topic:release notes}}"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("{{ role : planner }}")).not.toBeInTheDocument();
  });

  it("copies system prompt from kanban card with toast feedback without bubbling card click", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    useSettingsStore.setState({ showCopyNotification: true });

    const onCopy = vi.fn();
    const onViewDetail = vi.fn();
    const onContainerClick = vi.fn();
    const bilingualPrompt: Prompt = {
      ...prompt,
      systemPrompt: "你是中文系统助手。",
      systemPromptEn: "You are an English system assistant.",
    };

    usePromptStore.setState({
      kanbanColumns: 3,
      promptDetailCache: { [bilingualPrompt.id]: bilingualPrompt },
      selectedIds: [],
      isBatchSelectionActive: false,
    });

    await renderWithI18n(
      <ToastProvider>
        <div onClick={onContainerClick}>
          <PromptKanbanView
            prompts={[bilingualPrompt]}
            onSelect={vi.fn()}
            onToggleFavorite={vi.fn()}
            onCopy={onCopy}
            onEdit={vi.fn()}
            onDelete={vi.fn()}
            onAiTest={vi.fn()}
            onVersionHistory={vi.fn()}
            onViewDetail={onViewDetail}
            onContextMenu={vi.fn()}
          />
        </div>
      </ToastProvider>,
      { language: "en" },
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(
      screen.getByText("You are an English system assistant."),
    ).toBeInTheDocument();

    const copySystemButton = screen.getByRole("button", {
      name: "Copy System Prompt",
    });
    expect(copySystemButton).toHaveAttribute("aria-label", "Copy System Prompt");

    fireEvent.click(copySystemButton);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "You are an English system assistant.",
      );
    });
    expect(
      await screen.findByRole("button", { name: "Copied" }),
    ).toBeInTheDocument();
    expect(await screen.findByText("Copied to clipboard")).toBeInTheDocument();
    expect(onViewDetail).not.toHaveBeenCalled();
    expect(onCopy).not.toHaveBeenCalled();
    expect(onContainerClick).not.toHaveBeenCalled();
  });

  it("copies localized Chinese system prompt in zh mode and hides copy button when system prompt is empty", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    useSettingsStore.setState({ showCopyNotification: true });

    const bilingualPrompt: Prompt = {
      ...prompt,
      systemPrompt: "你是中文系统助手。",
      systemPromptEn: "You are an English system assistant.",
    };

    usePromptStore.setState({
      kanbanColumns: 3,
      promptDetailCache: { [bilingualPrompt.id]: bilingualPrompt },
      selectedIds: [],
      isBatchSelectionActive: false,
    });

    const { unmount } = await renderWithI18n(
      <ToastProvider>
        <PromptKanbanView
          prompts={[bilingualPrompt]}
          onSelect={vi.fn()}
          onToggleFavorite={vi.fn()}
          onCopy={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onAiTest={vi.fn()}
          onVersionHistory={vi.fn()}
          onViewDetail={vi.fn()}
          onContextMenu={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByRole("button", { name: "复制系统提示词" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("你是中文系统助手。");
    });
    expect(await screen.findByText("已复制到剪贴板")).toBeInTheDocument();
    unmount();

    await renderKanbanView({ systemPrompt: "", systemPromptEn: "" });
    expect(
      screen.queryByRole("button", { name: "Copy System Prompt" }),
    ).not.toBeInTheDocument();
  });

  it("displays createdAt on kanban cards when sorted by createdAt and updatedAt otherwise", async () => {
    const createdAt = "2026-01-12T12:00:00.000Z";
    const updatedAt = "2026-06-22T12:00:00.000Z";

    usePromptStore.setState({
      sortBy: "createdAt",
      sortOrder: "desc",
    });

    await renderKanbanView({
      createdAt,
      updatedAt,
    });

    const createdDateNode = screen.getByTestId("kanban-card-date");
    expect(createdDateNode).toHaveAttribute("data-date-field", "createdAt");
    expect(createdDateNode).toHaveTextContent(
      new Date(createdAt).toLocaleDateString(),
    );

    act(() => {
      usePromptStore.setState({
        sortBy: "updatedAt",
        sortOrder: "desc",
      });
    });

    const updatedDateNode = screen.getByTestId("kanban-card-date");
    expect(updatedDateNode).toHaveAttribute("data-date-field", "updatedAt");
    expect(updatedDateNode).toHaveTextContent(
      new Date(updatedAt).toLocaleDateString(),
    );
  });
});
