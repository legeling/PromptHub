import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportNpxSkillsLockResult } from "@prompthub/shared/types";

import { SkillManagerLibraryHeader } from "../../../src/renderer/components/skill/SkillManagerLibraryHeader";
import {
  joinLockfilePath,
  SkillNpxExportDialog,
} from "../../../src/renderer/components/skill/SkillNpxExportDialog";
import * as confirmation from "../../../src/renderer/components/ui/confirmation";
import { ToastProvider } from "../../../src/renderer/components/ui/Toast";
import { createTestI18n, renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

function buildExportResult(outputPath?: string): ExportNpxSkillsLockResult {
  return {
    document: {
      version: 1,
      skills: {
        "code-review": {
          source: "org/skills",
          sourceType: "github",
          computedHash: "abc123",
        },
      },
    },
    json: JSON.stringify(
      {
        version: 1,
        skills: {
          "code-review": {
            source: "org/skills",
            sourceType: "github",
            computedHash: "abc123",
          },
        },
      },
      null,
      2,
    ),
    exportedCount: 1,
    outputPath,
    skippedSkills: [
      {
        id: "skill-empty",
        name: "Empty Skill",
        reason: "Skill has no readable package files or SKILL.md content",
      },
    ],
  };
}

describe("SkillNpxExportDialog and SkillManagerLibraryHeader export entry", () => {
  const exportNpxSkillsLockMock = vi.fn();
  const selectFolderMock = vi.fn();
  const clipboardWriteTextMock = vi.fn();

  beforeEach(() => {
    exportNpxSkillsLockMock.mockReset();
    selectFolderMock.mockReset().mockResolvedValue(null);
    clipboardWriteTextMock.mockReset().mockResolvedValue(undefined);

    installWindowMocks({
      api: {
        skill: {
          exportNpxSkillsLock: exportNpxSkillsLockMock,
        },
      },
      electron: {
        selectFolder: selectFolderMock,
      },
    });

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboardWriteTextMock },
      configurable: true,
    });
  });

  it("loads full-library export preview without empty filter arrays, displays skipped items, and copies JSON", async () => {
    const preview = buildExportResult();
    exportNpxSkillsLockMock.mockResolvedValue(preview);

    await renderWithI18n(
      <ToastProvider>
        <SkillNpxExportDialog
          isOpen={true}
          onClose={vi.fn()}
          totalSkillCount={2}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    await waitFor(() => {
      expect(exportNpxSkillsLockMock).toHaveBeenCalledWith({});
    });

    expect(
      await screen.findByTestId("npx-export-json-preview"),
    ).toHaveTextContent('"code-review"');
    expect(screen.getByText("Empty Skill")).toBeInTheDocument();
    expect(
      screen.getByText("Skill has no readable package files or SKILL.md content"),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "复制 JSON" }));
    });
    expect(clipboardWriteTextMock).toHaveBeenCalledWith(preview.json);
    expect(
      screen.getByText("已复制 skills-lock.json 到剪贴板。"),
    ).toBeInTheDocument();
  });

  it("exports selected skillIds in batch mode, handles folder cancellation silently, confirms overwrite, and reports errors", async () => {
    exportNpxSkillsLockMock.mockResolvedValueOnce(buildExportResult());

    await renderWithI18n(
      <ToastProvider>
        <SkillNpxExportDialog
          isOpen={true}
          onClose={vi.fn()}
          selectedSkillIds={["skill-1", "skill-2"]}
          totalSkillCount={5}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    await waitFor(() => {
      expect(exportNpxSkillsLockMock).toHaveBeenCalledWith({
        skillIds: ["skill-1", "skill-2"],
      });
    });

    // 用户取消选目录时静默返回，不再调用 export IPC
    selectFolderMock.mockResolvedValueOnce(null);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存到文件" }));
    });
    expect(exportNpxSkillsLockMock).toHaveBeenCalledTimes(1);

    // 选目录后目标已存在，用户确认覆盖后以 overwrite: true 写盘
    selectFolderMock.mockResolvedValueOnce("/tmp/exported");
    exportNpxSkillsLockMock
      .mockRejectedValueOnce(
        new Error("Export target already exists: /tmp/exported/skills-lock.json"),
      )
      .mockResolvedValueOnce(
        buildExportResult("/tmp/exported/skills-lock.json"),
      );
    const confirmSpy = vi
      .spyOn(confirmation, "requestConfirmation")
      .mockResolvedValueOnce(true);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存到文件" }));
    });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(exportNpxSkillsLockMock).toHaveBeenNthCalledWith(2, {
      skillIds: ["skill-1", "skill-2"],
      outputPath: "/tmp/exported/skills-lock.json",
      overwrite: false,
    });
    expect(exportNpxSkillsLockMock).toHaveBeenNthCalledWith(3, {
      skillIds: ["skill-1", "skill-2"],
      outputPath: "/tmp/exported/skills-lock.json",
      overwrite: true,
    });
    expect(
      screen.getByText("已保存至 /tmp/exported/skills-lock.json"),
    ).toBeInTheDocument();

    // 写入抛出非覆盖错误时展示失败提示
    exportNpxSkillsLockMock.mockRejectedValueOnce(new Error("Permission denied"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存到文件" }));
    });
    expect(screen.getAllByText("Permission denied").length).toBeGreaterThanOrEqual(1);
    confirmSpy.mockRestore();
  });

  it("shows a friendly empty state without calling IPC when the library has no skills", async () => {
    await renderWithI18n(
      <ToastProvider>
        <SkillNpxExportDialog
          isOpen={true}
          onClose={vi.fn()}
          totalSkillCount={0}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    expect(
      screen.getByText("当前还没有可导出的托管 Skill。"),
    ).toBeInTheDocument();
    expect(exportNpxSkillsLockMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "复制 JSON" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存到文件" })).toBeDisabled();
  });

  it("hides main toolbar export button during selection mode and disables batch export when zero skills are selected", async () => {
    const onOpenNpxExport = vi.fn();
    const enI18n = await createTestI18n("en");
    const baseProps = {
      activeSourceFilterKey: "all",
      allVisibleSelected: false,
      canDistribute: true,
      canExportNpxLock: true,
      currentPage: 1,
      distributionStatsLabel: null,
      effectiveFilterType: "all" as const,
      effectiveStoreView: "my-skills",
      filteredCount: 2,
      galleryColumnOptions: [{ value: "auto", label: "Auto" }],
      galleryColumns: "auto" as const,
      hasActiveSourceFilter: false,
      headerSubtitle: "Subtitle",
      headerTitle: "My Skills",
      isDistributionView: false,
      isRefreshingLibrary: false,
      mySkillFilterOptions: [],
      onBatchDelete: vi.fn(),
      onBatchDeploy: vi.fn(),
      onBatchFavorite: vi.fn(),
      onBatchTags: vi.fn(),
      onClearSkillTags: vi.fn(),
      onFilterChange: vi.fn(),
      onGalleryColumnsChange: vi.fn(),
      onOpenNpxExport,
      onRefresh: vi.fn(),
      onSelectAllVisible: vi.fn(),
      onSourceFilterChange: vi.fn(),
      onToggleSelectionMode: vi.fn(),
      onToggleSkillTag: vi.fn(),
      onViewModeChange: vi.fn(),
      pageSize: 24,
      selectedSkillsAreFavorites: false,
      skillActiveTags: [],
      skillTagOptions: [],
      sourceFilterOptions: [{ value: "all", label: "All" }],
      t: enI18n.t,
      totalPages: 1,
      totalSkillCount: 2,
      viewMode: "gallery" as const,
      webSkillLibraryMode: false,
    };

    // 非批量模式：主工具栏显示唯一导出入口
    const rendered = await renderWithI18n(
      <SkillManagerLibraryHeader
        {...baseProps}
        isSelectionMode={false}
        selectedCount={0}
      />,
      { language: "en" },
    );

    const normalButtons = screen.getAllByRole("button", {
      name: "Export skills-lock.json",
    });
    expect(normalButtons).toHaveLength(1);
    expect(normalButtons[0]).toBeEnabled();
    fireEvent.click(normalButtons[0]);
    expect(onOpenNpxExport).toHaveBeenCalledTimes(1);

    // 批量模式零选中：主工具栏导出按钮隐藏，仅保留禁用态的批量导出按钮
    rendered.rerender(
      <SkillManagerLibraryHeader
        {...baseProps}
        isSelectionMode={true}
        selectedCount={0}
      />,
    );
    const zeroSelectedButtons = screen.getAllByRole("button", {
      name: "Export skills-lock.json",
    });
    expect(zeroSelectedButtons).toHaveLength(1);
    expect(zeroSelectedButtons[0]).toBeDisabled();
    fireEvent.click(zeroSelectedButtons[0]);
    expect(onOpenNpxExport).toHaveBeenCalledTimes(1);

    // 批量模式有选中：仍只显示批量栏导出按钮且可点击
    rendered.rerender(
      <SkillManagerLibraryHeader
        {...baseProps}
        isSelectionMode={true}
        selectedCount={1}
      />,
    );
    const activeBatchButtons = screen.getAllByRole("button", {
      name: "Export skills-lock.json",
    });
    expect(activeBatchButtons).toHaveLength(1);
    expect(activeBatchButtons[0]).toBeEnabled();
    fireEvent.click(activeBatchButtons[0]);
    expect(onOpenNpxExport).toHaveBeenCalledTimes(2);
  });

  it("guards selectFolder against double-click reentrancy and catches folder-picker rejections cleanly", async () => {
    exportNpxSkillsLockMock.mockResolvedValueOnce(buildExportResult());

    let resolveFolder: ((value: string | null) => void) | null = null;
    selectFolderMock.mockReturnValueOnce(
      new Promise<string | null>((resolve) => {
        resolveFolder = resolve;
      }),
    );
    exportNpxSkillsLockMock.mockResolvedValueOnce(
      buildExportResult("/tmp/once/skills-lock.json"),
    );

    await renderWithI18n(
      <ToastProvider>
        <SkillNpxExportDialog
          isOpen={true}
          onClose={vi.fn()}
          totalSkillCount={1}
        />
      </ToastProvider>,
      { language: "zh" },
    );
    expect(
      await screen.findByTestId("npx-export-json-preview"),
    ).toBeInTheDocument();

    const saveButton = screen.getByRole("button", { name: "保存到文件" });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);
    expect(selectFolderMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      if (resolveFolder) {
        resolveFolder("/tmp/once");
      }
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(exportNpxSkillsLockMock).toHaveBeenCalledTimes(2);
    });

    // 清空输入框后模拟 selectFolder reject：捕获错误并提示，不抛 unhandled rejection
    fireEvent.change(screen.getByLabelText("目标文件路径（可选）"), {
      target: { value: "" },
    });
    selectFolderMock.mockRejectedValueOnce(new Error("Dialog service crashed"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存到文件" }));
    });
    expect(
      screen.getAllByText("Dialog service crashed").length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByRole("button", { name: "保存到文件" })).toBeEnabled();
  });

  it("aborts pending OUTPUT_EXISTS overwrite confirmation when the dialog closes before write settles", async () => {
    exportNpxSkillsLockMock.mockResolvedValueOnce(buildExportResult());
    selectFolderMock.mockResolvedValueOnce("/tmp/stale-dialog");

    let rejectWrite: ((error: Error) => void) | null = null;
    exportNpxSkillsLockMock.mockReturnValueOnce(
      new Promise<ExportNpxSkillsLockResult>((_, reject) => {
        rejectWrite = reject;
      }),
    );

    const confirmSpy = vi
      .spyOn(confirmation, "requestConfirmation")
      .mockResolvedValue(true);

    const rendered = await renderWithI18n(
      <ToastProvider>
        <SkillNpxExportDialog
          isOpen={true}
          onClose={vi.fn()}
          totalSkillCount={1}
        />
      </ToastProvider>,
      { language: "zh" },
    );
    expect(
      await screen.findByTestId("npx-export-json-preview"),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存到文件" }));
      await Promise.resolve();
    });
    expect(exportNpxSkillsLockMock).toHaveBeenCalledTimes(2);

    // 关闭弹窗后，旧写请求才抛 OUTPUT_EXISTS
    rendered.rerender(
      <ToastProvider>
        <SkillNpxExportDialog
          isOpen={false}
          onClose={vi.fn()}
          totalSkillCount={1}
        />
      </ToastProvider>,
    );

    await act(async () => {
      if (rejectWrite) {
        rejectWrite(
          new Error("OUTPUT_EXISTS: /tmp/stale-dialog/skills-lock.json"),
        );
      }
      await Promise.resolve();
    });

    expect(confirmSpy).not.toHaveBeenCalled();
    expect(exportNpxSkillsLockMock).toHaveBeenCalledTimes(2);
    confirmSpy.mockRestore();
  });

  it("preserves trailing spaces in real directory names when joining lockfile paths", async () => {
    expect(joinLockfilePath("/tmp/Suffix ")).toBe(
      "/tmp/Suffix /skills-lock.json",
    );
    expect(joinLockfilePath("/tmp/Suffix /")).toBe(
      "/tmp/Suffix /skills-lock.json",
    );
    expect(joinLockfilePath("C:\\Users\\demo\\Suffix ")).toBe(
      "C:\\Users\\demo\\Suffix \\skills-lock.json",
    );
    expect(joinLockfilePath("/")).toBe("/skills-lock.json");
    expect(joinLockfilePath("C:\\")).toBe("C:\\skills-lock.json");

    exportNpxSkillsLockMock
      .mockResolvedValueOnce(buildExportResult())
      .mockResolvedValueOnce(
        buildExportResult("/tmp/Suffix /skills-lock.json"),
      );
    selectFolderMock.mockResolvedValueOnce("/tmp/Suffix ");

    await renderWithI18n(
      <ToastProvider>
        <SkillNpxExportDialog
          isOpen={true}
          onClose={vi.fn()}
          totalSkillCount={1}
        />
      </ToastProvider>,
      { language: "zh" },
    );
    expect(
      await screen.findByTestId("npx-export-json-preview"),
    ).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存到文件" }));
    });

    expect(exportNpxSkillsLockMock).toHaveBeenNthCalledWith(2, {
      outputPath: "/tmp/Suffix /skills-lock.json",
      overwrite: false,
    });
  });

  it("keeps the active batch save session intact when the parent rerenders with a new array containing the same selectedSkillIds", async () => {
    exportNpxSkillsLockMock.mockResolvedValueOnce(buildExportResult());

    let resolveFolder: ((value: string | null) => void) | null = null;
    selectFolderMock.mockReturnValueOnce(
      new Promise<string | null>((resolve) => {
        resolveFolder = resolve;
      }),
    );
    exportNpxSkillsLockMock.mockResolvedValueOnce(
      buildExportResult("/tmp/stable-rerender/skills-lock.json"),
    );

    const rendered = await renderWithI18n(
      <ToastProvider>
        <SkillNpxExportDialog
          isOpen={true}
          onClose={vi.fn()}
          selectedSkillIds={["skill-1", "skill-2"]}
          totalSkillCount={5}
        />
      </ToastProvider>,
      { language: "zh" },
    );

    await waitFor(() => {
      expect(exportNpxSkillsLockMock).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByTestId("npx-export-json-preview"),
    ).toBeInTheDocument();

    // 点击保存并挂起 selectFolder()
    fireEvent.click(screen.getByRole("button", { name: "保存到文件" }));
    expect(selectFolderMock).toHaveBeenCalledTimes(1);

    // 选目录期间父组件使用同值新数组实例重渲染
    rendered.rerender(
      <ToastProvider>
        <SkillNpxExportDialog
          isOpen={true}
          onClose={vi.fn()}
          selectedSkillIds={["skill-1", "skill-2"]}
          totalSkillCount={5}
        />
      </ToastProvider>,
    );

    // 不应重复拉取预览，也不应作废当前保存会话
    expect(exportNpxSkillsLockMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      if (resolveFolder) {
        resolveFolder("/tmp/stable-rerender");
      }
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(exportNpxSkillsLockMock).toHaveBeenCalledTimes(2);
    });
    expect(exportNpxSkillsLockMock).toHaveBeenNthCalledWith(2, {
      skillIds: ["skill-1", "skill-2"],
      outputPath: "/tmp/stable-rerender/skills-lock.json",
      overwrite: false,
    });
    expect(
      screen.getByText("已保存至 /tmp/stable-rerender/skills-lock.json"),
    ).toBeInTheDocument();
  });
});
