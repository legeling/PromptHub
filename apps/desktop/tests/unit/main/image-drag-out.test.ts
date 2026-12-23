/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NativeImage } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FALLBACK_DRAG_ICON_DATA_URL,
  createDragPreviewIcon,
  extractManagedDragImageFileName,
  resolveManagedDragImagePath,
  startManagedImageDrag,
  type DragNativeImageApi,
} from "../../../src/main/services/image-drag-out";

const VALID_TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR42mOYsnjHf0oww6gBowaMGjBcDAAAIk3uH0+RjJoAAAAASUVORK5CYII=",
  "base64",
);

interface FakeNativeImage {
  tag: string;
  width: number;
  height: number;
  empty: boolean;
  isEmpty: () => boolean;
  getSize: () => { width: number; height: number };
  resize: ReturnType<
    typeof vi.fn<(options: { width?: number; height?: number }) => NativeImage>
  >;
}

function createFakeNativeImage(options: {
  tag: string;
  width: number;
  height: number;
  empty?: boolean;
}): FakeNativeImage {
  const empty = options.empty === true;
  const resize = vi.fn((resizeOptions: { width?: number; height?: number }) => {
    const nextWidth = resizeOptions.width ?? options.width;
    const nextHeight = resizeOptions.height ?? options.height;
    return createFakeNativeImage({
      tag: `${options.tag}:resized:${nextWidth}x${nextHeight}`,
      width: nextWidth,
      height: nextHeight,
      empty: false,
    }) as unknown as NativeImage;
  });

  return {
    tag: options.tag,
    width: options.width,
    height: options.height,
    empty,
    isEmpty: () => empty,
    getSize: () => ({ width: options.width, height: options.height }),
    resize,
  };
}

describe("image-drag-out security and native drag service (#DRAG-OUT-MEDIA-072)", () => {
  let tempRoot: string;
  let imagesDir: string;
  let outsideDir: string;
  let siblingPrefixDir: string;

  beforeEach(() => {
    tempRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ph-drag-out-")),
    );
    imagesDir = path.join(tempRoot, "images");
    outsideDir = path.join(tempRoot, "outside");
    siblingPrefixDir = path.join(tempRoot, "images-evil");

    fs.mkdirSync(imagesDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(siblingPrefixDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("裸名保留原文，仅解码本地协议载荷", () => {
    const normalFile = path.join(imagesDir, "hero.png");
    const spacedFile = path.join(imagesDir, "my concept 01.webp");
    const cjkFile = path.join(imagesDir, "参考图 02.JPG");
    fs.writeFileSync(normalFile, VALID_TINY_PNG_BYTES);
    fs.writeFileSync(spacedFile, VALID_TINY_PNG_BYTES);
    fs.writeFileSync(cjkFile, VALID_TINY_PNG_BYTES);

    expect(resolveManagedDragImagePath("hero.png", imagesDir)).toBe(normalFile);
    expect(resolveManagedDragImagePath("local-image://hero.png", imagesDir)).toBe(
      normalFile,
    );
    expect(
      resolveManagedDragImagePath("local-image://my%20concept%2001.webp", imagesDir),
    ).toBe(spacedFile);
    expect(
      resolveManagedDragImagePath("my%20concept%2001.webp", imagesDir),
    ).toBeNull();
    expect(
      resolveManagedDragImagePath(
        `local-image://${encodeURIComponent("参考图 02.JPG")}`,
        imagesDir,
      ),
    ).toBe(cjkFile);
  });

  it.each([
    ["A%20B.png", false],
    ["A%20B.png", true],
    ["local-image://A%2520B.png", true],
  ] as const)("预览和拖出保留字面百分号 %s，存在空格同名图 %s", (input, both) => {
    const literal = path.join(imagesDir, "A%20B.png");
    fs.writeFileSync(literal, VALID_TINY_PNG_BYTES);
    if (both) {
      fs.writeFileSync(path.join(imagesDir, "A B.png"), "other");
    }

    const sender = { startDrag: vi.fn() };
    const nativeImage = {
      createFromPath: vi.fn(),
      createFromDataURL: vi.fn(),
    };
    const started = startManagedImageDrag(
      sender,
      input,
      {
        getImagesDir: () => imagesDir,
        nativeImage,
      },
    );
    expect(started).toBe(true);
    expect(sender.startDrag).toHaveBeenCalledWith(
      expect.objectContaining({ file: literal }),
    );
    expect(extractManagedDragImageFileName(" leading%20.png")).toBe(" leading%20.png");
    expect(extractManagedDragImageFileName("local-image://A%20B.png")).toBe("A B.png");
  });

  it("只允许工作台真实批次中的单层图片，拒绝目录、跨批次链接和非法路径", () => {
    const root = path.join(tempRoot, "generations");
    const batch = path.join(root, "batch 1");
    const other = path.join(root, "batch-2");
    fs.mkdirSync(batch, { recursive: true });
    fs.mkdirSync(other);
    const image = path.join(batch, "图%20片.png");
    fs.writeFileSync(image, VALID_TINY_PNG_BYTES);
    fs.writeFileSync(path.join(batch, "file.svg"), "<svg/>");
    fs.writeFileSync(path.join(batch, "file.gif"), "gif");
    fs.mkdirSync(path.join(batch, "folder.png"));
    fs.writeFileSync(path.join(other, "file.jpg"), VALID_TINY_PNG_BYTES);
    fs.writeFileSync(path.join(outsideDir, "file.jpg"), VALID_TINY_PNG_BYTES);
    fs.symlinkSync(
      outsideDir,
      path.join(root, "alias"),
      "junction",
    );
    fs.symlinkSync(path.join(other, "file.jpg"), path.join(batch, "link.jpg"));
    fs.symlinkSync(path.join(outsideDir, "file.jpg"), path.join(batch, "escaped.jpg"));

    const sender = { startDrag: vi.fn() };
    const deps = {
      getImagesDir: vi.fn(),
      getGeneratedImagesDir: () => root,
      nativeImage: {
        createFromPath: vi.fn(),
        createFromDataURL: vi.fn(),
      },
    };
    const prefix = "local-generation-image://";
    const target = prefix + "batch%201/" + encodeURIComponent("图%20片.png");
    const started = startManagedImageDrag(
      sender,
      target,
      deps,
    );
    expect(started).toBe(true);
    expect(sender.startDrag).toHaveBeenCalledWith(
      expect.objectContaining({ file: image }),
    );

    for (const invalid of [
      "alias/file.jpg",
      "batch%201/link.jpg",
      "batch%201/escaped.jpg",
      "batch%201/folder.png",
      "batch%201/file.svg",
      "batch%201/file.gif",
      "batch-2/missing.png",
      "batch-2/file.jpg?x.jpg",
      "batch-2/file.jpg#frag.jpg",
      "/batch-2/file.jpg",
      "batch-2//file.jpg",
      "batch-2/./file.jpg",
      "batch-2%2Ffile.jpg",
      "batch-2%5Cfile.jpg",
      "batch-2/%2Ffile.jpg",
      "batch-2/%5cfile.jpg",
      "batch-2/file.jpg/",
      "batch-2/%00file.jpg",
      "batch-2/../batch-2/file.jpg",
      "%2e%2e/file.jpg",
      "file.jpg",
    ]) {
      const accepted = startManagedImageDrag(
        sender,
        prefix + invalid,
        deps,
      );
      expect(accepted, invalid).toBe(false);
    }
    expect(sender.startDrag).toHaveBeenCalledTimes(1);
    expect(deps.getImagesDir).not.toHaveBeenCalled();
  });

  it("blocks traversal, absolute paths, separators, null bytes, non-whitelist extensions, and malformed inputs", () => {
    const outsideFile = path.join(outsideDir, "secret.png");
    const validFile = path.join(imagesDir, "ok.png");
    const badExtFile = path.join(imagesDir, "evil.svg");
    const shellFile = path.join(imagesDir, "run.sh");
    const dbFile = path.join(imagesDir, "prompthub.db");
    fs.writeFileSync(outsideFile, VALID_TINY_PNG_BYTES);
    fs.writeFileSync(validFile, VALID_TINY_PNG_BYTES);
    fs.writeFileSync(badExtFile, "<svg></svg>");
    fs.writeFileSync(shellFile, "#!/bin/sh\necho hi\n");
    fs.writeFileSync(dbFile, "sqlite");

    const blockedInputs: unknown[] = [
      "",
      "   ",
      null,
      undefined,
      42,
      ".",
      "..",
      "../outside/secret.png",
      "local-image://../outside/secret.png",
      "local-image://..%2Foutside%2Fsecret.png",
      "local-image://%2e%2e%2foutside%2fsecret.png",
      "local-image://..%252Foutside%252Fsecret.png",
      outsideFile,
      "/etc/passwd",
      "C:\\Users\\alice\\secret.png",
      "local-image:///etc/passwd.png",
      "sub/ok.png",
      "sub\\ok.png",
      "local-image://sub/ok.png",
      "ok.png\u0000.jpg",
      "local-image://ok%00.png",
      "ok\n.png",
      "evil.svg",
      "run.sh",
      "prompthub.db",
      "ok.png.exe",
      "https://example.com/ok.png",
      "file:///tmp/ok.png",
      "local-image://ok.png?download=1",
      "local-image://ok.png#hash",
      "local-image://%E0%A4%A.png",
    ];

    for (const input of blockedInputs) {
      expect(extractManagedDragImageFileName(input)).toBeNull();
      expect(resolveManagedDragImagePath(input, imagesDir)).toBeNull();
    }
  });

  it("blocks symlinks escaping imagesDir, sibling-prefix escape, non-image symlink targets, directories, and missing files", () => {
    const outsideImage = path.join(outsideDir, "secret.png");
    const siblingImage = path.join(siblingPrefixDir, "leak.png");
    const insideDb = path.join(imagesDir, "prompthub.db");
    const fakeDir = path.join(imagesDir, "folder.png");
    fs.writeFileSync(outsideImage, VALID_TINY_PNG_BYTES);
    fs.writeFileSync(siblingImage, VALID_TINY_PNG_BYTES);
    fs.writeFileSync(insideDb, "sqlite");
    fs.mkdirSync(fakeDir);

    const escapeLink = path.join(imagesDir, "escape.png");
    const siblingLink = path.join(imagesDir, "sibling.png");
    const dbLink = path.join(imagesDir, "alias-db.png");
    fs.symlinkSync(outsideImage, escapeLink);
    fs.symlinkSync(siblingImage, siblingLink);
    fs.symlinkSync(insideDb, dbLink);

    expect(resolveManagedDragImagePath("escape.png", imagesDir)).toBeNull();
    expect(resolveManagedDragImagePath("local-image://escape.png", imagesDir)).toBeNull();
    expect(resolveManagedDragImagePath("sibling.png", imagesDir)).toBeNull();
    expect(resolveManagedDragImagePath("alias-db.png", imagesDir)).toBeNull();
    expect(resolveManagedDragImagePath("folder.png", imagesDir)).toBeNull();
    expect(resolveManagedDragImagePath("missing.png", imagesDir)).toBeNull();
  });

  it("resizes large preview icons proportionally to <= 96px and falls back to non-empty PNG for corrupted images", () => {
    const fallbackImage = createFakeNativeImage({
      tag: "fallback",
      width: 16,
      height: 16,
    });
    const wideImage = createFakeNativeImage({
      tag: "wide",
      width: 400,
      height: 200,
    });
    const tallImage = createFakeNativeImage({
      tag: "tall",
      width: 120,
      height: 360,
    });
    const emptyImage = createFakeNativeImage({
      tag: "corrupt",
      width: 0,
      height: 0,
      empty: true,
    });

    const createFromDataURL = vi.fn(
      () => fallbackImage as unknown as NativeImage,
    );
    const nativeApiWide: DragNativeImageApi = {
      createFromPath: vi.fn(() => wideImage as unknown as NativeImage),
      createFromDataURL,
    };
    const wideResult = createDragPreviewIcon("/tmp/wide.png", nativeApiWide);
    expect(wideImage.resize).toHaveBeenCalledWith({ width: 96 });
    expect((wideResult as unknown as FakeNativeImage).tag).toBe(
      "wide:resized:96x200",
    );

    const nativeApiTall: DragNativeImageApi = {
      createFromPath: vi.fn(() => tallImage as unknown as NativeImage),
      createFromDataURL,
    };
    const tallResult = createDragPreviewIcon("/tmp/tall.png", nativeApiTall);
    expect(tallImage.resize).toHaveBeenCalledWith({ height: 96 });
    expect((tallResult as unknown as FakeNativeImage).tag).toBe(
      "tall:resized:120x96",
    );

    const nativeApiCorrupt: DragNativeImageApi = {
      createFromPath: vi.fn(() => emptyImage as unknown as NativeImage),
      createFromDataURL,
    };
    const corruptResult = createDragPreviewIcon(
      "/tmp/corrupt.png",
      nativeApiCorrupt,
    );
    expect(createFromDataURL).toHaveBeenCalledWith(FALLBACK_DRAG_ICON_DATA_URL);
    expect(corruptResult.isEmpty()).toBe(false);
    expect((corruptResult as unknown as FakeNativeImage).tag).toBe("fallback");
  });

  it("calls sender.startDrag with validated real path and non-empty icon, and silently aborts on invalid targets", () => {
    const validFile = path.join(imagesDir, "render.png");
    fs.writeFileSync(validFile, VALID_TINY_PNG_BYTES);

    const smallIcon = createFakeNativeImage({
      tag: "small",
      width: 64,
      height: 64,
    });
    const fallbackIcon = createFakeNativeImage({
      tag: "fallback",
      width: 16,
      height: 16,
    });
    const nativeImageMock: DragNativeImageApi = {
      createFromPath: vi.fn(() => smallIcon as unknown as NativeImage),
      createFromDataURL: vi.fn(() => fallbackIcon as unknown as NativeImage),
    };
    const startDrag = vi.fn();

    const started = startManagedImageDrag(
      { startDrag },
      "local-image://render.png",
      {
        getImagesDir: () => imagesDir,
        nativeImage: nativeImageMock,
      },
    );
    expect(started).toBe(true);
    expect(startDrag).toHaveBeenCalledTimes(1);
    expect(startDrag).toHaveBeenCalledWith({
      file: validFile,
      icon: smallIcon,
    });
    expect(smallIcon.resize).not.toHaveBeenCalled();

    startDrag.mockClear();
    expect(
      startManagedImageDrag({ startDrag }, "../secret.png", {
        getImagesDir: () => imagesDir,
        nativeImage: nativeImageMock,
      }),
    ).toBe(false);
    expect(
      startManagedImageDrag({ startDrag }, "missing.png", {
        getImagesDir: () => imagesDir,
        nativeImage: nativeImageMock,
      }),
    ).toBe(false);
    expect(startDrag).not.toHaveBeenCalled();

    // startDrag 抛异常时静默收敛，不向外抛出未捕获异常
    const throwingStartDrag = vi.fn(() => {
      throw new Error("OS drag unavailable");
    });
    expect(() =>
      startManagedImageDrag({ startDrag: throwingStartDrag }, "render.png", {
        getImagesDir: () => imagesDir,
        nativeImage: nativeImageMock,
      }),
    ).not.toThrow();
  });
});
