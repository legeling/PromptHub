import { afterEach, describe, expect, it, vi } from "vitest";
import { exportPromptImage } from "../../../src/renderer/utils/export-prompt-image";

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

  it("uses window.api.image.export on Desktop Electron and preserves canceled result", async () => {
    const exportMock = vi
      .fn()
      .mockResolvedValueOnce({
        canceled: false,
        filePath: "/Users/test/Downloads/prompt-01.png",
      })
      .mockResolvedValueOnce({ canceled: true });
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
  });

  it("falls back to Web browser blob download, preserves extension, and always revokes Object URL", async () => {
    window.__PROMPTHUB_WEB__ = true;
    window.api = {
      ...originalApi,
      image: undefined as unknown as Window["api"]["image"],
    };
    window.electron = {
      ...originalElectron,
      exportImage: undefined,
    };

    const blob = new Blob(["png-bytes"], { type: "image/webp" });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      blob: vi.fn().mockResolvedValue(blob),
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
      source: "local-image://uuid%20img.webp",
      suggestedName: "Scene/01:Hero",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/media/images/uuid%20img.webp",
    );
    expect(result).toEqual({
      canceled: false,
      filePath: "Scene-01-Hero.webp",
    });
    expect(downloadedNames).toEqual(["Scene-01-Hero.webp"]);
    expect(createObjectUrlMock).toHaveBeenCalledWith(blob);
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

  it("downloads data:image/* URLs directly on Web and blocks unsafe sources", async () => {
    window.__PROMPTHUB_WEB__ = true;
    window.api = {
      ...originalApi,
      image: undefined as unknown as Window["api"]["image"],
    };
    window.electron = {
      ...originalElectron,
      exportImage: undefined,
    };

    const createObjectUrlMock = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectUrlMock,
    });
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    const dataResult = await exportPromptImage({
      source: "data:image/jpeg;base64,/9j/4AAQ",
      suggestedName: "Inline Photo",
    });
    expect(dataResult).toEqual({
      canceled: false,
      filePath: "Inline Photo.jpg",
    });
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(createObjectUrlMock).not.toHaveBeenCalled();

    for (const unsafe of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "../secret.png",
      "local-generation-image://batch/out.png",
      "",
    ]) {
      const rejected = await exportPromptImage({ source: unsafe });
      expect(rejected.canceled).toBe(false);
      expect(typeof rejected.error).toBe("string");
    }
  });
});
