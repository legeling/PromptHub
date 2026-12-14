import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ManagedAgentSummary,
  RuleFileContent,
  RuleFileDescriptor,
} from "@prompthub/shared/types";
import { AgentRulesWorkspace } from "../../../src/renderer/components/agent/AgentRulesWorkspace";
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
    value,
  }: {
    ariaLabel: string;
    editable: boolean;
    onChange: (value: string) => void;
    value: string;
  }) => (
    <textarea
      aria-label={ariaLabel}
      readOnly={!editable}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

const claudeAgent: ManagedAgentSummary = {
  id: "claude",
  name: "Claude Code",
  icon: "claude",
  isCustom: false,
  isConfigured: true,
  isDetected: true,
  isPinned: false,
  status: "installed",
  paths: {
    root: "/Users/test/.claude-work",
    skills: "/Users/test/.claude-work/skills",
    rules: "/Users/test/.claude-work/CLAUDE.md",
    configFiles: [],
    configFileRelativePaths: [],
  },
  capabilities: {
    overview: { status: "supported" },
    provider: { status: "partial" },
    appearance: { status: "unsupported" },
    assets: { status: "partial" },
    configFiles: { status: "partial" },
    sessions: { status: "supported" },
    usage: { status: "supported" },
    maintenance: { status: "partial" },
  },
};

const cursorAgent: ManagedAgentSummary = {
  ...claudeAgent,
  id: "cursor",
  name: "Cursor",
  paths: {
    root: "/Users/test/.cursor",
    skills: "/Users/test/.cursor/skills",
    projectRules: ".cursor/rules/prompthub.mdc",
    configFiles: [],
    configFileRelativePaths: [],
  },
};

const qoderAgent: ManagedAgentSummary = {
  ...claudeAgent,
  id: "qoder",
  name: "Qoder",
  paths: {
    root: "/Users/test/.qoder",
    skills: "/Users/test/.qoder/skills",
    projectRules: "AGENTS.md",
    projectRuleKind: "workspace",
    configFiles: [],
    configFileRelativePaths: [],
  },
};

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
    description: "Claude global rules",
    path: "/Users/test/.claude-work/CLAUDE.md",
    exists: true,
    group: "assistant",
    ...overrides,
  };
}

function content(overrides: Partial<RuleFileContent> = {}): RuleFileContent {
  return {
    ...descriptor(overrides),
    content: "# Claude rules",
    versions: [],
    ...overrides,
  };
}

function resetRulesStore(): void {
  useRulesStore.setState({
    availableFiles: [],
    files: [],
    selectedRuleId: null,
    currentFile: null,
    conflictDialogRuleId: null,
    dismissedConflictRuleIds: [],
    searchQuery: "",
    draftContent: "",
    aiInstruction: "",
    aiSummary: null,
    isLoading: false,
    isSaving: false,
    isRewriting: false,
    error: null,
    hasLoadedFiles: false,
  });
}

describe("AgentRulesWorkspace", () => {
  beforeEach(() => {
    showToast.mockReset();
    resetRulesStore();
    useSettingsStore.setState({ disabledPlatformIds: [], skillProjects: [] });
  });

  it("selects by resolved path and reuses the complete Rules editor save flow", async () => {
    const selected = descriptor({
      id: "custom:claude-work",
      path: "/Users/test/.claude-work/CLAUDE.md",
    });
    const selectedContent = content({
      id: selected.id,
      path: selected.path,
    });
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [
        descriptor({ path: "/Users/test/.claude/CLAUDE.md" }),
        selected,
      ],
      files: [descriptor({ path: "/Users/test/.claude/CLAUDE.md" }), selected],
    });
    const save = vi.fn().mockImplementation(
      async (
        _ruleId: string,
        nextContent: string,
      ): Promise<RuleFileContent> => ({
        ...selectedContent,
        content: nextContent,
        versions: [
          {
            id: "saved-1",
            savedAt: "2026-07-30T10:00:00.000Z",
            content: nextContent,
            source: "manual-save",
          },
        ],
      }),
    );
    const { api } = installWindowMocks({
      api: {
        rules: {
          read: vi.fn().mockResolvedValue(selectedContent),
          save,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "en",
      });
    });

    const editor = await screen.findByRole("textbox", {
      name: "Rule Content",
    });
    expect(api.rules.read).toHaveBeenCalledWith("custom:claude-work");
    expect(editor).toHaveValue("# Claude rules");

    fireEvent.change(editor, { target: { value: "# Updated rules" } });
    fireEvent.click(
      screen.getByRole("button", { name: "Save and sync to target" }),
    );

    await waitFor(() => {
      expect(save).toHaveBeenCalledWith(
        "custom:claude-work",
        "# Updated rules",
      );
    });
    expect(showToast).toHaveBeenCalledWith("Saved successfully", "success");
  });

  it("does not render the previous Agent rule while the next file is loading", async () => {
    let resolveRead: ((value: RuleFileContent) => void) | undefined;
    const pendingRead = new Promise<RuleFileContent>((resolve) => {
      resolveRead = resolve;
    });
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [descriptor()],
      files: [descriptor()],
      selectedRuleId: "codex-global",
      currentFile: content({
        id: "codex-global",
        platformId: "codex",
        platformName: "Codex",
        name: "AGENTS.md",
        path: "/Users/test/.codex/AGENTS.md",
        content: "# Previous Codex rules",
      }),
      draftContent: "# Previous Codex rules",
    });
    installWindowMocks({
      api: {
        rules: {
          read: vi.fn().mockReturnValue(pendingRead),
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "en",
      });
    });

    expect(
      screen.queryByText("# Previous Codex rules"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("textbox", { name: "Rule Content" }),
    ).not.toBeInTheDocument();

    await act(async () => {
      resolveRead?.(content());
      await pendingRead;
    });

    expect(
      await screen.findByRole("textbox", { name: "Rule Content" }),
    ).toHaveValue("# Claude rules");
  });

  it("performs at most one automatic forced scan when the descriptor is missing", async () => {
    const scan = vi.fn().mockResolvedValue([descriptor()]);
    const { api } = installWindowMocks({
      api: {
        rules: {
          scan,
          read: vi.fn().mockResolvedValue(content()),
        },
      },
    });
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [],
      files: [],
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "en",
      });
    });

    expect(
      await screen.findByRole("textbox", { name: "Rule Content" }),
    ).toHaveValue("# Claude rules");
    expect(scan).toHaveBeenCalledTimes(1);
    expect(api.rules.read).toHaveBeenCalledWith("claude-global");

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("asks before creating a declared missing rule and opens the empty editor after confirmation", async () => {
    const missing = descriptor({ exists: false });
    const created = content({ exists: true, content: "" });
    let resolveSave: ((value: RuleFileContent) => void) | undefined;
    const pendingSave = new Promise<RuleFileContent>((resolve) => {
      resolveSave = resolve;
    });
    const read = vi.fn();
    const save = vi.fn().mockReturnValue(pendingSave);
    installWindowMocks({
      api: {
        rules: {
          read,
          save,
        },
      },
    });
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [missing],
      files: [],
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "en",
      });
    });

    expect(
      screen.getByRole("heading", { name: "Create CLAUDE.md?" }),
    ).toBeVisible();
    expect(screen.getByText(missing.path)).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Rule Content" })).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Create CLAUDE.md" }));

    expect(
      screen.getByRole("button", { name: "Creating CLAUDE.md..." }),
    ).toBeDisabled();
    await act(async () => {
      resolveSave?.(created);
      await pendingSave;
    });

    expect(
      await screen.findByRole("textbox", { name: "Rule Content" }),
    ).toHaveValue("");
    expect(save).toHaveBeenCalledWith("claude-global", "");
    expect(read).not.toHaveBeenCalled();
  });

  it("uses the Agent descriptor's canonical name instead of assuming AGENTS.md", async () => {
    const geminiAgent: ManagedAgentSummary = {
      ...claudeAgent,
      id: "gemini",
      name: "Gemini CLI",
      paths: {
        ...claudeAgent.paths,
        root: "/Users/test/.gemini",
        rules: "/Users/test/.gemini/GEMINI.md",
      },
    };
    const missingGemini = descriptor({
      id: "gemini-global",
      platformId: "gemini",
      platformName: "Gemini CLI",
      name: "GEMINI.md",
      path: "/Users/test/.gemini/GEMINI.md",
      exists: false,
    });
    const { api } = installWindowMocks();
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [missingGemini],
      files: [],
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={geminiAgent} />, {
        language: "en",
      });
    });

    expect(
      screen.getByRole("heading", { name: "Create GEMINI.md?" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Create GEMINI.md" }),
    ).toBeVisible();
    expect(screen.getByText(missingGemini.path)).toBeVisible();
    expect(api.rules.read).not.toHaveBeenCalled();
    expect(api.rules.save).not.toHaveBeenCalled();
  });

  it("keeps the missing-file prompt available after creation fails", async () => {
    const missing = descriptor({ exists: false });
    const save = vi.fn().mockRejectedValue(new Error("RULE_CREATE_FAILED"));
    installWindowMocks({ api: { rules: { save } } });
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [missing],
      files: [],
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "en",
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Create CLAUDE.md" }));

    expect(
      await screen.findByText(
        "The rules file could not be created. Try again.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Create CLAUDE.md" }),
    ).toBeEnabled();
    expect(screen.queryByRole("textbox", { name: "Rule Content" })).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("opens an existing empty rule without showing the creation prompt", async () => {
    const emptyRule = content({ content: "" });
    const read = vi.fn().mockResolvedValue(emptyRule);
    installWindowMocks({ api: { rules: { read } } });
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [descriptor()],
      files: [descriptor()],
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "en",
      });
    });

    expect(
      await screen.findByRole("textbox", { name: "Rule Content" }),
    ).toHaveValue("");
    expect(screen.queryByText("Create CLAUDE.md?")).toBeNull();
    expect(read).toHaveBeenCalledWith("claude-global");
  });

  it("keeps a missing rule scoped and retries only after an explicit action", async () => {
    const scan = vi.fn().mockResolvedValue([]);
    installWindowMocks({
      api: {
        rules: {
          scan,
        },
      },
    });
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [],
      files: [],
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "en",
      });
    });

    expect(
      await screen.findByText("No rules file was detected for this Agent."),
    ).toBeVisible();
    expect(scan).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await waitFor(() => {
      expect(scan).toHaveBeenCalledTimes(2);
    });
  });

  it("loads the Rules inventory once and reads only the current Agent rule", async () => {
    const unrelated = descriptor({
      id: "gemini-global",
      platformId: "gemini",
      platformName: "Gemini CLI",
      name: "GEMINI.md",
      path: "/Users/test/.gemini/GEMINI.md",
    });
    const list = vi.fn().mockResolvedValue([unrelated, descriptor()]);
    const read = vi.fn().mockImplementation(async (ruleId: string) => {
      if (ruleId !== "claude-global") {
        throw new Error(`Unexpected unrelated Rule read: ${ruleId}`);
      }
      return content();
    });
    const { api } = installWindowMocks({
      api: {
        rules: {
          list,
          read,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "en",
      });
    });

    expect(
      await screen.findByRole("textbox", { name: "Rule Content" }),
    ).toHaveValue("# Claude rules");
    expect(list).toHaveBeenCalledTimes(1);
    expect(api.rules.read).toHaveBeenCalledWith("claude-global");
    expect(api.rules.read).toHaveBeenCalledTimes(1);
  });

  it("registers and creates a Cursor project rule from the selected project", async () => {
    const cursorDescriptor = descriptor({
      id: "project:docs.cursor",
      platformId: "cursor",
      platformName: "Docs / Cursor",
      name: "prompthub.mdc",
      path: "/workspace/docs/.cursor/rules/prompthub.mdc",
      targetPath: "/workspace/docs/.cursor/rules/prompthub.mdc",
      projectRootPath: "/workspace/docs",
      exists: false,
      group: "workspace",
    });
    const created = content({
      ...cursorDescriptor,
      exists: true,
      content: "",
    });
    useSettingsStore.setState({
      skillProjects: [
        {
          id: "docs",
          name: "Docs",
          rootPath: "/workspace/docs",
          scanPaths: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    useRulesStore.setState({ hasLoadedFiles: true });
    const addProject = vi.fn().mockResolvedValue(cursorDescriptor);
    const read = vi.fn().mockResolvedValue({
      ...created,
      exists: false,
    });
    const save = vi.fn().mockResolvedValue(created);
    installWindowMocks({
      api: {
        rules: {
          addProject,
          list: vi.fn().mockResolvedValue([cursorDescriptor]),
          read,
          save,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={cursorAgent} />, {
        language: "en",
      });
    });

    expect(screen.getByLabelText("Select project")).toHaveValue("docs");
    expect(
      screen.getByRole("heading", { name: "Create prompthub.mdc?" }),
    ).toBeVisible();
    expect(addProject).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: "Create prompthub.mdc" }),
    );

    await waitFor(() => {
      expect(addProject).toHaveBeenCalledWith({
        id: "docs.cursor",
        kind: "cursor",
        name: "Docs",
        rootPath: "/workspace/docs",
      });
      expect(save).toHaveBeenCalledWith("project:docs.cursor", "");
    });
    expect(
      await screen.findByRole("textbox", { name: "Rule Content" }),
    ).toHaveValue("");
  });

  it("reuses a registered AGENTS.md project rule for Qoder", async () => {
    const qoderDescriptor = descriptor({
      id: "project:docs",
      platformId: "workspace",
      platformName: "Docs",
      name: "AGENTS.md",
      path: "/workspace/docs/AGENTS.md",
      targetPath: "/workspace/docs/AGENTS.md",
      projectRootPath: "/workspace/docs",
      exists: true,
      group: "workspace",
    });
    useSettingsStore.setState({
      skillProjects: [
        {
          id: "docs",
          name: "Docs",
          rootPath: "/workspace/docs",
          scanPaths: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [qoderDescriptor],
    });
    const read = vi.fn().mockResolvedValue(
      content({
        ...qoderDescriptor,
        content: "# Shared project guidance\n",
      }),
    );
    installWindowMocks({ api: { rules: { read } } });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={qoderAgent} />, {
        language: "en",
      });
    });

    expect(
      await screen.findByRole("textbox", { name: "Rule Content" }),
    ).toHaveValue("# Shared project guidance\n");
    expect(read).toHaveBeenCalledWith("project:docs");
  });

  it("shows a scoped read failure and retries the known descriptor without rescanning", async () => {
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [descriptor()],
      files: [descriptor()],
      selectedRuleId: "claude-global",
      currentFile: null,
      error: "RULE_READ_FAILED",
    });
    const read = vi.fn().mockResolvedValue(content());
    const scan = vi.fn();
    installWindowMocks({
      api: {
        rules: {
          read,
          scan,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "en",
      });
    });

    expect(
      screen.getByText("Asset inventory could not be loaded."),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(
      await screen.findByRole("textbox", { name: "Rule Content" }),
    ).toHaveValue("# Claude rules");
    expect(read).toHaveBeenCalledTimes(1);
    expect(scan).not.toHaveBeenCalled();
  });

  it("shows an initial descriptor failure instead of an endless loading state", async () => {
    const list = vi.fn().mockRejectedValue(new Error("RULE_LIST_FAILED"));
    const scan = vi.fn().mockResolvedValue([]);
    installWindowMocks({ api: { rules: { list, scan } } });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "en",
      });
    });

    expect(
      await screen.findByText("Asset inventory could not be loaded."),
    ).toBeVisible();
    expect(screen.queryByText("Loading Rules...")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      await Promise.resolve();
    });
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it("supports custom platform fallback, Windows path normalization, and unavailable Agents", async () => {
    const customAgent: ManagedAgentSummary = {
      ...claudeAgent,
      id: "team-agent",
      name: "Team Agent",
      isCustom: true,
      paths: {
        ...claudeAgent.paths,
        rules: "C:\\Users\\Test\\.team\\AGENTS.md\\",
      },
    };
    const customDescriptor = descriptor({
      id: "custom:team-agent",
      platformId: "custom:team-agent",
      platformName: "Team Agent",
      name: "AGENTS.md",
      path: "c:/users/test/.team/agents.md",
    });
    const customContent = content({
      ...customDescriptor,
      content: "# Team rules",
    });
    useRulesStore.setState({
      hasLoadedFiles: true,
      availableFiles: [
        descriptor({
          id: "project:team",
          platformId: "workspace",
          path: customDescriptor.path,
        }),
        customDescriptor,
      ],
      files: [
        descriptor({
          id: "project:team",
          platformId: "workspace",
          path: customDescriptor.path,
        }),
        customDescriptor,
      ],
      selectedRuleId: customDescriptor.id,
      currentFile: customContent,
      draftContent: customContent.content,
    });
    installWindowMocks();

    const view = await renderWithI18n(
      <AgentRulesWorkspace agent={customAgent} />,
      { language: "en" },
    );

    expect(screen.getByRole("textbox", { name: "Rule Content" })).toHaveValue(
      "# Team rules",
    );

    view.rerender(
      <AgentRulesWorkspace
        agent={{
          ...customAgent,
          paths: {
            ...customAgent.paths,
            rules: "/different/custom/path/AGENTS.md",
          },
        }}
      />,
    );
    expect(screen.getByRole("textbox", { name: "Rule Content" })).toHaveValue(
      "# Team rules",
    );

    view.rerender(
      <AgentRulesWorkspace
        agent={{
          ...customAgent,
          paths: { ...customAgent.paths, rules: undefined },
        }}
      />,
    );
    expect(screen.getByText("Not available")).toBeVisible();
  });

  it("shows Global Rules by default and switches to Project Rules for dual-scope Cursor agents", async () => {
    const dualScopeCursor: ManagedAgentSummary = {
      ...cursorAgent,
      paths: {
        ...cursorAgent.paths,
        rules: "/Users/test/.cursor/rules/prompthub.mdc",
        projectRules: ".cursor/rules/prompthub.mdc",
        projectRuleKind: "cursor",
      },
    };
    const globalCursorDescriptor = descriptor({
      id: "cursor-global",
      platformId: "cursor",
      platformName: "Cursor",
      name: "prompthub.mdc",
      path: "/Users/test/.cursor/rules/prompthub.mdc",
      targetPath: "/Users/test/.cursor/rules/prompthub.mdc",
      exists: true,
      group: "assistant",
    });
    const globalCursorContent = content({
      ...globalCursorDescriptor,
      content: "# Cursor global rule",
    });
    useSettingsStore.setState({
      skillProjects: [
        {
          id: "docs",
          name: "Docs",
          rootPath: "/workspace/docs",
          scanPaths: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([globalCursorDescriptor]),
          read: vi.fn().mockResolvedValue(globalCursorContent),
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={dualScopeCursor} />, {
        language: "en",
      });
    });

    expect(
      screen.getByRole("tab", { name: "Global Rules" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(
      await screen.findByRole("textbox", { name: "Rule Content" }),
    ).toHaveValue("# Cursor global rule");

    fireEvent.click(screen.getByRole("tab", { name: "Project Rules" }));
    expect(
      screen.getByRole("tab", { name: "Project Rules" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getByLabelText("Select project")).toHaveValue("docs");
  });

  it("offers one-click creation for missing cursor-global rules on initial setup", async () => {
    const dualScopeCursor: ManagedAgentSummary = {
      ...cursorAgent,
      isDetected: true,
      paths: {
        ...cursorAgent.paths,
        rules: "/Users/test/.cursor/rules/prompthub.mdc",
        projectRules: ".cursor/rules/prompthub.mdc",
        projectRuleKind: "cursor",
      },
    };
    const createdCursorRule = content({
      id: "cursor-global",
      platformId: "cursor",
      platformName: "Cursor",
      name: "prompthub.mdc",
      path: "/Users/test/.cursor/rules/prompthub.mdc",
      targetPath: "/Users/test/.cursor/rules/prompthub.mdc",
      exists: true,
      content: "",
    });
    const scan = vi.fn().mockResolvedValue([]);
    const save = vi.fn().mockResolvedValue(createdCursorRule);
    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([]),
          scan,
          save,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={dualScopeCursor} />, {
        language: "en",
      });
    });

    expect(
      await screen.findByRole("heading", { name: "Create prompthub.mdc?" }),
    ).toBeVisible();
    expect(
      screen.getByText("/Users/test/.cursor/rules/prompthub.mdc"),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Create prompthub.mdc" }),
    );

    await waitFor(() => {
      expect(save).toHaveBeenCalledWith("cursor-global", "");
    });
    expect(
      await screen.findByRole("textbox", { name: "Rule Content" }),
    ).toHaveValue("");
  });

  it("preserves unsaved drafts per scope when switching back and forth between Global Rules and Project Rules", async () => {
    const dualScopeCursor: ManagedAgentSummary = {
      ...cursorAgent,
      paths: {
        ...cursorAgent.paths,
        rules: "/Users/test/.cursor/rules/prompthub.mdc",
        projectRules: ".cursor/rules/prompthub.mdc",
        projectRuleKind: "cursor",
      },
    };
    const globalCursorDescriptor = descriptor({
      id: "cursor-global",
      platformId: "cursor",
      platformName: "Cursor",
      name: "prompthub.mdc",
      path: "/Users/test/.cursor/rules/prompthub.mdc",
      targetPath: "/Users/test/.cursor/rules/prompthub.mdc",
      exists: true,
      group: "assistant",
    });
    const projectCursorDescriptor = descriptor({
      id: "project:docs.cursor",
      platformId: "cursor",
      platformName: "Docs / Cursor",
      name: "prompthub.mdc",
      path: "/workspace/docs/.cursor/rules/prompthub.mdc",
      targetPath: "/workspace/docs/.cursor/rules/prompthub.mdc",
      projectRootPath: "/workspace/docs",
      exists: true,
      group: "workspace",
    });
    let savedGlobalText = "# Saved global rule";
    let savedProjectText = "# Saved project rule";

    useSettingsStore.setState({
      skillProjects: [
        {
          id: "docs",
          name: "Docs",
          rootPath: "/workspace/docs",
          scanPaths: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });
    const save = vi.fn().mockImplementation(
      async (ruleId: string, nextContent: string): Promise<RuleFileContent> => {
        if (ruleId === "project:docs.cursor") {
          savedProjectText = nextContent;
          return content({
            ...projectCursorDescriptor,
            content: savedProjectText,
          });
        }
        savedGlobalText = nextContent;
        return content({
          ...globalCursorDescriptor,
          content: savedGlobalText,
        });
      },
    );
    const read = vi.fn().mockImplementation(async (ruleId: string) => {
      if (ruleId === "project:docs.cursor") {
        return content({
          ...projectCursorDescriptor,
          content: savedProjectText,
        });
      }
      return content({
        ...globalCursorDescriptor,
        content: savedGlobalText,
      });
    });
    installWindowMocks({
      api: {
        rules: {
          list: vi
            .fn()
            .mockResolvedValue([
              globalCursorDescriptor,
              projectCursorDescriptor,
            ]),
          read,
          save,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={dualScopeCursor} />, {
        language: "en",
      });
    });

    const globalEditor = await screen.findByRole("textbox", {
      name: "Rule Content",
    });
    expect(globalEditor).toHaveValue("# Saved global rule");
    fireEvent.change(globalEditor, {
      target: { value: "# Unsaved global draft" },
    });
    expect(globalEditor).toHaveValue("# Unsaved global draft");

    // 切到项目规则并编辑项目未保存草稿
    fireEvent.click(screen.getByRole("tab", { name: "Project Rules" }));
    await waitFor(() => {
      expect(
        screen.getByRole("textbox", { name: "Rule Content" }),
      ).toHaveValue("# Saved project rule");
    });
    const projectEditor = screen.getByRole("textbox", { name: "Rule Content" });
    fireEvent.change(projectEditor, {
      target: { value: "# Unsaved project draft" },
    });
    expect(projectEditor).toHaveValue("# Unsaved project draft");

    // 切回全局规则：全局未保存草稿完整保留，未被旧正文覆盖
    fireEvent.click(screen.getByRole("tab", { name: "Global Rules" }));
    await waitFor(() => {
      expect(
        screen.getByRole("textbox", { name: "Rule Content" }),
      ).toHaveValue("# Unsaved global draft");
    });

    // 再切回项目规则：项目未保存草稿也完整保留，保存成功后清理该草稿缓存
    fireEvent.click(screen.getByRole("tab", { name: "Project Rules" }));
    await waitFor(() => {
      expect(
        screen.getByRole("textbox", { name: "Rule Content" }),
      ).toHaveValue("# Unsaved project draft");
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Save and sync to target" }),
    );
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith(
        "project:docs.cursor",
        "# Unsaved project draft",
      );
    });

    // 保存后切出再切回，读取到的是最新已保存内容而非旧草稿
    savedProjectText = "# Reloaded latest project content";
    fireEvent.click(screen.getByRole("tab", { name: "Global Rules" }));
    await waitFor(() => {
      expect(
        screen.getByRole("textbox", { name: "Rule Content" }),
      ).toHaveValue("# Unsaved global draft");
    });
    fireEvent.click(screen.getByRole("tab", { name: "Project Rules" }));
    await waitFor(() => {
      expect(
        screen.getByRole("textbox", { name: "Rule Content" }),
      ).toHaveValue("# Reloaded latest project content");
    });
  });

  it("blocks automatic non-readonly import after Create CLAUDE.md fails with rollback incomplete and shows readonly verification view", async () => {
    const missingClaude = descriptor({
      exists: false,
      syncStatus: "target-missing",
    });
    const rollbackError = Object.assign(
      new Error(
        "qa-db-failure (rollback incomplete: EEXIST: blocked; preserved target file at /Users/test/.claude/CLAUDE.md)",
      ),
      {
        code: "RULE_ROLLBACK_INCOMPLETE",
        rollbackIncomplete: true,
        targetPath: missingClaude.path,
      },
    );
    const read = vi
      .fn()
      // 1. Readonly refresh immediately after failed create -> empty file exists on disk with 0 history
      .mockResolvedValueOnce(
        content({
          ...missingClaude,
          exists: true,
          managedExists: false,
          syncStatus: "synced",
          content: "",
          versions: [],
        }),
      )
      // 2. User clicks "Recheck status" after clearing fault -> still unmanaged empty file -> opens conflict dialog
      .mockResolvedValueOnce(
        content({
          ...missingClaude,
          exists: true,
          managedExists: false,
          syncStatus: "synced",
          content: "",
          targetFingerprint: "v1:present:empty",
          versions: [],
        }),
      );
    const save = vi
      .fn()
      .mockRejectedValueOnce(rollbackError)
      .mockResolvedValueOnce(
        content({
          ...missingClaude,
          exists: true,
          managedExists: true,
          syncStatus: "synced",
          content: "",
          versions: [
            {
              id: "v1",
              savedAt: "2026-12-14T00:00:00.000Z",
              content: "",
              source: "create",
            },
          ],
        }),
      );

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([missingClaude]),
          read,
          save,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "zh",
      });
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "创建 CLAUDE.md" }),
    );

    // Must enter readonly verification view directly, NEVER auto-call non-readonly read()
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("同步状态待核对");
    });
    expect(
      screen.getByText("保存失败，目标文件可能已更新，请先核对内容"),
    ).toBeInTheDocument();
    expect(screen.queryByText("无法加载资产清单。")).toBeNull();
    expect(screen.queryByText("无法创建规则文件，请重试。")).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith("claude-global", { readonly: true });
    expect(useRulesStore.getState().availableFiles[0]?.syncStatus).toBe(
      "sync-error",
    );
    expect(useRulesStore.getState().files[0]?.syncStatus).toBe("sync-error");

    // Clicking "重新核对" opens explicit confirmation dialog without silent import
    fireEvent.click(screen.getByRole("button", { name: "重新核对" }));
    const dialog = await screen.findByRole("dialog");
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenNthCalledWith(2, "claude-global", {
      readonly: true,
    });
    expect(useRulesStore.getState().currentFile?.versions).toEqual([]);

    // Explicit overwrite confirmation writes v1
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "覆盖外部文件（保存我的修改）",
      }),
    );
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "目标文件与 PromptHub 一致",
    );
  });

  it("shows readonly verification view even when readonly refresh also fails after Create CLAUDE.md rollback incomplete", async () => {
    const missingClaude = descriptor({
      exists: false,
      syncStatus: "target-missing",
    });
    const rollbackError = Object.assign(
      new Error(
        "qa-db-failure (rollback incomplete: EACCES: permission denied; preserved target file at /Users/test/.claude/CLAUDE.md)",
      ),
      {
        code: "RULE_ROLLBACK_INCOMPLETE",
        rollbackIncomplete: true,
        targetPath: missingClaude.path,
      },
    );
    const read = vi.fn().mockRejectedValueOnce(new Error("EACCES read failed"));
    const save = vi.fn().mockRejectedValueOnce(rollbackError);

    installWindowMocks({
      api: {
        rules: {
          list: vi.fn().mockResolvedValue([missingClaude]),
          read,
          save,
        },
      },
    });

    await act(async () => {
      await renderWithI18n(<AgentRulesWorkspace agent={claudeAgent} />, {
        language: "zh",
      });
    });

    fireEvent.click(
      await screen.findByRole("button", { name: "创建 CLAUDE.md" }),
    );

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("同步状态待核对");
    });
    expect(
      screen.getByText("保存失败，目标文件可能已更新，请先核对内容"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "重新核对" }),
    ).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith("claude-global", { readonly: true });
  });
});
