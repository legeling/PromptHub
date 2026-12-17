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
    publishPackageShare: vi.fn(),
    updatePackageShare: vi.fn(),
    inspectPackageForShare: vi.fn(),
    exportSubmissionBundle: vi.fn(),
    fetchSharePreview: vi.fn(),
    fetchPackageShareDetail: vi.fn(),
    importShare: vi.fn(),
    installCommunityPackage: vi.fn(),
    listCommunityShares: vi.fn(),
    likeShare: vi.fn(),
    reportShare: vi.fn(),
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
      screen.getByRole("button", { name: /Retry publish/i }),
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
      name: /Remove from store/i,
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
    const retryBtn = screen.getByRole("button", { name: /Retry publish/i });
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

  it("immediately revokes passed safety status when user edits title/description/author with local paths, passes current form on rescan without wiping edits, and recovers with relative path", async () => {
    const rulePreview: PreparedCommunitySharePreview = {
      kind: "rule",
      assetId: "claude-md",
      title: "Team Coding Rules",
      description: "Clean summary",
      author: "Alice",
      license: "CC-BY-4.0",
      visibility: "public",
      serviceConfigured: true,
      payload: {
        kind: "rule",
        content: "Always write clear tests before merging.",
        fileName: "CLAUDE.md",
        tags: ["rules"],
      },
      media: [],
      redactions: [],
      issues: [],
      blocked: false,
      blockingReasons: [],
      textBytes: 96,
      contentDigest: "e".repeat(64),
    };

    const prepareShare = vi.fn().mockResolvedValue(rulePreview);
    const publishShare = vi.fn().mockResolvedValue({
      record: createShareRecord({
        shareId: "shr_rule_ok01",
        kind: "rule",
        assetId: "claude-md",
        title: "Guide ./docs/rules.md",
      }),
      shareUrl: "https://prompthub-market-edge.legeling.workers.dev/s/rule/shr_rule_ok01",
      deepLinkUrl: "prompthub://share/rule/shr_rule_ok01",
      version: 1,
      redactions: [],
    });

    installCommunityShareApi({ prepareShare, publishShare });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal
          isOpen
          kind="rule"
          assetId="claude-md"
          assetTitle="Team Coding Rules"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    const publishButton = await screen.findByTestId(
      "community-share-publish-button",
    );
    await waitFor(() => {
      expect(publishButton).not.toBeDisabled();
    });

    // Open advanced/preview section so the safety status bar is rendered
    fireEvent.click(
      screen.getByRole("button", { name: /Advanced options & content to send/i }),
    );
    expect(screen.getByText(/Safety check passed/i)).toBeVisible();

    const titleInput = screen.getByLabelText(/^Title$/i);
    const descInput = screen.getByLabelText(/One-line summary/i);
    const authorInput = screen.getByLabelText(/Author/i);
    const tagsInput = screen.getByLabelText(/^Tags$/i);

    // Edit another field first to verify rescan preserves all user edits
    fireEvent.change(tagsInput, { target: { value: "custom-tag, clean" } });

    // 1. Title with macOS local path -> immediately blocked, passed badge revoked
    fireEvent.change(titleInput, {
      target: { value: "Rules from /Users/alice/private/CLAUDE.md" },
    });
    expect(screen.getByTestId("community-share-blocked-issues")).toBeVisible();
    expect(screen.queryByText(/Safety check passed/i)).not.toBeInTheDocument();
    expect(publishButton).toBeDisabled();

    // Clicking "Scan again" passes current form fields to prepareShare and preserves edits
    const rescanButtons = screen.getAllByRole("button", { name: /Scan again/i });
    fireEvent.click(rescanButtons[0]);
    await waitFor(() => {
      expect(prepareShare).toHaveBeenCalledTimes(2);
    });
    expect(prepareShare).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "rule",
        assetId: "claude-md",
        title: "Rules from /Users/alice/private/CLAUDE.md",
        description: "Clean summary",
        author: "Alice",
        tags: ["custom-tag", "clean"],
      }),
    );
    expect(titleInput).toHaveValue("Rules from /Users/alice/private/CLAUDE.md");
    expect(tagsInput).toHaveValue("custom-tag, clean");
    expect(screen.queryByText(/Safety check passed/i)).not.toBeInTheDocument();
    expect(publishButton).toBeDisabled();

    // Fix title to relative path -> recovers immediately
    fireEvent.change(titleInput, {
      target: { value: "Guide ./docs/rules.md" },
    });
    expect(
      screen.queryByTestId("community-share-blocked-issues"),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Safety check passed/i)).toBeVisible();
    expect(publishButton).not.toBeDisabled();

    // 2. Description with Windows local path -> immediately blocked
    fireEvent.change(descInput, {
      target: { value: "Exported from C:\\Users\\bob\\notes.md" },
    });
    expect(screen.getByTestId("community-share-blocked-issues")).toBeVisible();
    expect(screen.queryByText(/Safety check passed/i)).not.toBeInTheDocument();
    expect(publishButton).toBeDisabled();

    fireEvent.change(descInput, {
      target: { value: "Exported from ./notes.md" },
    });
    expect(screen.getByText(/Safety check passed/i)).toBeVisible();

    // 3. Author with Linux local path -> immediately blocked
    fireEvent.change(authorInput, {
      target: { value: "/home/dev/alice" },
    });
    expect(screen.getByTestId("community-share-blocked-issues")).toBeVisible();
    expect(screen.queryByText(/Safety check passed/i)).not.toBeInTheDocument();
    expect(publishButton).toBeDisabled();

    // Restore clean author -> publish works cleanly
    fireEvent.change(authorInput, { target: { value: "Alice" } });
    expect(screen.getByText(/Safety check passed/i)).toBeVisible();
    expect(publishButton).not.toBeDisabled();

    fireEvent.click(publishButton);
    await waitFor(() => {
      expect(publishShare).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "rule",
          assetId: "claude-md",
          title: "Guide ./docs/rules.md",
          description: "Exported from ./notes.md",
          author: "Alice",
          tags: ["custom-tag", "clean"],
        }),
      );
    });
  });

  it("clears stale blocked preview state on managed pane after rescanning risky title, fixing to relative path, and publishing directly", async () => {
    const initialCleanPrompt = createPromptPreview({
      title: "Prompt Clean Title",
      description: "Clean summary",
      contentDigest: "1".repeat(64),
    });
    const blockedAfterRiskyRescan = createPromptPreview({
      title: "Draft from /Users/alice/private/prompt.md",
      description: "Clean summary",
      blocked: true,
      blockingReasons: [
        "检测到疑似本机隐私路径（如用户主目录绝对路径），禁止上传分享",
      ],
      issues: [
        {
          code: "LOCAL_ABSOLUTE_PATH",
          severity: "error",
          field: "title",
          message:
            "检测到疑似本机隐私路径（如用户主目录绝对路径），禁止上传分享",
          suggestion: "请移除或将本机绝对路径替换为相对路径或占位变量后再重新检查",
        },
      ],
      contentDigest: "2".repeat(64),
    });

    const prepareShare = vi
      .fn()
      .mockResolvedValueOnce(initialCleanPrompt)
      .mockResolvedValueOnce(blockedAfterRiskyRescan);
    const publishedRecord = createShareRecord({
      shareId: "shr_prompt_clean_v1",
      kind: "prompt",
      assetId: "prompt-review",
      title: "docs/guide",
      version: 1,
      contentDigest: "3".repeat(64),
      sourceDigest: "1".repeat(64),
    });
    const publishShare = vi.fn().mockResolvedValue({
      record: publishedRecord,
      shareUrl: publishedRecord.shareUrl,
      deepLinkUrl: publishedRecord.deepLinkUrl,
      version: 1,
      redactions: [],
    });

    installCommunityShareApi({ prepareShare, publishShare });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal
          isOpen
          kind="prompt"
          assetId="prompt-review"
          assetTitle="Prompt Clean Title"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    const titleInput = await screen.findByLabelText(/^Title$/i);
    const publishButton = screen.getByTestId("community-share-publish-button");

    // 1. Enter risky local path and trigger rescan so main-process preview becomes blocked
    fireEvent.change(titleInput, {
      target: { value: "Draft from /Users/alice/private/prompt.md" },
    });
    expect(screen.getByTestId("community-share-blocked-issues")).toBeVisible();

    const rescanButtons = screen.getAllByRole("button", { name: /Scan again/i });
    fireEvent.click(rescanButtons[0]);
    await waitFor(() => {
      expect(prepareShare).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByTestId("community-share-blocked-issues")).toBeVisible();
    expect(publishButton).toBeDisabled();

    // 2. Fix to safe relative path and publish directly without rescanning again
    fireEvent.change(titleInput, { target: { value: "docs/guide" } });
    expect(
      screen.queryByTestId("community-share-blocked-issues"),
    ).not.toBeInTheDocument();
    expect(publishButton).not.toBeDisabled();

    fireEvent.click(publishButton);
    expect(
      await screen.findByTestId("community-share-managed-pane"),
    ).toBeVisible();

    // 3. Managed pane must NOT show stale blocked warning from the earlier risky rescan
    expect(
      screen.queryByTestId("community-share-blocked-issues"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/检测到疑似本机隐私路径/u),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/Safety check passed/i)).toBeInTheDocument();
  });

  it("preserves the author's custom published title instead of resetting to local filename when updating modified Rule content", async () => {
    const existingRuleShare = createShareRecord({
      shareId: "shr_rule_whale1",
      kind: "rule",
      assetId: "claude-global",
      version: 1,
      title: "蓝鲸规范首版",
      author: "Alice",
      license: "CC-BY-4.0",
      visibility: "public",
      shareUrl: "https://share.prompthub.cc/s/rule/shr_rule_whale1",
      deepLinkUrl: "prompthub://share/rule/shr_rule_whale1",
      contentDigest: "1".repeat(64),
      hasPendingChanges: true,
    });
    const preparedModifiedRule: PreparedCommunitySharePreview = {
      kind: "rule",
      assetId: "claude-global",
      // Main process prepareShare derives default title from local rule filename
      title: "CLAUDE.md",
      description: "",
      author: "",
      license: "CC-BY-4.0",
      visibility: "public",
      serviceConfigured: true,
      payload: {
        kind: "rule",
        content: "# Updated Rule Body\nAlways verify before shipping.",
        fileName: "CLAUDE.md",
        tags: ["rules"],
      },
      media: [],
      redactions: [],
      issues: [],
      blocked: false,
      blockingReasons: [],
      textBytes: 120,
      contentDigest: "2".repeat(64),
      existingShare: existingRuleShare,
    };
    const updateShare = vi.fn().mockResolvedValue({
      record: {
        ...existingRuleShare,
        version: 2,
        contentDigest: "2".repeat(64),
        hasPendingChanges: false,
      },
      shareUrl: existingRuleShare.shareUrl,
      deepLinkUrl: existingRuleShare.deepLinkUrl,
      version: 2,
      redactions: [],
    });

    installCommunityShareApi({
      prepareShare: vi.fn().mockResolvedValue(preparedModifiedRule),
      updateShare,
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal
          isOpen
          kind="rule"
          assetId="claude-global"
          assetTitle="CLAUDE.md"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      await screen.findByTestId("community-share-drift-banner"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("community-share-update-button"));

    await waitFor(() => {
      expect(updateShare).toHaveBeenCalledWith(
        expect.objectContaining({
          shareId: "shr_rule_whale1",
          title: "蓝鲸规范首版",
          author: "Alice",
        }),
      );
    });
  });

  it("supports Cmd/Ctrl+Enter one-step quick publish when ready and ignores shortcut when blocked, invalid, or already managed", async () => {
    const promptRecord = createShareRecord({
      shareId: "shr_prompt_fast",
      kind: "prompt",
      assetId: "prompt-review",
      title: "Code Review Assistant",
      shareUrl: "https://share.prompthub.cc/s/prompt/shr_prompt_fast",
      deepLinkUrl: "prompthub://share/prompt/shr_prompt_fast",
    });
    const publishShare = vi.fn().mockResolvedValue({
      record: promptRecord,
      shareUrl: promptRecord.shareUrl,
      deepLinkUrl: promptRecord.deepLinkUrl,
      version: 1,
      redactions: [],
    });
    const updateShare = vi.fn();
    const prepareShare = vi
      .fn()
      .mockResolvedValueOnce(
        createPromptPreview({
          blocked: true,
          blockingReasons: ["Secret detected"],
        }),
      )
      .mockResolvedValueOnce(createPromptPreview());

    installCommunityShareApi({
      prepareShare,
      publishShare,
      updateShare,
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

    // 1. Blocked preview ignores Cmd/Ctrl+Enter
    expect(
      await screen.findByTestId("community-share-blocked-issues"),
    ).toBeVisible();
    fireEvent.keyDown(document, { key: "Enter", metaKey: true });
    expect(publishShare).not.toHaveBeenCalled();

    // 2. Rescan into clean preview; empty title still blocks shortcut
    fireEvent.click(screen.getByRole("button", { name: /Scan again/i }));
    const publishButton = screen.getByTestId("community-share-publish-button");
    await waitFor(() => {
      expect(publishButton).not.toBeDisabled();
    });

    const titleInput = screen.getByLabelText(/^Title$/i) as HTMLInputElement;
    expect(titleInput.value).toBe("Code Review Assistant");
    fireEvent.change(titleInput, { target: { value: "   " } });
    fireEvent.keyDown(document, { key: "Enter", ctrlKey: true });
    expect(publishShare).not.toHaveBeenCalled();

    // 3. Restore auto-prefilled title and submit via Ctrl+Enter without touching optional fields
    fireEvent.change(titleInput, {
      target: { value: "Code Review Assistant" },
    });
    fireEvent.keyDown(document, { key: "Enter", ctrlKey: true });

    await waitFor(() => {
      expect(publishShare).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "prompt",
          assetId: "prompt-review",
          title: "Code Review Assistant",
          visibility: "public",
          license: "CC-BY-4.0",
        }),
      );
    });

    // 4. Already in managed state: Cmd/Ctrl+Enter must not re-publish or update
    expect(
      await screen.findByTestId("community-share-managed-pane"),
    ).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Enter", metaKey: true });
    fireEvent.keyDown(document, { key: "Enter", ctrlKey: true });
    expect(publishShare).toHaveBeenCalledTimes(1);
    expect(updateShare).not.toHaveBeenCalled();
  });
});
