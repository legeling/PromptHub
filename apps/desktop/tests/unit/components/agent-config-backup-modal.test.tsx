import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentConfigBackupListResponse,
  AgentLegacyArtifactExecuteResponse,
  AgentLegacyArtifactPreviewResponse,
} from "@prompthub/shared/types";

import { AgentConfigBackupEntry } from "../../../src/renderer/components/settings/data-settings/AgentConfigBackupEntry";
import { AgentConfigBackupModal } from "../../../src/renderer/components/settings/data-settings/AgentConfigBackupModal";
import { maskUserHomePath } from "../../../src/renderer/components/settings/data-settings/agent-config-backup-utils";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import * as runtimeModule from "../../../src/renderer/runtime";
import { renderWithI18n } from "../../helpers/i18n";

function createBackupListResponse(): AgentConfigBackupListResponse {
  return {
    totalCount: 4,
    totalBytes: 5120,
    skippedCorruptCount: 2,
    entries: [
      {
        backupId: "cursor/bk-cursor-latest",
        agentId: "cursor",
        entryId: "bk-cursor-latest",
        fileName: "mcp.json",
        targetFileName: "mcp.json",
        sourcePath: "/Users/alice/.cursor/mcp.json",
        encrypted: true,
        sha256: "abc123",
        contentBytes: 1024,
        sizeBytes: 1280,
        createdAt: "2026-12-12T08:00:00.000Z",
        legacy: false,
        targetKey: "mcp.json",
        restorable: true,
        isLatestForTarget: true,
      },
      {
        backupId: "windsurf/bk-windsurf-old",
        agentId: "windsurf",
        entryId: "bk-windsurf-old",
        fileName: "settings.json",
        targetFileName: "settings.json",
        sourcePath: "~/.codeium/windsurf/settings.json",
        encrypted: false,
        sha256: "def456",
        contentBytes: 1024,
        sizeBytes: 1024,
        createdAt: "2026-12-11T08:00:00.000Z",
        legacy: false,
        targetKey: "settings.json",
        restorable: true,
        isLatestForTarget: false,
      },
      {
        backupId: "project/bk-project-archive",
        agentId: "project",
        entryId: "bk-project-archive",
        fileName: "config.json",
        targetFileName: "config.json",
        sourcePath: "C:\\Users\\alice\\workspace\\demo-repo\\config.json",
        encrypted: false,
        sha256: "ghi789",
        contentBytes: 1024,
        sizeBytes: 1280,
        createdAt: "2026-12-10T08:00:00.000Z",
        legacy: true,
        targetKey: "config.json",
        restorable: false,
        isLatestForTarget: false,
      },
      {
        backupId: "codex/bk-codex-locked",
        agentId: "codex",
        entryId: "bk-codex-locked",
        fileName: "auth.json",
        targetFileName: "auth.json",
        sourcePath: "~/.codex/auth.json",
        encrypted: true,
        sha256: null,
        contentBytes: null,
        sizeBytes: 1536,
        createdAt: "2026-12-09T08:00:00.000Z",
        legacy: false,
        targetKey: "auth.json",
        restorable: false,
        isLatestForTarget: false,
      },
    ],
  };
}

function createLegacyPreviewResponse(): AgentLegacyArtifactPreviewResponse {
  return {
    previewId: "preview_12345678",
    expiresAt: "2026-12-12T10:30:00.000Z",
    scannedAt: "2026-12-12T10:00:00.000Z",
    staleTempAgeMs: 86_400_000,
    scannedRootCount: 55,
    scannedEntryCount: 5,
    truncated: true,
    skippedUnsafeCount: 0,
    entries: [
      {
        entryId: "item-migrate-1",
        agentId: "cursor",
        scopeKind: "builtin-agent",
        filePath: "~/.cursor/mcp.json.prompthub-backup-1",
        scanRoot: "~/.cursor",
        fileName: "mcp.json.prompthub-backup-1",
        category: "migrate-to-central",
        recommendedAction: "migrate",
        actionable: true,
        reason: "legacy_config_backup",
        sizeBytes: 2048,
        modifiedAt: "2026-12-01T00:00:00.000Z",
        derivedSourcePath: "~/.cursor/mcp.json",
      },
      {
        entryId: "item-cleanup-1",
        agentId: "windsurf",
        scopeKind: "builtin-agent",
        filePath: "~/.codeium/windsurf/config.json.prompthub-tmp-1",
        scanRoot: "~/.codeium/windsurf",
        fileName: "config.json.prompthub-tmp-1",
        category: "cleanup-stale-temp",
        recommendedAction: "delete",
        actionable: true,
        reason: "stale_temp_artifact",
        sizeBytes: 512,
        modifiedAt: "2026-12-01T00:00:00.000Z",
        derivedSourcePath: null,
      },
      {
        entryId: "item-protected-1",
        agentId: "codex",
        scopeKind: "builtin-agent",
        filePath: "~/.codex/.prompthub-managed",
        scanRoot: "~/.codex",
        fileName: ".prompthub-managed",
        category: "protected-marker",
        recommendedAction: "protect",
        actionable: false,
        reason: "protected_ownership_marker",
        sizeBytes: 64,
        modifiedAt: "2026-12-12T00:00:00.000Z",
        derivedSourcePath: null,
      },
      {
        entryId: "item-active-1",
        agentId: "claude",
        scopeKind: "builtin-agent",
        filePath: "~/.claude/settings.json.prompthub-tmp-live",
        scanRoot: "~/.claude",
        fileName: "settings.json.prompthub-tmp-live",
        category: "active-in-progress",
        recommendedAction: "skip",
        actionable: false,
        reason: "active_temp_artifact",
        sizeBytes: 256,
        modifiedAt: "2026-12-12T09:59:00.000Z",
        derivedSourcePath: null,
      },
      {
        entryId: "item-oversize-1",
        agentId: "project",
        scopeKind: "project",
        filePath: "demo-repo/huge.json.prompthub-tmp-old",
        scanRoot: "demo-repo",
        fileName: "huge.json.prompthub-tmp-old",
        category: "cleanup-stale-temp",
        recommendedAction: "skip",
        actionable: false,
        reason: "exceeds_size_limit",
        sizeBytes: 2_200_000,
        modifiedAt: "2026-12-01T00:00:00.000Z",
        derivedSourcePath: null,
      },
    ],
    summary: {
      totalCount: 5,
      totalBytes: 2_202_880,
      byCategory: {
        "migrate-to-central": {
          count: 1,
          totalBytes: 2048,
          actionableCount: 1,
          actionableBytes: 2048,
        },
        "cleanup-stale-temp": {
          count: 2,
          totalBytes: 2_200_512,
          actionableCount: 1,
          actionableBytes: 512,
        },
        "protected-marker": {
          count: 1,
          totalBytes: 64,
          actionableCount: 0,
          actionableBytes: 0,
        },
        "active-in-progress": {
          count: 1,
          totalBytes: 256,
          actionableCount: 0,
          actionableBytes: 0,
        },
      },
    },
  };
}

function installAgentBackupApiMocks() {
  const listConfigBackups = vi
    .fn()
    .mockResolvedValue(createBackupListResponse());
  const restoreConfigBackup = vi.fn().mockResolvedValue({
    restoredBackupId: "cursor/bk-cursor-latest",
    agentId: "cursor",
    restoredFileName: "mcp.json",
    restoredPath: "~/.cursor/mcp.json",
    safetyBackupCreated: true,
    safetyBackupId: "cursor/bk-safety",
    safetyBackupDeduplicated: false,
    contentBytes: 1024,
    sha256: "abc123",
  });
  const deleteConfigBackup = vi.fn().mockResolvedValue({
    backupId: "windsurf/bk-windsurf-old",
    deleted: true,
    freedBytes: 1024,
  });
  const previewLegacyArtifacts = vi
    .fn()
    .mockResolvedValue(createLegacyPreviewResponse());
  const executeLegacyArtifacts = vi.fn().mockResolvedValue({
    dryRun: false,
    executedAt: "2026-12-12T10:01:00.000Z",
    migratedCount: 1,
    deletedCount: 1,
    plannedCount: 0,
    rejectedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    freedBytes: 2560,
    results: [],
  } satisfies AgentLegacyArtifactExecuteResponse);

  window.api.agent = {
    ...window.api.agent,
    listConfigBackups,
    restoreConfigBackup,
    deleteConfigBackup,
    previewLegacyArtifacts,
    executeLegacyArtifacts,
  };

  return {
    listConfigBackups,
    restoreConfigBackup,
    deleteConfigBackup,
    previewLegacyArtifacts,
    executeLegacyArtifacts,
  };
}

describe("AgentConfigBackupEntry and AgentConfigBackupModal", () => {
  beforeEach(() => {
    vi.spyOn(runtimeModule, "isWebRuntime").mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("hides entry in web mode or when preload backup APIs are unavailable", async () => {
    vi.spyOn(runtimeModule, "isWebRuntime").mockReturnValue(true);
    installAgentBackupApiMocks();

    const { rerender } = await renderWithI18n(
      <ToastProvider>
        <AgentConfigBackupEntry />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      screen.queryByTestId("agent-config-backup-entry"),
    ).not.toBeInTheDocument();

    vi.spyOn(runtimeModule, "isWebRuntime").mockReturnValue(false);
    window.api.agent = {
      ...window.api.agent,
      listConfigBackups: undefined as unknown as typeof window.api.agent.listConfigBackups,
    };

    rerender(
      <ToastProvider>
        <AgentConfigBackupEntry />
      </ToastProvider>,
    );

    expect(
      screen.queryByTestId("agent-config-backup-entry"),
    ).not.toBeInTheDocument();
  });

  it("renders desktop entry and lazily opens backup management modal", async () => {
    const mocks = installAgentBackupApiMocks();

    await renderWithI18n(
      <ToastProvider>
        <AgentConfigBackupEntry />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(screen.getByTestId("agent-config-backup-entry")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "管理备份" }));

    expect(
      await screen.findByRole("dialog", {
        name: "Agent 配置备份与历史残留管理",
      }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(mocks.listConfigBackups).toHaveBeenCalledWith({});
    });
    expect(
      await screen.findByTestId("agent-config-backup-summary"),
    ).toHaveTextContent("共 4 份备份");
  });

  it("renders centralized backups with new brand names, filtering, restore safety confirmation, and unrestorable reasons", async () => {
    const mocks = installAgentBackupApiMocks();

    await renderWithI18n(
      <ToastProvider>
        <AgentConfigBackupModal
          isOpen={true}
          initialTab="backups"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      await screen.findByTestId("agent-config-backup-corrupt-banner"),
    ).toHaveTextContent("已自动跳过 2 份损坏备份");
    expect(screen.getByTestId("agent-config-backup-summary")).toHaveTextContent(
      "共 4 份备份",
    );

    const rows = screen.getAllByTestId("agent-config-backup-row");
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveTextContent("Grok Build (Cursor)");
    expect(rows[0]).toHaveTextContent("最新安全点");
    expect(rows[0]).toHaveTextContent("加密");
    expect(rows[0]).toHaveTextContent("~/.cursor/mcp.json");
    expect(rows[0].textContent).not.toContain("/Users/alice");
    expect(rows[1]).toHaveTextContent("Devin Desktop (Windsurf)");
    expect(rows[1]).toHaveTextContent("明文");
    expect(rows[2]).toHaveTextContent("~/workspace/demo-repo/config.json");
    expect(rows[2].textContent).not.toContain("C:\\Users\\alice");
    expect(rows[2]).toHaveTextContent("仅归档留存，暂不支持自动写回。");
    expect(
      within(rows[2]).getByRole("button", { name: "恢复" }),
    ).toBeDisabled();
    expect(rows[3]).toHaveTextContent("系统安全加密暂不可用，无法解密恢复。");
    expect(
      within(rows[3]).getByRole("button", { name: "恢复" }),
    ).toBeDisabled();

    fireEvent.change(screen.getByRole("combobox", { name: "按 Agent 筛选备份" }), {
      target: { value: "cursor" },
    });
    await waitFor(() => {
      expect(mocks.listConfigBackups).toHaveBeenCalledWith({
        agentId: "cursor",
      });
    });

    fireEvent.click(within(rows[0]).getByRole("button", { name: "恢复" }));
    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "确认恢复配置备份",
    });
    expect(confirmDialog).toHaveTextContent("留存最新安全点");

    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "恢复" }),
    );
    await waitFor(() => {
      expect(mocks.restoreConfigBackup).toHaveBeenCalledWith({
        backupId: "cursor/bk-cursor-latest",
      });
    });
    expect(
      await screen.findByText(
        "已恢复 mcp.json，并在恢复前自动留存了最新安全点。",
      ),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(mocks.listConfigBackups).toHaveBeenCalledTimes(3);
    });
  });

  it("protects latest safety point behind explicit checkbox and handles AGENT_CONFIG_BACKUP_LATEST_PROTECTED", async () => {
    const mocks = installAgentBackupApiMocks();
    mocks.deleteConfigBackup
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'agent:deleteConfigBackup': Error: AGENT_CONFIG_BACKUP_LATEST_PROTECTED",
        ),
      )
      .mockResolvedValueOnce({
        backupId: "cursor/bk-cursor-latest",
        deleted: true,
        freedBytes: 1280,
      });

    await renderWithI18n(
      <ToastProvider>
        <AgentConfigBackupModal
          isOpen={true}
          initialTab="backups"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    const rows = await screen.findAllByTestId("agent-config-backup-row");
    fireEvent.click(within(rows[1]).getByRole("button", { name: "删除" }));
    const nonLatestDialog = await screen.findByRole("alertdialog", {
      name: "确认删除配置备份",
    });
    fireEvent.click(
      within(nonLatestDialog).getByRole("button", { name: "删除" }),
    );

    await waitFor(() => {
      expect(mocks.deleteConfigBackup).toHaveBeenCalledWith({
        backupId: "windsurf/bk-windsurf-old",
        allowDeleteLatest: false,
      });
    });
    expect(
      await screen.findByText(
        "该备份是当前最新的已校验安全点，默认受保护防误删，已为您刷新列表。",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/AGENT_CONFIG_BACKUP_LATEST_PROTECTED/),
    ).not.toBeInTheDocument();

    await waitFor(() => {
      expect(mocks.listConfigBackups.mock.calls.length).toBeGreaterThanOrEqual(
        2,
      );
    });

    const refreshedRows = await screen.findAllByTestId(
      "agent-config-backup-row",
    );
    fireEvent.click(
      within(refreshedRows[0]).getByRole("button", { name: "删除" }),
    );
    const latestDialog = await screen.findByRole("alertdialog", {
      name: "确认删除配置备份",
    });
    const confirmDeleteBtn = within(latestDialog).getByRole("button", {
      name: "删除",
    });
    expect(confirmDeleteBtn).toBeDisabled();

    fireEvent.click(
      within(latestDialog).getByRole("checkbox", {
        name: "我已知晓风险，确认删除这份最新安全点",
      }),
    );
    expect(confirmDeleteBtn).toBeEnabled();
    fireEvent.click(confirmDeleteBtn);

    await waitFor(() => {
      expect(mocks.deleteConfigBackup).toHaveBeenCalledWith({
        backupId: "cursor/bk-cursor-latest",
        allowDeleteLatest: true,
      });
    });
    expect(await screen.findByText("已删除该备份。")).toBeInTheDocument();
    await waitFor(() => {
      expect(mocks.listConfigBackups.mock.calls.length).toBeGreaterThanOrEqual(
        3,
      );
    });
  });

  it("scans 4 legacy categories, blocks invalid HOME dir without raw error codes, sends only previewId+selectedItemIds, and pins summary above list", async () => {
    const mocks = installAgentBackupApiMocks();
    mocks.previewLegacyArtifacts
      .mockRejectedValueOnce(new Error("LEGACY_ARTIFACT_PATH_INVALID"))
      .mockResolvedValueOnce(createLegacyPreviewResponse());

    await renderWithI18n(
      <ToastProvider>
        <AgentConfigBackupModal
          isOpen={true}
          initialTab="legacy"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    const projectInput = screen.getByRole("textbox", {
      name: "可选额外项目目录",
    });
    fireEvent.change(projectInput, { target: { value: "/tmp/example-home" } });
    expect(
      screen.getByTestId("agent-legacy-project-archive-notice"),
    ).toHaveTextContent(
      "项目目录迁入的历史备份将仅作归档留存，不支持自动一键写回。",
    );

    fireEvent.click(screen.getByRole("button", { name: "扫描历史残留" }));
    const errorBanner = await screen.findByTestId("agent-legacy-scan-error");
    expect(errorBanner).toHaveTextContent("不可选择用户主目录");
    expect(errorBanner.textContent).not.toContain(
      "LEGACY_ARTIFACT_PATH_INVALID",
    );

    fireEvent.change(projectInput, {
      target: { value: "/tmp/example-workspace/app" },
    });
    fireEvent.click(screen.getByRole("button", { name: "扫描历史残留" }));

    expect(
      await screen.findByTestId("agent-legacy-truncated-banner"),
    ).toBeInTheDocument();

    const migrateGroup = screen.getByTestId("agent-legacy-group-migrate");
    const cleanupGroup = screen.getByTestId("agent-legacy-group-cleanup");
    const protectedGroup = screen.getByTestId("agent-legacy-group-protected");
    const readonlyGroup = screen.getByTestId("agent-legacy-group-readonly");

    expect(
      within(migrateGroup).getByRole("checkbox", {
        name: "mcp.json.prompthub-backup-1",
      }),
    ).toBeChecked();
    expect(
      within(cleanupGroup).getByRole("checkbox", {
        name: "config.json.prompthub-tmp-1",
      }),
    ).toBeChecked();
    expect(
      within(protectedGroup).getByRole("checkbox", {
        name: ".prompthub-managed",
      }),
    ).toBeDisabled();
    expect(
      within(readonlyGroup).getByRole("checkbox", {
        name: "settings.json.prompthub-tmp-live",
      }),
    ).toBeDisabled();
    expect(
      within(readonlyGroup).getByRole("checkbox", {
        name: "huge.json.prompthub-tmp-old",
      }),
    ).toBeDisabled();
    expect(readonlyGroup).toHaveTextContent("超过 2 MiB 安全上限");

    fireEvent.click(screen.getByRole("button", { name: "执行迁移与清理" }));
    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "确认执行历史残留迁移与清理",
    });
    expect(
      within(confirmDialog).getByTestId("agent-legacy-confirm-scope"),
    ).toHaveTextContent("本次扫描范围：内置 Agent 目录 + 项目目录 /tmp/example-workspace/app");
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "执行迁移与清理" }),
    );

    await waitFor(() => {
      expect(mocks.executeLegacyArtifacts).toHaveBeenCalledTimes(1);
    });
    expect(mocks.executeLegacyArtifacts).toHaveBeenCalledWith({
      previewId: "preview_12345678",
      selectedItemIds: ["item-migrate-1", "item-cleanup-1"],
    });
    const actualPayloadKeys = Object.keys(
      mocks.executeLegacyArtifacts.mock.calls[0][0],
    ).sort();
    expect(actualPayloadKeys).toEqual(["previewId", "selectedItemIds"]);

    const summaryPanel = await screen.findByTestId(
      "agent-legacy-execution-summary",
    );
    expect(summaryPanel).toHaveAttribute("data-outcome", "success");
    const previewList = screen.getByTestId("agent-legacy-preview-list");
    expect(
      summaryPanel.compareDocumentPosition(previewList) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(
      within(summaryPanel).getByRole("button", { name: "查看集中备份" }),
    );
    await waitFor(() => {
      expect(mocks.listConfigBackups).toHaveBeenCalledWith({});
    });
    expect(
      await screen.findByTestId("agent-config-backup-summary"),
    ).toHaveTextContent("共 4 份备份");
  });

  it("masks user HOME prefixes across macOS, Linux, and Windows paths", () => {
    expect(maskUserHomePath("/Users/alice/.cursor/mcp.json")).toBe(
      "~/.cursor/mcp.json",
    );
    expect(maskUserHomePath("/private/Users/alice/work/app/config.json")).toBe(
      "~/work/app/config.json",
    );
    expect(maskUserHomePath("/Users/alice")).toBe("~");
    expect(maskUserHomePath("/home/bob/.config/claude/settings.json")).toBe(
      "~/.config/claude/settings.json",
    );
    expect(
      maskUserHomePath("C:\\Users\\charlie\\Projects\\demo\\mcp.json"),
    ).toBe("~/Projects/demo/mcp.json");
    expect(maskUserHomePath("~/.cursor/mcp.json")).toBe("~/.cursor/mcp.json");
    expect(maskUserHomePath("/tmp/sandbox/proj-a/file.json")).toBe(
      "/tmp/sandbox/proj-a/file.json",
    );
    expect(maskUserHomePath(null)).toBe("");
  });

  it("clears stale legacy preview on manual edit, folder pick, and clear, and shows masked scan scope in confirm dialog", async () => {
    const mocks = installAgentBackupApiMocks();
    const selectFolder = vi
      .fn()
      .mockResolvedValue("/Users/alice/Projects/proj-c");
    const originalElectron = window.electron;
    window.electron = {
      ...window.electron,
      selectFolder,
    };

    try {
      await renderWithI18n(
        <ToastProvider>
          <AgentConfigBackupModal
            isOpen={true}
            initialTab="legacy"
            onClose={vi.fn()}
          />
        </ToastProvider>,
        { language: "zh" },
      );

      const projectInput = screen.getByRole("textbox", {
        name: "可选额外项目目录",
      });
      fireEvent.change(projectInput, {
        target: { value: "/Users/alice/Projects/proj-a" },
      });
      fireEvent.click(screen.getByRole("button", { name: "扫描历史残留" }));
      expect(
        await screen.findByTestId("agent-legacy-preview-list"),
      ).toBeInTheDocument();

      // Confirm dialog displays masked project path for A
      fireEvent.click(screen.getByRole("button", { name: "执行迁移与清理" }));
      const confirmForA = await screen.findByRole("alertdialog", {
        name: "确认执行历史残留迁移与清理",
      });
      const scopeA = within(confirmForA).getByTestId(
        "agent-legacy-confirm-scope",
      );
      expect(scopeA).toHaveTextContent(
        "本次扫描范围：内置 Agent 目录 + 项目目录 ~/Projects/proj-a",
      );
      expect(scopeA.textContent).not.toContain("/Users/alice");
      fireEvent.click(within(confirmForA).getByRole("button", { name: "取消" }));

      // 1) Manual edit to B clears old preview and blocks executing A
      fireEvent.change(projectInput, {
        target: { value: "/Users/alice/Projects/proj-b" },
      });
      expect(
        screen.queryByTestId("agent-legacy-preview-list"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "执行迁移与清理" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByTestId("agent-legacy-dir-changed-notice"),
      ).toHaveTextContent("项目目录已变更");
      expect(mocks.executeLegacyArtifacts).not.toHaveBeenCalled();

      // Rescan B, then 2) pick folder C clears preview for B
      fireEvent.click(screen.getByRole("button", { name: "扫描历史残留" }));
      expect(
        await screen.findByTestId("agent-legacy-preview-list"),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "选择目录" }));
      await waitFor(() => {
        expect(projectInput).toHaveValue("/Users/alice/Projects/proj-c");
      });
      expect(
        screen.queryByTestId("agent-legacy-preview-list"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "执行迁移与清理" }),
      ).not.toBeInTheDocument();
      expect(mocks.executeLegacyArtifacts).not.toHaveBeenCalled();

      // Rescan C, then 3) clear folder clears preview for C
      fireEvent.click(screen.getByRole("button", { name: "扫描历史残留" }));
      expect(
        await screen.findByTestId("agent-legacy-preview-list"),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "清空" }));
      expect(projectInput).toHaveValue("");
      expect(
        screen.queryByTestId("agent-legacy-preview-list"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "执行迁移与清理" }),
      ).not.toBeInTheDocument();
      expect(mocks.executeLegacyArtifacts).not.toHaveBeenCalled();

      // Rescan built-in only: confirm dialog shows built-in scope only
      fireEvent.click(screen.getByRole("button", { name: "扫描历史残留" }));
      expect(
        await screen.findByTestId("agent-legacy-preview-list"),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "执行迁移与清理" }));
      const confirmBuiltin = await screen.findByRole("alertdialog", {
        name: "确认执行历史残留迁移与清理",
      });
      expect(
        within(confirmBuiltin).getByTestId("agent-legacy-confirm-scope"),
      ).toHaveTextContent("本次扫描范围：内置 Agent 目录");
      expect(
        within(confirmBuiltin).getByTestId("agent-legacy-confirm-scope")
          .textContent,
      ).not.toContain("项目目录");
    } finally {
      window.electron = originalElectron;
    }
  });

  it("scrolls modal to top, focuses failure summary without green state, masks failed paths, and blocks duplicate submission until rescan", async () => {
    const mocks = installAgentBackupApiMocks();
    const previewWithHomePath = createLegacyPreviewResponse();
    previewWithHomePath.entries[0].filePath =
      "/Users/alice/Projects/proj-a/mcp.json.prompthub-backup-1";
    mocks.previewLegacyArtifacts
      .mockResolvedValueOnce(previewWithHomePath)
      .mockResolvedValueOnce({
        ...createLegacyPreviewResponse(),
        previewId: "preview_second_scan",
      });
    mocks.executeLegacyArtifacts.mockResolvedValueOnce({
      dryRun: false,
      executedAt: "2026-12-12T10:02:00.000Z",
      migratedCount: 0,
      deletedCount: 0,
      plannedCount: 0,
      rejectedCount: 0,
      skippedCount: 0,
      failedCount: 1,
      freedBytes: 0,
      results: [
        {
          entryId: "item-migrate-1",
          filePath: "/Users/alice/Projects/proj-a/mcp.json.prompthub-backup-1",
          agentId: "project",
          category: "migrate-to-central",
          status: "failed",
          freedBytes: 0,
          centralBackupId: null,
          centralBackupDeduplicated: false,
          errorCode: "LEGACY_ARTIFACT_MODIFIED",
        },
      ],
    });

    await renderWithI18n(
      <ToastProvider>
        <AgentConfigBackupModal
          isOpen={true}
          initialTab="legacy"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: "扫描历史残留" }));
    const previewList = await screen.findByTestId("agent-legacy-preview-list");
    expect(previewList).toHaveTextContent(
      "~/Projects/proj-a/mcp.json.prompthub-backup-1",
    );
    expect(previewList.textContent).not.toContain("/Users/alice");

    // Simulate user scrolling modal content down to bottom before clicking Execute
    const modalScrollContainer = previewList.closest(
      ".overflow-y-auto",
    )?.parentElement?.closest(".overflow-y-auto");
    expect(modalScrollContainer).not.toBeNull();
    if (modalScrollContainer instanceof HTMLElement) {
      modalScrollContainer.scrollTop = 360;
    }

    fireEvent.click(screen.getByRole("button", { name: "执行迁移与清理" }));
    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "确认执行历史残留迁移与清理",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "执行迁移与清理" }),
    );

    const summaryPanel = await screen.findByTestId(
      "agent-legacy-execution-summary",
    );
    expect(summaryPanel).toHaveAttribute("data-outcome", "error");
    expect(summaryPanel).toHaveAttribute("role", "alert");
    expect(summaryPanel.className).not.toContain("bg-emerald-500/10");
    expect(summaryPanel).toHaveTextContent("迁移与清理未完成（存在失败或拒绝项）");
    expect(summaryPanel).not.toHaveTextContent("迁移与清理已完成");
    expect(summaryPanel).toHaveTextContent(
      "已迁入 0 项 · 已清理 0 项 · 失败 1 项 · 拒绝 0 项 · 跳过 0 项 · 释放 0 B",
    );
    expect(summaryPanel).toHaveTextContent(
      "~/Projects/proj-a/mcp.json.prompthub-backup-1",
    );
    expect(summaryPanel.textContent).not.toContain("/Users/alice");
    expect(
      await screen.findByText(
        "已迁入 0 项，清理 0 项，失败 1 项，拒绝 0 项，跳过 0 项。",
      ),
    ).toBeInTheDocument();

    // Auto scroll-to-top and focus summary
    if (modalScrollContainer instanceof HTMLElement) {
      expect(modalScrollContainer.scrollTop).toBe(0);
    }
    expect(document.activeElement).toBe(summaryPanel);

    // Checkboxes cleared & disabled, execute button disabled, snapshot locked
    const migrateCheckbox = within(
      screen.getByTestId("agent-legacy-group-migrate"),
    ).getByRole("checkbox", { name: "mcp.json.prompthub-backup-1" });
    expect(migrateCheckbox).not.toBeChecked();
    expect(migrateCheckbox).toBeDisabled();
    expect(
      screen.getByTestId("agent-legacy-snapshot-executed-hint"),
    ).toHaveTextContent("当前扫描快照已执行");
    expect(
      screen.getByRole("button", { name: "执行迁移与清理" }),
    ).toBeDisabled();
    expect(mocks.executeLegacyArtifacts).toHaveBeenCalledTimes(1);

    // Clicking Rescan fetches a fresh snapshot and re-enables execution
    fireEvent.click(
      within(summaryPanel).getByRole("button", { name: "重新扫描" }),
    );
    await waitFor(() => {
      expect(mocks.previewLegacyArtifacts).toHaveBeenCalledTimes(2);
    });
    expect(
      screen.queryByTestId("agent-legacy-execution-summary"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "执行迁移与清理" }),
    ).toBeEnabled();
  });

  it("uses warning state and separate counts on partial completion with rejected and skipped items", async () => {
    const mocks = installAgentBackupApiMocks();
    mocks.executeLegacyArtifacts.mockResolvedValueOnce({
      dryRun: false,
      executedAt: "2026-12-12T10:03:00.000Z",
      migratedCount: 1,
      deletedCount: 0,
      plannedCount: 0,
      rejectedCount: 1,
      skippedCount: 2,
      failedCount: 0,
      freedBytes: 2048,
      results: [
        {
          entryId: "item-cleanup-1",
          filePath: "/home/bob/.codeium/windsurf/config.json.prompthub-tmp-1",
          agentId: "windsurf",
          category: "cleanup-stale-temp",
          status: "rejected",
          freedBytes: 0,
          centralBackupId: null,
          centralBackupDeduplicated: false,
          errorCode: "LEGACY_ARTIFACT_ACTIVE_IN_PROGRESS",
        },
      ],
    });

    await renderWithI18n(
      <ToastProvider>
        <AgentConfigBackupModal
          isOpen={true}
          initialTab="legacy"
          onClose={vi.fn()}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: "扫描历史残留" }));
    await screen.findByTestId("agent-legacy-preview-list");
    fireEvent.click(screen.getByRole("button", { name: "执行迁移与清理" }));
    const confirmDialog = await screen.findByRole("alertdialog", {
      name: "确认执行历史残留迁移与清理",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "执行迁移与清理" }),
    );

    const summaryPanel = await screen.findByTestId(
      "agent-legacy-execution-summary",
    );
    expect(summaryPanel).toHaveAttribute("data-outcome", "warning");
    expect(summaryPanel).toHaveAttribute("role", "alert");
    expect(summaryPanel).toHaveTextContent("迁移与清理部分完成（存在失败或拒绝项）");
    expect(summaryPanel).toHaveTextContent(
      "已迁入 1 项 · 已清理 0 项 · 失败 0 项 · 拒绝 1 项 · 跳过 2 项 · 释放 2.00 KB",
    );
    expect(summaryPanel).toHaveTextContent(
      "~/.codeium/windsurf/config.json.prompthub-tmp-1",
    );
    expect(summaryPanel.textContent).not.toContain("/home/bob");
    expect(
      await screen.findByText(
        "已迁入 1 项，清理 0 项，失败 0 项，拒绝 1 项，跳过 2 项。",
      ),
    ).toBeInTheDocument();
  });
});
