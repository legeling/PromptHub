import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuleFileContent } from "@prompthub/shared/types";
import { RuleOverrideNoticeBanner } from "../../../src/renderer/components/rules/RuleOverrideNoticeBanner";
import { RulesManager } from "../../../src/renderer/components/rules/RulesManager";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

vi.mock(
  "../../../src/renderer/components/rules/RuleMarkdownWorkspace",
  () => ({
    RuleMarkdownWorkspace: ({ value }: { value: string }) => (
      <div data-testid="mock-rule-workspace">{value}</div>
    ),
  }),
);

vi.mock(
  "../../../src/renderer/components/community-share/useCommunityShareState",
  () => ({
    useCommunityShareRecord: () => ({
      record: null,
      status: "unshared",
    }),
  }),
);

const MOCK_OVERRIDE_PATH = "/mock/codex-home/AGENTS.override.md";
const MOCK_RULE_PATH = "/mock/codex-home/AGENTS.md";

function buildRuleContent(
  overrides: Partial<RuleFileContent> = {},
): RuleFileContent {
  return {
    id: "codex-global",
    platformId: "codex",
    platformName: "Codex",
    platformIcon: "codex",
    platformDescription: "Codex global instructions",
    name: "AGENTS.md",
    description: "Codex global instructions",
    path: MOCK_RULE_PATH,
    exists: true,
    group: "assistant",
    syncStatus: "synced",
    content: "# Base instructions",
    versions: [],
    ...overrides,
  };
}

describe("AGENTS.override.md rule override notice banner", () => {
  let openPathMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    openPathMock = vi.fn().mockResolvedValue({ success: true });
    installWindowMocks({
      electron: {
        openPath: openPathMock,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders nothing when override metadata is absent or incomplete", async () => {
    const view = await renderWithI18n(
      <RuleOverrideNoticeBanner ruleFileName="AGENTS.md" />,
      { language: "zh" },
    );
    expect(screen.queryByTestId("rule-override-notice")).not.toBeInTheDocument();
    view.unmount();

    await renderWithI18n(
      <RuleOverrideNoticeBanner
        ruleFileName="AGENTS.md"
        overriddenByFileName="AGENTS.override.md"
        overrideRulePath="   "
      />,
      { language: "zh" },
    );
    expect(screen.queryByTestId("rule-override-notice")).not.toBeInTheDocument();
  });

  it("renders override warning, opens override path via revealRuleFile, and surfaces failure", async () => {
    const onOpenError = vi.fn();
    openPathMock
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false, error: "Permission denied" });

    await renderWithI18n(
      <RuleOverrideNoticeBanner
        ruleFileName="AGENTS.md"
        overriddenByFileName="AGENTS.override.md"
        overrideRulePath={MOCK_OVERRIDE_PATH}
        onOpenError={onOpenError}
      />,
      { language: "zh" },
    );

    const notice = screen.getByTestId("rule-override-notice");
    expect(notice).toHaveTextContent("AGENTS.override.md");
    expect(notice).toHaveTextContent("AGENTS.md");
    expect(notice).toHaveTextContent("优先采用");

    const openButton = screen.getByTestId("rule-override-open-location-button");
    fireEvent.click(openButton);
    await waitFor(() => {
      expect(openPathMock).toHaveBeenCalledWith(MOCK_OVERRIDE_PATH);
    });
    expect(onOpenError).not.toHaveBeenCalled();

    fireEvent.click(openButton);
    await waitFor(() => {
      expect(onOpenError).toHaveBeenCalledWith("Permission denied");
    });
  });

  it("integrates into RulesManager when currentFile has override metadata and stays absent otherwise", async () => {
    const overriddenRule = buildRuleContent({
      overriddenByFileName: "AGENTS.override.md",
      overrideRulePath: MOCK_OVERRIDE_PATH,
    });

    useRulesStore.setState({
      availableFiles: [overriddenRule],
      selectedRuleId: overriddenRule.id,
      currentFile: overriddenRule,
      draftContent: overriddenRule.content,
      hasLoadedFiles: true,
      isLoading: false,
      isSaving: false,
      isRewriting: false,
      error: null,
      conflictDialogRuleId: null,
    });

    const view = await renderWithI18n(
      <ToastProvider>
        <RulesManager />
      </ToastProvider>,
      { language: "zh" },
    );

    const notice = screen.getByTestId("rule-override-notice");
    expect(notice).toHaveTextContent("AGENTS.override.md");
    fireEvent.click(screen.getByTestId("rule-override-open-location-button"));
    await waitFor(() => {
      expect(openPathMock).toHaveBeenCalledWith(MOCK_OVERRIDE_PATH);
    });
    view.unmount();

    const normalRule = buildRuleContent();
    useRulesStore.setState({
      availableFiles: [normalRule],
      selectedRuleId: normalRule.id,
      currentFile: normalRule,
      draftContent: normalRule.content,
      hasLoadedFiles: true,
      isLoading: false,
      isSaving: false,
      isRewriting: false,
      error: null,
      conflictDialogRuleId: null,
    });

    await renderWithI18n(
      <ToastProvider>
        <RulesManager />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(screen.queryByTestId("rule-override-notice")).not.toBeInTheDocument();
  });
});
