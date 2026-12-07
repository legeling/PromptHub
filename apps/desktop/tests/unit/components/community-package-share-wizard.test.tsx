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
    onShareDeepLink: vi.fn().mockReturnValue(() => undefined),
    ...overrides,
  };
  return { openPath };
}

describe("CommunityPackageShareWizard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("blocks Step 1 when safety check fails and advances to Step 2 after rescan passes", async () => {
    const inspectPackageForShare = vi
      .fn()
      .mockResolvedValueOnce(
        createInspection({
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
      .mockResolvedValueOnce(createInspection());
    const { openPath } = installWizardApi({ inspectPackageForShare });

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

    const nextButton = await screen.findByTestId("community-package-next-step");
    await waitFor(() => {
      expect(nextButton).toBeDisabled();
    });
    expect(screen.getByText("Hardcoded secret token")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Scan again/i }));
    await waitFor(() => {
      expect(nextButton).not.toBeDisabled();
    });

    fireEvent.click(nextButton);
    expect(
      await screen.findByTestId("community-package-step2"),
    ).toBeInTheDocument();
    expect(screen.getByText("prompthub-skill")).toBeInTheDocument();

    const submissionLink = screen.getByRole("link", {
      name: /Open pre-filled submission/i,
    });
    expect(submissionLink).toHaveAttribute(
      "href",
      "https://github.com/legeling/PromptHub/issues/new?title=Submit+skill",
    );
    expect(submissionLink).toHaveAttribute("rel", "noopener noreferrer");

    fireEvent.click(screen.getByRole("tab", { name: /Local Package/i }));
    fireEvent.click(screen.getByTestId("community-package-export-zip"));

    const exportResult = await screen.findByTestId(
      "community-package-export-result",
    );
    expect(exportResult).toHaveTextContent("commit-helper-submission.zip (3)");
    expect(exportResult).not.toHaveTextContent("/Users/alice/");

    fireEvent.click(screen.getByRole("button", { name: /Show in folder/i }));
    expect(openPath).toHaveBeenCalledWith(
      "/Users/alice/Downloads/commit-helper-submission.zip",
    );
  });
});
