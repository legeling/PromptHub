import { afterEach, describe, expect, it, vi } from "vitest";
import { MEDIA_SAVE_MAX_BYTES } from "@prompthub/shared/constants";
import { exportPromptImage } from "../../../src/renderer/utils/export-prompt-image";

const VALID_WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56,
  0x50, 0x38, 0x20,
]);
const VALID_JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
]);

describe("exportPromptImage renderer helper (GH #195)", () => {
  const originalApi = window.api;
  const originalElectron = window.electron;
  const originalWebFlag = window.__PROMPTHUB_WEB__;
  const originalCreateObjectUrl = URL.createObjectURL;
  const originalRevokeObjectUrl = URL.revokeObjectURL;

  afterEach(() => {
    vi.restoreAllMocks();
    window.api = originalApi;
    window.electron = originalElectron;
    window.__PROMPTHUB_WEB__ = originalWebFlag;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: originalCreateObjectUrl,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: originalRevokeObjectUrl,
    });
  });

  function enableWebFallbackEnvironment(): void {
    window.__PROMPTHUB_WEB__ = true;
    window.api = {
      ...originalApi,
      image: undefined as unknown as Window["api"]["image"],
    };
    window.electron = {
      ...originalElectron,
      exportImage: undefined,
    };
  }

  it("uses window.api.image.export on Desktop Electron, preserves canceled result, and catches bridge rejections", async () => {
    const exportMock = vi
      .fn()
      .mockResolvedValueOnce({
        canceled: false,
        filePath: "/Users/test/Downloads/prompt-01.png",
      })
      .mockResolvedValueOnce({ canceled: true })
      .mockRejectedValueOnce(new Error("IPC bridge disconnected"));
    window.api = {
      ...originalApi,
      image: { export: exportMock },
    };

    const okResult = await exportPromptImage({
      source: "local-image://uuid-1.png",
      suggestedName: "My Prompt 01",
    });
    expect(okResult).toEqual({
      canceled: false,
      filePath: "/Users/test/Downloads/prompt-01.png",
    });
    expect(exportMock).toHaveBeenNthCalledWith(
      1,
      "local-image://uuid-1.png",
      "My Prompt 01",
    );

    const canceledResult = await exportPromptImage({
      source: "uuid-1.png",
    });
    expect(canceledResult).toEqual({ canceled: true });

    const rejectedApiResult = await exportPromptImage({
      source: "uuid-1.png",
    });
    expect(rejectedApiResult).toEqual({
      canceled: false,
      error: "IPC bridge disconnected",
    });

    // Legacy window.electron.exportImage rejection is also caught and converted cleanly.
    window.api = {
      ...originalApi,
      image: undefined as unknown as Window["api"]["image"],
    };
    window.electron = {
      ...originalElectron,
      exportImage: vi.fn().mockRejectedValueOnce(new Error("Electron bridge error")),
    };
    const rejectedElectronResult = await exportPromptImage({
      source: "uuid-1.png",
    });
    expect(rejectedElectronResult).toEqual({
      canceled: false,
      error: "Electron bridge error",
    });
  });

  it("falls back to Web browser blob download with magic-byte extension priority and revokes Object URL", async () => {
    enableWebFallbackEnvironment();

    const webpBlob = new Blob([VALID_WEBP_BYTES], { type: "image/png" });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({
        "content-type": "image/png",
        "content-length": String(VALID_WEBP_BYTES.byteLength),
      }),
      blob: vi.fn().mockResolvedValue(webpBlob),
    });
    vi.stubGlobal("fetch", fetchMock);
    const createObjectUrlMock = vi.fn().mockReturnValue("blob:prompt-export-1");
    const revokeObjectUrlMock = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectUrlMock,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectUrlMock,
    });
    const downloadedNames: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
      function handleClick(this: HTMLAnchorElement) {
        downloadedNames.push(this.download);
      },
    );

    const result = await exportPromptImage({
      source: "local-image://uuid%20img.png",
      suggestedName: "Scene/01:Hero",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/media/images/uuid%20img.png",
    );
    // Magic bytes (WebP) override spoofed/mismatched MIME and URL extension.
    expect(result).toEqual({
      canceled: false,
      filePath: "Scene-01-Hero.webp",
    });
    expect(downloadedNames).toEqual(["Scene-01-Hero.webp"]);
    expect(createObjectUrlMock).toHaveBeenCalledWith(webpBlob);
    expect(revokeObjectUrlMock).toHaveBeenCalledWith("blob:prompt-export-1");

    // Clicking failure must still revoke the Object URL and return structured error.
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementationOnce(
      () => {
        throw new Error("download click blocked");
      },
    );
    const failedResult = await exportPromptImage({
      source: "https://cdn.example.com/pic.png",
      suggestedName: "Pic",
    });
    expect(failedResult).toEqual({
      canceled: false,
      error: "download click blocked",
    });
    expect(revokeObjectUrlMock).toHaveBeenCalledTimes(2);
  });

  it("validates magic bytes and 20 MiB limits for Web data: URLs and remote responses", async () => {
    enableWebFallbackEnvironment();

    const createObjectUrlMock = vi.fn().mockReturnValue("blob:data-export-1");
    const revokeObjectUrlMock = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectUrlMock,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectUrlMock,
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    // Valid JPEG data URL decodes to Blob, downloads with .jpeg, and revokes Object URL.
    const dataResult = await exportPromptImage({
      source: "data:image/jpeg;base64,/9j/4AAQ",
      suggestedName: "Inline Photo",
    });
    expect(dataResult).toEqual({
      canceled: false,
      filePath: "Inline Photo.jpeg",
    });
    expect(createObjectUrlMock).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlMock).toHaveBeenCalledWith("blob:data-export-1");
    expect(clickSpy).toHaveBeenCalledTimes(1);

    createObjectUrlMock.mockClear();
    revokeObjectUrlMock.mockClear();
    clickSpy.mockClear();

    // Spoofed text data URL, invalid Base64 padding, and 21 MiB oversized data URL are rejected without download.
    const oversizedBase64 = "A".repeat(
      Math.ceil(((MEDIA_SAVE_MAX_BYTES + 1024 * 1024) * 4) / 3 / 4) * 4,
    );
    const rejectedDataUrls = [
      "data:image/png;base64,PGh0bWw+bm90LWEtcG5nPC9odG1sPg==",
      "data:image/png;base64,iVBORw0KGgo===",
      "data:image/png;base64,ABC",
      `data:image/png;base64,${oversizedBase64}`,
    ];
    for (const badDataUrl of rejectedDataUrls) {
      const rejected = await exportPromptImage({ source: badDataUrl });
      expect(rejected.canceled).toBe(false);
      expect(typeof rejected.error).toBe("string");
      expect(rejected.error?.length).toBeGreaterThan(0);
    }
    expect(createObjectUrlMock).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();

    // Spoofed image/png response carrying HTML text is rejected by magic bytes check.
    const fakeBlob = new Blob(["<html>spoofed image</html>"], {
      type: "image/png",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/png" }),
        blob: vi.fn().mockResolvedValue(fakeBlob),
      }),
    );
    const spoofedFetchResult = await exportPromptImage({
      source: "https://cdn.example.com/spoofed.png",
    });
    expect(spoofedFetchResult.canceled).toBe(false);
    expect(spoofedFetchResult.error).toMatch(/not a valid supported image/i);
    expect(createObjectUrlMock).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();

    // Oversized Content-Length (21 MiB) is rejected before reading Blob.
    const blobSpy = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "image/jpeg",
          "content-length": String(MEDIA_SAVE_MAX_BYTES + 1024 * 1024),
        }),
        blob: blobSpy,
      }),
    );
    const oversizedHeaderResult = await exportPromptImage({
      source: "https://cdn.example.com/huge.jpg",
    });
    expect(oversizedHeaderResult.canceled).toBe(false);
    expect(oversizedHeaderResult.error).toMatch(/size limit/i);
    expect(blobSpy).not.toHaveBeenCalled();

    // Oversized Blob without Content-Length header is also rejected before download.
    const oversizedBlob = {
      size: MEDIA_SAVE_MAX_BYTES + 1024 * 1024,
      type: "image/jpeg",
      slice: () => new Blob([VALID_JPEG_BYTES]),
    } as unknown as Blob;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/jpeg" }),
        blob: vi.fn().mockResolvedValue(oversizedBlob),
      }),
    );
    const oversizedBlobResult = await exportPromptImage({
      source: "https://cdn.example.com/huge-stream.jpg",
    });
    expect(oversizedBlobResult.canceled).toBe(false);
    expect(oversizedBlobResult.error).toMatch(/size limit/i);
    expect(createObjectUrlMock).not.toHaveBeenCalled();
    expect(clickSpy).not.toHaveBeenCalled();
  });

  it("blocks unsafe schemes and encoded Web managed media route traversals without calling fetch", async () => {
    enableWebFallbackEnvironment();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const blockedSources = [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "../secret.png",
      "local-generation-image://batch/out.png",
      "/api/media/images/%2e%2e/secret.png",
      "/api/media/images/%2e%2e%2fsecret.png",
      "/api/media/images/sub/file.png",
      "/api/media/images/file.png?download=1",
      "/api/media/images/%E0%A4%A",
      "/api/media/images/",
      "local-image://%2e%2e%2fsecret.png",
      "local-image://sub%2fsecret.png",
      "//evil.example.com/api/media/images/pic.png",
      "",
    ];

    for (const unsafe of blockedSources) {
      const rejected = await exportPromptImage({ source: unsafe });
      expect(rejected.canceled).toBe(false);
      expect(typeof rejected.error).toBe("string");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
