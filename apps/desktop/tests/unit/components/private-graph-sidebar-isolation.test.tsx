import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { forwardRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Folder,
  Prompt,
  PromptRelation,
  PromptSummary,
} from "@prompthub/shared/types";

import { PromptWorkspace } from "../../../src/renderer/components/layout/PromptWorkspace";
import { PromptWorkspaceProvider } from "../../../src/renderer/components/layout/PromptWorkspaceContext";
import { PromptWorkspaceViewRoutes } from "../../../src/renderer/components/layout/PromptWorkspaceViewRoutes";
import { Sidebar } from "../../../src/renderer/components/layout/Sidebar";
import { usePromptWorkspaceController } from "../../../src/renderer/components/layout/usePromptWorkspaceController";
import { useSidebarPromptController } from "../../../src/renderer/components/layout/useSidebarPromptController";
import { ImageGenerationWorkbench } from "../../../src/renderer/components/prompt/ImageGenerationWorkbench";
import { TagManagerModal } from "../../../src/renderer/components/prompt/TagManagerModal";
import type { PromptGraphNode } from "../../../src/renderer/components/prompt/prompt-graph-layout";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import {
  filterGraphVisiblePrompts,
  filterVisiblePrompts,
} from "../../../src/renderer/services/prompt-filter";
import { useFolderStore } from "../../../src/renderer/stores/folder.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const graphState = vi.hoisted(() => ({
  props: null as null | {
    graphData: {
      nodes: PromptGraphNode[];
      links: Array<{ id: string; source: string; target: string }>;
    };
    onNodeClick?: (node: PromptGraphNode) => void;
  },
}));

vi.mock("react-force-graph-2d", () => ({
  __esModule: true,
  default: forwardRef((props: NonNullable<typeof graphState.props>, _ref) => {
    graphState.props = props;
    return (
      <div
        data-testid="force-graph-mock"
        data-node-ids={props.graphData.nodes.map((node) => node.id).join(",")}
        data-link-ids={props.graphData.links.map((link) => link.id).join(",")}
      >
        {props.graphData.nodes.map((node) => (
          <button
            key={node.id}
            type="button"
            data-testid={`graph-node-${node.id}`}
            onClick={() => props.onNodeClick?.(node)}
          >
            {node.title}
          </button>
        ))}
      </div>
    );
  }),
}));

const TIMESTAMP_ISO = "2026-12-17T00:00:00.000Z";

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

function createFullPrompt(
  id: string,
  title: string,
  folderId: string | null,
  overrides: Partial<Prompt> = {},
): Prompt {
  return {
    id,
    title,
    description: `${title} description`,
    promptType: "text",
    systemPrompt: `SYSTEM_BODY_${id}`,
    userPrompt: `USER_BODY_${id}`,
    variables: [],
    tags: [],
    folderId,
    isFavorite: false,
    isPinned: false,
    version: 1,
    currentVersion: 1,
    usageCount: 0,
    createdAt: TIMESTAMP_ISO,
    updatedAt: TIMESTAMP_ISO,
    ...overrides,
  };
}

function toSummary(prompt: Prompt): PromptSummary {
  return {
    id: prompt.id,
    title: prompt.title,
    description: prompt.description,
    promptType: prompt.promptType,
    tags: prompt.tags,
    folderId: prompt.folderId,
    parentId: prompt.parentId,
    isFavorite: prompt.isFavorite,
    isPinned: prompt.isPinned,
    version: prompt.version,
    currentVersion: prompt.currentVersion,
    usageCount: prompt.usageCount,
    createdAt: prompt.createdAt,
    updatedAt: prompt.updatedAt,
  };
}

function GraphRoutesHarness() {
  const controller = usePromptWorkspaceController();
  return (
    <PromptWorkspaceProvider value={controller}>
      <PromptWorkspaceViewRoutes />
      <div
        data-testid="detail-modal-state"
        data-open={String(controller.state.dialogs.isDetailModalOpen)}
        data-prompt-id={controller.state.dialogs.detailPrompt?.id ?? ""}
        data-prompt-body={controller.state.dialogs.detailPrompt?.userPrompt ?? ""}
      />
    </PromptWorkspaceProvider>
  );
}

function SidebarMetricsProbe() {
  const controller = useSidebarPromptController("home", vi.fn());
  return (
    <div
      data-testid="sidebar-metrics-probe"
      data-total={String(controller.promptStats.totalCount)}
      data-text={String(controller.promptStats.textCount)}
      data-image={String(controller.promptStats.imageCount)}
      data-video={String(controller.promptStats.videoCount)}
      data-favorite={String(controller.favoriteCount)}
      data-graph={String(controller.graphCount)}
      data-tags={controller.uniqueTags.join(",")}
    />
  );
}

describe("PRIVATE-GRAPH-SIDEBAR-071 privacy and visibility isolation", () => {
  const publicFolder = createFolder("folder-public", "公开目录", { order: 0 });
  const hiddenFolder = createFolder("folder-hidden", "归档隐藏目录", {
    order: 1,
    hideInAll: true,
  });
  const privateParent = createFolder("folder-private-a", "机密父目录", {
    order: 2,
    isPrivate: true,
  });
  const privateNormalChild = createFolder(
    "folder-private-a-sub",
    "机密普通子目录",
    {
      order: 0,
      parentId: "folder-private-a",
      isPrivate: false,
    },
  );
  const privateNestedChild = createFolder(
    "folder-private-a-nested",
    "嵌套机密子目录",
    {
      order: 1,
      parentId: "folder-private-a",
      isPrivate: true,
    },
  );
  const privateOther = createFolder("folder-private-b", "机密目录 B", {
    order: 3,
    isPrivate: true,
  });

  const folders: Folder[] = [
    publicFolder,
    hiddenFolder,
    privateParent,
    privateNormalChild,
    privateNestedChild,
    privateOther,
  ];

  const publicText = createFullPrompt("p-public-text", "公开文本提示词", "folder-public", {
    promptType: "text",
    tags: ["public-tag"],
    isFavorite: true,
  });
  const publicImage = createFullPrompt("p-public-image", "公开绘图提示词", "folder-public", {
    promptType: "image",
    tags: ["image-tag"],
  });
  const hiddenVideoFav = createFullPrompt(
    "p-hidden-video-fav",
    "隐藏视频收藏提示词",
    "folder-hidden",
    {
      promptType: "video",
      tags: ["hidden-only-tag"],
      isFavorite: true,
    },
  );
  const privateParentText = createFullPrompt(
    "p-private-parent",
    "机密父目录正文",
    "folder-private-a",
    {
      promptType: "text",
      tags: ["secret-parent-tag"],
      isFavorite: true,
      userPrompt: "TOP_SECRET_PARENT_BODY",
    },
  );
  const privateSubImage = createFullPrompt(
    "p-private-sub-image",
    "机密子目录绘图",
    "folder-private-a-sub",
    {
      promptType: "image",
      tags: ["secret-sub-tag"],
      userPrompt: "TOP_SECRET_IMAGE_BODY",
    },
  );
  const privateNestedText = createFullPrompt(
    "p-private-nested",
    "嵌套机密子目录正文",
    "folder-private-a-nested",
    {
      promptType: "text",
      tags: ["secret-nested-tag"],
      userPrompt: "TOP_SECRET_NESTED_BODY",
    },
  );
  const privateOtherText = createFullPrompt(
    "p-private-other",
    "机密目录B正文",
    "folder-private-b",
    {
      promptType: "text",
      tags: ["secret-other-tag"],
      userPrompt: "TOP_SECRET_OTHER_BODY",
    },
  );

  const fullPrompts: Prompt[] = [
    publicText,
    publicImage,
    hiddenVideoFav,
    privateParentText,
    privateSubImage,
    privateNestedText,
    privateOtherText,
  ];
  const summaryPrompts: PromptSummary[] = fullPrompts.map(toSummary);

  const relations: PromptRelation[] = [
    {
      id: "rel-public-pair",
      sourcePromptId: publicText.id,
      targetPromptId: publicImage.id,
      kind: "depends_on",
      note: null,
      createdAt: TIMESTAMP_ISO,
      updatedAt: TIMESTAMP_ISO,
    },
    {
      id: "rel-public-to-hidden",
      sourcePromptId: publicText.id,
      targetPromptId: hiddenVideoFav.id,
      kind: "related_to",
      note: null,
      createdAt: TIMESTAMP_ISO,
      updatedAt: TIMESTAMP_ISO,
    },
    {
      id: "rel-public-to-private",
      sourcePromptId: publicText.id,
      targetPromptId: privateParentText.id,
      kind: "related_to",
      note: null,
      createdAt: TIMESTAMP_ISO,
      updatedAt: TIMESTAMP_ISO,
    },
    {
      id: "rel-private-to-nested",
      sourcePromptId: privateParentText.id,
      targetPromptId: privateNestedText.id,
      kind: "depends_on",
      note: null,
      createdAt: TIMESTAMP_ISO,
      updatedAt: TIMESTAMP_ISO,
    },
  ];

  const getPromptDetailMock = vi.fn();

  beforeEach(() => {
    graphState.props = null;
    getPromptDetailMock.mockReset();
    getPromptDetailMock.mockImplementation(async (id: string) => {
      return fullPrompts.find((item) => item.id === id) ?? null;
    });

    installWindowMocks({
      api: {
        generation: {
          list: vi.fn().mockResolvedValue([]),
        },
        prompt: {
          getAllTags: vi
            .fn()
            .mockResolvedValue([
              "public-tag",
              "image-tag",
              "hidden-only-tag",
              "secret-parent-tag",
              "secret-sub-tag",
              "secret-nested-tag",
              "secret-other-tag",
            ]),
        },
      },
    });

    useFolderStore.setState({
      folders,
      selectedFolderId: null,
      expandedIds: new Set<string>(["folder-private-a"]),
      unlockedFolderIds: new Set<string>(),
    });

    usePromptStore.setState({
      prompts: summaryPrompts,
      promptDetailCache: Object.fromEntries(
        fullPrompts.map((item) => [item.id, item]),
      ),
      relations,
      outputFormatItems: [],
      selectedId: null,
      selectedIds: [],
      isBatchSelectionActive: false,
      lastSelectedId: null,
      selectionRevision: 0,
      searchQuery: "",
      filterTags: [],
      promptTypeFilter: "all",
      viewMode: "card",
      lastListViewMode: "card",
      getPromptDetail: getPromptDetailMock,
    } as Partial<ReturnType<typeof usePromptStore.getState>>);

    useSettingsStore.setState({
      desktopHomeModules: ["prompt"],
      promptTagCatalog: ["manual-catalog-tag"],
      tagFilterMode: "multi",
      tagsSectionHeight: 180,
      isTagsSectionCollapsed: false,
      aiModels: [],
      aiApiKey: "",
      renderMarkdown: false,
      showCopyNotification: false,
      motionPreference: "off",
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);

    useSkillStore.setState({
      skills: [],
      deployedSkillNames: new Set<string>(),
      filterTags: [],
      filterType: "all",
      searchQuery: "",
      storeView: "my-skills",
    } as Partial<ReturnType<typeof useSkillStore.getState>>);

    useRulesStore.setState({
      files: [],
      searchQuery: "",
    } as Partial<ReturnType<typeof useRulesStore.getState>>);

    useUIStore.setState({
      appModule: "prompt",
      viewMode: "prompt",
      isSidebarCollapsed: false,
      isWorkbenchSidebarExpanded: false,
      showHiddenFoldersInAll: false,
    } as Partial<ReturnType<typeof useUIStore.getState>>);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks locked private, nested private, and hideInAll prompts from graph nodes/links, blocks passwordless detail modal opening, and updates on unlock/relock", async () => {
    usePromptStore.setState({ viewMode: "graph" });

    await renderWithI18n(
      <ToastProvider>
        <GraphRoutesHarness />
      </ToastProvider>,
      { language: "zh", settleAsyncEffects: true },
    );

    const mockGraph = await screen.findByTestId("force-graph-mock");
    expect(mockGraph.getAttribute("data-node-ids")).toBe(
      "p-public-text,p-public-image",
    );
    expect(mockGraph.getAttribute("data-link-ids")).toBe("rel-public-pair");

    // 尝试直接调用 onNodeClick 传入上锁私密 Prompt ID：必须拦截，不调 getPromptDetail 也不弹详情弹窗
    await act(async () => {
      graphState.props?.onNodeClick?.({
        id: privateParentText.id,
        title: privateParentText.title,
        promptType: "text",
        degree: 0,
        hasHierarchy: false,
        hasSemanticRelation: false,
      });
      await Promise.resolve();
    });
    expect(getPromptDetailMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("detail-modal-state")).toHaveAttribute(
      "data-open",
      "false",
    );

    // 点击公开节点可正常打开详情弹窗
    await act(async () => {
      fireEvent.click(screen.getByTestId("graph-node-p-public-text"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId("detail-modal-state")).toHaveAttribute(
        "data-open",
        "true",
      );
      expect(screen.getByTestId("detail-modal-state")).toHaveAttribute(
        "data-prompt-id",
        publicText.id,
      );
    });

    // 开启临时显示隐藏目录后，非私密 hideInAll 节点与边进入图谱，私密目录依然不可见
    await act(async () => {
      useUIStore.setState({ showHiddenFoldersInAll: true });
    });
    expect(mockGraph.getAttribute("data-node-ids")).toBe(
      "p-public-text,p-public-image,p-hidden-video-fav",
    );
    expect(mockGraph.getAttribute("data-link-ids")).toBe(
      "rel-public-pair,rel-public-to-hidden",
    );

    // 关闭临时显示并解锁机密父目录：父目录及普通子目录可见，嵌套机密子目录仍被排除
    await act(async () => {
      useUIStore.setState({ showHiddenFoldersInAll: false });
      useFolderStore.getState().unlockAndSelectFolder(privateParent.id);
    });
    expect(mockGraph.getAttribute("data-node-ids")).toBe(
      "p-public-text,p-public-image,p-private-parent,p-private-sub-image",
    );
    expect(mockGraph.getAttribute("data-link-ids")).toBe(
      "rel-public-pair,rel-public-to-private",
    );

    // 异步竞态防护：解锁时点击私密节点触发挂起请求，在返回前切离重锁，返回后绝不弹出私密详情弹窗
    let resolvePendingDetail: ((value: Prompt | null) => void) | null = null;
    getPromptDetailMock.mockImplementationOnce(
      () =>
        new Promise<Prompt | null>((resolve) => {
          resolvePendingDetail = resolve;
        }),
    );

    await act(async () => {
      useFolderStore.getState().unlockAndSelectFolder(privateParent.id);
    });
    // 重置先前的公开详情弹窗状态以便观测本次调用
    await act(async () => {
      fireEvent.click(screen.getByTestId("graph-node-p-private-parent"));
    });
    expect(getPromptDetailMock).toHaveBeenLastCalledWith(privateParentText.id);

    // 切离至「全部」触发重锁
    await act(async () => {
      useFolderStore.getState().selectFolder(null);
    });
    expect(mockGraph.getAttribute("data-node-ids")).toBe(
      "p-public-text,p-public-image",
    );
    expect(mockGraph.getAttribute("data-link-ids")).toBe("rel-public-pair");

    // 迟到的详情结果返回，不得覆盖或打开私密详情弹窗
    await act(async () => {
      resolvePendingDetail?.(privateParentText);
      await Promise.resolve();
    });
    expect(screen.getByTestId("detail-modal-state")).not.toHaveAttribute(
      "data-prompt-id",
      privateParentText.id,
    );
    expect(screen.getByTestId("detail-modal-state")).not.toHaveAttribute(
      "data-prompt-body",
      "TOP_SECRET_PARENT_BODY",
    );
  });

  it("aligns sidebar badges and tag cloud with visible list counts, excludes locked private tags, preserves promptTagCatalog and folderPromptCounts", async () => {
    useUIStore.setState({ isSidebarCollapsed: false });

    await renderWithI18n(
      <ToastProvider>
        <Sidebar currentPage="home" onNavigate={vi.fn()} layout="panel" />
        <SidebarMetricsProbe />
      </ToastProvider>,
      { language: "zh", settleAsyncEffects: true },
    );

    const expectedAllCount = filterVisiblePrompts({
      prompts: summaryPrompts,
      selectedFolderId: null,
      folders,
      unlockedFolderIds: new Set<string>(),
      includeHiddenFolders: false,
      promptTypeFilter: "all",
    }).length;
    const expectedTextCount = filterVisiblePrompts({
      prompts: summaryPrompts,
      selectedFolderId: null,
      folders,
      unlockedFolderIds: new Set<string>(),
      includeHiddenFolders: false,
      promptTypeFilter: "text",
    }).length;
    const expectedImageCount = filterVisiblePrompts({
      prompts: summaryPrompts,
      selectedFolderId: null,
      folders,
      unlockedFolderIds: new Set<string>(),
      includeHiddenFolders: false,
      promptTypeFilter: "image",
    }).length;
    const expectedVideoCount = filterVisiblePrompts({
      prompts: summaryPrompts,
      selectedFolderId: null,
      folders,
      unlockedFolderIds: new Set<string>(),
      includeHiddenFolders: false,
      promptTypeFilter: "video",
    }).length;
    const expectedFavCount = filterVisiblePrompts({
      prompts: summaryPrompts,
      selectedFolderId: "favorites",
      folders,
      unlockedFolderIds: new Set<string>(),
      promptTypeFilter: "all",
    }).length;
    const expectedGraphCount = filterGraphVisiblePrompts({
      prompts: summaryPrompts,
      folders,
      unlockedFolderIds: new Set<string>(),
      includeHiddenFolders: false,
    }).length;

    // 收藏包含公开收藏(1) + 非私密隐藏目录收藏(1) = 2，不含私密目录收藏
    expect(expectedAllCount).toBe(2);
    expect(expectedTextCount).toBe(1);
    expect(expectedImageCount).toBe(1);
    expect(expectedVideoCount).toBe(0);
    expect(expectedFavCount).toBe(2);
    expect(expectedGraphCount).toBe(2);

    const probe = screen.getByTestId("sidebar-metrics-probe");
    expect(probe).toHaveAttribute("data-total", String(expectedAllCount));
    expect(probe).toHaveAttribute("data-text", String(expectedTextCount));
    expect(probe).toHaveAttribute("data-image", String(expectedImageCount));
    expect(probe).toHaveAttribute("data-video", String(expectedVideoCount));
    expect(probe).toHaveAttribute("data-favorite", String(expectedFavCount));
    expect(probe).toHaveAttribute("data-graph", String(expectedGraphCount));

    const favoritesButton = screen.getByRole("button", { name: /收藏/ });
    const graphButton = screen.getByRole("button", { name: /关系图谱/ });
    expect(within(favoritesButton).getByText(String(expectedFavCount))).toBeInTheDocument();
    expect(within(graphButton).getByText(String(expectedGraphCount))).toBeInTheDocument();

    // 侧栏标签云：可见公开标签 + 用户维护的 promptTagCatalog 静态标签；绝不泄露私密或默认隐藏目录专属标签
    expect(screen.getByRole("button", { name: "public-tag" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "image-tag" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "manual-catalog-tag" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "hidden-only-tag" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "secret-parent-tag" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "secret-sub-tag" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "secret-nested-tag" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "secret-other-tag" }),
    ).not.toBeInTheDocument();

    // 目录树 folderPromptCounts 保留既有直属计数契约（公开目录 2 条）
    const publicFolderRow = screen.getByText("公开目录").closest("[data-tree-item]");
    expect(publicFolderRow).not.toBeNull();
    expect(within(publicFolderRow as HTMLElement).getByLabelText("2")).toBeInTheDocument();

    // 开启「临时显示隐藏文件夹」后：全部(3)、视频(1)、图谱(3)同步纳入非私密 hideInAll，绝不含私密目录
    await act(async () => {
      useUIStore.setState({ showHiddenFoldersInAll: true });
    });
    expect(probe).toHaveAttribute("data-total", "3");
    expect(probe).toHaveAttribute("data-text", "1");
    expect(probe).toHaveAttribute("data-image", "1");
    expect(probe).toHaveAttribute("data-video", "1");
    expect(probe).toHaveAttribute("data-favorite", "2");
    expect(probe).toHaveAttribute("data-graph", "3");
    expect(within(graphButton).getByText("3")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "hidden-only-tag" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "secret-parent-tag" }),
    ).not.toBeInTheDocument();

    // 关闭临时显示并解锁机密父目录 A：父目录与普通子目录标签立即可见、图谱计数同步包含已解锁目录，嵌套私密子目录与 B 标签依然隐藏
    await act(async () => {
      useUIStore.setState({ showHiddenFoldersInAll: false });
      useFolderStore.getState().unlockAndSelectFolder(privateParent.id);
    });
    expect(probe).toHaveAttribute("data-total", "2");
    expect(probe).toHaveAttribute("data-favorite", "2");
    expect(probe).toHaveAttribute("data-graph", "4");
    expect(
      screen.getByRole("button", { name: "secret-parent-tag" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "secret-sub-tag" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "secret-nested-tag" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "secret-other-tag" }),
    ).not.toBeInTheDocument();

    // 切回「全部」触发重锁：已解锁私密目录标签立即消失，图谱计数回落为 2
    await act(async () => {
      useFolderStore.getState().selectFolder(null);
    });
    expect(probe).toHaveAttribute("data-graph", "2");
    expect(
      screen.queryByRole("button", { name: "secret-parent-tag" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "secret-sub-tag" }),
    ).not.toBeInTheDocument();

    // 折叠侧栏校验：折叠标签弹窗同样排除上锁私密与默认隐藏目录标签
    await act(async () => {
      useUIStore.setState({ isSidebarCollapsed: true });
    });
    expect(
      screen.getByRole("button", { name: "全部 Prompts" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("标签"));
    expect(screen.getByRole("button", { name: "public-tag" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "manual-catalog-tag" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "secret-parent-tag" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "hidden-only-tag" }),
    ).not.toBeInTheDocument();
  });

  it("converges sibling direct-read entrypoints: detail relations, description @-mentions, TagManagerModal, and ImageGenerationWorkbench never leak locked private prompts", async () => {
    // 1. TagManagerModal 不泄露上锁私密专属标签，且保留 promptTagCatalog 静态标签
    const { unmount: unmountTagManager } = await renderWithI18n(
      <ToastProvider>
        <TagManagerModal isOpen onClose={vi.fn()} resourceType="prompt" />
      </ToastProvider>,
      { language: "zh", settleAsyncEffects: true },
    );

    await waitFor(() => {
      expect(screen.getByText("public-tag")).toBeInTheDocument();
      expect(screen.getByText("manual-catalog-tag")).toBeInTheDocument();
    });
    expect(screen.queryByText("secret-parent-tag")).not.toBeInTheDocument();
    expect(screen.queryByText("secret-sub-tag")).not.toBeInTheDocument();
    expect(screen.queryByText("secret-nested-tag")).not.toBeInTheDocument();
    expect(screen.queryByText("secret-other-tag")).not.toBeInTheDocument();
    unmountTagManager();

    // 2. ImageGenerationWorkbench 不列出上锁私密绘图 Prompt
    const { unmount: unmountWorkbench } = await renderWithI18n(
      <ToastProvider>
        <ImageGenerationWorkbench />
      </ToastProvider>,
      { language: "zh", settleAsyncEffects: true },
    );

    expect(screen.queryByText("机密子目录绘图")).not.toBeInTheDocument();
    unmountWorkbench();

    // 3. 主工作区公开 Prompt 详情：关联提示词与描述 @ 提及不泄露上锁私密 Prompt 标题
    usePromptStore.setState({
      viewMode: "card",
      selectedId: publicText.id,
    });
    await renderWithI18n(
      <ToastProvider>
        <PromptWorkspace />
      </ToastProvider>,
      { language: "zh", settleAsyncEffects: true },
    );

    expect(screen.queryByText("机密父目录正文")).not.toBeInTheDocument();
    expect(screen.queryByText("嵌套机密子目录正文")).not.toBeInTheDocument();
  });
});
