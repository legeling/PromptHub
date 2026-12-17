import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, PromptSummary } from "@prompthub/shared/types";
import { Sidebar } from "../../../src/renderer/components/layout/Sidebar";
import { TopBar } from "../../../src/renderer/components/layout/TopBar";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { filterVisiblePrompts } from "../../../src/renderer/services/prompt-filter";
import { useFolderStore } from "../../../src/renderer/stores/folder.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const TIMESTAMP_ISO = "2026-12-17T00:00:00.000Z";
const FULLTEXT_DEBOUNCE_MS = 150;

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
  };
}

describe("Sidebar private folder unlock end-to-end flow", () => {
  const selectPromptMock = vi.fn();

  const publicFolder = createTestFolder("folder-public", "公开目录", {
    order: 0,
  });
  const privateFolderA = createTestFolder("folder-private-a", "机密目录 A", {
    order: 1,
    isPrivate: true,
  });
  const privateFolderB = createTestFolder("folder-private-b", "机密目录 B", {
    order: 2,
    isPrivate: true,
  });
  const nestedChildOfA = createTestFolder(
    "folder-private-a-child",
    "机密子目录",
    {
      order: 0,
      parentId: "folder-private-a",
      isPrivate: false,
    },
  );

  const folders: Folder[] = [
    publicFolder,
    privateFolderA,
    privateFolderB,
    nestedChildOfA,
  ];

  const promptInPublic = createTestPrompt(
    "p-public",
    "公开提示词",
    "folder-public",
  );
  const promptInA = createTestPrompt(
    "p-private-a",
    "机密提示词 A",
    "folder-private-a",
  );
  const promptInChildOfA = createTestPrompt(
    "p-private-a-child",
    "嵌套机密提示词",
    "folder-private-a-child",
  );
  const promptInB = createTestPrompt(
    "p-private-b",
    "机密提示词 B",
    "folder-private-b",
  );

  beforeEach(() => {
    vi.useFakeTimers();
    selectPromptMock.mockReset();
    installWindowMocks();
    window.api.security.unlock = vi.fn().mockResolvedValue({ success: true });
    window.api.prompt.searchIds = vi
      .fn()
      .mockImplementation(async (keyword: string) => {
        if (keyword === "OMEGA_SECRET_A") {
          return ["p-private-a"];
        }
        if (keyword === "OMEGA_SECRET_B") {
          return ["p-private-b"];
        }
        if (keyword === "OMEGA_CHILD_A") {
          return ["p-private-a-child"];
        }
        return [];
      });

    useFolderStore.setState({
      folders,
      selectedFolderId: null,
      expandedIds: new Set<string>(["folder-private-a"]),
      unlockedFolderIds: new Set<string>(),
    });
    usePromptStore.setState({
      prompts: [promptInPublic, promptInA, promptInChildOfA, promptInB],
      searchQuery: "",
      selectedId: null,
      selectPrompt: selectPromptMock,
      promptTypeFilter: "all",
      filterTags: [],
      viewMode: "card",
    } as Partial<ReturnType<typeof usePromptStore.getState>>);
    useRulesStore.setState({
      files: [],
      searchQuery: "",
    } as Partial<ReturnType<typeof useRulesStore.getState>>);
    useSettingsStore.setState({
      aiApiKey: "",
      aiModels: [],
      creationMode: "manual",
      isDarkMode: false,
      promptTagCatalog: [],
      tagFilterMode: "multi",
      tagsSectionHeight: 160,
      isTagsSectionCollapsed: false,
      lastActiveFolderId: null,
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

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("unlocks a private folder on the very first password entry from All, supports fulltext search, and relocks when switching folders", async () => {
    await act(async () => {
      await renderWithI18n(
        <ToastProvider>
          <Sidebar
            currentPage="home"
            onNavigate={vi.fn()}
            layout="panel"
          />
          <TopBar onOpenSettings={vi.fn()} updateAvailable={null} />
        </ToastProvider>,
        { language: "zh" },
      );
    });

    // 1. 从「全部」首次点击「机密目录 A」并输入主密码一次，应立即解锁且保持选中（不再被二次重锁）
    await act(async () => {
      fireEvent.click(screen.getByText("机密目录 A"));
    });

    const passwordInput = screen.getByPlaceholderText("请输入主密码");
    await act(async () => {
      fireEvent.change(passwordInput, { target: { value: "master-123" } });
      fireEvent.click(screen.getByRole("button", { name: "解锁" }));
      await Promise.resolve();
    });

    expect(window.api.security.unlock).toHaveBeenCalledTimes(1);
    expect(useFolderStore.getState().selectedFolderId).toBe("folder-private-a");
    expect(
      useFolderStore.getState().unlockedFolderIds.has("folder-private-a"),
    ).toBe(true);
    expect(screen.queryByPlaceholderText("请输入主密码")).not.toBeInTheDocument();

    // 解锁后目录内 Prompt 立即可见
    const visibleAfterFirstUnlock = filterVisiblePrompts({
      prompts: usePromptStore.getState().prompts,
      selectedFolderId: useFolderStore.getState().selectedFolderId,
      folders,
      unlockedFolderIds: useFolderStore.getState().unlockedFolderIds,
      promptTypeFilter: "all",
    });
    expect(visibleAfterFirstUnlock.map((prompt) => prompt.id)).toEqual([
      "p-private-a",
      "p-private-a-child",
    ]);

    // 顶栏全文搜索正文词在防抖后立即命中 1/1
    const searchInput = screen.getByRole("textbox");
    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "OMEGA_SECRET_A" } });
    });
    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_DEBOUNCE_MS);
      await Promise.resolve();
    });

    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(selectPromptMock).toHaveBeenLastCalledWith("p-private-a");

    // 2. 从已解锁的「机密目录 A」切到「机密目录 B」并解锁：仅 B 解锁，A 立即自动重锁
    await act(async () => {
      fireEvent.click(screen.getByText("机密目录 B"));
    });

    const secondPasswordInput = screen.getByPlaceholderText("请输入主密码");
    await act(async () => {
      fireEvent.change(secondPasswordInput, { target: { value: "master-123" } });
      fireEvent.click(screen.getByRole("button", { name: "解锁" }));
      await Promise.resolve();
    });

    expect(useFolderStore.getState().selectedFolderId).toBe("folder-private-b");
    expect(Array.from(useFolderStore.getState().unlockedFolderIds)).toEqual([
      "folder-private-b",
    ]);

    // 切到 B 后，先前 A 的全文搜索词立刻变为无结果（A 已重锁且不在 B 内）
    expect(screen.getByText("无结果")).toBeInTheDocument();

    // 3. 切回普通目录后，B 自动上锁且全文搜索零泄漏
    await act(async () => {
      fireEvent.click(screen.getByText("公开目录"));
    });
    expect(useFolderStore.getState().selectedFolderId).toBe("folder-public");
    expect(useFolderStore.getState().unlockedFolderIds.size).toBe(0);

    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "OMEGA_SECRET_B" } });
    });
    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(screen.getByText("无结果")).toBeInTheDocument();

    // 4. 在锁定态下直接点击私密父目录下的「机密子目录」：弹窗解锁一次后整链生效并可搜到子目录正文
    await act(async () => {
      fireEvent.click(screen.getByText("机密子目录"));
    });

    const nestedPasswordInput = screen.getByPlaceholderText("请输入主密码");
    await act(async () => {
      fireEvent.change(nestedPasswordInput, { target: { value: "master-123" } });
      fireEvent.click(screen.getByRole("button", { name: "解锁" }));
      await Promise.resolve();
    });

    expect(useFolderStore.getState().selectedFolderId).toBe(
      "folder-private-a-child",
    );
    expect(Array.from(useFolderStore.getState().unlockedFolderIds)).toEqual([
      "folder-private-a",
    ]);

    await act(async () => {
      fireEvent.change(searchInput, { target: { value: "OMEGA_CHILD_A" } });
    });
    await act(async () => {
      vi.advanceTimersByTime(FULLTEXT_DEBOUNCE_MS);
      await Promise.resolve();
    });
    expect(screen.getByText("1/1")).toBeInTheDocument();
    expect(selectPromptMock).toHaveBeenLastCalledWith("p-private-a-child");
  });
});
