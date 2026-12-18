import { act, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, Prompt, PromptSummary } from "@prompthub/shared/types";

import { PromptCard } from "../../../src/renderer/components/layout/MainContent";
import { PromptWorkspaceCardRoute } from "../../../src/renderer/components/layout/PromptWorkspaceCardRoute";
import { PromptWorkspaceProvider } from "../../../src/renderer/components/layout/PromptWorkspaceContext";
import { usePromptWorkspaceController } from "../../../src/renderer/components/layout/usePromptWorkspaceController";
import { PromptTableView } from "../../../src/renderer/components/prompt/PromptTableView";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useFolderStore } from "../../../src/renderer/stores/folder.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const TIMESTAMP_ISO = "2026-12-18T00:00:00.000Z";
const FULLTEXT_DEBOUNCE_MS = 150;
const INITIAL_GET_DETAIL = usePromptStore.getState().getPromptDetail;

function createFolder(
  id: string,
  name: string,
  overrides: Partial<Folder> = {},
): Folder {
  return {
    id,
    name,
    order: 0,
    isPrivate: false,
    hideInAll: false,
    createdAt: TIMESTAMP_ISO,
    updatedAt: TIMESTAMP_ISO,
    ...overrides,
  };
}

function createPromptSummary(
  id: string,
  title: string,
  overrides: Partial<PromptSummary> = {},
): PromptSummary {
  return {
    id,
    title,
    description: "",
    tags: [],
    folderId: "folder-public",
    promptType: "text",
    isFavorite: false,
    isPinned: false,
    usageCount: 0,
    version: 1,
    currentVersion: 1,
    createdAt: TIMESTAMP_ISO,
    updatedAt: TIMESTAMP_ISO,
    ...overrides,
  };
}

function createFullPrompt(
  id: string,
  title: string,
  overrides: Partial<Prompt> = {},
): Prompt {
  return {
    ...createPromptSummary(id, title, overrides),
    systemPrompt: `System for ${title}`,
    userPrompt: `User body for ${title}`,
    variables: [],
    ...overrides,
  };
}

function PromptCardRouteHarness() {
  const controller = usePromptWorkspaceController();
  return (
    <PromptWorkspaceProvider value={controller}>
      <PromptWorkspaceCardRoute />
    </PromptWorkspaceProvider>
  );
}

function resetStores() {
  usePromptStore.setState({
    prompts: [],
    promptDetailCache: {},
    relations: [],
    outputFormatItems: [],
    searchQuery: "",
    selectedId: null,
    selectedIds: [],
    isBatchSelectionActive: false,
    lastSelectedId: null,
    filterTags: [],
    promptTypeFilter: "all",
    sortBy: "updatedAt",
    sortOrder: "desc",
    viewMode: "card",
    getPromptDetail: INITIAL_GET_DETAIL,
  });
  useFolderStore.setState({
    folders: [
      createFolder("folder-public", "Public"),
      createFolder("folder-private", "Private Vault", { isPrivate: true }),
      createFolder("folder-hidden", "Archive", { hideInAll: true }),
    ],
    selectedFolderId: null,
    unlockedFolderIds: new Set<string>(),
  });
  useSettingsStore.setState({
    renderMarkdown: false,
    showCopyNotification: false,
  });
  useUIStore.setState({
    viewMode: "prompt",
    showHiddenFoldersInAll: false,
  });
}

describe("search match source micro-badge UI (card & table)", () => {
  beforeEach(() => {
    localStorage.removeItem("prompthub-table-config");
    resetStores();
  });

  afterEach(() => {
    localStorage.removeItem("prompthub-table-config");
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetStores();
  });

  it("renders a single micro-badge on PromptCard for content, tag, or description matches and hides it when null", async () => {
    const sample = createPromptSummary("p-card-1", "General Template", {
      description: "Reusable outline",
      tags: ["writing"],
    });

    const baseProps = {
      prompt: sample,
      depth: 0,
      childCount: 0,
      isCollapsed: false,
      isSelected: false,
      isDragging: false,
      isDropTarget: false,
      dropPosition: null,
      onSelect: vi.fn(),
      onDoubleClick: vi.fn(),
      onContextMenu: vi.fn(),
      onDragStart: vi.fn(),
      onDragEnd: vi.fn(),
      onDragOver: vi.fn(),
      onDragEnter: vi.fn(),
      onDragLeave: vi.fn(),
      onDrop: vi.fn(),
      onToggleCollapse: vi.fn(),
      highlightTerms: ["cyberpunk"],
    };

    const { rerender } = await renderWithI18n(
      <PromptCard {...baseProps} searchMatchSource="content" />,
      { language: "zh" },
    );

    const contentBadge = screen.getByTestId("prompt-card-search-match-source");
    expect(contentBadge).toHaveAttribute("data-match-source", "content");
    expect(contentBadge).toHaveTextContent("正文命中");

    rerender(<PromptCard {...baseProps} searchMatchSource="tag" />);
    const tagBadge = screen.getByTestId("prompt-card-search-match-source");
    expect(tagBadge).toHaveAttribute("data-match-source", "tag");
    expect(tagBadge).toHaveTextContent("标签命中");

    rerender(<PromptCard {...baseProps} searchMatchSource="description" />);
    const descBadge = screen.getByTestId("prompt-card-search-match-source");
    expect(descBadge).toHaveAttribute("data-match-source", "description");
    expect(descBadge).toHaveTextContent("描述命中");

    rerender(<PromptCard {...baseProps} searchMatchSource={null} />);
    expect(
      screen.queryByTestId("prompt-card-search-match-source"),
    ).not.toBeInTheDocument();
  });

  it("shows table title-cell micro-badges for non-title matches, omits them for title matches and non-search state", async () => {
    const titlePrompt = createFullPrompt("p-tbl-title", "Cyberpunk Hero", {
      description: "Regular description",
      tags: ["hero"],
    });
    const descPrompt = createFullPrompt("p-tbl-desc", "City Poster", {
      description: "Cyberpunk rain street",
      tags: ["poster"],
    });
    const tagPrompt = createFullPrompt("p-tbl-tag", "Color Palette", {
      description: "Lighting mood",
      tags: ["cyberpunk"],
    });
    const contentPrompt = createFullPrompt("p-tbl-content", "Base Frame", {
      description: "General helper",
      tags: ["misc"],
      userPrompt: "Draw a cyberpunk alley",
    });

    const allRows = [titlePrompt, descPrompt, tagPrompt, contentPrompt];
    usePromptStore.setState({
      promptDetailCache: Object.fromEntries(
        allRows.map((item) => [item.id, item]),
      ),
      searchQuery: "cyberpunk",
    });

    const fullTextMatchedIds = new Set([
      titlePrompt.id,
      descPrompt.id,
      tagPrompt.id,
      contentPrompt.id,
    ]);

    const { rerender } = await renderWithI18n(
      <PromptTableView
        prompts={allRows}
        highlightTerms={["cyberpunk"]}
        searchQuery="cyberpunk"
        fullTextMatchedIds={fullTextMatchedIds}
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

    const badges = screen.getAllByTestId("prompt-table-search-match-source");
    expect(badges).toHaveLength(3);

    const titleRow = screen.getByTitle("Cyberpunk Hero").closest("tr");
    const descRow = screen.getByTitle("City Poster").closest("tr");
    const tagRow = screen.getByTitle("Color Palette").closest("tr");
    const contentRow = screen.getByTitle("Base Frame").closest("tr");

    expect(titleRow).not.toBeNull();
    expect(descRow).not.toBeNull();
    expect(tagRow).not.toBeNull();
    expect(contentRow).not.toBeNull();

    if (titleRow) {
      expect(
        within(titleRow).queryByTestId("prompt-table-search-match-source"),
      ).not.toBeInTheDocument();
    }
    if (descRow) {
      const badge = within(descRow).getByTestId(
        "prompt-table-search-match-source",
      );
      expect(badge).toHaveAttribute("data-match-source", "description");
      expect(badge).toHaveTextContent("In description");
    }
    if (tagRow) {
      const badge = within(tagRow).getByTestId(
        "prompt-table-search-match-source",
      );
      expect(badge).toHaveAttribute("data-match-source", "tag");
      expect(badge).toHaveTextContent("In tags");
    }
    if (contentRow) {
      const badge = within(contentRow).getByTestId(
        "prompt-table-search-match-source",
      );
      expect(badge).toHaveAttribute("data-match-source", "content");
      expect(badge).toHaveTextContent("In content");
    }

    // 退出搜索后所有微标签立即消失
    usePromptStore.setState({ searchQuery: "" });
    rerender(
      <PromptTableView
        prompts={allRows}
        highlightTerms={[]}
        searchQuery=""
        fullTextMatchedIds={undefined}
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
      screen.queryByTestId("prompt-table-search-match-source"),
    ).not.toBeInTheDocument();
  });

  it("integrates workspace card route with searchIds without extra detail fetches and excludes private/hidden folders", async () => {
    vi.useFakeTimers();

    const searchIdsMock = vi.fn<(keyword: string) => Promise<string[]>>();
    searchIdsMock.mockResolvedValue([
      "p-route-title",
      "p-route-body",
      "p-route-private",
      "p-route-hidden",
    ]);

    installWindowMocks({
      api: {
        prompt: {
          searchIds: searchIdsMock,
        },
      },
    });

    const getDetailSpy = vi.fn<(id: string) => Promise<Prompt | null>>();
    getDetailSpy.mockResolvedValue(null);

    const routePrompts: PromptSummary[] = [
      createPromptSummary("p-route-title", "Nebula Guide"),
      createPromptSummary("p-route-desc", "Atmosphere Reference", {
        description: "Soft nebula glow",
      }),
      createPromptSummary("p-route-tag", "Lighting Notes", {
        tags: ["nebula"],
      }),
      createPromptSummary("p-route-body", "Plain Note"),
      createPromptSummary("p-route-private", "Vault Note", {
        folderId: "folder-private",
      }),
      createPromptSummary("p-route-hidden", "Archived Note", {
        folderId: "folder-hidden",
      }),
    ];

    usePromptStore.setState({
      prompts: routePrompts,
      searchQuery: "nebula",
      sortBy: "title",
      sortOrder: "asc",
      getPromptDetail: getDetailSpy,
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptCardRouteHarness />
      </ToastProvider>,
      { language: "zh" },
    );

    // 触发 150ms 防抖全文 ID 检索
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FULLTEXT_DEBOUNCE_MS);
    });

    // 确认仅调用 1 次 searchIds，且未为了判定命中来源调用任何 getPromptDetail
    expect(searchIdsMock).toHaveBeenCalledTimes(1);
    expect(searchIdsMock).toHaveBeenCalledWith("nebula");
    expect(getDetailSpy).not.toHaveBeenCalled();

    // 排序栏显示相关度排序标识
    const relevanceIndicator = screen.getByTestId(
      "prompt-sort-relevance-indicator",
    );
    expect(relevanceIndicator).toHaveTextContent("相关度排序");

    // 计数与可见卡片严格排除上锁私密与 hideInAll 目录（仅 4 条公开命中）
    expect(screen.getByText(/4/)).toBeInTheDocument();
    expect(screen.queryByText("Vault Note")).not.toBeInTheDocument();
    expect(screen.queryByText("Archived Note")).not.toBeInTheDocument();

    // 验证卡片视图真实渲染的 3 个非标题命中来源微标签与标题命中卡片无微标签
    const titleCard = screen.getByRole("button", { name: "Nebula Guide" });
    const descCard = screen.getByRole("button", {
      name: "Atmosphere Reference",
    });
    const tagCard = screen.getByRole("button", { name: "Lighting Notes" });
    const bodyCard = screen.getByRole("button", { name: "Plain Note" });

    expect(
      within(titleCard).queryByTestId("prompt-card-search-match-source"),
    ).not.toBeInTheDocument();
    expect(
      within(descCard).getByTestId("prompt-card-search-match-source"),
    ).toHaveTextContent("描述命中");
    expect(
      within(tagCard).getByTestId("prompt-card-search-match-source"),
    ).toHaveTextContent("标签命中");
    expect(
      within(bodyCard).getByTestId("prompt-card-search-match-source"),
    ).toHaveTextContent("正文命中");

    // 清理搜索后，相关度排序标识消失、恢复原排序按钮，且无任何命中来源微标签
    await act(async () => {
      usePromptStore.getState().setSearchQuery("");
    });

    expect(
      screen.queryByTestId("prompt-sort-relevance-indicator"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "排序: 标题 A-Z" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("prompt-card-search-match-source"),
    ).not.toBeInTheDocument();
  });
});
