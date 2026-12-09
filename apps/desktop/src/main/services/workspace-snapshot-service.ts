import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  computePortableSnapshotConsistencyId,
  PORTABLE_SNAPSHOT_FORMAT_VERSION,
  PORTABLE_SNAPSHOT_MANIFEST_FILE_NAME,
  Zip64FileWriter,
  type PortableSnapshotManifest,
  type PortableSnapshotManifestEntry,
} from "@prompthub/core";
import {
  resolveWorkspaceSnapshotDirectLimits,
  scanWorkspaceSnapshotEstimate,
  stageWorkspaceSnapshotForDirectZip,
  WORKSPACE_SNAPSHOT_MANIFEST_RESERVE_ENTRIES,
  type WorkspaceSnapshotDirectLimits,
  type WorkspaceSnapshotDirectPlan,
} from "@prompthub/core/workspace-snapshot";
import type {
  WorkspaceSnapshotProgressEvent,
  WorkspaceSnapshotProgressPhase,
} from "@prompthub/shared/types/workspace-snapshot";

import { closeDatabase, initDatabase } from "../database";
import { getCacheDir, getUserDataPath } from "../runtime-paths";
import {
  buildSafeFailureLogDetails,
  writeWorkspaceSnapshotLog,
} from "./workspace-snapshot-log";
import { assertWorkspaceSnapshotDiskSpace } from "./workspace-snapshot-preflight";
import { workspaceSnapshotCountsFromDatabase } from "./workspace-snapshot-preview";

const PROGRESS_THROTTLE_INTERVAL_MS = 100;
const PORTABLE_MANIFEST_FILE_NAME = PORTABLE_SNAPSHOT_MANIFEST_FILE_NAME;
const WORKSPACE_SNAPSHOT_SCOPES = ["configuration", "workspace"];

/** 导出归档触及导出与恢复共享契约上限（条目数、清单大小或总字节数）时返回的错误码。 */
export const WORKSPACE_SNAPSHOT_ERROR_LIMIT_EXCEEDED = "SNAPSHOT_LIMIT_EXCEEDED";

/**
 * 导出归档超出与恢复端共享契约上限时抛出的结构化错误（确保绝不签发自己无法恢复的归档）。
 */
export class WorkspaceSnapshotLimitError extends Error {
  public readonly code = WORKSPACE_SNAPSHOT_ERROR_LIMIT_EXCEEDED;

  /**
   * 构造导出契约上限超限错误。
   *
   * @param message - 明确说明超限项、实际值与共享上限的可读消息
   * @throws {Error} 本构造函数不主动抛出异常
   */
  public constructor(message: string) {
    super(message);
    this.name = "WorkspaceSnapshotLimitError";
  }
}

/** 工作区归档导出可选配置。 */
export interface ExportWorkspaceArchiveOptions {
  /** 是否包含媒体目录（图片、视频、生图产物）；默认 true，设为 false 走轻量保底备份。 */
  includeMedia?: boolean;
  /** 操作追踪 ID；未指定时自动生成 UUID。 */
  operationId?: string;
  /** 触发动作类型（本地导出或远端同步抓取）。 */
  action?: "export" | "capture";
  /** 实时阶段与字节进度回调。 */
  onProgress?: (event: WorkspaceSnapshotProgressEvent) => void;
  /** 可选活跃工作区路径覆写（供隔离测试使用）。 */
  activeRootOverride?: string;
  /** 可选缓存目录覆写（供隔离测试使用）。 */
  cacheDirOverride?: string;
  /** 可选日志目录覆写（供隔离测试使用）。 */
  logsDirOverride?: string;
  /** 可注入分区可用空间探测函数（供空间不足测试使用）。 */
  getAvailableBytes?: (existingDirectoryPath: string) => Promise<number>;
  /** 可注入文件系统设备 ID 探测函数（供同盘/跨盘空间测试使用）。 */
  getFilesystemDeviceId?: (existingDirectoryPath: string) => Promise<number>;
  /** 可选导出与恢复共享上限覆写（仅用于边界测试）。 */
  limits?: WorkspaceSnapshotDirectLimits;
  /** 仅用于测试验证直写计划的暂存体量与条目分布。 */
  onDirectPlanReady?: (plan: WorkspaceSnapshotDirectPlan) => void;
  /** 仅用于测试故障注入，验证写失败时自动清理 .zip.tmp。 */
  injectWriteFailure?: (
    stage: "entry" | "finalize",
    archivePath?: string,
  ) => void;
}

/**
 * 提取错误对象上的结构化错误码（若存在）。
 *
 * @param error - 捕获到的异常对象
 * @returns 字符串错误码或 undefined
 * @throws {Error} 本函数不主动抛出异常
 */
function extractErrorCode(error: unknown): string | undefined {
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
 * 提取错误对象的可读消息文本。
 *
 * @param error - 捕获到的异常对象
 * @returns 可读错误消息
 * @throws {Error} 本函数不主动抛出异常
 */
function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * 安全触发进度回调，避免回调异常破坏主备份流程。
 *
 * @param callback - 调用方提供的进度回调
 * @param event - 进度事件负载
 * @throws {Error} 本函数不主动抛出异常
 */
function emitProgressSafely(
  callback: ExportWorkspaceArchiveOptions["onProgress"],
  event: WorkspaceSnapshotProgressEvent,
): void {
  if (!callback) {
    return;
  }
  try {
    callback(event);
  } catch (error) {
    console.error("Workspace snapshot progress listener failed", error);
  }
}

/**
 * 执行工作区 ZIP64 异步流式直写全量备份（或 `includeMedia: false` 轻量备份）。
 * 导出前先预估体积并预检目标盘与缓存盘可用空间；仅对 SQLite 与轻量元数据使用临时目录，
 * 媒体资产从源工作区单遍异步流式直写目标 `.zip.tmp`，刷盘后原子替换并在 `logs/` 留痕。
 *
 * @param destinationPath - 目标 `.zip` 归档输出路径
 * @param onDatabaseReopened - 数据库重开后的 IPC 重绑回调
 * @param options - 可选导出参数（含 `includeMedia`、进度回调与测试注入钩子）
 * @returns 快照业务数据与文件计数摘要
 * @throws {Error} 当空间不足、数据库校验失败、源文件被篡改或写入失败时抛出可读异常并清理全部临时文件
 */
export async function exportWorkspaceArchive(
  destinationPath: string,
  onDatabaseReopened?: () => void,
  options: ExportWorkspaceArchiveOptions = {},
): Promise<Record<string, number>> {
  const operationId = options.operationId ?? crypto.randomUUID();
  const action = options.action ?? "export";
  const includeMedia = options.includeMedia ?? true;
  const activeRoot = path.resolve(
    options.activeRootOverride ?? getUserDataPath(),
  );
  const cacheDir = path.resolve(options.cacheDirOverride ?? getCacheDir());
  const resolvedDestination = path.resolve(destinationPath);
  const tempSnapshotsRoot = path.join(cacheDir, "workspace-snapshots");
  const stagingPath = path.join(tempSnapshotsRoot, operationId);
  const temporaryZipPath = `${resolvedDestination}.tmp-${process.pid}-${operationId}`;
  const startedAtMs = Date.now();

  let currentPhase: WorkspaceSnapshotProgressPhase = "preflight";
  let totalFiles = 0;
  let totalBytes = 0;
  let processedFiles = 0;
  let processedBytes = 0;
  let mediaFileCount = 0;
  let mediaBytes = 0;
  let lastProgressEmittedAt = 0;
  let writer: Zip64FileWriter | null = null;
  let renamedToDestination = false;

  const buildProgressEvent = (
    phase: WorkspaceSnapshotProgressPhase,
    extras: {
      currentFile?: string;
      error?: string;
      errorCode?: string;
    } = {},
  ): WorkspaceSnapshotProgressEvent => ({
    operationId,
    action,
    phase,
    includeMedia,
    processedFiles,
    totalFiles,
    processedBytes,
    totalBytes,
    mediaFileCount,
    mediaBytes,
    currentFile: extras.currentFile,
    error: extras.error,
    errorCode: extras.errorCode,
  });

  writeWorkspaceSnapshotLog(
    {
      event: "backup.start",
      operationId,
      action,
      includeMedia,
      destinationPath: resolvedDestination,
    },
    options.logsDirOverride,
  );

  try {
    emitProgressSafely(options.onProgress, buildProgressEvent("preflight"));

    const resolvedLimits = resolveWorkspaceSnapshotDirectLimits(options.limits);
    const estimate = scanWorkspaceSnapshotEstimate({
      activeRoot,
      includeMedia,
      limits: resolvedLimits,
    });
    totalFiles = estimate.totalFiles;
    totalBytes = estimate.totalPayloadBytes;
    mediaFileCount = estimate.mediaFileCount;
    mediaBytes = estimate.mediaBytes;

    await fs.promises.mkdir(tempSnapshotsRoot, {
      recursive: true,
      mode: 0o700,
    });
    const spaceCheck = await assertWorkspaceSnapshotDiskSpace({
      destinationPath: resolvedDestination,
      tempRootPath: tempSnapshotsRoot,
      totalPayloadBytes: estimate.totalPayloadBytes,
      totalFiles: estimate.totalFiles,
      databaseBytes: estimate.databaseBytes,
      externalSkillBytes: estimate.externalSkillBytes,
      includeMedia,
      getAvailableBytes: options.getAvailableBytes,
      getFilesystemDeviceId: options.getFilesystemDeviceId,
    });

    writeWorkspaceSnapshotLog(
      {
        event: "backup.preflight",
        operationId,
        action,
        includeMedia,
        totalFiles: estimate.totalFiles,
        totalPayloadBytes: estimate.totalPayloadBytes,
        databaseBytes: estimate.databaseBytes,
        mediaFileCount: estimate.mediaFileCount,
        mediaBytes: estimate.mediaBytes,
        externalSkillFiles: estimate.externalSkillFiles,
        externalSkillBytes: estimate.externalSkillBytes,
        destinationRequiredBytes: spaceCheck.destinationRequiredBytes,
        destinationAvailableBytes: spaceCheck.destinationAvailableBytes,
        tempRequiredBytes: spaceCheck.tempRequiredBytes,
        tempAvailableBytes: spaceCheck.tempAvailableBytes,
        sameFilesystem: spaceCheck.sameFilesystem,
      },
      options.logsDirOverride,
    );

    currentPhase = "database";
    emitProgressSafely(options.onProgress, buildProgressEvent("database"));

    // 仅在生成净化数据库与外部 Skill 轻量暂存期间短暂关闭 DB，随后立即重开，
    // 避免漫长的归档流式写入阶段阻断主进程正常数据库读写。
    closeDatabase();
    let captureFailure: unknown;
    let plan: WorkspaceSnapshotDirectPlan | undefined;
    let counts: Record<string, number> | undefined;
    try {
      plan = stageWorkspaceSnapshotForDirectZip({
        activeRoot,
        stagingPath,
        includeMedia,
        limits: resolvedLimits,
      });
      counts = workspaceSnapshotCountsFromDatabase(
        plan.databasePath,
        plan.entries.map((entry) => entry.archivePath),
      );
    } catch (error) {
      captureFailure = error;
    }

    try {
      initDatabase();
      if (onDatabaseReopened) {
        onDatabaseReopened();
      }
    } catch (reopenError) {
      if (captureFailure !== undefined) {
        throw new AggregateError(
          [captureFailure, reopenError],
          "Snapshot export and reopen failed",
        );
      }
      throw reopenError;
    }

    if (captureFailure !== undefined) {
      throw captureFailure;
    }
    if (!plan || !counts) {
      throw new Error("Snapshot staging did not complete");
    }

    if (options.onDirectPlanReady) {
      options.onDirectPlanReady(plan);
    }

    totalFiles = plan.totalFiles;
    totalBytes = plan.totalBytes;
    mediaFileCount = plan.mediaFileCount;
    mediaBytes = plan.mediaBytes;

    currentPhase = "archiving";
    lastProgressEmittedAt = Date.now();
    emitProgressSafely(options.onProgress, buildProgressEvent("archiving"));

    writer = await Zip64FileWriter.open(temporaryZipPath);
    const manifestEntries: PortableSnapshotManifestEntry[] = [];

    for (const entry of plan.entries) {
      if (options.injectWriteFailure) {
        options.injectWriteFailure("entry", entry.archivePath);
      }

      const written = await writer.addFile(entry.archivePath, entry.sourcePath, {
        expectedSourceStat: entry.sourceStat,
        onChunkRead: (bytesDelta) => {
          processedBytes += bytesDelta;
          const now = Date.now();
          if (now - lastProgressEmittedAt >= PROGRESS_THROTTLE_INTERVAL_MS) {
            lastProgressEmittedAt = now;
            emitProgressSafely(
              options.onProgress,
              buildProgressEvent("archiving", {
                currentFile: entry.archivePath,
              }),
            );
          }
        },
      });

      manifestEntries.push({
        path: entry.archivePath,
        scope: entry.scope,
        sizeBytes: Number(written.uncompressedSize),
        sha256: written.sha256,
      });
      processedFiles += 1;

      const now = Date.now();
      if (
        processedFiles === totalFiles ||
        now - lastProgressEmittedAt >= PROGRESS_THROTTLE_INTERVAL_MS
      ) {
        lastProgressEmittedAt = now;
        emitProgressSafely(
          options.onProgress,
          buildProgressEvent("archiving", {
            currentFile: entry.archivePath,
          }),
        );
      }
    }

    currentPhase = "finalizing";
    emitProgressSafely(options.onProgress, buildProgressEvent("finalizing"));

    manifestEntries.sort((left, right) => left.path.localeCompare(right.path));
    let manifestTotalBytes = 0;
    for (const manifestEntry of manifestEntries) {
      manifestTotalBytes += manifestEntry.sizeBytes;
    }

    const totalArchiveEntryCount =
      manifestEntries.length + WORKSPACE_SNAPSHOT_MANIFEST_RESERVE_ENTRIES;
    if (totalArchiveEntryCount > resolvedLimits.maxEntries) {
      throw new WorkspaceSnapshotLimitError(
        `Workspace snapshot archive entry count (${totalArchiveEntryCount}) exceeds shared restore limit (${resolvedLimits.maxEntries})`,
      );
    }

    const manifest: PortableSnapshotManifest = {
      kind: "prompthub-portable-snapshot",
      formatVersion: PORTABLE_SNAPSHOT_FORMAT_VERSION,
      operationId,
      createdAt: new Date().toISOString(),
      consistencyId: computePortableSnapshotConsistencyId(manifestEntries),
      scopes: [...WORKSPACE_SNAPSHOT_SCOPES],
      omissions: plan.omissions,
      entryCount: manifestEntries.length,
      totalBytes: manifestTotalBytes,
      entries: manifestEntries,
    };

    const manifestBuffer = Buffer.from(
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
    if (manifestBuffer.byteLength > resolvedLimits.maxManifestBytes) {
      throw new WorkspaceSnapshotLimitError(
        `Workspace snapshot manifest size (${manifestBuffer.byteLength} bytes) exceeds shared restore limit (${resolvedLimits.maxManifestBytes} bytes)`,
      );
    }
    if (manifestTotalBytes + manifestBuffer.byteLength > resolvedLimits.maxBytes) {
      throw new WorkspaceSnapshotLimitError(
        `Workspace snapshot total extracted size (${manifestTotalBytes + manifestBuffer.byteLength} bytes) exceeds shared restore limit (${resolvedLimits.maxBytes} bytes)`,
      );
    }

    if (options.injectWriteFailure) {
      options.injectWriteFailure("finalize");
    }

    await writer.addBuffer(PORTABLE_MANIFEST_FILE_NAME, manifestBuffer);
    const finalized = await writer.finalize();
    writer = null;

    if (finalized.entryCount > resolvedLimits.maxEntries) {
      throw new WorkspaceSnapshotLimitError(
        `Finalized ZIP64 entry count (${finalized.entryCount}) exceeds shared restore limit (${resolvedLimits.maxEntries})`,
      );
    }

    await fs.promises.rename(temporaryZipPath, resolvedDestination);
    renamedToDestination = true;

    currentPhase = "completed";
    emitProgressSafely(options.onProgress, buildProgressEvent("completed"));

    writeWorkspaceSnapshotLog(
      {
        event: "backup.completed",
        operationId,
        action,
        includeMedia,
        totalFiles: plan.totalFiles,
        totalBytes: plan.totalBytes,
        stagedBytes: plan.stagedBytes,
        directBytes: plan.directBytes,
        mediaFileCount: plan.mediaFileCount,
        mediaBytes: plan.mediaBytes,
        archiveSizeBytes: Number(finalized.archiveSizeBytes),
        usedZip64: finalized.usedZip64,
        durationMs: Date.now() - startedAtMs,
      },
      options.logsDirOverride,
    );

    return counts;
  } catch (error) {
    if (writer) {
      try {
        await writer.abort();
      } catch (abortError) {
        console.error("Failed to abort ZIP64 writer after export error", abortError);
      }
      writer = null;
    }

    if (!renamedToDestination) {
      await fs.promises.rm(temporaryZipPath, { force: true });
    }

    const errorCode = extractErrorCode(error);
    const errorMessage = extractErrorMessage(error);
    const safeFailure = buildSafeFailureLogDetails(error, errorCode);

    writeWorkspaceSnapshotLog(
      {
        event: "backup.failed",
        operationId,
        action,
        includeMedia,
        phase: currentPhase,
        errorName: safeFailure.errorName,
        errorCode: safeFailure.errorCode,
        errorSummary: safeFailure.errorSummary,
        stackFrames: safeFailure.stackFrames,
        processedFiles,
        totalFiles,
        processedBytes,
        totalBytes,
        durationMs: Date.now() - startedAtMs,
      },
      options.logsDirOverride,
    );

    emitProgressSafely(
      options.onProgress,
      buildProgressEvent("failed", {
        error: errorMessage,
        errorCode,
      }),
    );

    throw error;
  } finally {
    fs.rmSync(stagingPath, { recursive: true, force: true });
  }
}
