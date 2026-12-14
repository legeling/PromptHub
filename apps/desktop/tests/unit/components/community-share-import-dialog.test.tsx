import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CommunityShareDeepLinkEvent,
  CommunityShareRemotePreview,
} from "@prompthub/shared/types";

import { DesktopAppCommandBridge } from "../../../src/renderer/components/app/DesktopAppCommandBridge";
import { CommunityShareImportDialog } from "../../../src/renderer/components/community-share/CommunityShareImportDialog";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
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
});
