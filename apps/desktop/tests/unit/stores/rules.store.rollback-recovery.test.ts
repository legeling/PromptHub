import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/renderer/services/webdav-save-sync", () => ({
  scheduleAllSaveSync: vi.fn(),
}));

import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { installWindowMocks } from "../../helpers/window";
import type {
  RuleFileContent,
  RuleFileDescriptor,
} from "@prompthub/shared/types";

function descriptor(
  overrides: Partial<RuleFileDescriptor> = {},
): RuleFileDescriptor {
  return {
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
    ...overrides,
  };
}

function content(overrides: Partial<RuleFileContent> = {}): RuleFileContent {
  return {
    ...descriptor(overrides),
    content: "",
    versions: [],
    ...overrides,
  };
}

describe("rules store rollback-incomplete and pending-verification recovery", () => {
  beforeEach(() => {
    useRulesStore.setState({
      availableFiles: [],
      files: [],
      selectedRuleId: null,
      currentFile: null,
      conflictDialogRuleId: null,
      conflictDialogMode: null,
      dismissedConflictRuleIds: [],
      pendingDeletionConfirmRuleIds: [],
      syncVerificationPendingRuleIds: [],
      searchQuery: "",
      draftContent: "",
      aiInstruction: "",
      aiSummary: null,
      isLoading: false,
      isSaving: false,
      isReviewingConflict: false,
      isRewriting: false,
      error: null,
      errorCode: null,
      hasLoadedFiles: false,
    });
    useSettingsStore.setState({ disabledPlatformIds: [] });
  });

  it("keeps pending verification state and blocks blind save when target stays unreadable across retries, then opens conflict once readable", async () => {
    const syncedV1 = content({
      exists: true,
      managedExists: true,
      syncStatus: "synced",
      content: "# Managed v1",
      versions: [
        {
          id: "v1",
          savedAt: "2026-12-14T00:00:00.000Z",
          content: "# Managed v1",
          source: "create",
        },
      ],
    });
    const rollbackError = Object.assign(
      new Error(
        "qa-db-failure (rollback incomplete: EACCES: permission denied; preserved target file at /Users/test/.claude/CLAUDE.md)",
      ),
      {
        code: "RULE_ROLLBACK_INCOMPLETE",
        rollbackIncomplete: true,
        targetPath: syncedV1.path,
      },
    );
    const readMock = vi
      .fn()
      // 1. Initial load
      .mockResolvedValueOnce(syncedV1)
      // 2. Post-failure readonly refresh -> unreadable (sync-error)
      .mockResolvedValueOnce({ ...syncedV1, syncStatus: "sync-error" })
      // 3. Retry 1 precheck (both DB & permission still broken) -> still sync-error
      .mockResolvedValueOnce({ ...syncedV1, syncStatus: "sync-error" })
      // 4. Retry 2 precheck (DB recovered, draft changed to # Draft 2, permission still broken) -> still sync-error
      .mockResolvedValueOnce({ ...syncedV1, syncStatus: "sync-error" })
      // 5. Recheck after permission restored -> disk has # Draft 1 (out-of-sync)
      .mockResolvedValueOnce({
        ...syncedV1,
        syncStatus: "out-of-sync",
        targetContent: "# Draft 1",
        targetFingerprint: "v1:present:draft-1",
      });
    const saveMock = vi.fn().mockRejectedValueOnce(rollbackError);

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([syncedV1]),
          read: readMock,
          save: saveMock,
        },
      },
    });

    await useRulesStore.getState().loadFiles();
    useRulesStore.getState().setDraftContent("# Draft 1");

    // 1. Initial failure enters pending verification
    await expect(useRulesStore.getState().saveCurrentRule()).rejects.toThrow(
      /rollback incomplete/,
    );
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(useRulesStore.getState().syncVerificationPendingRuleIds).toContain(
      "claude-global",
    );
    expect(useRulesStore.getState().errorCode).toBe("RULE_ROLLBACK_INCOMPLETE");

    // 2. Retry while unreadable -> blocked at readonly precheck (save NOT called), pending flag & errorCode preserved
    await expect(useRulesStore.getState().saveCurrentRule()).rejects.toThrow(
      /rollback incomplete/,
    );
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(useRulesStore.getState().syncVerificationPendingRuleIds).toContain(
      "claude-global",
    );
    expect(useRulesStore.getState().errorCode).toBe("RULE_ROLLBACK_INCOMPLETE");
    expect(useRulesStore.getState().draftContent).toBe("# Draft 1");

    // 3. Edit to Draft 2 and retry while target still unreadable -> STILL blocked (no v2 written behind user's back)
    useRulesStore.getState().setDraftContent("# Draft 2");
    await expect(useRulesStore.getState().saveCurrentRule()).rejects.toThrow(
      /rollback incomplete/,
    );
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(useRulesStore.getState().syncVerificationPendingRuleIds).toContain(
      "claude-global",
    );
    expect(useRulesStore.getState().errorCode).toBe("RULE_ROLLBACK_INCOMPLETE");
    expect(useRulesStore.getState().draftContent).toBe("# Draft 2");

    // 4. Restore permission -> Recheck clears pending verification and opens save conflict modal
    await useRulesStore.getState().reviewCurrentConflict();
    expect(
      useRulesStore.getState().syncVerificationPendingRuleIds,
    ).not.toContain("claude-global");
    expect(useRulesStore.getState().errorCode).toBeNull();
    expect(useRulesStore.getState().currentFile?.syncStatus).toBe(
      "out-of-sync",
    );
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().conflictDialogMode).toBe("save");
    expect(useRulesStore.getState().draftContent).toBe("# Draft 2");
  });

  it("forces readonly selectRule for pending-verification rules without auto-importing history", async () => {
    const unmanagedEmpty = content({
      exists: true,
      managedExists: false,
      syncStatus: "synced",
      content: "",
      versions: [],
    });
    const readMock = vi.fn().mockResolvedValueOnce(unmanagedEmpty);
    installWindowMocks({
      api: {
        rules: {
          read: readMock,
        },
      },
    });
    useRulesStore.setState({
      availableFiles: [{ ...unmanagedEmpty, syncStatus: "sync-error" }],
      files: [{ ...unmanagedEmpty, syncStatus: "sync-error" }],
      syncVerificationPendingRuleIds: ["claude-global"],
      error: "qa-db-failure (rollback incomplete)",
      errorCode: "RULE_ROLLBACK_INCOMPLETE",
    });

    await useRulesStore.getState().selectRule("claude-global");
    expect(readMock).toHaveBeenCalledWith("claude-global", { readonly: true });
    expect(useRulesStore.getState().currentFile?.syncStatus).toBe("sync-error");
    expect(useRulesStore.getState().syncVerificationPendingRuleIds).toContain(
      "claude-global",
    );
    expect(useRulesStore.getState().errorCode).toBe("RULE_ROLLBACK_INCOMPLETE");
  });
});
