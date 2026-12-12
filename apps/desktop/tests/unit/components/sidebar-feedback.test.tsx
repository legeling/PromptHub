import fs from "node:fs";
import path from "node:path";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { useTranslation } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarRail } from "../../../src/renderer/components/layout/SidebarRail";
import { AboutSettings } from "../../../src/renderer/components/settings/AboutSettings";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import {
  buildGitHubIssueUrl,
  formatFeedbackEnvironment,
  formatFeedbackPrefillPreview,
  loadFeedbackEnvironment,
  normalizeFeedbackArch,
  normalizeFeedbackPlatform,
  PROMPTHUB_DISCORD_URL,
  PROMPTHUB_QQ_GROUP_NUMBER,
  sanitizeFeedbackVersion,
} from "../../../src/renderer/utils/feedback-links";
import * as clipboardModule from "../../../src/renderer/utils/clipboard";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const REPO_ROOT = path.resolve(process.cwd(), "../..");

describe("feedback-links URL builder and privacy sanitization", () => {
  it("builds GitHub Bug and Feature URLs with prefilled version and environment", () => {
    const bugUrl = new URL(
      buildGitHubIssueUrl("bug", {
        version: "v0.6.9",
        platform: "darwin",
        arch: "arm64",
        isWeb: false,
      }),
    );
    expect(`${bugUrl.origin}${bugUrl.pathname}`).toBe(
      "https://github.com/legeling/PromptHub/issues/new",
    );
    expect(bugUrl.searchParams.get("template")).toBe("bug-report.yml");
    expect(bugUrl.searchParams.get("version")).toBe("0.6.9");
    expect(bugUrl.searchParams.get("environment")).toBe(
      "macOS (arm64) · Desktop",
    );

    const featureUrl = new URL(
      buildGitHubIssueUrl("feature", {
        version: "0.7.0-beta.1",
        platform: "win32",
        arch: "x64",
        isWeb: true,
      }),
    );
    expect(featureUrl.searchParams.get("template")).toBe("feature-request.yml");
    expect(featureUrl.searchParams.get("version")).toBe("0.7.0-beta.1");
    expect(featureUrl.searchParams.get("environment")).toBe(
      "Windows (x64) · Web",
    );
  });

  it("degrades gracefully when version, platform, or arch are missing", () => {
    const missingAll = new URL(buildGitHubIssueUrl("bug", {}));
    expect(missingAll.searchParams.get("template")).toBe("bug-report.yml");
    expect(missingAll.searchParams.has("version")).toBe(false);
    expect(missingAll.searchParams.get("environment")).toBe("Desktop");

    const osOnly = new URL(
      buildGitHubIssueUrl("feature", {
        platform: "linux",
        arch: null,
        version: "",
        isWeb: false,
      }),
    );
    expect(osOnly.searchParams.has("version")).toBe(false);
    expect(osOnly.searchParams.get("environment")).toBe("Linux · Desktop");
    expect(formatFeedbackPrefillPreview({ platform: "linux" })).toBe(
      "Linux · Desktop",
    );
  });

  it("rejects file paths, usernames, and unsafe characters to prevent private data leaks", () => {
    expect(sanitizeFeedbackVersion("/Users/alice/PromptHub")).toBe("");
    expect(sanitizeFeedbackVersion("0.6.9 /Users/alice")).toBe("");
    expect(sanitizeFeedbackVersion("C:\\Users\\alice\\app")).toBe("");
    expect(normalizeFeedbackPlatform("/Users/alice/secret")).toBe("");
    expect(normalizeFeedbackArch("/home/alice/bin")).toBe("");
    expect(normalizeFeedbackArch("x86", "64")).toBe("x64");
    expect(
      formatFeedbackEnvironment({
        platform: "/Users/alice/home",
        arch: "secret-token",
        isWeb: false,
      }),
    ).toBe("Desktop");

    const sanitizedUrl = buildGitHubIssueUrl("bug", {
      version: "0.6.9 /Users/alice",
      platform: "/Users/alice/custom",
      arch: "/home/alice",
      isWeb: false,
    });
    expect(sanitizedUrl).not.toContain("alice");
    expect(sanitizedUrl).not.toContain("Users");
    expect(sanitizedUrl).not.toContain("home");
    expect(new URL(sanitizedUrl).searchParams.has("version")).toBe(false);
    expect(new URL(sanitizedUrl).searchParams.get("environment")).toBe(
      "Desktop",
    );
  });

  it("omits non-semver version strings from prefilled issue URLs and previews", () => {
    const invalidVersions = [
      "example_qa",
      "alice_dev",
      "0.6",
      "0.6.9.1",
      "0.6.9-",
      "0.6.9-beta..1",
      "0.6.9+alice",
      "v1.0-beta",
    ];
    for (const candidate of invalidVersions) {
      expect(sanitizeFeedbackVersion(candidate)).toBe("");
      const issueUrl = new URL(
        buildGitHubIssueUrl("bug", {
          version: candidate,
          platform: "darwin",
          arch: "arm64",
          isWeb: false,
        }),
      );
      expect(issueUrl.searchParams.has("version")).toBe(false);
      expect(issueUrl.searchParams.get("environment")).toBe(
        "macOS (arm64) · Desktop",
      );
      expect(
        formatFeedbackPrefillPreview({
          version: candidate,
          platform: "darwin",
          arch: "arm64",
          isWeb: false,
        }),
      ).toBe("macOS (arm64) · Desktop");
    }

    expect(sanitizeFeedbackVersion("0.6.9")).toBe("0.6.9");
    expect(sanitizeFeedbackVersion("v0.7.0-beta.1")).toBe("0.7.0-beta.1");
    expect(sanitizeFeedbackVersion("1.2.3-rc.1")).toBe("1.2.3-rc.1");
  });

  it("loads desktop environment from existing updater IPC and degrades safely on rejection", async () => {
    installWindowMocks({
      electron: {
        updater: {
          getVersion: vi.fn().mockResolvedValue("0.6.9"),
          getPlatform: vi.fn().mockResolvedValue("darwin"),
        },
      },
    });
    const resolved = await loadFeedbackEnvironment(false);
    expect(resolved.version).toBe("0.6.9");
    expect(resolved.platform).toBe("macOS");
    expect(resolved.isWeb).toBe(false);

    installWindowMocks({
      electron: {
        updater: {
          getVersion: vi.fn().mockRejectedValue(new Error("ipc failed")),
          getPlatform: vi.fn().mockRejectedValue(new Error("ipc failed")),
        },
      },
    });
    const fallback = await loadFeedbackEnvironment(false);
    expect(fallback.version).toBe("");
    expect(fallback.isWeb).toBe(false);
  });
});

describe("GitHub issue templates contract", () => {
  it("enables blank issues and keeps minimal bilingual forms matching prefill field ids", () => {
    const templateDir = path.join(REPO_ROOT, ".github/ISSUE_TEMPLATE");
    const configYml = fs.readFileSync(
      path.join(templateDir, "config.yml"),
      "utf8",
    );
    const bugYml = fs.readFileSync(
      path.join(templateDir, "bug-report.yml"),
      "utf8",
    );
    const featureYml = fs.readFileSync(
      path.join(templateDir, "feature-request.yml"),
      "utf8",
    );

    expect(configYml).toContain("blank_issues_enabled: true");
    expect(configYml).toContain("https://github.com/legeling/PromptHub#readme");
    expect(configYml).toContain("mailto:legeling567@gmail.com");

    for (const templateContent of [bugYml, featureYml]) {
      expect(templateContent).toContain("id: version");
      expect(templateContent).toContain('label: "Version"');
      expect(templateContent).toContain("id: environment");
      expect(templateContent).not.toContain("Target version");
      const requiredMatches = templateContent.match(/required:\s*true/g) ?? [];
      expect(requiredMatches.length).toBeLessThanOrEqual(2);
      expect(requiredMatches.length).toBeGreaterThanOrEqual(1);
    }
  });
});

function SidebarRailHarness() {
  const { t } = useTranslation();
  return (
    <SidebarRail
      controller={{
        railNavItems: [],
        confirmLeaveDirtySkillEditor: vi.fn().mockResolvedValue(true),
        onNavigate: vi.fn(),
        t,
        currentPage: "home",
        railWidthClass: "w-16",
        layout: "rail",
        isCollapsed: false,
        webRuntime: false,
        isMac: true,
        isFullscreen: false,
      }}
    />
  );
}

describe("SidebarRail feedback popover and AboutSettings integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete (window as Window & { __PROMPTHUB_WEB__?: boolean })
      .__PROMPTHUB_WEB__;
    installWindowMocks({
      electron: {
        updater: {
          getVersion: vi.fn().mockResolvedValue("0.6.9"),
          getPlatform: vi.fn().mockResolvedValue("darwin"),
        },
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (window as Window & { __PROMPTHUB_WEB__?: boolean })
      .__PROMPTHUB_WEB__;
  });

  it("renders bottom-left feedback button, opens prefilled popover, copies QQ group, and closes on Escape", async () => {
    const copySpy = vi
      .spyOn(clipboardModule, "copyTextToClipboard")
      .mockResolvedValue(undefined);

    await renderWithI18n(
      <ToastProvider>
        <SidebarRailHarness />
      </ToastProvider>,
      { language: "zh" },
    );

    const trigger = screen.getByTestId("sidebar-feedback-trigger");
    expect(trigger).toHaveAttribute("aria-label", "反馈 / 提建议");
    expect(trigger).toHaveAttribute("title", "反馈 / 提建议");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);

    const popover = await screen.findByTestId("sidebar-feedback-popover");
    expect(popover).toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    await waitFor(() => {
      const bugHref = screen
        .getByTestId("sidebar-feedback-bug-link")
        .getAttribute("href");
      expect(bugHref).toContain("template=bug-report.yml");
      expect(bugHref).toContain("version=0.6.9");
      expect(bugHref).toContain("environment=macOS");
    });

    const featureLink = screen.getByTestId("sidebar-feedback-feature-link");
    expect(featureLink.getAttribute("href")).toContain(
      "template=feature-request.yml",
    );
    expect(featureLink.getAttribute("href")).toContain("version=0.6.9");
    expect(featureLink).toHaveAttribute("rel", "noopener noreferrer");

    const discordLink = screen.getByTestId("sidebar-feedback-discord-link");
    expect(discordLink).toHaveAttribute("href", PROMPTHUB_DISCORD_URL);
    expect(discordLink).toHaveAttribute("rel", "noopener noreferrer");

    const envHint = screen.getByTestId("sidebar-feedback-env-hint");
    expect(envHint).toHaveTextContent("v0.6.9");
    expect(envHint.className).toContain("break-words");
    expect(envHint.className).not.toContain("truncate");

    const qqNumber = screen.getByTestId("sidebar-feedback-qq-number");
    expect(qqNumber).toHaveTextContent(PROMPTHUB_QQ_GROUP_NUMBER);
    expect(qqNumber.className).not.toContain("truncate");

    const railNav = screen.getByTestId("sidebar-rail-nav");
    expect(railNav.className).toContain("min-h-0");
    expect(railNav.className).toContain("overflow-y-auto");
    expect(railNav.className).toContain("overflow-x-hidden");
    expect(screen.getByTestId("sidebar-rail-footer").className).toContain(
      "shrink-0",
    );

    fireEvent.click(screen.getByTestId("sidebar-feedback-copy-qq"));
    await waitFor(() => {
      expect(copySpy).toHaveBeenCalledWith(PROMPTHUB_QQ_GROUP_NUMBER);
    });
    expect(
      await screen.findByText(`已复制 QQ 群号 ${PROMPTHUB_QQ_GROUP_NUMBER}`),
    ).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByTestId("sidebar-feedback-popover"),
      ).not.toBeInTheDocument();
    });
  });

  it("reuses prefilled GitHub issue URL in AboutSettings", async () => {
    await renderWithI18n(
      <ToastProvider>
        <AboutSettings />
      </ToastProvider>,
      { language: "en" },
    );

    await waitFor(() => {
      const issueLink = screen.getByRole("link", { name: "Issue" });
      const href = issueLink.getAttribute("href") ?? "";
      expect(href).toContain("template=bug-report.yml");
      expect(href).toContain("version=0.6.9");
      expect(href).toContain("environment=macOS");
    });
  });
});
