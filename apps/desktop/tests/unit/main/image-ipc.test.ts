/**
 * @vitest-environment node
 */
import { EventEmitter } from "events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IMAGE_DOWNLOAD_MAX_BYTES,
  IMAGE_DOWNLOAD_MAX_REDIRECTS,
  MEDIA_SAVE_MAX_BYTES,
} from "@prompthub/shared/constants/media-limits";

const TEST_IMAGE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR42mOYsnjHf0oww6gBowaMGjBcDAAAIk3uH0+RjJoAAAAASUVORK5CYII=",
  "base64",
);
const DATA_PREFIX = "data:image/png;base64,";
const TEST_DATA = DATA_PREFIX + TEST_IMAGE.toString("base64");
const TEST_URL = "https://example.com/output.png";
const TEST_OWNER_ID = 31;
const STAGING_LIMIT = 20;
const STAGING_PREFIX = "prompthub-drag-staging-";
const STAGING_NAME = STAGING_PREFIX + process.pid;
const STALE_NAME = STAGING_PREFIX + "2147483646";
const STAGED_PATTERN = /^drag-staged:\/\/[\da-f-]+$/;
const onceMock = vi.fn();
const getImagesDirMock = vi.fn();
let tempDir: string;

const handleMock = vi.fn();
const onMock = vi.fn();
const showOpenDialogMock = vi.fn();
const fromWebContentsMock = vi.fn();
const openPathMock = vi.fn();
const mkdirMock = vi.fn().mockResolvedValue(undefined);
const copyFileMock = vi.fn().mockResolvedValue(undefined);
const writeFileMock = vi.fn().mockResolvedValue(undefined);
const accessMock = vi.fn().mockResolvedValue(undefined);
const readdirMock = vi.fn().mockResolvedValue([]);
const statMock = vi.fn();
const readFileMock = vi.fn();
const unlinkMock = vi.fn();
const uuidMock = vi.fn();
const resolvePublicAddressMock = vi.fn();
const isBlockedHostnameMock = vi.fn().mockReturnValue(false);
const httpRequestMock = vi.fn();
const httpsRequestMock = vi.fn();

vi.mock("electron", () => ({
  app: {
    getPath: () => tempDir,
    once: onceMock,
  },
  BrowserWindow: {
    fromWebContents: fromWebContentsMock,
  },
  ipcMain: {
    handle: handleMock,
    on: onMock,
  },
  nativeImage: {
    createFromPath: vi.fn(),
    createFromDataURL: vi.fn(),
  },
  dialog: {
    showOpenDialog: showOpenDialogMock,
  },
  shell: {
    openPath: openPathMock,
  },
}));

vi.mock("fs/promises", () => {
  const fsModule = {
    mkdir: mkdirMock,
    copyFile: copyFileMock,
    writeFile: writeFileMock,
    access: accessMock,
    readdir: readdirMock,
    stat: statMock,
    readFile: readFileMock,
    unlink: unlinkMock,
  };

  return {
    ...fsModule,
    default: fsModule,
  };
});

vi.mock("uuid", () => ({
  v4: uuidMock,
}));

vi.mock("http", () => ({
  default: { request: httpRequestMock },
  request: httpRequestMock,
}));

vi.mock("https", () => ({
  default: { request: httpsRequestMock },
  request: httpsRequestMock,
}));

vi.mock("../../../src/main/runtime-paths", () => ({
  getImagesDir: getImagesDirMock,
  getVideosDir: () => "/tmp/prompthub-videos",
}));

vi.mock("../../../src/main/services/skill-installer-remote", () => ({
  resolvePublicAddress: resolvePublicAddressMock,
  isBlockedHostname: isBlockedHostnameMock,
}));

type RegisteredHandlers = Record<
  string,
  (...args: unknown[]) => Promise<unknown>
>;

function createResponse(options: {
  statusCode: number;
  headers?: Record<string, string>;
  chunks?: Buffer[];
}) {
  const response = new EventEmitter() as EventEmitter & {
    statusCode?: number;
    headers: Record<string, string>;
    resume: ReturnType<typeof vi.fn>;
    destroy: (error?: Error) => void;
  };

  response.statusCode = options.statusCode;
  response.headers = options.headers ?? {};
  response.resume = vi.fn();
  response.destroy = (error?: Error) => {
    if (error) {
      response.emit("error", error);
    }
  };

  process.nextTick(() => {
    for (const chunk of options.chunks ?? []) {
      response.emit("data", chunk);
    }
    if (options.statusCode === 200) {
      response.emit("end");
    }
  });

  return response;
}

function createRequestMock(response: ReturnType<typeof createResponse>) {
  return vi.fn(
    (
      _options,
      callback: (response: ReturnType<typeof createResponse>) => void,
    ) => {
      const request = new EventEmitter() as EventEmitter & {
        end: () => void;
        destroy: (error?: Error) => void;
      };

      request.end = () => {
        callback(response);
      };
      request.destroy = (error?: Error) => {
        if (error) {
          request.emit("error", error);
        }
      };

      return request;
    },
  );
}

async function setupImageIpc() {
  vi.resetModules();
  handleMock.mockReset();
  onMock.mockReset();
  onceMock.mockReset();
  showOpenDialogMock.mockReset();
  fromWebContentsMock.mockReset();
  openPathMock.mockReset();
  mkdirMock.mockClear();
  copyFileMock.mockClear();
  writeFileMock.mockClear();
  accessMock.mockClear();
  readdirMock.mockClear();
  statMock.mockClear();
  readFileMock.mockClear();
  unlinkMock.mockClear();
  uuidMock.mockReset();
  resolvePublicAddressMock.mockReset();
  isBlockedHostnameMock.mockReset();
  isBlockedHostnameMock.mockReturnValue(false);
  httpRequestMock.mockReset();
  httpsRequestMock.mockReset();

  const [{ registerImageIPC }, { IPC_CHANNELS }] = await Promise.all([
    import("../../../src/main/ipc/image.ipc"),
    import("@prompthub/shared/constants/ipc-channels"),
  ]);

  registerImageIPC();

  const handlers = Object.fromEntries(
    handleMock.mock.calls.map(([channel, handler]) => [channel, handler]),
  ) as RegisteredHandlers;
  const listeners = Object.fromEntries(
    onMock.mock.calls.map(([channel, listener]) => [channel, listener]),
  ) as Record<string, (...args: unknown[]) => void>;

  return { handlers, listeners, IPC_CHANNELS };
}

describe("image IPC", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ph-drag-ipc-")));
    getImagesDirMock.mockReturnValue("/tmp/prompthub-images");
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("owns image and video pickers with the invoking window", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    const sender = { id: "renderer-web-contents" };
    const owner = { id: "prompt-window" };
    fromWebContentsMock.mockReturnValue(owner);
    showOpenDialogMock.mockResolvedValue({ canceled: true, filePaths: [] });

    await handlers[IPC_CHANNELS.DIALOG_SELECT_IMAGE]({ sender });
    await handlers[IPC_CHANNELS.DIALOG_SELECT_VIDEO]({ sender });

    expect(fromWebContentsMock).toHaveBeenNthCalledWith(1, sender);
    expect(fromWebContentsMock).toHaveBeenNthCalledWith(2, sender);
    expect(showOpenDialogMock).toHaveBeenNthCalledWith(
      1,
      owner,
      expect.objectContaining({ properties: ["openFile", "multiSelections"] }),
    );
    expect(showOpenDialogMock).toHaveBeenNthCalledWith(
      2,
      owner,
      expect.objectContaining({ properties: ["openFile", "multiSelections"] }),
    );
  });

  it("falls back to a parentless image picker when the sender has no window", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    const sender = { id: "detached-web-contents" };
    fromWebContentsMock.mockReturnValue(null);
    showOpenDialogMock.mockResolvedValue({ canceled: true, filePaths: [] });

    await handlers[IPC_CHANNELS.DIALOG_SELECT_IMAGE]({ sender });

    expect(showOpenDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [
          {
            name: "Images",
            extensions: ["jpg", "png", "gif", "jpeg", "webp"],
          },
        ],
      }),
    );
  });

  it("only saves image paths that came from the file picker", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    showOpenDialogMock.mockResolvedValue({
      canceled: false,
      filePaths: ["/Users/demo/Pictures/allowed.png"],
    });
    uuidMock.mockReturnValue("saved-image");

    await expect(
      handlers[IPC_CHANNELS.DIALOG_SELECT_IMAGE](null),
    ).resolves.toEqual(["/Users/demo/Pictures/allowed.png"]);

    await expect(
      handlers[IPC_CHANNELS.IMAGE_SAVE](null, [
        "/Users/demo/Pictures/other.png",
      ]),
    ).resolves.toEqual([]);
    expect(copyFileMock).not.toHaveBeenCalled();

    await expect(
      handlers[IPC_CHANNELS.DIALOG_SELECT_IMAGE](null),
    ).resolves.toEqual(["/Users/demo/Pictures/allowed.png"]);

    await expect(
      handlers[IPC_CHANNELS.IMAGE_SAVE](null, [
        "/Users/demo/Pictures/allowed.png",
      ]),
    ).resolves.toEqual(["saved-image.png"]);
    expect(copyFileMock).toHaveBeenCalledWith(
      "/Users/demo/Pictures/allowed.png",
      "/tmp/prompthub-images/saved-image.png",
    );
  });

  it("only saves video paths that came from the file picker", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    showOpenDialogMock.mockResolvedValue({
      canceled: false,
      filePaths: ["/Users/demo/Movies/allowed.mp4"],
    });
    uuidMock.mockReturnValue("saved-video");

    await expect(
      handlers[IPC_CHANNELS.DIALOG_SELECT_VIDEO](null),
    ).resolves.toEqual(["/Users/demo/Movies/allowed.mp4"]);

    await expect(
      handlers[IPC_CHANNELS.VIDEO_SAVE](null, ["/Users/demo/Movies/other.mp4"]),
    ).resolves.toEqual([]);
    expect(copyFileMock).not.toHaveBeenCalled();

    await expect(
      handlers[IPC_CHANNELS.DIALOG_SELECT_VIDEO](null),
    ).resolves.toEqual(["/Users/demo/Movies/allowed.mp4"]);

    await expect(
      handlers[IPC_CHANNELS.VIDEO_SAVE](null, [
        "/Users/demo/Movies/allowed.mp4",
      ]),
    ).resolves.toEqual(["saved-video.mp4"]);
    expect(copyFileMock).toHaveBeenCalledWith(
      "/Users/demo/Movies/allowed.mp4",
      "/tmp/prompthub-videos/saved-video.mp4",
    );
  });

  it("rejects unsupported video extensions even when selected by the picker", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    showOpenDialogMock.mockResolvedValue({
      canceled: false,
      filePaths: ["/Users/demo/Movies/not-actually-video.txt"],
    });

    await expect(
      handlers[IPC_CHANNELS.DIALOG_SELECT_VIDEO](null),
    ).resolves.toEqual(["/Users/demo/Movies/not-actually-video.txt"]);

    await expect(
      handlers[IPC_CHANNELS.VIDEO_SAVE](null, [
        "/Users/demo/Movies/not-actually-video.txt",
      ]),
    ).resolves.toEqual([]);
    expect(copyFileMock).not.toHaveBeenCalled();
  });

  it("reports image open failures returned by the OS shell", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    openPathMock.mockResolvedValue(
      "No application is associated with the file",
    );

    await expect(
      handlers[IPC_CHANNELS.IMAGE_OPEN](null, "saved-image.png"),
    ).resolves.toBe(false);

    expect(openPathMock).toHaveBeenCalledWith(
      "/tmp/prompthub-images/saved-image.png",
    );
  });

  it("reports video open failures returned by the OS shell", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    openPathMock.mockResolvedValue(
      "No application is associated with the file",
    );

    await expect(
      handlers[IPC_CHANNELS.VIDEO_OPEN](null, "saved-video.mp4"),
    ).resolves.toBe(false);

    expect(openPathMock).toHaveBeenCalledWith(
      "/tmp/prompthub-videos/saved-video.mp4",
    );
  });

  it("fails media path operations safely for unsafe file names", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();

    for (const unsafeName of [
      "../secret.mp4",
      "nested/secret.mp4",
      "nested\\secret.mp4",
      "safe..mp4",
      "video.mp4:ads",
      "",
    ]) {
      await expect(
        handlers[IPC_CHANNELS.VIDEO_GET_PATH](null, unsafeName),
      ).resolves.toBeNull();
      await expect(
        handlers[IPC_CHANNELS.VIDEO_OPEN](null, unsafeName),
      ).resolves.toBe(false);
      await expect(
        handlers[IPC_CHANNELS.VIDEO_EXISTS](null, unsafeName),
      ).resolves.toBe(false);
    }

    expect(openPathMock).not.toHaveBeenCalled();
    expect(accessMock).not.toHaveBeenCalled();

    await expect(
      handlers[IPC_CHANNELS.VIDEO_GET_PATH](null, "safe-video.mp4"),
    ).resolves.toBe("/tmp/prompthub-videos/safe-video.mp4");
  });

  it("detects dropped image bytes and rejects invalid or oversized media content", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    uuidMock.mockReturnValue("buffer-image");

    const imageBytes = Buffer.from("89504e470d0a1a0a00000000", "hex");
    await expect(
      handlers[IPC_CHANNELS.IMAGE_SAVE_BUFFER](null, imageBytes),
    ).resolves.toBe("buffer-image.png");
    expect(writeFileMock).toHaveBeenCalledWith(
      "/tmp/prompthub-images/buffer-image.png",
      imageBytes,
    );

    writeFileMock.mockClear();
    await expect(
      handlers[IPC_CHANNELS.IMAGE_SAVE_BUFFER](
        null,
        Buffer.from([0xff, 0xd8, 0xff, 0x00]),
      ),
    ).resolves.toBe("buffer-image.jpg");
    expect(writeFileMock).toHaveBeenCalledWith(
      "/tmp/prompthub-images/buffer-image.jpg",
      Buffer.from([0xff, 0xd8, 0xff, 0x00]),
    );

    writeFileMock.mockClear();
    await expect(
      handlers[IPC_CHANNELS.IMAGE_SAVE_BUFFER](null, new Uint8Array([1, 2, 3])),
    ).resolves.toBeNull();
    expect(writeFileMock).not.toHaveBeenCalled();

    await expect(
      handlers[IPC_CHANNELS.IMAGE_SAVE_BUFFER](
        null,
        new Uint8Array(20 * 1024 * 1024 + 1),
      ),
    ).resolves.toBeNull();
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("rejects invalid and oversized base64 media saves before writing files", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    accessMock.mockRejectedValue(new Error("missing"));

    await expect(
      handlers[IPC_CHANNELS.IMAGE_SAVE_BASE64](
        null,
        "image.png",
        "not-base64!",
      ),
    ).resolves.toBe(false);
    await expect(
      handlers[IPC_CHANNELS.VIDEO_SAVE_BASE64](
        null,
        "video.mp4",
        "A".repeat(27_962_028),
      ),
    ).resolves.toBe(false);

    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("blocks redirected downloads before writing files when the target host is not public", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    uuidMock.mockReturnValue("downloaded-image");
    resolvePublicAddressMock.mockImplementation(async (hostname: string) => {
      if (hostname === "blocked.test") {
        throw new Error("Access to internal network addresses is not allowed");
      }
      return { address: "203.0.113.10", family: 4 };
    });

    httpsRequestMock.mockImplementation(
      createRequestMock(
        createResponse({
          statusCode: 302,
          headers: {
            location: "https://blocked.test/private.png",
          },
        }),
      ),
    );

    await expect(
      handlers[IPC_CHANNELS.IMAGE_DOWNLOAD](
        null,
        "https://example.com/wallpaper.png",
      ),
    ).resolves.toBeNull();

    expect(
      resolvePublicAddressMock.mock.calls.map(([hostname]) => hostname),
    ).toEqual(["example.com", "example.com", "blocked.test"]);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("rejects remote image downloads without an image extension or image content type", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    uuidMock.mockReturnValue("downloaded-image");
    resolvePublicAddressMock.mockResolvedValue({
      address: "203.0.113.10",
      family: 4,
    });

    httpsRequestMock.mockImplementation(
      createRequestMock(
        createResponse({
          statusCode: 200,
          headers: {},
          chunks: [Buffer.from("<html>not an image</html>")],
        }),
      ),
    );

    await expect(
      handlers[IPC_CHANNELS.IMAGE_DOWNLOAD](null, "https://example.com/render"),
    ).resolves.toBeNull();

    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("clears image files while ignoring entries that cannot be unlinked", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    accessMock.mockResolvedValue(undefined);
    readdirMock.mockResolvedValue(["safe.png", "nested"]);
    unlinkMock.mockImplementation(async (targetPath: string) => {
      if (targetPath.endsWith("/nested")) {
        throw new Error("EISDIR");
      }
    });

    await expect(handlers[IPC_CHANNELS.IMAGE_CLEAR](null)).resolves.toBe(true);

    expect(unlinkMock).toHaveBeenCalledWith("/tmp/prompthub-images/safe.png");
    expect(unlinkMock).toHaveBeenCalledWith("/tmp/prompthub-images/nested");
  });

  it("clears video files while ignoring entries that cannot be unlinked", async () => {
    const { handlers, IPC_CHANNELS } = await setupImageIpc();
    accessMock.mockResolvedValue(undefined);
    readdirMock.mockResolvedValue(["safe.mp4", "nested"]);
    unlinkMock.mockImplementation(async (targetPath: string) => {
      if (targetPath.endsWith("/nested")) {
        throw new Error("EISDIR");
      }
    });

    await expect(handlers[IPC_CHANNELS.VIDEO_CLEAR](null)).resolves.toBe(true);

    expect(unlinkMock).toHaveBeenCalledWith("/tmp/prompthub-videos/safe.mp4");
    expect(unlinkMock).toHaveBeenCalledWith("/tmp/prompthub-videos/nested");
  });

  it("registers IMAGE_START_DRAG via ipcMain.on and forwards sender and source to startManagedImageDrag", async () => {
    const { listeners, IPC_CHANNELS } = await setupImageIpc();
    const sender = { startDrag: vi.fn() };
    const listener = listeners[IPC_CHANNELS.IMAGE_START_DRAG];
    expect(typeof listener).toBe("function");

    getImagesDirMock.mockReturnValue(tempDir);
    const file = path.join(tempDir, "sample.png");
    fs.writeFileSync(file, TEST_IMAGE);
    listener({ sender }, "local-image://sample.png");
    expect(sender.startDrag).toHaveBeenCalledTimes(1);
    expect(sender.startDrag).toHaveBeenCalledWith(expect.objectContaining({ file }));
  });

  /**
   * 从两个 IPC 入口贯通真实暂存和同步拖出，仅拦截系统接收端与网络。
   * @throws {Error} 未注册预期生命周期或 IPC 时测试失败。
   */
  async function setupDragIpc() {
    const { handlers, listeners, IPC_CHANNELS } = await setupImageIpc();
    const sender = {
      id: TEST_OWNER_ID,
      startDrag: vi.fn(),
    };
    const stage = (source: unknown) =>
      handlers[IPC_CHANNELS.IMAGE_STAGE_DRAG]({ sender }, source);
    const drag = (source: unknown, owner = sender) =>
      listeners[IPC_CHANNELS.IMAGE_START_DRAG]({ sender: owner }, source);
    const directory = path.join(tempDir, STAGING_NAME);
    expect(onceMock).toHaveBeenCalledWith("before-quit", expect.any(Function));
    const quit = onceMock.mock.calls[0][1] as () => void;
    return { stage, drag, sender, directory, quit };
  }

  it.each([TEST_DATA, TEST_URL])("暂存与拖出不产生受管附件，伪造、跨窗口和失效令牌无效 %#", async (source) => {
    const { stage, drag, sender, directory, quit } = await setupDragIpc();
    resolvePublicAddressMock.mockResolvedValue({
      address: "203.0.113.10",
      family: 4,
    });
    httpsRequestMock.mockImplementation(
      createRequestMock(createResponse({
        statusCode: 200,
        headers: { "content-type": "image/png" },
        chunks: [TEST_IMAGE],
      })),
    );
    const token = await stage(source);
    expect(token).toMatch(STAGED_PATTERN);
    expect(getImagesDirMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(fs.readdirSync(directory)).toHaveLength(1);

    drag("drag-staged://00000000-0000-4000-8000-000000000000");
    drag("drag-staged://../outside.png");
    drag(token + "/outside.png");
    drag(token, { ...sender, id: sender.id + 1 });
    drag(source);
    expect(getImagesDirMock).not.toHaveBeenCalled();
    expect(sender.startDrag).not.toHaveBeenCalled();

    drag(token);
    const { file } = sender.startDrag.mock.calls[0][0];
    expect(path.dirname(file)).toBe(directory);
    expect(file).toMatch(/\.png$/);
    expect(fs.readFileSync(file)).toEqual(TEST_IMAGE);
    drag(token);
    expect(sender.startDrag).toHaveBeenCalledTimes(2);
    quit();
    expect(fs.existsSync(directory)).toBe(false);
    drag(token);
    expect(sender.startDrag).toHaveBeenCalledTimes(2);
    expect(await stage(source)).toBeNull();
  });

  it("清理过期暂存时避开活进程、相似目录与目录链接", async () => {
    const stale = path.join(tempDir, STALE_NAME);
    const live = path.join(tempDir, STAGING_PREFIX + process.ppid);
    const other = path.join(tempDir, STALE_NAME + "-other");
    for (const folder of [stale, live, other]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, "preview.png"), TEST_IMAGE);
    }
    const alias = path.join(tempDir, STAGING_PREFIX + "2147483645");
    fs.symlinkSync(
      other,
      alias,
      "junction",
    );

    const { quit } = await setupDragIpc();
    expect(fs.existsSync(stale)).toBe(false);
    quit();
    for (const folder of [live, other, alias]) {
      expect(fs.readFileSync(path.join(folder, "preview.png"))).toEqual(TEST_IMAGE);
    }
  });

  it("仅保留最近使用的暂存图，拖出刷新顺序，退出清理剩余文件", async () => {
    const { stage, drag, sender, directory, quit } = await setupDragIpc();
    const tokens = await Promise.all(
      Array.from({ length: STAGING_LIMIT }, () => stage(TEST_DATA)),
    );
    expect(new Set(tokens).size).toBe(STAGING_LIMIT);
    for (const token of tokens) {
      drag(token);
    }
    const [first, second] = sender.startDrag.mock.calls.map(([item]) => item.file);
    drag(tokens[0]);
    const latest = await stage(TEST_DATA);
    expect(latest).toMatch(STAGED_PATTERN);
    expect(fs.readdirSync(directory)).toHaveLength(STAGING_LIMIT);
    expect(fs.existsSync(first)).toBe(true);
    expect(fs.existsSync(second)).toBe(false);
    sender.startDrag.mockClear();
    drag(tokens[1]);
    expect(sender.startDrag).not.toHaveBeenCalled();
    drag(latest);
    expect(sender.startDrag).toHaveBeenCalledTimes(1);
    quit();
    expect(fs.existsSync(directory)).toBe(false);
  });

  it("暂存文件被替换为其他普通文件或符号链接时不拖出", async () => {
    const { stage, drag, sender, directory } = await setupDragIpc();
    const token = await stage(TEST_DATA);
    const file = path.join(directory, fs.readdirSync(directory)[0]);
    const original = path.join(tempDir, "original.png");
    fs.renameSync(file, original);
    fs.writeFileSync(file, TEST_IMAGE);
    drag(token);
    fs.renameSync(file, path.join(tempDir, "replacement.png"));
    fs.symlinkSync(original, file);
    drag(token);
    expect(sender.startDrag).not.toHaveBeenCalled();
    expect(fs.readFileSync(original)).toEqual(TEST_IMAGE);
  });

  it("当前目录被替换后拒绝写入、拖出，退出时保留其他目录中的文件", async () => {
    const { stage, drag, sender, directory, quit } = await setupDragIpc();
    const token = await stage(TEST_DATA);
    expect(token).toMatch(STAGED_PATTERN);

    fs.renameSync(directory, path.join(tempDir, "original"));
    fs.mkdirSync(directory);
    const foreign = path.join(directory, "other.png");
    fs.writeFileSync(foreign, TEST_IMAGE);

    drag(token);
    expect(sender.startDrag).not.toHaveBeenCalled();
    expect(await stage(TEST_DATA)).toBeNull();
    quit();
    expect(fs.readFileSync(foreign)).toEqual(TEST_IMAGE);
  });

  it("退出后迟到的写入不能发布令牌，也不能清理未经登记的同名目录", async () => {
    const { stage, directory, quit } = await setupDragIpc();
    fs.mkdirSync(directory);
    const foreign = path.join(directory, "other.png");
    fs.writeFileSync(foreign, TEST_IMAGE);

    const pending = stage(TEST_DATA);
    quit();
    expect(await pending).toBeNull();
    expect(fs.readFileSync(foreign)).toEqual(TEST_IMAGE);
  });

  it("临时根目录已被链接占用时不写入链接指向的目录", async () => {
    const outside = path.join(tempDir, "other");
    fs.mkdirSync(outside);
    fs.symlinkSync(
      outside,
      path.join(tempDir, STAGING_NAME),
      "junction",
    );
    const { stage, quit } = await setupDragIpc();
    expect(await stage(TEST_DATA)).toBeNull();
    quit();
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it("无效来源、错误字节和超限数据不落盘，大图不会触发正则栈溢出", async () => {
    const { stage, directory } = await setupDragIpc();
    isBlockedHostnameMock.mockReturnValue(true);
    for (const invalid of [
      null,
      {},
      "/tmp/a.png",
      "file:///tmp/a.png",
      "http://example.com/test.png",
      "https://127.0.0.1/test.png",
      "data:text/plain;base64," + TEST_IMAGE.toString("base64"),
      DATA_PREFIX + "AAAA",
      TEST_DATA + "===",
      DATA_PREFIX + Buffer.alloc(MEDIA_SAVE_MAX_BYTES + 1).toString("base64"),
    ]) {
      expect(await stage(invalid)).toBeNull();
    }
    expect(httpsRequestMock).not.toHaveBeenCalled();
    expect(httpRequestMock).not.toHaveBeenCalled();
    expect(getImagesDirMock).not.toHaveBeenCalled();
    const large = Buffer.alloc(IMAGE_DOWNLOAD_MAX_BYTES);
    TEST_IMAGE.copy(large);
    expect(await stage(DATA_PREFIX + large.toString("base64"))).toMatch(STAGED_PATTERN);
    expect(fs.readdirSync(directory)).toHaveLength(1);
  });

  it("逐跳校验远程暂存来源、响应大小和实际图片签名", async () => {
    const { stage } = await setupDragIpc();
    resolvePublicAddressMock.mockResolvedValue({
      address: "203.0.113.10",
      family: 4,
    });
    isBlockedHostnameMock.mockImplementation((host) => host === "localhost");

    for (const location of [
      "http://example.com/plain.png",
      "https://localhost/private.png",
      "https://[",
      "/redirect-loop",
    ]) {
      httpsRequestMock.mockReset().mockImplementation(
        createRequestMock(createResponse({ statusCode: 302, headers: { location } })),
      );
      expect(await stage(TEST_URL)).toBeNull();
      expect(httpsRequestMock.mock.calls.length).toBeLessThanOrEqual(
        IMAGE_DOWNLOAD_MAX_REDIRECTS + 1,
      );
    }
    expect(httpRequestMock).not.toHaveBeenCalled();

    for (const response of [
      { headers: { "content-length": String(IMAGE_DOWNLOAD_MAX_BYTES + 1) } },
      { chunks: [Buffer.alloc(IMAGE_DOWNLOAD_MAX_BYTES + 1)] },
      { chunks: [Buffer.from("<html>")] },
    ]) {
      httpsRequestMock.mockImplementation(
        createRequestMock(createResponse({ statusCode: 200, ...response })),
      );
      expect(await stage(TEST_URL)).toBeNull();
    }
    expect(getImagesDirMock).not.toHaveBeenCalled();
  });
});
