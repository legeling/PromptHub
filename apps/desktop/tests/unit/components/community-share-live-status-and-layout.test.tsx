import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CommunityShareLocalRecord,
  PreparedCommunitySharePreview,
  RuleFileContent,
  RuleFileId,
} from "@prompthub/shared/types";

import { CommunityShareModal } from "../../../src/renderer/components/community-share/CommunityShareModal";
import { CommunityShareStatusBadge } from "../../../src/renderer/components/community-share/CommunityShareStatusBadge";
import {
  resolveCommunityShareBadgeStatus,
  useCommunityShareRecord,
  useCommunityShareStore,
} from "../../../src/renderer/components/community-share/useCommunityShareState";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useMcpStore } from "../../../src/renderer/stores/mcp.store";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function createRecord(
  overrides: Partial<CommunityShareLocalRecord> = {},
): CommunityShareLocalRecord {
  return {
    shareId: "shr_live_001",
    kind: "prompt",
    assetId: "prompt-shared",
    version: 1,
    visibility: "public",
    title: "Shared Prompt",
    author: "Alice",
    license: "MIT",
    shareUrl: "https://share.prompthub.cc/s/prompt/shr_live_001",
    deepLinkUrl: "prompthub://share/prompt/shr_live_001",
    contentDigest: "digest-v1",
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    hasPendingChanges: false,
    ...overrides,
  };
}

function PromptBadgeHarness({ promptId }: { promptId: string }) {
  const { record, status } = useCommunityShareRecord("prompt", promptId);
  return (
    <CommunityShareStatusBadge
      status={status}
      version={record?.version}
      testId="live-share-badge"
    />
  );
}

describe("Community share live pending-changes status and sticky modal layout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCommunityShareStore.getState().reset();
  });

  it("P1-2: resolves outdated immediately when hasPendingChanges is true and keeps digest fallback", () => {
    const pendingRecord = createRecord({ hasPendingChanges: true });
    expect(resolveCommunityShareBadgeStatus(pendingRecord)).toBe("outdated");

    const digestDriftRecord = createRecord({ hasPendingChanges: false });
    expect(resolveCommunityShareBadgeStatus(digestDriftRecord, "digest-v2")).toBe(
      "outdated",
    );
    expect(resolveCommunityShareBadgeStatus(digestDriftRecord, "digest-v1")).toBe(
      "public",
    );
  });

  it("P1-2: refreshes shared records on Prompt/MCP/Rule saves and skips IPC for unshared assets", async () => {
    const sharedPrompt = createRecord({ kind: "prompt", assetId: "prompt-shared" });
    const sharedMcp = createRecord({
      shareId: "shr_mcp_001",
      kind: "mcp",
      assetId: "mcp-shared",
    });
    const sharedRule = createRecord({
      shareId: "shr_rule_001",
      kind: "rule",
      assetId: "claude-global",
    });
    const listLocalRecords = vi
      .fn()
      .mockResolvedValue([
        createRecord({ kind: "prompt", assetId: "prompt-shared", hasPendingChanges: true }),
        sharedMcp,
        sharedRule,
      ]);

    const savedRule: RuleFileContent = {
      id: "claude-global",
      platformId: "claude",
      platformName: "Claude Code",
      platformIcon: "claude",
      platformDescription: "Claude rules",
      name: "CLAUDE.md",
      description: "Global rule",
      path: "/tmp/CLAUDE.md",
      exists: true,
      group: "assistant",
      content: "Updated rule body",
      versions: [],
    };

    installWindowMocks({
      api: {
        communityShare: { listLocalRecords },
        prompt: {
          update: vi.fn(async (id: string) => ({
            id,
            title: "Updated",
            description: "",
            promptType: "text",
            userPrompt: "Edited body",
            systemPrompt: null,
            variables: [],
            tags: [],
            isFavorite: false,
            isPinned: false,
            usageCount: 0,
            version: 2,
            currentVersion: 2,
            createdAt: "2026-12-07T00:00:00.000Z",
            updatedAt: "2026-12-07T01:00:00.000Z",
          })),
        },
        mcp: {
          updateServer: vi.fn(async (id: string) => ({
            id,
            name: id,
            displayName: id,
            transport: "stdio" as const,
            command: "npx",
            args: [],
            tags: [],
            enabled: true,
            source: { type: "manual" as const, id, label: "Manual" },
            createdAt: 1,
            updatedAt: 2,
          })),
          getLibrary: vi.fn().mockResolvedValue({
            kind: "prompthub-mcp-library",
            version: 1,
            updatedAt: "2026-12-07T00:00:00.000Z",
            servers: [],
          }),
        },
        rules: {
          save: vi.fn(async (ruleId: RuleFileId) => ({ ...savedRule, id: ruleId })),
        },
      },
    });

    useCommunityShareStore.setState({
      records: [sharedPrompt, sharedMcp, sharedRule],
      hasLoaded: true,
    });

    await renderWithI18n(<PromptBadgeHarness promptId="prompt-shared" />, {
      language: "zh",
    });
    expect(screen.getByTestId("live-share-badge")).toHaveTextContent("已公开");

    await usePromptStore
      .getState()
      .updatePrompt("prompt-unshared", { userPrompt: "No IPC" });
    expect(listLocalRecords).toHaveBeenCalledTimes(0);

    await usePromptStore
      .getState()
      .updatePrompt("prompt-shared", { userPrompt: "Edited body" });
    await waitFor(() => {
      expect(listLocalRecords).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId("live-share-badge")).toHaveTextContent(
      "有待同步修改",
    );

    await useMcpStore.getState().updateServer("mcp-unshared", {
      name: "mcp-unshared",
      displayName: "Unshared",
      transport: "stdio",
      command: "npx",
      args: [],
      tags: [],
      enabled: true,
    });
    expect(listLocalRecords).toHaveBeenCalledTimes(1);

    await useMcpStore.getState().updateServer("mcp-shared", {
      name: "mcp-shared",
      displayName: "Shared",
      transport: "stdio",
      command: "npx",
      args: [],
      tags: [],
      enabled: true,
    });
    await waitFor(() => {
      expect(listLocalRecords).toHaveBeenCalledTimes(2);
    });

    useRulesStore.setState({
      selectedRuleId: "codex-global",
      draftContent: "Unshared rule",
      availableFiles: [],
    });
    await useRulesStore.getState().saveCurrentRule();
    expect(listLocalRecords).toHaveBeenCalledTimes(2);

    useRulesStore.setState({
      selectedRuleId: "claude-global",
      draftContent: "Shared rule edit",
      availableFiles: [],
    });
    await useRulesStore.getState().saveCurrentRule();
    await waitFor(() => {
      expect(listLocalRecords).toHaveBeenCalledTimes(3);
    });
  });

  it("P2-2: prevents rescan button wrap and renders sticky modal footer outside scrollable body", async () => {
    const multiRedactionPreview: PreparedCommunitySharePreview = {
      kind: "mcp",
      assetId: "mcp-heavy",
      title: "Heavy MCP",
      description: "Has many redacted secrets",
      author: "Alice",
      license: "MIT",
      visibility: "public",
      payload: {
        kind: "mcp",
        name: "heavy",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@acme/heavy-mcp"],
        inputSpecs: [],
        tags: ["mcp"],
      },
      media: [],
      redactions: [
        { target: "env", key: "API_KEY_1", placeholder: "${API_KEY_1}", reason: "secret" },
        { target: "env", key: "API_KEY_2", placeholder: "${API_KEY_2}", reason: "secret" },
        { target: "env", key: "API_KEY_3", placeholder: "${API_KEY_3}", reason: "secret" },
        { target: "header", key: "Authorization", placeholder: "${AUTH}", reason: "secret" },
      ],
      issues: [],
      blocked: false,
      blockingReasons: [],
      textBytes: 512,
      contentDigest: "heavy-digest",
    };

    installWindowMocks({
      api: {
        communityShare: {
          prepareShare: vi.fn().mockResolvedValue(multiRedactionPreview),
        },
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal
          isOpen
          kind="mcp"
          assetId="mcp-heavy"
          assetTitle="Heavy MCP"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    const advancedToggle = await screen.findByRole("button", {
      name: /高级选项/,
    });
    expect(
      screen.getByTestId("community-share-advanced-section").parentElement,
    ).toHaveAttribute("hidden");
    fireEvent.click(advancedToggle);

    const rescanButton = await screen.findByRole("button", { name: /重新扫描/ });
    expect(rescanButton.className).toContain("whitespace-nowrap");
    expect(rescanButton.className).toContain("shrink-0");

    const publishForm = screen.getByTestId("community-share-publish-form");
    const stickyFooter = screen.getByTestId("community-share-sticky-footer");
    expect(publishForm.contains(stickyFooter)).toBe(false);
    expect(stickyFooter.parentElement?.className).toContain("shrink-0");
    expect(
      stickyFooter.contains(screen.getByTestId("community-share-publish-button")),
    ).toBe(true);

    const licenseSelect = screen.getByTestId("community-share-license-select");
    expect(licenseSelect).toHaveAttribute("title", "MIT");
    const optionTexts = Array.from(licenseSelect.querySelectorAll("option")).map(
      (option) => option.textContent,
    );
    expect(optionTexts).toContain("CC-BY-4.0 (Attribution)");
    expect(optionTexts).toContain("CC0-1.0 (Public Domain)");
  });
});
