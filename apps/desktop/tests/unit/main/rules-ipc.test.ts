/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const handleMock = vi.fn();
const listCachedRuleDescriptorsMock = vi.fn();
const listRuleDescriptorsMock = vi.fn();
const scanRuleDescriptorsMock = vi.fn();
const readRuleContentMock = vi.fn();
const saveRuleContentMock = vi.fn();
const resolveRuleConflictMock = vi.fn();
const createProjectRuleMock = vi.fn();
const scanProjectRulesMock = vi.fn();
const importScannedProjectRulesMock = vi.fn();
const removeProjectRuleMock = vi.fn();
const removeMissingProjectRulesMock = vi.fn();
const importRuleBackupRecordsMock = vi.fn();
const rewriteRuleWithAiMock = vi.fn();

vi.mock("electron", () => ({
  ipcMain: {
    handle: handleMock,
  },
}));

vi.mock("../../../src/main/services/rules-workspace", () => ({
  listCachedRuleDescriptors: listCachedRuleDescriptorsMock,
  listRuleDescriptors: listRuleDescriptorsMock,
  scanRuleDescriptors: scanRuleDescriptorsMock,
  readRuleContent: readRuleContentMock,
  saveRuleContent: saveRuleContentMock,
  resolveRuleConflict: resolveRuleConflictMock,
  createProjectRule: createProjectRuleMock,
  scanProjectRules: scanProjectRulesMock,
  importScannedProjectRules: importScannedProjectRulesMock,
  removeProjectRule: removeProjectRuleMock,
  removeMissingProjectRules: removeMissingProjectRulesMock,
  importRuleBackupRecords: importRuleBackupRecordsMock,
}));

vi.mock("@prompthub/core", () => ({
  rewriteRuleWithAi: rewriteRuleWithAiMock,
}));

type RegisteredHandlers = Record<string, (...args: unknown[]) => Promise<unknown>>;

async function setupRulesIpc() {
  vi.resetModules();
  handleMock.mockReset();

  const [{ registerRulesIPC }, { IPC_CHANNELS }] = await Promise.all([
    import("../../../src/main/ipc/rules.ipc"),
    import("@prompthub/shared/constants/ipc-channels"),
  ]);

  registerRulesIPC();

  const handlers = Object.fromEntries(
    handleMock.mock.calls.map(([channel, handler]) => [channel, handler]),
  ) as RegisteredHandlers;

  return { handlers, IPC_CHANNELS };
}

describe("rules IPC", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listCachedRuleDescriptorsMock.mockReset();
    listRuleDescriptorsMock.mockReset();
    scanRuleDescriptorsMock.mockReset();
    readRuleContentMock.mockReset();
    saveRuleContentMock.mockReset();
    resolveRuleConflictMock.mockReset();
    createProjectRuleMock.mockReset();
    scanProjectRulesMock.mockReset();
    importScannedProjectRulesMock.mockReset();
    removeProjectRuleMock.mockReset();
    removeMissingProjectRulesMock.mockReset();
    importRuleBackupRecordsMock.mockReset();
    rewriteRuleWithAiMock.mockReset();
  });

  it("registers list/read/save handlers and forwards valid payloads", async () => {
    listCachedRuleDescriptorsMock.mockResolvedValue([
      { id: "claude-global", platformId: "claude", path: "/tmp/CLAUDE.md" },
    ]);
    scanRuleDescriptorsMock.mockResolvedValue([
      { id: "claude-global", platformId: "claude", path: "/tmp/CLAUDE.md" },
    ]);
    readRuleContentMock.mockResolvedValue({ id: "claude-global", content: "# Claude" });
    saveRuleContentMock.mockResolvedValue({ id: "claude-global", content: "# Saved" });

    const { handlers, IPC_CHANNELS } = await setupRulesIpc();

    await expect(handlers[IPC_CHANNELS.RULES_LIST](null)).resolves.toEqual([
      expect.objectContaining({ id: "claude-global" }),
    ]);
    await expect(handlers[IPC_CHANNELS.RULES_SCAN](null)).resolves.toEqual([
      expect.objectContaining({ id: "claude-global" }),
    ]);
    await expect(handlers[IPC_CHANNELS.RULES_READ](null, "claude-global")).resolves.toEqual(
      expect.objectContaining({ content: "# Claude" }),
    );
    await expect(handlers[IPC_CHANNELS.RULES_SAVE](null, "claude-global", "# Saved")).resolves.toEqual(
      expect.objectContaining({ content: "# Saved" }),
    );

    expect(readRuleContentMock).toHaveBeenCalledWith("claude-global");
    expect(saveRuleContentMock).toHaveBeenCalledWith("claude-global", "# Saved", {
      rejectOutOfSync: true,
    });
    expect(listCachedRuleDescriptorsMock).toHaveBeenCalledTimes(1);
    expect(scanRuleDescriptorsMock).toHaveBeenCalledTimes(1);
  });

  it("supports forceOverwrite option and returns structured conflict payload on RuleOutOfSyncError", async () => {
    const conflictDescriptor = {
      id: "claude-global",
      platformId: "claude",
      platformName: "Claude Code",
      platformIcon: "Bot",
      platformDescription: "Claude rules",
      name: "CLAUDE.md",
      description: "Claude global rules",
      path: "/tmp/CLAUDE.md",
      exists: true,
      group: "assistant",
      syncStatus: "out-of-sync",
    };
    saveRuleContentMock
      .mockRejectedValueOnce({
        code: "RULE_OUT_OF_SYNC",
        ruleId: "claude-global",
        targetPath: "/tmp/CLAUDE.md",
        targetContent: "# External latest",
        targetFingerprint: "v1:present:fp1",
        descriptor: conflictDescriptor,
      })
      .mockResolvedValueOnce({
        id: "claude-global",
        content: "# Forced draft",
        syncStatus: "synced",
      });

    const { handlers, IPC_CHANNELS } = await setupRulesIpc();

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](null, "claude-global", "# Draft"),
    ).resolves.toEqual({
      conflict: true,
      code: "RULE_OUT_OF_SYNC",
      ruleId: "claude-global",
      targetPath: "/tmp/CLAUDE.md",
      syncStatus: "out-of-sync",
      targetContent: "# External latest",
      targetFingerprint: "v1:present:fp1",
      descriptor: conflictDescriptor,
    });
    expect(saveRuleContentMock).toHaveBeenNthCalledWith(
      1,
      "claude-global",
      "# Draft",
      { rejectOutOfSync: true },
    );

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](
        null,
        "claude-global",
        "# Forced draft",
        { forceOverwrite: true, expectedTargetFingerprint: "v1:present:fp1" },
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        id: "claude-global",
        content: "# Forced draft",
        syncStatus: "synced",
      }),
    );
    expect(saveRuleContentMock).toHaveBeenNthCalledWith(
      2,
      "claude-global",
      "# Forced draft",
      {
        rejectOutOfSync: false,
        expectedTargetFingerprint: "v1:present:fp1",
      },
    );

    readRuleContentMock.mockResolvedValueOnce({
      id: "claude-global",
      content: "# Managed",
      targetContent: "# Fresh external",
      targetFingerprint: "v1:present:fp2",
    });
    await expect(
      handlers[IPC_CHANNELS.RULES_READ](null, "claude-global", {
        readonly: true,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        targetContent: "# Fresh external",
        targetFingerprint: "v1:present:fp2",
      }),
    );
    expect(readRuleContentMock).toHaveBeenCalledWith("claude-global", {
      readonly: true,
    });
  });

  it("rejects invalid save, rewrite, addProject, removeProject, and import payloads", async () => {
    const { handlers, IPC_CHANNELS } = await setupRulesIpc();

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](null, "invalid-id", "# Saved"),
    ).rejects.toThrow("rules:save requires a valid ruleId");

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](null, "claude-global", 123),
    ).rejects.toThrow("rules:save requires a string content");

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](null, "claude-global", "# Saved", null),
    ).rejects.toThrow("rules:save options must be an object");

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](null, "claude-global", "# Saved", []),
    ).rejects.toThrow("rules:save options must be an object");

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](
        null,
        "claude-global",
        "# Saved",
        new Date(),
      ),
    ).rejects.toThrow("rules:save options must be an object");

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](
        null,
        "claude-global",
        "# Saved",
        new Map(),
      ),
    ).rejects.toThrow("rules:save options must be an object");

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](
        null,
        "claude-global",
        "# Saved",
        new Set(),
      ),
    ).rejects.toThrow("rules:save options must be an object");

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](null, "claude-global", "# Saved", {
        forceOverwrite: "yes",
      }),
    ).rejects.toThrow("rules:save options.forceOverwrite must be a boolean");

    await expect(
      handlers[IPC_CHANNELS.RULES_SAVE](null, "claude-global", "# Saved", {
        expectedTargetFingerprint: "   ",
      }),
    ).rejects.toThrow(
      "rules:save options.expectedTargetFingerprint must be a non-empty string",
    );

    await expect(
      handlers[IPC_CHANNELS.RULES_READ](null, "invalid-id"),
    ).rejects.toThrow("rules:read requires a valid ruleId");

    await expect(
      handlers[IPC_CHANNELS.RULES_READ](null, "claude-global", new Date()),
    ).rejects.toThrow("rules:read options must be an object");

    await expect(
      handlers[IPC_CHANNELS.RULES_READ](null, "claude-global", {
        readonly: "yes",
      }),
    ).rejects.toThrow("rules:read options.readonly must be a boolean");

    await expect(
      handlers[IPC_CHANNELS.RULES_REWRITE](null, { instruction: 123 }),
    ).rejects.toThrow("rules:rewrite requires an instruction payload");

    await expect(
      handlers[IPC_CHANNELS.RULES_ADD_PROJECT](null, { name: "Docs" }),
    ).rejects.toThrow("rules:addProject requires name and rootPath");

    await expect(
      handlers[IPC_CHANNELS.RULES_REMOVE_PROJECT](null, ""),
    ).rejects.toThrow("rules:removeProject requires a project id");

    await expect(
      handlers[IPC_CHANNELS.RULES_IMPORT_RECORDS](null, { bad: true }),
    ).rejects.toThrow("rules:importRecords requires an array payload");

    await expect(
      handlers[IPC_CHANNELS.RULES_RESOLVE_CONFLICT](null, "", "use-target"),
    ).rejects.toThrow("rules:resolveConflict requires a ruleId");

    await expect(
      handlers[IPC_CHANNELS.RULES_RESOLVE_CONFLICT](null, "claude-global", "bad"),
    ).rejects.toThrow("rules:resolveConflict requires a valid strategy");

    await expect(
      handlers[IPC_CHANNELS.RULES_RESOLVE_CONFLICT](
        null,
        "claude-global",
        "use-managed",
        new Date(),
      ),
    ).rejects.toThrow("rules:resolveConflict options must be an object");

    await expect(
      handlers[IPC_CHANNELS.RULES_RESOLVE_CONFLICT](
        null,
        "claude-global",
        "use-managed",
        { expectedTargetFingerprint: "   " },
      ),
    ).rejects.toThrow(
      "rules:resolveConflict options.expectedTargetFingerprint must be a non-empty string",
    );
  });

  it("resolves rule conflicts through workspace services", async () => {
    resolveRuleConflictMock.mockResolvedValue({
      id: "project:docs-site",
      content: "# External",
      syncStatus: "synced",
    });
    const { handlers, IPC_CHANNELS } = await setupRulesIpc();

    await expect(
      handlers[IPC_CHANNELS.RULES_RESOLVE_CONFLICT](
        null,
        "project:docs-site",
        "use-target",
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        id: "project:docs-site",
        syncStatus: "synced",
      }),
    );

    expect(resolveRuleConflictMock).toHaveBeenCalledWith(
      "project:docs-site",
      "use-target",
    );

    resolveRuleConflictMock.mockRejectedValueOnce({
      code: "RULE_OUT_OF_SYNC",
      ruleId: "project:docs-site",
      targetPath: "/tmp/docs-site/AGENTS.md",
      targetContent: "# Newer external",
      targetFingerprint: "v1:present:newer",
    });
    await expect(
      handlers[IPC_CHANNELS.RULES_RESOLVE_CONFLICT](
        null,
        "project:docs-site",
        "use-managed",
        { expectedTargetFingerprint: "v1:present:shown" },
      ),
    ).resolves.toEqual({
      conflict: true,
      code: "RULE_OUT_OF_SYNC",
      ruleId: "project:docs-site",
      targetPath: "/tmp/docs-site/AGENTS.md",
      syncStatus: "out-of-sync",
      targetContent: "# Newer external",
      targetFingerprint: "v1:present:newer",
      descriptor: undefined,
    });
    expect(resolveRuleConflictMock).toHaveBeenLastCalledWith(
      "project:docs-site",
      "use-managed",
      { expectedTargetFingerprint: "v1:present:shown" },
    );
  });

  it("creates and removes project rules through workspace services", async () => {
    createProjectRuleMock.mockResolvedValue({ id: "project:docs-site", platformName: "Docs Site" });
    removeProjectRuleMock.mockResolvedValue(undefined);

    const { handlers, IPC_CHANNELS } = await setupRulesIpc();

    await expect(
      handlers[IPC_CHANNELS.RULES_ADD_PROJECT](null, {
        id: "docs-site",
        name: "Docs Site",
        rootPath: "/tmp/docs-site",
      }),
    ).resolves.toEqual(expect.objectContaining({ id: "project:docs-site" }));

    await expect(
      handlers[IPC_CHANNELS.RULES_REMOVE_PROJECT](null, "docs-site"),
    ).resolves.toEqual({ success: true });

    expect(createProjectRuleMock).toHaveBeenCalledWith({
      id: "docs-site",
      name: "Docs Site",
      rootPath: "/tmp/docs-site",
    });
    expect(removeProjectRuleMock).toHaveBeenCalledWith("docs-site");
  });

  it("validates and removes missing project rules through workspace services", async () => {
    removeMissingProjectRulesMock.mockResolvedValue({
      removed: ["project:missing"],
      skipped: [],
      failed: [],
    });
    const { handlers, IPC_CHANNELS } = await setupRulesIpc();

    await expect(
      handlers[IPC_CHANNELS.RULES_REMOVE_MISSING_PROJECTS](
        null,
        "project:missing",
      ),
    ).rejects.toThrow("rules:removeMissingProjects requires string ids");
    await expect(
      handlers[IPC_CHANNELS.RULES_REMOVE_MISSING_PROJECTS](
        null,
        ["project:missing", 42],
      ),
    ).rejects.toThrow("rules:removeMissingProjects requires string ids");
    await expect(
      handlers[IPC_CHANNELS.RULES_REMOVE_MISSING_PROJECTS](
        null,
        ["project:missing"],
      ),
    ).resolves.toEqual({
      removed: ["project:missing"],
      skipped: [],
      failed: [],
    });
    expect(removeMissingProjectRulesMock).toHaveBeenCalledWith([
      "project:missing",
    ]);
  });

  it("imports backup records through workspace services", async () => {
    importRuleBackupRecordsMock.mockResolvedValue(undefined);
    const { handlers, IPC_CHANNELS } = await setupRulesIpc();

    const records = [
      {
        id: "gemini-global",
        platformId: "gemini",
        platformName: "Gemini CLI",
        platformIcon: "gemini",
        platformDescription: "Gemini rules",
        name: "GEMINI.md",
        description: "Gemini global rule file",
        path: "/Users/test/.gemini/GEMINI.md",
        content: "# Gemini rules",
        versions: [],
      },
    ];

    await expect(
      handlers[IPC_CHANNELS.RULES_IMPORT_RECORDS](null, records, { replace: true }),
    ).resolves.toEqual({ success: true });

    expect(importRuleBackupRecordsMock).toHaveBeenCalledWith(records, { replace: true });
  });

  it("rewrites rules through AI when a valid payload is provided", async () => {
    rewriteRuleWithAiMock.mockResolvedValue({
      content: "# Rewritten rule",
      summary: "AI rewrite generated a new draft.",
    });
    const { handlers, IPC_CHANNELS } = await setupRulesIpc();

    await expect(
      handlers[IPC_CHANNELS.RULES_REWRITE](null, {
        instruction: "Tighten the wording",
        currentContent: "# Old rule",
        fileName: "CLAUDE.md",
        platformName: "Claude Code",
        aiConfig: {
          apiKey: "test-key",
          apiUrl: "https://api.openai.com/v1",
          model: "gpt-4o-mini",
          provider: "openai",
        },
      }),
    ).resolves.toEqual({
      content: "# Rewritten rule",
      summary: "AI rewrite generated a new draft.",
    });

    expect(rewriteRuleWithAiMock).toHaveBeenCalledWith(
      expect.objectContaining({
        instruction: "Tighten the wording",
        currentContent: "# Old rule",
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
  });

  it("validates and forwards rules:scanProject and rules:importScannedProject payloads", async () => {
    scanProjectRulesMock.mockResolvedValue({
      projectRootPath: "/tmp/acme",
      candidates: [
        {
          relativePath: ".claude/rules/api.md",
          targetPath: "/tmp/acme/.claude/rules/api.md",
          platformId: "claude",
          platformName: "Claude Code",
          platformIcon: "Sparkles",
          format: "md",
          status: "new",
        },
      ],
    });
    importScannedProjectRulesMock.mockResolvedValue({
      projectRootPath: "/tmp/acme",
      imported: [
        {
          id: "project:imported-1",
          platformId: "claude",
          name: ".claude/rules/api.md",
        },
      ],
      skipped: [],
    });

    const { handlers, IPC_CHANNELS } = await setupRulesIpc();

    await expect(
      handlers[IPC_CHANNELS.RULES_SCAN_PROJECT](null, "   "),
    ).rejects.toThrow("rules:scanProject requires a non-empty rootPath");
    await expect(
      handlers[IPC_CHANNELS.RULES_IMPORT_SCANNED_PROJECT](null, {
        rootPath: "/tmp/acme",
        relativePaths: [],
      }),
    ).rejects.toThrow(
      "rules:importScannedProject requires rootPath and non-empty relativePaths",
    );
    await expect(
      handlers[IPC_CHANNELS.RULES_IMPORT_SCANNED_PROJECT](null, {
        rootPath: "/tmp/acme",
        projectName: 123,
        relativePaths: [".claude/rules/api.md"],
      }),
    ).rejects.toThrow(
      "rules:importScannedProject projectName must be a string",
    );

    await expect(
      handlers[IPC_CHANNELS.RULES_SCAN_PROJECT](null, "/tmp/acme"),
    ).resolves.toEqual(
      expect.objectContaining({
        projectRootPath: "/tmp/acme",
      }),
    );
    await expect(
      handlers[IPC_CHANNELS.RULES_IMPORT_SCANNED_PROJECT](null, {
        rootPath: "/tmp/acme",
        projectName: "Acme",
        relativePaths: [".claude/rules/api.md"],
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        projectRootPath: "/tmp/acme",
        imported: [expect.objectContaining({ id: "project:imported-1" })],
      }),
    );

    expect(scanProjectRulesMock).toHaveBeenCalledWith("/tmp/acme");
    expect(importScannedProjectRulesMock).toHaveBeenCalledWith({
      rootPath: "/tmp/acme",
      projectName: "Acme",
      relativePaths: [".claude/rules/api.md"],
    });
  });
});
