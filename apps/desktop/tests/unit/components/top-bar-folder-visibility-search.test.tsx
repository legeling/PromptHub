import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, PromptSummary } from "@prompthub/shared/types";

import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { TopBar } from "../../../src/renderer/components/layout/TopBar";
import { useFolderStore } from "../../../src/renderer/stores/folder.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const TIMESTAMP_ISO = "2026-12-11T00:00:00.000Z";

function createTestFolder(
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

function createTestPrompt(
  id: string,
  title: string,
  folderId: string | null,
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

describe("TopBar Prompt search respects folder hideInAll", () => {
  const selectPromptMock = vi.fn();

  const folders: Folder[] = [
    createTestFolder("folder-hidden-parent", "Hidden Parent", {
      hideInAll: true,
    }),
    createTestFolder("folder-hidden-child", "Hidden Child", {
      parentId: "folder-hidden-parent",
      hideInAll: false,
    }),
    createTestFolder("folder-public", "Public", {
      hideInAll: false,
    }),
  ];

  const hiddenChildPrompt = createTestPrompt(
    "prompt-hidden-child",
    "Release Checklist Hidden",
    "folder-hidden-child",
    { isFavorite: true },
  );
  const publicPrompt = createTestPrompt(
    "prompt-public",
    "Release Checklist Public",
    "folder-public",
    { isFavorite: false },
  );

  beforeEach(() => {
    selectPromptMock.mockReset();
    installWindowMocks();
    usePromptStore.setState({
      prompts: [hiddenChildPrompt, publicPrompt],
      searchQuery: "Release Checklist",
      selectedId: null,
      selectPrompt: selectPromptMock,
      promptTypeFilter: "all",
    } as Partial<ReturnType<typeof usePromptStore.getState>>);
    useFolderStore.setState({
      folders,
      selectedFolderId: null,
      unlockedFolderIds: new Set<string>(),
    } as Partial<ReturnType<typeof useFolderStore.getState>>);
    useRulesStore.setState({
      files: [],
      searchQuery: "",
    } as Partial<ReturnType<typeof useRulesStore.getState>>);
    useSettingsStore.setState({
      aiApiKey: "",
      aiModels: [],
      creationMode: "manual",
      isDarkMode: false,
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);
    useSkillStore.setState({
      deployedSkillNames: new Set<string>(),
      filterTags: [],
      filterType: "all",
      projectScanState: {},
      searchQuery: "",
      selectedProjectId: null,
      selectedStoreSourceId: "official",
      skills: [],
      storeCategory: "all",
      storeSearchQuery: "",
      storeView: "my-skills",
    } as Partial<ReturnType<typeof useSkillStore.getState>>);
    useUIStore.setState({
      appModule: "prompt",
      isSidebarCollapsed: false,
      showHiddenFoldersInAll: false,
      viewMode: "prompt",
    } as Partial<ReturnType<typeof useUIStore.getState>>);
  });

  it("excludes prompts under hideInAll ancestor in All Prompts view and never tabs to them", async () => {
    await act(async () => {
      await renderWithI18n(
        <ToastProvider>
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        </ToastProvider>,
        { language: "zh" },
      );
    });

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(selectPromptMock).toHaveBeenCalledWith("prompt-public");
    expect(selectPromptMock).not.toHaveBeenCalledWith("prompt-hidden-child");

    const searchInput = screen.getByRole("textbox");
    selectPromptMock.mockClear();
    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab" });
    });

    expect(selectPromptMock).toHaveBeenCalledWith("prompt-public");
    expect(selectPromptMock).not.toHaveBeenCalledWith("prompt-hidden-child");
  });

  it("allows searching hidden prompts when explicitly viewing the hidden folder or Favorites", async () => {
    useFolderStore.setState({
      selectedFolderId: "folder-hidden-parent",
    });

    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(selectPromptMock).toHaveBeenCalledWith("prompt-hidden-child");

    selectPromptMock.mockClear();
    await act(async () => {
      useFolderStore.setState({
        selectedFolderId: "favorites",
      });
      rerender(
        <ToastProvider>
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        </ToastProvider>,
      );
    });

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(selectPromptMock).toHaveBeenCalledWith("prompt-hidden-child");
  });

  it("excludes favorites under private folder descendants in Favorites view while keeping hideInAll favorites and unlocked private folder search working", async () => {
    const foldersWithPrivate: Folder[] = [
      ...folders,
      createTestFolder("folder-private-parent", "Private Parent", {
        isPrivate: true,
        hideInAll: false,
      }),
      createTestFolder("folder-private-child", "Private Child", {
        parentId: "folder-private-parent",
        isPrivate: false,
        hideInAll: false,
      }),
    ];
    const privateFavoritePrompt = createTestPrompt(
      "prompt-private-favorite",
      "Release Checklist Private",
      "folder-private-child",
      { isFavorite: true },
    );

    usePromptStore.setState({
      prompts: [hiddenChildPrompt, privateFavoritePrompt, publicPrompt],
      searchQuery: "Release Checklist",
      selectedId: null,
      selectPrompt: selectPromptMock,
      promptTypeFilter: "all",
    } as Partial<ReturnType<typeof usePromptStore.getState>>);
    useFolderStore.setState({
      folders: foldersWithPrivate,
      selectedFolderId: "favorites",
      unlockedFolderIds: new Set<string>(),
    } as Partial<ReturnType<typeof useFolderStore.getState>>);

    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(selectPromptMock).toHaveBeenCalledWith("prompt-hidden-child");
    expect(selectPromptMock).not.toHaveBeenCalledWith("prompt-private-favorite");

    const searchInput = screen.getByRole("textbox");
    selectPromptMock.mockClear();
    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab" });
    });

    expect(selectPromptMock).toHaveBeenCalledWith("prompt-hidden-child");
    expect(selectPromptMock).not.toHaveBeenCalledWith("prompt-private-favorite");

    // 与 MainContent（filterVisiblePrompts）一致：收藏视图下即使带解锁态也不泄露私密目录；切入已解锁私密目录后可正常搜到。
    selectPromptMock.mockClear();
    await act(async () => {
      useFolderStore.setState({
        selectedFolderId: "favorites",
        unlockedFolderIds: new Set<string>(["folder-private-parent"]),
      });
      rerender(
        <ToastProvider>
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        </ToastProvider>,
      );
    });

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(selectPromptMock).not.toHaveBeenCalledWith("prompt-private-favorite");

    selectPromptMock.mockClear();
    await act(async () => {
      useFolderStore.setState({
        selectedFolderId: "folder-private-parent",
        unlockedFolderIds: new Set<string>(["folder-private-parent"]),
      });
      rerender(
        <ToastProvider>
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        </ToastProvider>,
      );
    });

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(selectPromptMock).toHaveBeenCalledWith("prompt-private-favorite");
  });

  it("synchronizes All Prompts search results and Tab navigation when toggling showHiddenFoldersInAll without leaking private folders", async () => {
    const foldersWithPrivate: Folder[] = [
      ...folders,
      createTestFolder("folder-private", "Private Folder", {
        isPrivate: true,
        hideInAll: true,
      }),
    ];
    const privatePrompt = createTestPrompt(
      "prompt-private",
      "Release Checklist Secret",
      "folder-private",
    );

    usePromptStore.setState({
      prompts: [hiddenChildPrompt, privatePrompt, publicPrompt],
      searchQuery: "Release Checklist",
      selectedId: null,
      selectPrompt: selectPromptMock,
      promptTypeFilter: "all",
    } as Partial<ReturnType<typeof usePromptStore.getState>>);
    useFolderStore.setState({
      folders: foldersWithPrivate,
      selectedFolderId: null,
      unlockedFolderIds: new Set<string>(),
    } as Partial<ReturnType<typeof useFolderStore.getState>>);

    const view = await renderWithI18n(
      <ToastProvider>
        <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(selectPromptMock).toHaveBeenCalledWith("prompt-public");
    expect(selectPromptMock).not.toHaveBeenCalledWith("prompt-hidden-child");
    expect(selectPromptMock).not.toHaveBeenCalledWith("prompt-private");

    selectPromptMock.mockClear();
    await act(async () => {
      useUIStore.getState().setShowHiddenFoldersInAll(true);
      view.rerender(
        <ToastProvider>
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        </ToastProvider>,
      );
    });

    expect(screen.getByText("1/2")).toBeInTheDocument();
    expect(selectPromptMock).not.toHaveBeenCalledWith("prompt-private");

    const searchInput = screen.getByRole("textbox");
    selectPromptMock.mockClear();
    await act(async () => {
      fireEvent.keyDown(searchInput, { key: "Tab" });
    });

    expect(screen.getByText("2/2")).toBeInTheDocument();
    expect(selectPromptMock).toHaveBeenCalledWith("prompt-public");
    expect(selectPromptMock).not.toHaveBeenCalledWith("prompt-private");

    selectPromptMock.mockClear();
    await act(async () => {
      useUIStore.getState().setShowHiddenFoldersInAll(false);
      view.rerender(
        <ToastProvider>
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        </ToastProvider>,
      );
    });

    expect(screen.getByText("1/1")).toBeInTheDocument();
  });

  it("matches tags immediately and fulltext body hits via searchIds without leaking locked private folders", async () => {
    vi.useFakeTimers();
    try {
      const foldersWithPrivate: Folder[] = [
        ...folders,
        createTestFolder("folder-private", "Private Folder", {
          isPrivate: true,
        }),
      ];
      const taggedPublicPrompt = createTestPrompt(
        "prompt-tagged",
        "Ordinary Title",
        "folder-public",
        { tags: ["赛博朋克"] },
      );
      const bodyOnlyPublicPrompt = createTestPrompt(
        "prompt-body-public",
        "Another Title",
        "folder-public",
      );
      const bodyOnlyPrivatePrompt = createTestPrompt(
        "prompt-body-private",
        "Locked Secret",
        "folder-private",
      );
      const searchIdsMock = vi
        .fn()
        .mockResolvedValue(["prompt-body-public", "prompt-body-private"]);
      window.api.prompt.searchIds = searchIdsMock;

      usePromptStore.setState({
        prompts: [
          taggedPublicPrompt,
          bodyOnlyPublicPrompt,
          bodyOnlyPrivatePrompt,
        ],
        searchQuery: "赛博朋克",
        selectedId: null,
        selectPrompt: selectPromptMock,
        promptTypeFilter: "all",
      } as Partial<ReturnType<typeof usePromptStore.getState>>);
      useFolderStore.setState({
        folders: foldersWithPrivate,
        selectedFolderId: null,
        unlockedFolderIds: new Set<string>(),
      } as Partial<ReturnType<typeof useFolderStore.getState>>);

      await act(async () => {
        await renderWithI18n(
          <ToastProvider>
            <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
          </ToastProvider>,
          { language: "zh" },
        );
      });

      // 防抖结束前本地标签即刻命中 1/1
      expect(screen.getByText("1/1")).toBeInTheDocument();
      expect(selectPromptMock).toHaveBeenCalledWith("prompt-tagged");

      // 防抖后合并正文命中：公开正文条目计入 1/2，未解锁私密目录条目绝不泄露
      await act(async () => {
        vi.advanceTimersByTime(150);
        await Promise.resolve();
      });

      expect(searchIdsMock).toHaveBeenCalledWith("赛博朋克");
      expect(screen.getByText("1/2")).toBeInTheDocument();
      expect(selectPromptMock).not.toHaveBeenCalledWith("prompt-body-private");
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies promptTypeFilter and filterTags to top-bar count, zero-hit state, filter switches, and Tab/Shift+Tab wrap-around", async () => {
    vi.useFakeTimers();
    try {
      const textPrompt = createTestPrompt(
        "p-text-lighthouse",
        "灯塔",
        "folder-public",
        {
          promptType: "text",
          tags: ["海边"],
        },
      );
      const imagePromptOne = createTestPrompt(
        "p-image-lighthouse",
        "白色灯塔",
        "folder-public",
        {
          promptType: "image",
          tags: ["海边"],
        },
      );
      const imagePromptTwo = createTestPrompt(
        "p-image-film",
        "胶片",
        "folder-public",
        {
          promptType: "image",
          tags: ["复古"],
        },
      );
      const videoPrompt = createTestPrompt(
        "p-video-far",
        "远方",
        "folder-public",
        {
          promptType: "video",
          tags: ["海边"],
        },
      );
      const textBodyOnlyPrompt = createTestPrompt(
        "p-text-flower",
        "花海",
        "folder-public",
        {
          promptType: "text",
          tags: ["植物"],
        },
      );

      const searchIdsMock = vi.fn().mockImplementation(async (query: string) => {
        if (query === "灯塔") {
          return [
            "p-text-lighthouse",
            "p-image-lighthouse",
            "p-image-film",
            "p-video-far",
          ];
        }
        if (query === "瓷小") {
          return ["p-text-flower"];
        }
        return [];
      });
      window.api.prompt.searchIds = searchIdsMock;

      usePromptStore.setState({
        prompts: [
          textPrompt,
          imagePromptOne,
          imagePromptTwo,
          videoPrompt,
          textBodyOnlyPrompt,
        ],
        searchQuery: "瓷小",
        selectedId: null,
        selectPrompt: selectPromptMock,
        promptTypeFilter: "image",
        filterTags: [],
      } as Partial<ReturnType<typeof usePromptStore.getState>>);
      useFolderStore.setState({
        folders,
        selectedFolderId: null,
        unlockedFolderIds: new Set<string>(),
      } as Partial<ReturnType<typeof useFolderStore.getState>>);

      const view = await renderWithI18n(
        <ToastProvider>
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        </ToastProvider>,
        { language: "zh" },
      );

      await act(async () => {
        vi.advanceTimersByTime(150);
        await Promise.resolve();
      });

      // 类型筛选为「绘图」时，仅文本正文命中的「花海」不得计入顶栏也不得被自动选中
      expect(screen.getByText("无结果")).toBeInTheDocument();
      expect(selectPromptMock).not.toHaveBeenCalled();

      const searchInput = screen.getByRole("textbox");
      await act(async () => {
        fireEvent.keyDown(searchInput, { key: "Tab" });
        fireEvent.keyDown(searchInput, { key: "Tab", shiftKey: true });
      });
      expect(selectPromptMock).not.toHaveBeenCalled();

      // 切换搜索「灯塔」且保持「绘图」筛选：只命中 2 条绘图记录，双向循环绝不触碰文本/视频条目
      selectPromptMock.mockClear();
      await act(async () => {
        usePromptStore.setState({
          searchQuery: "灯塔",
          promptTypeFilter: "image",
          filterTags: [],
        });
        view.rerender(
          <ToastProvider>
            <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
          </ToastProvider>,
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(150);
        await Promise.resolve();
      });

      expect(screen.getByText("1/2")).toBeInTheDocument();
      expect(selectPromptMock).toHaveBeenLastCalledWith("p-image-lighthouse");

      selectPromptMock.mockClear();
      await act(async () => {
        fireEvent.keyDown(searchInput, { key: "Tab" });
      });
      expect(screen.getByText("2/2")).toBeInTheDocument();
      expect(selectPromptMock).toHaveBeenLastCalledWith("p-image-film");

      selectPromptMock.mockClear();
      await act(async () => {
        fireEvent.keyDown(searchInput, { key: "Tab" });
      });
      expect(screen.getByText("1/2")).toBeInTheDocument();
      expect(selectPromptMock).toHaveBeenLastCalledWith("p-image-lighthouse");

      selectPromptMock.mockClear();
      await act(async () => {
        fireEvent.keyDown(searchInput, { key: "Tab", shiftKey: true });
      });
      expect(screen.getByText("2/2")).toBeInTheDocument();
      expect(selectPromptMock).toHaveBeenLastCalledWith("p-image-film");
      expect(selectPromptMock).not.toHaveBeenCalledWith("p-video-far");
      expect(selectPromptMock).not.toHaveBeenCalledWith("p-text-lighthouse");

      // 叠加标签筛选「海边」：从 2/2 收敛为 1/1，不闪现 2/1，且只保留同时满足类型与标签的条目
      selectPromptMock.mockClear();
      await act(async () => {
        usePromptStore.setState({
          filterTags: ["海边"],
        });
        view.rerender(
          <ToastProvider>
            <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
          </ToastProvider>,
        );
      });

      expect(screen.getByText("1/1")).toBeInTheDocument();
      expect(selectPromptMock).toHaveBeenLastCalledWith("p-image-lighthouse");

      // 切换为无交集标签筛选：顶栏切为无结果，不再选中任何排除条目
      selectPromptMock.mockClear();
      await act(async () => {
        usePromptStore.setState({
          filterTags: ["植物"],
        });
        view.rerender(
          <ToastProvider>
            <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
          </ToastProvider>,
        );
      });

      expect(screen.getByText("无结果")).toBeInTheDocument();
      expect(selectPromptMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
