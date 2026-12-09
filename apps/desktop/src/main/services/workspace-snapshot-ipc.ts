import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { dialog, ipcMain, safeStorage } from "electron";

import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import {
  WORKSPACE_SNAPSHOT_CHUNK_BYTES,
  type WorkspaceSnapshotProgressEvent,
  type WorkspaceSnapshotRequest,
  type WorkspaceSnapshotResponse,
} from "@prompthub/shared/types/workspace-snapshot";

import { closeDatabase, initDatabase } from "../database";
import { getCacheDir, getUserDataPath } from "../runtime-paths";
import { restorePortableSnapshotArchive } from "./portable-snapshot-restore";
import { exportWorkspaceArchive } from "./workspace-snapshot-service";

const RELAUNCH_DELAY_MS = 500;
const BASE64_CHUNK_MAX_LENGTH =
  Math.ceil(WORKSPACE_SNAPSHOT_CHUNK_BYTES / 3) * 4;

interface Session {
  ownerId?: number;
  file: string;
  mode: "capture" | "import";
  sizeBytes: number;
  written: number;
}

/**
 * 解析并校验请求中的可选 `includeMedia` 布尔字段（未传入时默认 true）。
 *
 * @param value - 请求携带的原始 `includeMedia` 值
 * @returns 校验后的布尔值
 * @throws {Error} 当 `includeMedia` 非布尔值且非 undefined 时抛出异常
 */
function resolveIncludeMediaFlag(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (typeof value !== "boolean") {
    throw new Error("Invalid workspace snapshot includeMedia flag");
  }
  return value;
}

/**
 * 提取错误对象上的结构化错误码（若存在）。
 *
 * @param error - 捕获到的异常对象
 * @returns 错误码或 undefined
 * @throws {Error} 本函数不主动抛出异常
 */
function extractSnapshotErrorCode(error: unknown): string | undefined {
  if (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

/**
 * 将主进程进度事件安全推送给发起请求的渲染进程窗口。
 *
 * @param sender - 触发 IPC 的 WebContents
 * @param progress - 进度事件负载
 * @throws {Error} 本函数不主动抛出异常
 */
function sendProgressToRenderer(
  sender: Electron.WebContents | undefined,
  progress: WorkspaceSnapshotProgressEvent,
): void {
  if (!sender || sender.isDestroyed()) {
    return;
  }
  if (typeof sender.send !== "function") {
    return;
  }
  sender.send(IPC_CHANNELS.DATA_WORKSPACE_SNAPSHOT_PROGRESS, progress);
}

/**
 * 生成本地全量或轻量备份的默认保存文件名。
 *
 * @param includeMedia - 是否包含媒体文件
 * @returns 带日期戳的默认 ZIP 文件名
 * @throws {Error} 本函数不主动抛出异常
 */
function buildDefaultExportFilename(includeMedia: boolean): string {
  const dateStamp = new Date().toISOString().slice(0, 10);
  if (includeMedia) {
    return `prompthub-backup-${dateStamp}.zip`;
  }
  return `prompthub-backup-no-media-${dateStamp}.zip`;
}

/**
 * 注册工作区快照 IPC 处理器（支持本地导出、远端抓取/导入会话、实时进度推送与明确报错透出）。
 *
 * @param scheduleRelaunch - 恢复成功后延迟重启应用回调
 * @param onDatabaseReopened - 数据库重开后的 IPC 重绑回调
 * @throws {Error} 本函数不主动抛出异常
 */
export function registerWorkspaceSnapshotIPC(
  scheduleRelaunch: (delayMs: number) => void,
  onDatabaseReopened?: () => void,
): void {
  const sessions = new Map<string, Session>();
  const owners = new Set<number>();

  function getSession(id: string): Session {
    const value = sessions.get(id);
    if (!value) {
      throw new Error("Unknown workspace snapshot session");
    }
    return value;
  }

  function disposeSession(id: string): void {
    const value = getSession(id);
    fs.rmSync(path.dirname(value.file), { recursive: true, force: true });
    sessions.delete(id);
  }

  async function execute(
    request: WorkspaceSnapshotRequest,
    sender?: Electron.WebContents,
  ): Promise<WorkspaceSnapshotResponse> {
    if (!request || typeof request !== "object") {
      throw new Error("Invalid workspace snapshot request");
    }

    if (request.action === "export") {
      const includeMedia = resolveIncludeMediaFlag(request.includeMedia);
      const selected = await dialog.showSaveDialog({
        defaultPath: buildDefaultExportFilename(includeMedia),
        filters: [
          {
            name: "ZIP Archive",
            extensions: ["zip"],
          },
        ],
      });
      if (selected.canceled || !selected.filePath) {
        return {
          success: true,
          canceled: true,
        };
      }

      const operationId = crypto.randomUUID();
      const counts = await exportWorkspaceArchive(
        selected.filePath,
        onDatabaseReopened,
        {
          includeMedia,
          operationId,
          action: "export",
          onProgress: (progress) => {
            sendProgressToRenderer(sender, progress);
          },
        },
      );
      const archiveStats = fs.statSync(selected.filePath);
      return {
        success: true,
        filePath: selected.filePath,
        includeMedia,
        operationId,
        counts,
        sizeBytes: archiveStats.size,
      };
    }

    if (request.action === "capture" || request.action === "begin-import") {
      if (
        request.action === "begin-import" &&
        (!Number.isSafeInteger(request.sizeBytes) || request.sizeBytes < 1)
      ) {
        throw new Error("Invalid snapshot size");
      }

      let includeMedia = true;
      if (request.action === "capture") {
        includeMedia = resolveIncludeMediaFlag(request.includeMedia);
      }
      const id = crypto.randomUUID();
      const directory = path.join(getCacheDir(), "workspace-transfers", id);
      const file = path.join(directory, "snapshot.zip");
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

      try {
        let counts: Record<string, number> | undefined;
        let sizeBytes: number;
        let mode: "capture" | "import";

        if (request.action === "capture") {
          mode = "capture";
          counts = await exportWorkspaceArchive(file, onDatabaseReopened, {
            includeMedia,
            operationId: id,
            action: "capture",
            onProgress: (progress) => {
              sendProgressToRenderer(sender, progress);
            },
          });
          sizeBytes = fs.statSync(file).size;
        } else {
          mode = "import";
          fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
          sizeBytes = request.sizeBytes;
        }

        if (sender && sender.isDestroyed()) {
          throw new Error("Snapshot window closed");
        }

        sessions.set(id, {
          ownerId: sender?.id,
          file,
          mode,
          sizeBytes,
          written: 0,
        });
        return {
          success: true,
          sessionId: id,
          sizeBytes,
          counts,
          includeMedia,
        };
      } catch (error) {
        fs.rmSync(directory, { recursive: true, force: true });
        throw error;
      }
    }

    if (!("sessionId" in request) || typeof request.sessionId !== "string") {
      throw new Error("Missing snapshot session");
    }

    const value = getSession(request.sessionId);
    if (value.ownerId !== sender?.id) {
      throw new Error("Snapshot session belongs to another window");
    }

    if (request.action === "dispose") {
      disposeSession(request.sessionId);
      return { success: true };
    }

    if (request.action === "read") {
      if (
        value.mode !== "capture" ||
        !Number.isSafeInteger(request.offset) ||
        request.offset < 0 ||
        request.offset >= value.sizeBytes
      ) {
        throw new Error("Invalid snapshot offset");
      }

      const fd = fs.openSync(value.file, "r");
      const buffer = Buffer.alloc(
        Math.min(
          WORKSPACE_SNAPSHOT_CHUNK_BYTES,
          value.sizeBytes - request.offset,
        ),
      );
      try {
        const count = fs.readSync(fd, buffer, 0, buffer.length, request.offset);
        if (count !== buffer.length) {
          throw new Error("Snapshot truncated");
        }
      } finally {
        fs.closeSync(fd);
      }

      return {
        success: true,
        sizeBytes: buffer.length,
        data: buffer.toString("base64"),
        sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
      };
    }

    if (request.action === "append") {
      if (
        value.mode !== "import" ||
        request.offset !== value.written ||
        typeof request.data !== "string" ||
        request.data.length > BASE64_CHUNK_MAX_LENGTH
      ) {
        throw new Error("Invalid snapshot chunk");
      }

      const bytes = Buffer.from(request.data, "base64");
      const digest = crypto.createHash("sha256").update(bytes).digest("hex");
      if (
        bytes.length < 1 ||
        bytes.toString("base64") !== request.data ||
        value.written + bytes.length > value.sizeBytes ||
        digest !== request.sha256
      ) {
        throw new Error("Snapshot chunk integrity failed");
      }

      fs.appendFileSync(value.file, bytes);
      value.written += bytes.length;
      return { success: true };
    }

    if (request.action === "restore") {
      if (value.mode !== "import" || value.written !== value.sizeBytes) {
        throw new Error("Incomplete workspace snapshot");
      }

      closeDatabase();
      const result = await restorePortableSnapshotArchive({
        archivePath: value.file,
        activeRoot: getUserDataPath(),
        cacheRoot: getCacheDir(),
        encryption: safeStorage,
      }).finally(() => {
        initDatabase();
        if (onDatabaseReopened) {
          onDatabaseReopened();
        }
      });
      if (result.success) {
        scheduleRelaunch(RELAUNCH_DELAY_MS);
      }
      return result;
    }

    throw new Error("Unknown workspace snapshot action");
  }

  ipcMain.handle(
    IPC_CHANNELS.DATA_WORKSPACE_SNAPSHOT,
    async (event, request: WorkspaceSnapshotRequest) => {
      try {
        const sender = event.sender;
        if (sender && !owners.has(sender.id)) {
          owners.add(sender.id);
          sender.once("destroyed", () => {
            owners.delete(sender.id);
            for (const [id, value] of sessions) {
              if (value.ownerId === sender.id) {
                try {
                  disposeSession(id);
                } catch (error) {
                  console.error("Snapshot session cleanup failed", error);
                }
              }
            }
          });
        }
        return await execute(request, sender);
      } catch (error) {
        let errorMessage = String(error);
        if (error instanceof Error) {
          errorMessage = error.message;
        }
        const errorCode = extractSnapshotErrorCode(error);
        return {
          success: false,
          error: errorMessage,
          errorCode,
        };
      }
    },
  );
}
