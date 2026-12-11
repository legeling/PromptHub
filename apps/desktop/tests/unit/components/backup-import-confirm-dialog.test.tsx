import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { BackupImportConfirmDialog } from "../../../src/renderer/components/settings/BackupImportConfirmDialog";
import type { BackupImportPreviewState } from "../../../src/renderer/hooks/useBackupImportController";
import { renderWithI18n } from "../../helpers/i18n";

const SUPPORTED_LOCALES = [
  "zh",
  "zh-TW",
  "en",
  "ja",
  "de",
  "es",
  "fr",
] as const;

function createMockImportPreview(
  skippedPrompts = 0,
): BackupImportPreviewState {
  return {
    file: new File(["{}"], "prompthub-backup.zip", {
      type: "application/zip",
    }),
    summary: {
      kind: "legacy-payload",
      exportedAt: "2026-12-11T10:00:00.000Z",
      counts: {
        prompts: 12,
        folders: 3,
        versions: 24,
        promptRelations: 2,
        outputFormatItems: 4,
        rules: 1,
        skills: 5,
        skillVersions: 6,
        skillFiles: 10,
        mcpServers: 2,
        plugins: 1,
        pluginFiles: 3,
        images: 0,
        videos: 0,
      },
      skipped: {
        prompts: skippedPrompts,
        folders: 0,
        versions: 0,
        promptRelations: 0,
        outputFormatItems: 0,
        rules: 0,
        skills: 0,
        skillVersions: 0,
        skillFiles: 0,
      },
    },
  };
}

describe("BackupImportConfirmDialog", () => {
  it.each(SUPPORTED_LOCALES)(
    "uses wide adaptive confirmation layout across %s locale labels",
    async (language) => {
      const onClose = vi.fn();
      const onConfirm = vi.fn();
      const { i18n } = await renderWithI18n(
        <BackupImportConfirmDialog
          importPreview={createMockImportPreview()}
          confirmingImport={false}
          onClose={onClose}
          onConfirm={onConfirm}
        />,
        {
          language,
        },
      );

      const expectedCancel = i18n.t("common.cancel");
      const expectedConfirm = i18n.t("settings.importConfirmAction");
      const dialog = screen.getByRole("alertdialog");
      const cancelButton = screen.getByRole("button", {
        name: expectedCancel,
      });
      const confirmButton = screen.getByRole("button", {
        name: expectedConfirm,
      });

      expect(dialog.className).toContain("max-w-lg");
      expect(cancelButton.parentElement?.className).toContain("flex-wrap");
      expect(cancelButton.className).toContain("grow");
      expect(cancelButton.className).toContain("whitespace-nowrap");
      expect(cancelButton.className).not.toContain("flex-1");
      expect(confirmButton.className).toContain("grow");
      expect(confirmButton.className).toContain("min-h-10");
      expect(confirmButton.className).toContain("max-w-full");
      expect(confirmButton.className).toContain("bg-red-600");
      expect(confirmButton.className).not.toContain("flex-1");

      fireEvent.click(confirmButton);
      fireEvent.click(cancelButton);

      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    },
  );

  it("disables actions while confirming and displays skipped record details", async () => {
    await renderWithI18n(
      <BackupImportConfirmDialog
        importPreview={createMockImportPreview(2)}
        confirmingImport={true}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
      />,
      {
        language: "zh",
      },
    );

    const cancelButton = screen.getByRole("button", {
      name: "取消",
    });
    const confirmButton = screen.getByRole("button", {
      name: "先备份当前数据再导入",
    });

    expect(cancelButton).toBeDisabled();
    expect(confirmButton).toBeDisabled();
    expect(screen.getByText(/prompts: 2/)).toBeInTheDocument();
  });
});
