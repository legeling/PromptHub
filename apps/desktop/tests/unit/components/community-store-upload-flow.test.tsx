/**
 * @vitest-environment jsdom
 */
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_OFFICIAL_MARKET_SOURCE_ID } from "@prompthub/shared/constants/mcp-market";
import type {
  CommunityShareListResponse,
  CommunityShareRemotePreview,
  PreparedCommunitySharePreview,
  PromptStoreEntryDetail,
  PromptStoreEntrySummary,
} from "@prompthub/shared/types";
import type {
  McpMarketSource,
  McpMarketTemplate,
  McpServerConfig,
} from "@prompthub/shared/types/mcp";

import { CommunityShareModal } from "../../../src/renderer/components/community-share/CommunityShareModal";
import {
  notifyCommunityCatalogChanged,
  useCommunityShareStore,
} from "../../../src/renderer/components/community-share/useCommunityShareState";
import { McpMarketDetailModal } from "../../../src/renderer/components/mcp/McpMarketDetailModal";
import { McpMarketView } from "../../../src/renderer/components/mcp/McpMarketView";
import { PromptStoreView } from "../../../src/renderer/components/prompt-store/PromptStoreView";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useMcpStore } from "../../../src/renderer/stores/mcp.store";
import { renderWithI18n } from "../../helpers/i18n";

const ORIGINAL_API = window.api;
const PROMPT_SHARE_ID = "ab23cd45ef67";
const MCP_SHARE_ID = "mn23op45qr67";

const CURATED_PROMPT: PromptStoreEntrySummary = {
  schemaVersion: 1,
  id: "curated-writer",
  version: "1.0.0",
  promptType: "text",
  title: { zh: "官方精选写作", en: "Curated Writer" },
  description: { zh: "官方精选描述", en: "Official curated description" },
  tags: ["writing"],
  variableCount: 0,
  recommendedModels: ["gpt-5"],
  author: { name: "PromptHub" },
  license: "MIT",
  trust: "curated",
  installCount: 99,
};

const COMMUNITY_PROMPT: PromptStoreEntrySummary = {
  schemaVersion: 1,
  id: `community-${PROMPT_SHARE_ID}`,
  version: "1",
  promptType: "text",
  title: { zh: "社区共享代码审计", en: "Community Code Audit" },
  description: { zh: "社区作者上传", en: "Uploaded by community author" },
  tags: ["audit"],
  variableCount: 1,
  recommendedModels: ["claude-sonnet-4"],
  author: { name: "Alice" },
  license: "CC-BY-4.0",
  trust: "unreviewed",
  installCount: 12,
  communityShareId: PROMPT_SHARE_ID,
  likeCount: 7,
  shareUrl: `https://market.example.com/s/prompt/${PROMPT_SHARE_ID}`,
};

const COMMUNITY_PROMPT_DETAIL: PromptStoreEntryDetail = {
  ...COMMUNITY_PROMPT,
  systemPrompt: { zh: "你是安全审计专家", en: "You are a security auditor." },
  userPrompt: { zh: "请审计 {{module}}", en: "Audit {{module}}" },
  variables: [{ name: "module", required: true }],
  media: {},
  safetyWarnings: [],
};

const OFFICIAL_MCP_SOURCE: McpMarketSource = {
  id: MCP_OFFICIAL_MARKET_SOURCE_ID,
  label: "PromptHub Community Store",
  url: "builtin://official",
  trustLevel: "official",
};

const CURATED_MCP_TEMPLATE: McpMarketTemplate = {
  id: "official-filesystem",
  version: "1.0.0",
  name: "filesystem",
  displayName: "Official Filesystem MCP",
  description: "Curated filesystem server",
  transport: "stdio",
  command: "npx",
  args: ["-y", "@modelcontextprotocol/server-filesystem"],
  tags: ["files"],
  source: {
    id: MCP_OFFICIAL_MARKET_SOURCE_ID,
    label: "PromptHub Community Store",
    trustLevel: "official",
  },
};

const COMMUNITY_MCP_LIST_RESPONSE: CommunityShareListResponse = {
  kind: "mcp",
  items: [
    {
      shareId: MCP_SHARE_ID,
      kind: "mcp",
      version: 1,
      title: "Community GitHub MCP",
      description: "Sanitized GitHub MCP template shared by Bob",
      author: "Bob",
      license: "MIT",
      tags: ["github"],
      trust: "unreviewed",
      uses: 8,
      likes: 3,
      shareUrl: `https://market.example.com/s/mcp/${MCP_SHARE_ID}`,
      deepLinkUrl: `prompthub://share/mcp/${MCP_SHARE_ID}`,
      createdAt: "2026-12-14T00:00:00.000Z",
      updatedAt: "2026-12-14T00:00:00.000Z",
      mcpName: "github-community",
      mcpTransport: "stdio",
      mcpCommand: "npx",
      mcpArgs: ["-y", "@modelcontextprotocol/server-github"],
      mcpInputCount: 1,
      mcpInputSpecs: [
        {
          key: "GITHUB_TOKEN",
          target: "env",
          placeholder: "<GITHUB_TOKEN>",
          description: "Personal access token",
          required: true,
          sensitive: true,
        },
      ],
    },
  ],
  page: 1,
  pageSize: 50,
  total: 1,
  hasMore: false,
};

const COMMUNITY_MCP_PREVIEW: CommunityShareRemotePreview = {
  shareId: MCP_SHARE_ID,
  kind: "mcp",
  version: 1,
  title: "Community GitHub MCP",
  description: "Sanitized GitHub MCP template shared by Bob",
  author: "Bob",
  license: "MIT",
  visibility: "public",
  trust: "unreviewed",
  shareUrl: `https://market.example.com/s/mcp/${MCP_SHARE_ID}`,
  deepLinkUrl: `prompthub://share/mcp/${MCP_SHARE_ID}`,
  payload: {
    kind: "mcp",
    name: "github-community",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-github"],
    envPlaceholders: { GITHUB_TOKEN: "<GITHUB_TOKEN>" },
    inputSpecs: [
      {
        key: "GITHUB_TOKEN",
        target: "env",
        placeholder: "<GITHUB_TOKEN>",
        description: "Personal access token",
        required: true,
        sensitive: true,
      },
    ],
    tags: ["github"],
  },
  media: [],
  uses: 8,
  likes: 3,
  createdAt: "2026-12-14T00:00:00.000Z",
  updatedAt: "2026-12-14T00:00:00.000Z",
  safetyIssues: [],
  blocked: false,
};

describe("MARKET-UPLOAD-071A community store upload & engagement flow", () => {
  beforeEach(() => {
    useCommunityShareStore.getState().reset();
    useMcpStore.setState({
      marketSources: [OFFICIAL_MCP_SOURCE],
      selectedMarketSourceId: MCP_OFFICIAL_MARKET_SOURCE_ID,
      marketSearchQuery: "",
      remoteMarketEntries: {},
      loadingMarketSourceId: null,
      loadingMoreMarketSourceId: null,
      marketError: null,
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "api", {
      value: ORIGINAL_API,
      configurable: true,
      writable: true,
    });
  });

  it("renders community prompts alongside curated items in Prompt Store, supports like/report, and auto-refreshes when catalog changes", async () => {
    const listMock = vi.fn().mockResolvedValue({
      items: [CURATED_PROMPT, COMMUNITY_PROMPT],
      installedIds: [],
      availableTags: ["writing", "audit"],
      status: {
        sourceLayer: "official",
        fetchedAt: "2026-12-14T00:00:00.000Z",
        stale: false,
        mirrorUsed: false,
      },
    });
    const getDetailMock = vi.fn().mockResolvedValue(COMMUNITY_PROMPT_DETAIL);
    const likeShareMock = vi.fn().mockResolvedValue({
      shareId: PROMPT_SHARE_ID,
      kind: "prompt",
      liked: true,
      likes: 8,
    });
    const reportShareMock = vi.fn().mockResolvedValue({
      shareId: PROMPT_SHARE_ID,
      kind: "prompt",
      reported: true,
      reports: 1,
    });

    Object.defineProperty(window, "api", {
      configurable: true,
      writable: true,
      value: {
        prompt: {
          getAllMeta: vi.fn().mockResolvedValue([]),
        },
        promptStore: {
          list: listMock,
          getDetail: getDetailMock,
          install: vi.fn(),
        },
        market: {
          getPreferences: vi.fn().mockResolvedValue({
            mirrorMode: "auto",
            upstreamAggregationEnabled: false,
          }),
        },
        communityShare: {
          listLocalRecords: vi.fn().mockResolvedValue([]),
          likeShare: likeShareMock,
          reportShare: reportShareMock,
        },
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <PromptStoreView />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      await screen.findByTestId(`prompt-store-card-${COMMUNITY_PROMPT.id}`),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId(`prompt-store-card-trust-${CURATED_PROMPT.id}`),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId(`prompt-store-card-trust-${COMMUNITY_PROMPT.id}`),
    ).toBeNull();
    expect(
      screen.getByTestId(`prompt-store-community-meta-${COMMUNITY_PROMPT.id}`),
    ).toHaveTextContent("Alice");

    fireEvent.click(
      screen.getByTestId(`prompt-store-card-${COMMUNITY_PROMPT.id}`),
    );
    expect(
      await screen.findByTestId("community-share-engagement-bar"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("community-share-like-button"));
    await waitFor(() => {
      expect(likeShareMock).toHaveBeenCalledWith({
        kind: "prompt",
        shareId: PROMPT_SHARE_ID,
        unlike: false,
      });
    });
    expect(screen.getByTestId("community-share-like-count")).toHaveTextContent(
      "8",
    );

    fireEvent.click(screen.getByTestId("community-share-report-toggle"));
    fireEvent.change(screen.getByTestId("community-share-report-reason"), {
      target: { value: "spam content" },
    });
    fireEvent.click(screen.getByTestId("community-share-report-submit"));
    await waitFor(() => {
      expect(reportShareMock).toHaveBeenCalledWith({
        kind: "prompt",
        shareId: PROMPT_SHARE_ID,
        reason: "spam content",
        details: undefined,
      });
    });

    const callsBeforeNotify = listMock.mock.calls.length;
    act(() => {
      notifyCommunityCatalogChanged("prompt");
    });
    await waitFor(() => {
      expect(listMock.mock.calls.length).toBeGreaterThan(callsBeforeNotify);
    });
  });

  it("loads community MCP shares into official store, enforces all vs curated filter, hydrates sanitized inputSpecs, installs via importShare, and degrades gracefully offline", async () => {
    const listCommunitySharesMock = vi
      .fn()
      .mockResolvedValueOnce(COMMUNITY_MCP_LIST_RESPONSE)
      .mockRejectedValueOnce(new Error("offline"));
    const fetchSharePreviewMock = vi
      .fn()
      .mockResolvedValue(COMMUNITY_MCP_PREVIEW);
    const importShareMock = vi.fn().mockResolvedValue({
      kind: "mcp",
      shareId: MCP_SHARE_ID,
      assetId: "mcp-installed-1",
      version: 1,
      mode: "create",
      savedMediaFiles: [],
    });
    const likeShareMock = vi.fn().mockResolvedValue({
      shareId: MCP_SHARE_ID,
      kind: "mcp",
      liked: true,
      likes: 4,
    });
    const getLibraryMock = vi.fn().mockResolvedValue({
      kind: "prompthub-mcp-library",
      version: 1,
      updatedAt: "2026-12-14T00:00:00.000Z",
      servers: [],
      bindings: [],
    });

    Object.defineProperty(window, "api", {
      configurable: true,
      writable: true,
      value: {
        mcp: {
          getLibrary: getLibraryMock,
        },
        communityShare: {
          listLocalRecords: vi.fn().mockResolvedValue([]),
          listCommunityShares: listCommunitySharesMock,
          fetchSharePreview: fetchSharePreviewMock,
          importShare: importShareMock,
          likeShare: likeShareMock,
          reportShare: vi.fn(),
        },
      },
    });

    await useMcpStore.getState().loadMarketSource(MCP_OFFICIAL_MARKET_SOURCE_ID, true);
    const loadedTemplates =
      useMcpStore.getState().remoteMarketEntries[`${MCP_OFFICIAL_MARKET_SOURCE_ID}:`]
        ?.templates ?? [];
    expect(loadedTemplates).toHaveLength(1);
    expect(loadedTemplates[0].id).toBe(`community-share:${MCP_SHARE_ID}`);

    await renderWithI18n(
      <ToastProvider>
        <McpMarketView
          templates={[CURATED_MCP_TEMPLATE]}
          remoteTemplates={loadedTemplates}
          sources={[OFFICIAL_MCP_SOURCE]}
          selectedSourceId={MCP_OFFICIAL_MARKET_SOURCE_ID}
          installedServers={[]}
          onInstall={vi.fn()}
          onCheckUpdate={vi.fn()}
          onUpdate={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(screen.getByText("Official Filesystem MCP")).toBeInTheDocument();
    expect(screen.getByText("Community GitHub MCP")).toBeInTheDocument();
    expect(screen.getByTestId("mcp-store-risk-banner")).toBeInTheDocument();
    expect(
      screen.getByTestId(`mcp-store-card-trust-${CURATED_MCP_TEMPLATE.id}`),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId(
        `mcp-store-card-trust-community-share:${MCP_SHARE_ID}`,
      ),
    ).toBeNull();

    // Switching to Curated excludes community uploads and hides risk banner
    fireEvent.click(screen.getByTestId("mcp-store-trust-curated"));
    expect(screen.getByText("Official Filesystem MCP")).toBeInTheDocument();
    expect(screen.queryByText("Community GitHub MCP")).toBeNull();
    expect(screen.queryByTestId("mcp-store-risk-banner")).toBeNull();

    // Switch back to All and open community MCP detail modal
    fireEvent.click(screen.getByTestId("mcp-store-trust-all"));
    fireEvent.click(
      screen.getByRole("button", { name: /Community GitHub MCP/i }),
    );
    expect(
      await screen.findByTestId("mcp-community-input-fields"),
    ).toBeInTheDocument();
    expect(fetchSharePreviewMock).toHaveBeenCalledWith("mcp", MCP_SHARE_ID);

    // Installing without required local env blocks with validation error
    const installButton = screen.getByTestId("mcp-market-install-button");
    fireEvent.click(installButton);
    expect(
      await screen.findByTestId("mcp-community-install-error"),
    ).toBeInTheDocument();
    expect(importShareMock).not.toHaveBeenCalled();

    // Fill local env and install
    const tokenInput = screen
      .getByTestId("mcp-community-input-fields")
      .querySelector("input") as HTMLInputElement;
    fireEvent.change(tokenInput, { target: { value: "local-secret-token" } });
    fireEvent.click(installButton);
    await waitFor(() => {
      expect(importShareMock).toHaveBeenCalledWith({
        kind: "mcp",
        shareId: MCP_SHARE_ID,
        mode: "create",
        targetAssetId: undefined,
        mcpEnvValues: { GITHUB_TOKEN: "local-secret-token" },
        mcpHeaderValues: {},
      });
    });

    // Offline degradation: second call fails, store keeps marketError null & returns empty community list
    await useMcpStore.getState().loadMarketSource(MCP_OFFICIAL_MARKET_SOURCE_ID, true);
    expect(useMcpStore.getState().marketError).toBeNull();
    expect(
      useMcpStore.getState().remoteMarketEntries[`${MCP_OFFICIAL_MARKET_SOURCE_ID}:`]
        ?.templates,
    ).toEqual([]);
  });

  it("uses Publish to Community Store primary button and triggers immediate catalog refresh on publish", async () => {
    const preview: PreparedCommunitySharePreview = {
      kind: "prompt",
      assetId: "prompt-1",
      title: "My Shared Prompt",
      description: "Helpful prompt",
      author: "Carol",
      license: "CC-BY-4.0",
      visibility: "public",
      payload: {
        kind: "prompt",
        promptType: "text",
        content: "Help me refactor {{code}}",
        tags: ["refactor"],
      },
      media: [],
      redactions: [],
      issues: [],
      blocked: false,
      blockingReasons: [],
      textBytes: 120,
      contentDigest: "c".repeat(64),
      serviceConfigured: true,
    };

    const publishShareMock = vi.fn().mockResolvedValue({
      record: {
        shareId: PROMPT_SHARE_ID,
        kind: "prompt",
        assetId: "prompt-1",
        version: 1,
        visibility: "public",
        title: "My Shared Prompt",
        author: "Carol",
        license: "CC-BY-4.0",
        shareUrl: `https://market.example.com/s/prompt/${PROMPT_SHARE_ID}`,
        deepLinkUrl: `prompthub://share/prompt/${PROMPT_SHARE_ID}`,
        contentDigest: "c".repeat(64),
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
      },
      shareUrl: `https://market.example.com/s/prompt/${PROMPT_SHARE_ID}`,
      deepLinkUrl: `prompthub://share/prompt/${PROMPT_SHARE_ID}`,
      version: 1,
      redactions: [],
    });

    Object.defineProperty(window, "api", {
      configurable: true,
      writable: true,
      value: {
        communityShare: {
          listLocalRecords: vi.fn().mockResolvedValue([]),
          prepareShare: vi.fn().mockResolvedValue(preview),
          publishShare: publishShareMock,
        },
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal
          isOpen
          kind="prompt"
          assetId="prompt-1"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    const publishButton = await screen.findByTestId(
      "community-share-publish-button",
    );
    expect(publishButton).toHaveTextContent("发布到社区商店");

    expect(
      useCommunityShareStore.getState().catalogRevisionByKind.prompt,
    ).toBe(0);
    fireEvent.click(publishButton);
    await waitFor(() => {
      expect(publishShareMock).toHaveBeenCalledTimes(1);
    });
    expect(
      useCommunityShareStore.getState().catalogRevisionByKind.prompt,
    ).toBe(1);
  });

  it("never falls back to a same-name manual MCP server for community updates, while allowing updates for properly bound community imports", async () => {
    const manualSameNameServer: McpServerConfig = {
      id: "mcp_manual_same_name",
      name: "github-community",
      displayName: "我的手动 GitHub",
      description: "Manual local server",
      transport: "stdio",
      command: "node",
      args: ["manual-github.js"],
      enabled: true,
      source: { type: "manual" },
      createdAt: 1,
      updatedAt: 1,
    };

    const communityTemplate: McpMarketTemplate = {
      id: `community-share:${MCP_SHARE_ID}`,
      version: "2",
      name: "github-community",
      displayName: "Community GitHub MCP v2",
      description: "Updated community MCP",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github@2"],
      tags: ["github"],
      source: {
        id: "community-share",
        label: "Community Share",
        trustLevel: "community",
      },
      communityShareId: MCP_SHARE_ID,
      author: "Bob",
      license: "MIT",
      likeCount: 3,
      useCount: 8,
    };

    const stalePreview: CommunityShareRemotePreview = {
      ...COMMUNITY_MCP_PREVIEW,
      version: 2,
      title: "Community GitHub MCP v2",
      payload: {
        kind: "mcp",
        name: "github-community",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github@2"],
        envPlaceholders: {},
        inputSpecs: [],
        tags: ["github"],
      },
      existingImport: {
        assetId: "mcp_deleted_old_import",
        importedVersion: 1,
        hasUpdate: true,
      },
    };

    const importShareMock = vi.fn().mockResolvedValue({
      kind: "mcp",
      shareId: MCP_SHARE_ID,
      assetId: "mcp_new_copy",
      version: 2,
      mode: "create",
      savedMediaFiles: [],
    });
    const fetchSharePreviewMock = vi.fn().mockResolvedValue(stalePreview);

    Object.defineProperty(window, "api", {
      configurable: true,
      writable: true,
      value: {
        mcp: {
          getLibrary: vi.fn().mockResolvedValue({
            kind: "prompthub-mcp-library",
            version: 1,
            updatedAt: "2026-12-14T00:00:00.000Z",
            servers: [manualSameNameServer],
            bindings: [],
          }),
        },
        communityShare: {
          listLocalRecords: vi.fn().mockResolvedValue([]),
          fetchSharePreview: fetchSharePreviewMock,
          importShare: importShareMock,
          likeShare: vi.fn(),
          reportShare: vi.fn(),
        },
      },
    });

    // 1. McpMarketView must NOT treat same-name manual MCP as installed or updatable
    const { unmount } = await renderWithI18n(
      <ToastProvider>
        <McpMarketView
          templates={[]}
          remoteTemplates={[communityTemplate]}
          sources={[OFFICIAL_MCP_SOURCE]}
          selectedSourceId={MCP_OFFICIAL_MARKET_SOURCE_ID}
          installedServers={[manualSameNameServer]}
          onInstall={vi.fn()}
          onCheckUpdate={vi.fn()}
          onUpdate={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Community GitHub MCP v2/i }),
    );
    await waitFor(() => {
      expect(fetchSharePreviewMock).toHaveBeenCalledWith("mcp", MCP_SHARE_ID);
    });

    const installBtn = screen.getByTestId("mcp-market-install-button");
    expect(installBtn).toHaveTextContent("安装");
    expect(installBtn).not.toHaveTextContent("更新");
    fireEvent.click(installBtn);
    await waitFor(() => {
      expect(importShareMock).toHaveBeenCalledWith({
        kind: "mcp",
        shareId: MCP_SHARE_ID,
        mode: "create",
        targetAssetId: undefined,
        mcpEnvValues: {},
        mcpHeaderValues: {},
      });
    });
    unmount();

    // 2. Even if McpMarketDetailModal is passed a manual server directly, it still refuses update and offers install
    importShareMock.mockClear();
    const { unmount: unmountDirect } = await renderWithI18n(
      <ToastProvider>
        <McpMarketDetailModal
          template={communityTemplate}
          installedServer={manualSameNameServer}
          onClose={vi.fn()}
          onInstall={vi.fn()}
          onCheckUpdate={vi.fn()}
          onUpdate={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );
    await waitFor(() => {
      expect(fetchSharePreviewMock).toHaveBeenCalled();
    });
    const directBtn = screen.getByTestId("mcp-market-install-button");
    expect(directBtn).toHaveTextContent("安装");
    fireEvent.click(directBtn);
    await waitFor(() => {
      expect(importShareMock).toHaveBeenCalledWith({
        kind: "mcp",
        shareId: MCP_SHARE_ID,
        mode: "create",
        targetAssetId: undefined,
        mcpEnvValues: {},
        mcpHeaderValues: {},
      });
    });
    unmountDirect();

    // 3. Properly bound community server with matching source & existingImport ID CAN update in place
    importShareMock.mockClear();
    const boundCommunityServer: McpServerConfig = {
      ...manualSameNameServer,
      id: "mcp_bound_community_1",
      displayName: "Community GitHub MCP v1",
      source: {
        type: "market",
        id: `community-share:${MCP_SHARE_ID}`,
        label: "Community Share",
      },
    };
    fetchSharePreviewMock.mockResolvedValue({
      ...stalePreview,
      existingImport: {
        assetId: boundCommunityServer.id,
        importedVersion: 1,
        hasUpdate: true,
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <McpMarketView
          templates={[]}
          remoteTemplates={[communityTemplate]}
          sources={[OFFICIAL_MCP_SOURCE]}
          selectedSourceId={MCP_OFFICIAL_MARKET_SOURCE_ID}
          installedServers={[manualSameNameServer, boundCommunityServer]}
          onInstall={vi.fn()}
          onCheckUpdate={vi.fn()}
          onUpdate={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Community GitHub MCP v2/i }),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("mcp-market-install-button"),
      ).toHaveTextContent("更新");
    });
    fireEvent.click(screen.getByTestId("mcp-market-install-button"));
    await waitFor(() => {
      expect(importShareMock).toHaveBeenCalledWith({
        kind: "mcp",
        shareId: MCP_SHARE_ID,
        mode: "update",
        targetAssetId: boundCommunityServer.id,
        mcpEnvValues: {},
        mcpHeaderValues: {},
      });
    });
  });
});
