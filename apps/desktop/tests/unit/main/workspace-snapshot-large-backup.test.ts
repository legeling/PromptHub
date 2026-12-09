/**
 * @vitest-environment node
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  listZip64Entries,
  ZIP64_ERROR_SOURCE_MODIFIED,
  ZIP_COMPRESSION_DEFLATE,
  ZIP_COMPRESSION_STORE,
  Zip64SourceModifiedError,
} from "@prompthub/core";
import { writeRuntimeLayoutState } from "@prompthub/core/runtime-storage-context";
import { scanWorkspaceSnapshotEstimate } from "@prompthub/core/workspace-snapshot";
import {
  closeDatabase,
  DatabaseAdapter,
  initDatabase,
  PromptDB,
} from "@prompthub/db";
import type { WorkspaceSnapshotProgressEvent } from "@prompthub/shared/types/workspace-snapshot";
import { afterEach, describe, expect, it } from "vitest";

import {
  configureRuntimePaths,
  resetRuntimePaths,
} from "../../../src/main/runtime-paths";
import { restorePortableSnapshotArchive } from "../../../src/main/services/portable-snapshot-restore";
import {
  DEFAULT_FAILURE_ERROR_SUMMARY,
  getWorkspaceSnapshotLogPath,
  resolveSafeFailureSummary,
  sanitizeWorkspaceSnapshotLogValue,
  WORKSPACE_SNAPSHOT_REDACTED,
  writeWorkspaceSnapshotLog,
} from "../../../src/main/services/workspace-snapshot-log";
import {
  WORKSPACE_SNAPSHOT_ERROR_INSUFFICIENT_SPACE,
  WorkspaceSnapshotSpaceError,
} from "../../../src/main/services/workspace-snapshot-preflight";
import {
  exportWorkspaceArchive,
  WORKSPACE_SNAPSHOT_ERROR_LIMIT_EXCEEDED,
  WorkspaceSnapshotLimitError,
} from "../../../src/main/services/workspace-snapshot-service";

const MOCK_ENCRYPTION = {
  isEncryptionAvailable: () => false,
  encryptString: () => Buffer.alloc(0),
  decryptString: () => "",
};

const MEDIA_IMAGE_COUNT = 6;
const MEDIA_IMAGE_BYTES = 256 * 1024;
const MEDIA_VIDEO_BYTES = 512 * 1024;
const INSUFFICIENT_BYTES = 1024;
const PLENTY_OF_SPACE_BYTES = 100 * 1024 * 1024 * 1024;
const DEV_ID_PRIMARY = 101;
const DEV_ID_EXTERNAL = 202;
const EXTERNAL_SKILL_PAYLOAD_BYTES = 4 * 1024 * 1024;
const TEMP_HEADROOM_PLUS_DB_ESTIMATE_BYTES = 66 * 1024 * 1024;
const RESTORE_HEADROOM_BYTES = 64 * 1024 * 1024;
const TIGHT_MANIFEST_BYTES_LIMIT = 128;
const TIGHT_SCAN_ENTRIES_LIMIT = 2;

/**
 * 递归统计目录内所有常规文件的路径与总字节数。
 *
 * @param rootDir - 待统计目录
 * @returns 文件相对路径列表与总字节数
 * @throws {Error} 本函数不主动抛出异常
 */
function walkFiles(rootDir: string): { files: string[]; totalBytes: number } {
  const files: string[] = [];
  let totalBytes = 0;
  if (!fs.existsSync(rootDir)) {
    return { files, totalBytes };
  }
  const visit = (currentDir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = path.join(currentDir, entry.name);
      let relativePath = entry.name;
      if (prefix.length > 0) {
        relativePath = `${prefix}/${entry.name}`;
      }
      if (entry.isDirectory()) {
        visit(fullPath, relativePath);
      } else if (entry.isFile()) {
        files.push(relativePath);
        totalBytes += fs.statSync(fullPath).size;
      }
    }
  };
  visit(rootDir, "");
  return { files, totalBytes };
}

/**
 * 构造包含 SQLite 业务数据、图片、视频、生图资产与敏感设置的隔离工作区夹具。
 *
 * @param roots - 用于 afterEach 统一清理的临时根目录集合
 * @returns 源工作区、缓存目录、日志目录与图片哈希对照表
 * @throws {Error} 当夹具创建失败时抛出异常
 */
function createWorkspaceFixture(roots: string[]): {
  root: string;
  userDataDir: string;
  cacheDir: string;
  logsDir: string;
  imageHashes: Record<string, string>;
  videoHash: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-large-backup-"));
  roots.push(root);

  const userDataDir = path.join(root, "user-data");
  const cacheDir = path.join(userDataDir, "cache");
  const logsDir = path.join(userDataDir, "logs");
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
  writeRuntimeLayoutState(userDataDir);

  configureRuntimePaths({ userDataPath: userDataDir });

  const db = initDatabase(path.join(userDataDir, "data", "prompthub.db"));
  const promptDb = new PromptDB(db);
  promptDb.insertPromptDirect({
    id: "prompt-media-1",
    title: "大媒体库测试提示词",
    userPrompt: "Describe this gallery",
    variables: [],
    tags: ["gallery"],
    images: ["img-0.png"],
    videos: ["clip-0.mp4"],
    isFavorite: true,
    isPinned: false,
    version: 1,
    currentVersion: 1,
    usageCount: 3,
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  });
  promptDb.insertVersionDirect({
    id: "prompt-media-1-v1",
    promptId: "prompt-media-1",
    version: 1,
    userPrompt: "Describe this gallery",
    variables: [],
    createdAt: "2026-12-09T00:00:00.000Z",
  });
  db.run(
    "INSERT INTO settings (key,value) VALUES (?,?)",
    "webdavPassword",
    JSON.stringify("top-secret-password"),
  );
  db.run(
    "INSERT INTO settings (key,value) VALUES (?,?)",
    "themePreference",
    JSON.stringify("dark"),
  );

  const imagesDir = path.join(userDataDir, "data", "assets", "images");
  const videosDir = path.join(userDataDir, "data", "assets", "videos");
  const genAssetsDir = path.join(userDataDir, "data", "generations", "assets", "batch-1");
  const skillsDir = path.join(userDataDir, "data", "skills", "writer", "files");
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(videosDir, { recursive: true });
  fs.mkdirSync(genAssetsDir, { recursive: true });
  fs.mkdirSync(skillsDir, { recursive: true });

  const imageHashes: Record<string, string> = {};
  for (let index = 0; index < MEDIA_IMAGE_COUNT; index += 1) {
    const fileName = `img-${index}.png`;
    const payload = crypto.randomBytes(MEDIA_IMAGE_BYTES);
    fs.writeFileSync(path.join(imagesDir, fileName), payload);
    imageHashes[fileName] = crypto.createHash("sha256").update(payload).digest("hex");
  }

  const videoPayload = crypto.randomBytes(MEDIA_VIDEO_BYTES);
  fs.writeFileSync(path.join(videosDir, "clip-0.mp4"), videoPayload);
  const videoHash = crypto.createHash("sha256").update(videoPayload).digest("hex");

  fs.writeFileSync(
    path.join(genAssetsDir, "gen-0.webp"),
    crypto.randomBytes(MEDIA_IMAGE_BYTES),
  );
  fs.writeFileSync(path.join(skillsDir, "SKILL.md"), "# Writer Skill\n");

  return {
    root,
    userDataDir,
    cacheDir,
    logsDir,
    imageHashes,
    videoHash,
  };
}

describe("workspace snapshot large backup (BACKLOG-20 Slice 1A)", () => {
  const roots: string[] = [];

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("streams media directly without copying to cache, uses Store for media, emits progress, logs audit, and restores intact", async () => {
    const fixture = createWorkspaceFixture(roots);
    const destination = path.join(fixture.root, "exports", "full-backup.zip");
    const progressEvents: WorkspaceSnapshotProgressEvent[] = [];
    let stagedFilesAtArchiveStart: string[] = [];
    let stagedBytesAtArchiveStart = -1;
    let directBytesAtArchiveStart = -1;

    const counts = await exportWorkspaceArchive(destination, undefined, {
      includeMedia: true,
      activeRootOverride: fixture.userDataDir,
      cacheDirOverride: fixture.cacheDir,
      logsDirOverride: fixture.logsDir,
      onProgress: (event) => {
        progressEvents.push(event);
      },
      onDirectPlanReady: (plan) => {
        const stagedWalk = walkFiles(plan.stagingPath);
        stagedFilesAtArchiveStart = stagedWalk.files;
        stagedBytesAtArchiveStart = stagedWalk.totalBytes;
        directBytesAtArchiveStart = plan.directBytes;
      },
    });

    // 1. 确认临时暂存目录零媒体拷贝（仅包含 DB + workspace-snapshot.json）
    expect(
      stagedFilesAtArchiveStart.some((file) =>
        file.startsWith("data/assets/"),
      ),
    ).toBe(false);
    expect(stagedFilesAtArchiveStart.sort()).toEqual([
      "data/prompthub.db",
      "workspace-snapshot.json",
    ]);
    expect(directBytesAtArchiveStart).toBeGreaterThan(
      MEDIA_IMAGE_COUNT * MEDIA_IMAGE_BYTES + MEDIA_VIDEO_BYTES,
    );
    expect(stagedBytesAtArchiveStart).toBeLessThan(directBytesAtArchiveStart);

    // 2. 确认计数、ZIP 压缩方式（媒体 Store，DB/JSON Deflate）与零临时残留
    expect(counts.prompts).toBe(1);
    expect(counts.images).toBe(MEDIA_IMAGE_COUNT);
    expect(counts.videos).toBe(1);
    const listing = await listZip64Entries(destination);
    const pngEntry = listing.entries.find(
      (entry) => entry.name === "data/assets/images/img-0.png",
    );
    const mp4Entry = listing.entries.find(
      (entry) => entry.name === "data/assets/videos/clip-0.mp4",
    );
    const dbEntry = listing.entries.find(
      (entry) => entry.name === "data/prompthub.db",
    );
    expect(pngEntry?.compressionMethod).toBe(ZIP_COMPRESSION_STORE);
    expect(mp4Entry?.compressionMethod).toBe(ZIP_COMPRESSION_STORE);
    expect(dbEntry?.compressionMethod).toBe(ZIP_COMPRESSION_DEFLATE);
    expect(
      fs
        .readdirSync(path.dirname(destination))
        .filter((name) => name.includes(".tmp-")),
    ).toEqual([]);
    expect(
      fs.readdirSync(path.join(fixture.cacheDir, "workspace-snapshots")),
    ).toEqual([]);

    // 3. 确认进度阶段顺序完整
    const phases = progressEvents.map((event) => event.phase);
    expect(phases[0]).toBe("preflight");
    expect(phases).toContain("database");
    expect(phases).toContain("archiving");
    expect(phases).toContain("finalizing");
    expect(phases.at(-1)).toBe("completed");
    expect(progressEvents.at(-1)?.processedFiles).toBe(
      progressEvents.at(-1)?.totalFiles,
    );

    // 4. 确认审计日志落盘且无裸主目录路径泄露
    const logPath = getWorkspaceSnapshotLogPath(fixture.logsDir);
    const logLines = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logLines.map((entry) => entry.event)).toEqual([
      "backup.start",
      "backup.preflight",
      "backup.completed",
    ]);

    // 5. 在全新目标根目录完整恢复并校验数据库、媒体哈希与敏感凭据净化
    closeDatabase();
    const restoreRoot = path.join(fixture.root, "restored-user-data");
    fs.mkdirSync(path.join(restoreRoot, "cache"), { recursive: true });
    writeRuntimeLayoutState(restoreRoot);
    initDatabase(path.join(restoreRoot, "data", "prompthub.db"));
    closeDatabase();

    const restored = await restorePortableSnapshotArchive({
      archivePath: destination,
      activeRoot: restoreRoot,
      cacheRoot: path.join(restoreRoot, "cache"),
      encryption: MOCK_ENCRYPTION,
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });
    expect(restored.success, restored.error).toBe(true);

    for (const [fileName, expectedHash] of Object.entries(fixture.imageHashes)) {
      const actualBytes = fs.readFileSync(
        path.join(restoreRoot, "data", "assets", "images", fileName),
      );
      expect(crypto.createHash("sha256").update(actualBytes).digest("hex")).toBe(
        expectedHash,
      );
    }
    const restoredVideoBytes = fs.readFileSync(
      path.join(restoreRoot, "data", "assets", "videos", "clip-0.mp4"),
    );
    expect(
      crypto.createHash("sha256").update(restoredVideoBytes).digest("hex"),
    ).toBe(fixture.videoHash);

    const restoredDb = new DatabaseAdapter(
      path.join(restoreRoot, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      expect(new PromptDB(restoredDb).getById("prompt-media-1")?.title).toBe(
        "大媒体库测试提示词",
      );
      expect(
        restoredDb.get("SELECT value FROM settings WHERE key = ?", "webdavPassword"),
      ).toBeNull();
    } finally {
      restoredDb.close();
    }
  });

  it("blocks export before writing when disk space preflight fails on shared or separate partitions", async () => {
    const fixture = createWorkspaceFixture(roots);
    const destination = path.join(fixture.root, "no-space", "backup.zip");
    const progressEvents: WorkspaceSnapshotProgressEvent[] = [];

    await expect(
      exportWorkspaceArchive(destination, undefined, {
        includeMedia: true,
        activeRootOverride: fixture.userDataDir,
        cacheDirOverride: fixture.cacheDir,
        logsDirOverride: fixture.logsDir,
        getAvailableBytes: async () => INSUFFICIENT_BYTES,
        getFilesystemDeviceId: async () => DEV_ID_PRIMARY,
        onProgress: (event) => {
          progressEvents.push(event);
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WorkspaceSnapshotSpaceError);
      const spaceError = error as WorkspaceSnapshotSpaceError;
      expect(spaceError.code).toBe(WORKSPACE_SNAPSHOT_ERROR_INSUFFICIENT_SPACE);
      expect(spaceError.targetArea).toBe("shared");
      expect(spaceError.message).toMatch(/Insufficient disk space/);
      expect(spaceError.message).toMatch(/without media/i);
      return true;
    });

    expect(fs.existsSync(destination)).toBe(false);
    expect(progressEvents.at(-1)?.phase).toBe("failed");
    expect(progressEvents.at(-1)?.errorCode).toBe(
      WORKSPACE_SNAPSHOT_ERROR_INSUFFICIENT_SPACE,
    );

    // 跨盘场景：缓存盘足够但目标盘不足
    const externalDest = path.join(fixture.root, "external-drive", "backup.zip");
    await expect(
      exportWorkspaceArchive(externalDest, undefined, {
        includeMedia: false,
        activeRootOverride: fixture.userDataDir,
        cacheDirOverride: fixture.cacheDir,
        logsDirOverride: fixture.logsDir,
        getFilesystemDeviceId: async (dirPath) => {
          if (dirPath.includes("workspace-snapshots")) {
            return DEV_ID_PRIMARY;
          }
          return DEV_ID_EXTERNAL;
        },
        getAvailableBytes: async (dirPath) => {
          if (dirPath.includes("workspace-snapshots")) {
            return PLENTY_OF_SPACE_BYTES;
          }
          return INSUFFICIENT_BYTES;
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WorkspaceSnapshotSpaceError);
      expect((error as WorkspaceSnapshotSpaceError).targetArea).toBe("destination");
      return true;
    });
  });

  it("cleans up .zip.tmp and staging directory on mid-stream failure and logs scrubbed failure details", async () => {
    const fixture = createWorkspaceFixture(roots);
    const destination = path.join(fixture.root, "exports", "failed-backup.zip");
    const fakeSecretToken = [
      "sk",
      "-fixture",
      "Token",
      "9876543210",
    ].join("");

    await expect(
      exportWorkspaceArchive(destination, undefined, {
        includeMedia: true,
        activeRootOverride: fixture.userDataDir,
        cacheDirOverride: fixture.cacheDir,
        logsDirOverride: fixture.logsDir,
        injectWriteFailure: (stage, archivePath) => {
          if (stage === "entry" && archivePath === "data/assets/images/img-1.png") {
            throw new Error(
              `Disk I/O failed at ${os.homedir()}/secret-dir with Bearer ${fakeSecretToken}`,
            );
          }
        },
      }),
    ).rejects.toThrow(/Disk I\/O failed/);

    expect(fs.existsSync(destination)).toBe(false);
    expect(
      fs
        .readdirSync(path.dirname(destination))
        .filter((name) => name.includes(".tmp-")),
    ).toEqual([]);
    expect(
      fs.readdirSync(path.join(fixture.cacheDir, "workspace-snapshots")),
    ).toEqual([]);

    const logContent = fs.readFileSync(
      getWorkspaceSnapshotLogPath(fixture.logsDir),
      "utf8",
    );
    expect(logContent).toContain('"event":"backup.failed"');
    expect(logContent).not.toContain(fakeSecretToken);
    expect(logContent).not.toContain(os.homedir());
    expect(logContent).not.toContain("Disk I/O failed");

    const parsedFailureLog = JSON.parse(
      logContent.trim().split("\n").at(-1) ?? "{}",
    ) as Record<string, unknown>;
    expect(parsedFailureLog.stack).toBeUndefined();
    expect(parsedFailureLog.errorMessage).toBeUndefined();
    expect(parsedFailureLog.errorSummary).toBe(DEFAULT_FAILURE_ERROR_SUMMARY);
    expect(Array.isArray(parsedFailureLog.stackFrames)).toBe(true);
  });

  it("aborts export with SNAPSHOT_CONCURRENT_MODIFICATION when an image changes right after DB copy and before plan scan", async () => {
    const fixture = createWorkspaceFixture(roots);
    const destination = path.join(fixture.root, "exports", "db-window-torn.zip");
    const targetImagePath = path.join(
      fixture.userDataDir,
      "data",
      "assets",
      "images",
      "img-0.png",
    );

    await expect(
      exportWorkspaceArchive(destination, undefined, {
        includeMedia: true,
        activeRootOverride: fixture.userDataDir,
        cacheDirOverride: fixture.cacheDir,
        logsDirOverride: fixture.logsDir,
        onAfterDatabaseImageCopied: () => {
          // 模拟在 SQLite 一致性副本刚复制完成、直写计划尚未生成时，外部立刻改写图片文件。
          fs.writeFileSync(
            targetImagePath,
            crypto.randomBytes(MEDIA_IMAGE_BYTES + 29),
          );
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Zip64SourceModifiedError);
      expect((error as Zip64SourceModifiedError).code).toBe(
        ZIP64_ERROR_SOURCE_MODIFIED,
      );
      return true;
    });

    expect(fs.existsSync(destination)).toBe(false);
    expect(
      fs
        .readdirSync(path.dirname(destination))
        .filter((name) => name.includes(".tmp-")),
    ).toEqual([]);
    expect(
      fs.readdirSync(path.join(fixture.cacheDir, "workspace-snapshots")),
    ).toEqual([]);

    const logLines = fs
      .readFileSync(getWorkspaceSnapshotLogPath(fixture.logsDir), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const failedEvent = logLines.find((entry) => entry.event === "backup.failed");
    expect(failedEvent?.errorCode).toBe(ZIP64_ERROR_SOURCE_MODIFIED);
    expect(failedEvent?.errorSummary).toBe(
      resolveSafeFailureSummary(ZIP64_ERROR_SOURCE_MODIFIED),
    );
  });

  it("aborts export with SNAPSHOT_CONCURRENT_MODIFICATION when an image changes after DB snapshot", async () => {
    const fixture = createWorkspaceFixture(roots);
    const destination = path.join(fixture.root, "exports", "torn-backup.zip");
    const targetImagePath = path.join(
      fixture.userDataDir,
      "data",
      "assets",
      "images",
      "img-0.png",
    );

    await expect(
      exportWorkspaceArchive(destination, undefined, {
        includeMedia: true,
        activeRootOverride: fixture.userDataDir,
        cacheDirOverride: fixture.cacheDir,
        logsDirOverride: fixture.logsDir,
        onDirectPlanReady: () => {
          // 模拟在 DB 快照完成、维护锁释放后，用户或后台任务修改了图片文件。
          fs.writeFileSync(targetImagePath, crypto.randomBytes(MEDIA_IMAGE_BYTES + 17));
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Zip64SourceModifiedError);
      expect((error as Zip64SourceModifiedError).code).toBe(
        ZIP64_ERROR_SOURCE_MODIFIED,
      );
      return true;
    });

    expect(fs.existsSync(destination)).toBe(false);
    expect(
      fs
        .readdirSync(path.dirname(destination))
        .filter((name) => name.includes(".tmp-")),
    ).toEqual([]);
    expect(
      fs.readdirSync(path.join(fixture.cacheDir, "workspace-snapshots")),
    ).toEqual([]);

    const logLines = fs
      .readFileSync(getWorkspaceSnapshotLogPath(fixture.logsDir), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const failedEvent = logLines.find((entry) => entry.event === "backup.failed");
    expect(failedEvent?.errorCode).toBe(ZIP64_ERROR_SOURCE_MODIFIED);
  });

  it("rejects exports exceeding shared restore entry limit (including manifest) or 16 MiB manifest byte cap", async () => {
    const fixture = createWorkspaceFixture(roots);
    const estimate = scanWorkspaceSnapshotEstimate({
      activeRoot: fixture.userDataDir,
      includeMedia: true,
    });

    // 1a. scanDirectoryFiles 阶段触发 maxEntries 超限时必须携带 SNAPSHOT_LIMIT_EXCEEDED 错误码
    const scanOverEntriesDest = path.join(fixture.root, "exports", "scan-over-entries.zip");
    await expect(
      exportWorkspaceArchive(scanOverEntriesDest, undefined, {
        includeMedia: true,
        activeRootOverride: fixture.userDataDir,
        cacheDirOverride: fixture.cacheDir,
        logsDirOverride: fixture.logsDir,
        limits: {
          maxEntries: TIGHT_SCAN_ENTRIES_LIMIT,
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WorkspaceSnapshotLimitError);
      expect((error as WorkspaceSnapshotLimitError).code).toBe(
        WORKSPACE_SNAPSHOT_ERROR_LIMIT_EXCEEDED,
      );
      return true;
    });
    expect(fs.existsSync(scanOverEntriesDest)).toBe(false);

    // 1b. maxEntries 仅够容纳载荷条目而不含 portable-manifest.json（N + 1 > N），必须拒绝且带统一错误码
    const overEntriesDest = path.join(fixture.root, "exports", "over-entries.zip");
    await expect(
      exportWorkspaceArchive(overEntriesDest, undefined, {
        includeMedia: true,
        activeRootOverride: fixture.userDataDir,
        cacheDirOverride: fixture.cacheDir,
        logsDirOverride: fixture.logsDir,
        limits: {
          maxEntries: estimate.totalFiles,
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WorkspaceSnapshotLimitError);
      expect((error as WorkspaceSnapshotLimitError).code).toBe(
        WORKSPACE_SNAPSHOT_ERROR_LIMIT_EXCEEDED,
      );
      return true;
    });
    expect(fs.existsSync(overEntriesDest)).toBe(false);

    // 2. 序列化后的 portable-manifest.json 超出共享清单字节上限，必须在 rename 前拒签并清理 .zip.tmp
    const overManifestDest = path.join(fixture.root, "exports", "over-manifest.zip");
    await expect(
      exportWorkspaceArchive(overManifestDest, undefined, {
        includeMedia: true,
        activeRootOverride: fixture.userDataDir,
        cacheDirOverride: fixture.cacheDir,
        logsDirOverride: fixture.logsDir,
        limits: {
          maxManifestBytes: TIGHT_MANIFEST_BYTES_LIMIT,
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WorkspaceSnapshotLimitError);
      expect((error as WorkspaceSnapshotLimitError).code).toBe(
        WORKSPACE_SNAPSHOT_ERROR_LIMIT_EXCEEDED,
      );
      return true;
    });
    expect(fs.existsSync(overManifestDest)).toBe(false);
    expect(
      fs
        .readdirSync(path.dirname(overManifestDest))
        .filter((name) => name.includes(".tmp-")),
    ).toEqual([]);
  });

  it("enforces backup.failed field whitelist and masks non-standard credentials by key name and text", async () => {
    const fixture = createWorkspaceFixture(roots);
    const destination = path.join(fixture.root, "exports", "cred-fail.zip");
    const nonStandardSecret = "opaque-custom-val-99887766";
    const nonStandardCookie = "sid-custom-cookie-445566";
    const nonStandardAuth = "plain-opaque-auth-112233";
    const chinesePassphrase = "星辰虚构内部口令七九五三";

    await expect(
      exportWorkspaceArchive(destination, undefined, {
        includeMedia: true,
        activeRootOverride: fixture.userDataDir,
        cacheDirOverride: fixture.cacheDir,
        logsDirOverride: fixture.logsDir,
        injectWriteFailure: (stage) => {
          if (stage === "entry") {
            throw new Error(
              `未知导出异常：管理员中文口令为 ${chinesePassphrase}；customSecret=${nonStandardSecret}; cookie=${nonStandardCookie}\nmultiline-dump authToken="${nonStandardAuth}"`,
            );
          }
        },
      }),
    ).rejects.toThrow(/未知导出异常/);

    const logContent = fs.readFileSync(
      getWorkspaceSnapshotLogPath(fixture.logsDir),
      "utf8",
    );
    expect(logContent).not.toContain(chinesePassphrase);
    expect(logContent).not.toContain("未知导出异常");
    expect(logContent).not.toContain(nonStandardSecret);
    expect(logContent).not.toContain(nonStandardCookie);
    expect(logContent).not.toContain(nonStandardAuth);
    expect(logContent).not.toContain("multiline-dump");

    const failedRecord = JSON.parse(
      logContent.trim().split("\n").at(-1) ?? "{}",
    ) as Record<string, unknown>;
    expect(failedRecord.errorSummary).toBe(DEFAULT_FAILURE_ERROR_SUMMARY);

    // 验证已知错误码均映射为固定安全摘要，未知错误码统一回落至默认安全摘要
    for (const knownCode of [
      WORKSPACE_SNAPSHOT_ERROR_INSUFFICIENT_SPACE,
      ZIP64_ERROR_SOURCE_MODIFIED,
      WORKSPACE_SNAPSHOT_ERROR_LIMIT_EXCEEDED,
      "EACCES",
      "EPERM",
      "ENOENT",
      "ENOSPC",
      "EEXIST",
    ]) {
      const mapped = resolveSafeFailureSummary(knownCode);
      expect(mapped.length).toBeGreaterThan(0);
      expect(mapped).not.toBe(DEFAULT_FAILURE_ERROR_SUMMARY);
    }
    expect(resolveSafeFailureSummary("UNKNOWN_CUSTOM_CODE")).toBe(
      DEFAULT_FAILURE_ERROR_SUMMARY,
    );
    expect(resolveSafeFailureSummary(undefined)).toBe(DEFAULT_FAILURE_ERROR_SUMMARY);

    // 直接校验结构化敏感键名递归遮盖与 backup.failed 白名单剔除非白名单字段
    const sanitizedObject = sanitizeWorkspaceSnapshotLogValue({
      safeField: "visible",
      customToken: "opaque-token-aaa",
      apiSecret: { nestedRaw: "opaque-secret-bbb" },
      clientKey: "opaque-key-ccc",
      dbPassword: "opaque-password-ddd",
      upstreamAuth: "opaque-auth-eee",
      browserCookie: "opaque-cookie-fff",
      vaultCredential: ["opaque-cred-ggg"],
      nested: {
        sessionToken: "opaque-nested-hhh",
      },
    }) as Record<string, unknown>;
    expect(sanitizedObject.safeField).toBe("visible");
    expect(sanitizedObject.customToken).toBe(WORKSPACE_SNAPSHOT_REDACTED);
    expect(sanitizedObject.apiSecret).toBe(WORKSPACE_SNAPSHOT_REDACTED);
    expect(sanitizedObject.clientKey).toBe(WORKSPACE_SNAPSHOT_REDACTED);
    expect(sanitizedObject.dbPassword).toBe(WORKSPACE_SNAPSHOT_REDACTED);
    expect(sanitizedObject.upstreamAuth).toBe(WORKSPACE_SNAPSHOT_REDACTED);
    expect(sanitizedObject.browserCookie).toBe(WORKSPACE_SNAPSHOT_REDACTED);
    expect(sanitizedObject.vaultCredential).toBe(WORKSPACE_SNAPSHOT_REDACTED);
    expect((sanitizedObject.nested as Record<string, unknown>).sessionToken).toBe(
      WORKSPACE_SNAPSHOT_REDACTED,
    );

    const directLogDir = path.join(fixture.root, "direct-logs");
    writeWorkspaceSnapshotLog(
      {
        event: "backup.failed",
        operationId: "op-whitelist-test",
        action: "export",
        includeMedia: true,
        phase: "archiving",
        errorName: "Error",
        errorSummary: "safe summary",
        stackFrames: ["fn (~/file.ts:10:2)"],
        stack: "Error: raw-leak-token-zzz\n    at secretFn (/tmp/a.ts:1:1)",
        rawError: "raw-leak-body-yyy",
        credentials: { userPassword: "raw-leak-password-xxx" },
      },
      directLogDir,
    );
    const directLogText = fs.readFileSync(
      getWorkspaceSnapshotLogPath(directLogDir),
      "utf8",
    );
    expect(directLogText).not.toContain("raw-leak-token-zzz");
    expect(directLogText).not.toContain("raw-leak-body-yyy");
    expect(directLogText).not.toContain("raw-leak-password-xxx");
    const parsedDirect = JSON.parse(directLogText.trim()) as Record<string, unknown>;
    expect(parsedDirect.stack).toBeUndefined();
    expect(parsedDirect.rawError).toBeUndefined();
    expect(parsedDirect.credentials).toBeUndefined();
    expect(parsedDirect.errorSummary).toBe("safe summary");
  });

  it("includes external Skill packages in export preflight and checks both active and cache partitions on restore", async () => {
    const fixture = createWorkspaceFixture(roots);

    // 1. 注册一个位于工作区外部的 Skill 目录（含 4 MiB 有效文件与 1 个被 .prompthubignore 忽略的文件）
    const externalSkillDir = path.join(fixture.root, "external-skill-repo");
    fs.mkdirSync(externalSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(externalSkillDir, "SKILL.md"),
      "---\nname: external-big-skill\ndescription: External skill for preflight sizing\n---\n# External Big Skill\n",
      "utf8",
    );
    fs.writeFileSync(path.join(externalSkillDir, ".prompthubignore"), "ignored.bin\n", "utf8");
    fs.writeFileSync(
      path.join(externalSkillDir, "bundle.bin"),
      crypto.randomBytes(EXTERNAL_SKILL_PAYLOAD_BYTES),
    );
    fs.writeFileSync(
      path.join(externalSkillDir, "ignored.bin"),
      crypto.randomBytes(EXTERNAL_SKILL_PAYLOAD_BYTES),
    );

    const db = new DatabaseAdapter(path.join(fixture.userDataDir, "data", "prompthub.db"));
    try {
      db.run(
        "INSERT INTO skills (id, name, local_repo_path, canonical_skill_path, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
        "external-big-skill",
        "external-big-skill",
        externalSkillDir,
        path.join(externalSkillDir, "SKILL.md"),
      );
    } finally {
      db.close();
    }

    const estimate = scanWorkspaceSnapshotEstimate({
      activeRoot: fixture.userDataDir,
      includeMedia: false,
    });
    expect(estimate.externalSkillFiles).toBe(3);
    expect(estimate.externalSkillBytes).toBeGreaterThanOrEqual(
      EXTERNAL_SKILL_PAYLOAD_BYTES,
    );
    expect(estimate.externalSkillBytes).toBeLessThan(
      EXTERNAL_SKILL_PAYLOAD_BYTES * 2,
    );

    // 临时缓存盘仅够容纳 DB + 64 MiB，但不足以再放下 4 MiB 外链 Skill 暂存副本 -> 必须命中 temporary 空间不足
    const extSkillExportDest = path.join(fixture.root, "ext-export", "backup.zip");
    await expect(
      exportWorkspaceArchive(extSkillExportDest, undefined, {
        includeMedia: false,
        activeRootOverride: fixture.userDataDir,
        cacheDirOverride: fixture.cacheDir,
        logsDirOverride: fixture.logsDir,
        getFilesystemDeviceId: async (dirPath) => {
          if (dirPath.includes("workspace-snapshots")) {
            return DEV_ID_PRIMARY;
          }
          return DEV_ID_EXTERNAL;
        },
        getAvailableBytes: async (dirPath) => {
          if (dirPath.includes("workspace-snapshots")) {
            return TEMP_HEADROOM_PLUS_DB_ESTIMATE_BYTES;
          }
          return PLENTY_OF_SPACE_BYTES;
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WorkspaceSnapshotSpaceError);
      expect((error as WorkspaceSnapshotSpaceError).targetArea).toBe("temporary");
      return true;
    });

    // 2. 正常导出一份备份，用于验证恢复前活动盘 + 缓存盘同盘合并/异盘分算预检
    const archivePath = path.join(fixture.root, "exports", "for-restore-preflight.zip");
    await exportWorkspaceArchive(archivePath, undefined, {
      includeMedia: true,
      activeRootOverride: fixture.userDataDir,
      cacheDirOverride: fixture.cacheDir,
      logsDirOverride: fixture.logsDir,
    });

    closeDatabase();
    const restoreRoot = path.join(fixture.root, "restore-preflight-active");
    const separateCacheRoot = path.join(fixture.root, "restore-preflight-cache");
    fs.mkdirSync(separateCacheRoot, { recursive: true });
    writeRuntimeLayoutState(restoreRoot);
    initDatabase(path.join(restoreRoot, "data", "prompthub.db"));
    closeDatabase();

    // 2a. 同盘合并：仅够单盘（~80 MiB），不足以同时承担活动盘 + 缓存解压盘双份需求（>128 MiB）
    const sameDiskShort = await restorePortableSnapshotArchive({
      archivePath,
      activeRoot: restoreRoot,
      cacheRoot: separateCacheRoot,
      encryption: MOCK_ENCRYPTION,
      operationId: "restore-same-disk-short",
      getFilesystemDeviceId: () => DEV_ID_PRIMARY,
      getAvailableBytes: () => RESTORE_HEADROOM_BYTES + 20 * 1024 * 1024,
    });
    expect(sameDiskShort.success).toBe(false);
    expect(sameDiskShort.error).toMatch(/Insufficient space.*\(shared\)/i);
    expect(
      fs.existsSync(
        path.join(separateCacheRoot, "portable-imports", "restore-same-disk-short"),
      ),
    ).toBe(false);

    // 2b. 异盘分算：活动盘充足，但缓存解压盘不足
    const cacheDiskShort = await restorePortableSnapshotArchive({
      archivePath,
      activeRoot: restoreRoot,
      cacheRoot: separateCacheRoot,
      encryption: MOCK_ENCRYPTION,
      operationId: "restore-cache-disk-short",
      getFilesystemDeviceId: (targetDir) => {
        if (targetDir.includes("restore-preflight-cache")) {
          return DEV_ID_EXTERNAL;
        }
        return DEV_ID_PRIMARY;
      },
      getAvailableBytes: (targetDir) => {
        if (targetDir.includes("restore-preflight-cache")) {
          return INSUFFICIENT_BYTES;
        }
        return PLENTY_OF_SPACE_BYTES;
      },
    });
    expect(cacheDiskShort.success).toBe(false);
    expect(cacheDiskShort.error).toMatch(/Insufficient space.*\(cache\)/i);

    // 2c. 异盘分算：缓存解压盘充足，但活动工作区盘不足
    const activeDiskShort = await restorePortableSnapshotArchive({
      archivePath,
      activeRoot: restoreRoot,
      cacheRoot: separateCacheRoot,
      encryption: MOCK_ENCRYPTION,
      operationId: "restore-active-disk-short",
      getFilesystemDeviceId: (targetDir) => {
        if (targetDir.includes("restore-preflight-cache")) {
          return DEV_ID_EXTERNAL;
        }
        return DEV_ID_PRIMARY;
      },
      getAvailableBytes: (targetDir) => {
        if (targetDir.includes("restore-preflight-cache")) {
          return PLENTY_OF_SPACE_BYTES;
        }
        return INSUFFICIENT_BYTES;
      },
    });
    expect(activeDiskShort.success).toBe(false);
    expect(activeDiskShort.error).toMatch(/Insufficient space.*\(active\)/i);
  });

  it("supports includeMedia=false lightweight export and restores cleanly without false missing-media errors", async () => {
    const fixture = createWorkspaceFixture(roots);
    const destination = path.join(fixture.root, "exports", "lightweight-backup.zip");

    const counts = await exportWorkspaceArchive(destination, undefined, {
      includeMedia: false,
      activeRootOverride: fixture.userDataDir,
      cacheDirOverride: fixture.cacheDir,
      logsDirOverride: fixture.logsDir,
    });

    expect(counts.prompts).toBe(1);
    expect(counts.images).toBe(0);
    expect(counts.videos).toBe(0);

    const listing = await listZip64Entries(destination);
    const entryNames = listing.entries.map((entry) => entry.name);
    expect(entryNames).toContain("data/prompthub.db");
    expect(entryNames).toContain("data/skills/writer/files/SKILL.md");
    expect(entryNames).toContain("workspace-snapshot.json");
    expect(entryNames).toContain("portable-manifest.json");
    expect(entryNames.some((name) => name.startsWith("data/assets/images/"))).toBe(false);
    expect(entryNames.some((name) => name.startsWith("data/assets/videos/"))).toBe(false);
    expect(entryNames.some((name) => name.startsWith("data/generations/assets/"))).toBe(false);

    // 恢复至干净目标目录，验证不会误报缺失媒体且业务数据与 Skill 完好
    closeDatabase();
    const restoreRoot = path.join(fixture.root, "restored-lightweight");
    fs.mkdirSync(path.join(restoreRoot, "cache"), { recursive: true });
    writeRuntimeLayoutState(restoreRoot);
    initDatabase(path.join(restoreRoot, "data", "prompthub.db"));
    closeDatabase();

    const restored = await restorePortableSnapshotArchive({
      archivePath: destination,
      activeRoot: restoreRoot,
      cacheRoot: path.join(restoreRoot, "cache"),
      encryption: MOCK_ENCRYPTION,
      getAvailableBytes: () => Number.MAX_SAFE_INTEGER,
    });
    expect(restored.success, restored.error).toBe(true);

    const restoredDb = new DatabaseAdapter(
      path.join(restoreRoot, "data", "prompthub.db"),
      { readOnly: true },
    );
    try {
      expect(new PromptDB(restoredDb).getById("prompt-media-1")?.title).toBe(
        "大媒体库测试提示词",
      );
    } finally {
      restoredDb.close();
    }
    expect(
      fs.readFileSync(
        path.join(restoreRoot, "data", "skills", "writer", "files", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# Writer Skill\n");
  });
});
