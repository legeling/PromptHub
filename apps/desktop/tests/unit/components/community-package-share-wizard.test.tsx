import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PackageShareInspectionResult } from "@prompthub/shared/types";

import { CommunityPackageShareWizard } from "../../../src/renderer/components/community-share/CommunityPackageShareWizard";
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
    unpublishShare: vi.fn(),
    inspectPackageForShare: vi.fn().mockResolvedValue(createInspection()),
    exportSubmissionBundle: vi.fn().mockResolvedValue({
      zipPath: "/Users/alice/Downloads/commit-helper-submission.zip",
      fileCount: 3,
    }),
    fetchSharePreview: vi.fn(),
    importShare: vi.fn(),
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
  });

  it("shows one-click install link copy for GitHub-sourced package and hides curated submit inside a collapsed link", async () => {
    installWizardApi({
      inspectPackageForShare: vi.fn().mockResolvedValue(createInspection()),
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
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
    // No 2-step wizard, no GitHub Topic, no submission-meta.json box
    expect(screen.queryByText("prompthub-skill")).not.toBeInTheDocument();
    expect(screen.queryByText('{"slug":"commit-helper"}')).not.toBeInTheDocument();
    expect(
      screen.getByDisplayValue("https://github.com/acme/commit-helper"),
    ).toBeVisible();

    fireEvent.click(screen.getByTestId("community-package-copy-link"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        "https://github.com/acme/commit-helper",
      );
    });

    const curatedLink = screen.getByTestId("community-package-curated-link");
    expect(curatedLink).not.toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: /Want to submit to Community Curated/i }),
    );
    expect(curatedLink).toBeVisible();
    expect(curatedLink).toHaveAttribute(
      "href",
      "https://github.com/legeling/PromptHub/issues/new?title=Submit+skill",
    );
    expect(curatedLink).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("blocks on safety failure, rescans, exports shareable ZIP directly for local packages, and opens folder", async () => {
    const inspectPackageForShare = vi
      .fn()
      .mockResolvedValueOnce(
        createInspection({
          github: undefined,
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
      .mockResolvedValueOnce(createInspection({ github: undefined }));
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
      screen.queryByTestId("community-package-export-zip"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Scan again/i }));
    const exportBtn = await screen.findByTestId("community-package-export-zip");
    expect(
      screen.getByTestId("community-package-local-card"),
    ).toBeVisible();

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
});
