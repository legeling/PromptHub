import { act, render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PromptListHeader } from "../../../src/renderer/components/prompt/PromptListHeader";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";

function resetStore() {
  // Reset only the slice fields the header reads / writes — calling actions
  // directly rather than poking internals.
  const store = usePromptStore.getState();
  store.setViewMode("card");
  store.exitBatchSelection();
  store.setSort("updatedAt", "desc");
  store.setSearchQuery("");
  store.setGalleryImageSize("medium");
  store.setKanbanColumns(3);
}

describe("PromptListHeader", () => {
  beforeEach(() => {
    resetStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows the prompt count", () => {
    render(<PromptListHeader count={42} />);
    // The count is interpolated through i18n; assert the number appears.
    expect(screen.getByText(/42/)).toBeInTheDocument();
  });

  it("disables multi-select for an empty collection", () => {
    render(<PromptListHeader count={0} />);
    expect(screen.getByRole("button", { name: "Multi-select" })).toBeDisabled();
  });

  it("retains a cancellation entry if an empty selection loses all rows", () => {
    const { rerender } = render(<PromptListHeader count={1} />);
    fireEvent.click(screen.getByRole("button", { name: "Multi-select" }));
    expect(usePromptStore.getState().isBatchSelectionActive).toBe(true);
    rerender(<PromptListHeader count={0} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(usePromptStore.getState().isBatchSelectionActive).toBe(false);
    expect(screen.getByRole("button", { name: "Multi-select" })).toBeDisabled();
  });

  it("does not attach outside-click listeners while the sort menu is closed", () => {
    const addListenerSpy = vi.spyOn(document, "addEventListener");

    render(<PromptListHeader count={3} />);

    const mousedownCalls = addListenerSpy.mock.calls.filter(
      ([eventName]) => eventName === "mousedown",
    );
    expect(mousedownCalls).toHaveLength(0);
  });

  it("attaches the outside-click listener only while the sort menu is open", () => {
    const addListenerSpy = vi.spyOn(document, "addEventListener");
    const removeListenerSpy = vi.spyOn(document, "removeEventListener");

    render(<PromptListHeader count={3} />);
    const triggerButton = screen.getByRole("button", {
      name: "Sort: Recently Updated",
    });
    expect(triggerButton).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(triggerButton);
    expect(triggerButton).toHaveAttribute("aria-expanded", "true");

    const mousedownCalls = addListenerSpy.mock.calls.filter(
      ([eventName]) => eventName === "mousedown",
    );
    expect(mousedownCalls).toHaveLength(1);

    fireEvent.mouseDown(document.body);

    expect(removeListenerSpy.mock.calls).toContainEqual([
      "mousedown",
      mousedownCalls[0][1],
    ]);
  });

  it("opens the sort menu and selects a different option", () => {
    render(<PromptListHeader count={3} />);
    // The summary button shows the currently-selected sort label.
    const triggerButton = screen.getByRole("button", {
      name: "Sort: Recently Updated",
    });
    fireEvent.click(triggerButton);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(
      screen.getByRole("menuitemradio", { name: "Recently Updated" }),
    ).toHaveAttribute("aria-checked", "true");

    // The "title asc" option should now be visible.
    const titleAscOption = screen.getByRole("menuitemradio", {
      name: "Title A-Z",
    });
    fireEvent.click(titleAscOption);

    expect(usePromptStore.getState().sortBy).toBe("title");
    expect(usePromptStore.getState().sortOrder).toBe("asc");
  });

  it("updates sort key and order atomically", () => {
    const setSortSpy = vi.spyOn(usePromptStore.getState(), "setSort");

    render(<PromptListHeader count={3} />);

    fireEvent.click(
      screen.getByRole("button", { name: "Sort: Recently Updated" }),
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Title Z-A" }));

    expect(setSortSpy).toHaveBeenCalledWith("title", "desc");
    expect(usePromptStore.getState().sortBy).toBe("title");
    expect(usePromptStore.getState().sortOrder).toBe("desc");
  });

  it("offers distinct updatedAt and createdAt sort options and preserves createdAt across view switches", () => {
    render(<PromptListHeader count={3} />);

    fireEvent.click(
      screen.getByRole("button", { name: "Sort: Recently Updated" }),
    );

    expect(
      screen.getByRole("menuitemradio", { name: "Recently Updated" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("menuitemradio", { name: "Oldest Updated" }),
    ).toBeInTheDocument();
    const createdNewest = screen.getByRole("menuitemradio", {
      name: "Newest Created",
    });
    const createdOldest = screen.getByRole("menuitemradio", {
      name: "Oldest Created",
    });
    expect(createdNewest).toBeInTheDocument();
    expect(createdOldest).toBeInTheDocument();

    fireEvent.click(createdNewest);
    expect(usePromptStore.getState().sortBy).toBe("createdAt");
    expect(usePromptStore.getState().sortOrder).toBe("desc");
    expect(
      screen.getByRole("button", { name: "Sort: Newest Created" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Gallery View" }));
    fireEvent.click(screen.getByRole("button", { name: "Kanban View" }));
    fireEvent.click(screen.getByRole("button", { name: "List View" }));
    expect(usePromptStore.getState().sortBy).toBe("createdAt");
    expect(usePromptStore.getState().sortOrder).toBe("desc");

    fireEvent.click(
      screen.getByRole("button", { name: "Sort: Newest Created" }),
    );
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: "Oldest Created" }),
    );
    expect(usePromptStore.getState().sortBy).toBe("createdAt");
    expect(usePromptStore.getState().sortOrder).toBe("asc");
    expect(
      screen.getByRole("button", { name: "Sort: Oldest Created" }),
    ).toBeInTheDocument();
  });

  it("offers child-count sorting options", () => {
    render(<PromptListHeader count={3} />);

    fireEvent.click(
      screen.getByRole("button", { name: "Sort: Recently Updated" }),
    );

    const childCountDescOption = screen.getByRole("menuitemradio", {
      name: "Node Count (High to Low)",
    });
    expect(
      screen.getByRole("menuitemradio", {
        name: "Node Count (Low to High)",
      }),
    ).toBeInTheDocument();

    fireEvent.click(childCountDescOption);

    expect(usePromptStore.getState().sortBy).toBe("childCount");
    expect(usePromptStore.getState().sortOrder).toBe("desc");
  });

  it("switches view mode to gallery and reveals the size picker", () => {
    render(<PromptListHeader count={1} />);
    const cardToggle = screen.getByRole("button", { name: "Card View" });
    const galleryToggle = screen.getByRole("button", { name: "Gallery View" });

    expect(cardToggle).toHaveAttribute("aria-pressed", "true");
    expect(galleryToggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(galleryToggle);

    expect(usePromptStore.getState().viewMode).toBe("gallery");
    expect(galleryToggle).toHaveAttribute("aria-pressed", "true");

    // S / M / L size buttons appear when in gallery mode.
    expect(
      screen.getByRole("button", { name: "Small thumbnails" }),
    ).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.getByRole("button", { name: "Medium thumbnails" }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByRole("button", { name: "Large thumbnails" }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("switches view mode to kanban and reveals the column picker", () => {
    render(<PromptListHeader count={1} />);
    const kanbanToggle = screen.getByRole("button", { name: "Kanban View" });

    expect(kanbanToggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(kanbanToggle);

    expect(usePromptStore.getState().viewMode).toBe("kanban");
    expect(kanbanToggle).toHaveAttribute("aria-pressed", "true");

    expect(screen.getByRole("button", { name: "2 Columns" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByRole("button", { name: "3 Columns" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "4 Columns" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  it("displays relevance sort indicator during active search and restores prior sort when cleared", () => {
    const store = usePromptStore.getState();
    store.setSort("title", "asc");

    const { rerender } = render(<PromptListHeader count={5} />);

    // 非搜索态：显示用户原本的标题排序下拉
    const sortButton = screen.getByRole("button", {
      name: "Sort: Title A-Z",
    });
    expect(sortButton).toBeInTheDocument();
    fireEvent.click(sortButton);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    // 激活搜索态：自动关闭排序下拉，展示「相关度」排序状态与恢复提示，且不篡改原排序配置
    act(() => {
      usePromptStore.getState().setSearchQuery("cyberpunk");
    });
    rerender(<PromptListHeader count={2} />);

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Sort: Title A-Z" }),
    ).not.toBeInTheDocument();

    const relevanceBadge = screen.getByTestId(
      "prompt-sort-relevance-indicator",
    );
    expect(relevanceBadge).toHaveTextContent("Relevance");
    expect(relevanceBadge).toHaveAttribute("aria-label", "Sort: Relevance");
    expect(relevanceBadge).toHaveAttribute(
      "title",
      "Sorted by relevance while searching. Clearing search restores Title A-Z.",
    );
    expect(usePromptStore.getState().sortBy).toBe("title");
    expect(usePromptStore.getState().sortOrder).toBe("asc");

    // 退搜（或仅剩空白）：立刻恢复用户原有的排序按钮与排序状态
    act(() => {
      usePromptStore.getState().setSearchQuery("   ");
    });
    rerender(<PromptListHeader count={5} />);

    expect(
      screen.queryByTestId("prompt-sort-relevance-indicator"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Sort: Title A-Z" }),
    ).toBeInTheDocument();
    expect(usePromptStore.getState().sortBy).toBe("title");
    expect(usePromptStore.getState().sortOrder).toBe("asc");
  });
});
