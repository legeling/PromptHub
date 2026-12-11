import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExportNpxSkillsLockResult } from "@prompthub/shared/types";

import { SkillManagerLibraryHeader } from "../../../src/renderer/components/skill/SkillManagerLibraryHeader";
import { SkillNpxExportDialog } from "../../../src/renderer/components/skill/SkillNpxExportDialog";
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

  it("exposes export entry in SkillManagerLibraryHeader toolbar and batch actions", async () => {
    const onOpenNpxExport = vi.fn();
    const enI18n = await createTestI18n("en");
    const { i18n } = await renderWithI18n(
      <SkillManagerLibraryHeader
        activeSourceFilterKey="all"
        allVisibleSelected={false}
        canDistribute={true}
        canExportNpxLock={true}
        currentPage={1}
        distributionStatsLabel={null}
        effectiveFilterType="all"
        effectiveStoreView="my-skills"
        filteredCount={2}
        galleryColumnOptions={[{ value: "auto", label: "Auto" }]}
        galleryColumns="auto"
        hasActiveSourceFilter={false}
        headerSubtitle="Subtitle"
        headerTitle="My Skills"
        isDistributionView={false}
        isRefreshingLibrary={false}
        isSelectionMode={true}
        mySkillFilterOptions={[]}
        onBatchDelete={vi.fn()}
        onBatchDeploy={vi.fn()}
        onBatchFavorite={vi.fn()}
        onBatchTags={vi.fn()}
        onClearSkillTags={vi.fn()}
        onFilterChange={vi.fn()}
        onGalleryColumnsChange={vi.fn()}
        onOpenNpxExport={onOpenNpxExport}
        onRefresh={vi.fn()}
        onSelectAllVisible={vi.fn()}
        onSourceFilterChange={vi.fn()}
        onToggleSelectionMode={vi.fn()}
        onToggleSkillTag={vi.fn()}
        onViewModeChange={vi.fn()}
        pageSize={24}
        selectedCount={1}
        selectedSkillsAreFavorites={false}
        skillActiveTags={[]}
        skillTagOptions={[]}
        sourceFilterOptions={[{ value: "all", label: "All" }]}
        t={enI18n.t}
        totalPages={1}
        totalSkillCount={2}
        viewMode="gallery"
        webSkillLibraryMode={false}
      />,
      { language: "en" },
    );

    expect(i18n).toBeDefined();
    const exportButtons = screen.getAllByRole("button", {
      name: "Export skills-lock.json",
    });
    expect(exportButtons.length).toBe(2);
    fireEvent.click(exportButtons[0]);
    expect(onOpenNpxExport).toHaveBeenCalledTimes(1);
  });
});
