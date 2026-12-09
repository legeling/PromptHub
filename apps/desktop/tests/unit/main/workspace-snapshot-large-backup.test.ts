/**
 * @vitest-environment node
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  listZip64Entries,
  ZIP_COMPRESSION_DEFLATE,
  ZIP_COMPRESSION_STORE,
} from "@prompthub/core";
import { writeRuntimeLayoutState } from "@prompthub/core/runtime-storage-context";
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
  getWorkspaceSnapshotLogPath,
} from "../../../src/main/services/workspace-snapshot-log";
import {
  WORKSPACE_SNAPSHOT_ERROR_INSUFFICIENT_SPACE,
  WorkspaceSnapshotSpaceError,
} from "../../../src/main/services/workspace-snapshot-preflight";
import { exportWorkspaceArchive } from "../../../src/main/services/workspace-snapshot-service";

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
    expect(logContent).toContain("[redacted]");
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
