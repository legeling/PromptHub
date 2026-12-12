import { act, fireEvent, screen } from "@testing-library/react";
import type { FormEvent } from "react";
import type { RuleFileDescriptor } from "@prompthub/shared/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RulesSidebarPanel } from "../../../src/renderer/components/layout/RulesSidebarPanel";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const showToastMock = vi.fn();

function hasHiddenSvgAncestor(element: Element): boolean {
  let current: Element | null = element;

  while (current) {
    if (current.getAttribute("aria-hidden") === "true") {
      return true;
    }
    current = current.parentElement;
  }

  return false;
}

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast: showToastMock }),
}));

describe("RulesSidebarPanel", () => {
  beforeEach(() => {
    showToastMock.mockReset();
    installWindowMocks({
      electron: {
        selectFolder: vi.fn().mockResolvedValue("/tmp/docs-site"),
      },
    });

    useSettingsStore.setState({
      skillPlatformOrder: ["claude", "codex"],
    } as Partial<ReturnType<typeof useSettingsStore.getState>>);

    useRulesStore.setState({
      files: [
        {
          id: "claude-global",
          platformId: "claude",
          platformName: "Claude Code",
          platformIcon: "claude",
          platformDescription: "Claude rules",
          name: "CLAUDE.md",
          description: "Claude global rule file",
          path: "/Users/test/.claude/CLAUDE.md",
          exists: true,
          group: "assistant",
        },
        {
          id: "project:docs-site",
          platformId: "workspace",
          platformName: "Docs Site",
          platformIcon: "FolderRoot",
          platformDescription: "Project rules",
          name: "AGENTS.md",
          description: "Project rule file",
          path: "/tmp/docs-site/AGENTS.md",
          exists: true,
          group: "workspace",
        },
      ],
      selectedRuleId: "claude-global",
      searchQuery: "",
      isLoading: false,
      loadFiles: vi.fn().mockResolvedValue(undefined),
      currentFile: null, draftContent: "", isSaving: false, isRewriting: false,
      prepareWorkspaceRefresh: vi.fn().mockResolvedValue({ isCurrent: () => true, commit: () => false }),
      selectRule: vi.fn(),
      addProjectRule: vi.fn().mockResolvedValue(undefined),
      removeProjectRule: vi.fn().mockResolvedValue(undefined),
    } as Partial<ReturnType<typeof useRulesStore.getState>>);
  });

  it("lists and selects each Claude rule and retains nested search results", async () => {
    const global = useRulesStore.getState().files[0];
    if (!global) throw new Error("Missing global rule fixture");
    const scoped: RuleFileDescriptor = {
      ...global,
      id: "custom:claude-rule:root",
      name: "coding.md",
      path: "/Users/test/.claude/rules/coding.md",
    };
    const nested: RuleFileDescriptor = {
      ...global,
      id: "custom:claude-rule:nested",
      name: "testing.md",
      path: "/Users/test/.claude/rules/team/testing.md",
    };
    useRulesStore.setState({ files: [global, scoped, nested] });
    await renderWithI18n(
      <RulesSidebarPanel currentPage="home" onNavigate={vi.fn()} />,
      { language: "en" },
    );

    expect(screen.getAllByRole("button", { name: /Claude Code/ })).toHaveLength(
      3,
    );
    for (const file of [global, scoped, nested]) {
      fireEvent.click(
        screen.getByRole("button", { name: `Claude Code ${file.name}` }),
      );
      expect(useRulesStore.getState().selectRule).toHaveBeenLastCalledWith(
        file.id,
      );
    }

    act(() => useRulesStore.setState({ searchQuery: "team/testing.md" }));
    expect(screen.getAllByRole("button", { name: /Claude Code/ })).toHaveLength(
      1,
    );
    expect(
      screen.getByRole("button", { name: "Claude Code testing.md" }),
    ).toBeVisible();
    act(() => useRulesStore.setState({ searchQuery: "missing-rule" }));
    expect(
      screen.queryByRole("button", { name: /Claude Code/ }),
    ).not.toBeInTheDocument();
    act(() => useRulesStore.setState({ searchQuery: "" }));
    expect(screen.getAllByRole("button", { name: /Claude Code/ })).toHaveLength(
      3,
    );
  });

  it("keeps rules sidebar actions non-submit with decorative icons hidden", async () => {
    const handleSubmit = vi.fn((event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
    });
    const onNavigate = vi.fn();

    await renderWithI18n(
      <form onSubmit={handleSubmit}>
        <RulesSidebarPanel currentPage="settings" onNavigate={onNavigate} />
      </form>,
      { language: "en" },
    );

    const globalRulesButton = screen.getByRole("button", {
      name: "Global Rules",
    });
    expect(globalRulesButton).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(globalRulesButton);

    expect(globalRulesButton).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByRole("button", {
        name: /Claude Code/i,
      }),
    ).not.toBeInTheDocument();

    fireEvent.click(globalRulesButton);

    expect(globalRulesButton).toHaveAttribute("aria-expanded", "true");

    const platformButton = screen.getByRole("button", {
      name: /Claude Code/i,
    });
    expect(platformButton).not.toHaveAccessibleName(/claude icon/i);

    const buttons = Array.from(document.body.querySelectorAll("button"));
    const implicitButtonMarkup = buttons
      .filter((button) => button.getAttribute("type") !== "button")
      .map((button) => button.outerHTML);
    const exposedIconMarkup = buttons
      .flatMap((button) => Array.from(button.querySelectorAll("svg")))
      .filter((icon) => !hasHiddenSvgAncestor(icon))
      .map((icon) => icon.outerHTML);

    expect(implicitButtonMarkup, implicitButtonMarkup.join("\n")).toHaveLength(
      0,
    );
    expect(exposedIconMarkup, exposedIconMarkup.join("\n")).toHaveLength(0);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      fireEvent.click(platformButton);
      fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    });

    expect(useRulesStore.getState().prepareWorkspaceRefresh).toHaveBeenCalledTimes(1);
    expect(useRulesStore.getState().selectRule).toHaveBeenCalledWith(
      "claude-global",
    );
    expect(useRulesStore.getState().removeProjectRule).toHaveBeenCalledWith(
      "docs-site",
    );
    expect(onNavigate).toHaveBeenCalledWith("home");
    expect(handleSubmit).not.toHaveBeenCalled();
  });

  it("renders multi-file user-level scoped rules with break-words and full path tooltips", async () => {
    const scopedFiles: RuleFileDescriptor[] = [
      {
        id: "custom:cursor-rule:frontend",
        platformId: "cursor",
        platformName: "Cursor",
        platformIcon: "cursor",
        platformDescription: "",
        name: "rules/frontend/react-hooks.mdc",
        description: "",
        path: "/Users/test/.cursor/rules/frontend/react-hooks.mdc",
        exists: true,
        group: "assistant",
      },
      {
        id: "custom:kilo-rule:api",
        platformId: "kilo",
        platformName: "Kilo Code",
        platformIcon: "kilo",
        platformDescription: "",
        name: "rules/api/error-handling.md",
        description: "",
        path: "/Users/test/.kilo/rules/api/error-handling.md",
        exists: true,
        group: "tooling",
      },
      {
        id: "custom:cline-rule:arch",
        platformId: "cline",
        platformName: "Cline",
        platformIcon: "cline",
        platformDescription: "",
        name: "data/settings/rules/architecture/clean-boundaries.md",
        description: "",
        path: "/Users/test/.cline/data/settings/rules/architecture/clean-boundaries.md",
        exists: true,
        group: "tooling",
      },
    ];

    useRulesStore.setState({ files: scopedFiles });
    await renderWithI18n(
      <RulesSidebarPanel currentPage="home" onNavigate={vi.fn()} />,
      { language: "en" },
    );

    const cursorSubtitle = screen.getByText("rules/frontend/react-hooks.mdc");
    const kiloSubtitle = screen.getByText("rules/api/error-handling.md");
    const clineSubtitle = screen.getByText(
      "data/settings/rules/architecture/clean-boundaries.md",
    );

    expect(cursorSubtitle.className).toContain("break-words");
    expect(cursorSubtitle).toHaveAttribute(
      "title",
      "/Users/test/.cursor/rules/frontend/react-hooks.mdc",
    );
    expect(kiloSubtitle).toHaveAttribute(
      "title",
      "/Users/test/.kilo/rules/api/error-handling.md",
    );
    expect(clineSubtitle).toHaveAttribute(
      "title",
      "/Users/test/.cline/data/settings/rules/architecture/clean-boundaries.md",
    );
  });

  it("shows Scan Project Rules entry on desktop and opens the lazy scan dialog", async () => {
    await renderWithI18n(
      <RulesSidebarPanel currentPage="home" onNavigate={vi.fn()} />,
      { language: "en" },
    );

    const scanEntryButton = screen.getByRole("button", {
      name: /Scan Project Rules/i,
    });
    expect(scanEntryButton).toBeVisible();

    fireEvent.click(scanEntryButton);

    expect(
      await screen.findByRole("dialog", {
        name: "Scan and import project rules",
      }),
    ).toBeVisible();
  });

  it("matches legacy project rules by rebranded platform names and historical aliases in sidebar search", async () => {
    const files: RuleFileDescriptor[] = [
      {
        id: "cursor-global",
        platformId: "cursor",
        platformName: "Grok Build (Cursor)",
        platformIcon: "Terminal",
        platformDescription: "User-level Grok Build (Cursor) rule",
        name: "prompthub.mdc",
        description: "User-level Grok Build (Cursor) rule",
        path: "/Users/test/.cursor/rules/prompthub.mdc",
        exists: true,
        group: "assistant",
      },
      {
        id: "windsurf-global",
        platformId: "windsurf",
        platformName: "Devin Desktop (Windsurf)",
        platformIcon: "Wind",
        platformDescription: "Global Devin Desktop (Windsurf) rules",
        name: "global_rules.md",
        description: "Global Devin Desktop (Windsurf) rules",
        path: "/Users/test/.codeium/windsurf/memories/global_rules.md",
        exists: true,
        group: "tooling",
      },
      {
        id: "project:legacy-cursor",
        platformId: "cursor",
        platformName: "prev / Cursor",
        platformIcon: "Terminal",
        platformDescription: "Project rules from /tmp/prev",
        name: ".cursor/rules/api.mdc",
        description: "Project rule imported from .cursor/rules/api.mdc (Cursor).",
        path: "/tmp/prev/.cursor/rules/api.mdc",
        projectRootPath: "/tmp/prev",
        exists: true,
        group: "workspace",
      },
      {
        id: "project:legacy-windsurf",
        platformId: "windsurf",
        platformName: "prev / Windsurf",
        platformIcon: "Wind",
        platformDescription: "Project rules from /tmp/prev",
        name: ".windsurf/rules/style.md",
        description:
          "Project rule imported from .windsurf/rules/style.md (Windsurf).",
        path: "/tmp/prev/.windsurf/rules/style.md",
        projectRootPath: "/tmp/prev",
        exists: true,
        group: "workspace",
      },
    ];

    useRulesStore.setState({ files, selectedRuleId: "cursor-global" });
    await renderWithI18n(
      <RulesSidebarPanel currentPage="home" onNavigate={vi.fn()} />,
      { language: "en" },
    );

    act(() => useRulesStore.setState({ searchQuery: "Grok Build" }));
    expect(screen.getByText("Grok Build (Cursor)")).toBeVisible();
    expect(screen.getByText("prev / Cursor")).toBeVisible();
    expect(
      screen.queryByText("Devin Desktop (Windsurf)"),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("prev / Windsurf")).not.toBeInTheDocument();

    act(() => useRulesStore.setState({ searchQuery: "Devin Desktop" }));
    expect(screen.getByText("Devin Desktop (Windsurf)")).toBeVisible();
    expect(screen.getByText("prev / Windsurf")).toBeVisible();
    expect(screen.queryByText("Grok Build (Cursor)")).not.toBeInTheDocument();
    expect(screen.queryByText("prev / Cursor")).not.toBeInTheDocument();

    act(() => useRulesStore.setState({ searchQuery: "Cursor" }));
    expect(screen.getByText("Grok Build (Cursor)")).toBeVisible();
    expect(screen.getByText("prev / Cursor")).toBeVisible();

    act(() => useRulesStore.setState({ searchQuery: "Windsurf" }));
    expect(screen.getByText("Devin Desktop (Windsurf)")).toBeVisible();
    expect(screen.getByText("prev / Windsurf")).toBeVisible();
  });
});
