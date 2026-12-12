import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();

vi.mock("electron", () => ({
  ipcRenderer: {
    invoke: invokeMock,
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

describe("Agent centralized config backup & legacy artifact preload API", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("routes backup management and legacy artifact channels through fixed IPC names", async () => {
    const [{ agentApi }, { IPC_CHANNELS }] = await Promise.all([
      import("../../../src/preload/api/agent"),
      import("@prompthub/shared/constants/ipc-channels"),
    ]);

    const listRequest = { agentId: "codex" };
    const restoreRequest = { backupId: "codex/1700000000000-a1b2c3d4e5f6" };
    const deleteRequest = {
      backupId: "codex/1700000000000-a1b2c3d4e5f6",
      allowDeleteLatest: false,
    };
    const previewRequest = { projectDirs: ["/tmp/demo-project"] };
    const executeRequest = {
      previewId: "12345678-1234-1234-1234-1234567890ab",
      selectedItemIds: ["a1b2c3d4e5f60718293a4b5c"],
      dryRun: true,
    };

    await agentApi.listConfigBackups(listRequest);
    await agentApi.restoreConfigBackup(restoreRequest);
    await agentApi.deleteConfigBackup(deleteRequest);
    await agentApi.previewLegacyArtifacts(previewRequest);
    await agentApi.executeLegacyArtifacts(executeRequest);

    expect(invokeMock).toHaveBeenNthCalledWith(
      1,
      IPC_CHANNELS.AGENT_CONFIG_BACKUPS_LIST,
      listRequest,
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      2,
      IPC_CHANNELS.AGENT_CONFIG_BACKUP_RESTORE,
      restoreRequest,
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      3,
      IPC_CHANNELS.AGENT_CONFIG_BACKUP_DELETE,
      deleteRequest,
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      4,
      IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_PREVIEW,
      previewRequest,
    );
    expect(invokeMock).toHaveBeenNthCalledWith(
      5,
      IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_EXECUTE,
      executeRequest,
    );
  });
});
