import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ImportNpxSkillsResult,
  ScanNpxSkillsResult,
} from "@prompthub/shared/types";

import { CreateSkillModal } from "../../../src/renderer/components/skill/CreateSkillModal";
import {
  localizeNpxInvalidEntryReason,
  localizeNpxLockScope,
} from "../../../src/renderer/components/skill/CreateSkillNpxImportList";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { createTestI18n, renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function buildMixedScanResult(): ScanNpxSkillsResult {
  return {
    sources: [
      {
        path: "/Users/demo/.agents/.skill-lock.json",
        scope: "global",
        version: 3,
        entryCount: 5,
      },
    ],
    entries: [
      {
        entryId: "entry-new",
        key: "alpha-new",
        name: "alpha-new",
        originalName: "Alpha New",
        description: "Fresh local skill",
        version: "1.2.0",
        scope: "global",
        availability: "local",
        conflictStatus: "new",
        source: "vercel-labs/skills",
        sourceType: "github",
      },
      {
        entryId: "entry-conflict",
        key: "beta-conflict",
        name: "beta-conflict",
        originalName: "Beta Conflict",
        description: "Has local changes",
        scope: "global",
        availability: "local",
        conflictStatus: "conflict",
        source: "org/beta",
        sourceType: "gitlab",
      },
      {
        entryId: "entry-synced",
        key: "gamma-synced",
        name: "gamma-synced",
        originalName: "Gamma Synced",
        scope: "global",
        availability: "local",
        conflictStatus: "unchanged",
        sourceType: "local",
      },
      {
        entryId: "entry-remote",
        key: "delta-remote",
        name: "delta-remote",
        originalName: "Delta Remote",
        scope: "global",
        availability: "remote-only",
        conflictStatus: "new",
        source: "owner/delta",
        sourceType: "github",
      },
      {
        entryId: "entry-invalid",
        key: "broken-skill",
        name: "broken-skill",
        originalName: "Broken Skill",
        scope: "global",
        availability: "invalid",
        conflictStatus: "new",
        error: "Unsafe remote URL protocol",
      },
    ],
    summary: {
      total: 5,
      newCount: 3,
      conflictCount: 1,
      unchangedCount: 1,
      localCount: 3,
      remoteOnlyCount: 1,
      invalidCount: 1,
    },
  };
}

describe("CreateSkillModal npx skills import flow", () => {
  const scanNpxSkillsMock = vi.fn();
  const importNpxSkillsMock = vi.fn();
  const loadSkillsMock = vi.fn();
  const selectFolderMock = vi.fn();
  const selectMcpConfigFileMock = vi.fn();

  beforeEach(() => {
    scanNpxSkillsMock.mockReset();
    importNpxSkillsMock.mockReset();
    loadSkillsMock.mockReset().mockResolvedValue(undefined);
    selectFolderMock.mockReset().mockResolvedValue(null);
    selectMcpConfigFileMock.mockReset().mockResolvedValue(null);

    installWindowMocks({
      api: {
        skill: {
          scanNpxSkills: scanNpxSkillsMock,
          importNpxSkills: importNpxSkillsMock,
        },
      },
      electron: {
        selectFolder: selectFolderMock,
        selectMcpConfigFile: selectMcpConfigFileMock,
      },
    });

    useSkillStore.setState({
      skills: [],
      loadSkills: loadSkillsMock,
    } as Partial<ReturnType<typeof useSkillStore.getState>>);
  });

  it("auto-scans global lockfile, enforces invalid/remote-only guards, prevents zero-selection import, and supports conflict strategies", async () => {
    scanNpxSkillsMock.mockResolvedValue(buildMixedScanResult());
    const importResponse: ImportNpxSkillsResult = {
      dryRun: false,
      strategy: "overwrite",
      sources: buildMixedScanResult().sources,
      items: [
        {
          entryId: "entry-new",
          key: "alpha-new",
          name: "alpha-new",
          finalName: "alpha-new",
          action: "imported",
          conflictStatus: "new",
          availability: "local",
          skillId: "skill-1",
        },
        {
          entryId: "entry-conflict",
          key: "beta-conflict",
          name: "beta-conflict",
          finalName: "beta-conflict",
          action: "overwritten",
          conflictStatus: "conflict",
          availability: "local",
          skillId: "skill-2",
        },
        {
          entryId: "entry-remote",
          key: "delta-remote",
          name: "delta-remote",
          action: "failed",
          conflictStatus: "new",
          availability: "remote-only",
          error: "Repository unreachable",
        },
      ],
      summary: {
        total: 3,
        imported: 1,
        overwritten: 1,
        renamed: 0,
        skipped: 0,
        failed: 1,
      },
    };
    importNpxSkillsMock.mockResolvedValue(importResponse);

    await renderWithI18n(
      <ToastProvider>
        <CreateSkillModal isOpen={true} onClose={vi.fn()} />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: /从 npx skills 导入/ }));

    await waitFor(() => {
      expect(scanNpxSkillsMock).toHaveBeenCalledWith({});
    });
    expect(await screen.findByText("Alpha New")).toBeInTheDocument();
    expect(screen.getAllByText("新增").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("已有冲突")).toBeInTheDocument();
    expect(screen.getByText("已同步")).toBeInTheDocument();
    expect(screen.getByText("仅远端")).toBeInTheDocument();
    expect(screen.getByText("无效")).toBeInTheDocument();
    expect(screen.getByText("Unsafe remote URL protocol")).toBeInTheDocument();

    const alphaCheckbox = screen.getByRole("checkbox", { name: "alpha-new" });
    const betaCheckbox = screen.getByRole("checkbox", {
      name: "beta-conflict",
    });
    const remoteCheckbox = screen.getByRole("checkbox", {
      name: "delta-remote",
    });
    const invalidCheckbox = screen.getByRole("checkbox", {
      name: "broken-skill",
    });

    // 默认仅勾选本地 new；invalid 永久禁用；remote-only 默认锁定禁用
    expect(alphaCheckbox).toBeChecked();
    expect(betaCheckbox).not.toBeChecked();
    expect(remoteCheckbox).toBeDisabled();
    expect(invalidCheckbox).toBeDisabled();

    // 取消唯一勾选后，开始导入按钮禁用，杜绝发空 skillNames: []
    fireEvent.click(alphaCheckbox);
    const importButton = screen.getByRole("button", { name: "开始导入（0）" });
    expect(importButton).toBeDisabled();
    fireEvent.click(importButton);
    expect(importNpxSkillsMock).not.toHaveBeenCalled();

    // 开启远端拉取后 remote-only 解锁可选；关闭后自动剔除远端勾选
    const includeRemoteCheckbox = screen.getByRole("checkbox", {
      name: /拉取仅远端 Skill/,
    });
    fireEvent.click(includeRemoteCheckbox);
    expect(remoteCheckbox).toBeEnabled();
    fireEvent.click(remoteCheckbox);
    expect(remoteCheckbox).toBeChecked();

    fireEvent.click(includeRemoteCheckbox);
    expect(remoteCheckbox).toBeDisabled();
    expect(remoteCheckbox).not.toBeChecked();

    // 重新开启远端拉取，勾选 alpha、beta、remote，切换策略为覆盖更新并执行导入
    fireEvent.click(includeRemoteCheckbox);
    fireEvent.click(alphaCheckbox);
    fireEvent.click(betaCheckbox);
    fireEvent.click(remoteCheckbox);
    fireEvent.click(screen.getByRole("button", { name: "覆盖更新" }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "开始导入（3）" }));
    });

    expect(importNpxSkillsMock).toHaveBeenCalledWith({
      strategy: "overwrite",
      entryIds: ["entry-new", "entry-conflict", "entry-remote"],
      includeRemote: true,
    });
    expect(loadSkillsMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("npx-import-result-panel")).toBeInTheDocument();
    expect(screen.getByText("Repository unreachable")).toBeInTheDocument();
  });

  it("passes projectDir and lockPath on folder/file picker and supports rename strategy", async () => {
    const singleEntryScan: ScanNpxSkillsResult = {
      sources: [
        {
          path: "/workspace/demo/skills-lock.json",
          scope: "project",
          version: 2,
          entryCount: 1,
        },
      ],
      entries: [buildMixedScanResult().entries[0]],
      summary: {
        total: 1,
        newCount: 1,
        conflictCount: 0,
        unchangedCount: 0,
        localCount: 1,
        remoteOnlyCount: 0,
        invalidCount: 0,
      },
    };
    scanNpxSkillsMock.mockResolvedValue(singleEntryScan);
    importNpxSkillsMock.mockResolvedValue({
      dryRun: false,
      strategy: "rename",
      sources: singleEntryScan.sources,
      items: [
        {
          entryId: "entry-new",
          key: "alpha-new",
          name: "alpha-new",
          finalName: "alpha-new-2",
          action: "renamed",
          conflictStatus: "conflict",
          availability: "local",
          skillId: "skill-renamed",
        },
      ],
      summary: {
        total: 1,
        imported: 0,
        overwritten: 0,
        renamed: 1,
        skipped: 0,
        failed: 0,
      },
    } satisfies ImportNpxSkillsResult);

    selectFolderMock.mockResolvedValueOnce("/workspace/demo");
    selectMcpConfigFileMock.mockResolvedValueOnce(
      "/workspace/demo/custom-lock.json",
    );

    await renderWithI18n(
      <ToastProvider>
        <CreateSkillModal isOpen={true} onClose={vi.fn()} />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: /从 npx skills 导入/ }));
    await waitFor(() => {
      expect(scanNpxSkillsMock).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "选择项目目录" }));
    });
    expect(scanNpxSkillsMock).toHaveBeenLastCalledWith({
      projectDir: "/workspace/demo",
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "选择锁文件" }));
    });
    expect(scanNpxSkillsMock).toHaveBeenLastCalledWith({
      projectDir: "/workspace/demo",
      lockPath: "/workspace/demo/custom-lock.json",
    });

    fireEvent.click(screen.getByRole("button", { name: "自动重命名" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "开始导入（1）" }));
    });

    expect(importNpxSkillsMock).toHaveBeenCalledWith({
      projectDir: "/workspace/demo",
      lockPath: "/workspace/demo/custom-lock.json",
      strategy: "rename",
      entryIds: ["entry-new"],
      includeRemote: false,
    });
    expect(screen.getByText("alpha-new → alpha-new-2")).toBeInTheDocument();
  });

  it("surfaces scan errors cleanly without crashing", async () => {
    scanNpxSkillsMock.mockRejectedValueOnce(new Error("Lockfile JSON malformed"));

    await renderWithI18n(
      <ToastProvider>
        <CreateSkillModal isOpen={true} onClose={vi.fn()} />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: /从 npx skills 导入/ }));
    expect(await screen.findByText("Lockfile JSON malformed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始导入（0）" })).toBeDisabled();
  });

  it("sends only the selected entryId when duplicate skill names exist across lockfiles", async () => {
    const duplicateNameScan: ScanNpxSkillsResult = {
      sources: [
        {
          path: "/workspace/demo/skills-lock.json",
          scope: "project",
          version: 1,
          entryCount: 1,
        },
        {
          path: "/Users/demo/.agents/.skill-lock.json",
          scope: "global",
          version: 3,
          entryCount: 1,
        },
      ],
      entries: [
        {
          entryId: "project:/workspace/demo/skills-lock.json#demo",
          key: "demo",
          name: "demo",
          originalName: "Demo (Project)",
          scope: "project",
          availability: "local",
          conflictStatus: "new",
        },
        {
          entryId: "global:/Users/demo/.agents/.skill-lock.json#demo",
          key: "demo",
          name: "demo",
          originalName: "Demo (Global)",
          scope: "global",
          availability: "local",
          conflictStatus: "new",
        },
      ],
      summary: {
        total: 2,
        newCount: 2,
        conflictCount: 0,
        unchangedCount: 0,
        localCount: 2,
        remoteOnlyCount: 0,
        invalidCount: 0,
      },
    };
    scanNpxSkillsMock.mockResolvedValueOnce(duplicateNameScan);
    importNpxSkillsMock.mockResolvedValueOnce({
      dryRun: false,
      strategy: "skip",
      sources: duplicateNameScan.sources,
      items: [
        {
          entryId: "project:/workspace/demo/skills-lock.json#demo",
          key: "demo",
          name: "demo",
          finalName: "demo",
          action: "imported",
          conflictStatus: "new",
          availability: "local",
          skillId: "skill-project-demo",
        },
      ],
      summary: {
        total: 1,
        imported: 1,
        overwritten: 0,
        renamed: 0,
        skipped: 0,
        failed: 0,
      },
    } satisfies ImportNpxSkillsResult);

    await renderWithI18n(
      <ToastProvider>
        <CreateSkillModal isOpen={true} onClose={vi.fn()} />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: /从 npx skills 导入/ }));
    expect(await screen.findByText("Demo (Project)")).toBeInTheDocument();

    const demoCheckboxes = screen.getAllByRole("checkbox", { name: "demo" });
    expect(demoCheckboxes).toHaveLength(2);
    // 取消全局同名条目，仅保留项目锁中的 demo
    fireEvent.click(demoCheckboxes[1]);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "开始导入（1）" }));
    });

    expect(importNpxSkillsMock).toHaveBeenCalledWith({
      strategy: "skip",
      entryIds: ["project:/workspace/demo/skills-lock.json#demo"],
      includeRemote: false,
    });
  });

  it("blocks import with a dirty-source warning until rescanned after editing source inputs", async () => {
    const initialScan: ScanNpxSkillsResult = {
      sources: [
        {
          path: "/Users/demo/.agents/.skill-lock.json",
          scope: "global",
          version: 3,
          entryCount: 1,
        },
      ],
      entries: [buildMixedScanResult().entries[0]],
      summary: {
        total: 1,
        newCount: 1,
        conflictCount: 0,
        unchangedCount: 0,
        localCount: 1,
        remoteOnlyCount: 0,
        invalidCount: 0,
      },
    };
    const rescannedResult: ScanNpxSkillsResult = {
      sources: [
        {
          path: "/workspace/new-project/skills-lock.json",
          scope: "project",
          version: 1,
          entryCount: 1,
        },
      ],
      entries: [
        {
          ...buildMixedScanResult().entries[0],
          entryId: "entry-new-project",
        },
      ],
      summary: initialScan.summary,
    };
    scanNpxSkillsMock
      .mockResolvedValueOnce(initialScan)
      .mockResolvedValueOnce(rescannedResult);
    importNpxSkillsMock.mockResolvedValueOnce({
      dryRun: false,
      strategy: "skip",
      sources: rescannedResult.sources,
      items: [],
      summary: {
        total: 1,
        imported: 1,
        overwritten: 0,
        renamed: 0,
        skipped: 0,
        failed: 0,
      },
    } satisfies ImportNpxSkillsResult);

    await renderWithI18n(
      <ToastProvider>
        <CreateSkillModal isOpen={true} onClose={vi.fn()} />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: /从 npx skills 导入/ }));
    expect(await screen.findByText("Alpha New")).toBeInTheDocument();

    const projectDirInput = screen.getByLabelText("项目目录");
    fireEvent.change(projectDirInput, {
      target: { value: "/workspace/new-project" },
    });

    expect(
      screen.getByText("来源路径已更改，请先重新扫描后再导入。"),
    ).toBeInTheDocument();
    const importButton = screen.getByRole("button", { name: "开始导入（1）" });
    expect(importButton).toBeDisabled();
    fireEvent.click(importButton);
    expect(importNpxSkillsMock).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重新扫描" }));
    });
    expect(scanNpxSkillsMock).toHaveBeenLastCalledWith({
      projectDir: "/workspace/new-project",
    });
    expect(
      screen.queryByText("来源路径已更改，请先重新扫描后再导入。"),
    ).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "开始导入（1）" }));
    });
    expect(importNpxSkillsMock).toHaveBeenCalledWith({
      projectDir: "/workspace/new-project",
      strategy: "skip",
      entryIds: ["entry-new-project"],
      includeRemote: false,
    });
  });

  it("still refreshes skill store when the modal closes while import is in flight", async () => {
    const singleScan: ScanNpxSkillsResult = {
      sources: buildMixedScanResult().sources,
      entries: [buildMixedScanResult().entries[0]],
      summary: {
        total: 1,
        newCount: 1,
        conflictCount: 0,
        unchangedCount: 0,
        localCount: 1,
        remoteOnlyCount: 0,
        invalidCount: 0,
      },
    };
    scanNpxSkillsMock.mockResolvedValueOnce(singleScan);

    let resolveImport: ((value: ImportNpxSkillsResult) => void) | null = null;
    importNpxSkillsMock.mockReturnValueOnce(
      new Promise<ImportNpxSkillsResult>((resolve) => {
        resolveImport = resolve;
      }),
    );

    const rendered = await renderWithI18n(
      <ToastProvider>
        <CreateSkillModal isOpen={true} onClose={vi.fn()} />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: /从 npx skills 导入/ }));
    expect(await screen.findByText("Alpha New")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "开始导入（1）" }));
    expect(importNpxSkillsMock).toHaveBeenCalledTimes(1);

    // 导入尚未返回时关闭弹窗卸载面板
    rendered.rerender(
      <ToastProvider>
        <CreateSkillModal isOpen={false} onClose={vi.fn()} />
      </ToastProvider>,
    );

    await act(async () => {
      if (resolveImport) {
        resolveImport({
          dryRun: false,
          strategy: "skip",
          sources: singleScan.sources,
          items: [
            {
              entryId: "entry-new",
              key: "alpha-new",
              name: "alpha-new",
              finalName: "alpha-new",
              action: "imported",
              conflictStatus: "new",
              availability: "local",
              skillId: "skill-1",
            },
          ],
          summary: {
            total: 1,
            imported: 1,
            overwritten: 0,
            renamed: 0,
            skipped: 0,
            failed: 0,
          },
        });
      }
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(loadSkillsMock).toHaveBeenCalledTimes(1);
    });
  });

  it("localizes scanned source scope badges and known invalid entry reasons in zh and zh-TW while falling back cleanly for unknown messages", async () => {
    const localizedScan: ScanNpxSkillsResult = {
      sources: [
        {
          path: "/Users/demo/.agents/.skill-lock.json",
          scope: "global",
          version: 3,
          entryCount: 1,
        },
        {
          path: "/workspace/demo/skills-lock.json",
          scope: "project",
          version: 1,
          entryCount: 1,
        },
        {
          path: "/tmp/custom-lock.json",
          scope: "custom",
          version: 2,
          entryCount: 1,
        },
      ],
      entries: [
        {
          entryId: "entry-broken-hash",
          key: "broken-hash-entry",
          name: "broken-hash-entry",
          originalName: "Broken Hash Entry",
          scope: "project",
          availability: "invalid",
          conflictStatus: "new",
          error:
            "computedHash must be a 64-character hexadecimal SHA-256 digest",
        },
        {
          entryId: "entry-bad-proto",
          key: "bad-proto-entry",
          name: "bad-proto-entry",
          originalName: "Bad Proto Entry",
          scope: "custom",
          availability: "invalid",
          conflictStatus: "new",
          error: "Disallowed remote URL protocol: file:",
        },
      ],
      summary: {
        total: 2,
        newCount: 2,
        conflictCount: 0,
        unchangedCount: 0,
        localCount: 0,
        remoteOnlyCount: 0,
        invalidCount: 2,
      },
    };
    scanNpxSkillsMock.mockResolvedValue(localizedScan);

    const rendered = await renderWithI18n(
      <ToastProvider>
        <CreateSkillModal isOpen={true} onClose={vi.fn()} />
      </ToastProvider>,
      { language: "zh" },
    );

    fireEvent.click(screen.getByRole("button", { name: /从 npx skills 导入/ }));
    expect(await screen.findByText("Broken Hash Entry")).toBeInTheDocument();
    expect(screen.getByText("全局")).toBeInTheDocument();
    expect(screen.getByText("项目")).toBeInTheDocument();
    expect(screen.getByText("自定义")).toBeInTheDocument();
    expect(
      screen.getByText("校验哈希格式无效（需为 64 位十六进制 SHA-256 摘要）。"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "远端仓库地址使用了不受支持的协议（仅支持 http / https）。",
      ),
    ).toBeInTheDocument();

    rendered.unmount();

    const twI18n = await createTestI18n("zh-TW");
    expect(localizeNpxLockScope("global", twI18n.t)).toBe("全域");
    expect(localizeNpxLockScope("project", twI18n.t)).toBe("專案");
    expect(localizeNpxLockScope("custom", twI18n.t)).toBe("自訂");
    expect(
      localizeNpxInvalidEntryReason(
        "computedHash must be a 64-character hexadecimal SHA-256 digest",
        twI18n.t,
      ),
    ).toBe("校驗雜湊格式無效（需為 64 位元十六進位 SHA-256 摘要）。");
    expect(
      localizeNpxInvalidEntryReason(
        "Remote URL must not embed credentials",
        twI18n.t,
      ),
    ).toBe("遠端儲存庫位址不能包含內嵌帳號或憑證。");
    expect(
      localizeNpxInvalidEntryReason(
        "skillPath must not contain parent directory traversal",
        twI18n.t,
      ),
    ).toBe("技能子路徑無效（須為安全的相對路徑，且不能包含目錄穿越）。");
    expect(
      localizeNpxInvalidEntryReason(
        "branch contains unsafe characters or absolute path syntax",
        twI18n.t,
      ),
    ).toBe("Git 分支或參照（ref）包含不安全字元或無效路徑。");
    expect(
      localizeNpxInvalidEntryReason(
        "Skill lock entry \"demo\" field \"source\" must be a string",
        twI18n.t,
      ),
    ).toBe("鎖定檔項目欄位格式無效（須為合法文字物件且不含控制字元）。");
    expect(
      localizeNpxInvalidEntryReason("Custom unmapped backend reason", twI18n.t),
    ).toBe("Custom unmapped backend reason");
  });
});
