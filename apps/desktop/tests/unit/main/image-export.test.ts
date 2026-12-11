/**
 * @vitest-environment node
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import {
  detectImageBufferExtension,
  exportImageWithDialog,
  resolveImageExportPayload,
} from "../../../src/main/services/image-export";

const VALID_PNG_BYTES = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const VALID_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff,
  0xd9,
]);
const VALID_WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from("VP8 ", "ascii"),
  Buffer.from([0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
]);
const VALID_GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00\x00\xff\x00;", "binary");

const tempRoots: string[] = [];

function createSandboxDirs(): {
  root: string;
  imagesDir: string;
  generatedDir: string;
  outsideDir: string;
  exportDir: string;
} {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "ph-image-export-")),
  );
  tempRoots.push(root);
  const imagesDir = path.join(root, "images");
  const generatedDir = path.join(root, "generations");
  const outsideDir = path.join(root, "outside");
  const exportDir = path.join(root, "exports");
  for (const dir of [imagesDir, generatedDir, outsideDir, exportDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return { root, imagesDir, generatedDir, outsideDir, exportDir };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("main image-export service (GH #195)", () => {
  it("exports local uploaded, encoded local-image://, generation, data URL, and remote images losslessly byte-for-byte", async () => {
    const dirs = createSandboxDirs();

    // 1. Local uploaded image via bare filename (PNG)
    const bareFile = path.join(dirs.imagesDir, "uuid-asset-01.png");
    await fsp.writeFile(bareFile, VALID_PNG_BYTES);
    const bareDest = path.join(dirs.exportDir, "bare-out.png");
    const showSaveDialog = vi.fn(async (_owner, options) => {
      return { canceled: false, filePath: bareDest, capturedOptions: options };
    });

    const bareResult = await exportImageWithDialog(
      undefined,
      "uuid-asset-01.png",
      'My/Bad:Prompt*?Name"<>| 01.jpg',
      {
        getImagesDir: () => dirs.imagesDir,
        getGeneratedImagesDir: () => dirs.generatedDir,
        getDefaultExportDir: () => dirs.exportDir,
        showSaveDialog,
      },
    );
    expect(bareResult).toEqual({ canceled: false, filePath: bareDest });
    expect(Buffer.compare(await fsp.readFile(bareDest), VALID_PNG_BYTES)).toBe(0);
    // Default path must sanitize illegal chars and enforce real PNG extension from magic bytes.
    const firstDialogOptions = showSaveDialog.mock.calls[0]?.[1];
    expect(path.basename(firstDialogOptions?.defaultPath ?? "")).toBe(
      "My-Bad-Prompt-Name- 01.png",
    );
    expect(
      fs
        .readdirSync(dirs.exportDir)
        .filter((entry) => entry.includes(".prompthub-export-")),
    ).toEqual([]);

    // 2. Encoded local-image:// JPEG preserving .jpeg extension
    const encodedFile = path.join(dirs.imagesDir, "hero cover 02.jpeg");
    await fsp.writeFile(encodedFile, VALID_JPEG_BYTES);
    const jpegDest = path.join(dirs.exportDir, "hero-out.jpeg");
    const jpegResult = await exportImageWithDialog(
      undefined,
      "local-image://hero%20cover%2002.jpeg",
      undefined,
      {
        getImagesDir: () => dirs.imagesDir,
        getGeneratedImagesDir: () => dirs.generatedDir,
        getDefaultExportDir: () => dirs.exportDir,
        showSaveDialog: vi.fn(async (_owner, options) => {
          expect(path.basename(options.defaultPath ?? "")).toBe(
            "hero cover 02.jpeg",
          );
          return { canceled: false, filePath: jpegDest };
        }),
      },
    );
    expect(jpegResult).toEqual({ canceled: false, filePath: jpegDest });
    expect(Buffer.compare(await fsp.readFile(jpegDest), VALID_JPEG_BYTES)).toBe(0);

    // 3. Local generation image (local-generation-image://batch-1/output.webp)
    const batchDir = path.join(dirs.generatedDir, "batch-1");
    fs.mkdirSync(batchDir, { recursive: true });
    await fsp.writeFile(path.join(batchDir, "output.webp"), VALID_WEBP_BYTES);
    const webpDest = path.join(dirs.exportDir, "gen-out.webp");
    const genResult = await exportImageWithDialog(
      undefined,
      "local-generation-image://batch-1/output.webp",
      "Studio Render",
      {
        getImagesDir: () => dirs.imagesDir,
        getGeneratedImagesDir: () => dirs.generatedDir,
        getDefaultExportDir: () => dirs.exportDir,
        showSaveDialog: vi.fn(async (_owner, options) => {
          expect(path.basename(options.defaultPath ?? "")).toBe(
            "Studio Render.webp",
          );
          return { canceled: false, filePath: webpDest };
        }),
      },
    );
    expect(genResult).toEqual({ canceled: false, filePath: webpDest });
    expect(Buffer.compare(await fsp.readFile(webpDest), VALID_WEBP_BYTES)).toBe(0);

    // 4. Data URL image (GIF)
    const gifDataUrl = `data:image/gif;base64,${VALID_GIF_BYTES.toString("base64")}`;
    const gifDest = path.join(dirs.exportDir, "anim.gif");
    const dataResult = await exportImageWithDialog(
      undefined,
      gifDataUrl,
      "Sticker",
      {
        getImagesDir: () => dirs.imagesDir,
        getGeneratedImagesDir: () => dirs.generatedDir,
        getDefaultExportDir: () => dirs.exportDir,
        showSaveDialog: vi.fn(async () => ({
          canceled: false,
          filePath: gifDest,
        })),
      },
    );
    expect(dataResult).toEqual({ canceled: false, filePath: gifDest });
    expect(Buffer.compare(await fsp.readFile(gifDest), VALID_GIF_BYTES)).toBe(0);

    // 5. Remote HTTPS image via SSRF-protected downloader
    const remoteDest = path.join(dirs.exportDir, "remote.webp");
    const remoteResult = await exportImageWithDialog(
      undefined,
      "https://cdn.example.com/assets/poster.webp",
      "Poster",
      {
        getImagesDir: () => dirs.imagesDir,
        getGeneratedImagesDir: () => dirs.generatedDir,
        getDefaultExportDir: () => dirs.exportDir,
        downloadRemoteImage: vi.fn(async () => ({
          buffer: VALID_WEBP_BYTES,
          finalUrl: "https://cdn.example.com/assets/poster.webp",
          contentType: "image/webp",
        })),
        showSaveDialog: vi.fn(async () => ({
          canceled: false,
          filePath: remoteDest,
        })),
      },
    );
    expect(remoteResult).toEqual({ canceled: false, filePath: remoteDest });
    expect(
      Buffer.compare(await fsp.readFile(remoteDest), VALID_WEBP_BYTES),
    ).toBe(0);
  });

  it("returns { canceled: true } without writing when the user cancels the save dialog", async () => {
    const dirs = createSandboxDirs();
    await fsp.writeFile(path.join(dirs.imagesDir, "keep.png"), VALID_PNG_BYTES);
    const mockEvent = { sender: {} } as unknown as IpcMainInvokeEvent;
    const ownerSpy = vi.fn(() => undefined);

    const result = await exportImageWithDialog(mockEvent, "keep.png", "Keep", {
      getImagesDir: () => dirs.imagesDir,
      getGeneratedImagesDir: () => dirs.generatedDir,
      getDefaultExportDir: () => dirs.exportDir,
      getOwnerWindow: ownerSpy,
      showSaveDialog: vi.fn(async () => ({
        canceled: true,
        filePath: undefined,
      })),
    });

    expect(result).toEqual({ canceled: true });
    expect(ownerSpy).toHaveBeenCalledWith(mockEvent);
    expect(fs.readdirSync(dirs.exportDir)).toEqual([]);
  });

  it("blocks path traversal, symlinks outside media dir, file:// URLs, private-network SSRF, and non-image payloads before opening save dialog", async () => {
    const dirs = createSandboxDirs();
    const outsideSecretPng = path.join(dirs.outsideDir, "secret.png");
    await fsp.writeFile(outsideSecretPng, VALID_PNG_BYTES);

    // Direct symlink inside imagesDir pointing outside
    const symlinkInsideImages = path.join(dirs.imagesDir, "escape-link.png");
    fs.symlinkSync(outsideSecretPng, symlinkInsideImages);

    // Parent directory symlink inside generatedDir pointing outside
    const symlinkSubdir = path.join(dirs.generatedDir, "linked-batch");
    fs.symlinkSync(dirs.outsideDir, symlinkSubdir);

    // Non-image text disguised as .png inside imagesDir
    await fsp.writeFile(
      path.join(dirs.imagesDir, "spoofed.png"),
      "<html>not an image</html>",
      "utf8",
    );

    const showSaveDialog = vi.fn(async () => ({
      canceled: false,
      filePath: path.join(dirs.exportDir, "should-not-write.png"),
    }));

    const blockedSources = [
      "../outside/secret.png",
      "local-image://../outside/secret.png",
      "local-image://safe/%2e%2e/outside/secret.png",
      "local-generation-image://../outside/secret.png",
      "escape-link.png",
      "local-image://escape-link.png",
      "local-generation-image://linked-batch/secret.png",
      `file://${outsideSecretPng}`,
      outsideSecretPng,
      "C:\\Windows\\System32\\secret.png",
      "javascript:alert(1)",
      "spoofed.png",
      "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      "data:image/png;base64,bm90LWEtcG5n",
      "data:image/png;base64,iVBORw0KGgo===",
      "data:image/png;base64,AAAA==",
      "data:image/png;base64,ABC",
      "data:image/png;base64,iVBORw0K=AAA",
      "http://127.0.0.1:8080/internal.png",
      "http://169.254.169.254/latest/meta-data",
      "http://localhost/secret.png",
      "valid.png\r\n",
      "",
    ];

    for (const source of blockedSources) {
      const result = await exportImageWithDialog(undefined, source, "Bad", {
        getImagesDir: () => dirs.imagesDir,
        getGeneratedImagesDir: () => dirs.generatedDir,
        getDefaultExportDir: () => dirs.exportDir,
        showSaveDialog,
      });
      expect(result.canceled).toBe(false);
      expect(typeof result.error).toBe("string");
      expect(result.error?.length).toBeGreaterThan(0);
    }

    expect(showSaveDialog).not.toHaveBeenCalled();
    expect(fs.readdirSync(dirs.exportDir)).toEqual([]);

    // Remote endpoint returning non-image bytes even with image/png header is rejected.
    await expect(
      resolveImageExportPayload("https://cdn.example.com/fake.png", {
        downloadRemoteImage: vi.fn(async () => ({
          buffer: Buffer.from("plain text masquerading as png", "utf8"),
          finalUrl: "https://cdn.example.com/fake.png",
          contentType: "image/png",
        })),
      }),
    ).rejects.toThrow(/not a valid supported image/i);

    // Refuses to overwrite a symlink destination chosen in the save dialog.
    await fsp.writeFile(path.join(dirs.imagesDir, "real.png"), VALID_PNG_BYTES);
    const destSymlink = path.join(dirs.exportDir, "symlink-target.png");
    const protectedTarget = path.join(dirs.outsideDir, "protected.txt");
    await fsp.writeFile(protectedTarget, "keep-me", "utf8");
    fs.symlinkSync(protectedTarget, destSymlink);

    const symlinkDestResult = await exportImageWithDialog(
      undefined,
      "real.png",
      "Real",
      {
        getImagesDir: () => dirs.imagesDir,
        getGeneratedImagesDir: () => dirs.generatedDir,
        getDefaultExportDir: () => dirs.exportDir,
        showSaveDialog: vi.fn(async () => ({
          canceled: false,
          filePath: destSymlink,
        })),
      },
    );
    expect(symlinkDestResult.canceled).toBe(false);
    expect(symlinkDestResult.error).toMatch(/symlink/i);
    expect(await fsp.readFile(protectedTarget, "utf8")).toBe("keep-me");
    expect(detectImageBufferExtension(Buffer.from("not-img"))).toBeNull();
  });

  it("preserves existing 0600 regular file permissions on overwrite and sanitizes filesystem write errors", async () => {
    const dirs = createSandboxDirs();
    await fsp.writeFile(path.join(dirs.imagesDir, "source.png"), VALID_PNG_BYTES);

    // 1. Overwriting an existing regular file with 0600 permissions preserves 0600 mode.
    if (process.platform !== "win32") {
      const restrictedDest = path.join(dirs.exportDir, "private-existing.png");
      await fsp.writeFile(restrictedDest, Buffer.from("old-content"), {
        mode: 0o600,
      });
      await fsp.chmod(restrictedDest, 0o600);

      const overwriteResult = await exportImageWithDialog(
        undefined,
        "source.png",
        "Private",
        {
          getImagesDir: () => dirs.imagesDir,
          getGeneratedImagesDir: () => dirs.generatedDir,
          getDefaultExportDir: () => dirs.exportDir,
          showSaveDialog: vi.fn(async () => ({
            canceled: false,
            filePath: restrictedDest,
          })),
        },
      );
      expect(overwriteResult).toEqual({
        canceled: false,
        filePath: restrictedDest,
      });
      expect(
        Buffer.compare(await fsp.readFile(restrictedDest), VALID_PNG_BYTES),
      ).toBe(0);
      const updatedStat = await fsp.stat(restrictedDest);
      expect(updatedStat.mode & 0o777).toBe(0o600);
    }

    // 2. Missing destination directory error is sanitized without leaking absolute paths or .tmp names.
    const missingParentDest = path.join(
      dirs.exportDir,
      "missing-parent-dir",
      "out.png",
    );
    const missingDirResult = await exportImageWithDialog(
      undefined,
      "source.png",
      "MissingDir",
      {
        getImagesDir: () => dirs.imagesDir,
        getGeneratedImagesDir: () => dirs.generatedDir,
        getDefaultExportDir: () => dirs.exportDir,
        showSaveDialog: vi.fn(async () => ({
          canceled: false,
          filePath: missingParentDest,
        })),
      },
    );
    expect(missingDirResult.canceled).toBe(false);
    expect(missingDirResult.error).toBe("Destination directory is unavailable");
    expect(missingDirResult.error).not.toContain(dirs.root);
    expect(missingDirResult.error).not.toContain("missing-parent-dir");
    expect(missingDirResult.error).not.toContain(".tmp");
    expect(missingDirResult.error).not.toContain(".prompthub-export-");

    // 3. Read-only directory write failure (EACCES) also omits host paths and temporary filenames.
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      const readOnlyDir = path.join(dirs.exportDir, "readonly-dir");
      await fsp.mkdir(readOnlyDir, { recursive: true });
      await fsp.chmod(readOnlyDir, 0o555);
      try {
        const readOnlyDest = path.join(readOnlyDir, "blocked.png");
        const eaccesResult = await exportImageWithDialog(
          undefined,
          "source.png",
          "Blocked",
          {
            getImagesDir: () => dirs.imagesDir,
            getGeneratedImagesDir: () => dirs.generatedDir,
            getDefaultExportDir: () => dirs.exportDir,
            showSaveDialog: vi.fn(async () => ({
              canceled: false,
              filePath: readOnlyDest,
            })),
          },
        );
        expect(eaccesResult.canceled).toBe(false);
        expect(eaccesResult.error).toBe("Permission denied while saving image");
        expect(eaccesResult.error).not.toContain(dirs.root);
        expect(eaccesResult.error).not.toContain("readonly-dir");
        expect(eaccesResult.error).not.toContain(".tmp");
      } finally {
        await fsp.chmod(readOnlyDir, 0o755);
      }
    }
  });
});
