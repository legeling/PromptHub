import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CommunityShareLocalRecord,
  PreparedCommunitySharePreview,
} from "@prompthub/shared/types";

import { CommunityShareModal } from "../../../src/renderer/components/community-share/CommunityShareModal";
import { useCommunityShareStore } from "../../../src/renderer/components/community-share/useCommunityShareState";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function createBlockedPreview(): PreparedCommunitySharePreview {
  return {
    kind: "mcp",
    assetId: "mcp-github",
    title: "GitHub MCP",
    description: "GitHub tools",
    author: "Alice",
    license: "MIT",
    visibility: "public",
    payload: {
      kind: "mcp",
      name: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      inputSpecs: [],
      tags: ["git"],
    },
    media: [],
    redactions: [],
    issues: [
      {
        code: "COMMUNITY_SHARE_SECRET_DETECTED",
        severity: "error",
        field: "env.GITHUB_TOKEN",
        message: "API key detected",
        suggestion: "Remove ghp_****9999 before sharing",
      },
    ],
    blocked: true,
    blockingReasons: ["API key detected"],
    textBytes: 128,
    contentDigest: "a".repeat(64),
  };
}

function createCleanMcpPreview(
  contentDigest: string,
  existingShare?: CommunityShareLocalRecord,
): PreparedCommunitySharePreview {
  return {
    kind: "mcp",
    assetId: "mcp-github",
    title: "GitHub MCP",
    description: "GitHub tools",
    author: "Alice",
    license: "MIT",
    visibility: "public",
    payload: {
      kind: "mcp",
      name: "github",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      envPlaceholders: { GITHUB_TOKEN: "${GITHUB_TOKEN}" },
      inputSpecs: [
        {
          key: "GITHUB_TOKEN",
          target: "env",
          placeholder: "${GITHUB_TOKEN}",
          sensitive: true,
          required: true,
          description: "GitHub Token",
        },
      ],
      tags: ["git"],
    },
    media: [],
    redactions: [
      {
        target: "env",
        key: "GITHUB_TOKEN",
        placeholder: "${GITHUB_TOKEN}",
        reason: "secret-key",
      },
    ],
    issues: [],
    blocked: false,
    blockingReasons: [],
    textBytes: 256,
    contentDigest,
    existingShare,
  };
}

function createShareRecord(
  overrides: Partial<CommunityShareLocalRecord> = {},
): CommunityShareLocalRecord {
  return {
    shareId: "shr_mcp_01ab",
    kind: "mcp",
    assetId: "mcp-github",
    version: 1,
    visibility: "public",
    title: "GitHub MCP",
    author: "Alice",
    license: "MIT",
    shareUrl: "https://share.prompthub.cc/s/mcp/shr_mcp_01ab",
    deepLinkUrl: "prompthub://share/mcp/shr_mcp_01ab",
    contentDigest: "b".repeat(64),
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    ...overrides,
  };
}

function installCommunityShareApi(
  overrides: Partial<Window["api"]["communityShare"]> = {},
): Window["api"]["communityShare"] {
  const defaultRecord = createShareRecord();
  const api: Window["api"]["communityShare"] = {
    listLocalRecords: vi.fn().mockResolvedValue([]),
    prepareShare: vi
      .fn()
      .mockResolvedValue(createCleanMcpPreview("b".repeat(64))),
    publishShare: vi.fn().mockResolvedValue({
      record: defaultRecord,
      shareUrl: defaultRecord.shareUrl,
      deepLinkUrl: defaultRecord.deepLinkUrl,
      version: 1,
      redactions: [],
    }),
    updateShare: vi.fn().mockResolvedValue({
      record: createShareRecord({ version: 2, contentDigest: "c".repeat(64) }),
      shareUrl: defaultRecord.shareUrl,
      deepLinkUrl: defaultRecord.deepLinkUrl,
      version: 2,
      redactions: [],
    }),
    unpublishShare: vi.fn().mockResolvedValue(undefined),
    inspectPackageForShare: vi.fn(),
    exportSubmissionBundle: vi.fn(),
    fetchSharePreview: vi.fn(),
    importShare: vi.fn(),
    onShareDeepLink: vi.fn().mockReturnValue(() => undefined),
    ...overrides,
  };
  installWindowMocks();
  window.api.communityShare = api;
  return api;
}

describe("CommunityShareModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCommunityShareStore.getState().reset();
    useCommunityShareStore.setState({ records: [], hasLoaded: true });
  });

  it("blocks publish on safety issues, allows rescan with MCP redactions, and publishes to managed view", async () => {
    const prepareShare = vi
      .fn()
      .mockResolvedValueOnce(createBlockedPreview())
      .mockResolvedValueOnce(createCleanMcpPreview("b".repeat(64)));
    const record = createShareRecord();
    const publishShare = vi.fn().mockResolvedValue({
      record,
      shareUrl: record.shareUrl,
      deepLinkUrl: record.deepLinkUrl,
      version: 1,
      redactions: [],
    });
    installCommunityShareApi({ prepareShare, publishShare });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal
          isOpen
          kind="mcp"
          assetId="mcp-github"
          assetTitle="GitHub MCP"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    const publishButton = await screen.findByTestId("community-share-publish-button");
    await waitFor(() => {
      expect(publishButton).toBeDisabled();
    });
    expect(screen.getByTestId("community-share-blocked-issues")).toBeInTheDocument();
    expect(screen.getByText(/ghp_\*\*\*\*9999/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Scan again/i }));
    await waitFor(() => {
      expect(publishButton).not.toBeDisabled();
    });
    expect(screen.getByTestId("community-share-redactions")).toHaveTextContent("GITHUB_TOKEN");

    fireEvent.click(publishButton);
    await waitFor(() => {
      expect(publishShare).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "mcp",
          assetId: "mcp-github",
          title: "GitHub MCP",
          visibility: "public",
          license: "MIT",
        }),
      );
    });

    expect(await screen.findByTestId("community-share-managed-pane")).toBeInTheDocument();
    expect(screen.getByDisplayValue("https://share.prompthub.cc/s/mcp/shr_mcp_01ab")).toBeInTheDocument();
    expect(screen.getByDisplayValue("prompthub://share/mcp/shr_mcp_01ab")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("community-share-copy-web-link"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("https://share.prompthub.cc/s/mcp/shr_mcp_01ab");
    });
  });

  it("shows local drift update flow and requires ConfirmDialog before unpublishing", async () => {
    const existingRecord = createShareRecord({ contentDigest: "b".repeat(64) });
    useCommunityShareStore.setState({
      records: [existingRecord],
      hasLoaded: true,
    });
    const updatedRecord = createShareRecord({
      version: 2,
      contentDigest: "c".repeat(64),
    });
    const updateShare = vi.fn().mockResolvedValue({
      record: updatedRecord,
      shareUrl: updatedRecord.shareUrl,
      deepLinkUrl: updatedRecord.deepLinkUrl,
      version: 2,
      redactions: [],
    });
    const unpublishShare = vi.fn().mockResolvedValue(undefined);
    installCommunityShareApi({
      prepareShare: vi
        .fn()
        .mockResolvedValue(
          createCleanMcpPreview("c".repeat(64), existingRecord),
        ),
      updateShare,
      unpublishShare,
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal
          isOpen
          kind="mcp"
          assetId="mcp-github"
          assetTitle="GitHub MCP"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(
      await screen.findByTestId("community-share-drift-banner"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("community-share-update-button"));
    await waitFor(() => {
      expect(updateShare).toHaveBeenCalledWith(
        expect.objectContaining({
          shareId: "shr_mcp_01ab",
        }),
      );
    });

    fireEvent.click(screen.getByTestId("community-share-unpublish-button"));
    expect(unpublishShare).not.toHaveBeenCalled();

    const confirmButtons = await screen.findAllByRole("button", {
      name: /Stop sharing/i,
    });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => {
      expect(unpublishShare).toHaveBeenCalledWith("shr_mcp_01ab");
    });
  });
});
