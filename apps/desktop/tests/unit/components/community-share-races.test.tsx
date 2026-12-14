import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CommunityShareDeepLinkEvent,
  CommunityShareLocalRecord,
  CommunityShareRemotePreview,
  ImportCommunityShareResult,
  PackageShareInspectionResult,
  PreparedCommunitySharePreview,
  RuleFileDescriptor,
} from "@prompthub/shared/types";

import { DesktopAppCommandBridge } from "../../../src/renderer/components/app/DesktopAppCommandBridge";
import { CommunityPackageShareWizard } from "../../../src/renderer/components/community-share/CommunityPackageShareWizard";
import { CommunityShareImportDialog } from "../../../src/renderer/components/community-share/CommunityShareImportDialog";
import { CommunityShareModal } from "../../../src/renderer/components/community-share/CommunityShareModal";
import { useCommunityShareStore } from "../../../src/renderer/components/community-share/useCommunityShareState";
import { SkillStore } from "../../../src/renderer/components/skill/SkillStore";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createPromptPreview(
  assetId: string,
  title: string,
  existingShare?: CommunityShareLocalRecord,
): PreparedCommunitySharePreview {
  return {
    kind: "prompt", assetId, title, description: `${title} description`,
    author: "Alice", license: "MIT", visibility: "public",
    payload: { kind: "prompt", promptType: "text", content: title, tags: ["demo"] },
    media: [], redactions: [], issues: [], blocked: false, blockingReasons: [],
    textBytes: 64, contentDigest: `${assetId}-digest`, existingShare,
  };
}

function createRuleRemotePreview(
  shareId: string,
  existingAssetId?: string,
): CommunityShareRemotePreview {
  let existingImport: CommunityShareRemotePreview["existingImport"] = undefined;
  if (existingAssetId) {
    existingImport = { assetId: existingAssetId, importedVersion: 1, hasUpdate: false };
  }
  return {
    shareId, kind: "rule", version: 1, title: "Strict TS Rule",
    description: "TypeScript rules", author: "Alice", license: "MIT",
    visibility: "public", trust: "unreviewed",
    shareUrl: `https://share.prompthub.cc/s/rule/${shareId}`,
    deepLinkUrl: `prompthub://share/rule/${shareId}`,
    payload: { kind: "rule", content: "# Strict TS", tags: ["ts"] },
    media: [], uses: 5, likes: 2,
    createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    safetyIssues: [], blocked: false, existingImport,
  };
}

function createRuleFile(id: RuleFileDescriptor["id"], exists: boolean): RuleFileDescriptor {
  let platformId: RuleFileDescriptor["platformId"] = "claude";
  let platformName = "Claude Code";
  let name = "CLAUDE.md";
  if (id === "codex-global") {
    platformId = "codex";
    platformName = "Codex";
    name = "AGENTS.md";
  }
  return {
    id, platformId, platformName, platformIcon: platformId,
    platformDescription: `${platformName} rules`, name,
    description: `${platformName} global rule`, path: `/tmp/${id}.md`,
    exists, group: "assistant",
  };
}

function createInspection(assetId: string): PackageShareInspectionResult {
  let name = "Skill B";
  if (assetId === "skill-a") {
    name = "Skill A";
  }
  return {
    kind: "skill", assetId, name, description: `${name} desc`,
    fileCount: 2, totalBytes: 512,
    checks: [{ id: "manifest", title: "Manifest", status: "pass", message: "OK" }],
    blocked: false, blockingReasons: [], topicTag: "prompthub-skill",
    submissionJsonPreview: "{}",
    prefilledSubmissionUrl: "https://github.com/legeling/PromptHub/issues/new",
    submissionGuideUrl: "https://github.com/legeling/PromptHub",
  };
}

describe("Community share P1 races, Rule targets, and P2 fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCommunityShareStore.getState().reset();
    useRulesStore.setState({
      availableFiles: [createRuleFile("claude-global", true), createRuleFile("codex-global", false)],
      hasLoadedFiles: true,
    });
  });

  it("P1-1: lets first-time Rule import pick a ruleTargetId and prevents save-as-new overwrite", async () => {
    const importShare = vi.fn().mockResolvedValue({
      kind: "rule", shareId: "shr_rule_01a", assetId: "codex-global", version: 1, mode: "create", savedMediaFiles: [],
    });
    installWindowMocks({
      api: {
        communityShare: {
          fetchSharePreview: vi
            .fn()
            .mockResolvedValueOnce(createRuleRemotePreview("shr_rule_01a"))
            .mockResolvedValueOnce(createRuleRemotePreview("shr_rule_01a", "claude-global")),
          importShare,
        },
      },
    });

    const event: CommunityShareDeepLinkEvent = {
      type: "share:open", kind: "rule", shareId: "shr_rule_01a", rawUrl: "prompthub://share/rule/shr_rule_01a",
    };
    const view = await renderWithI18n(
      <ToastProvider><CommunityShareImportDialog event={event} onClose={vi.fn()} /></ToastProvider>,
      { language: "en" },
    );

    fireEvent.change(await screen.findByTestId("community-share-import-rule-target"), { target: { value: "codex-global" } });
    fireEvent.click(screen.getByTestId("community-share-import-confirm"));
    await waitFor(() => {
      expect(importShare).toHaveBeenCalledWith(expect.objectContaining({ mode: "create", ruleTargetId: "codex-global" }));
    });

    view.rerender(
      <ToastProvider><CommunityShareImportDialog event={event} sessionId={2} onClose={vi.fn()} /></ToastProvider>,
    );
    const saveNewBtn = await screen.findByTestId("community-share-import-save-new");
    expect(screen.getByTestId("community-share-import-rule-target")).not.toHaveTextContent("Claude Code");
    fireEvent.click(saveNewBtn);
    await waitFor(() => {
      expect(importShare).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "save-as-new", ruleTargetId: undefined }),
      );
    });
  });

  it("P1-2: isolates in-place asset switches from stale unpublish close and prioritizes rescan error", async () => {
    const unpublishDeferred = createDeferred<void>();
    const onClose = vi.fn();
    const recordA: CommunityShareLocalRecord = {
      shareId: "shr_prompt_aa", kind: "prompt", assetId: "prompt-a", version: 1, visibility: "public",
      title: "Prompt A", author: "Alice", license: "MIT",
      shareUrl: "https://share.prompthub.cc/s/prompt/shr_prompt_aa",
      deepLinkUrl: "prompthub://share/prompt/shr_prompt_aa",
      contentDigest: "prompt-a-digest", createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    };
    installWindowMocks({
      api: {
        communityShare: {
          prepareShare: vi
            .fn()
            .mockResolvedValueOnce(createPromptPreview("prompt-a", "Prompt A", recordA))
            .mockResolvedValueOnce(createPromptPreview("prompt-b", "Prompt B"))
            .mockRejectedValueOnce(new Error("Rescan network error")),
          unpublishShare: vi.fn().mockReturnValue(unpublishDeferred.promise),
        },
      },
    });

    const view = await renderWithI18n(
      <ToastProvider>
        <CommunityShareModal isOpen kind="prompt" assetId="prompt-a" onClose={onClose} />
      </ToastProvider>,
      { language: "en" },
    );
    expect(await screen.findByTestId("community-share-managed-pane")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("community-share-unpublish-button"));
    const confirmBtns = await screen.findAllByRole("button", { name: /Remove from store/i });
    fireEvent.click(confirmBtns[confirmBtns.length - 1]);

    view.rerender(
      <ToastProvider>
        <CommunityShareModal isOpen kind="prompt" assetId="prompt-b" onClose={onClose} />
      </ToastProvider>,
    );
    expect(await screen.findByDisplayValue("Prompt B")).toBeInTheDocument();
    await act(async () => {
      unpublishDeferred.resolve(undefined);
      await unpublishDeferred.promise;
    });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: /Advanced options & content to send/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Scan again/i }));
    expect(await screen.findByTestId("community-share-scan-error")).toBeInTheDocument();
    expect(screen.getByTestId("community-share-publish-button")).toBeDisabled();
  });

  it("P1-3: ignores late import completion from link A when deep link B arrives", async () => {
    const importADeferred = createDeferred<ImportCommunityShareResult>();
    let emit: ((event: CommunityShareDeepLinkEvent) => void) | null = null;
    installWindowMocks({
      api: {
        communityShare: {
          fetchSharePreview: vi.fn(async (_kind, shareId) => createRuleRemotePreview(shareId)),
          importShare: vi.fn().mockReturnValue(importADeferred.promise),
          onShareDeepLink: vi.fn((cb) => {
            emit = cb;
            return () => { emit = null; };
          }),
        },
      },
    });

    await renderWithI18n(
      <ToastProvider>
        <DesktopAppCommandBridge currentPage="home" onNavigate={vi.fn()} onOpenUpdater={vi.fn()} />
      </ToastProvider>,
      { language: "en" },
    );
    act(() => {
      emit?.({ type: "share:open", kind: "rule", shareId: "shr_link_a01", rawUrl: "prompthub://share/rule/shr_link_a01" });
    });
    fireEvent.click(await screen.findByTestId("community-share-import-confirm"));

    act(() => {
      emit?.({ type: "share:open", kind: "rule", shareId: "shr_link_b02", rawUrl: "prompthub://share/rule/shr_link_b02" });
    });
    expect(await screen.findByTestId("community-share-import-confirm")).toBeInTheDocument();

    await act(async () => {
      importADeferred.resolve({
        kind: "rule", shareId: "shr_link_a01", assetId: "codex-global", version: 1, mode: "create", savedMediaFiles: [],
      });
      await importADeferred.promise;
    });
    expect(screen.getByTestId("community-share-import-dialog")).toBeInTheDocument();
  });

  it("P2-1 & P2-4: resets wizard on asset switch and renders official community skill catalog", async () => {
    installWindowMocks({
      api: {
        communityShare: {
          inspectPackageForShare: vi.fn(async ({ assetId }) => createInspection(assetId)),
          exportSubmissionBundle: vi.fn().mockResolvedValue({ zipPath: "/tmp/skill-a.zip", fileCount: 2 }),
        },
      },
    });

    const wizard = await renderWithI18n(
      <ToastProvider>
        <CommunityPackageShareWizard isOpen kind="skill" assetId="skill-a" onClose={vi.fn()} />
      </ToastProvider>,
      { language: "en" },
    );
    fireEvent.click(await screen.findByTestId("community-package-export-zip"));
    expect(await screen.findByTestId("community-package-export-result")).toBeInTheDocument();

    wizard.rerender(
      <ToastProvider>
        <CommunityPackageShareWizard isOpen kind="skill" assetId="skill-b" onClose={vi.fn()} />
      </ToastProvider>,
    );
    expect(await screen.findByTestId("community-package-local-card")).toBeInTheDocument();
    expect(screen.queryByTestId("community-package-export-result")).not.toBeInTheDocument();
    wizard.unmount();

    useSkillStore.setState({
      selectedStoreSourceId: "official",
      danglingSkillIds: new Set<string>(),
      remoteStoreEntries: {
        official: {
          loadedAt: Date.now(),
          error: null,
          skills: [{
            slug: "community-release-helper", name: "Community Release Helper",
            description: "Generates changelogs", version: "1.0.0", author: "community",
            category: "development", tags: ["git"], downloads: 12,
            sourceUrl: "https://github.com/acme/release-helper",
          } as never],
        },
      },
    });

    await renderWithI18n(<ToastProvider><SkillStore /></ToastProvider>, { language: "en" });
    expect(await screen.findByText("Community Release Helper")).toBeInTheDocument();
    expect(screen.queryByTestId("skill-community-store-empty")).not.toBeInTheDocument();
  });
});
