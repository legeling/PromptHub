import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CommunityShareDeepLinkEvent,
  CommunityShareRemotePreview,
} from "@prompthub/shared/types";

import { DesktopAppCommandBridge } from "../../../src/renderer/components/app/DesktopAppCommandBridge";
import { CommunityShareImportDialog } from "../../../src/renderer/components/community-share/CommunityShareImportDialog";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function createMcpRemotePreview(
  overrides: Partial<CommunityShareRemotePreview> = {},
): CommunityShareRemotePreview {
  return {
    shareId: "shr_mcp_42ab",
    kind: "mcp",
    version: 2,
    title: "Linear MCP",
    description: "Manage Linear issues from your IDE",
    author: "Alice",
    license: "MIT",
    visibility: "public",
    trust: "unreviewed",
    shareUrl: "https://share.prompthub.cc/s/mcp/shr_mcp_42ab",
    deepLinkUrl: "prompthub://share/mcp/shr_mcp_42ab",
    payload: {
      kind: "mcp",
      name: "linear",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@linear/mcp"],
      envPlaceholders: { LINEAR_API_KEY: "${LINEAR_API_KEY}" },
      inputSpecs: [
        {
          key: "LINEAR_API_KEY",
          target: "env",
          placeholder: "${LINEAR_API_KEY}",
          sensitive: true,
          required: true,
          description: "Linear API Key",
        },
      ],
      tags: ["linear", "mcp"],
    },
    media: [],
    uses: 10,
    likes: 3,
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T01:00:00.000Z",
    safetyIssues: [],
    blocked: false,
    ...overrides,
  };
}

function installImportApi(
  overrides: Partial<Window["api"]["communityShare"]> = {},
): {
  emitDeepLink: (event: CommunityShareDeepLinkEvent) => void;
  api: Window["api"]["communityShare"];
} {
  let listener: ((event: CommunityShareDeepLinkEvent) => void) | null = null;
  const api: Window["api"]["communityShare"] = {
    listLocalRecords: vi.fn().mockResolvedValue([]),
    prepareShare: vi.fn(),
    publishShare: vi.fn(),
    updateShare: vi.fn(),
    publishPackageShare: vi.fn(),
    updatePackageShare: vi.fn(),
    unpublishShare: vi.fn(),
    inspectPackageForShare: vi.fn(),
    exportSubmissionBundle: vi.fn(),
    fetchSharePreview: vi.fn().mockResolvedValue(createMcpRemotePreview()),
    fetchPackageShareDetail: vi.fn(),
    importShare: vi.fn().mockResolvedValue({
      kind: "mcp",
      shareId: "shr_mcp_42ab",
      assetId: "local-mcp-1",
      version: 2,
      mode: "create",
      savedMediaFiles: [],
    }),
    installCommunityPackage: vi.fn(),
    listCommunityShares: vi.fn(),
    likeShare: vi.fn(),
    reportShare: vi.fn(),
    onShareDeepLink: vi.fn((cb) => {
      listener = cb;
      return () => {
        listener = null;
      };
    }),
    ...overrides,
  };
  installWindowMocks();
  window.api.communityShare = api;
  return {
    api,
    emitDeepLink: (event) => {
      if (listener) {
        listener(event);
      }
    },
  };
}

describe("CommunityShareImportDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("handles share:error and share:open via DesktopAppCommandBridge without silent import", async () => {
    const fetchSharePreview = vi
      .fn()
      .mockResolvedValue(createMcpRemotePreview());
    const importShare = vi.fn().mockResolvedValue({
      kind: "mcp",
      shareId: "shr_mcp_42ab",
      assetId: "local-mcp-1",
      version: 2,
      mode: "create",
      savedMediaFiles: [],
    });
    const { emitDeepLink } = installImportApi({
      fetchSharePreview,
      importShare,
    });

    await renderWithI18n(
      <ToastProvider>
        <DesktopAppCommandBridge
          currentPage="home"
          onNavigate={vi.fn()}
          onOpenUpdater={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    act(() => {
      emitDeepLink({
        type: "share:error",
        errorCode: "COMMUNITY_SHARE_LINK_UNSUPPORTED_KIND",
        rawUrl: "prompthub://share/unknown/123",
      });
    });

    expect(
      await screen.findByTestId("community-share-deeplink-error"),
    ).toBeInTheDocument();
    expect(importShare).not.toHaveBeenCalled();

    act(() => {
      emitDeepLink({
        type: "share:open",
        kind: "mcp",
        shareId: "shr_mcp_42ab",
        rawUrl: "prompthub://share/mcp/shr_mcp_42ab",
      });
    });

    await waitFor(() => {
      expect(fetchSharePreview).toHaveBeenCalledWith("mcp", "shr_mcp_42ab");
    });
    expect(
      await screen.findByTestId("community-share-import-body"),
    ).toBeInTheDocument();
    expect(importShare).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("community-share-import-confirm"));
    expect(importShare).not.toHaveBeenCalled();

    const secretInput = screen.getByPlaceholderText("${LINEAR_API_KEY}");
    fireEvent.change(secretInput, { target: { value: "lin_api_secret_123" } });
    fireEvent.click(screen.getByTestId("community-share-import-confirm"));

    await waitFor(() => {
      expect(importShare).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "mcp",
          shareId: "shr_mcp_42ab",
          mode: "create",
          mcpEnvValues: { LINEAR_API_KEY: "lin_api_secret_123" },
        }),
      );
    });
  });

  it("offers update and save-as-new choices for existing imports", async () => {
    const existingPreview = createMcpRemotePreview({
      payload: {
        kind: "mcp",
        name: "linear",
        transport: "stdio",
        command: "npx",
        args: [],
        inputSpecs: [],
        tags: ["linear"],
      },
      existingImport: {
        assetId: "local-mcp-existing",
        importedVersion: 1,
        hasUpdate: true,
      },
    });
    const importShare = vi.fn().mockResolvedValue({
      kind: "mcp",
      shareId: "shr_mcp_42ab",
      assetId: "local-mcp-existing",
      version: 2,
      mode: "update",
      savedMediaFiles: [],
    });
    installImportApi({
      fetchSharePreview: vi.fn().mockResolvedValue(existingPreview),
      importShare,
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareImportDialog
          event={{
            type: "share:open",
            kind: "mcp",
            shareId: "shr_mcp_42ab",
            rawUrl: "prompthub://share/mcp/shr_mcp_42ab",
          }}
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(
      await screen.findByTestId("community-share-import-save-new"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("community-share-import-update"));

    await waitFor(() => {
      expect(importShare).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "update",
          targetAssetId: "local-mcp-existing",
        }),
      );
    });
  });

  it("blocks import when safety check fails", async () => {
    installImportApi({
      fetchSharePreview: vi.fn().mockResolvedValue(
        createMcpRemotePreview({
          blocked: true,
          safetyIssues: [
            {
              code: "COMMUNITY_SHARE_SECRET_DETECTED",
              severity: "error",
              field: "body",
              message: "Unsafe payload",
            },
          ],
        }),
      ),
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareImportDialog
          event={{
            type: "share:open",
            kind: "mcp",
            shareId: "shr_mcp_42ab",
            rawUrl: "prompthub://share/mcp/shr_mcp_42ab",
          }}
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(
      await screen.findByTestId("community-share-import-blocked"),
    ).toBeInTheDocument();
    expect(screen.getByText("Unsafe payload")).toBeInTheDocument();
    expect(
      screen.queryByTestId("community-share-import-confirm"),
    ).not.toBeInTheDocument();
  });

  it("shows actual target rule in deep-link update mode, requires overwrite confirmation, blocks out-of-sync updates, and preserves unrelated drafts on save-as-new", async () => {
    const codexFile = {
      id: "codex-global" as const,
      platformId: "codex" as const,
      platformName: "Codex",
      platformIcon: "Bot",
      platformDescription: "Codex global rule",
      name: "AGENTS.md",
      description: "Codex global instructions",
      path: "/Users/demo/.codex/AGENTS.md",
      exists: true,
      group: "assistant" as const,
      syncStatus: "synced" as const,
      content: "QA-MANUAL-REV",
      versions: [],
    };
    const saveAsNewCopyFile = {
      id: "project:rule-v2-copy" as const,
      platformId: "workspace" as const,
      platformName: "rule-v2-copy",
      platformIcon: "FolderRoot",
      platformDescription: "Imported copy",
      name: "AGENTS.md",
      description: "Imported copy",
      path: "/Users/demo/community-imports/rule-v2-copy/AGENTS.md",
      exists: true,
      group: "workspace" as const,
      syncStatus: "synced" as const,
      content: "QA-RULE-TWO",
      versions: [],
    };

    const ruleUpdatePreview: CommunityShareRemotePreview = {
      shareId: "rl99ab88cd77",
      kind: "rule",
      version: 2,
      title: "Team Rule v2",
      description: "Updated shared rule",
      author: "Alice",
      license: "MIT",
      visibility: "public",
      trust: "unreviewed",
      shareUrl: "https://share.prompthub.cc/s/rule/rl99ab88cd77",
      deepLinkUrl: "prompthub://share/rule/rl99ab88cd77",
      payload: {
        kind: "rule",
        content: "QA-RULE-TWO",
        fileName: "AGENTS.md",
        tags: ["rules"],
      },
      media: [],
      uses: 5,
      likes: 2,
      createdAt: "2026-12-14T00:00:00.000Z",
      updatedAt: "2026-12-14T01:00:00.000Z",
      safetyIssues: [],
      blocked: false,
      existingImport: {
        assetId: "codex-global",
        importedVersion: 1,
        hasUpdate: true,
      },
    };

    const importShare = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "rule",
        shareId: "rl99ab88cd77",
        assetId: "project:rule-v2-copy",
        version: 2,
        mode: "save-as-new",
        savedMediaFiles: [],
      })
      .mockResolvedValueOnce({
        kind: "rule",
        shareId: "rl99ab88cd77",
        assetId: "codex-global",
        version: 2,
        mode: "update",
        savedMediaFiles: [],
      });

    installImportApi({
      fetchSharePreview: vi.fn().mockResolvedValue(ruleUpdatePreview),
      importShare,
    });
    window.api.rules = {
      ...window.api.rules,
      list: vi.fn().mockResolvedValue([codexFile, saveAsNewCopyFile]),
      scan: vi.fn().mockResolvedValue([codexFile, saveAsNewCopyFile]),
      read: vi.fn(async (id: string) =>
        id === "codex-global"
          ? { ...codexFile, content: "QA-RULE-TWO" }
          : saveAsNewCopyFile,
      ),
    };

    useRulesStore.setState({
      availableFiles: [codexFile],
      files: [codexFile],
      activeView: "editor",
      selectedRuleId: "codex-global",
      currentFile: codexFile,
      draftContent: "QA-MANUAL-REV",
      unsavedDraftsByRuleId: {},
      hasLoadedFiles: true,
      isLoading: false,
      error: null,
    });
    useRulesStore.getState().setDraftContent("QA-MANUAL-REV\nUNSAVED-DEEP-LINK");

    const onClose = vi.fn();
    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <CommunityShareImportDialog
          event={{
            type: "share:open",
            kind: "rule",
            shareId: "rl99ab88cd77",
            rawUrl: "prompthub://share/rule/rl99ab88cd77",
          }}
          sessionId={1}
          onClose={onClose}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    // Update target banner clearly names the actual bound rule instead of misleadingly only showing auto-new
    const updateTargetBox = await screen.findByTestId(
      "community-share-import-update-target",
    );
    expect(updateTargetBox).toHaveTextContent("将更新的本地规则");
    expect(updateTargetBox).toHaveTextContent("Codex (AGENTS.md)");
    expect(screen.getByText("另存为新条目的目标位置")).toBeInTheDocument();

    // Clicking "Update local copy" opens confirmation dialog naming Codex (AGENTS.md) and does NOT overwrite yet
    fireEvent.click(screen.getByTestId("community-share-import-update"));
    expect(importShare).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("button", { name: "确认覆盖并导入" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Codex \(AGENTS\.md\).*已有本地内容/u),
    ).toBeInTheDocument();

    // Cancel overwrite confirmation -> still not imported and unsaved draft remains verbatim
    const cancelButtons = screen.getAllByRole("button", { name: "取消" });
    fireEvent.click(cancelButtons[cancelButtons.length - 1]);
    expect(importShare).not.toHaveBeenCalled();
    expect(useRulesStore.getState().draftContent).toBe(
      "QA-MANUAL-REV\nUNSAVED-DEEP-LINK",
    );

    // Save as new copy creates a separate file and preserves Codex unsaved draft when switching back
    fireEvent.click(screen.getByTestId("community-share-import-save-new"));
    await waitFor(() => {
      expect(importShare).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "rule",
          shareId: "rl99ab88cd77",
          mode: "save-as-new",
        }),
      );
    });
    await waitFor(() => {
      expect(useRulesStore.getState().currentFile?.id).toBe(
        "project:rule-v2-copy",
      );
    });
    await act(async () => {
      await useRulesStore.getState().selectRule("codex-global");
    });
    expect(useRulesStore.getState().draftContent).toBe(
      "QA-MANUAL-REV\nUNSAVED-DEEP-LINK",
    );

    // Re-open in update mode and confirm overwrite -> passes confirmRuleOverwrite: true
    rerender(
      <ToastProvider>
        <CommunityShareImportDialog
          event={{
            type: "share:open",
            kind: "rule",
            shareId: "rl99ab88cd77",
            rawUrl: "prompthub://share/rule/rl99ab88cd77",
          }}
          sessionId={2}
          onClose={onClose}
        />
      </ToastProvider>,
    );
    await screen.findByTestId("community-share-import-update-target");
    fireEvent.click(screen.getByTestId("community-share-import-update"));
    const confirmBtn = await screen.findByRole("button", {
      name: "确认覆盖并导入",
    });
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(importShare).toHaveBeenLastCalledWith(
        expect.objectContaining({
          kind: "rule",
          shareId: "rl99ab88cd77",
          mode: "update",
          ruleTargetId: "codex-global",
          confirmRuleOverwrite: true,
        }),
      );
    });

    // When bound target rule is out-of-sync, clicking update is blocked with localized alert
    useRulesStore.setState({
      availableFiles: [{ ...codexFile, syncStatus: "out-of-sync" }],
      files: [{ ...codexFile, syncStatus: "out-of-sync" }],
    });
    rerender(
      <ToastProvider>
        <CommunityShareImportDialog
          event={{
            type: "share:open",
            kind: "rule",
            shareId: "rl99ab88cd77",
            rawUrl: "prompthub://share/rule/rl99ab88cd77",
          }}
          sessionId={3}
          onClose={onClose}
        />
      </ToastProvider>,
    );
    await screen.findByTestId("community-share-import-update-target");
    fireEvent.click(screen.getByTestId("community-share-import-update"));
    expect(
      await screen.findByText(/存在未同步的外部修改/u),
    ).toBeInTheDocument();
    expect(importShare).toHaveBeenCalledTimes(2);
  });
});
