import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { emptyPluginInventory, getPluginTargetMatrix } from "@prompthub/core";
import type {
  PluginLibraryEntry,
  PluginLibraryFile,
  PluginTargetCompatibility,
} from "@prompthub/shared/types/plugin";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import { AgentPluginView } from "../../../src/renderer/components/plugin/PluginAgentViews";
import { PluginManager } from "../../../src/renderer/components/plugin/PluginManager";
import { PluginPlatformPanel } from "../../../src/renderer/components/plugin/PluginPlatformPanel";
import { filterVisiblePluginTargets } from "../../../src/renderer/components/plugin/plugin-detail-utils";
import { formatPluginActionErrorMessage } from "../../../src/renderer/components/plugin/plugin-manager-utils";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useMcpStore } from "../../../src/renderer/stores/mcp.store";
import { usePluginStore } from "../../../src/renderer/stores/plugin.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { useUIStore } from "../../../src/renderer/stores/ui.store";
import { renderWithI18n } from "../../helpers/i18n";

function createDeferredPromise() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createDistributedFixturePlugin(
  distributedTargetIds: string[],
): PluginLibraryEntry {
  return {
    id: "fixture",
    name: "fixture",
    displayName: "Fixture",
    trustLevel: "custom",
    inventory: emptyPluginInventory(),
    classification: "bundle",
    source: { kind: "local" },
    distributedTargetIds,
    installedAt: 1,
    updatedAt: 1,
  };
}

function getSharedAndCodexTargets(): {
  sharedTarget: PluginTargetCompatibility;
  codexTarget: PluginTargetCompatibility;
} {
  const matrix = getPluginTargetMatrix();
  const sharedTarget = matrix.find((target) => target.id === "shared-agents");
  const codexTarget = matrix.find((target) => target.id === "codex");
  if (!sharedTarget || !codexTarget) {
    throw new Error("Expected shared-agents and codex in plugin target matrix");
  }
  return { sharedTarget, codexTarget };
}

function setupPluginManagerForSharedRemoval(
  targets: PluginTargetCompatibility[],
  initialPlugin: PluginLibraryEntry,
  removeImpl?: (params: {
    pluginId: string;
    targetIds: string[];
  }) => Promise<unknown>,
) {
  let currentLibrary: PluginLibraryFile = {
    kind: "prompthub-plugin-library",
    version: 1,
    updatedAt: "2026-12-12T00:00:00.000Z",
    plugins: [initialPlugin],
  };

  usePluginStore.setState({
    library: null,
    distributionSnapshot: {},
    distributionError: null,
    isLoadingMarkets: false,
    marketErrors: {},
    marketEntries: [],
    marketPreviews: {},
    marketSources: [],
    sourceUpdateChecks: {},
    packageHealthChecks: {},
    targetMatrix: [],
    selectedTab: "targets",
    selectedMarketSourceId: "prompthub-official",
    libraryViewMode: "gallery",
    libraryGalleryColumns: "auto",
    filterTags: [],
    searchQuery: "",
    isLoading: false,
    error: null,
  });
  useSkillStore.setState({
    skills: [],
    translationCache: {},
    scanLocalPreview: vi.fn().mockResolvedValue([]),
    importScannedSkills: vi.fn().mockResolvedValue({
      importedCount: 0,
      importedSkills: [],
      skipped: [],
      failed: [],
    }),
    loadSkills: vi.fn().mockResolvedValue(undefined),
  });
  useMcpStore.setState({
    library: null,
    selectedServerId: null,
    selectedTab: "library",
    importFile: vi.fn().mockResolvedValue(undefined),
    load: vi.fn().mockResolvedValue(undefined),
  });
  useUIStore.setState({
    appModule: "plugin",
    viewMode: "prompt",
  });
  useSettingsStore.setState({
    skillListPageSize: 10,
    disabledPlatformIds: [],
  });

  window.api.skill.getSupportedPlatforms = vi
    .fn()
    .mockResolvedValue(SKILL_PLATFORMS);
  window.api.skill.detectPlatforms = vi.fn().mockResolvedValue(["codex"]);

  const defaultRemoveImpl = async ({
    pluginId,
    targetIds,
  }: {
    pluginId: string;
    targetIds: string[];
  }) => {
    const nextLibrary: PluginLibraryFile = {
      ...currentLibrary,
      plugins: currentLibrary.plugins.map((plugin) => {
        if (plugin.id !== pluginId) {
          return plugin;
        }
        return {
          ...plugin,
          distributedTargetIds: (plugin.distributedTargetIds ?? []).filter(
            (id) => !targetIds.includes(id),
          ),
        };
      }),
    };
    currentLibrary = nextLibrary;
    return {
      plugin: nextLibrary.plugins.find((plugin) => plugin.id === pluginId),
      library: nextLibrary,
      removedTargetIds: targetIds,
      skippedTargetIds: [],
    };
  };

  window.api.plugin = {
    ...window.api.plugin,
    getLibrary: vi.fn().mockImplementation(async () => currentLibrary),
    getDistributionStatus: vi.fn().mockResolvedValue({}),
    listMarket: vi.fn().mockResolvedValue([]),
    listMarketSources: vi.fn().mockResolvedValue([]),
    getTargetMatrix: vi.fn().mockResolvedValue(targets),
    removePluginDistribution: vi
      .fn()
      .mockImplementation(removeImpl ?? defaultRemoveImpl),
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

it("allows shared distribution independently and excludes it from Agent select-all", async () => {
  const user = userEvent.setup();
  const onDistribute = vi.fn().mockResolvedValue(undefined);
  const targetMatrix = getPluginTargetMatrix().filter((target) =>
    ["codex", "shared-agents"].includes(target.id),
  );
  expect(
    filterVisiblePluginTargets(targetMatrix, [], ["codex"]).map(
      (target) => target.id,
    ),
  ).toEqual(["shared-agents"]);
  await renderWithI18n(
    <ToastProvider>
      <PluginPlatformPanel
        plugin={createDistributedFixturePlugin([])}
        localPackagePath="/fixture"
        onDistribute={onDistribute}
        targetMatrix={targetMatrix}
      />
    </ToastProvider>,
  );
  const shared = screen.getByRole("button", {
    name: "Shared Plugin directory",
  });
  await user.click(screen.getByRole("button", { name: /^Select all$/i }));
  expect(shared).toHaveAttribute("aria-pressed", "false");
  await user.click(shared);
  await user.click(screen.getByRole("button", { name: /^Deselect all$/i }));
  expect(shared).toHaveAttribute("aria-pressed", "true");
  await user.click(screen.getByRole("button", { name: "Apply changes" }));
  expect(onDistribute).toHaveBeenCalledWith(["shared-agents"], "copy");
});

it.each([
  {
    language: "zh" as const,
    expectedTitle: "共享 Plugin 目录",
    expectedHint:
      "将完整 Plugin 包存放到 ~/.agents/plugins/<名称>/。使用时需要客户端支持该目录或另行注册。不参与“全选”。",
    expectedCodexBadge: "原生",
  },
  {
    language: "zh-TW" as const,
    expectedTitle: "共用 Plugin 目錄",
    expectedHint:
      "將完整 Plugin 包存放到 ~/.agents/plugins/<名稱>/。使用時需要用戶端支援此目錄或另行註冊。不參與「全選」。",
    expectedCodexBadge: "原生",
  },
  {
    language: "de" as const,
    expectedTitle: "Gemeinsames Plugin-Verzeichnis",
    expectedHint:
      "Speichert das gesamte Paket unter ~/.agents/plugins/<Name>/. Ein kompatibler Client oder eine separate Registrierung ist erforderlich. Von „Alle auswählen“ ausgeschlossen.",
    expectedCodexBadge: "Nativ",
  },
  {
    language: "es" as const,
    expectedTitle: "Directorio compartido de Plugins",
    expectedHint:
      "Guarda el paquete completo en ~/.agents/plugins/<nombre>/. Requiere un cliente compatible o un registro independiente. Se excluye de « Seleccionar todo ».",
    expectedCodexBadge: "Nativo",
  },
])(
  "omits duplicate badge on shared-agents card while keeping tooltip and other agent badges for $language",
  async ({ language, expectedTitle, expectedHint, expectedCodexBadge }) => {
    const { sharedTarget, codexTarget } = getSharedAndCodexTargets();

    await renderWithI18n(
      <AgentPluginView
        importingTargetPluginId={null}
        installedPlugins={[]}
        isLoading={false}
        onDistributeLibraryPlugin={vi.fn()}
        onImportTargetPlugin={vi.fn()}
        onOpenLibraryPlugin={vi.fn()}
        onOpenStore={vi.fn()}
        onRefresh={vi.fn()}
        onRemoveLibraryPlugin={vi.fn()}
        removingLibraryPluginId={null}
        targets={[sharedTarget, codexTarget]}
      />,
      { language },
    );

    const rows = screen.getAllByTestId("agent-plugin-target-row");
    expect(rows).toHaveLength(2);

    const sharedRow = rows[0];
    const sharedCardTitle = within(sharedRow).getByText(expectedTitle);
    expect(sharedCardTitle).toHaveAttribute("title", expectedTitle);
    expect(within(sharedRow).getAllByText(expectedTitle)).toHaveLength(1);
    expect(within(sharedRow).getByText(expectedHint)).toBeInTheDocument();
    expect(
      within(sharedRow).queryByTestId("agent-plugin-target-badge"),
    ).not.toBeInTheDocument();

    const codexRow = rows[1];
    expect(within(codexRow).getByText("Codex")).toHaveAttribute(
      "title",
      "Codex",
    );
    expect(
      within(codexRow).getByTestId("agent-plugin-target-badge"),
    ).toHaveTextContent(expectedCodexBadge);

    expect(screen.getAllByText(expectedTitle)).toHaveLength(2);
    expect(screen.getAllByText(expectedHint)).toHaveLength(2);
    expect(
      screen.queryByText(/Shared Plugin directory/i),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Store the complete package/i),
    ).not.toBeInTheDocument();
  },
);

it("auto-closes remove confirm dialog on success and keeps it open for retry on failure", async () => {
  const user = userEvent.setup();
  const { sharedTarget } = getSharedAndCodexTargets();
  const plugin = createDistributedFixturePlugin(["shared-agents"]);

  const firstAttempt = createDeferredPromise();
  const secondAttempt = createDeferredPromise();
  const onRemoveLibraryPlugin = vi
    .fn()
    .mockImplementationOnce(() => firstAttempt.promise)
    .mockImplementationOnce(() => secondAttempt.promise);

  await renderWithI18n(
    <AgentPluginView
      importingTargetPluginId={null}
      installedPlugins={[plugin]}
      isLoading={false}
      onDistributeLibraryPlugin={vi.fn()}
      onImportTargetPlugin={vi.fn()}
      onOpenLibraryPlugin={vi.fn()}
      onOpenStore={vi.fn()}
      onRefresh={vi.fn()}
      onRemoveLibraryPlugin={onRemoveLibraryPlugin}
      removingLibraryPluginId={null}
      targets={[sharedTarget]}
    />,
    { language: "zh" },
  );

  await user.click(
    screen.getByRole("button", { name: "从 共享 Plugin 目录 移除 Fixture" }),
  );
  const dialog = await screen.findByRole("alertdialog", {
    name: "从 Agent 移除 Plugin",
  });
  const confirmButton = within(dialog).getByRole("button", {
    name: "从 Agent 移除",
  });

  await user.click(confirmButton);
  expect(onRemoveLibraryPlugin).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alertdialog")).toBeInTheDocument();

  firstAttempt.reject(new Error("remove failed"));
  await waitFor(() => {
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  await user.click(confirmButton);
  expect(onRemoveLibraryPlugin).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("alertdialog")).toBeInTheDocument();

  secondAttempt.resolve();
  await waitFor(() => {
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});

it.each([
  {
    language: "zh" as const,
    removeButtonName: "从 共享 Plugin 目录 移除 Fixture",
    confirmTitle: "从 Agent 移除 Plugin",
    confirmButtonName: "从 Agent 移除",
    expectedToast: "已从 共享 Plugin 目录 移除 Plugin",
  },
  {
    language: "zh-TW" as const,
    removeButtonName: "從 共用 Plugin 目錄 移除 Fixture",
    confirmTitle: "從 Agent 移除 Plugin",
    confirmButtonName: "從 Agent 移除",
    expectedToast: "已從 共用 Plugin 目錄 移除 Plugin",
  },
])(
  "shows localized shared directory toast and auto-closes confirm dialog in PluginManager for $language",
  async ({
    language,
    removeButtonName,
    confirmTitle,
    confirmButtonName,
    expectedToast,
  }) => {
    const user = userEvent.setup();
    const { sharedTarget } = getSharedAndCodexTargets();
    const plugin = createDistributedFixturePlugin(["shared-agents"]);
    setupPluginManagerForSharedRemoval([sharedTarget], plugin);

    await renderWithI18n(
      <ToastProvider>
        <PluginManager />
      </ToastProvider>,
      { language },
    );

    const removeButton = await screen.findByRole("button", {
      name: removeButtonName,
    });
    await user.click(removeButton);

    const dialog = await screen.findByRole("alertdialog", {
      name: confirmTitle,
    });
    await user.click(
      within(dialog).getByRole("button", { name: confirmButtonName }),
    );

    expect(await screen.findByText(expectedToast)).toBeInTheDocument();
    expect(
      screen.queryByText(/Shared Plugin directory/i),
    ).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });
  },
);

it("keeps confirm dialog open for retry when PluginManager removal fails", async () => {
  const user = userEvent.setup();
  const consoleErrorSpy = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  const { sharedTarget } = getSharedAndCodexTargets();
  const plugin = createDistributedFixturePlugin(["shared-agents"]);
  setupPluginManagerForSharedRemoval([sharedTarget], plugin, async () => {
    throw new Error("permission denied");
  });

  await renderWithI18n(
    <ToastProvider>
      <PluginManager />
    </ToastProvider>,
    { language: "zh" },
  );

  const removeButton = await screen.findByRole("button", {
    name: "从 共享 Plugin 目录 移除 Fixture",
  });
  await user.click(removeButton);

  const dialog = await screen.findByRole("alertdialog", {
    name: "从 Agent 移除 Plugin",
  });
  await user.click(
    within(dialog).getByRole("button", { name: "从 Agent 移除" }),
  );

  expect(await screen.findByText("permission denied")).toBeInTheDocument();
  expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  expect(consoleErrorSpy).toHaveBeenCalled();
});

it.each([
  {
    language: "zh" as const,
    removeButtonName: "从 共享 Plugin 目录 移除 Fixture",
    confirmTitle: "从 Agent 移除 Plugin",
    confirmButtonName: "从 Agent 移除",
    expectedToast:
      "无法确认该共享目录属于此 Plugin，已停止移除，请核对目录内容后重试。",
  },
  {
    language: "zh-TW" as const,
    removeButtonName: "從 共用 Plugin 目錄 移除 Fixture",
    confirmTitle: "從 Agent 移除 Plugin",
    confirmButtonName: "從 Agent 移除",
    expectedToast:
      "無法確認此共用目錄屬於此 Plugin，已停止移除，請核對目錄內容後重試。",
  },
  {
    language: "en" as const,
    removeButtonName: "Remove Fixture from Shared Plugin directory",
    confirmTitle: "Remove Plugin from Agent",
    confirmButtonName: "Remove from Agent",
    expectedToast:
      "Could not confirm that this shared directory belongs to this Plugin. Removal was stopped; please check the directory contents and try again.",
  },
])(
  "localizes Shared Plugin target conflict without leaking raw prefix or absolute path in PluginManager for $language",
  async ({
    language,
    removeButtonName,
    confirmTitle,
    confirmButtonName,
    expectedToast,
  }) => {
    const user = userEvent.setup();
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { sharedTarget } = getSharedAndCodexTargets();
    const plugin = createDistributedFixturePlugin(["shared-agents"]);
    setupPluginManagerForSharedRemoval([sharedTarget], plugin, async () => {
      throw new Error(
        "Error invoking remote method 'plugin:removeDistribution': Error: Shared Plugin target conflict: directory is not owned by fixture: /Users/alice/.agents/plugins/fixture",
      );
    });

    await renderWithI18n(
      <ToastProvider>
        <PluginManager />
      </ToastProvider>,
      { language },
    );

    await user.click(
      await screen.findByRole("button", { name: removeButtonName }),
    );
    const dialog = await screen.findByRole("alertdialog", {
      name: confirmTitle,
    });
    await user.click(
      within(dialog).getByRole("button", { name: confirmButtonName }),
    );

    expect(await screen.findByText(expectedToast)).toBeInTheDocument();
    expect(
      screen.queryByText(/Shared Plugin target conflict/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/\/Users\/alice/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/插件|外掛|プラグイン/)).not.toBeInTheDocument();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(consoleErrorSpy).toHaveBeenCalled();
  },
);

it("localizes Shared Plugin target conflict on distribution failure without leaking raw path", async () => {
  const user = userEvent.setup();
  const { sharedTarget } = getSharedAndCodexTargets();
  const onDistribute = vi
    .fn()
    .mockRejectedValue(
      new Error(
        "Shared Plugin target conflict: directory is not owned by fixture: /Users/alice/.agents/plugins/fixture",
      ),
    );

  await renderWithI18n(
    <ToastProvider>
      <PluginPlatformPanel
        plugin={createDistributedFixturePlugin([])}
        localPackagePath="/fixture"
        onDistribute={onDistribute}
        targetMatrix={[sharedTarget]}
      />
    </ToastProvider>,
    { language: "zh" },
  );

  await user.click(screen.getByRole("button", { name: "共享 Plugin 目录" }));
  await user.click(screen.getByRole("button", { name: "应用变更" }));

  expect(
    await screen.findByText(
      "无法确认该共享目录属于此 Plugin，已停止操作以保护现有文件，请核对目录内容后重试。",
    ),
  ).toBeInTheDocument();
  expect(
    screen.queryByText(/Shared Plugin target conflict/i),
  ).not.toBeInTheDocument();
  expect(screen.queryByText(/\/Users\/alice/i)).not.toBeInTheDocument();
});

it.each(["en", "zh", "zh-TW", "ja", "de", "es", "fr"] as const)(
  "maps Shared Plugin target conflict cleanly in all 7 locales for %s",
  async (language) => {
    const rendered = await renderWithI18n(<div />, { language });
    const rawError = new Error(
      "Shared Plugin target conflict: directory is not owned by demo: /Users/alice/.agents/plugins/demo",
    );
    const removeMessage = formatPluginActionErrorMessage(
      rawError,
      rendered.i18n.t,
      "remove",
    );
    const distributeMessage = formatPluginActionErrorMessage(
      rawError,
      rendered.i18n.t,
      "distribute",
    );

    for (const message of [removeMessage, distributeMessage]) {
      expect(message).toContain("Plugin");
      expect(message).not.toContain("Shared Plugin target conflict");
      expect(message).not.toContain("/Users/alice");
      expect(message).not.toMatch(/插件|外掛|プラグイン/);
    }
  },
);

it("sanitizes status bar hover title on conflict before and after refresh, and renders unverified card badge without literal {{count}}", async () => {
  const user = userEvent.setup();
  const { sharedTarget } = getSharedAndCodexTargets();
  const plugin = createDistributedFixturePlugin([]);
  setupPluginManagerForSharedRemoval([sharedTarget], plugin);
  usePluginStore.setState({ selectedTab: "library", libraryViewMode: "gallery" });

  const rawConflict =
    "Shared Plugin target conflict: directory is not owned by fixture: /Users/alice/.agents/plugins/fixture";
  window.api.plugin.getDistributionStatus = vi.fn().mockResolvedValue({
    fixture: {
      "shared-agents": {
        status: "failed",
        checkedAt: 1,
        error: rawConflict,
      },
    },
  });

  await renderWithI18n(
    <ToastProvider>
      <PluginManager />
    </ToastProvider>,
    { language: "zh" },
  );

  const expectedTitle =
    "无法确认该共享目录属于此 Plugin，已停止操作以保护现有文件，请核对目录内容后重试。";
  const noticeText = await screen.findByText(
    "分发状态未能完整核验，保留上次检查结果。",
  );
  expect(noticeText).toHaveAttribute("title", expectedTitle);
  expect(noticeText.getAttribute("title")).not.toContain(
    "Shared Plugin target conflict",
  );
  expect(noticeText.getAttribute("title")).not.toContain("/Users/alice");
  expect(noticeText.getAttribute("title")).not.toContain("fixture");

  // Gallery card renders single-item unverified badge, never literal {{count}}
  expect(screen.getByText("待核验")).toBeInTheDocument();
  expect(screen.queryByText(/\{\{count\}\}/)).not.toBeInTheDocument();

  // Refresh keeps hover title sanitized
  const statusBanner = noticeText.closest('[role="status"]');
  expect(statusBanner).not.toBeNull();
  if (statusBanner instanceof HTMLElement) {
    await user.click(within(statusBanner).getByRole("button", { name: "刷新" }));
  }
  await waitFor(() => {
    expect(window.api.plugin.getDistributionStatus).toHaveBeenCalledTimes(2);
  });
  expect(noticeText).toHaveAttribute("title", expectedTitle);
  expect(noticeText.getAttribute("title")).not.toContain("/Users/alice");

  // Switch to list view: list row also renders 待核验 without literal {{count}}
  await user.click(screen.getByRole("button", { name: "列表视图" }));
  expect(await screen.findByTestId("plugin-library-list")).toBeInTheDocument();
  expect(screen.getByText("待核验")).toBeInTheDocument();
  expect(screen.queryByText(/\{\{count\}\}/)).not.toBeInTheDocument();
});

it("shows only one localized error toast when removing shared target fails from Plugin detail platform panel", async () => {
  const user = userEvent.setup();
  const consoleErrorSpy = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  const { sharedTarget } = getSharedAndCodexTargets();
  const plugin: PluginLibraryEntry = {
    ...createDistributedFixturePlugin(["shared-agents"]),
    localPackagePath: "/fixture",
  };
  setupPluginManagerForSharedRemoval([sharedTarget], plugin, async () => {
    throw new Error(
      "Error invoking remote method 'plugin:removeDistribution': Error: Shared Plugin target conflict: directory is not owned by fixture: /Users/alice/.agents/plugins/fixture",
    );
  });
  usePluginStore.setState({ selectedTab: "library", libraryViewMode: "gallery" });

  await renderWithI18n(
    <ToastProvider>
      <PluginManager />
    </ToastProvider>,
    { language: "zh" },
  );

  // Open Fixture detail view from My Plugins library
  await user.click(await screen.findByText("Fixture"));

  const advancedTargetsSection = await screen.findByRole("region", {
    name: "高级目标",
  });
  await user.click(
    within(advancedTargetsSection).getByRole("button", { name: "删除" }),
  );

  const dialog = await screen.findByRole("alertdialog", {
    name: "从 Agent 移除 Plugin",
  });
  await user.click(
    within(dialog).getByRole("button", { name: "从 Agent 移除" }),
  );

  const expectedToast =
    "无法确认该共享目录属于此 Plugin，已停止移除，请核对目录内容后重试。";
  await waitFor(() => {
    expect(screen.getAllByText(expectedToast)).toHaveLength(1);
  });
  expect(
    screen.queryByText(/Shared Plugin target conflict/i),
  ).not.toBeInTheDocument();
  expect(screen.queryByText(/\/Users\/alice/i)).not.toBeInTheDocument();
  // Confirm dialog stays open for retry
  expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  expect(consoleErrorSpy).toHaveBeenCalled();
});
