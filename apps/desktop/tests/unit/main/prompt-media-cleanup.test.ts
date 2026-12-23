/** @vitest-environment node */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireStorageMaintenanceIntent } from "@prompthub/core";
import {
  GenerationDB,
  PROMPT_MEDIA_RECLAIM_CONFLICT_CODE,
  SettingsDB,
  hasWaitingPromptMediaWriter,
  tryAcquirePromptMediaReclaimLock,
} from "@prompthub/db";
import { IPC_CHANNELS } from "@prompthub/shared/constants";
import DatabaseAdapter from "../../../src/main/database/sqlite";
import { FolderDB } from "../../../src/main/database/folder";
import { PromptDB } from "../../../src/main/database/prompt";
import {
  SCHEMA_INDEXES,
  SCHEMA_TABLES,
} from "../../../src/main/database/schema";
import { registerFolderIPC } from "../../../src/main/ipc/folder.ipc";
import { registerPromptIPC } from "../../../src/main/ipc/prompt.ipc";
import {
  configureRuntimePaths,
  getImagesDir,
  getVideosDir,
  refreshRuntimeStorageContext,
  resetRuntimePaths,
} from "../../../src/main/runtime-paths";
import { reclaimDesktopPromptMedia } from "../../../src/main/services/prompt-media-cleanup";

const { handleMock, trashItemMock } = vi.hoisted(() => ({
  handleMock: vi.fn(),
  trashItemMock: vi.fn<(filePath: string) => Promise<void>>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: handleMock,
  },
  shell: {
    trashItem: trashItemMock,
  },
}));

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../..",
);
const CLI_ENTRY = path.resolve(REPO_ROOT, "apps/cli/out/prompthub.cjs");

function ensureBuiltCli(): void {
  if (fs.existsSync(CLI_ENTRY)) {
    return;
  }
  const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  execFileSync(pnpmBin, ["--filter", "prompthub-cli", "build"], {
    cwd: REPO_ROOT,
    stdio: "pipe",
    timeout: 60_000,
  });
}
const CLI_LIMIT_MS = 10_000;
const CHILD_READY_MS = 12_000;
const CHILD_POLL_MS = 15;
const CHILD_LIMIT_MS = 55_000;
const INTERLEAVING_LIMIT_MS = 30_000;
const LONG_PAUSE_MS = 31_100;
const LONG_CASE_LIMIT_MS = 80_000;
const CLI_CONFLICT_EXIT = 10;
const CLI_CONFLICT_ERROR = "INTERNAL_ERROR";
const STAGE_PREFIX = ".prompt-media-";
const BEFORE_INSERT = "insert";
const BEFORE_COMMIT = "commit";
const WRITE_ACTIVE = "INSERT INTO prompts";
const UNSUPPORTED = "ENOSYS";
const BUSY = "EBUSY";
const LOCKED = "skipped-locked";
const MAINTENANCE = "storage-maintenance-active";
const WRITER_YIELD = "writer-priority-yield";
const TERMINAL_PHASE = "removed";
const MEDIA_KEY_MATCH = "prompt-media/v1/%";
const DENIED = "EACCES";
const REMOVED = "reclaimed";
const CRASH_POINTS = [
  "before-reserve",
  "reserved",
  "staged",
  "dispatched",
  "consumed",
] as const;
const CONSUMED = "consumed";
const FORCE_EXIT = "SIGKILL";
const CRASH_SCRIPT = String.raw`
  const fs = require("node:fs");
  const path = require("node:path");
  const { createRequire } = require("node:module");
  const { Database } = createRequire(process.argv[1])("node-sqlite3-wasm");
  const env = process.env;
  const prepare = Database.prototype.prepare;
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  function stop(point) {
    if (env.PH_POINT === point) {
      fs.writeFileSync(env.PH_READY, point);
      process.kill(process.pid, "SIGKILL");
    }
  }
  Database.prototype.prepare = function(sql, ...args) {
    if (sql.includes("INSERT INTO storage_publication_receipts") && sql.includes("DO NOTHING")) {
      stop("before-reserve");
    }
    return prepare.call(this, sql, ...args);
  };
  fs.renameSync = function(source, target) {
    if (source !== env.PH_ORIGINAL) {
      return rename(source, target);
    }
    stop("reserved");
    rename(source, target);
    stop("staged");
  };
  fs.unlinkSync = function(file) {
    if (file === env.PH_ORIGINAL) {
      throw new Error("禁止向公开路径派发移除");
    }
    if (!path.basename(path.dirname(file)).startsWith(".prompt-media-")) {
      return unlink(file);
    }
    stop("dispatched");
    rename(file, env.PH_CAPTURED);
    stop("consumed");
  };
  require(process.argv[1]);
`;
const GATE_SCRIPT = String.raw`
  const fs = require("node:fs");
  const { createRequire } = require("node:module");
  const { Database } = createRequire(process.argv[1])("node-sqlite3-wasm");
  const env = process.env;
  const originalPrepare = Database.prototype.prepare;
  const originalExec = Database.prototype.exec;
  const word = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  let writing = false;
  let paused = false;
  function gate(stage) {
    if (stage !== env.PH_POINT || paused) {
      return;
    }
    paused = true;
    fs.writeFileSync(env.PH_READY, stage);
    const until = performance.now() + Number(env.PH_LIMIT);
    while (!fs.existsSync(env.PH_GO)) {
      if (performance.now() > until) {
        throw new Error("暂停中的 CLI 未获恢复指令");
      }
      Atomics.wait(word, 0, 0, Number(env.PH_POLL));
    }
  }
  Database.prototype.prepare = function(sql, ...args) {
    if (sql.trimStart().startsWith(env.PH_INSERT)) {
      writing = true;
      gate("insert");
    }
    return originalPrepare.call(this, sql, ...args);
  };
  Database.prototype.exec = function(sql, ...args) {
    if (writing && sql === "COMMIT") {
      gate("commit");
    }
    return originalExec.call(this, sql, ...args);
  };
  require(process.argv[1]);
`;

interface ChildResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * 拦截成功回调可以留下暂存实物，校验派发路径和字节，而非假定原路径仍可读。
 * @throws {Error} 找不到本操作的唯一副本时测试失败。
 */
function checkStagedBytes(original: string, expected: string): void {
  const directory = path.dirname(original);
  const staged = fs.readdirSync(directory)
    .filter((entry) => entry.startsWith(STAGE_PREFIX))
    .map((entry) => path.join(directory, entry, path.basename(original)))
    .filter((entry) => fs.existsSync(entry));
  expect(fs.existsSync(original)).toBe(false);
  expect(staged).toHaveLength(1);
  expect(fs.readFileSync(staged[0], "utf8")).toBe(expected);
}

/**
 * 真实 CLI 和数据库共享同一临时工作区，不访问用户配置。
 * @throws {never} 组装参数。
 */
function createArgs(root: string, title: string, images: string): string[] {
  return [
    CLI_ENTRY,
    "--data-dir",
    root,
    "prompt",
    "create",
    "--title",
    title,
    "--user-prompt",
    "跨进程写入验证",
    "--images",
    images,
  ];
}

/**
 * 只暂停真实 CLI 进程的首次目标 SQL。SQLite 仍执行原始语句，所有锁和提交均走实际路径。
 * @throws {Error} 进程无法启动或未命中暂停点。
 */
function pausedWriter(
  root: string,
  title: string,
  images: string,
  point = BEFORE_INSERT,
) {
  const ready = path.join(root, title + ".ready");
  const resume = path.join(root, title + ".resume");
  const child = spawn(
    process.execPath,
    ["-e", GATE_SCRIPT, ...createArgs(root, title, images)],
    {
      env: {
        ...process.env,
        PH_POINT: point,
        PH_READY: ready,
        PH_GO: resume,
        PH_LIMIT: String(CHILD_LIMIT_MS),
        PH_POLL: String(CHILD_POLL_MS),
        PH_INSERT: WRITE_ACTIVE,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const result = new Promise<ChildResult>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (status) => {
      resolve({
        status,
        stdout,
        stderr,
      });
    });
  });
  return {
    async wait() {
      await vi.waitFor(() => {
        expect(fs.existsSync(ready), stderr).toBe(true);
      }, { timeout: CHILD_READY_MS });
      expect(fs.readFileSync(ready, "utf8")).toBe(point);
    },
    resume() {
      fs.writeFileSync(resume, point);
    },
    result,
  };
}

describe("Desktop prompt IPC orphan media cleanup", () => {
  beforeAll(() => {
    ensureBuiltCli();
  }, 60_000);

  let root: string;
  let database: DatabaseAdapter.Database;
  let promptDb: PromptDB;
  let folderDb: FolderDB;
  let settingsDb: SettingsDB;
  let generationDb: GenerationDB;
  let imagesDir: string;
  let videosDir: string;

  /**
   * 调用已注册的测试 IPC 处理器。
   * @throws {Error} 未注册处理器或业务调用失败。
   */
  async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    const registration = handleMock.mock.calls.find(
      ([name]) => name === channel,
    );
    const handler: unknown = registration?.[1];
    if (typeof handler !== "function") {
      throw new Error(`Missing IPC handler: ${channel}`);
    }

    return handler(undefined, ...args);
  }

  /**
   * 在测试工作区建立可比对字节的原图。
   * @throws {Error} 图片写入失败。
   */
  function seedImage(fileName: string, content?: string): string {
    const targetPath = path.join(imagesDir, fileName);
    let payload = `img:${fileName}`;
    if (content !== undefined) {
      payload = content;
    }
    fs.writeFileSync(targetPath, payload);
    return targetPath;
  }

  /**
   * 在测试工作区创建视频样本。
   * @throws {Error} 视频写入失败。
   */
  function seedVideo(fileName: string): string {
    const targetPath = path.join(videosDir, fileName);
    fs.writeFileSync(targetPath, `vid:${fileName}`);
    return targetPath;
  }

  beforeEach(() => {
    handleMock.mockReset();
    trashItemMock.mockReset();
    trashItemMock.mockImplementation(async (targetPath: string) => {
      expect(path.basename(path.dirname(targetPath))).toMatch(/^\.prompt-media-/u);
      fs.renameSync(targetPath, path.join(root, path.basename(targetPath)));
    });

    root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-desktop-media-cleanup-"));
    fs.mkdirSync(path.join(root, "data"), { recursive: true });
    configureRuntimePaths({ userDataPath: root });
    refreshRuntimeStorageContext();

    imagesDir = getImagesDir();
    videosDir = getVideosDir();
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.mkdirSync(videosDir, { recursive: true });

    database = new DatabaseAdapter(path.join(root, "data", "prompthub.db"));
    database.pragma("foreign_keys = ON");
    database.exec(SCHEMA_TABLES);
    database.exec(SCHEMA_INDEXES);

    promptDb = new PromptDB(database);
    folderDb = new FolderDB(database);
    settingsDb = new SettingsDB(database);
    generationDb = new GenerationDB(database);

    registerPromptIPC(promptDb, folderDb, database);
    registerFolderIPC(folderDb);
  });

  afterEach(() => {
    database.close();
    resetRuntimePaths();
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
    vi.restoreAllMocks();
  });

  it("trashes zero-referenced images and videos on single delete, batch delete, and folder cascade delete", async () => {
    const folder = folderDb.create({ name: "Media Folder" });
    const soloImg = seedImage("solo.png");
    const soloVid = seedVideo("solo.mp4");
    const sharedImg = seedImage("shared.png");
    const folderImg = seedImage("folder-only.png");
    const draftImg = seedImage("unsaved-draft.png");

    const p1 = promptDb.create({
      title: "Prompt 1",
      userPrompt: "Body 1",
      images: ["solo.png", "shared.png"],
      videos: ["solo.mp4"],
    });
    const p2 = promptDb.create({
      title: "Prompt 2",
      userPrompt: "Body 2",
      images: ["shared.png"],
    });
    const p3 = promptDb.create({
      title: "Prompt in folder",
      userPrompt: "Body 3",
      folderId: folder.id,
      images: ["folder-only.png"],
    });

    expect(await invoke(IPC_CHANNELS.PROMPT_DELETE, p1.id)).toBe(true);
    expect(fs.existsSync(soloImg)).toBe(false);
    expect(fs.existsSync(soloVid)).toBe(false);
    expect(fs.existsSync(sharedImg)).toBe(true);
    expect(fs.existsSync(draftImg)).toBe(true);

    expect(await invoke(IPC_CHANNELS.PROMPT_DELETE, p2.id)).toBe(true);
    expect(fs.existsSync(sharedImg)).toBe(false);
    expect(fs.existsSync(draftImg)).toBe(true);

    // 模拟桌面端「删除文件夹及内部 Prompt」流程：逐条删 Prompt 后删目录
    expect(await invoke(IPC_CHANNELS.PROMPT_DELETE, p3.id)).toBe(true);
    expect(await invoke(IPC_CHANNELS.FOLDER_DELETE, folder.id)).toBe(true);
    expect(fs.existsSync(folderImg)).toBe(false);
    expect(fs.existsSync(draftImg)).toBe(true);
    expect(trashItemMock).toHaveBeenCalledTimes(4);
  });

  it("reclaims only unbound media on PROMPT_UPDATE and keeps media on folder-only delete", async () => {
    const folder = folderDb.create({ name: "Keep Prompts Folder" });
    const oldImg = seedImage("old-cover.png");
    const newImg = seedImage("new-cover.png");
    const oldVid = seedVideo("old-clip.mp4");
    const draftImg = seedImage("draft-upload.png");

    const prompt = promptDb.create({
      title: "Update Media Prompt",
      userPrompt: "Body",
      folderId: folder.id,
      images: ["old-cover.png"],
      videos: ["old-clip.mp4"],
    });

    // 非媒体字段更新不触发清理
    await invoke(IPC_CHANNELS.PROMPT_UPDATE, prompt.id, {
      title: "Renamed only",
    });
    expect(trashItemMock).not.toHaveBeenCalled();

    // 替换图片并移除视频
    await invoke(IPC_CHANNELS.PROMPT_UPDATE, prompt.id, {
      images: ["new-cover.png"],
      videos: [],
    });
    expect(fs.existsSync(oldImg)).toBe(false);
    expect(fs.existsSync(oldVid)).toBe(false);
    expect(fs.existsSync(newImg)).toBe(true);
    expect(fs.existsSync(draftImg)).toBe(true);

    // 仅删除文件夹（ON DELETE SET NULL 保留 Prompt）：媒体不得被删除
    expect(await invoke(IPC_CHANNELS.FOLDER_DELETE, folder.id)).toBe(true);
    expect(promptDb.getById(prompt.id)?.folderId).toBeNull();
    expect(fs.existsSync(newImg)).toBe(true);
  });

  it("never deletes media still referenced by private folder prompts, generation referenceImages, or backgroundImageFileName", async () => {
    const privateFolder = folderDb.create({
      name: "Secret",
      isPrivate: true,
    });
    const privateImg = seedImage("private-ref.png");
    const genImg = seedImage("gen-ref.png");
    const bgImg = seedImage("bg-ref.png");

    promptDb.create({
      title: "Private keeper",
      userPrompt: "Keep image",
      folderId: privateFolder.id,
      images: ["private-ref.png"],
    });

    const nowIso = new Date().toISOString();
    generationDb.upsert({
      kind: "prompthub-generation-batch",
      version: 1,
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      title: "Generation using ref",
      status: "succeeded",
      resolvedPrompt: "Portrait",
      model: {
        id: "m1",
        provider: "openai",
        model: "gpt-image-1",
      },
      parameters: {},
      referenceImages: [{
        source: "prompt",
        fileName: "gen-ref.png",
      }],
      targetCount: 1,
      slots: [
        {
          index: 0,
          status: "succeeded",
          output: {
            id: "o1",
            slotIndex: 0,
            fileName: "out.png",
            mimeType: "image/png",
            byteSize: 64,
            sha256: "b".repeat(64),
            favorite: false,
            createdAt: nowIso,
          },
        },
      ],
      counts: {
        total: 1,
        pending: 0,
        running: 0,
        succeeded: 1,
        failed: 0,
        cancelled: 0,
        interrupted: 0,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: nowIso,
    });

    settingsDb.set({ backgroundImageFileName: "bg-ref.png" });

    const doomed = promptDb.create({
      title: "Doomed",
      userPrompt: "Bye",
      images: ["private-ref.png", "gen-ref.png", "bg-ref.png"],
    });

    expect(await invoke(IPC_CHANNELS.PROMPT_DELETE, doomed.id)).toBe(true);
    expect(trashItemMock).not.toHaveBeenCalled();
    expect(fs.existsSync(privateImg)).toBe(true);
    expect(fs.existsSync(genImg)).toBe(true);
    expect(fs.existsSync(bgImg)).toBe(true);
  });

  it("falls back to direct unlink only when system trash is unsupported, and never blocks DB delete on EBUSY/EPERM", async () => {
    const unsupportedImg = seedImage("enosys.png");
    const lockedImg = seedImage("ebusy.png");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(vi.fn());

    const fallbackResult = await reclaimDesktopPromptMedia(
      database,
      {
        images: ["enosys.png"],
        videos: [],
      },
      {
        imagesDir,
        videosDir,
        rootPath: root,
        trashItem: async () => {
          throw Object.assign(new Error("trash unsupported"), { code: UNSUPPORTED });
        },
      },
    );
    expect(fallbackResult.reclaimed.images).toEqual(["enosys.png"]);
    expect(fs.existsSync(unsupportedImg)).toBe(false);

    trashItemMock.mockRejectedValueOnce(
      Object.assign(new Error("resource busy"), { code: BUSY }),
    );
    const doomed = promptDb.create({
      title: "Locked media prompt",
      userPrompt: "Delete succeeds despite locked file",
      images: ["ebusy.png"],
    });

    expect(await invoke(IPC_CHANNELS.PROMPT_DELETE, doomed.id)).toBe(true);
    expect(promptDb.getById(doomed.id)).toBeNull();
    expect(fs.existsSync(lockedImg)).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
  });

  it("never infers deletion from free-text links or external URLs on PROMPT_DELETE and respects prefix boundaries", async () => {
    const posterLong = seedImage("poster.png 副本.png");
    const posterShort = seedImage("poster.png");
    const clipLong = seedVideo("clip.mp4 副本.mp4");
    const clipShort = seedVideo("clip.mp4");
    const cjkLong = seedImage("春天.png，终稿.png");
    const cjkShort = seedImage("春天.png");
    const localLogo = seedImage("logo.png");
    const flowerImg = seedImage("flower.png");
    const sunflowerImg = seedImage("sunflower.png");

    const freeTextOnly = promptDb.create({
      title: "Free text only",
      userPrompt: [
        "![稿件](<local-image://poster.png 副本.png>)",
        '"local-video://clip.mp4 副本.mp4"',
        "![花](local-image://春天.png，终稿.png)",
        "![官网](https://example.org/api/media/images/logo.png)",
      ].join("\n"),
    });

    expect(await invoke(IPC_CHANNELS.PROMPT_DELETE, freeTextOnly.id)).toBe(true);
    expect(trashItemMock).not.toHaveBeenCalled();
    for (const filePath of [
      posterLong,
      posterShort,
      clipLong,
      clipShort,
      cjkLong,
      cjkShort,
      localLogo,
    ]) {
      expect(fs.existsSync(filePath)).toBe(true);
    }

    promptDb.create({
      title: "Sunflower keeper",
      userPrompt: "![s](local-image://sunflower.png)",
    });
    const flowerOwner = promptDb.create({
      title: "Flower owner",
      userPrompt: "Has both attachments",
      images: ["flower.png", "sunflower.png"],
    });

    expect(await invoke(IPC_CHANNELS.PROMPT_DELETE, flowerOwner.id)).toBe(true);
    expect(fs.existsSync(flowerImg)).toBe(false);
    expect(fs.existsSync(sunflowerImg)).toBe(true);
    expect(trashItemMock).toHaveBeenCalledTimes(1);
  });

  it("protects Markdown reference definitions without space on PROMPT_DELETE while skipping external ref-defs", async () => {
    const refNoSpaceImg = seedImage("ref.png");
    const refSpacedLabelImg = seedImage("ref-label.png");
    const refAngleImg = seedImage("ref-angle.png");
    const refProtoImg = seedImage("ref-proto.png");
    const refSpacedImg = seedImage("ref-spaced.png");
    const refVid = seedVideo("clip.mp4");
    const externalLogoImg = seedImage("logo.png");
    const soloImg = seedImage("solo.png");

    promptDb.create({
      title: "Markdown ref-def local survivor",
      userPrompt: [
        "![图][asset] ![标签][my asset] ![尖括号][angle] ![协议][proto] ![空格][spaced] [视频][vid]",
        "",
        "[asset]:/api/media/images/ref.png",
        "[my asset]:/api/media/images/ref-label.png",
        "[angle]:</api/media/images/ref-angle.png>",
        "[proto]:local-image://ref-proto.png",
        "[spaced]: /api/media/images/ref-spaced.png",
        "[vid]:/api/media/videos/clip.mp4",
      ].join("\n"),
    });

    promptDb.create({
      title: "Markdown ref-def external only",
      userPrompt: [
        "![官网][ext]",
        "",
        "[ext]:https://example.org/api/media/images/logo.png",
      ].join("\n"),
    });

    const doomed = promptDb.create({
      title: "Markdown ref-def owner",
      userPrompt: "Owner",
      images: [
        "ref.png",
        "ref-label.png",
        "ref-angle.png",
        "ref-proto.png",
        "ref-spaced.png",
        "logo.png",
        "solo.png",
      ],
      videos: ["clip.mp4"],
    });

    expect(await invoke(IPC_CHANNELS.PROMPT_DELETE, doomed.id)).toBe(true);
    for (const protectedPath of [
      refNoSpaceImg,
      refSpacedLabelImg,
      refAngleImg,
      refProtoImg,
      refSpacedImg,
      refVid,
    ]) {
      expect(fs.existsSync(protectedPath)).toBe(true);
    }
    expect(fs.existsSync(externalLogoImg)).toBe(false);
    expect(fs.existsSync(soloImg)).toBe(false);
    expect(trashItemMock).toHaveBeenCalledTimes(2);
  });

  it("never calls trashItem for concurrently re-referenced media during PROMPT_UPDATE across prior-item failure and success, preserves bytes, and persists on reopen", async () => {
    const draftErrPath = seedImage("draft.png", "bytes-draft-err");
    const secondErrPath = seedImage("second.png", "bytes-second-err");
    const orphanErrPath = seedImage("orphan-err.png", "bytes-orphan-err");
    const sharedPath = seedImage("shared.png", "bytes-shared");
    const mdPath = seedImage("md.png", "bytes-md");
    const draftOkPath = seedImage("draft-ok.png", "bytes-draft-ok");
    const secondOkPath = seedImage("second-ok.png", "bytes-second-ok");
    const orphanOkPath = seedImage("orphan-ok.png", "bytes-orphan-ok");

    promptDb.create({
      title: "共享保留",
      userPrompt: "![图][插画]\n\n[插画]:/api/media/images/md.png",
      images: ["shared.png"],
    });
    const revErr = promptDb.create({
      title: "改版失败态",
      userPrompt: "并发复用失败态",
      images: ["draft.png", "second.png", "orphan-err.png", "shared.png", "md.png"],
    });
    const revOk = promptDb.create({
      title: "改版成功态",
      userPrompt: "并发复用成功态",
      images: ["draft-ok.png", "second-ok.png", "orphan-ok.png"],
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(vi.fn());
    const trace: string[] = [];
    const denied = Object.assign(new Error("sandbox stop"), { code: DENIED });

    // 1) 前项拒绝（EACCES）期间并发提交「新画册」引用 second.png：全程拦截不删磁盘文件
    let releaseErr!: () => void;
    const errGate = new Promise<void>((resolve) => {
      releaseErr = resolve;
    });
    trashItemMock.mockImplementation(async (filePath: string) => {
      const base = path.basename(filePath);
      trace.push(`intercepted-err:${base}`);
      if (base === "draft.png") {
        await errGate;
        throw denied;
      }
      if (base === "orphan-err.png") {
        throw denied;
      }
    });

    const inFlightErr = invoke(IPC_CHANNELS.PROMPT_UPDATE, revErr.id, {
      images: [],
      videos: [],
    });
    await vi.waitFor(() => expect(trace).toEqual(["intercepted-err:draft.png"]));

    await invoke(IPC_CHANNELS.PROMPT_CREATE, {
      title: "新画册",
      userPrompt: "使用第二版",
      images: ["second.png"],
    });
    trace.push("committed:新画册:second.png");
    releaseErr();
    await inFlightErr;

    const errBasenames = trashItemMock.mock.calls.map(([file]) =>
      path.basename(String(file)),
    );
    expect(errBasenames).toEqual(["draft.png", "orphan-err.png"]);
    expect(errBasenames).not.toContain("second.png");
    expect(errBasenames).not.toContain("shared.png");
    expect(errBasenames).not.toContain("md.png");
    expect(warnSpy).toHaveBeenCalled();

    // 2) 前项成功期间并发提交「新画册成功态」引用 second-ok.png：全程拦截不删磁盘文件
    trashItemMock.mockReset();
    let releaseOk!: () => void;
    const okGate = new Promise<void>((resolve) => {
      releaseOk = resolve;
    });
    trashItemMock.mockImplementation(async (filePath: string) => {
      const base = path.basename(filePath);
      trace.push(`intercepted-ok:${base}`);
      if (base === "draft-ok.png") {
        await okGate;
      }
    });

    const inFlightOk = invoke(IPC_CHANNELS.PROMPT_UPDATE, revOk.id, {
      images: [],
      videos: [],
    });
    await vi.waitFor(() => expect(trace).toContain("intercepted-ok:draft-ok.png"));

    await invoke(IPC_CHANNELS.PROMPT_CREATE, {
      title: "新画册成功态",
      userPrompt: "前项成功期间提交引用",
      images: ["second-ok.png"],
    });
    trace.push("committed:新画册成功态:second-ok.png");
    releaseOk();
    await inFlightOk;

    const okBasenames = trashItemMock.mock.calls.map(([file]) =>
      path.basename(String(file)),
    );
    expect(okBasenames).toEqual(["draft-ok.png", "orphan-ok.png"]);
    expect(okBasenames).not.toContain("second-ok.png");

    // 3) ENOSYS 回退 unlink 前检测写入等待者与即时复核：并发新增引用通过写入优先让步保存成功，且不执行移除回退
    const fallbackGuardPath = seedImage("fallback-guard.png", "bytes-fallback-guard");
    let releaseFallback!: () => void;
    const fallbackGate = new Promise<void>((resolve) => {
      releaseFallback = resolve;
    });
    const enosys = Object.assign(new Error("trash unsupported"), {
      code: UNSUPPORTED,
    });

    const inFlightFallback = reclaimDesktopPromptMedia(
      database,
      {
        images: ["fallback-guard.png"],
        videos: [],
      },
      {
        imagesDir,
        videosDir,
        rootPath: root,
        trashItem: async () => {
          await fallbackGate;
          throw enosys;
        },
      },
    );
    const pendingFallbackCreate = invoke(IPC_CHANNELS.PROMPT_CREATE, {
      title: "回退保护画册",
      userPrompt: "ENOSYS 等待期间新增引用",
      images: ["fallback-guard.png"],
    });
    releaseFallback();
    const [fallbackRes] = await Promise.all([
      inFlightFallback,
      pendingFallbackCreate,
    ]);
    expect(fallbackRes.reclaimed.images).toEqual([]);
    expect(fallbackRes.entries).toContainEqual({
      kind: "images",
      fileName: "fallback-guard.png",
      disposition: LOCKED,
      reason: WRITER_YIELD,
    });

    // 3b) ENOSYS 回退在无写入等待者但激活存储维护锁时仍归因为 storage-maintenance-active
    const fallbackMaintPath = seedImage(
      "fallback-maint.png",
      "bytes-fallback-maint",
    );
    let releaseMaintFallback!: () => void;
    const maintFallbackGate = new Promise<void>((resolve) => {
      releaseMaintFallback = resolve;
    });
    const inFlightMaintFallback = reclaimDesktopPromptMedia(
      database,
      {
        images: ["fallback-maint.png"],
        videos: [],
      },
      {
        imagesDir,
        videosDir,
        rootPath: root,
        trashItem: async () => {
          await maintFallbackGate;
          throw enosys;
        },
      },
    );
    const maintenanceLock = acquireStorageMaintenanceIntent(root, {
      operationId: "enosys-fallback-maint",
      operationKind: "workspace-snapshot",
    });
    let maintFallbackRes;
    try {
      releaseMaintFallback();
      maintFallbackRes = await inFlightMaintFallback;
    } finally {
      maintenanceLock.release();
    }
    expect(maintFallbackRes.reclaimed.images).toEqual([]);
    expect(maintFallbackRes.entries).toContainEqual({
      kind: "images",
      fileName: "fallback-maint.png",
      disposition: LOCKED,
      reason: MAINTENANCE,
    });
    expect(fs.readFileSync(fallbackMaintPath, "utf8")).toBe(
      "bytes-fallback-maint",
    );

    // 4) 全部文件字节完好，且重开数据库后新引用持久化一致
    expect(fs.readFileSync(draftErrPath, "utf8")).toBe("bytes-draft-err");
    expect(fs.readFileSync(secondErrPath, "utf8")).toBe("bytes-second-err");
    expect(fs.readFileSync(orphanErrPath, "utf8")).toBe("bytes-orphan-err");
    expect(fs.readFileSync(sharedPath, "utf8")).toBe("bytes-shared");
    expect(fs.readFileSync(mdPath, "utf8")).toBe("bytes-md");
    checkStagedBytes(draftOkPath, "bytes-draft-ok");
    expect(fs.readFileSync(secondOkPath, "utf8")).toBe("bytes-second-ok");
    checkStagedBytes(orphanOkPath, "bytes-orphan-ok");
    expect(fs.readFileSync(fallbackGuardPath, "utf8")).toBe("bytes-fallback-guard");

    const dbPath = path.join(root, "data", "prompthub.db");
    const reopened = new DatabaseAdapter(dbPath);
    try {
      const reopenedPromptDb = new PromptDB(reopened);
      const byTitle = new Map(
        reopenedPromptDb.getAll().map((row) => [row.title, row.images]),
      );
      expect(byTitle.get("新画册")).toEqual(["second.png"]);
      expect(byTitle.get("新画册成功态")).toEqual(["second-ok.png"]);
      expect(byTitle.get("回退保护画册")).toEqual(["fallback-guard.png"]);
      expect(byTitle.get("共享保留")).toEqual(["shared.png"]);
    } finally {
      reopened.close();
    }
  });

  it("coordinates cross-process CLI writes in both forward and reverse interleavings without removing referenced media or committing dangling references", async () => {
    const cliEntry = CLI_ENTRY;
    expect(fs.existsSync(cliEntry)).toBe(true);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(vi.fn());

    // 1) 正向跨进程交错（复现 round1-order.test.ts）：桌面在 second.png realpathSync 处暂停，CLI 提交新引用，桌面零移除 second.png
    const draftPath = seedImage("draft.png", "bytes-cross-draft");
    const secondPath = seedImage("second.png", "bytes-cross-second");
    const source = promptDb.create({
      title: "改版跨进程",
      userPrompt: "双图跨进程测试",
      images: ["draft.png", "second.png"],
    });

    const interceptedForward: string[] = [];
    trashItemMock.mockImplementation(async (filePath: string) => {
      interceptedForward.push(path.basename(filePath));
    });

    const originalRealpath = fs.realpathSync;
    let injectedDuringRealpath = false;
    fs.realpathSync = new Proxy(originalRealpath, {
      apply(fn, receiver, args) {
        if (
          !injectedDuringRealpath &&
          args[0] === secondPath &&
          interceptedForward.length === 1
        ) {
          injectedDuringRealpath = true;
          execFileSync(
            process.execPath,
            [
              cliEntry,
              "--data-dir",
              root,
              "prompt",
              "create",
              "--title",
              "另进程已保存",
              "--user-prompt",
              "保留修订图",
              "--images",
              "second.png",
            ],
            {
              encoding: "utf8",
              timeout: CLI_LIMIT_MS,
            },
          );
        }
        return Reflect.apply(fn, receiver, args);
      },
    });

    try {
      await invoke(IPC_CHANNELS.PROMPT_UPDATE, source.id, {
        images: [],
        videos: [],
      });
    } finally {
      fs.realpathSync = originalRealpath;
    }

    expect(injectedDuringRealpath).toBe(true);
    expect(interceptedForward).toEqual(["draft.png"]);
    expect(
      promptDb.getAll().find((row) => row.title === "另进程已保存")?.images,
    ).toEqual(["second.png"]);
    checkStagedBytes(draftPath, "bytes-cross-draft");
    expect(fs.readFileSync(secondPath, "utf8")).toBe("bytes-cross-second");

    // 2) 反向跨进程交错 A：桌面已进入 trashItem（最终返回 reclaimed），CLI 并发保存同名引用必须拒绝，绝不写入悬空引用
    const revReclaimedPath = seedImage("rev-reclaimed.png", "bytes-rev-reclaimed");
    let releaseRevReclaimed!: () => void;
    const revReclaimedEntered = new Promise<void>((resolve) => {
      trashItemMock.mockReset();
      trashItemMock.mockImplementation(async (filePath: string) => {
        if (path.basename(filePath) === "rev-reclaimed.png") {
          resolve();
          await new Promise<void>((done) => {
            releaseRevReclaimed = done;
          });
        }
      });
    });

    const inFlightRevReclaimed = reclaimDesktopPromptMedia(
      database,
      {
        images: ["rev-reclaimed.png"],
        videos: [],
      },
      {
        imagesDir,
        videosDir,
        rootPath: root,
      },
    );
    await revReclaimedEntered;

    const spawnCliCreate = (
      title: string,
      imageName: string,
    ): Promise<{ status: number | null; stdout: string; stderr: string }> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            cliEntry,
            "--data-dir",
            root,
            "prompt",
            "create",
            "--title",
            title,
            "--user-prompt",
            "反向交错测试",
            "--images",
            imageName,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk) => {
          stderr += chunk.toString("utf8");
        });
        child.once("error", reject);
        child.once("close", (status) => {
          resolve({
            status,
            stdout,
            stderr,
          });
        });
      });

    const waitForWriterContention = async (
      fileName: string,
      timeoutMs = CLI_LIMIT_MS,
    ): Promise<void> => {
      await vi.waitFor(() => {
        const status = database.get(
          `SELECT operation_id FROM storage_publication_receipts
           WHERE operation_key LIKE ? AND instr(operation_id, ?) > 0`,
          MEDIA_KEY_MATCH,
          fileName,
        ) as { operation_id: string } | undefined;
        // 读取遇忙时诊断可保守返回 true，必须确证通知真的已提交才可放行。
        expect(status?.operation_id).toContain('"waiting":true');
        expect(hasWaitingPromptMediaWriter(database, {
          kind: "images",
          fileName,
        })).toBe(true);
      }, {
        timeout: timeoutMs,
        interval: CHILD_POLL_MS,
      });
    };

    const cliDanglingAttempt = spawnCliCreate("不应落盘悬空", "rev-reclaimed.png");
    await waitForWriterContention("rev-reclaimed.png");
    releaseRevReclaimed();

    const [revReclaimedRes, cliDanglingRes] = await Promise.all([
      inFlightRevReclaimed,
      cliDanglingAttempt,
    ]);
    expect(revReclaimedRes.reclaimed.images).toEqual(["rev-reclaimed.png"]);
    expect(cliDanglingRes.status).not.toBe(0);
    expect(
      promptDb.getAll().find((row) => row.title === "不应落盘悬空"),
    ).toBeUndefined();
    checkStagedBytes(revReclaimedPath, "bytes-rev-reclaimed");

    // 3) 反向跨进程交错 B：桌面进入 trashItem 后抛 EACCES（未实际删除），复原后等待中的 CLI 重新提交成功
    const revFailedPath = seedImage("rev-failed.png", "bytes-rev-failed");
    let releaseRevFailed!: () => void;
    const revFailedEntered = new Promise<void>((resolve) => {
      trashItemMock.mockReset();
      trashItemMock.mockImplementation(async (filePath: string) => {
        if (path.basename(filePath) === "rev-failed.png") {
          resolve();
          await new Promise<void>((done) => {
            releaseRevFailed = done;
          });
          throw Object.assign(new Error("permission denied"), { code: DENIED });
        }
      });
    });

    const inFlightRevFailed = reclaimDesktopPromptMedia(
      database,
      {
        images: ["rev-failed.png"],
        videos: [],
      },
      {
        imagesDir,
        videosDir,
        rootPath: root,
      },
    );
    await revFailedEntered;

    const cliRecoverAttempt = spawnCliCreate("失败后可保存", "rev-failed.png");
    await waitForWriterContention("rev-failed.png");
    releaseRevFailed();

    const [revFailedRes, cliRecoverRes] = await Promise.all([
      inFlightRevFailed,
      cliRecoverAttempt,
    ]);
    expect(revFailedRes.reclaimed.images).toEqual([]);
    expect(cliRecoverRes.status, [
      cliRecoverRes.stdout,
      cliRecoverRes.stderr,
      ...warnSpy.mock.calls.map((args) => args.join(" ")),
    ].join("\n")).toBe(0);
    expect(
      promptDb.getAll().find((row) => row.title === "失败后可保存")?.images,
    ).toEqual(["rev-failed.png"]);
    expect(fs.readFileSync(revFailedPath, "utf8")).toBe("bytes-rev-failed");

    // 4) 同进程异步反向交错：trashItem 已成功移除时，同进程等待的 PROMPT_CREATE 必须抛冲突错误且不落盘
    const sameProcPath = seedImage("same-proc-reclaimed.png", "bytes-same-proc");
    let releaseSameProc!: () => void;
    const sameProcEntered = new Promise<void>((resolve) => {
      trashItemMock.mockReset();
      trashItemMock.mockImplementation(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseSameProc = done;
        });
      });
    });
    const inFlightSameProc = reclaimDesktopPromptMedia(
      database,
      {
        images: ["same-proc-reclaimed.png"],
        videos: [],
      },
      {
        imagesDir,
        videosDir,
        rootPath: root,
      },
    );
    await sameProcEntered;
    const sameProcSave = invoke(IPC_CHANNELS.PROMPT_CREATE, {
      title: "同进程悬空禁止",
      userPrompt: "应抛冲突",
      images: ["same-proc-reclaimed.png"],
    });
    releaseSameProc();
    await inFlightSameProc;
    await expect(sameProcSave).rejects.toMatchObject({
      code: PROMPT_MEDIA_RECLAIM_CONFLICT_CODE,
    });
    expect(
      promptDb.getAll().find((row) => row.title === "同进程悬空禁止"),
    ).toBeUndefined();
    checkStagedBytes(sameProcPath, "bytes-same-proc");

    // 5) 关闭并重开 SQLite 验证跨进程持久化完整性
    const dbPath = path.join(root, "data", "prompthub.db");
    const reopened = new DatabaseAdapter(dbPath);
    try {
      const reopenedPrompts = new PromptDB(reopened).getAll();
      const byTitle = new Map(reopenedPrompts.map((row) => [row.title, row.images]));
      expect(byTitle.get("另进程已保存")).toEqual(["second.png"]);
      expect(byTitle.get("失败后可保存")).toEqual(["rev-failed.png"]);
      expect(byTitle.has("不应落盘悬空")).toBe(false);
      expect(byTitle.has("同进程悬空禁止")).toBe(false);
    } finally {
      reopened.close();
    }
    expect(warnSpy).toHaveBeenCalled();
  }, INTERLEAVING_LIMIT_MS);

  it("同进程 IPC 等待首项复原时后项已回收，整笔拒写", async () => {
    const ipcFirstPath = seedImage("ipc-a.png", "bytes-ipc-a");
    const ipcSecondPath = seedImage("ipc-z.png", "bytes-ipc-z");
    let enteredIpcA!: () => void;
    let releaseIpcA!: () => void;
    const ipcAEntered = new Promise<void>((resolve) => {
      enteredIpcA = resolve;
    });
    const ipcAGate = new Promise<void>((resolve) => {
      releaseIpcA = resolve;
    });

    const reclaimIpcA = reclaimDesktopPromptMedia(
      database,
      {
        images: ["ipc-a.png"],
        videos: [],
      },
      {
        imagesDir,
        videosDir,
        rootPath: root,
        trashItem: async () => {
          enteredIpcA();
          await ipcAGate;
          throw Object.assign(new Error("permission denied"), {
            code: DENIED,
          });
        },
      },
    );
    await ipcAEntered;

    const ipcMultiSave = invoke(IPC_CHANNELS.PROMPT_CREATE, {
      title: "异步IPC双图禁悬空",
      userPrompt: "等待首图期间次图已回收必须整笔拒写",
      images: ["ipc-a.png", "ipc-z.png"],
    });
    const concurrentIpcZ = tryAcquirePromptMediaReclaimLock(
      database,
      {
        kind: "images",
        fileName: "ipc-z.png",
      },
      fs.realpathSync(ipcSecondPath),
    );
    expect(concurrentIpcZ).not.toBeNull();
    concurrentIpcZ!.stage();
    concurrentIpcZ!.enterRemoving();
    concurrentIpcZ!.release(REMOVED);

    releaseIpcA();
    await reclaimIpcA;

    await expect(ipcMultiSave).rejects.toMatchObject({
      code: PROMPT_MEDIA_RECLAIM_CONFLICT_CODE,
    });
    expect(fs.readFileSync(ipcFirstPath, "utf8")).toBe("bytes-ipc-a");
    checkStagedBytes(ipcSecondPath, "bytes-ipc-z");

    expect(promptDb.getAll()).toEqual([]);
  });

  it("双图顺序和反序都在最终提交点检查，长暂停和无关保存不会清掉已回收态", async () => {
    const scenarios = [
      {
        tag: "长暂停反序",
        reversed: true,
        failed: false,
        pause: LONG_PAUSE_MS,
      },
      {
        tag: "短暂停正序",
        reversed: false,
        failed: false,
        pause: 0,
      },
      {
        tag: "拒绝处置对照",
        reversed: true,
        failed: true,
        pause: 0,
      },
    ];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(vi.fn());
    for (const entry of scenarios) {
      const first = `a-${entry.tag}.png`;
      const last = `z-${entry.tag}.png`;
      const images = [first, last];
      if (entry.reversed) {
        images.reverse();
      }
      const a = seedImage(first);
      const z = seedImage(last);
      const captured = path.join(root, last);
      const old = promptDb.create({
        title: "原稿" + entry.tag,
        userPrompt: "旧图",
        images: [last],
      });
      const child = pausedWriter(root, entry.tag, images.join(","));
      trashItemMock.mockImplementationOnce(async (file) => {
        expect(path.basename(file)).toBe(last);
        expect(path.dirname(file)).not.toBe(imagesDir);
        expect(fs.existsSync(z)).toBe(false);
        expect(database.inTransaction).toBe(false);
        if (entry.failed) {
          throw Object.assign(new Error("permission denied"), { code: DENIED });
        }
        fs.renameSync(file, captured);
      });
      try {
        await child.wait();
        await invoke(IPC_CHANNELS.PROMPT_UPDATE, old.id, { images: [] });
        const marker = () => database.all(
          `SELECT operation_id FROM storage_publication_receipts
           WHERE operation_key LIKE ? AND instr(operation_id, ?) > 0`,
          MEDIA_KEY_MATCH,
          last,
        );
        if (entry.failed) {
          expect(marker()).toEqual([]);
          expect(fs.readFileSync(z, "utf8")).toBe("img:" + last);
        } else {
          expect(marker()).toHaveLength(1);
          expect(JSON.stringify(marker()[0])).toContain(TERMINAL_PHASE);
          expect(fs.readFileSync(captured, "utf8")).toBe("img:" + last);
        }
        if (entry.pause > 0) {
          const start = performance.now();
          await new Promise((resolve) => setTimeout(resolve, entry.pause));
          execFileSync(process.execPath, createArgs(root, "无关写入", "hit.png"), {
            timeout: CLI_LIMIT_MS,
          });
          expect(performance.now() - start).toBeGreaterThanOrEqual(entry.pause);
          expect(marker()).toHaveLength(1);
        }
      } finally {
        child.resume();
      }
      const result = await child.result;
      expect(fs.readFileSync(a, "utf8")).toBe("img:" + first);
      const saved = promptDb.getAll().find((row) => row.title === entry.tag);
      if (entry.failed) {
        expect(result.status, result.stderr).toBe(0);
        expect(saved?.images).toEqual(images);
      } else {
        expect(result.status, result.stderr).toBe(CLI_CONFLICT_EXIT);
        expect(result.stderr + result.stdout).toContain(CLI_CONFLICT_ERROR);
        expect(saved).toBeUndefined();
      }
    }
    expect(warnSpy).toHaveBeenCalled();
    const reopened = new DatabaseAdapter(database.filePath, { readOnly: true });
    try {
      const rows = new PromptDB(reopened).getAll();
      const byTitle = new Map(rows.map((row) => [row.title, row.images]));
      expect(byTitle.has("长暂停反序")).toBe(false);
      expect(byTitle.has("短暂停正序")).toBe(false);
      expect(byTitle.get("拒绝处置对照")).toHaveLength(2);
      expect(byTitle.get("无关写入")).toEqual(["hit.png"]);
      expect(reopened.pragma("foreign_key_check")).toEqual([]);
      expect(reopened.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
    } finally {
      reopened.close();
    }
  }, LONG_CASE_LIMIT_MS);

  it("真实 CLI 在登记和暂存边界退出，重开只复原仍在的文件，已处置则整笔拒写", () => {
    for (const point of CRASH_POINTS) {
      const name = point + ".png";
      const original = fs.realpathSync(seedImage(name, point));
      const captured = path.join(root, name);
      const ready = path.join(root, point);
      const initial = promptDb.create({
        title: "原稿" + point,
        userPrompt: "正文",
        images: [name],
      });
      const crash = spawnSync(
        process.execPath,
        ["-e", CRASH_SCRIPT, CLI_ENTRY, "--data-dir", root, "prompt", "delete", initial.id],
        {
          env: {
            ...process.env,
            PH_POINT: point,
            PH_ORIGINAL: original,
            PH_READY: ready,
            PH_CAPTURED: captured,
          },
          encoding: "utf8",
          timeout: CLI_LIMIT_MS,
        },
      );
      expect(crash.error).toBeUndefined();
      expect(fs.readFileSync(ready, "utf8")).toBe(point);
      if (process.platform !== "win32") {
        expect(crash.signal, crash.stderr).toBe(FORCE_EXIT);
      }
      const writer = new DatabaseAdapter(database.filePath);
      try {
        const resumed = new PromptDB(writer);
        const save = () => resumed.create({
          title: "复原" + point,
          userPrompt: "正文",
          images: ["other.png", name],
        });
        expect(resumed.getById(initial.id)).toBeNull();
        if (point === CONSUMED) {
          expect(save).toThrow(/reclaimed/u);
          expect(fs.readFileSync(captured, "utf8")).toBe(point);
          expect(fs.existsSync(original)).toBe(false);
          expect(resumed.getAll().some((row) => row.title === "复原" + point)).toBe(false);
        } else {
          expect(save().images).toEqual(["other.png", name]);
          expect(fs.readFileSync(original, "utf8")).toBe(point);
        }
        expect(writer.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
        expect(writer.pragma("foreign_key_check")).toEqual([]);
      } finally {
        writer.close();
      }
    }
  }, INTERLEAVING_LIMIT_MS);

  it("CLI 已校验待提交时登记遇忙只保留，不派发也不妨碍真实写提交", async () => {
    const name = "at-commit.png";
    const original = seedImage(name);
    const child = pausedWriter(
      root,
      "即将提交",
      name,
      BEFORE_COMMIT,
    );
    try {
      await child.wait();
      const acquired = tryAcquirePromptMediaReclaimLock(
        database,
        {
          kind: "images",
          fileName: name,
        },
        fs.realpathSync(original),
      );
      expect(acquired).toBeNull();
      expect(fs.readFileSync(original, "utf8")).toBe("img:" + name);
    } finally {
      child.resume();
    }
    const result = await child.result;
    expect(result.status, result.stderr).toBe(0);
    expect(promptDb.getAll()[0].images).toEqual([name]);
    const retained = await reclaimDesktopPromptMedia(
      database,
      {
        images: [name],
        videos: [],
      },
      {
        imagesDir,
        videosDir,
        rootPath: root,
      },
    );
    expect(retained.reclaimed.images).toEqual([]);
    expect(trashItemMock).not.toHaveBeenCalled();
  }, INTERLEAVING_LIMIT_MS);
});
