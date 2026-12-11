import { useState, type MouseEvent } from "react";
import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Folder, PromptSummary } from "@prompthub/shared/types";

import { FolderModal } from "../../../src/renderer/components/folder/FolderModal";
import {
  SidebarFolderContextMenu,
  useFolderHideInAllToggle,
  type FolderContextMenuState,
} from "../../../src/renderer/components/layout/SidebarFolderContextMenu";
import { SortableTree } from "../../../src/renderer/components/layout/tree/SortableTree";
import { PromptListHeader } from "../../../src/renderer/components/prompt/PromptListHeader";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import de from "../../../src/renderer/i18n/locales/de.json";
import en from "../../../src/renderer/i18n/locales/en.json";
import es from "../../../src/renderer/i18n/locales/es.json";
import fr from "../../../src/renderer/i18n/locales/fr.json";
import ja from "../../../src/renderer/i18n/locales/ja.json";
import zhTW from "../../../src/renderer/i18n/locales/zh-TW.json";
import zh from "../../../src/renderer/i18n/locales/zh.json";
import { filterVisiblePrompts } from "../../../src/renderer/services/prompt-filter";
import { useFolderStore } from "../../../src/renderer/stores/folder.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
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
    icon: "📁",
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

function FolderTreeHarness({
  onEditFolder,
}: {
  onEditFolder: (folder: Folder) => void;
}) {
  const folders = useFolderStore((state) => state.folders);
  const expandedIds = useFolderStore((state) => state.expandedIds);
  const unlockedFolderIds = useFolderStore((state) => state.unlockedFolderIds);
  const [menu, setMenu] = useState<FolderContextMenuState | null>(null);
  const toggleHideInAll = useFolderHideInAllToggle();

  const handleContextMenu = (event: MouseEvent, folder: Folder) => {
    setMenu({ x: event.clientX, y: event.clientY, folder });
  };

  return (
    <>
      <SortableTree
        folders={folders}
        selectedFolderId={null}
        expandedIds={expandedIds}
        unlockedFolderIds={unlockedFolderIds}
        isCollapsed={false}
        currentPage="home"
        onSelectFolder={vi.fn()}
        onEditFolder={onEditFolder}
        onFolderContextMenu={handleContextMenu}
        onToggleExpand={vi.fn()}
        onReorderFolders={vi.fn()}
      />
      <SidebarFolderContextMenu
        menu={menu}
        folders={folders}
        onClose={() => setMenu(null)}
        onEditFolder={onEditFolder}
        onToggleHideInAll={toggleHideInAll}
      />
    </>
  );
}

function AllViewSyncHarness() {
  const prompts = usePromptStore((state) => state.prompts);
  const folders = useFolderStore((state) => state.folders);
  const selectedFolderId = useFolderStore((state) => state.selectedFolderId);
  const unlockedFolderIds = useFolderStore((state) => state.unlockedFolderIds);
  const showHiddenFoldersInAll = useUIStore(
    (state) => state.showHiddenFoldersInAll,
  );
  const visible = filterVisiblePrompts({
    prompts,
    selectedFolderId,
    folders,
    unlockedFolderIds,
    includeHiddenFolders: showHiddenFoldersInAll,
    promptTypeFilter: "all",
  });

  return (
    <div>
      <PromptListHeader count={visible.length} />
      <ul>
        {visible.map((prompt) => (
          <li key={prompt.id}>{prompt.title}</li>
        ))}
      </ul>
    </div>
  );
}

describe("Folder hideInAll UI and v0.6.7 deferred copy alignment", () => {
  beforeEach(() => {
    installWindowMocks();
    usePromptStore.setState({
      prompts: [],
      searchQuery: "",
      filterTags: [],
      promptTypeFilter: "all",
      viewMode: "card",
    } as Partial<ReturnType<typeof usePromptStore.getState>>);
    useFolderStore.setState({
      folders: [],
      selectedFolderId: null,
      expandedIds: new Set<string>(),
      unlockedFolderIds: new Set<string>(),
    } as Partial<ReturnType<typeof useFolderStore.getState>>);
    useUIStore.setState({
      showHiddenFoldersInAll: false,
    } as Partial<ReturnType<typeof useUIStore.getState>>);
  });

  it("toggles folder hideInAll from context menu, shows EyeOff badge, handles write errors, and disables private folders", async () => {
    const publicFolder = createTestFolder("folder-work", "Work Notes", {
      order: 0,
      hideInAll: false,
    });
    const privateFolder = createTestFolder("folder-secret", "Secret Vault", {
      order: 1,
      isPrivate: true,
      hideInAll: false,
    });
    const privateChild = createTestFolder("folder-secret-child", "Secret Sub", {
      parentId: "folder-secret",
      order: 0,
      isPrivate: false,
      hideInAll: false,
    });

    const updateFolderMock = vi.fn(
      async (id: string, patch: { hideInAll?: boolean }) => {
        useFolderStore.setState((state) => ({
          folders: state.folders.map((folder) => {
            if (folder.id === id) {
              return { ...folder, ...patch };
            }
            return folder;
          }),
        }));
      },
    );

    useFolderStore.setState({
      folders: [publicFolder, privateFolder, privateChild],
      expandedIds: new Set<string>(["folder-secret"]),
      updateFolder: updateFolderMock,
    } as Partial<ReturnType<typeof useFolderStore.getState>>);

    await renderWithI18n(
      <ToastProvider>
        <FolderTreeHarness onEditFolder={vi.fn()} />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.contextMenu(screen.getByText("Work Notes"));

    const hideAction = screen.getByRole("button", { name: "在「全部」中隐藏" });
    await act(async () => {
      fireEvent.click(hideAction);
    });

    expect(updateFolderMock).toHaveBeenCalledWith("folder-work", {
      hideInAll: true,
    });
    expect(
      screen.getByLabelText("已在「全部提示词」中隐藏"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("已将「Work Notes」从「全部提示词」中隐藏"),
    ).toBeInTheDocument();

    // 再次右键显示「恢复显示」，并模拟写失败不假成功
    updateFolderMock.mockRejectedValueOnce(new Error("disk full"));
    fireEvent.contextMenu(screen.getByText("Work Notes"));
    const showAction = screen.getByRole("button", { name: "在「全部」中显示" });
    await act(async () => {
      fireEvent.click(showAction);
    });

    expect(
      screen.getByText("更新文件夹显示设置失败，请稍后重试"),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText("已在「全部提示词」中隐藏"),
    ).toBeInTheDocument();

    // 私密文件夹及其子目录禁用隐藏切换
    updateFolderMock.mockClear();
    fireEvent.contextMenu(screen.getByText("Secret Sub"));
    const privateDisabledAction = screen.getByRole("button", {
      name: "私密文件夹已独立隐藏",
    });
    expect(privateDisabledAction).toBeDisabled();
    expect(updateFolderMock).not.toHaveBeenCalled();
  });

  it("shows non-private hidden count notice in All Prompts view and toggles list visibility synchronously", async () => {
    const folders: Folder[] = [
      createTestFolder("folder-hidden", "Archive", { hideInAll: true }),
      createTestFolder("folder-hidden-child", "Archive 2025", {
        parentId: "folder-hidden",
        hideInAll: false,
      }),
      createTestFolder("folder-private", "Private", {
        isPrivate: true,
        hideInAll: true,
      }),
      createTestFolder("folder-public", "Public", { hideInAll: false }),
    ];
    const prompts: PromptSummary[] = [
      createTestPrompt("p-public", "Public Prompt", "folder-public"),
      createTestPrompt("p-hidden-1", "Archived Parent Prompt", "folder-hidden"),
      createTestPrompt(
        "p-hidden-2",
        "Archived Child Prompt",
        "folder-hidden-child",
      ),
      createTestPrompt("p-private", "Private Secret Prompt", "folder-private"),
    ];

    useFolderStore.setState({
      folders,
      selectedFolderId: null,
      unlockedFolderIds: new Set<string>(),
    } as Partial<ReturnType<typeof useFolderStore.getState>>);
    usePromptStore.setState({
      prompts,
    } as Partial<ReturnType<typeof usePromptStore.getState>>);

    await renderWithI18n(<AllViewSyncHarness />, { language: "zh" });

    // 仅计入 2 条非私密隐藏提示词，绝不计入私密文件夹的 1 条
    expect(screen.getByText("已隐藏 2 条（隐藏文件夹）")).toBeInTheDocument();
    expect(screen.getByText("Public Prompt")).toBeInTheDocument();
    expect(
      screen.queryByText("Archived Parent Prompt"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Private Secret Prompt")).not.toBeInTheDocument();

    // 一键临时显示后主列表同步展示隐藏文件夹中的 2 条，仍绝不展示私密条目
    fireEvent.click(screen.getByRole("button", { name: "临时显示" }));
    expect(
      screen.getByText("正在显示隐藏文件夹中的 2 条"),
    ).toBeInTheDocument();
    expect(screen.getByText("Archived Parent Prompt")).toBeInTheDocument();
    expect(screen.getByText("Archived Child Prompt")).toBeInTheDocument();
    expect(screen.queryByText("Private Secret Prompt")).not.toBeInTheDocument();

    // 恢复隐藏后收起
    fireEvent.click(screen.getByRole("button", { name: "恢复隐藏" }));
    expect(screen.getByText("已隐藏 2 条（隐藏文件夹）")).toBeInTheDocument();
    expect(
      screen.queryByText("Archived Parent Prompt"),
    ).not.toBeInTheDocument();

    // 切入具体文件夹后隐藏提示条自动消失
    await act(async () => {
      useFolderStore.setState({ selectedFolderId: "folder-public" });
    });
    expect(
      screen.queryByTestId("hidden-folders-notice-bar"),
    ).not.toBeInTheDocument();
  });

  it("persists hideInAll toggle when creating or editing a folder in FolderModal", async () => {
    const createFolderMock = vi.fn().mockResolvedValue(
      createTestFolder("folder-new", "Templates", { hideInAll: true }),
    );
    useFolderStore.setState({
      folders: [],
      createFolder: createFolderMock,
      updateFolder: vi.fn().mockResolvedValue(undefined),
      deleteFolder: vi.fn().mockResolvedValue(undefined),
    } as Partial<ReturnType<typeof useFolderStore.getState>>);

    const onClose = vi.fn();
    await renderWithI18n(
      <ToastProvider>
        <FolderModal isOpen={true} onClose={onClose} />
      </ToastProvider>,
      { language: "zh", settleAsyncEffects: true },
    );

    fireEvent.change(screen.getByPlaceholderText("输入文件夹名称"), {
      target: { value: "Templates" },
    });
    const hideToggle = screen.getByRole("button", { name: "在「全部」中隐藏" });
    expect(hideToggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(hideToggle);
    expect(hideToggle).toHaveAttribute("aria-pressed", "true");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });

    expect(createFolderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Templates",
        hideInAll: true,
      }),
    );
  });

  it("aligns all 7 locales GitLab auth guidance with real settings.skill menu labels and cleans zh-TW prompt prefixes", () => {
    const locales = [
      { code: "zh", data: zh },
      { code: "zh-TW", data: zhTW },
      { code: "en", data: en },
      { code: "ja", data: ja },
      { code: "de", data: de },
      { code: "es", data: es },
      { code: "fr", data: fr },
    ];

    for (const { code, data } of locales) {
      const expectedSection = data.settings.skill;
      expect(data.skill.openSkillSettingsForAuth, code).toContain(
        expectedSection,
      );
      expect(data.skill.gitPrivateAuthHint, code).toContain(expectedSection);
      expect(
        data.skill.packageReadError["gitlab-authentication"],
        code,
      ).toContain(expectedSection);

      expect(data.skill.openSkillSettingsForAuth, code).not.toContain(
        "→ Skills",
      );
      expect(data.skill.gitPrivateAuthHint, code).not.toContain("→ Skills");
      expect(
        data.skill.packageReadError["gitlab-authentication"],
        code,
      ).not.toContain("→ Skills");
    }

    expect(zhTW.prompt.systemPromptOptional).toBe("系統提示詞（選填）");
    for (const [key, value] of Object.entries(zhTW.prompt)) {
      if (typeof value === "string") {
        expect(value, `zh-TW prompt.${key}`).not.toMatch(
          /\b(System Prompt|User Prompt)\b/,
        );
      }
    }
  });
});
