import { beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type { CommunityShareDeepLinkEvent } from "@prompthub/shared/types";

const invokeMock = vi.fn();
const onListeners = new Map<string, (...args: unknown[]) => void>();

vi.mock("electron", () => ({
  ipcRenderer: {
    invoke: invokeMock,
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      onListeners.set(channel, listener);
    }),
    removeListener: vi.fn(),
  },
}));

describe("communityShare preload API", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("exposes all 9 contract methods plus buffered onShareDeepLink subscription", async () => {
    const { communityShareApi } = await import(
      "../../../src/preload/api/community-share"
    );

    await communityShareApi.listLocalRecords();
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_LIST_LOCAL_RECORDS,
    );

    await communityShareApi.prepareShare({ kind: "prompt", assetId: "p1" });
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_PREPARE,
      { kind: "prompt", assetId: "p1" },
    );

    await communityShareApi.publishShare({
      kind: "prompt",
      assetId: "p1",
      license: "MIT",
      visibility: "public",
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_PUBLISH,
      {
        kind: "prompt",
        assetId: "p1",
        license: "MIT",
        visibility: "public",
      },
    );

    await communityShareApi.updateShare({ shareId: "ab23cd45ef67" });
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_UPDATE,
      { shareId: "ab23cd45ef67" },
    );

    await communityShareApi.unpublishShare("ab23cd45ef67");
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_UNPUBLISH,
      "ab23cd45ef67",
    );

    await communityShareApi.inspectPackageForShare({
      kind: "skill",
      assetId: "s1",
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_INSPECT_PACKAGE,
      { kind: "skill", assetId: "s1" },
    );

    await communityShareApi.exportSubmissionBundle({
      kind: "plugin",
      assetId: "pl1",
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_EXPORT_SUBMISSION_BUNDLE,
      { kind: "plugin", assetId: "pl1" },
    );

    await communityShareApi.fetchSharePreview("mcp", "ab23cd45ef67");
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_FETCH_PREVIEW,
      "mcp",
      "ab23cd45ef67",
    );

    await communityShareApi.importShare({
      kind: "mcp",
      shareId: "ab23cd45ef67",
      mode: "create",
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_IMPORT,
      { kind: "mcp", shareId: "ab23cd45ef67", mode: "create" },
    );

    await communityShareApi.publishPackageShare({
      kind: "skill",
      assetId: "s1",
      sourceMode: "zip",
      license: "MIT",
      visibility: "public",
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_PUBLISH_PACKAGE,
      {
        kind: "skill",
        assetId: "s1",
        sourceMode: "zip",
        license: "MIT",
        visibility: "public",
      },
    );

    await communityShareApi.updatePackageShare({
      shareId: "ab23cd45ef67",
      title: "Updated Skill",
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_UPDATE_PACKAGE,
      { shareId: "ab23cd45ef67", title: "Updated Skill" },
    );

    await communityShareApi.fetchPackageShareDetail("plugin", "ab23cd45ef67");
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_FETCH_PACKAGE_DETAIL,
      "plugin",
      "ab23cd45ef67",
    );

    await communityShareApi.installCommunityPackage({
      kind: "plugin",
      shareId: "ab23cd45ef67",
      confirmedRisk: true,
      mode: "create",
    });
    expect(invokeMock).toHaveBeenLastCalledWith(
      IPC_CHANNELS.COMMUNITY_SHARE_INSTALL_PACKAGE,
      {
        kind: "plugin",
        shareId: "ab23cd45ef67",
        confirmedRisk: true,
        mode: "create",
      },
    );

    // Buffered cold-start deep link delivery
    const ipcListener = onListeners.get(IPC_CHANNELS.COMMUNITY_SHARE_DEEP_LINK);
    expect(ipcListener).toBeDefined();
    const coldEvent: CommunityShareDeepLinkEvent = {
      type: "share:open",
      kind: "prompt",
      shareId: "ab23cd45ef67",
      rawUrl: "prompthub://share/prompt/ab23cd45ef67",
    };
    ipcListener!({}, coldEvent);

    const received: CommunityShareDeepLinkEvent[] = [];
    const unsubscribe = communityShareApi.onShareDeepLink((event) => {
      received.push(event);
    });
    expect(received).toEqual([coldEvent]);
    unsubscribe();
  });
});
