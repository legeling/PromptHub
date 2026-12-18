import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, Prompt, PromptSummary } from "@prompthub/shared/types";

import { MainContent } from "../../../src/renderer/components/layout/MainContent";
import { PromptWorkspaceCardRoute } from "../../../src/renderer/components/layout/PromptWorkspaceCardRoute";
import { PromptWorkspaceProvider } from "../../../src/renderer/components/layout/PromptWorkspaceContext";
import { TopBar } from "../../../src/renderer/components/layout/TopBar";
import { usePromptWorkspaceController } from "../../../src/renderer/components/layout/usePromptWorkspaceController";
import { PromptTableView } from "../../../src/renderer/components/prompt/PromptTableView";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useFolderStore } from "../../../src/renderer/stores/folder.store";
import { useMcpStore } from "../../../src/renderer/stores/mcp.store";
import { usePluginStore } from "../../../src/renderer/stores/plugin.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const TIMESTAMP_ISO = "2026-12-18T00:00:00.000Z";
const IME_COMPOSITION_KEY_CODE = 229;
const FULLTEXT_DEBOUNCE_MS = 150;
const INITIAL_PROMPT_STORE_SELECT_PROMPT = usePromptStore.getState().selectPrompt;
const INITIAL_PROMPT_STORE_UPDATE_PROMPT = usePromptStore.getState().updatePrompt;
const INITIAL_PROMPT_STORE_GET_DETAIL = usePromptStore.getState().getPromptDetail;
const INITIAL_PROMPT_STORE_CREATE_PROMPT = usePromptStore.getState().createPrompt;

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
  folderId: string | null = "folder-public",
  overrides: Partial<PromptSummary> = {},
): PromptSummary {
  return {
    id,
    title,
    description: "",
    tags: [],
    folderId,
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
  folderId: string | null = "folder-public",
  overrides: Partial<Prompt> = {},
): Prompt {
  return {
    ...createPromptSummary(id, title, folderId, overrides),
    systemPrompt: `System for ${title}`,
    userPrompt: `Body for ${title}`,
    variables: [],
    ...overrides,
  };
}

function PromptWorkspaceHarness() {
  const controller = usePromptWorkspaceController();
  return (
    <PromptWorkspaceProvider value={controller}>
      <PromptWorkspaceCardRoute />
    </PromptWorkspaceProvider>
  );
}

function TopBarAndTableHarness({
  prompts,
  batchPruningAllowedIdSet,
}: {
  prompts: PromptSummary[];
  batchPruningAllowedIdSet?: ReadonlySet<string>;
}) {
  const selectPrompt = usePromptStore((state) => state.selectPrompt);
  return (
    <ToastProvider>
      <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
      <PromptTableView
        prompts={prompts}
        batchPruningAllowedIdSet={batchPruningAllowedIdSet}
        onSelect={selectPrompt}
        onToggleFavorite={vi.fn()}
        onCopy={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onAiTest={vi.fn()}
        onVersionHistory={vi.fn()}
        onViewDetail={vi.fn()}
        onContextMenu={vi.fn()}
      />
    </ToastProvider>
  );
}

interface DeferredResult<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferredResult<T>(): DeferredResult<T> {
  let resolveFn: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });

  return {
    promise,
    resolve: resolveFn,
  };
}

function resetStoresForSearchUx() {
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
    selectPrompt: INITIAL_PROMPT_STORE_SELECT_PROMPT,
    updatePrompt: INITIAL_PROMPT_STORE_UPDATE_PROMPT,
    getPromptDetail: INITIAL_PROMPT_STORE_GET_DETAIL,
    createPrompt: INITIAL_PROMPT_STORE_CREATE_PROMPT,
  });
  useFolderStore.setState({
    folders: [createFolder("folder-public", "Public")],
    selectedFolderId: null,
    unlockedFolderIds: new Set<string>(),
  });
  useRulesStore.setState({
    files: [],
    searchQuery: "",
  });
  useMcpStore.setState({
    searchQuery: "",
    selectedTab: "library",
  });
  usePluginStore.setState({
    searchQuery: "",
  });
  useSettingsStore.setState({
    aiApiKey: "",
    aiModels: [],
    creationMode: "manual",
    isDarkMode: false,
    renderMarkdown: true,
    showSaveNotification: true,
  });
  useSkillStore.setState({
    deployedSkillNames: new Set<string>(),
    filterTags: [],
    filterType: "all",
    projectScanState: {},
    searchQuery: "",
    selectedProjectId: null,
    skills: [],
    storeView: "my-skills",
  });
  useUIStore.setState({
    appModule: "prompt",
    isSidebarCollapsed: false,
    showHiddenFoldersInAll: false,
    viewMode: "prompt",
  });
}

describe("SEARCH-UX-NAV-072: TopBar IME, selection preservation, batch protection, sync, and detail cleanup", () => {
  beforeEach(() => {
    installWindowMocks();
    localStorage.removeItem("prompthub-table-config");
    resetStoresForSearchUx();
  });

  afterEach(() => {
    localStorage.removeItem("prompthub-table-config");
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetStoresForSearchUx();
  });

  it("ignores Enter, Tab, and Escape during IME composition (isComposing and keyCode 229) without blurring or selecting", async () => {
    const alpha = createPromptSummary("p-ime-1", "合同审核 Alpha");
    const beta = createPromptSummary("p-ime-2", "合同审核 Beta");
    const selectPromptSpy = vi.fn((id: string | null) => {
      INITIAL_PROMPT_STORE_SELECT_PROMPT(id);
    });

    usePromptStore.setState({
      prompts: [alpha, beta],
      searchQuery: "合同",
      selectedId: alpha.id,
      selectPrompt: selectPromptSpy,
    });

    await act(async () => {
      await renderWithI18n(
        <ToastProvider>
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        </ToastProvider>,
        { language: "zh" },
      );
    });

    const searchInput = screen.getByRole("textbox");
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);
    selectPromptSpy.mockClear();

    const composingEvents = [
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
      new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
    ];

    await act(async () => {
      for (const event of composingEvents) {
        searchInput.dispatchEvent(event);
      }
    });

    expect(selectPromptSpy).not.toHaveBeenCalled();
    expect(usePromptStore.getState().searchQuery).toBe("合同");
    expect(document.activeElement).toBe(searchInput);
    expect(screen.getByText("1/2")).toBeInTheDocument();

    // 兼容部分桌面输入法仅上报 keyCode === 229 的场景
    await act(async () => {
      fireEvent.keyDown(searchInput, {
        key: "Enter",
        keyCode: IME_COMPOSITION_KEY_CODE,
      });
      fireEvent.keyDown(searchInput, {
        key: "Tab",
        keyCode: IME_COMPOSITION_KEY_CODE,
      });
      fireEvent.keyDown(searchInput, {
        key: "Escape",
        keyCode: IME_COMPOSITION_KEY_CODE,
      });
    });

    expect(selectPromptSpy).not.toHaveBeenCalled();
    expect(usePromptStore.getState().searchQuery).toBe("合同");
    expect(document.activeElement).toBe(searchInput);

    // 退出合成后正常 Enter 确认并失焦
    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Enter" });
    });

    expect(selectPromptSpy).toHaveBeenCalledWith(alpha.id);
    expect(document.activeElement).not.toBe(searchInput);
  });

  it("never calls selectPrompt when TopBar is in MCP, Rules, Plugin, Generation, or Store view", async () => {
    const prompt = createPromptSummary("p-view-guard", "Deploy Script");
    const selectPromptSpy = vi.fn();

    usePromptStore.setState({
      prompts: [prompt],
      searchQuery: "Deploy",
      selectedId: null,
      selectPrompt: selectPromptSpy,
    });
    useMcpStore.setState({
      searchQuery: "Deploy",
      selectedTab: "library",
    });
    usePluginStore.setState({
      searchQuery: "Deploy",
    });

    const viewModes: Array<{
      appModule: "mcp" | "rules" | "plugin" | "prompt";
      promptViewMode: "card" | "generation" | "store";
    }> = [
      { appModule: "mcp", promptViewMode: "card" },
      { appModule: "rules", promptViewMode: "card" },
      { appModule: "plugin", promptViewMode: "card" },
      { appModule: "prompt", promptViewMode: "generation" },
      { appModule: "prompt", promptViewMode: "store" },
    ];

    const rendered = await renderWithI18n(
      <ToastProvider>
        <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
      </ToastProvider>,
      { language: "zh" },
    );

    for (const target of viewModes) {
      selectPromptSpy.mockClear();
      await act(async () => {
        useUIStore.setState({ appModule: target.appModule });
        usePromptStore.setState({ viewMode: target.promptViewMode });
        rendered.rerender(
          <ToastProvider>
            <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
          </ToastProvider>,
        );
      });

      expect(selectPromptSpy).not.toHaveBeenCalled();
    }
  });

  it("keeps current selected prompt when query is unchanged across usageCount copy refresh and async fulltext arrival", async () => {
    vi.useFakeTimers();
    try {
      const first = createPromptSummary("p-keep-1", "灯塔指南 Alpha");
      const second = createPromptSummary("p-keep-2", "灯塔指南 Beta");
      const thirdBodyOnly = createPromptSummary("p-keep-3", "海风随笔");
      const searchIdsMock = vi
        .fn()
        .mockResolvedValue([first.id, second.id, thirdBodyOnly.id]);
      window.api.prompt.searchIds = searchIdsMock;

      const selectPromptSpy = vi.fn((id: string | null) => {
        INITIAL_PROMPT_STORE_SELECT_PROMPT(id);
      });

      usePromptStore.setState({
        prompts: [first, second, thirdBodyOnly],
        searchQuery: "灯塔指南",
        selectedId: null,
        selectPrompt: selectPromptSpy,
      });

      await act(async () => {
        await renderWithI18n(
          <ToastProvider>
            <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
          </ToastProvider>,
          { language: "zh" },
        );
      });

      expect(screen.getByText("1/2")).toBeInTheDocument();
      expect(usePromptStore.getState().selectedId).toBe(first.id);

      // 手动点击或导航切到第 2 条
      await act(async () => {
        usePromptStore.getState().selectPrompt(second.id);
      });
      expect(screen.getByText("2/2")).toBeInTheDocument();

      // 复制触发 usageCount 递增（prompts 引用刷新，查询词未变）：必须保活第 2 条，不跳回第 0 条
      selectPromptSpy.mockClear();
      await act(async () => {
        usePromptStore.setState({
          prompts: [
            first,
            { ...second, usageCount: second.usageCount + 1 },
            thirdBodyOnly,
          ],
          searchQuery: "灯塔指南 ",
        });
      });

      expect(usePromptStore.getState().selectedId).toBe(second.id);
      expect(screen.getByText("2/2")).toBeInTheDocument();
      expect(selectPromptSpy).not.toHaveBeenCalled();

      // 150ms 后异步全文命中第 3 条：结果变为 3 条，仍保活第 2 条并同步为 2/3
      await act(async () => {
        vi.advanceTimersByTime(FULLTEXT_DEBOUNCE_MS);
        await Promise.resolve();
      });

      expect(searchIdsMock).toHaveBeenCalledWith("灯塔指南");
      expect(usePromptStore.getState().selectedId).toBe(second.id);
      expect(screen.getByText("2/3")).toBeInTheDocument();
      expect(selectPromptSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("protects batch selection mode from single selectPrompt calls during search updates and keyboard navigation", async () => {
    const alpha = createPromptSummary("p-batch-1", "周报模板 Alpha");
    const beta = createPromptSummary("p-batch-2", "周报模板 Beta");
    const selectPromptSpy = vi.fn((id: string | null) => {
      INITIAL_PROMPT_STORE_SELECT_PROMPT(id);
    });

    usePromptStore.setState({
      prompts: [alpha, beta],
      searchQuery: "",
      selectedId: null,
      selectedIds: [alpha.id, beta.id],
      isBatchSelectionActive: true,
      selectPrompt: selectPromptSpy,
    });

    await act(async () => {
      await renderWithI18n(
        <ToastProvider>
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        </ToastProvider>,
        { language: "zh" },
      );
    });

    const searchInput = screen.getByRole("textbox");
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "周报模板" } });
    });

    expect(selectPromptSpy).not.toHaveBeenCalled();
    expect(usePromptStore.getState().isBatchSelectionActive).toBe(true);
    expect(usePromptStore.getState().selectedIds).toEqual([alpha.id, beta.id]);

    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab" });
      fireEvent.keyDown(searchInput, { key: "Tab", shiftKey: true });
      fireEvent.keyDown(searchInput, { key: "Enter" });
    });

    expect(selectPromptSpy).not.toHaveBeenCalled();
    expect(usePromptStore.getState().isBatchSelectionActive).toBe(true);
    expect(usePromptStore.getState().selectedIds).toEqual([alpha.id, beta.id]);
  });

  it("synchronizes TopBar counter on manual table click and continues Tab/Shift+Tab from the clicked result", async () => {
    const first = createPromptSummary("p-sync-1", "代码审查 Alpha");
    const second = createPromptSummary("p-sync-2", "代码审查 Beta");
    const third = createPromptSummary("p-sync-3", "代码审查 Gamma");
    const prompts = [first, second, third];

    usePromptStore.setState({
      prompts,
      promptDetailCache: Object.fromEntries(
        prompts.map((item) => [item.id, createFullPrompt(item.id, item.title)]),
      ),
      searchQuery: "代码审查",
      selectedId: null,
      viewMode: "list",
    });

    await act(async () => {
      await renderWithI18n(<TopBarAndTableHarness prompts={prompts} />, {
        language: "zh",
      });
    });

    expect(screen.getByText("1/3")).toBeInTheDocument();
    expect(usePromptStore.getState().selectedId).toBe(first.id);

    // 手动点击表格第 2 行，顶栏计数立即同步为 2/3
    const secondRow = screen.getByRole("button", { name: second.title }).closest("tr");
    expect(secondRow).not.toBeNull();
    await act(async () => {
      fireEvent.click(secondRow!);
    });

    expect(usePromptStore.getState().selectedId).toBe(second.id);
    expect(screen.getByText("2/3")).toBeInTheDocument();

    // 从第 2 条顺延按 Tab 跳至第 3 条，再按 Shift+Tab 回到第 2 条
    const searchInput = screen.getByRole("textbox");
    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab" });
    });
    expect(usePromptStore.getState().selectedId).toBe(third.id);
    expect(screen.getByText("3/3")).toBeInTheDocument();

    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab", shiftKey: true });
    });
    expect(usePromptStore.getState().selectedId).toBe(second.id);
    expect(screen.getByText("2/3")).toBeInTheDocument();
  });

  it("clears stale detail pane on zero-hit or excluded search while preserving inline edit draft on search cancel and cleaning up after non-matching save", async () => {
    const alpha = createFullPrompt("p-detail-1", "灯塔运维手册");
    const beta = createFullPrompt("p-detail-2", "海洋巡检日志");

    const updatePromptMock = vi.fn(
      async (id: string, patch: { title?: string }) => {
        usePromptStore.setState((state) => ({
          prompts: state.prompts.map((item) => {
            if (item.id === id && patch.title !== undefined) {
              return { ...item, title: patch.title };
            }
            return item;
          }),
          promptDetailCache: {
            ...state.promptDetailCache,
            [id]: {
              ...state.promptDetailCache[id],
              ...patch,
            },
          },
        }));
      },
    );

    usePromptStore.setState({
      prompts: [alpha, beta],
      promptDetailCache: {
        [alpha.id]: alpha,
        [beta.id]: beta,
      },
      selectedId: alpha.id,
      selectedIds: [alpha.id],
      lastSelectedId: alpha.id,
      searchQuery: "",
      viewMode: "card",
      updatePrompt: updatePromptMock,
      getPromptDetail: vi.fn(async (id: string) => {
        if (id === alpha.id) {
          return usePromptStore.getState().promptDetailCache[alpha.id] ?? null;
        }
        if (id === beta.id) {
          return usePromptStore.getState().promptDetailCache[beta.id] ?? null;
        }
        return null;
      }),
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptWorkspaceHarness />
      </ToastProvider>,
      { language: "zh", settleAsyncEffects: true },
    );

    expect(screen.getByText("Body for 灯塔运维手册")).toBeInTheDocument();

    // 1) 进入内联编辑并产生未保存草稿
    fireEvent.doubleClick(
      screen.getByRole("heading", { name: alpha.title, level: 2 }),
    );
    const titleInput = screen.getByRole("textbox", { name: "标题" });
    fireEvent.change(titleInput, { target: { value: "未保存草稿标题" } });
    expect(titleInput).toHaveValue("未保存草稿标题");

    // 2) 临时输入 0 结果搜索词：详情区立即清空不再残留旧 Prompt
    await act(async () => {
      usePromptStore.setState({ searchQuery: "绝对不存在的词" });
    });

    expect(
      screen.queryByText("Body for 灯塔运维手册"),
    ).not.toBeInTheDocument();

    // 3) 清空搜索词：未保存的内联编辑草稿完好恢复，没有被误毁
    await act(async () => {
      usePromptStore.setState({ searchQuery: "" });
    });

    expect(screen.getByRole("textbox", { name: "标题" })).toHaveValue(
      "未保存草稿标题",
    );

    // 4) 切入命中搜索词「灯塔」，再将标题改名为不匹配词「山峰手册」并保存：保存成功且详情区清理不残留
    await act(async () => {
      usePromptStore.setState({ searchQuery: "灯塔" });
    });

    const activeTitleInput = screen.getByRole("textbox", { name: "标题" });
    fireEvent.change(activeTitleInput, { target: { value: "山峰手册" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(updatePromptMock).toHaveBeenCalledWith(alpha.id, {
        title: "山峰手册",
      });
    });

    expect(
      screen.queryByText("Body for 灯塔运维手册"),
    ).not.toBeInTheDocument();
  });

  it("preserves private folder isolation and unlocked private search detail without leaking locked items", async () => {
    const publicFolder = createFolder("folder-public", "Public");
    const privateFolder = createFolder("folder-private", "Vault", {
      isPrivate: true,
    });
    const secretPrompt = createFullPrompt(
      "p-secret-1",
      "机密发布清单",
      privateFolder.id,
    );

    useFolderStore.setState({
      folders: [publicFolder, privateFolder],
      selectedFolderId: null,
      unlockedFolderIds: new Set<string>(),
    });
    usePromptStore.setState({
      prompts: [secretPrompt],
      promptDetailCache: {
        [secretPrompt.id]: secretPrompt,
      },
      selectedId: null,
      searchQuery: "机密",
      viewMode: "card",
      getPromptDetail: vi.fn(async (id: string) => {
        if (id === secretPrompt.id) {
          return secretPrompt;
        }
        return null;
      }),
    });

    await renderWithI18n(
      <ToastProvider>
        <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        <PromptWorkspaceHarness />
      </ToastProvider>,
      { language: "zh", settleAsyncEffects: true },
    );

    // 上锁态下绝不展示私密 Prompt 详情
    expect(screen.getByText("无结果")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Body for 机密发布清单");

    // 解锁并切入私密目录后立即可搜、选中并显示详情
    await act(async () => {
      useFolderStore.setState({
        selectedFolderId: privateFolder.id,
        unlockedFolderIds: new Set<string>([privateFolder.id]),
      });
    });

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(usePromptStore.getState().selectedId).toBe(secretPrompt.id);
    expect(document.body.textContent).toContain("Body for 机密发布清单");

    // 切回全部提示词重锁后立即清理详情，零泄露
    await act(async () => {
      useFolderStore.setState({
        selectedFolderId: null,
        unlockedFolderIds: new Set<string>(),
      });
    });

    expect(screen.getByText("无结果")).toBeInTheDocument();
    expect(usePromptStore.getState().selectedId).toBeNull();
    expect(document.body.textContent).not.toContain("Body for 机密发布清单");
  });

  it("navigates TopBar Tab across PromptTableView pages from item 10 to item 11 and back", async () => {
    const prompts = Array.from({ length: 12 }, (_, index) =>
      createPromptSummary(`p-cross-${index + 1}`, `跨页词条 ${index + 1}`),
    );

    usePromptStore.setState({
      prompts,
      promptDetailCache: Object.fromEntries(
        prompts.map((item) => [item.id, createFullPrompt(item.id, item.title)]),
      ),
      searchQuery: "跨页词条",
      selectedId: prompts[9].id,
      viewMode: "list",
    });

    await act(async () => {
      await renderWithI18n(<TopBarAndTableHarness prompts={prompts} />, {
        language: "zh",
      });
    });

    expect(screen.getByText("10/12")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "第 1 页" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    const searchInput = screen.getByRole("textbox");
    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab" });
    });

    expect(usePromptStore.getState().selectedId).toBe(prompts[10].id);
    expect(screen.getByText("11/12")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "第 2 页" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByRole("button", { name: prompts[10].title }),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab", shiftKey: true });
    });

    expect(usePromptStore.getState().selectedId).toBe(prompts[9].id);
    expect(screen.getByText("10/12")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "第 1 页" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("keeps active batch selection intact in workspace derived state while search still matches batch items", async () => {
    const alpha = createFullPrompt("p-batch-ws-1", "协作模板 Alpha");
    const beta = createFullPrompt("p-batch-ws-2", "协作模板 Beta");

    usePromptStore.setState({
      prompts: [alpha, beta],
      promptDetailCache: {
        [alpha.id]: alpha,
        [beta.id]: beta,
      },
      selectedId: alpha.id,
      selectedIds: [alpha.id, beta.id],
      isBatchSelectionActive: true,
      searchQuery: "协作模板",
      viewMode: "card",
      getPromptDetail: vi.fn(async (id: string) => {
        if (id === alpha.id) {
          return alpha;
        }
        if (id === beta.id) {
          return beta;
        }
        return null;
      }),
    });

    await renderWithI18n(
      <ToastProvider>
        <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        <PromptWorkspaceHarness />
      </ToastProvider>,
      { language: "zh", settleAsyncEffects: true },
    );

    expect(usePromptStore.getState().isBatchSelectionActive).toBe(true);
    expect(usePromptStore.getState().selectedIds).toEqual([alpha.id, beta.id]);
    expect(screen.getByText("已选择 2 项")).toBeInTheDocument();
  });

  it("restores lastSelectedId and renders its detail on initial MainContent + TopBar mount", async () => {
    const alpha = createFullPrompt("p-cold-alpha", "冷启动甲");
    const beta = createFullPrompt("p-cold-beta", "冷启动乙");

    usePromptStore.setState({
      prompts: [alpha, beta],
      promptDetailCache: {
        [alpha.id]: alpha,
        [beta.id]: beta,
      },
      selectedId: null,
      selectedIds: [],
      isBatchSelectionActive: false,
      lastSelectedId: beta.id,
      searchQuery: "",
      viewMode: "card",
      getPromptDetail: vi.fn(async (id: string) => {
        if (id === alpha.id) {
          return alpha;
        }
        if (id === beta.id) {
          return beta;
        }
        return null;
      }),
    });

    await renderWithI18n(
      <ToastProvider>
        <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        <MainContent />
      </ToastProvider>,
      { language: "zh", settleAsyncEffects: true },
    );

    expect(usePromptStore.getState().selectedId).toBe(beta.id);
    expect(
      screen.getByRole("heading", { name: beta.title, level: 2 }),
    ).toBeInTheDocument();
    expect(screen.getByText("Body for 冷启动乙")).toBeInTheDocument();
  });

  it("defers pruning body-matched batch selection while fulltext search is pending, and still prunes deleted or locked items immediately", async () => {
    vi.useFakeTimers();
    try {
      const publicFolder = createFolder("folder-public", "Public");
      const privateFolder = createFolder("folder-private", "Vault", {
        isPrivate: true,
      });
      const alpha = createFullPrompt("p-pend-alpha", "灯塔甲", publicFolder.id);
      const betaBodyOnly = createFullPrompt(
        "p-pend-beta",
        "海风笔记",
        publicFolder.id,
        { userPrompt: "正文包含灯塔甲关键词" },
      );
      const secretItem = createFullPrompt(
        "p-pend-secret",
        "私密笔记",
        privateFolder.id,
      );
      const deferredSearch = createDeferredResult<string[]>();
      const searchIdsMock = vi.fn(() => deferredSearch.promise);
      window.api.prompt.searchIds = searchIdsMock;

      const selectPromptSpy = vi.fn((id: string | null) => {
        INITIAL_PROMPT_STORE_SELECT_PROMPT(id);
      });

      useFolderStore.setState({
        folders: [publicFolder, privateFolder],
        selectedFolderId: null,
        unlockedFolderIds: new Set<string>(),
      });
      usePromptStore.setState({
        prompts: [alpha, betaBodyOnly, secretItem],
        promptDetailCache: {
          [alpha.id]: alpha,
          [betaBodyOnly.id]: betaBodyOnly,
          [secretItem.id]: secretItem,
        },
        selectedId: null,
        selectedIds: [betaBodyOnly.id],
        isBatchSelectionActive: true,
        searchQuery: "",
        viewMode: "card",
        selectPrompt: selectPromptSpy,
        getPromptDetail: vi.fn(async (id: string) => {
          return usePromptStore.getState().promptDetailCache[id] ?? null;
        }),
      });

      await act(async () => {
        await renderWithI18n(
          <ToastProvider>
            <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
            <PromptWorkspaceHarness />
          </ToastProvider>,
          { language: "zh" },
        );
      });

      // 输入仅甲标题命中、乙正文命中的词：全文尚在防抖与异步等待中，必须保活批选且不切单选甲
      const searchInput = screen.getByRole("textbox");
      selectPromptSpy.mockClear();
      await act(async () => {
        fireEvent.change(searchInput, { target: { value: "灯塔甲" } });
      });

      expect(usePromptStore.getState().isBatchSelectionActive).toBe(true);
      expect(usePromptStore.getState().selectedIds).toEqual([betaBodyOnly.id]);
      expect(selectPromptSpy).not.toHaveBeenCalled();

      // 触发防抖进入飞行态但暂未返回：批选仍保持
      await act(async () => {
        vi.advanceTimersByTime(FULLTEXT_DEBOUNCE_MS);
      });
      expect(searchIdsMock).toHaveBeenCalledWith("灯塔甲");
      expect(usePromptStore.getState().isBatchSelectionActive).toBe(true);
      expect(usePromptStore.getState().selectedIds).toEqual([betaBodyOnly.id]);
      expect(selectPromptSpy).not.toHaveBeenCalled();

      // pending 期间若混入已锁定私密项，安全裁剪仍必须立刻将其排除，仅保留合法待确认的乙
      await act(async () => {
        usePromptStore.setState({
          selectedIds: [betaBodyOnly.id, secretItem.id],
        });
      });
      expect(usePromptStore.getState().selectedIds).toEqual([betaBodyOnly.id]);

      // 全文返回命中甲与乙：批选保持乙且不误退单选
      await act(async () => {
        deferredSearch.resolve([alpha.id, betaBodyOnly.id]);
        await Promise.resolve();
      });

      expect(usePromptStore.getState().isBatchSelectionActive).toBe(true);
      expect(usePromptStore.getState().selectedIds).toEqual([betaBodyOnly.id]);
      expect(selectPromptSpy).not.toHaveBeenCalled();

      // 若同时勾选甲乙并在全文返回前立即清空搜索，两条勾选必须完整保留
      const secondDeferred = createDeferredResult<string[]>();
      window.api.prompt.searchIds = vi.fn(() => secondDeferred.promise);
      await act(async () => {
        usePromptStore.setState({
          selectedIds: [alpha.id, betaBodyOnly.id],
          searchQuery: "灯塔甲二",
        });
      });
      expect(usePromptStore.getState().selectedIds).toEqual([
        alpha.id,
        betaBodyOnly.id,
      ]);

      await act(async () => {
        usePromptStore.setState({ searchQuery: "" });
      });
      expect(usePromptStore.getState().isBatchSelectionActive).toBe(true);
      expect(usePromptStore.getState().selectedIds).toEqual([
        alpha.id,
        betaBodyOnly.id,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aligns TopBar Tab navigation order with expanded parent-child tree order in table view", async () => {
    const parentAlpha = createPromptSummary("p-tree-alpha", "词条 甲");
    const siblingBeta = createPromptSummary("p-tree-beta", "词条 乙");
    const childGamma = createPromptSummary(
      "p-tree-gamma",
      "词条 丙",
      "folder-public",
      { parentId: parentAlpha.id, order: 0 },
    );
    const flatResults = [parentAlpha, siblingBeta, childGamma];

    usePromptStore.setState({
      prompts: flatResults,
      promptDetailCache: Object.fromEntries(
        flatResults.map((item) => [
          item.id,
          createFullPrompt(item.id, item.title),
        ]),
      ),
      searchQuery: "词条",
      selectedId: null,
      viewMode: "list",
    });

    await act(async () => {
      await renderWithI18n(<TopBarAndTableHarness prompts={flatResults} />, {
        language: "zh",
      });
    });

    // 表格按父子展开渲染顺序应为：甲 -> 丙 -> 乙
    const bodyRows = Array.from(document.querySelectorAll("tbody tr"));
    expect(bodyRows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("词条 甲"),
      expect.stringContaining("词条 丙"),
      expect.stringContaining("词条 乙"),
    ]);

    expect(usePromptStore.getState().selectedId).toBe(parentAlpha.id);
    expect(screen.getByText("1/3")).toBeInTheDocument();

    const searchInput = screen.getByRole("textbox");
    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab" });
    });
    expect(usePromptStore.getState().selectedId).toBe(childGamma.id);
    expect(screen.getByText("2/3")).toBeInTheDocument();

    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab" });
    });
    expect(usePromptStore.getState().selectedId).toBe(siblingBeta.id);
    expect(screen.getByText("3/3")).toBeInTheDocument();

    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab" });
    });
    expect(usePromptStore.getState().selectedId).toBe(parentAlpha.id);
    expect(screen.getByText("1/3")).toBeInTheDocument();

    // 手动点击第二行（子项丙），顶栏应显示 2/3，随后按 Tab 进入第三行乙
    await act(async () => {
      fireEvent.click(bodyRows[1]);
    });
    expect(usePromptStore.getState().selectedId).toBe(childGamma.id);
    expect(screen.getByText("2/3")).toBeInTheDocument();

    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab" });
    });
    expect(usePromptStore.getState().selectedId).toBe(siblingBeta.id);
    expect(screen.getByText("3/3")).toBeInTheDocument();
  });

  it("retains pending body-matched batch selection across Select All and Invert Selection in card and table views", async () => {
    vi.useFakeTimers();
    try {
      const alpha = createFullPrompt("p-selall-alpha", "灯塔甲");
      const betaBodyOnly = createFullPrompt("p-selall-beta", "海风乙", "folder-public", {
        userPrompt: "正文包含灯塔甲",
      });
      const deferredSearch = createDeferredResult<string[]>();
      window.api.prompt.searchIds = vi.fn(() => deferredSearch.promise);

      usePromptStore.setState({
        prompts: [alpha, betaBodyOnly],
        promptDetailCache: {
          [alpha.id]: alpha,
          [betaBodyOnly.id]: betaBodyOnly,
        },
        selectedId: null,
        selectedIds: [betaBodyOnly.id],
        isBatchSelectionActive: true,
        searchQuery: "灯塔甲",
        viewMode: "card",
        getPromptDetail: vi.fn(async (id: string) => {
          return usePromptStore.getState().promptDetailCache[id] ?? null;
        }),
      });

      const rendered = await renderWithI18n(
        <ToastProvider>
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
          <PromptWorkspaceHarness />
        </ToastProvider>,
        { language: "zh" },
      );

      // Card 视图：全文 pending 期间，工具栏仅计数可见项（0/1），但点全选必须保留待确认的乙
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "已选择 0 项 / 共 1 项" }),
        );
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "全选" }));
      });
      expect(usePromptStore.getState().selectedIds).toEqual([
        betaBodyOnly.id,
        alpha.id,
      ]);
      expect(
        screen.getByRole("button", { name: "已选择 1 项 / 共 1 项" }),
      ).toBeInTheDocument();

      // 点反选：反转可见项甲，同时保留待确认的乙
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "已选择 1 项 / 共 1 项" }),
        );
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "反选" }));
      });
      expect(usePromptStore.getState().selectedIds).toEqual([betaBodyOnly.id]);

      // 再次全选并让全文返回甲乙，两条均保持勾选且工具栏显示 2/2
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "已选择 0 项 / 共 1 项" }),
        );
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("menuitem", { name: "全选" }));
      });
      await act(async () => {
        vi.advanceTimersByTime(FULLTEXT_DEBOUNCE_MS);
        await Promise.resolve();
        await Promise.resolve();
        deferredSearch.resolve([alpha.id, betaBodyOnly.id]);
        await Promise.resolve();
      });

      expect(usePromptStore.getState().selectedIds).toEqual([
        betaBodyOnly.id,
        alpha.id,
      ]);
      expect(
        screen.getByRole("button", { name: "已选择 2 项 / 共 2 项" }),
      ).toBeInTheDocument();

      rendered.unmount();

      // Table 视图（与 Gallery/Kanban 共用 usePromptBatchSelection）：同样测试全选、表头全选切换与反选
      const pendingAllowedIds = new Set<string>([alpha.id, betaBodyOnly.id]);
      usePromptStore.setState({
        selectedId: null,
        selectedIds: [betaBodyOnly.id],
        isBatchSelectionActive: true,
        viewMode: "list",
      });

      await renderWithI18n(
        <PromptTableView
          prompts={[alpha]}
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

      fireEvent.click(screen.getByRole("button", { name: "Select All" }));
      expect(usePromptStore.getState().selectedIds).toEqual([
        betaBodyOnly.id,
        alpha.id,
      ]);
      expect(screen.getByText("1 of 1 selected")).toBeInTheDocument();

      // 表头全选复选框取消当前可见范围勾选时，依然保留待确认的乙
      fireEvent.click(
        screen.getByRole("checkbox", { name: "Select all prompts" }),
      );
      expect(usePromptStore.getState().selectedIds).toEqual([betaBodyOnly.id]);

      // 反选可见项甲后，甲乙均保留
      fireEvent.click(
        screen.getByRole("button", { name: "Invert Selection" }),
      );
      expect(usePromptStore.getState().selectedIds).toEqual([
        betaBodyOnly.id,
        alpha.id,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
