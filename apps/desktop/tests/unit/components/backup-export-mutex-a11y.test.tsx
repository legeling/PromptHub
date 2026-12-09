import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkspaceSnapshotProgressEvent } from "@prompthub/shared/types/workspace-snapshot";
import { DataSettings } from "../../../src/renderer/components/settings/DataSettings";
import {
  BACKUP_ERROR_CANCELED,
  createBackupExportError,
} from "../../../src/renderer/services/backup-export-errors";
import { downloadSelectiveExport } from "../../../src/renderer/services/database-backup";
import { runFullExportBackup } from "../../../src/renderer/services/backup-orchestrator";
import { listUpgradeBackups } from "../../../src/renderer/services/upgrade-backup";
import { renderWithI18n } from "../../helpers/i18n";
import { installWindowMocks } from "../../helpers/window";

const BYTES_PER_MIB = 1024 * 1024;
const HALF_GIB = 512 * BYTES_PER_MIB;
const ONE_GIB = 1024 * BYTES_PER_MIB;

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

describe("BackupPanel export mutex, unmount stale toast guard, cancel silence, and a11y", () => {
  let showToast: ReturnType<typeof vi.fn>;
  let progressListener: ((event: WorkspaceSnapshotProgressEvent) => void) | null;

  beforeEach(() => {
    vi.clearAllMocks();
    showToast = vi.fn();
    progressListener = null;
    useToastMock.mockReturnValue({ showToast });
    vi.mocked(listUpgradeBackups).mockResolvedValue([]);
    installWindowMocks({
      electron: {
        onWorkspaceSnapshotProgress: vi.fn((listener) => {
          progressListener = listener;
          return vi.fn();
        }),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces mutual exclusion between full backup and selective export and omits aria-valuenow while indeterminate", async () => {
    let resolveFull!: () => void;
    vi.mocked(runFullExportBackup).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFull = () => resolve(null);
        }),
    );

    await renderWithI18n(<DataSettings activeSubsection="backup" />, {
      language: "zh",
      settleAsyncEffects: true,
    });

    const fullButton = screen.getByRole("button", { name: "全量备份" });
    const selectiveButton = screen.getByRole("button", { name: "导出数据" });

    fireEvent.click(fullButton);

    expect(fullButton).toBeDisabled();
    expect(selectiveButton).toBeDisabled();
    fireEvent.click(selectiveButton);
    expect(downloadSelectiveExport).not.toHaveBeenCalled();

    const progressContainer = await screen.findByTestId("full-backup-progress");
    expect(progressContainer).toBeVisible();
    expect(screen.getByRole("progressbar")).not.toHaveAttribute("aria-valuenow");

    act(() => {
      progressListener?.({
        operationId: "op-a11y",
        action: "export",
        phase: "archiving",
        includeMedia: true,
        processedFiles: 5,
        totalFiles: 10,
        processedBytes: HALF_GIB,
        totalBytes: ONE_GIB,
        mediaFileCount: 5,
        mediaBytes: ONE_GIB,
      });
    });
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");

    act(() => {
      resolveFull();
    });
    await waitFor(() => {
      expect(selectiveButton).toBeEnabled();
    });
  });

  it("suppresses stale success or error toasts when unmounted mid-export", async () => {
    let resolveExport!: () => void;
    vi.mocked(downloadSelectiveExport).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveExport = resolve;
        }),
    );

    const rendered = await renderWithI18n(
      <DataSettings activeSubsection="backup" />,
      { language: "zh", settleAsyncEffects: true },
    );

    const selectiveButton = screen.getByRole("button", { name: "导出数据" });
    const fullButton = screen.getByRole("button", { name: "全量备份" });

    fireEvent.click(selectiveButton);
    expect(fullButton).toBeDisabled();
    expect(downloadSelectiveExport).toHaveBeenCalledTimes(1);

    rendered.unmount();

    await act(async () => {
      resolveExport();
      await Promise.resolve();
    });

    expect(showToast).not.toHaveBeenCalled();
  });

  it("does not show success or error toast when selective export save dialog is canceled", async () => {
    vi.mocked(downloadSelectiveExport).mockRejectedValueOnce(
      createBackupExportError("Export canceled", BACKUP_ERROR_CANCELED),
    );

    await renderWithI18n(<DataSettings activeSubsection="backup" />, {
      language: "zh",
      settleAsyncEffects: true,
    });

    fireEvent.click(screen.getByRole("button", { name: "导出数据" }));

    await waitFor(() => {
      expect(downloadSelectiveExport).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("button", { name: "导出数据" })).toBeEnabled();
    });

    expect(showToast).not.toHaveBeenCalled();
    expect(
      screen.queryByTestId("backup-export-error-selective"),
    ).not.toBeInTheDocument();
  });
});
