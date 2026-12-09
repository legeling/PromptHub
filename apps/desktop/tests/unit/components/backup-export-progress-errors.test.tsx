import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkspaceSnapshotProgressEvent } from "@prompthub/shared/types/workspace-snapshot";
import { DataSettings } from "../../../src/renderer/components/settings/DataSettings";
import {
  BACKUP_ERROR_CANCELED,
  BACKUP_ERROR_CONCURRENT_MODIFICATION,
  BACKUP_ERROR_INSUFFICIENT_DISK_SPACE,
  BACKUP_ERROR_LIMIT_EXCEEDED,
  BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
  BackupExportError,
  RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
  createBackupExportError,
  stripBackupInternalPrefix,
} from "../../../src/renderer/services/backup-export-errors";
import { downloadSelectiveExport } from "../../../src/renderer/services/database-backup";
import { runFullExportBackup } from "../../../src/renderer/services/backup-orchestrator";
import { listUpgradeBackups } from "../../../src/renderer/services/upgrade-backup";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const BYTES_PER_MIB = 1024 * 1024;
const HALF_GIB_BYTES = 512 * BYTES_PER_MIB;
const ONE_GIB_BYTES = 1024 * BYTES_PER_MIB;
const PROCESSED_FILE_COUNT = 10;
const TOTAL_FILE_COUNT = 20;
const OVER_LIMIT_MEDIA_BYTES = 320 * BYTES_PER_MIB;

const useToastMock = vi.fn();

vi.mock("../../../src/renderer/components/ui/Toast", () => ({
  useToast: () => useToastMock(),
}));

vi.mock("../../../src/renderer/services/database-backup", async () => {
  const actual = await vi.importActual<
    typeof import("../../../src/renderer/services/database-backup")
  >("../../../src/renderer/services/database-backup");
  return {
    ...actual,
    downloadSelectiveExport: vi.fn(),
  };
});

vi.mock("../../../src/renderer/services/backup-orchestrator", () => ({
  runFullExportBackup: vi.fn(),
  runS3ConnectionCheck: vi.fn(),
  runS3Download: vi.fn(),
  runS3Upload: vi.fn(),
  runSelfHostedConnectionCheck: vi.fn(),
  runSelfHostedPull: vi.fn(),
  runSelfHostedPush: vi.fn(),
  runWebDAVConnectionCheck: vi.fn(),
  runWebDAVDownload: vi.fn(),
  runWebDAVUpload: vi.fn(),
}));

vi.mock("../../../src/renderer/services/upgrade-backup", () => ({
  createUpgradeBackup: vi.fn(),
  listUpgradeBackups: vi.fn(),
  deleteUpgradeBackup: vi.fn(),
  restoreUpgradeBackup: vi.fn(),
}));

function buildProgressEvent(
  overrides: Partial<WorkspaceSnapshotProgressEvent>,
): WorkspaceSnapshotProgressEvent {
  return {
    operationId: "op-1",
    action: "export",
    phase: "preflight",
    includeMedia: true,
    processedFiles: 0,
    totalFiles: 0,
    processedBytes: 0,
    totalBytes: 0,
    mediaFileCount: 0,
    mediaBytes: 0,
    ...overrides,
  };
}

describe("BackupPanel full backup progress, includeMedia, and error surfacing", () => {
  let showToast: ReturnType<typeof vi.fn>;
  let progressListener: ((event: WorkspaceSnapshotProgressEvent) => void) | null;
  let unsubscribeSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    showToast = vi.fn();
    progressListener = null;
    unsubscribeSpy = vi.fn();
    useToastMock.mockReturnValue({ showToast });
    vi.mocked(listUpgradeBackups).mockResolvedValue([]);
    installWindowMocks({
      electron: {
        onWorkspaceSnapshotProgress: vi.fn((listener) => {
          progressListener = listener;
          return unsubscribeSpy;
        }),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("tracks real-time export progress, ignores capture events, blocks duplicate clicks, and cleans up on unmount", async () => {
    let resolveBackup!: () => void;
    vi.mocked(runFullExportBackup).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBackup = () => resolve(null);
        }),
    );

    const rendered = await renderWithI18n(
      <DataSettings activeSubsection="backup" />,
      { language: "zh", settleAsyncEffects: true },
    );

    const backupButton = screen.getByRole("button", { name: "全量备份" });
    fireEvent.click(backupButton);
    fireEvent.click(backupButton);

    expect(runFullExportBackup).toHaveBeenCalledTimes(1);
    expect(backupButton).toBeDisabled();
    expect(await screen.findByTestId("full-backup-progress")).toBeVisible();

    act(() => {
      progressListener?.(
        buildProgressEvent({
          operationId: "capture-ignored",
          action: "capture",
          phase: "archiving",
          processedFiles: 1,
          totalFiles: 2,
          processedBytes: BYTES_PER_MIB,
          totalBytes: BYTES_PER_MIB * 2,
        }),
      );
    });
    expect(screen.queryByText(/已处理 1 \/ 2 个文件/)).not.toBeInTheDocument();

    act(() => {
      progressListener?.(buildProgressEvent({ phase: "preflight" }));
    });
    expect(screen.getByText("正在检查磁盘空间…")).toBeVisible();

    act(() => {
      progressListener?.(
        buildProgressEvent({
          phase: "archiving",
          processedFiles: PROCESSED_FILE_COUNT,
          totalFiles: TOTAL_FILE_COUNT,
          processedBytes: HALF_GIB_BYTES,
          totalBytes: ONE_GIB_BYTES,
          mediaFileCount: PROCESSED_FILE_COUNT,
          mediaBytes: ONE_GIB_BYTES,
        }),
      );
    });
    expect(screen.getByText("正在打包文件…")).toBeVisible();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
    expect(screen.getByText("512.0 MB / 1.0 GB")).toBeVisible();
    expect(screen.getByText("已处理 10 / 20 个文件")).toBeVisible();

    act(() => {
      progressListener?.(
        buildProgressEvent({
          phase: "completed",
          processedFiles: TOTAL_FILE_COUNT,
          totalFiles: TOTAL_FILE_COUNT,
          processedBytes: ONE_GIB_BYTES,
          totalBytes: ONE_GIB_BYTES,
          mediaFileCount: TOTAL_FILE_COUNT,
          mediaBytes: ONE_GIB_BYTES,
        }),
      );
      resolveBackup();
    });

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith("数据导出成功", "success");
    });
    expect(screen.getByText("已完成")).toBeVisible();

    rendered.unmount();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
  });

  it("passes includeMedia: false when the user unchecks local media", async () => {
    vi.mocked(runFullExportBackup).mockResolvedValue(null);

    await renderWithI18n(<DataSettings activeSubsection="backup" />, {
      language: "en",
      settleAsyncEffects: true,
    });

    const mediaCheckbox = screen.getByRole("checkbox", {
      name: "Include local images & videos",
    });
    expect(mediaCheckbox).toBeChecked();

    fireEvent.click(mediaCheckbox);
    expect(mediaCheckbox).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Full backup" }));

    await waitFor(() => {
      expect(runFullExportBackup).toHaveBeenCalledWith({
        currentVersion: "0.4.5",
        recordManualBackup: true,
        includeMedia: false,
      });
    });
  });

  it("surfaces structured disk space, concurrent modification, limit, and generic errors instead of swallowing them", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runFullExportBackup)
      .mockRejectedValueOnce(
        createBackupExportError(
          "Insufficient disk space for backup (destination): requires 5.00 GiB, available 1.20 GiB (short by 3.80 GiB).",
          BACKUP_ERROR_INSUFFICIENT_DISK_SPACE,
        ),
      )
      .mockRejectedValueOnce(
        createBackupExportError(
          "Source file changed",
          BACKUP_ERROR_CONCURRENT_MODIFICATION,
        ),
      )
      .mockRejectedValueOnce(
        createBackupExportError("Limit hit", BACKUP_ERROR_LIMIT_EXCEEDED),
      )
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'data:workspaceSnapshot': EACCES: permission denied, open '/readonly/backup.zip.tmp-4821-550e8400-e29b-41d4-a716-446655440000'",
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'data:workspaceSnapshot': EROFS: read-only file system, open '/Volumes/ReadOnly/backup.zip.tmp-4821-550e8400-e29b-41d4-a716-446655440000'",
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'data:workspaceSnapshot': EIO: input/output error, write '/dest/backup.zip.tmp-4821-550e8400-e29b-41d4-a716-446655440000'",
        ),
      )
      .mockRejectedValueOnce(
        createBackupExportError("Export canceled", BACKUP_ERROR_CANCELED),
      );

    await renderWithI18n(<DataSettings activeSubsection="backup" />, {
      language: "zh",
      settleAsyncEffects: true,
    });

    const backupButton = screen.getByRole("button", { name: "全量备份" });

    fireEvent.click(backupButton);
    const spaceAlert = await screen.findByTestId("backup-export-error-full");
    expect(spaceAlert).toHaveTextContent("磁盘空间不足");
    expect(spaceAlert).toHaveTextContent("5.00 GiB");
    expect(spaceAlert).toHaveTextContent("3.80 GiB");
    expect(showToast).toHaveBeenLastCalledWith(
      expect.stringContaining("磁盘空间不足"),
      "error",
    );

    for (const expectedText of [
      "备份期间文件发生了变动",
      "备份体量超出单文件限制",
      "没有目录或文件读写权限",
      "访问或写入对应目录/文件的权限",
      "EIO: input/output error, write '/dest/backup.zip'",
    ]) {
      fireEvent.click(backupButton);
      await waitFor(() => {
        expect(screen.getByTestId("backup-export-error-full")).toHaveTextContent(
          expectedText,
        );
      });
    }
    expect(screen.getByTestId("backup-export-error-full")).not.toHaveTextContent(
      ".tmp-4821-",
    );

    const toastCallsBeforeCancel = showToast.mock.calls.length;
    fireEvent.click(backupButton);
    await waitFor(() => {
      expect(screen.queryByTestId("backup-export-error-full")).not.toBeInTheDocument();
    });
    expect(showToast.mock.calls.length).toBe(toastCallsBeforeCancel);
  });

  it("shows readable inline alert when selective export hits the large media guard", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(downloadSelectiveExport).mockRejectedValueOnce(
      new BackupExportError("Media too large", {
        code: BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
        mediaBytes: OVER_LIMIT_MEDIA_BYTES,
        maxBytes: RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
      }),
    );

    await renderWithI18n(<DataSettings activeSubsection="backup" />, {
      language: "zh",
      settleAsyncEffects: true,
    });

    fireEvent.click(screen.getByRole("button", { name: "导出数据" }));

    const selectiveAlert = await screen.findByTestId("backup-export-error-selective");
    expect(selectiveAlert).toHaveTextContent("媒体体积过大");
    expect(selectiveAlert).toHaveTextContent("320.0 MB");
    expect(selectiveAlert).toHaveTextContent("256.0 MB");
  });

  it("strips real pid-scoped temp suffixes without altering user filenames like session.tmp-final.zip", () => {
    expect(
      stripBackupInternalPrefix(
        "Error invoking remote method 'data:workspaceSnapshot': EIO: write '/dest/session.tmp-final.zip'",
      ),
    ).toBe("EIO: write '/dest/session.tmp-final.zip'");

    expect(
      stripBackupInternalPrefix(
        "Error: EIO: write '/dest/session.tmp-final.zip.tmp-4821-550e8400-e29b-41d4-a716-446655440000'",
      ),
    ).toBe("EIO: write '/dest/session.tmp-final.zip'");
  });
});
