import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CommunityShareListItem,
  CommunityShareRemotePreview,
  RuleFileDescriptor,
} from "@prompthub/shared/types";

import {
  notifyCommunityCatalogChanged,
  useCommunityShareStore,
} from "../../../src/renderer/components/community-share/useCommunityShareState";
import { RulesCommunityStoreView } from "../../../src/renderer/components/rules/RulesCommunityStoreView";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function createCommunityRuleItem(
  overrides: Partial<CommunityShareListItem> = {},
): CommunityShareListItem {
  return {
    shareId: "rl12ab34cd56",
    kind: "rule",
    version: 1,
    title: "Strict TypeScript Agent Rules",
    description: "Enforce clean modules and zero any across the repo",
    author: "alice",
    license: "CC-BY-4.0",
    tags: ["typescript", "testing"],
    trust: "unreviewed",
    uses: 18,
    likes: 7,
    shareUrl: "https://market.example.com/s/rule/rl12ab34cd56",
    deepLinkUrl: "prompthub://share/rule/rl12ab34cd56",
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
    ruleTargetFormat: "Claude Code",
    ruleFileName: "CLAUDE.md",
    ruleContentLength: 64,
    ...overrides,
  };
}

function createCommunityRulePreview(
  overrides: Partial<CommunityShareRemotePreview> = {},
): CommunityShareRemotePreview {
  return {
    shareId: "rl12ab34cd56",
    kind: "rule",
    version: 1,
    title: "Strict TypeScript Agent Rules",
    description: "Enforce clean modules and zero any across the repo",
    author: "alice",
    license: "CC-BY-4.0",
    visibility: "public",
    trust: "unreviewed",
    shareUrl: "https://market.example.com/s/rule/rl12ab34cd56",
    deepLinkUrl: "prompthub://share/rule/rl12ab34cd56",
    payload: {
      kind: "rule",
      content: "# Strict TypeScript\n- Never use any\n- Always write unit tests",
      targetFormat: "Claude Code",
      fileName: "CLAUDE.md",
      tags: ["typescript", "testing"],
    },
    media: [],
    uses: 18,
    likes: 7,
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
    safetyIssues: [],
    blocked: false,
    ...overrides,
  };
}

function createLocalRuleDescriptors(): RuleFileDescriptor[] {
  return [
    {
      id: "claude-global",
      platformId: "claude",
      platformName: "Claude Code",
      platformIcon: "Bot",
      platformDescription: "Claude global rule",
      name: "CLAUDE.md",
      description: "Claude global instructions",
      path: "/Users/demo/.claude/CLAUDE.md",
      exists: true,
      group: "assistant",
      syncStatus: "synced",
    },
    {
      id: "codex-global",
      platformId: "codex",
      platformName: "Codex",
      platformIcon: "Bot",
      platformDescription: "Codex global rule",
      name: "AGENTS.md",
      description: "Codex global instructions",
      path: "/Users/demo/.codex/AGENTS.md",
      exists: true,
      group: "assistant",
      syncStatus: "out-of-sync",
    },
    {
      id: "gemini-global",
      platformId: "gemini",
      platformName: "Gemini CLI",
      platformIcon: "Bot",
      platformDescription: "Gemini global rule",
      name: "GEMINI.md",
      description: "Gemini global instructions",
      path: "/Users/demo/.gemini/GEMINI.md",
      exists: false,
      group: "assistant",
      syncStatus: "target-missing",
    },
  ];
}

describe("RulesCommunityStoreView & RulesCommunityDetailModal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    useCommunityShareStore.getState().reset();
    const descriptors = createLocalRuleDescriptors();
    useRulesStore.setState({
      availableFiles: descriptors,
      files: descriptors,
      activeView: "store",
      selectedRuleId: "claude-global",
      currentFile: null,
      draftContent: "",
      unsavedDraftsByRuleId: {},
      hasLoadedFiles: true,
      isLoading: false,
      error: null,
    });
  });

  it("lists community rules in All without Curated badge, separates Curated tab, and live-refreshes on publish/unpublish", async () => {
    const item = createCommunityRuleItem();
    const listCommunityShares = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "rule",
        items: [item],
        page: 1,
        pageSize: 24,
        total: 1,
        hasMore: false,
      })
      .mockResolvedValueOnce({
        kind: "rule",
        items: [],
        page: 1,
        pageSize: 24,
        total: 0,
        hasMore: false,
      });
    installWindowMocks({
      api: {
        communityShare: {
          listCommunityShares,
        },
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <RulesCommunityStoreView />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(await screen.findByTestId("rules-store-risk-banner")).toBeVisible();
    const card = await screen.findByTestId("rules-store-card-rl12ab34cd56");
    expect(card).toHaveTextContent("Strict TypeScript Agent Rules");
    expect(card).toHaveTextContent("Claude Code");
    expect(card).toHaveTextContent("CLAUDE.md");
    expect(card).not.toHaveTextContent("精选");

    // Curated tab excludes unreviewed community uploads
    fireEvent.click(screen.getByTestId("rules-store-tab-curated"));
    expect(await screen.findByTestId("rules-store-empty")).toHaveTextContent(
      "暂无官方精选规则",
    );
    expect(
      screen.queryByTestId("rules-store-card-rl12ab34cd56"),
    ).not.toBeInTheDocument();

    // Switch back to All, then simulate unpublish via catalog revision notification
    fireEvent.click(screen.getByTestId("rules-store-tab-all"));
    expect(
      await screen.findByTestId("rules-store-card-rl12ab34cd56"),
    ).toBeVisible();

    act(() => {
      notifyCommunityCatalogChanged("rule");
    });

    await waitFor(() => {
      expect(listCommunityShares).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByTestId("rules-store-empty")).toHaveTextContent(
      "社区商店还没有公开规则",
    );
  });

  it("degrades gracefully when community catalog is offline and hides raw net::ERR_* codes", async () => {
    installWindowMocks({
      api: {
        communityShare: {
          listCommunityShares: vi
            .fn()
            .mockRejectedValue(
              new Error("Error: net::ERR_CONNECTION_REFUSED"),
            ),
        },
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <RulesCommunityStoreView />
      </ToastProvider>,
      { language: "zh" },
    );

    const errorPanel = await screen.findByTestId("rules-store-error");
    expect(errorPanel).toBeVisible();
    expect(errorPanel).toHaveTextContent(
      "暂时无法连接 Rules 社区商店，你的本地规则编辑区不受影响。",
    );
    expect(errorPanel).not.toHaveTextContent("ERR_CONNECTION_REFUSED");
    expect(errorPanel).not.toHaveTextContent("net::");
    fireEvent.click(screen.getByTestId("rules-store-back-editor"));
    expect(useRulesStore.getState().activeView).toBe("editor");
  });

  it("opens detail preview with like/report, blocks out-of-sync target, confirms overwrite for existing rule, and navigates to editor after import", async () => {
    const item = createCommunityRuleItem();
    const preview = createCommunityRulePreview();
    const importShare = vi.fn().mockResolvedValue({
      kind: "rule",
      shareId: item.shareId,
      assetId: "claude-global",
      version: 1,
      mode: "create",
      savedMediaFiles: [],
    });
    const likeShare = vi.fn().mockResolvedValue({
      kind: "rule",
      shareId: item.shareId,
      liked: true,
      likes: 8,
    });
    const reportShare = vi.fn().mockResolvedValue({
      kind: "rule",
      shareId: item.shareId,
      reported: true,
      reports: 1,
    });
    const loadFilesSpy = vi
      .spyOn(useRulesStore.getState(), "loadFiles")
      .mockResolvedValue();
    const selectRuleSpy = vi
      .spyOn(useRulesStore.getState(), "selectRule")
      .mockResolvedValue();

    installWindowMocks({
      api: {
        communityShare: {
          listCommunityShares: vi.fn().mockResolvedValue({
            kind: "rule",
            items: [item],
            page: 1,
            pageSize: 24,
            total: 1,
            hasMore: false,
          }),
          fetchSharePreview: vi.fn().mockResolvedValue(preview),
          importShare,
          likeShare,
          reportShare,
        },
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <RulesCommunityStoreView />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(
      await screen.findByTestId("rules-store-card-rl12ab34cd56"),
    );

    expect(
      await screen.findByTestId("rules-community-detail-content"),
    ).toHaveTextContent("# Strict TypeScript");
    expect(screen.getByTestId("community-share-engagement-bar")).toBeVisible();

    // Like updates count
    fireEvent.click(screen.getByTestId("community-share-like-button"));
    await waitFor(() => {
      expect(likeShare).toHaveBeenCalledWith({
        kind: "rule",
        shareId: item.shareId,
        unlike: false,
      });
    });

    // Picking out-of-sync target shows conflict warning and disables direct overwrite
    const targetSelect = screen.getByTestId("community-share-import-rule-target");
    fireEvent.change(targetSelect, { target: { value: "codex-global" } });
    expect(
      await screen.findByTestId("rules-community-target-conflict-warning"),
    ).toBeVisible();
    expect(screen.getByTestId("rules-community-detail-import")).toBeDisabled();

    // Picking existing synced target shows overwrite warning & requires confirmation dialog
    fireEvent.change(targetSelect, { target: { value: "claude-global" } });
    expect(
      await screen.findByTestId("rules-community-target-overwrite-warning"),
    ).toBeVisible();
    fireEvent.click(screen.getByTestId("rules-community-detail-import"));
    expect(importShare).not.toHaveBeenCalled();

    const confirmBtn = await screen.findByRole("button", {
      name: "确认覆盖并导入",
    });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(importShare).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "rule",
          shareId: item.shareId,
          mode: "create",
          ruleTargetId: "claude-global",
          confirmRuleOverwrite: true,
        }),
      );
    });
    expect(loadFilesSpy).toHaveBeenCalledWith({
      force: true,
      selectInitial: false,
    });
    expect(selectRuleSpy).toHaveBeenCalledWith("claude-global");
    expect(useRulesStore.getState().activeView).toBe("editor");
  });

  it("opens Share my Rule picker and disables empty/missing local rule files", async () => {
    installWindowMocks({
      api: {
        communityShare: {
          listCommunityShares: vi.fn().mockResolvedValue({
            kind: "rule",
            items: [],
            page: 1,
            pageSize: 24,
            total: 0,
            hasMore: false,
          }),
        },
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <RulesCommunityStoreView />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByTestId("rules-store-share-button"));
    const picker = await screen.findByTestId("community-share-asset-picker");
    expect(picker).toHaveTextContent("Claude Code · CLAUDE.md");
    const geminiButton = screen
      .getByText("Gemini CLI · GEMINI.md")
      .closest("button");
    expect(geminiButton).toBeDisabled();
  });

  it("sends valid sort values (new, liked, top) when switching sort order and renders returned results", async () => {
    const newestItem = createCommunityRuleItem({
      shareId: "rl1111111111",
      title: "Newest Rule",
    });
    const likedItem = createCommunityRuleItem({
      shareId: "rl2222222222",
      title: "Most Liked Rule",
      likes: 42,
    });
    const topItem = createCommunityRuleItem({
      shareId: "rl3333333333",
      title: "Most Used Rule",
      uses: 99,
    });
    const listCommunityShares = vi.fn(async (req: { sort?: string }) => {
      if (req.sort === "liked") {
        return {
          kind: "rule" as const,
          items: [likedItem],
          page: 1,
          pageSize: 24,
          total: 1,
          hasMore: false,
        };
      }
      if (req.sort === "top") {
        return {
          kind: "rule" as const,
          items: [topItem],
          page: 1,
          pageSize: 24,
          total: 1,
          hasMore: false,
        };
      }
      if (req.sort === "new") {
        return {
          kind: "rule" as const,
          items: [newestItem],
          page: 1,
          pageSize: 24,
          total: 1,
          hasMore: false,
        };
      }
      throw new Error(`Invalid community share sort: ${String(req.sort)}`);
    });
    installWindowMocks({
      api: {
        communityShare: {
          listCommunityShares,
        },
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <RulesCommunityStoreView />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      await screen.findByTestId("rules-store-card-rl1111111111"),
    ).toBeVisible();

    const sortSelect = screen.getByTestId(
      "rules-store-sort-select",
    ) as HTMLSelectElement;
    expect(Array.from(sortSelect.options).map((opt) => opt.value)).toEqual([
      "new",
      "liked",
      "top",
    ]);

    fireEvent.change(sortSelect, { target: { value: "liked" } });
    expect(
      await screen.findByTestId("rules-store-card-rl2222222222"),
    ).toBeVisible();
    expect(listCommunityShares).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "rule", sort: "liked" }),
    );

    fireEvent.change(sortSelect, { target: { value: "top" } });
    expect(
      await screen.findByTestId("rules-store-card-rl3333333333"),
    ).toBeVisible();
    expect(listCommunityShares).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "rule", sort: "top" }),
    );
    expect(screen.queryByTestId("rules-store-error")).not.toBeInTheDocument();
  });

  it("preserves unsaved draft on Codex AGENTS.md across default create, save-as-new, and cancel in Rules Community Store", async () => {
    const codexFile = {
      ...createLocalRuleDescriptors()[1],
      syncStatus: "synced" as const,
      content: "QA-ORIGINAL",
      versions: [],
    };
    const createdRuleFile = {
      id: "project:community-new-rule" as const,
      platformId: "workspace" as const,
      platformName: "community-new-rule",
      platformIcon: "FolderRoot",
      platformDescription: "Imported rule",
      name: "AGENTS.md",
      description: "Imported rule",
      path: "/Users/demo/community-imports/community-new-rule/AGENTS.md",
      exists: true,
      group: "workspace" as const,
      syncStatus: "synced" as const,
      content: "# Strict TypeScript\n- Never use any",
      versions: [],
    };
    const savedCopyRuleFile = {
      ...createdRuleFile,
      id: "project:community-copy-rule" as const,
      platformName: "community-copy-rule",
      path: "/Users/demo/community-imports/community-copy-rule/AGENTS.md",
      content: "# Strict TypeScript Copy",
    };

    const allDescriptors: RuleFileDescriptor[] = [
      createLocalRuleDescriptors()[0],
      codexFile,
    ];

    const readMock = vi.fn(async (ruleId: string) => {
      if (ruleId === "codex-global") {
        return codexFile;
      }
      if (ruleId === "project:community-new-rule") {
        return createdRuleFile;
      }
      return savedCopyRuleFile;
    });
    const scanMock = vi.fn(async () => [...allDescriptors]);

    const item = createCommunityRuleItem();
    const fetchSharePreview = vi
      .fn()
      // 1. Open and cancel
      .mockResolvedValueOnce(createCommunityRulePreview())
      // 2. Default auto-create standalone rule
      .mockResolvedValueOnce(createCommunityRulePreview())
      // 3. Save as new copy when already imported
      .mockResolvedValueOnce(
        createCommunityRulePreview({
          existingImport: {
            assetId: "project:community-new-rule",
            importedVersion: 1,
            hasUpdate: false,
          },
        }),
      );
    const importShare = vi
      .fn()
      .mockImplementationOnce(async () => {
        allDescriptors.push(createdRuleFile);
        return {
          kind: "rule",
          shareId: item.shareId,
          assetId: "project:community-new-rule",
          version: 1,
          mode: "create",
          savedMediaFiles: [],
        };
      })
      .mockImplementationOnce(async () => {
        allDescriptors.push(savedCopyRuleFile);
        return {
          kind: "rule",
          shareId: item.shareId,
          assetId: "project:community-copy-rule",
          version: 1,
          mode: "save-as-new",
          savedMediaFiles: [],
        };
      });

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn(async () => [...allDescriptors]),
          scan: scanMock,
          read: readMock,
        },
        communityShare: {
          listCommunityShares: vi.fn().mockResolvedValue({
            kind: "rule",
            items: [item],
            page: 1,
            pageSize: 24,
            total: 1,
            hasMore: false,
          }),
          fetchSharePreview,
          importShare,
        },
      },
    });

    // Start with unsaved draft on Codex AGENTS.md, then enter Community Store
    useRulesStore.setState({
      availableFiles: [...allDescriptors],
      files: [...allDescriptors],
      activeView: "editor",
      selectedRuleId: "codex-global",
      currentFile: codexFile,
      draftContent: "QA-ORIGINAL",
      unsavedDraftsByRuleId: {},
      hasLoadedFiles: true,
    });
    useRulesStore.getState().setDraftContent("QA-ORIGINAL\nQA-SECOND-DB");
    useRulesStore.getState().setActiveView("store");

    await renderWithI18n(
      <ToastProvider>
        <RulesCommunityStoreView />
      </ToastProvider>,
      { language: "zh" },
    );

    // Scenario 1: Open detail and cancel -> unsaved draft stays verbatim intact
    fireEvent.click(
      await screen.findByTestId("rules-store-card-rl12ab34cd56"),
    );
    await screen.findByTestId("rules-community-detail-content");
    const closeButtons = screen.getAllByRole("button", { name: "关闭" });
    fireEvent.click(closeButtons[closeButtons.length - 1]);
    expect(useRulesStore.getState().draftContent).toBe(
      "QA-ORIGINAL\nQA-SECOND-DB",
    );
    expect(importShare).not.toHaveBeenCalled();

    // Scenario 2: Default "Create new rule file" import opens new rule, switching back restores Codex draft verbatim
    fireEvent.click(screen.getByTestId("rules-store-card-rl12ab34cd56"));
    await screen.findByTestId("rules-community-detail-content");
    fireEvent.click(screen.getByTestId("rules-community-detail-import"));

    await waitFor(() => {
      expect(useRulesStore.getState().currentFile?.id).toBe(
        "project:community-new-rule",
      );
    });
    expect(useRulesStore.getState().draftContent).toBe(
      "# Strict TypeScript\n- Never use any",
    );

    await act(async () => {
      await useRulesStore.getState().selectRule("codex-global");
    });
    expect(useRulesStore.getState().draftContent).toBe(
      "QA-ORIGINAL\nQA-SECOND-DB",
    );

    // Scenario 3: Edit Codex draft again and trigger "Save as new copy" -> Codex draft stays verbatim intact
    useRulesStore.getState().setDraftContent("QA-ORIGINAL\nQA-KEEP-DRAFT");
    useRulesStore.getState().setActiveView("store");
    fireEvent.click(screen.getByTestId("rules-store-card-rl12ab34cd56"));
    await screen.findByTestId("rules-community-detail-content");
    fireEvent.click(screen.getByTestId("rules-community-detail-save-new"));

    await waitFor(() => {
      expect(useRulesStore.getState().currentFile?.id).toBe(
        "project:community-copy-rule",
      );
    });
    await act(async () => {
      await useRulesStore.getState().selectRule("codex-global");
    });
    expect(useRulesStore.getState().draftContent).toBe(
      "QA-ORIGINAL\nQA-KEEP-DRAFT",
    );
  });
});
