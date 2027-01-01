import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseAdapter, SCHEMA } from "@prompthub/db";
import type { Folder, Prompt, PromptSummary } from "@prompthub/shared/types";

import { PromptDB } from "../../../src/main/database/prompt";
import { PromptCard } from "../../../src/renderer/components/layout/MainContent";
import { PromptWorkspaceCardRoute } from "../../../src/renderer/components/layout/PromptWorkspaceCardRoute";
import { PromptWorkspaceProvider } from "../../../src/renderer/components/layout/PromptWorkspaceContext";
import { usePromptWorkspaceController } from "../../../src/renderer/components/layout/usePromptWorkspaceController";
import { PromptGalleryView } from "../../../src/renderer/components/prompt/PromptGalleryView";
import { PromptTableView } from "../../../src/renderer/components/prompt/PromptTableView";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { getPromptSearchExplainSource } from "../../../src/renderer/services/prompt-filter";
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
    cleanup();
    localStorage.removeItem("prompthub-table-config");
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetStores();
  });

  it("highlights the matching NFD title after filtering the card list", async () => {
    const sample = createFullPrompt("unicode", "CAFE\u0301 Test");
    usePromptStore.setState({
      prompts: [sample],
      searchQuery: "CAFÉ",
      promptDetailCache: { [sample.id]: sample },
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptCardRouteHarness />
      </ToastProvider>,
      { language: "en" },
    );

    const title = screen.getByTestId("prompt-card-title");
    expect(title.textContent).toBe(sample.title);
    expect(title.querySelector("span[class]")?.textContent).toBe("CAFE\u0301");
    expect(screen.queryByTestId("prompt-card-search-match-source")).toBeNull();
  });

  it.each([
    { name: "gallery", View: PromptGalleryView },
    { name: "table", View: PromptTableView },
  ])("highlights NFC titles for NFD queries in the $name", async ({ View }) => {
    const sample = createFullPrompt("accent", "A Café");
    usePromptStore.setState({
      promptDetailCache: { [sample.id]: sample },
    });

    await renderWithI18n(
      <View
        prompts={[sample]}
        highlightTerms={["cafe\u0301"]}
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

    const title = screen.getByTitle(sample.title);
    expect(title.textContent).toBe(sample.title);
    expect(title.querySelector("span[class]")?.textContent).toBe("Café");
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
    expect(contentBadge).toHaveTextContent("正文或备注");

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
      expect(badge).toHaveTextContent("In content or notes");
    }

    // 退出搜索后所有微标签立即消失
    act(() => {
      usePromptStore.setState({ searchQuery: "" });
    });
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
    ).toHaveTextContent("正文或备注");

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

  it("labels notes-only and body-only SQLite searchIds matches accurately as content-or-notes across card and table views", async () => {
    vi.useFakeTimers();

    const rawDb = new DatabaseAdapter(":memory:");
    rawDb.exec(SCHEMA);
    const promptDb = new PromptDB(rawDb);

    try {
      const titlePrompt = promptDb.create({
        title: "星云发布清单",
        description: "常规描述",
        userPrompt: "普通正文内容",
        notes: "",
        tags: ["发布"],
      });
      const bodyOnlyPrompt = promptDb.create({
        title: "镜头参数模板",
        description: "常规描述",
        userPrompt: "生成星云光效电影画面",
        notes: "",
        tags: ["视觉"],
      });
      const notesOnlyPrompt = promptDb.create({
        title: "复盘模板",
        description: "常规描述",
        userPrompt: "普通正文内容",
        notes: "仅备注记录星云专题复盘要点",
        tags: ["复盘"],
      });

      const summaries = promptDb.getAllMeta();
      const matchedIds = promptDb.searchIds("星云");
      const matchedIdSet = new Set(matchedIds);

      expect(matchedIds.slice().sort()).toEqual(
        [titlePrompt.id, bodyOnlyPrompt.id, notesOnlyPrompt.id].sort(),
      );

      const summaryById = new Map(summaries.map((item) => [item.id, item]));
      const titleSummary = summaryById.get(titlePrompt.id);
      const bodySummary = summaryById.get(bodyOnlyPrompt.id);
      const notesSummary = summaryById.get(notesOnlyPrompt.id);

      expect(titleSummary).toBeDefined();
      expect(bodySummary).toBeDefined();
      expect(notesSummary).toBeDefined();

      if (titleSummary && bodySummary && notesSummary) {
        expect(
          getPromptSearchExplainSource(titleSummary, "星云", matchedIdSet),
        ).toBeNull();
        expect(
          getPromptSearchExplainSource(bodySummary, "星云", matchedIdSet),
        ).toBe("content");
        expect(
          getPromptSearchExplainSource(notesSummary, "星云", matchedIdSet),
        ).toBe("content");
      }

      // 1) 卡片列表视图：真实接入 PromptDB.searchIds，不触发详情正文拉取
      const searchIdsSpy = vi.fn<(keyword: string) => Promise<string[]>>(
        (keyword) => Promise.resolve(promptDb.searchIds(keyword)),
      );
      installWindowMocks({
        api: {
          prompt: {
            searchIds: searchIdsSpy,
          },
        },
      });

      const getDetailSpy = vi.fn<(id: string) => Promise<Prompt | null>>();
      getDetailSpy.mockResolvedValue(null);

      usePromptStore.setState({
        prompts: summaries,
        searchQuery: "星云",
        getPromptDetail: getDetailSpy,
      });

      const cardRender = await renderWithI18n(
        <ToastProvider>
          <PromptCardRouteHarness />
        </ToastProvider>,
        { language: "zh" },
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(FULLTEXT_DEBOUNCE_MS);
      });

      expect(searchIdsSpy).toHaveBeenCalledTimes(1);
      expect(searchIdsSpy).toHaveBeenCalledWith("星云");
      expect(getDetailSpy).not.toHaveBeenCalled();

      const titleCard = screen.getByRole("button", { name: "星云发布清单" });
      const bodyCard = screen.getByRole("button", { name: "镜头参数模板" });
      const notesCard = screen.getByRole("button", { name: "复盘模板" });

      expect(
        within(titleCard).queryByTestId("prompt-card-search-match-source"),
      ).not.toBeInTheDocument();
      expect(
        within(bodyCard).getByTestId("prompt-card-search-match-source"),
      ).toHaveTextContent("正文或备注");
      expect(
        within(notesCard).getByTestId("prompt-card-search-match-source"),
      ).toHaveTextContent("正文或备注");

      cardRender.unmount();

      // 2) 表格视图：同样基于真实摘要投影与 searchIds 结果展示合并来源文案
      usePromptStore.setState({
        promptDetailCache: {
          [titlePrompt.id]: titlePrompt,
          [bodyOnlyPrompt.id]: bodyOnlyPrompt,
          [notesOnlyPrompt.id]: notesOnlyPrompt,
        },
        searchQuery: "星云",
      });

      await renderWithI18n(
        <PromptTableView
          prompts={summaries}
          highlightTerms={["星云"]}
          searchQuery="星云"
          fullTextMatchedIds={matchedIdSet}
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
        { language: "zh" },
      );

      const titleRow = screen.getByTitle("星云发布清单").closest("tr");
      const bodyRow = screen.getByTitle("镜头参数模板").closest("tr");
      const notesRow = screen.getByTitle("复盘模板").closest("tr");

      expect(titleRow).not.toBeNull();
      expect(bodyRow).not.toBeNull();
      expect(notesRow).not.toBeNull();

      if (titleRow) {
        expect(
          within(titleRow).queryByTestId("prompt-table-search-match-source"),
        ).not.toBeInTheDocument();
      }
      if (bodyRow) {
        const badge = within(bodyRow).getByTestId(
          "prompt-table-search-match-source",
        );
        expect(badge).toHaveAttribute("data-match-source", "content");
        expect(badge).toHaveTextContent("正文或备注");
      }
      if (notesRow) {
        const badge = within(notesRow).getByTestId(
          "prompt-table-search-match-source",
        );
        expect(badge).toHaveAttribute("data-match-source", "content");
        expect(badge).toHaveTextContent("正文或备注");
      }
    } finally {
      rawDb.close();
    }
  });

  it("keeps table titles clickable with full badge tooltip semantics across narrow 160px/180px/300px widths, thumbnails, and parent-child rows", async () => {
    const parentPrompt = createFullPrompt(
      "p-narrow-parent",
      "Very Long Parent Prompt Title For Narrow Column Verification",
      {
        description: "Regular description",
        tags: ["parent"],
        userPrompt: "Focus keyword inside body",
      },
    );
    const childImagePrompt = createFullPrompt("p-narrow-child", "Notes Only", {
      parentId: parentPrompt.id,
      promptType: "image",
      images: ["cover.png"],
      description: "Regular description",
      tags: ["visual"],
      userPrompt: "Plain body",
      notes: "Focus keyword inside notes only",
    });

    const rows = [parentPrompt, childImagePrompt];
    const matchedIds = new Set([parentPrompt.id, childImagePrompt.id]);

    for (const width of [160, 180, 300]) {
      localStorage.setItem(
        "prompthub-table-config",
        JSON.stringify({
          columns: [
            { id: "title", visible: true, width },
            { id: "userPrompt", visible: true, width: 500 },
            { id: "actions", visible: true, width: 200 },
          ],
        }),
      );

      usePromptStore.setState({
        promptDetailCache: {
          [parentPrompt.id]: parentPrompt,
          [childImagePrompt.id]: childImagePrompt,
        },
        searchQuery: "Focus",
        selectedIds: [],
        isBatchSelectionActive: false,
      });

      const onSelect = vi.fn<(id: string) => void>();
      const onViewDetail = vi.fn<(item: PromptSummary) => void>();

      const { unmount } = await renderWithI18n(
        <PromptTableView
          prompts={rows}
          highlightTerms={["Focus"]}
          searchQuery="Focus"
          fullTextMatchedIds={matchedIds}
          onSelect={onSelect}
          onToggleFavorite={vi.fn()}
          onCopy={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          onAiTest={vi.fn()}
          onVersionHistory={vi.fn()}
          onViewDetail={onViewDetail}
          onContextMenu={vi.fn()}
        />,
        { language: "es" },
      );

      const parentTitleButton = screen.getByTitle(parentPrompt.title);
      const childTitleButton = screen.getByTitle(childImagePrompt.title);
      const parentRow = parentTitleButton.closest("tr");
      const childRow = childTitleButton.closest("tr");

      expect(parentRow).not.toBeNull();
      expect(childRow).not.toBeNull();

      if (parentRow && childRow) {
        const parentCell = parentTitleButton.closest("td");
        expect(parentCell).toHaveStyle({ width: `${width}px`, minWidth: "160px" });

        const parentBadge = within(parentRow).getByTestId(
          "prompt-table-search-match-source",
        );
        const childBadge = within(childRow).getByTestId(
          "prompt-table-search-match-source",
        );

        // 保留完整西语语义（含悬停 title），且不带强占行宽的 shrink-0
        expect(parentBadge).toHaveTextContent("En contenido o notas");
        expect(parentBadge).toHaveAttribute("title", "En contenido o notas");
        expect(parentBadge).not.toHaveClass("shrink-0");
        expect(childBadge).toHaveTextContent("En contenido o notas");
        expect(childBadge).toHaveAttribute("title", "En contenido o notas");
        expect(childBadge).not.toHaveClass("shrink-0");

        // 点击标题正常选中并打开详情；进入批选后点击标题切换勾选
        fireEvent.click(childTitleButton);
        expect(onSelect).toHaveBeenCalledWith(childImagePrompt.id);
        expect(onViewDetail).toHaveBeenCalledWith(childImagePrompt);

        act(() => {
          usePromptStore.getState().enterBatchSelection();
        });
        fireEvent.click(parentTitleButton);
        expect(usePromptStore.getState().selectedIds).toContain(parentPrompt.id);
      }

      unmount();
      cleanup();
    }
  });

  it("caps visual indentation on 10-level deep hierarchies at 160px/180px/300px in both search and cleared states", async () => {
    const deepChain: Prompt[] = [];
    for (let level = 0; level < 10; level += 1) {
      let parentId: string | undefined;
      if (level > 0) {
        parentId = `p-deep-${level - 1}`;
      }

      deepChain.push(
        createFullPrompt(`p-deep-${level}`, `Level ${level}`, {
          parentId,
          userPrompt: `Branch detail for level ${level}`,
          notes: "",
        }),
      );
    }

    const matchedIds = new Set(deepChain.map((item) => item.id));
    const widthExpectations = [
      { width: 160, maxExpectedIndentPx: 56 },
      { width: 180, maxExpectedIndentPx: 76 },
      { width: 300, maxExpectedIndentPx: 80 },
    ];

    for (const { width, maxExpectedIndentPx } of widthExpectations) {
      localStorage.setItem(
        "prompthub-table-config",
        JSON.stringify({
          columns: [
            { id: "title", visible: true, width },
            { id: "userPrompt", visible: true, width: 500 },
            { id: "actions", visible: true, width: 200 },
          ],
        }),
      );

      usePromptStore.setState({
        promptDetailCache: Object.fromEntries(
          deepChain.map((item) => [item.id, item]),
        ),
        searchQuery: "Branch",
      });

      const { rerender, unmount } = await renderWithI18n(
        <PromptTableView
          prompts={deepChain}
          highlightTerms={["Branch"]}
          searchQuery="Branch"
          fullTextMatchedIds={matchedIds}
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
        { language: "zh" },
      );

      // 搜索态自动展开 10 层链，第 9 层缩进必须受列宽保护，为标题与微标签保留至少 72px 空间
      const level9Title = screen.getByTitle("Level 9");
      const level9Row = level9Title.closest("tr");
      expect(level9Row).not.toBeNull();

      if (level9Row) {
        const level9Cell = level9Title.closest("td");
        expect(level9Cell).not.toBeNull();
        const indentedContainer = level9Cell?.querySelector(
          'div[style*="padding-left"]',
        );
        expect(indentedContainer).toHaveStyle({
          paddingLeft: `${maxExpectedIndentPx}px`,
        });
        expect(
          within(level9Row).getByTestId("prompt-table-search-match-source"),
        ).toHaveTextContent("正文或备注");
      }

      // 退搜展开态同样保持受控缩进且清空微标签
      act(() => {
        usePromptStore.setState({ searchQuery: "" });
      });
      rerender(
        <PromptTableView
          prompts={deepChain}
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

      const clearedLevel9Cell = screen.getByTitle("Level 9").closest("td");
      const clearedIndentedContainer = clearedLevel9Cell?.querySelector(
        'div[style*="padding-left"]',
      );
      expect(clearedIndentedContainer).toHaveStyle({
        paddingLeft: `${maxExpectedIndentPx}px`,
      });
      expect(
        screen.queryByTestId("prompt-table-search-match-source"),
      ).not.toBeInTheDocument();

      unmount();
      cleanup();
    }
  });
});
