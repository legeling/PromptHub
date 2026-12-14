import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuleFileContent } from "@prompthub/shared/types";

import { RuleConflictModal } from "../../../src/renderer/components/rules/RuleConflictModal";
import { RulesManager } from "../../../src/renderer/components/rules/RulesManager";
import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const showToast = vi.fn();

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => ({ showToast }),
}));

vi.mock("../../../src/renderer/components/skill/SkillCodeEditor", () => ({
  SkillCodeEditor: ({
    ariaLabel,
    editable,
    onChange,
    testId,
    value,
  }: {
    ariaLabel: string;
    editable: boolean;
    onChange: (value: string) => void;
    testId: string;
    value: string;
  }) => (
    <textarea
      aria-label={ariaLabel}
      data-testid={testId}
      readOnly={!editable}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

const SUPPORTED_LANGUAGES = [
  "en",
  "zh",
  "zh-TW",
  "ja",
  "de",
  "fr",
  "es",
] as const;

function makeMissingConflictFile(): RuleFileContent {
  return {
    id: "claude-global",
    platformId: "claude",
    platformName: "Claude Code",
    platformIcon: "Bot",
    platformDescription: "Claude rules",
    name: "CLAUDE.md",
    description: "Claude rules",
    path: "/Users/test/.claude/CLAUDE.md",
    exists: false,
    group: "assistant",
    syncStatus: "out-of-sync",
    content: "# Saved v1",
    managedExists: true,
    targetContent: "",
    targetFingerprint: "v1:missing",
    versions: [],
  };
}

describe("RuleConflictModal and RulesManager external deletion UX", () => {
  beforeEach(() => {
    showToast.mockReset();
    useSettingsStore.setState({ disabledPlatformIds: [] });
    useRulesStore.setState({
      availableFiles: [],
      files: [],
      selectedRuleId: null,
      currentFile: null,
      conflictDialogRuleId: null,
      conflictDialogMode: null,
      dismissedConflictRuleIds: [],
      pendingDeletionConfirmRuleIds: [],
      searchQuery: "",
      draftContent: "",
      aiInstruction: "",
      aiSummary: null,
      isLoading: false,
      isSaving: false,
      isReviewingConflict: false,
      isRewriting: false,
      error: null,
      hasLoadedFiles: false,
    });
  });

  it("shows explicit missing-target notice in default diff view with zero fake added blank lines across all 7 languages", async () => {
    for (const language of SUPPORTED_LANGUAGES) {
      let unmount!: () => void;
      await act(async () => {
        const rendered = await renderWithI18n(
          <RuleConflictModal
            conflictFile={makeMissingConflictFile()}
            draftContent={"# My draft line 1\n# My draft line 2"}
            isBusy={false}
            mode="save"
            onDismiss={vi.fn()}
            onForceSaveDraft={vi.fn(async () => undefined)}
            onResolveSyncConflict={vi.fn(async () => undefined)}
          />,
          { language },
        );
        unmount = rendered.unmount;
      });

      const notice = screen.getByTestId("rules-conflict-missing-notice");
      expect(notice).toBeVisible();
      expect(notice.textContent).not.toContain("rules.");

      const externalCard = screen.getByTestId("rules-conflict-external-source");
      expect(externalCard.textContent).toContain("+0");

      const diffContent = screen.getByTestId("rules-conflict-diff-content");
      const plusMarkers = Array.from(
        diffContent.querySelectorAll("span"),
      ).filter((span) => span.textContent === "+");
      expect(plusMarkers).toHaveLength(0);

      // Discard draft & use disk button must remain disabled when target is missing
      const buttons = screen.getAllByRole("button");
      const disabledButtons = buttons.filter((button) =>
        button.hasAttribute("disabled"),
      );
      expect(disabledButtons.length).toBeGreaterThanOrEqual(1);

      unmount();
    }
  });

  it("blocks normal save after dismissing v1:missing conflict until explicitly confirmed, and warns when target disappears right after save", async () => {
    const baseFile: RuleFileContent = {
      id: "claude-global",
      platformId: "claude",
      platformName: "Claude Code",
      platformIcon: "Bot",
      platformDescription: "Claude rules",
      name: "CLAUDE.md",
      description: "Claude rules",
      path: "/Users/test/.claude/CLAUDE.md",
      exists: true,
      group: "assistant",
      syncStatus: "synced",
      content: "# Managed v1",
      managedExists: true,
      targetFingerprint: "v1:present:base",
      versions: [],
    };
    const saveMock = vi
      .fn()
      .mockResolvedValueOnce({
        conflict: true,
        code: "RULE_OUT_OF_SYNC",
        ruleId: "claude-global",
        targetPath: baseFile.path,
        syncStatus: "out-of-sync",
        targetContent: "",
        targetFingerprint: "v1:missing",
        descriptor: {
          ...baseFile,
          exists: false,
          syncStatus: "out-of-sync",
        },
      })
      .mockResolvedValueOnce({
        ...baseFile,
        exists: false,
        content: "# Draft needing recreate",
        syncStatus: "target-missing",
        targetFingerprint: "v1:missing",
      });
    const readMock = vi
      .fn()
      .mockResolvedValueOnce(baseFile)
      .mockResolvedValue({
        ...baseFile,
        exists: false,
        syncStatus: "target-missing",
        targetFingerprint: "v1:missing",
      });

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([baseFile]),
          read: readMock,
          save: saveMock,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<RulesManager />, { language: "en" });
    });

    const editor = await screen.findByRole("textbox", { name: "Rule Content" });
    fireEvent.change(editor, {
      target: { value: "# Draft needing recreate" },
    });

    const saveButton = screen.getByRole("button", {
      name: "Save and sync to target",
    });
    fireEvent.click(saveButton);

    // 1. Default diff view opens with explicit missing notice
    await screen.findByTestId("rules-conflict-missing-notice");

    // 2. Dismiss via Cancel -> clicking normal Save re-opens conflict modal without calling rules.save again
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(
        screen.queryByTestId("rules-conflict-missing-notice"),
      ).not.toBeInTheDocument();
    });

    fireEvent.click(saveButton);
    await screen.findByTestId("rules-conflict-missing-notice");
    expect(saveMock).toHaveBeenCalledTimes(1);

    // 3. Dismiss again -> clicking "Review conflict" reopens the comparison dialog
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("rules-conflict-missing-notice"),
      ).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Review conflict" }));
    await screen.findByTestId("rules-conflict-missing-notice");

    // 4. Confirm overwrite -> if external process immediately deletes newly placed file (syncStatus: target-missing),
    // toast must warn instead of reporting "Saved successfully"
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Overwrite external file (save my changes)",
      }),
    );

    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledTimes(2);
    });
    expect(saveMock).toHaveBeenNthCalledWith(
      2,
      "claude-global",
      "# Draft needing recreate",
      {
        forceOverwrite: true,
        expectedTargetFingerprint: "v1:missing",
      },
    );
    expect(showToast).toHaveBeenCalledWith(
      "Saved to PromptHub, but the external target file was removed and is not synced.",
      "warning",
    );
    expect(showToast).not.toHaveBeenCalledWith("Saved successfully", "success");
  });

  it("records pending deletion confirmation from sync-modal use-managed conflict across cancel, review, and normal save", async () => {
    const outOfSyncFile: RuleFileContent = {
      id: "claude-global",
      platformId: "claude",
      platformName: "Claude Code",
      platformIcon: "Bot",
      platformDescription: "Claude rules",
      name: "CLAUDE.md",
      description: "Claude rules",
      path: "/Users/test/.claude/CLAUDE.md",
      exists: true,
      group: "assistant",
      syncStatus: "out-of-sync",
      content: "# Managed v1",
      managedExists: true,
      targetContent: "# External v1",
      targetFingerprint: "v1:present:ext-1",
      versions: [],
    };
    const resolveConflictMock = vi.fn().mockResolvedValueOnce({
      conflict: true,
      code: "RULE_OUT_OF_SYNC",
      ruleId: "claude-global",
      targetPath: outOfSyncFile.path,
      syncStatus: "out-of-sync",
      targetContent: "",
      targetFingerprint: "v1:missing",
      descriptor: {
        ...outOfSyncFile,
        exists: false,
        syncStatus: "out-of-sync",
      },
    });
    const saveMock = vi.fn();
    const readMock = vi
      .fn()
      .mockResolvedValueOnce(outOfSyncFile)
      .mockResolvedValue({
        ...outOfSyncFile,
        exists: false,
        syncStatus: "target-missing",
        targetContent: undefined,
        targetFingerprint: "v1:missing",
      });

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([outOfSyncFile]),
          read: readMock,
          save: saveMock,
          resolveConflict: resolveConflictMock,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<RulesManager />, { language: "en" });
    });

    // Sync conflict dialog opens automatically on load -> click Keep PromptHub version -> confirm
    const syncDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(syncDialog).getByRole("button", {
        name: "Keep PromptHub version",
      }),
    );
    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(
      within(confirmDialog).getByRole("button", {
        name: "Overwrite external",
      }),
    );

    // Hits v1:missing -> modal updates with missing notice
    await screen.findByTestId("rules-conflict-missing-notice");

    // Cancel -> Review conflict reopens modal even with unchanged draft
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("rules-conflict-missing-notice"),
      ).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Review conflict" }));
    await screen.findByTestId("rules-conflict-missing-notice");

    // Cancel -> edit draft -> normal Save must reopen save-conflict dialog without calling rules.save
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId("rules-conflict-missing-notice"),
      ).not.toBeInTheDocument();
    });

    const editor = screen.getByRole("textbox", { name: "Rule Content" });
    fireEvent.change(editor, {
      target: { value: "# Edited after sync deletion" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save and sync to target" }),
    );

    await screen.findByTestId("rules-conflict-missing-notice");
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("refreshes stale sync status and shows localized verification prompts on rollback-incomplete failure across first-create, existing-file, and retry", async () => {
    const missingInitial: RuleFileContent = {
      id: "claude-global",
      platformId: "claude",
      platformName: "Claude Code",
      platformIcon: "Bot",
      platformDescription: "Claude rules",
      name: "CLAUDE.md",
      description: "Claude rules",
      path: "/Users/test/.claude/CLAUDE.md",
      exists: false,
      group: "assistant",
      syncStatus: "target-missing",
      content: "",
      managedExists: false,
      versions: [],
    };
    const rollbackError = Object.assign(
      new Error(
        "qa-db-failure (rollback incomplete: EACCES: permission denied; preserved target file at /Users/test/.claude/CLAUDE.md)",
      ),
      {
        code: "RULE_ROLLBACK_INCOMPLETE",
        rollbackIncomplete: true,
        targetPath: missingInitial.path,
      },
    );
    const readMock = vi
      .fn()
      // Initial load: missing
      .mockResolvedValueOnce(missingInitial)
      // Readonly refresh after first-create rollback-incomplete -> out-of-sync
      .mockResolvedValueOnce({
        ...missingInitial,
        exists: true,
        managedExists: false,
        syncStatus: "out-of-sync",
        targetContent: "# 第八轮首次草稿",
        targetFingerprint: "v1:present:first-draft",
      })
      // Readonly refresh after existing-file rollback-incomplete while unreadable -> sync-error
      .mockResolvedValueOnce({
        ...missingInitial,
        exists: true,
        managedExists: true,
        syncStatus: "sync-error",
        content: "# 第八轮首次草稿",
      });
    const saveMock = vi
      .fn()
      // 1. First-create fails with rollback incomplete
      .mockRejectedValueOnce(rollbackError)
      // 2. Retry after fault cleared -> conflict
      .mockResolvedValueOnce({
        conflict: true,
        code: "RULE_OUT_OF_SYNC",
        ruleId: "claude-global",
        targetPath: missingInitial.path,
        syncStatus: "out-of-sync",
        targetContent: "# 第八轮首次草稿",
        targetFingerprint: "v1:present:first-draft",
      })
      // 3. Explicit confirm overwrite -> synced v1
      .mockResolvedValueOnce({
        ...missingInitial,
        exists: true,
        managedExists: true,
        syncStatus: "synced",
        content: "# 第八轮首次草稿",
        targetFingerprint: "v1:present:first-draft",
        versions: [
          {
            id: "v1",
            savedAt: "2026-12-14T00:00:00.000Z",
            content: "# 第八轮首次草稿",
            source: "manual-save",
          },
        ],
      })
      // 4. Existing-file edit fails with rollback incomplete while target is unreadable
      .mockRejectedValueOnce(rollbackError);

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([missingInitial]),
          read: readMock,
          save: saveMock,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<RulesManager />, { language: "zh" });
    });

    expect(screen.getByRole("status")).toHaveTextContent("目标文件缺失");

    // 1. First-create rollback incomplete -> status updates to out-of-sync (not stale target-missing) & localized zh notice
    const editor = await screen.findByRole("textbox", { name: "规则内容" });
    fireEvent.change(editor, { target: { value: "# 第八轮首次草稿" } });
    const saveBtn = screen.getByRole("button", { name: "保存并同步到目标文件" });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByRole("status")).not.toHaveTextContent("目标文件缺失");
    });
    expect(screen.getByRole("status")).toHaveTextContent("目标文件与 PromptHub 不同");
    expect(
      screen.getByText("保存失败，目标文件可能已更新，请先核对内容"),
    ).toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith(
      "保存失败，目标文件可能已更新，请先核对内容",
      "error",
    );
    expect(editor).toHaveValue("# 第八轮首次草稿");

    // 2. Retry after fault cleared -> conflict modal -> overwrite -> synced
    fireEvent.click(saveBtn);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "覆盖外部文件（保存我的修改）",
      }),
    );
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("目标文件与 PromptHub 一致");
    });

    // 3. Existing-file rollback incomplete when disk is unreadable -> shows "同步状态待核对" (not stale synced)
    fireEvent.change(editor, { target: { value: "# 第八轮二版草稿" } });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("同步状态待核对");
    });
    expect(
      screen.getByText("保存失败，目标文件可能已更新，请先核对内容"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "重新核对" }),
    ).toBeInTheDocument();
    expect(editor).toHaveValue("# 第八轮二版草稿");
  });
});
