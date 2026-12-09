/** @vitest-environment node */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  WorkspaceSnapshotProgressEvent,
  WorkspaceSnapshotResponse,
} from "@prompthub/shared/types/workspace-snapshot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  WORKSPACE_SNAPSHOT_ERROR_INSUFFICIENT_SPACE,
  WorkspaceSnapshotSpaceError,
} from "../../../src/main/services/workspace-snapshot-preflight";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const mocks = vi.hoisted(() => ({
  showSaveDialog: vi.fn(),
  closeDatabase: vi.fn(),
  initDatabase: vi.fn(),
  getCacheDir: vi.fn(),
  getUserDataPath: vi.fn(),
  exportWorkspaceArchive: vi.fn(),
  restore: vi.fn(),
}));
vi.mock("electron", () => ({
  dialog: { showSaveDialog: mocks.showSaveDialog },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
  },
  safeStorage: {},
}));
vi.mock("../../../src/main/database", () => ({
  closeDatabase: mocks.closeDatabase,
  initDatabase: mocks.initDatabase,
}));
vi.mock("../../../src/main/runtime-paths", () => ({
  getCacheDir: mocks.getCacheDir,
  getUserDataPath: mocks.getUserDataPath,
}));
vi.mock("../../../src/main/services/workspace-snapshot-service", () => ({
  exportWorkspaceArchive: mocks.exportWorkspaceArchive,
}));
vi.mock("../../../src/main/services/portable-snapshot-restore", () => ({
  restorePortableSnapshotArchive: mocks.restore,
}));

describe("workspace snapshot IPC lifecycle, progress, and errors", () => {
  let cacheDir: string;

  beforeEach(() => {
    handlers.clear();
    vi.clearAllMocks();
    cacheDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "prompthub-snapshot-ipc-"),
    );
    mocks.getCacheDir.mockReturnValue(cacheDir);
    mocks.getUserDataPath.mockReturnValue(path.join(cacheDir, "user-data"));
    mocks.restore.mockResolvedValue({ success: true, needsRestart: true });
  });

  afterEach(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it("reopens the restored database and rebinds database IPC before returning", async () => {
    const order: string[] = [];
    mocks.closeDatabase.mockImplementation(() => order.push("close"));
    mocks.restore.mockImplementation(async () => {
      order.push("restore");
      return { success: true, needsRestart: true };
    });
    mocks.initDatabase.mockImplementation(() => order.push("open"));
    const onDatabaseReopened = vi.fn(() => order.push("rebind-ipc"));
    const scheduleRelaunch = vi.fn(() => order.push("relaunch"));

    const { registerWorkspaceSnapshotIPC } = await import(
      "../../../src/main/services/workspace-snapshot-ipc"
    );
    registerWorkspaceSnapshotIPC(scheduleRelaunch, onDatabaseReopened);
    const handler = handlers.get(IPC_CHANNELS.DATA_WORKSPACE_SNAPSHOT);
    if (!handler) {
      throw new Error("Workspace snapshot IPC handler not registered");
    }

    const event = {
      sender: { id: 1, isDestroyed: () => false, once: vi.fn(), send: vi.fn() },
    };
    const begun = (await handler(event, {
      action: "begin-import",
      sizeBytes: 1,
    })) as WorkspaceSnapshotResponse;
    expect(begun.success).toBe(true);
    const bytes = Buffer.from("x");
    await handler(event, {
      action: "append",
      sessionId: begun.sessionId,
      offset: 0,
      data: bytes.toString("base64"),
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    });

    const restored = await handler(event, {
      action: "restore",
      sessionId: begun.sessionId,
    });

    expect(restored).toEqual({ success: true, needsRestart: true });
    expect(order).toEqual([
      "close",
      "restore",
      "open",
      "rebind-ipc",
      "relaunch",
    ]);
    expect(scheduleRelaunch).toHaveBeenCalledWith(500);
    expect(onDatabaseReopened).toHaveBeenCalledOnce();
  });

  it("forwards includeMedia, pushes progress events to sender, and surfaces structured errors", async () => {
    const destination = path.join(cacheDir, "exported.zip");
    mocks.showSaveDialog.mockResolvedValue({
      canceled: false,
      filePath: destination,
    });
    mocks.exportWorkspaceArchive.mockImplementation(
      async (
        targetPath: string,
        _onReopened: unknown,
        options?: {
          includeMedia?: boolean;
          onProgress?: (event: WorkspaceSnapshotProgressEvent) => void;
        },
      ) => {
        fs.writeFileSync(targetPath, Buffer.from("zip-bytes"));
        if (options?.onProgress) {
          options.onProgress({
            operationId: "op-1",
            action: "export",
            phase: "archiving",
            includeMedia: Boolean(options.includeMedia),
            processedFiles: 1,
            totalFiles: 2,
            processedBytes: 128,
            totalBytes: 256,
            mediaFileCount: 0,
            mediaBytes: 0,
            currentFile: "data/prompthub.db",
          });
        }
        return { prompts: 3, images: 0 };
      },
    );

    const { registerWorkspaceSnapshotIPC } = await import(
      "../../../src/main/services/workspace-snapshot-ipc"
    );
    registerWorkspaceSnapshotIPC(vi.fn(), vi.fn());
    const handler = handlers.get(IPC_CHANNELS.DATA_WORKSPACE_SNAPSHOT);
    if (!handler) {
      throw new Error("Workspace snapshot IPC handler not registered");
    }

    const sendMock = vi.fn();
    const event = {
      sender: { id: 2, isDestroyed: () => false, once: vi.fn(), send: sendMock },
    };

    const exported = (await handler(event, {
      action: "export",
      includeMedia: false,
    })) as WorkspaceSnapshotResponse;
    expect(exported.success).toBe(true);
    expect(exported.includeMedia).toBe(false);
    expect(exported.filePath).toBe(destination);
    expect(exported.sizeBytes).toBe(9);
    expect(exported.counts).toEqual({ prompts: 3, images: 0 });
    expect(sendMock).toHaveBeenCalledWith(
      IPC_CHANNELS.DATA_WORKSPACE_SNAPSHOT_PROGRESS,
      expect.objectContaining({
        phase: "archiving",
        includeMedia: false,
      }),
    );

    mocks.exportWorkspaceArchive.mockRejectedValueOnce(
      new WorkspaceSnapshotSpaceError({
        targetArea: "destination",
        requiredBytes: 9 * 1024 * 1024 * 1024,
        availableBytes: 2 * 1024 * 1024 * 1024,
        includeMedia: true,
      }),
    );

    const failed = (await handler(event, {
      action: "export",
      includeMedia: true,
    })) as WorkspaceSnapshotResponse;
    expect(failed.success).toBe(false);
    expect(failed.errorCode).toBe(WORKSPACE_SNAPSHOT_ERROR_INSUFFICIENT_SPACE);
    expect(failed.error).toMatch(/Insufficient disk space/i);
  });
});
