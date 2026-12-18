/** @vitest-environment node */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GenerationDB, SettingsDB } from "@prompthub/db";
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

describe("Desktop prompt IPC orphan media cleanup", () => {
  let root: string;
  let database: DatabaseAdapter.Database;
  let promptDb: PromptDB;
  let folderDb: FolderDB;
  let settingsDb: SettingsDB;
  let generationDb: GenerationDB;
  let imagesDir: string;
  let videosDir: string;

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

  function seedImage(fileName: string): string {
    const targetPath = path.join(imagesDir, fileName);
    fs.writeFileSync(targetPath, `img:${fileName}`);
    return targetPath;
  }

  function seedVideo(fileName: string): string {
    const targetPath = path.join(videosDir, fileName);
    fs.writeFileSync(targetPath, `vid:${fileName}`);
    return targetPath;
  }

  beforeEach(() => {
    handleMock.mockReset();
    trashItemMock.mockReset();
    trashItemMock.mockImplementation(async (targetPath: string) => {
      await fs.promises.unlink(targetPath);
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
    fs.rmSync(root, { recursive: true, force: true });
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
      model: { id: "m1", provider: "openai", model: "gpt-image-1" },
      parameters: {},
      referenceImages: [{ source: "prompt", fileName: "gen-ref.png" }],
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
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const fallbackResult = await reclaimDesktopPromptMedia(
      database,
      { images: ["enosys.png"], videos: [] },
      {
        imagesDir,
        videosDir,
        rootPath: root,
        trashItem: async () => {
          throw Object.assign(new Error("trash unsupported"), { code: "ENOSYS" });
        },
      },
    );
    expect(fallbackResult.reclaimed.images).toEqual(["enosys.png"]);
    expect(fs.existsSync(unsupportedImg)).toBe(false);

    trashItemMock.mockRejectedValueOnce(
      Object.assign(new Error("resource busy"), { code: "EBUSY" }),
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
});
