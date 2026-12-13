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
    license: "CC-BY-4.0",
    visibility: "public",
    serviceConfigured: true,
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
    license: "CC-BY-4.0",
    visibility: "public",
    serviceConfigured: true,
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

function createPromptPreview(
  overrides: Partial<PreparedCommunitySharePreview> = {},
): PreparedCommunitySharePreview {
  return {
    kind: "prompt",
    assetId: "prompt-review",
    title: "Code Review Assistant",
    description: "",
    author: "",
    license: "CC-BY-4.0",
    visibility: "public",
    serviceConfigured: true,
    payload: {
      kind: "prompt",
      promptType: "text",
      content:
        "# Code Reviewer\n\nReview pull requests with concrete, actionable feedback.\n\nSecond paragraph details.",
      tags: ["code", "review"],
    },
    media: [],
    redactions: [],
    issues: [],
    blocked: false,
    blockingReasons: [],
    textBytes: 120,
    contentDigest: "d".repeat(64),
    ...overrides,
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
    license: "CC-BY-4.0",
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
    window.localStorage.clear();
    useCommunityShareStore.getState().reset();
    useCommunityShareStore.setState({ records: [], hasLoaded: true });
  });

  it("blocks publish with visible red risk banner, rescans, publishes and auto-copies share link", async () => {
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

    const publishButton = await screen.findByTestId(
      "community-share-publish-button",
    );
    await waitFor(() => {
      expect(publishButton).toBeDisabled();
    });

    // Blocked alert must be immediately visible outside collapsed section
    const blockedBanner = screen.getByTestId("community-share-blocked-issues");
    expect(blockedBanner).toBeVisible();
    expect(screen.getByText(/ghp_\*\*\*\*9999/)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: /Scan again/i }));
    await waitFor(() => {
      expect(publishButton).not.toBeDisabled();
    });

    // Expand advanced section to verify MCP redactions are still inspectable
    fireEvent.click(
      screen.getByRole("button", { name: /Advanced options & content to send/i }),
    );
    expect(screen.getByTestId("community-share-redactions")).toHaveTextContent(
      "GITHUB_TOKEN",
    );

    fireEvent.click(publishButton);
    await waitFor(() => {
      expect(publishShare).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "mcp",
          assetId: "mcp-github",
          title: "GitHub MCP",
          visibility: "public",
          license: "CC-BY-4.0",
        }),
      );
    });

    expect(
      await screen.findByTestId("community-share-managed-pane"),
    ).toBeInTheDocument();
    expect(
      screen.getByDisplayValue("https://share.prompthub.cc/s/mcp/shr_mcp_01ab"),
    ).toBeInTheDocument();

    // Auto-copied on publish
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "https://share.prompthub.cc/s/mcp/shr_mcp_01ab",
      );
    });
  });

  it("auto-extracts first paragraph summary, defaults CC-BY-4.0, and folds advanced fields", async () => {
    installCommunityShareApi({
      prepareShare: vi.fn().mockResolvedValue(createPromptPreview()),
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal
          isOpen
          kind="prompt"
          assetId="prompt-review"
          assetTitle="Code Review Assistant"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(
      await screen.findByDisplayValue("Code Review Assistant"),
    ).toBeVisible();
    expect(screen.getByDisplayValue("Code Reviewer")).toBeVisible();

    const advancedSection = screen.getByTestId(
      "community-share-advanced-section",
    );
    expect(advancedSection.parentElement).toHaveAttribute("hidden");
    expect(screen.getByTestId("community-share-license-select")).toHaveValue(
      "CC-BY-4.0",
    );
  });

  it("falls back to sanitized Markdown copy and file export when share service is unconfigured or unreachable", async () => {
    installCommunityShareApi({
      prepareShare: vi
        .fn()
        .mockResolvedValue(createPromptPreview({ serviceConfigured: false })),
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const createObjectURL = vi.fn().mockReturnValue("blob:mock-share");
    const revokeObjectURL = vi.fn();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    });

    try {
      await renderWithI18n(
        <ToastProvider>
          <CommunityShareModal
            isOpen
            kind="prompt"
            assetId="prompt-review"
            assetTitle="Code Review Assistant"
            onClose={vi.fn()}
          />
        </ToastProvider>,
        { language: "en" },
      );

      expect(
        await screen.findByTestId("community-share-offline-fallback"),
      ).toBeVisible();
      expect(
        screen.queryByTestId("community-share-publish-button"),
      ).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId("community-share-copy-markdown"));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(
          expect.stringContaining("# Code Review Assistant"),
        );
      });

      fireEvent.click(screen.getByTestId("community-share-export-file"));
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:mock-share");
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        value: originalCreate,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        value: originalRevoke,
        configurable: true,
        writable: true,
      });
    }
  });

  it("switches into offline fallback with retry when publish fails due to network outage", async () => {
    installCommunityShareApi({
      prepareShare: vi
        .fn()
        .mockResolvedValue(createPromptPreview({ serviceConfigured: true })),
      publishShare: vi.fn().mockRejectedValue(new Error("Failed to fetch")),
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal
          isOpen
          kind="prompt"
          assetId="prompt-review"
          assetTitle="Code Review Assistant"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    const publishButton = await screen.findByTestId(
      "community-share-publish-button",
    );
    fireEvent.click(publishButton);

    expect(
      await screen.findByTestId("community-share-offline-fallback"),
    ).toBeVisible();
    expect(
      screen.getByTestId("community-share-copy-markdown"),
    ).toBeVisible();
    expect(screen.getByTestId("community-share-export-file")).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Try link again/i }),
    ).toBeVisible();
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

  it("switches to offline copy/export fallback on HTTP 500/502/503 server errors and does not falsely flag drift after auto-filled description publish", async () => {
    const promptPreview = createPromptPreview({
      description: "",
      contentDigest: "1".repeat(64),
    });
    const publishShare = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'communityShare:publish': Error: Community share request failed with HTTP 503",
        ),
      )
      .mockResolvedValueOnce({
        record: createShareRecord({
          shareId: "shr_prompt_v1",
          kind: "prompt",
          assetId: "prompt-review",
          title: "Code Review Assistant",
          version: 1,
          contentDigest: "2".repeat(64),
          sourceDigest: "1".repeat(64),
        }),
        shareUrl: "https://prompthub-market-edge.legeling.workers.dev/s/prompt/shr_prompt_v1",
        deepLinkUrl: "prompthub://share/prompt/shr_prompt_v1",
        version: 1,
        redactions: [],
      });

    installCommunityShareApi({
      prepareShare: vi.fn().mockResolvedValue(promptPreview),
      publishShare,
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal
          isOpen
          kind="prompt"
          assetId="prompt-review"
          assetTitle="Code Review Assistant"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    const publishBtn = await screen.findByTestId(
      "community-share-publish-button",
    );
    fireEvent.click(publishBtn);

    // HTTP 503 switches cleanly to offline fallback actions + retry button
    expect(
      await screen.findByTestId("community-share-offline-fallback"),
    ).toBeVisible();
    const retryBtn = screen.getByRole("button", { name: /Try link again/i });
    expect(retryBtn).toBeVisible();

    // Retry succeeds with auto-filled description; drift banner must NOT falsely appear
    fireEvent.click(retryBtn);
    expect(
      await screen.findByTestId("community-share-managed-pane"),
    ).toBeVisible();
    expect(
      screen.queryByTestId("community-share-drift-banner"),
    ).not.toBeInTheDocument();
  });
});
