import { describe, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";

const invokeMock = vi.fn();

vi.mock("electron", () => ({
  ipcRenderer: {
    invoke: invokeMock,
  },
}));

describe("image preload API (GH #195)", () => {
  it("invokes image:export with source and optional suggestedName", async () => {
    invokeMock.mockResolvedValueOnce({
      canceled: false,
      filePath: "/tmp/out.png",
    });
    const { imageApi } = await import("../../../src/preload/api/image");
    const result = await imageApi.export("local-image://a.png", "Prompt 01");
    expect(invokeMock).toHaveBeenCalledWith(
      IPC_CHANNELS.IMAGE_EXPORT,
      "local-image://a.png",
      "Prompt 01",
    );
    expect(result).toEqual({ canceled: false, filePath: "/tmp/out.png" });
  });
});
