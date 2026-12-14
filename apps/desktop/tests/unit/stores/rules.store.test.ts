import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/renderer/services/webdav-save-sync", () => ({
  scheduleAllSaveSync: vi.fn(),
}));

import { useRulesStore } from "../../../src/renderer/stores/rules.store";
import { useSettingsStore } from "../../../src/renderer/stores/settings.store";
import { scheduleAllSaveSync } from "../../../src/renderer/services/webdav-save-sync";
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

describe("rules store", () => {
  beforeEach(() => {
    vi.mocked(scheduleAllSaveSync).mockReset();
    useRulesStore.setState({
      availableFiles: [],
      files: [],
      selectedRuleId: null,
      currentFile: null,
      conflictDialogRuleId: null,
      dismissedConflictRuleIds: [],
      pendingDeletionConfirmRuleIds: [],
      syncVerificationPendingRuleIds: [],
      draftContent: "",
      unsavedDraftsByRuleId: {},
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
    useSettingsStore.setState({
      aiProvider: "openai",
      aiApiKey: "test-key",
      aiApiUrl: "https://api.openai.com/v1",
      aiModel: "gpt-4o-mini",
      aiModels: [],
    });
  });

  it("keeps every same-platform rule in sidebar sections with its own selection", () => {
    const global = descriptor();
    const scoped = descriptor({
      id: "custom:claude-rule:testing",
      name: "testing.md",
      path: "/Users/test/.claude/rules/testing.md",
    });
    useRulesStore.setState({
      files: [global, scoped],
      selectedRuleId: scoped.id,
    });

    const items = useRulesStore.getState().getSidebarSections()[0]?.items;
    expect(
      items?.map((item) => ({ id: item.id, active: item.active })),
    ).toEqual([
      { id: global.id, active: false },
      { id: scoped.id, active: true },
    ]);
  });

  it("keeps a file-owned global rule visible when its deployment target is missing", async () => {
    const missing = descriptor({ exists: false });
    const recoverable = content({
      exists: false,
      content: "# Recoverable managed rule",
      syncStatus: "target-missing",
    });
    const read = vi.fn().mockResolvedValue(recoverable);
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([missing]),
          read,
        },
      },
    });

    await useRulesStore.getState().loadFiles();

    expect(useRulesStore.getState()).toEqual(
      expect.objectContaining({
        availableFiles: [missing],
        files: [missing],
        selectedRuleId: "claude-global",
        currentFile: recoverable,
        hasLoadedFiles: true,
      }),
    );
    expect(read).toHaveBeenCalledWith("claude-global");
  });

  it("creates a missing rule through the existing save contract and selects it", async () => {
    const missing = descriptor({ exists: false });
    const created = content({ exists: true });
    const save = vi.fn().mockResolvedValue(created);
    installWindowMocks({ api: { rules: { save } } });
    useRulesStore.setState({
      availableFiles: [missing],
      files: [],
      hasLoadedFiles: true,
    });

    await useRulesStore.getState().createRule(missing.id);

    expect(save).toHaveBeenCalledWith("claude-global", "");
    expect(useRulesStore.getState()).toEqual(
      expect.objectContaining({
        availableFiles: [expect.objectContaining({ exists: true })],
        files: [expect.objectContaining({ exists: true })],
        selectedRuleId: "claude-global",
        currentFile: created,
        draftContent: "",
        isSaving: false,
      }),
    );
    expect(scheduleAllSaveSync).toHaveBeenCalledWith("rules:create");
  });

  it("leaves loading and exposes a retryable error when inventory loading fails", async () => {
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockRejectedValue(new Error("RULE_LIST_FAILED")),
        },
      },
    });

    await useRulesStore.getState().loadFiles({ selectInitial: false });

    expect(useRulesStore.getState()).toEqual(
      expect.objectContaining({
        error: "RULE_LIST_FAILED",
        hasLoadedFiles: false,
        isLoading: false,
      }),
    );
  });

  it("keeps a missing rule retryable when creation fails", async () => {
    const missing = descriptor({ exists: false });
    const save = vi.fn().mockRejectedValue(new Error("RULE_CREATE_FAILED"));
    installWindowMocks({ api: { rules: { save } } });
    useRulesStore.setState({
      availableFiles: [missing],
      files: [],
      hasLoadedFiles: true,
    });

    await expect(
      useRulesStore.getState().createRule(missing.id),
    ).rejects.toThrow("RULE_CREATE_FAILED");

    expect(useRulesStore.getState()).toEqual(
      expect.objectContaining({
        availableFiles: [missing],
        files: [],
        currentFile: null,
        error: "RULE_CREATE_FAILED",
        isSaving: false,
      }),
    );
    expect(scheduleAllSaveSync).not.toHaveBeenCalled();
  });

  it("loads descriptors, selects the first rule, and groups files into global/project sections", async () => {
    useSettingsStore.setState({ disabledPlatformIds: [] });
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([
            {
              id: "project:docs-site",
              platformId: "workspace",
              platformName: "Docs Site",
              platformIcon: "FolderRoot",
              platformDescription: "Project rules",
              name: "AGENTS.md",
              description: "Docs site rules",
              path: "/tmp/docs-site/AGENTS.md",
              exists: true,
              group: "workspace",
            },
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
          ]),
          read: vi.fn().mockResolvedValue({
            id: "project:docs-site",
            platformId: "workspace",
            platformName: "Docs Site",
            platformIcon: "FolderRoot",
            platformDescription: "Project rules",
            name: "AGENTS.md",
            description: "Docs site rules",
            path: "/tmp/docs-site/AGENTS.md",
            exists: true,
            group: "workspace",
            content: "# Docs site rules",
            versions: [],
          }),
        },
      },
    });

    await useRulesStore.getState().loadFiles();

    expect(useRulesStore.getState()).toEqual(
      expect.objectContaining({
        selectedRuleId: "project:docs-site",
        draftContent: "# Docs site rules",
        currentFile: expect.objectContaining({
          platformName: "Docs Site",
          content: "# Docs site rules",
        }),
      }),
    );
    expect(useRulesStore.getState().getSidebarSections()).toEqual([
      expect.objectContaining({
        id: "global",
        items: [
          expect.objectContaining({ id: "claude-global", type: "global" }),
        ],
      }),
      expect.objectContaining({
        id: "project",
        items: [
          expect.objectContaining({ id: "project:docs-site", type: "project" }),
        ],
      }),
    ]);
  });

  it("includes custom global rules in sidebar sections after preferred built-in platforms", async () => {
    useSettingsStore.setState({
      disabledPlatformIds: [],
      skillPlatformOrder: ["claude", "custom:team-agents"],
    });
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([
            {
              id: "custom:team-agents",
              platformId: "custom:team-agents",
              platformName: "Team Agents",
              platformIcon: "Bot",
              platformDescription: "Custom team rules",
              name: "AGENTS.md",
              description: "Global rules for Team Agents.",
              path: "/Users/test/.agents/AGENTS.md",
              exists: true,
              group: "assistant",
            },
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
          ]),
          read: vi.fn().mockResolvedValue({
            id: "custom:team-agents",
            platformId: "custom:team-agents",
            platformName: "Team Agents",
            platformIcon: "Bot",
            platformDescription: "Custom team rules",
            name: "AGENTS.md",
            description: "Global rules for Team Agents.",
            path: "/Users/test/.agents/AGENTS.md",
            exists: true,
            group: "assistant",
            content: "# Team rules",
            versions: [],
          }),
        },
      },
    });

    await useRulesStore.getState().loadFiles();

    expect(useRulesStore.getState().getSidebarSections()[0]?.items).toEqual([
      expect.objectContaining({ id: "claude-global" }),
      expect.objectContaining({ id: "custom:team-agents" }),
    ]);
  });

  it("hides disabled global rules even when the target file exists", async () => {
    useSettingsStore.setState({
      disabledPlatformIds: ["claude"],
    });
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([
            {
              id: "claude-global",
              platformId: "claude",
              platformName: "Claude Code",
              platformIcon: "claude",
              platformDescription: "Claude rules",
              name: "CLAUDE.md",
              description: "Claude global rule file",
              path: "/Users/test/.claude/CLAUDE.md",
              exists: false,
              group: "assistant",
            },
          ]),
        },
      },
    });

    await useRulesStore.getState().loadFiles();

    expect(useRulesStore.getState().files).toEqual([]);
  });

  it("keeps custom rules hidden after disabling their platform in settings", async () => {
    useSettingsStore.setState({
      disabledPlatformIds: ["custom:team-agents"],
    });
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([
            {
              id: "custom:team-agents",
              platformId: "custom:team-agents",
              platformName: "Team Agents",
              platformIcon: "Bot",
              platformDescription: "Custom team rules",
              name: "AGENTS.md",
              description: "Global rules for Team Agents.",
              path: "/Users/test/.agents/AGENTS.md",
              exists: true,
              group: "assistant",
            },
          ]),
        },
      },
    });

    await useRulesStore.getState().loadFiles();

    expect(useRulesStore.getState().files).toEqual([]);
  });

  it("updates visible custom rules after settings change and a forced reload", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: "custom:team-agents",
          platformId: "custom:team-agents",
          platformName: "Team Agents",
          platformIcon: "Bot",
          platformDescription: "Custom team rules",
          name: "AGENTS.md",
          description: "Global rules for Team Agents.",
          path: "/Users/test/.agents/AGENTS.md",
          exists: true,
          group: "assistant",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "custom:team-agents",
          platformId: "custom:team-agents",
          platformName: "Team Agents",
          platformIcon: "Bot",
          platformDescription: "Custom team rules",
          name: "AGENTS.md",
          description: "Global rules for Team Agents.",
          path: "/Users/test/.agents/AGENTS.md",
          exists: true,
          group: "assistant",
        },
      ]);

    installWindowMocks({
      api: {
        rules: {
          list,
          scan: list,
          read: vi.fn().mockResolvedValue({
            id: "custom:team-agents",
            platformId: "custom:team-agents",
            platformName: "Team Agents",
            platformIcon: "Bot",
            platformDescription: "Custom team rules",
            name: "AGENTS.md",
            description: "Global rules for Team Agents.",
            path: "/Users/test/.agents/AGENTS.md",
            exists: true,
            group: "assistant",
            content: "# Team rules",
            versions: [],
          }),
        },
      },
    });

    useSettingsStore.setState({
      disabledPlatformIds: [],
      skillPlatformOrder: ["custom:team-agents"],
    });

    await useRulesStore.getState().loadFiles();
    expect(useRulesStore.getState().files).toEqual([
      expect.objectContaining({ id: "custom:team-agents" }),
    ]);

    useSettingsStore.setState({ disabledPlatformIds: ["custom:team-agents"] });
    await useRulesStore.getState().loadFiles({ force: true });

    expect(useRulesStore.getState().files).toEqual([]);
  });

  it("keeps enabled global rules visible when the target file exists", async () => {
    useSettingsStore.setState({
      disabledPlatformIds: [],
    });
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([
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
          ]),
        },
      },
    });

    await useRulesStore.getState().loadFiles();

    expect(useRulesStore.getState().files).toEqual([
      expect.objectContaining({ id: "claude-global" }),
    ]);
  });

  it("rewrites the current rule draft with AI", async () => {
    installWindowMocks({
      api: {
        rules: {
          rewrite: vi.fn().mockResolvedValue({
            content: "# Updated by AI",
            summary: "AI rewrite generated a new draft.",
          }),
        },
      },
    });

    useRulesStore.setState({
      currentFile: {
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
        content: "# Original",
        versions: [],
      },
      selectedRuleId: "claude-global",
      draftContent: "# Original",
      aiInstruction: "Tighten the rule wording",
    });

    await useRulesStore.getState().rewriteCurrentRule();

    expect(window.api.rules.rewrite).toHaveBeenCalledWith(
      expect.objectContaining({
        instruction: "Tighten the rule wording",
        fileName: "CLAUDE.md",
        platformName: "Claude Code",
        aiConfig: expect.objectContaining({
          apiKey: "test-key",
          apiUrl: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          provider: "openai",
        }),
      }),
    );

    expect(useRulesStore.getState()).toEqual(
      expect.objectContaining({
        draftContent: "# Updated by AI",
        aiSummary: "AI rewrite generated a new draft.",
        isRewriting: false,
      }),
    );
  });

  it("schedules WebDAV save-sync after saving a rule", async () => {
    installWindowMocks({
      api: {
        rules: {
          save: vi.fn().mockResolvedValue({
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
            content: "# Saved",
            versions: [],
          }),
        },
      },
    });

    useRulesStore.setState({
      availableFiles: [
        {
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
        },
      ],
      files: [
        {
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
        },
      ],
      selectedRuleId: "claude-global",
      draftContent: "# Saved",
    });

    await useRulesStore.getState().saveCurrentRule();

    expect(scheduleAllSaveSync).toHaveBeenCalledWith("rules:save");
    expect(useRulesStore.getState().selectedRuleId).toBe("claude-global");
  });

  it("ignores stale rule reads when the user switches selection before the first read resolves", async () => {
    let resolveClaude: ((value: RuleFileContent) => void) | null = null;
    const readMock = vi.fn((ruleId: string): Promise<RuleFileContent> => {
      if (ruleId === "claude-global") {
        return new Promise<RuleFileContent>((resolve) => {
          resolveClaude = resolve;
        });
      }

      return Promise.resolve({
        id: "gemini-global",
        platformId: "gemini",
        platformName: "Gemini CLI",
        platformIcon: "gemini",
        platformDescription: "Gemini rules",
        name: "GEMINI.md",
        description: "Gemini global rule file",
        path: "/Users/test/.gemini/GEMINI.md",
        exists: true,
        group: "assistant",
        content: "# Gemini rules",
        versions: [],
      });
    });

    installWindowMocks({
      api: {
        rules: {
          read: readMock,
        },
      },
    });

    const selectClaude = useRulesStore.getState().selectRule("claude-global");
    await useRulesStore.getState().selectRule("gemini-global");

    resolveClaude?.({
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
      content: "# Claude rules",
      versions: [],
    });
    await selectClaude;

    expect(useRulesStore.getState().selectedRuleId).toBe("gemini-global");
    expect(useRulesStore.getState().currentFile?.id).toBe("gemini-global");
    expect(useRulesStore.getState().draftContent).toBe("# Gemini rules");
  });

  it("opens the conflict dialog once and keeps it closed after dismiss", async () => {
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([
            {
              id: "codex-global",
              platformId: "codex",
              platformName: "Codex CLI",
              platformIcon: "Bot",
              platformDescription: "Codex rules",
              name: "AGENTS.md",
              description: "Codex rules",
              path: "/Users/test/.codex/AGENTS.md",
              exists: true,
              group: "assistant",
              syncStatus: "out-of-sync",
            },
          ]),
          read: vi.fn().mockResolvedValue({
            id: "codex-global",
            platformId: "codex",
            platformName: "Codex CLI",
            platformIcon: "Bot",
            platformDescription: "Codex rules",
            name: "AGENTS.md",
            description: "Codex rules",
            path: "/Users/test/.codex/AGENTS.md",
            exists: true,
            group: "assistant",
            syncStatus: "out-of-sync",
            content: "# managed",
            targetContent: "# external",
            versions: [],
          }),
        },
      },
    });

    await useRulesStore.getState().loadFiles();
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("codex-global");

    useRulesStore.getState().dismissConflictDialog("codex-global");
    expect(useRulesStore.getState().conflictDialogRuleId).toBeNull();
    expect(useRulesStore.getState().dismissedConflictRuleIds).toContain(
      "codex-global",
    );

    // Selecting the same rule again must not re-open after dismiss.
    useRulesStore.setState({
      selectedRuleId: null,
      currentFile: null,
    });
    await useRulesStore.getState().selectRule("codex-global");
    expect(useRulesStore.getState().conflictDialogRuleId).toBeNull();
    expect(useRulesStore.getState().currentFile?.syncStatus).toBe(
      "out-of-sync",
    );
  });

  it("preserves unsaved draft and opens save-conflict dialog when saving hits external changes", async () => {
    const baseFile = {
      id: "claude-global" as const,
      platformId: "claude" as const,
      platformName: "Claude Code",
      platformIcon: "Bot",
      platformDescription: "Claude rules",
      name: "CLAUDE.md",
      description: "Claude rules",
      path: "/Users/test/.claude/CLAUDE.md",
      exists: true,
      group: "assistant" as const,
      syncStatus: "synced" as const,
      content: "# Managed v1",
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
        targetContent: "# External latest",
        targetFingerprint: "v1:present:fp-1",
      })
      .mockResolvedValueOnce({
        conflict: true,
        code: "RULE_OUT_OF_SYNC",
        ruleId: "claude-global",
        targetPath: baseFile.path,
        syncStatus: "out-of-sync",
        targetContent: "# External unseen-3",
        targetFingerprint: "v1:present:fp-3",
      })
      .mockResolvedValueOnce({
        ...baseFile,
        content: "# My unsaved draft",
        syncStatus: "synced",
      });
    const readMock = vi
      .fn()
      .mockResolvedValueOnce(baseFile)
      .mockResolvedValueOnce({
        ...baseFile,
        syncStatus: "out-of-sync",
        targetContent: "# External refreshed-2",
        targetFingerprint: "v1:present:fp-2",
      });
    const resolveConflictMock = vi.fn().mockResolvedValue({
      ...baseFile,
      content: "# External unseen-3",
      syncStatus: "synced",
    });

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([baseFile]),
          read: readMock,
          save: saveMock,
          resolveConflict: resolveConflictMock,
        },
      },
    });

    await useRulesStore.getState().loadFiles();
    useRulesStore.getState().setDraftContent("# My unsaved draft");

    const firstOutcome = await useRulesStore.getState().saveCurrentRule();
    expect(firstOutcome).toBe("conflict");
    expect(saveMock).toHaveBeenNthCalledWith(
      1,
      "claude-global",
      "# My unsaved draft",
    );
    expect(useRulesStore.getState().draftContent).toBe("# My unsaved draft");
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().conflictDialogMode).toBe("save");
    expect(useRulesStore.getState().currentFile?.syncStatus).toBe(
      "out-of-sync",
    );
    expect(useRulesStore.getState().currentFile?.targetContent).toBe(
      "# External latest",
    );
    expect(useRulesStore.getState().currentFile?.targetFingerprint).toBe(
      "v1:present:fp-1",
    );

    // Dismissing preserves the unsaved draft; reopening conflict does readonly refresh
    useRulesStore.getState().dismissConflictDialog("claude-global");
    expect(useRulesStore.getState().conflictDialogRuleId).toBeNull();
    expect(useRulesStore.getState().draftContent).toBe("# My unsaved draft");
    await useRulesStore.getState().reviewCurrentConflict();
    expect(readMock).toHaveBeenNthCalledWith(2, "claude-global", {
      readonly: true,
    });
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().conflictDialogMode).toBe("save");
    expect(useRulesStore.getState().draftContent).toBe("# My unsaved draft");
    expect(useRulesStore.getState().currentFile?.targetContent).toBe(
      "# External refreshed-2",
    );
    expect(useRulesStore.getState().currentFile?.targetFingerprint).toBe(
      "v1:present:fp-2",
    );

    // Confirming overwrite while disk changes to unseen-3 refreshes modal instead of clobbering
    const staleConfirmOutcome = await useRulesStore
      .getState()
      .saveCurrentRule({ forceOverwrite: true });
    expect(staleConfirmOutcome).toBe("conflict");
    expect(saveMock).toHaveBeenNthCalledWith(
      2,
      "claude-global",
      "# My unsaved draft",
      {
        forceOverwrite: true,
        expectedTargetFingerprint: "v1:present:fp-2",
      },
    );
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().draftContent).toBe("# My unsaved draft");
    expect(useRulesStore.getState().currentFile?.targetContent).toBe(
      "# External unseen-3",
    );
    expect(useRulesStore.getState().currentFile?.targetFingerprint).toBe(
      "v1:present:fp-3",
    );

    // Confirming overwrite again with latest fingerprint saves the draft and clears conflict state
    const forcedOutcome = await useRulesStore
      .getState()
      .saveCurrentRule({ forceOverwrite: true });
    expect(forcedOutcome).toBe("saved");
    expect(saveMock).toHaveBeenNthCalledWith(
      3,
      "claude-global",
      "# My unsaved draft",
      {
        forceOverwrite: true,
        expectedTargetFingerprint: "v1:present:fp-3",
      },
    );
    expect(useRulesStore.getState().conflictDialogRuleId).toBeNull();
    expect(useRulesStore.getState().conflictDialogMode).toBeNull();
    expect(useRulesStore.getState().currentFile?.syncStatus).toBe("synced");

    // Adopting disk version replaces draft with external content
    await useRulesStore.getState().resolveCurrentRuleConflict("use-target");
    expect(resolveConflictMock).toHaveBeenCalledWith(
      "claude-global",
      "use-target",
    );
    expect(useRulesStore.getState().draftContent).toBe("# External unseen-3");
  });

  it("opens save-conflict dialog without overwriting when createRule hits an existing external file", async () => {
    const conflictDescriptor = {
      id: "claude-global" as const,
      platformId: "claude" as const,
      platformName: "Claude Code",
      platformIcon: "Bot",
      platformDescription: "Claude rules",
      name: "CLAUDE.md",
      description: "Claude rules",
      path: "/Users/test/.claude/CLAUDE.md",
      exists: true,
      group: "assistant" as const,
      syncStatus: "out-of-sync" as const,
    };
    installWindowMocks({
      api: {
        rules: {
          save: vi.fn().mockResolvedValue({
            conflict: true,
            code: "RULE_OUT_OF_SYNC",
            ruleId: "claude-global",
            targetPath: conflictDescriptor.path,
            syncStatus: "out-of-sync",
            targetContent: "# Pre-existing hand-written file",
            descriptor: conflictDescriptor,
          }),
        },
      },
    });

    const outcome = await useRulesStore.getState().createRule("claude-global");
    expect(outcome).toBe("conflict");
    expect(useRulesStore.getState().selectedRuleId).toBe("claude-global");
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().conflictDialogMode).toBe("save");
    expect(useRulesStore.getState().currentFile?.targetContent).toBe(
      "# Pre-existing hand-written file",
    );
    expect(useRulesStore.getState().draftContent).toBe("");
  });

  it("binds sync-modal use-managed conflict resolution to displayed fingerprint and surfaces post-save external drift", async () => {
    const outOfSyncFile = content({
      syncStatus: "out-of-sync",
      content: "# PromptHub managed",
      targetContent: "# shown-sync-1",
      targetFingerprint: "v1:present:sync-1",
    });
    const resolveConflictMock = vi
      .fn()
      .mockResolvedValueOnce({
        conflict: true,
        code: "RULE_OUT_OF_SYNC",
        ruleId: "claude-global",
        targetPath: outOfSyncFile.path,
        syncStatus: "out-of-sync",
        targetContent: "# unseen-sync-2",
        targetFingerprint: "v1:present:sync-2",
      })
      .mockResolvedValueOnce({
        ...outOfSyncFile,
        syncStatus: "synced",
        targetContent: undefined,
        targetFingerprint: "v1:present:managed",
      });
    const saveMock = vi.fn().mockResolvedValueOnce({
      ...outOfSyncFile,
      content: "# Newly saved draft",
      syncStatus: "out-of-sync",
      targetContent: "# Immediate post-save external write",
      targetFingerprint: "v1:present:post-save-ext",
    });

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([outOfSyncFile]),
          read: vi.fn().mockResolvedValue(outOfSyncFile),
          resolveConflict: resolveConflictMock,
          save: saveMock,
        },
      },
    });

    await useRulesStore.getState().loadFiles();
    expect(useRulesStore.getState().conflictDialogMode).toBe("sync");

    const staleOutcome = await useRulesStore
      .getState()
      .resolveCurrentRuleConflict("use-managed");
    expect(staleOutcome).toBe("conflict");
    expect(resolveConflictMock).toHaveBeenNthCalledWith(
      1,
      "claude-global",
      "use-managed",
      { expectedTargetFingerprint: "v1:present:sync-1" },
    );
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().currentFile?.targetContent).toBe(
      "# unseen-sync-2",
    );
    expect(useRulesStore.getState().currentFile?.targetFingerprint).toBe(
      "v1:present:sync-2",
    );

    const confirmedOutcome = await useRulesStore
      .getState()
      .resolveCurrentRuleConflict("use-managed");
    expect(confirmedOutcome).toBe("saved");
    expect(resolveConflictMock).toHaveBeenNthCalledWith(
      2,
      "claude-global",
      "use-managed",
      { expectedTargetFingerprint: "v1:present:sync-2" },
    );
    expect(useRulesStore.getState().conflictDialogRuleId).toBeNull();

    // Post-save external write reflected in returned RuleFileContent must open sync conflict dialog
    useRulesStore.getState().setDraftContent("# Newly saved draft");
    await useRulesStore.getState().saveCurrentRule();
    expect(useRulesStore.getState().currentFile?.syncStatus).toBe(
      "out-of-sync",
    );
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().conflictDialogMode).toBe("sync");
    expect(useRulesStore.getState().currentFile?.targetContent).toBe(
      "# Immediate post-save external write",
    );
  });

  it("requires explicit confirmation to recreate after dismissing v1:missing conflict, reopens review modal, and keeps first create working", async () => {
    const existingRule = content({
      syncStatus: "synced",
      content: "# Managed v1",
      targetFingerprint: "v1:present:base",
    });
    const saveMock = vi
      .fn()
      .mockResolvedValueOnce({
        conflict: true,
        code: "RULE_OUT_OF_SYNC",
        ruleId: "claude-global",
        targetPath: existingRule.path,
        syncStatus: "out-of-sync",
        targetContent: "",
        targetFingerprint: "v1:missing",
        descriptor: {
          ...existingRule,
          exists: false,
          syncStatus: "out-of-sync",
        },
      })
      .mockResolvedValueOnce({
        ...existingRule,
        exists: true,
        content: "# Draft after deletion",
        syncStatus: "synced",
        targetFingerprint: "v1:present:recreated",
      });
    const readMock = vi
      .fn()
      .mockResolvedValueOnce(existingRule)
      .mockResolvedValueOnce({
        ...existingRule,
        exists: false,
        syncStatus: "target-missing",
        targetContent: undefined,
        targetFingerprint: "v1:missing",
      })
      .mockResolvedValueOnce({
        ...existingRule,
        exists: false,
        syncStatus: "target-missing",
        targetContent: undefined,
        targetFingerprint: "v1:missing",
      });

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([existingRule]),
          read: readMock,
          save: saveMock,
        },
      },
    });

    await useRulesStore.getState().loadFiles();
    useRulesStore.getState().setDraftContent("# Draft after deletion");

    // 1. Mid-save external deletion hits v1:missing conflict
    expect(await useRulesStore.getState().saveCurrentRule()).toBe("conflict");
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().currentFile?.exists).toBe(false);
    expect(useRulesStore.getState().pendingDeletionConfirmRuleIds).toContain(
      "claude-global",
    );

    // 2. Dismiss (Esc) -> clicking normal Save again MUST re-open conflict modal without calling rules.save
    useRulesStore.getState().dismissConflictDialog("claude-global");
    expect(useRulesStore.getState().conflictDialogRuleId).toBeNull();
    expect(await useRulesStore.getState().saveCurrentRule()).toBe("conflict");
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().conflictDialogMode).toBe("save");

    // 3. Dismiss again -> clicking "Review conflict" must reopen missing-file comparison modal
    useRulesStore.getState().dismissConflictDialog("claude-global");
    await useRulesStore.getState().reviewCurrentConflict();
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().conflictDialogMode).toBe("save");
    expect(useRulesStore.getState().currentFile?.exists).toBe(false);
    expect(useRulesStore.getState().currentFile?.targetFingerprint).toBe(
      "v1:missing",
    );

    // 4. Explicit overwrite confirmation recreates file with v1:missing fingerprint and clears pending state
    expect(
      await useRulesStore
        .getState()
        .saveCurrentRule({ forceOverwrite: true }),
    ).toBe("saved");
    expect(saveMock).toHaveBeenNthCalledWith(
      2,
      "claude-global",
      "# Draft after deletion",
      {
        forceOverwrite: true,
        expectedTargetFingerprint: "v1:missing",
      },
    );
    expect(useRulesStore.getState().pendingDeletionConfirmRuleIds).not.toContain(
      "claude-global",
    );

    // 5. Fresh missing rule (never hit deletion conflict) still creates directly without interruption
    const freshMissing = content({
      id: "codex-global",
      platformId: "codex",
      platformName: "Codex",
      name: "AGENTS.md",
      path: "/Users/test/.codex/AGENTS.md",
      exists: false,
      managedExists: false,
      syncStatus: "target-missing",
      content: "",
      targetFingerprint: "v1:missing",
    });
    const freshSaveMock = vi.fn().mockResolvedValueOnce({
      ...freshMissing,
      exists: true,
      managedExists: true,
      content: "# Fresh rule",
      syncStatus: "synced",
    });
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([freshMissing]),
          read: vi.fn().mockResolvedValue(freshMissing),
          save: freshSaveMock,
        },
      },
    });
    useRulesStore.setState({
      hasLoadedFiles: false,
      selectedRuleId: null,
      currentFile: null,
      draftContent: "",
      pendingDeletionConfirmRuleIds: [],
    });
    await useRulesStore.getState().loadFiles();
    useRulesStore.getState().setDraftContent("# Fresh rule");
    expect(await useRulesStore.getState().saveCurrentRule()).toBe("saved");
    expect(freshSaveMock).toHaveBeenCalledWith("codex-global", "# Fresh rule");
  });

  it("tracks pending deletion confirmation across sync-modal use-managed conflict and reverting draft before Review conflict", async () => {
    const outOfSyncRule = content({
      syncStatus: "out-of-sync",
      content: "# Managed v1",
      targetContent: "# External v1",
      targetFingerprint: "v1:present:ext-1",
    });
    const resolveConflictMock = vi
      .fn()
      .mockResolvedValueOnce({
        conflict: true,
        code: "RULE_OUT_OF_SYNC",
        ruleId: "claude-global",
        targetPath: outOfSyncRule.path,
        syncStatus: "out-of-sync",
        targetContent: "",
        targetFingerprint: "v1:missing",
        descriptor: {
          ...outOfSyncRule,
          exists: false,
          syncStatus: "out-of-sync",
        },
      })
      .mockResolvedValueOnce({
        ...outOfSyncRule,
        exists: true,
        syncStatus: "synced",
        targetContent: undefined,
        targetFingerprint: "v1:present:recreated",
      });
    const saveMock = vi.fn();
    const readMock = vi
      .fn()
      .mockResolvedValueOnce(outOfSyncRule)
      .mockResolvedValue({
        ...outOfSyncRule,
        exists: false,
        syncStatus: "target-missing",
        targetContent: undefined,
        targetFingerprint: "v1:missing",
      });

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([outOfSyncRule]),
          read: readMock,
          save: saveMock,
          resolveConflict: resolveConflictMock,
        },
      },
    });

    await useRulesStore.getState().loadFiles();
    expect(useRulesStore.getState().conflictDialogMode).toBe("sync");

    // 1. Sync-modal use-managed hits v1:missing -> records pendingDeletionConfirmRuleIds
    expect(
      await useRulesStore.getState().resolveCurrentRuleConflict("use-managed"),
    ).toBe("conflict");
    expect(useRulesStore.getState().pendingDeletionConfirmRuleIds).toContain(
      "claude-global",
    );

    // 2. Dismiss (Esc) -> Review conflict with unchanged draft MUST reopen sync conflict modal and keep pending flag
    useRulesStore.getState().dismissConflictDialog("claude-global");
    await useRulesStore.getState().reviewCurrentConflict();
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().conflictDialogMode).toBe("sync");
    expect(useRulesStore.getState().pendingDeletionConfirmRuleIds).toContain(
      "claude-global",
    );

    // 3. Dismiss again -> edit draft and click normal Save MUST NOT recreate silently
    useRulesStore.getState().dismissConflictDialog("claude-global");
    useRulesStore.getState().setDraftContent("# Edited after sync delete");
    expect(await useRulesStore.getState().saveCurrentRule()).toBe("conflict");
    expect(saveMock).not.toHaveBeenCalled();
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().conflictDialogMode).toBe("save");

    // 4. Dismiss -> revert draft back to managed content -> Review conflict MUST NOT clear pending deletion state
    useRulesStore.getState().dismissConflictDialog("claude-global");
    useRulesStore.getState().setDraftContent("# Managed v1");
    await useRulesStore.getState().reviewCurrentConflict();
    expect(useRulesStore.getState().conflictDialogRuleId).toBe("claude-global");
    expect(useRulesStore.getState().pendingDeletionConfirmRuleIds).toContain(
      "claude-global",
    );

    // 5. Dismiss -> edit again -> normal Save STILL blocks until explicitly confirmed
    useRulesStore.getState().dismissConflictDialog("claude-global");
    useRulesStore.getState().setDraftContent("# Second edit after revert");
    expect(await useRulesStore.getState().saveCurrentRule()).toBe("conflict");
    expect(saveMock).not.toHaveBeenCalled();

    // 6. Explicit use-managed confirmation clears pending state
    expect(
      await useRulesStore.getState().resolveCurrentRuleConflict("use-managed"),
    ).toBe("saved");
    expect(
      useRulesStore.getState().pendingDeletionConfirmRuleIds,
    ).not.toContain("claude-global");
  });

  it("refreshes rule sync status on rollback-incomplete save failure across first-create, existing-file, unreadable target, and retry", async () => {
    const missingInitial = content({
      exists: false,
      managedExists: false,
      syncStatus: "target-missing",
      content: "",
      versions: [],
    });
    const rollbackError = Object.assign(
      new Error(
        "qa-db-failure (rollback incomplete: EEXIST: blocked; preserved target file at /Users/test/.claude/CLAUDE.md)",
      ),
      {
        code: "RULE_ROLLBACK_INCOMPLETE",
        rollbackIncomplete: true,
        targetPath: missingInitial.path,
      },
    );
    const readMock = vi
      .fn()
      // 1. Initial load: missing target
      .mockResolvedValueOnce(missingInitial)
      // 2. Readonly refresh after first-create rollback-incomplete -> disk actually has the new draft (out-of-sync)
      .mockResolvedValueOnce({
        ...missingInitial,
        exists: true,
        managedExists: false,
        syncStatus: "out-of-sync",
        targetContent: "# First-create draft on disk",
        targetFingerprint: "v1:present:disk-1",
      })
      // 3. Readonly refresh after existing-file rollback-incomplete while target is unreadable -> sync-error
      .mockResolvedValueOnce({
        ...missingInitial,
        exists: true,
        managedExists: true,
        syncStatus: "sync-error",
        content: "# Managed v1",
      });
    const saveMock = vi
      .fn()
      // 1. First-create fails with rollback incomplete
      .mockRejectedValueOnce(rollbackError)
      // 2. Retry after clearing fault hits conflict with disk draft
      .mockResolvedValueOnce({
        conflict: true,
        code: "RULE_OUT_OF_SYNC",
        ruleId: "claude-global",
        targetPath: missingInitial.path,
        syncStatus: "out-of-sync",
        targetContent: "# First-create draft on disk",
        targetFingerprint: "v1:present:disk-1",
      })
      // 3. Explicit force overwrite succeeds (v1)
      .mockResolvedValueOnce({
        ...missingInitial,
        exists: true,
        managedExists: true,
        syncStatus: "synced",
        content: "# First-create draft on disk",
        targetFingerprint: "v1:present:disk-1",
        versions: [
          {
            id: "v1",
            savedAt: "2026-12-14T00:00:00.000Z",
            content: "# First-create draft on disk",
            source: "manual-save",
          },
        ],
      })
      // 4. Existing-file edit fails with rollback incomplete + unreadable disk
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

    await useRulesStore.getState().loadFiles();
    expect(useRulesStore.getState().currentFile?.syncStatus).toBe(
      "target-missing",
    );

    // 1. First-create save fails with rollback incomplete -> draft preserved, status refreshed from target-missing to out-of-sync
    useRulesStore.getState().setDraftContent("# First-create draft on disk");
    await expect(useRulesStore.getState().saveCurrentRule()).rejects.toThrow(
      /rollback incomplete/,
    );
    expect(readMock).toHaveBeenNthCalledWith(2, "claude-global", {
      readonly: true,
    });
    expect(useRulesStore.getState().draftContent).toBe(
      "# First-create draft on disk",
    );
    expect(useRulesStore.getState().errorCode).toBe("RULE_ROLLBACK_INCOMPLETE");
    expect(useRulesStore.getState().currentFile?.syncStatus).toBe(
      "out-of-sync",
    );
    expect(useRulesStore.getState().availableFiles[0]?.syncStatus).toBe(
      "out-of-sync",
    );
    expect(useRulesStore.getState().syncVerificationPendingRuleIds).toEqual([]);

    // 2. Retry after fault cleared -> conflict -> force overwrite succeeds and clears errorCode
    expect(await useRulesStore.getState().saveCurrentRule()).toBe("conflict");
    expect(
      await useRulesStore
        .getState()
        .saveCurrentRule({ forceOverwrite: true }),
    ).toBe("saved");
    expect(useRulesStore.getState().errorCode).toBeNull();
    expect(useRulesStore.getState().currentFile?.syncStatus).toBe("synced");

    // 3. Existing-file edit fails with rollback incomplete & unreadable disk -> marks syncVerificationPendingRuleIds (no stale "synced")
    useRulesStore.getState().setDraftContent("# Existing v2 draft");
    await expect(useRulesStore.getState().saveCurrentRule()).rejects.toThrow(
      /rollback incomplete/,
    );
    expect(useRulesStore.getState().draftContent).toBe("# Existing v2 draft");
    expect(useRulesStore.getState().errorCode).toBe("RULE_ROLLBACK_INCOMPLETE");
    expect(useRulesStore.getState().currentFile?.syncStatus).toBe("sync-error");
    expect(useRulesStore.getState().availableFiles[0]?.syncStatus).toBe(
      "sync-error",
    );
    expect(useRulesStore.getState().syncVerificationPendingRuleIds).toContain(
      "claude-global",
    );
  });

  it("preserves per-rule unsaved drafts across forced inventory reloads and rule switching without clobbering unrelated rules", async () => {
    const codexFile = content({
      id: "codex-global",
      platformId: "codex",
      platformName: "Codex",
      name: "AGENTS.md",
      path: "/Users/test/.codex/AGENTS.md",
      content: "QA-ORIGINAL",
      syncStatus: "synced",
    });
    const importedFile = content({
      id: "project:imported-community-rule",
      platformId: "workspace",
      platformName: "Imported Rule",
      name: "AGENTS.md",
      path: "/Users/test/imported/AGENTS.md",
      group: "workspace",
      content: "# Imported from community",
      syncStatus: "synced",
    });

    const readMock = vi.fn(async (ruleId: string) => {
      if (ruleId === "codex-global") {
        return codexFile;
      }
      return importedFile;
    });
    const scanMock = vi.fn().mockResolvedValue([codexFile, importedFile]);
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([codexFile]),
          scan: scanMock,
          read: readMock,
        },
      },
    });

    await useRulesStore.getState().loadFiles();
    useRulesStore.getState().setDraftContent("QA-ORIGINAL\nQA-SECOND-DB");

    // Force-scanning inventory (as done after community rule import) must NOT clear Codex draft
    await useRulesStore
      .getState()
      .loadFiles({ force: true, selectInitial: false });
    expect(useRulesStore.getState().draftContent).toBe(
      "QA-ORIGINAL\nQA-SECOND-DB",
    );
    expect(useRulesStore.getState().unsavedDraftsByRuleId["codex-global"]).toBe(
      "QA-ORIGINAL\nQA-SECOND-DB",
    );

    // Switching to newly imported rule opens its content while keeping Codex draft in map
    await useRulesStore
      .getState()
      .selectRule("project:imported-community-rule");
    expect(useRulesStore.getState().currentFile?.id).toBe(
      "project:imported-community-rule",
    );
    expect(useRulesStore.getState().draftContent).toBe(
      "# Imported from community",
    );
    expect(useRulesStore.getState().unsavedDraftsByRuleId["codex-global"]).toBe(
      "QA-ORIGINAL\nQA-SECOND-DB",
    );

    // Switching back to Codex restores the unsaved draft verbatim
    await useRulesStore.getState().selectRule("codex-global");
    expect(useRulesStore.getState().currentFile?.id).toBe("codex-global");
    expect(useRulesStore.getState().draftContent).toBe(
      "QA-ORIGINAL\nQA-SECOND-DB",
    );

    // Clearing draft for an explicitly overwritten target does not affect unrelated rules
    useRulesStore
      .getState()
      .clearUnsavedDraft("project:imported-community-rule", {
        reloadIfSelected: true,
      });
    expect(useRulesStore.getState().draftContent).toBe(
      "QA-ORIGINAL\nQA-SECOND-DB",
    );
  });
});
