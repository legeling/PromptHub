import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CommunityShareLocalRecord,
  PackageShareInspectionResult,
} from "@prompthub/shared/types";

import { CommunityPackageShareWizard } from "../../../src/renderer/components/community-share/CommunityPackageShareWizard";
import { useCommunityShareStore } from "../../../src/renderer/components/community-share/useCommunityShareState";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function createInspection(
  overrides: Partial<PackageShareInspectionResult> = {},
): PackageShareInspectionResult {
  return {
    kind: "skill",
    assetId: "skill-commit",
    name: "Commit Helper",
    description: "Helps write structured commits",
    fileCount: 3,
    totalBytes: 2048,
    checks: [
      {
        id: "manifest",
        title: "Manifest valid",
        status: "pass",
        message: "SKILL.md frontmatter is valid",
      },
    ],
    blocked: false,
    blockingReasons: [],
    topicTag: "prompthub-skill",
    serviceConfigured: true,
    github: {
      repoUrl: "https://github.com/acme/commit-helper",
      owner: "acme",
      repo: "commit-helper",
      settingsUrl: "https://github.com/acme/commit-helper/settings",
    },
    submissionJsonPreview: '{"slug":"commit-helper"}',
    prefilledSubmissionUrl:
      "https://github.com/legeling/PromptHub/issues/new?title=Submit+skill",
    submissionGuideUrl: "https://github.com/legeling/PromptHub",
    ...overrides,
  };
}

function createPublishedRecord(
  overrides: Partial<CommunityShareLocalRecord> = {},
): CommunityShareLocalRecord {
  return {
    shareId: "ab23cd45ef67",
    kind: "skill",
    assetId: "skill-commit",
    version: 1,
    visibility: "public",
    title: "Commit Helper",
    author: "alice",
    license: "MIT",
    shareUrl: "https://market.example.com/s/skill/ab23cd45ef67",
    deepLinkUrl: "prompthub://share/skill/ab23cd45ef67",
    contentDigest: "digest-1",
    packageSourceMode: "github",
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-14T00:00:00.000Z",
    ...overrides,
  };
}

function installWizardApi(
  overrides: Partial<Window["api"]["communityShare"]> = {},
): { openPath: ReturnType<typeof vi.fn> } {
  const openPath = vi.fn().mockResolvedValue("");
  installWindowMocks();
  window.electron = {
    ...window.electron,
    openPath,
  };
  window.api.communityShare = {
    listLocalRecords: vi.fn().mockResolvedValue([]),
    prepareShare: vi.fn(),
    publishShare: vi.fn(),
    updateShare: vi.fn(),
    publishPackageShare: vi.fn().mockResolvedValue({
      record: createPublishedRecord(),
      shareUrl: "https://market.example.com/s/skill/ab23cd45ef67",
      deepLinkUrl: "prompthub://share/skill/ab23cd45ef67",
      version: 1,
      redactions: [],
    }),
    updatePackageShare: vi.fn().mockResolvedValue({
      record: createPublishedRecord({ version: 2 }),
      shareUrl: "https://market.example.com/s/skill/ab23cd45ef67",
      deepLinkUrl: "prompthub://share/skill/ab23cd45ef67",
      version: 2,
      redactions: [],
    }),
    unpublishShare: vi.fn().mockResolvedValue(undefined),
    inspectPackageForShare: vi.fn().mockResolvedValue(createInspection()),
    exportSubmissionBundle: vi.fn().mockResolvedValue({
      zipPath: "/Users/alice/Downloads/commit-helper-submission.zip",
      fileCount: 3,
    }),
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
  return { openPath };
}

describe("CommunityPackageShareWizard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCommunityShareStore.getState().reset();
  });

  it("publishes GitHub-sourced Skill to Community Store, transitions to managed state, refreshes catalog, and supports update & unpublish", async () => {
    const publishPackageShare = vi.fn().mockResolvedValue({
      record: createPublishedRecord(),
      shareUrl: "https://market.example.com/s/skill/ab23cd45ef67",
      deepLinkUrl: "prompthub://share/skill/ab23cd45ef67",
      version: 1,
      redactions: [],
    });
    const updatePackageShare = vi.fn().mockResolvedValue({
      record: createPublishedRecord({ version: 2 }),
      shareUrl: "https://market.example.com/s/skill/ab23cd45ef67",
      deepLinkUrl: "prompthub://share/skill/ab23cd45ef67",
      version: 2,
      redactions: [],
    });
    const unpublishShare = vi.fn().mockResolvedValue(undefined);
    installWizardApi({
      publishPackageShare,
      updatePackageShare,
      unpublishShare,
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityPackageShareWizard
          isOpen
          kind="skill"
          assetId="skill-commit"
          assetTitle="Commit Helper"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(
      await screen.findByTestId("community-package-github-card"),
    ).toBeVisible();
    const publishBtn = screen.getByTestId("community-package-publish-button");
    expect(publishBtn).toHaveTextContent(/Publish to Community Store/i);

    fireEvent.click(publishBtn);

    await waitFor(() => {
      expect(publishPackageShare).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "skill",
          assetId: "skill-commit",
          sourceMode: "github",
          visibility: "public",
          license: "MIT",
        }),
      );
    });

    expect(
      await screen.findByTestId("community-package-managed-pane"),
    ).toBeVisible();
    expect(
      useCommunityShareStore.getState().catalogRevisionByKind.skill,
    ).toBe(1);

    // Update
    fireEvent.click(screen.getByTestId("community-package-update-button"));
    await waitFor(() => {
      expect(updatePackageShare).toHaveBeenCalledWith(
        expect.objectContaining({ shareId: "ab23cd45ef67" }),
      );
    });
    expect(
      useCommunityShareStore.getState().catalogRevisionByKind.skill,
    ).toBe(2);

    // Unpublish with confirmation dialog
    fireEvent.click(screen.getByTestId("community-package-unpublish-button"));
    const confirmButtons = await screen.findAllByRole("button", {
      name: /Remove from Store|Stop sharing/i,
    });
    fireEvent.click(confirmButtons[confirmButtons.length - 1]);
    await waitFor(() => {
      expect(unpublishShare).toHaveBeenCalledWith("ab23cd45ef67");
    });
    expect(
      useCommunityShareStore.getState().catalogRevisionByKind.skill,
    ).toBe(3);
  });

  it("blocks on safety failure, rescans, and falls back gracefully to local ZIP export when offline/unconfigured", async () => {
    const inspectPackageForShare = vi
      .fn()
      .mockResolvedValueOnce(
        createInspection({
          github: undefined,
          serviceConfigured: false,
          blocked: true,
          blockingReasons: ["Hardcoded secret token"],
          checks: [
            {
              id: "secret-scan",
              title: "Secret scan",
              status: "error",
              message: "Hardcoded secret token",
              suggestion: "Remove sk-****1234 before sharing",
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        createInspection({ github: undefined, serviceConfigured: false }),
      );
    const { openPath } = installWizardApi({ inspectPackageForShare });

    await renderWithI18n(
      <ToastProvider>
        <CommunityPackageShareWizard
          isOpen
          kind="plugin"
          assetId="plugin-local"
          assetTitle="Local Plugin"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(
      await screen.findByTestId("community-package-blocked"),
    ).toBeVisible();
    expect(screen.getByText(/Hardcoded secret token/)).toBeVisible();
    expect(
      screen.queryByTestId("community-package-publish-button"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Scan again/i }));
    expect(
      await screen.findByTestId("community-package-offline-notice"),
    ).toBeVisible();

    const exportBtn = screen.getByTestId("community-package-export-zip");
    fireEvent.click(exportBtn);

    const exportResult = await screen.findByTestId(
      "community-package-export-result",
    );
    expect(exportResult).toHaveTextContent("commit-helper-submission.zip");
    expect(exportResult).toHaveTextContent("3 files packaged");
    expect(exportResult).not.toHaveTextContent("/Users/alice/");

    fireEvent.click(screen.getByTestId("community-package-open-folder"));
    expect(openPath).toHaveBeenCalledWith(
      "/Users/alice/Downloads/commit-helper-submission.zip",
    );
  });

  it("strips URL-containing default descriptions on prefill and shows localized validation errors for URLs", async () => {
    const publishPackageShare = vi.fn().mockResolvedValue({
      record: createPublishedRecord(),
      shareUrl: "https://market.example.com/s/skill/ab23cd45ef67",
      deepLinkUrl: "prompthub://share/skill/ab23cd45ef67",
      version: 1,
      redactions: [],
    });
    installWizardApi({
      inspectPackageForShare: vi.fn().mockResolvedValue(
        createInspection({
          description: "Installed from https://github.com/acme/commit-helper",
        }),
      ),
      publishPackageShare,
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityPackageShareWizard
          isOpen
          kind="skill"
          assetId="skill-commit"
          assetTitle="Commit Helper"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      await screen.findByTestId("community-package-github-card"),
    ).toBeVisible();
    const descField = screen.getByRole("textbox", {
      name: /一句话简介/i,
    }) as HTMLTextAreaElement;
    expect(descField.value).toBe("");

    // Typing a URL in description is blocked client-side with a localized Chinese hint
    fireEvent.change(descField, {
      target: { value: "详见 https://example.com/ad" },
    });
    fireEvent.click(screen.getByTestId("community-package-publish-button"));
    expect(publishPackageShare).not.toHaveBeenCalled();
    expect(
      await screen.findByTestId("community-package-publish-error"),
    ).toHaveTextContent("简介不能包含网址或广告链接，请移除链接后再发布。");

    // Replacing with a clean description clears the error and publishes successfully
    fireEvent.change(descField, {
      target: { value: "帮助编写结构化提交记录" },
    });
    expect(
      screen.queryByTestId("community-package-publish-error"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("community-package-publish-button"));
    await waitFor(() => {
      expect(publishPackageShare).toHaveBeenCalledWith(
        expect.objectContaining({
          description: "帮助编写结构化提交记录",
        }),
      );
    });
  });

  it("localizes server-side URL rejection errors instead of surfacing raw English messages", async () => {
    const publishPackageShare = vi
      .fn()
      .mockRejectedValue(
        new Error(
          "Share submission rejected by security validation: description must not contain URLs or advertising links",
        ),
      );
    installWizardApi({
      inspectPackageForShare: vi.fn().mockResolvedValue(
        createInspection({
          description: "Clean summary",
        }),
      ),
      publishPackageShare,
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityPackageShareWizard
          isOpen
          kind="skill"
          assetId="skill-commit"
          assetTitle="Commit Helper"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      await screen.findByTestId("community-package-github-card"),
    ).toBeVisible();
    fireEvent.click(screen.getByTestId("community-package-publish-button"));

    expect(
      await screen.findByTestId("community-package-publish-error"),
    ).toHaveTextContent("简介不能包含网址或广告链接，请移除链接后再发布。");
  });

  it("folds author, license, visibility, and offline actions by default, expands for edits, and supports Cmd/Ctrl+Enter quick publish only when ready", async () => {
    const publishPackageShare = vi.fn().mockResolvedValue({
      record: createPublishedRecord(),
      shareUrl: "https://market.example.com/s/skill/ab23cd45ef67",
      deepLinkUrl: "prompthub://share/skill/ab23cd45ef67",
      version: 1,
      redactions: [],
    });
    const updatePackageShare = vi.fn();
    installWizardApi({
      publishPackageShare,
      updatePackageShare,
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityPackageShareWizard
          isOpen
          kind="skill"
          assetId="skill-commit"
          assetTitle="Commit Helper"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      await screen.findByTestId("community-package-github-card"),
    ).toBeVisible();

    // 1. Author / License / Visibility and offline secondary actions are collapsed by default
    const moreSettingsToggle = screen.getByRole("button", {
      name: /更多设置/i,
    });
    expect(moreSettingsToggle).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByTestId("community-package-advanced-section"),
    ).not.toBeVisible();

    const secondaryToggle = screen.getByRole("button", {
      name: /离线导出与原仓库链接/i,
    });
    expect(secondaryToggle).toHaveAttribute("aria-expanded", "false");

    // 2. Expanding More Settings allows editing author, license, and visibility
    fireEvent.click(moreSettingsToggle);
    expect(moreSettingsToggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByTestId("community-package-advanced-section"),
    ).toBeVisible();

    fireEvent.change(screen.getByLabelText(/作者署名/i), {
      target: { value: "Bob" },
    });
    fireEvent.change(screen.getByLabelText(/开源协议/i), {
      target: { value: "Apache-2.0" },
    });
    fireEvent.change(screen.getByLabelText(/可见方式/i), {
      target: { value: "unlisted" },
    });

    // 3. Cmd+Enter triggers publish directly when ready
    fireEvent.keyDown(document, { key: "Enter", metaKey: true });

    await waitFor(() => {
      expect(publishPackageShare).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "skill",
          assetId: "skill-commit",
          title: "Commit Helper",
          author: "Bob",
          license: "Apache-2.0",
          visibility: "unlisted",
        }),
      );
    });

    // 4. After entering published managed state, Cmd/Ctrl+Enter must NOT re-trigger publish or update
    expect(
      await screen.findByTestId("community-package-managed-pane"),
    ).toBeVisible();
    fireEvent.keyDown(document, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(document, { key: "Enter", metaKey: true });
    expect(publishPackageShare).toHaveBeenCalledTimes(1);
    expect(updatePackageShare).not.toHaveBeenCalled();
  });

  it("ignores Ctrl+Enter shortcut when inspection is blocked or service is unconfigured", async () => {
    const publishPackageShare = vi.fn();
    const inspectPackageForShare = vi
      .fn()
      .mockResolvedValueOnce(
        createInspection({
          blocked: true,
          blockingReasons: ["Sensitive secret"],
        }),
      )
      .mockResolvedValueOnce(
        createInspection({
          blocked: false,
          serviceConfigured: false,
        }),
      );
    installWizardApi({
      inspectPackageForShare,
      publishPackageShare,
    });

    await renderWithI18n(
      <ToastProvider>
        <CommunityPackageShareWizard
          isOpen
          kind="plugin"
          assetId="plugin-local"
          assetTitle="Local Plugin"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "en" },
    );

    expect(
      await screen.findByTestId("community-package-blocked"),
    ).toBeVisible();
    fireEvent.keyDown(document, { key: "Enter", ctrlKey: true });
    expect(publishPackageShare).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Scan again/i }));
    expect(
      await screen.findByTestId("community-package-offline-notice"),
    ).toBeVisible();
    fireEvent.keyDown(document, { key: "Enter", metaKey: true });
    expect(publishPackageShare).not.toHaveBeenCalled();
  });
});
