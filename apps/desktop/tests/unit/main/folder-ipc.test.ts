/**
 * @vitest-environment node
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "@prompthub/shared/constants";
import type { Folder } from "@prompthub/shared/types";
import Database from "../../../src/main/database/sqlite";
import { FolderDB } from "../../../src/main/database/folder";
import { SCHEMA } from "../../../src/main/database/schema";

type IpcHandler = (...args: unknown[]) => Promise<unknown>;

const ipcHandlers = new Map<string, IpcHandler>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      ipcHandlers.set(channel, handler);
    }),
  },
}));

import { registerFolderIPC } from "../../../src/main/ipc/folder.ipc";

describe("folder IPC hideInAll validation", () => {
  let rawDb: Database.Database;
  let folderDb: FolderDB;

  beforeEach(() => {
    ipcHandlers.clear();
    rawDb = new Database(":memory:");
    rawDb.exec(SCHEMA);
    folderDb = new FolderDB(rawDb);
    registerFolderIPC(folderDb);
  });

  afterEach(() => {
    rawDb.close();
  });

  it("rejects non-boolean hideInAll payloads on create, update, and insertDirect without altering SQLite", async () => {
    const createHandler = ipcHandlers.get(IPC_CHANNELS.FOLDER_CREATE)!;
    const updateHandler = ipcHandlers.get(IPC_CHANNELS.FOLDER_UPDATE)!;
    const insertDirectHandler = ipcHandlers.get(
      IPC_CHANNELS.FOLDER_INSERT_DIRECT,
    )!;

    const created = (await createHandler(null, {
      name: "ProtectedHidden",
      hideInAll: true,
    })) as Folder;
    expect(created.hideInAll).toBe(true);

    const invalidValues: unknown[] = ["false", 1, null];
    for (const invalidValue of invalidValues) {
      await expect(
        createHandler(null, {
          name: "BadCreate",
          hideInAll: invalidValue,
        }),
      ).rejects.toThrow("Invalid hideInAll: expected boolean");

      await expect(
        updateHandler(null, created.id, {
          hideInAll: invalidValue,
        }),
      ).rejects.toThrow("Invalid hideInAll: expected boolean");

      await expect(
        insertDirectHandler(null, {
          ...created,
          name: "BadDirect",
          hideInAll: invalidValue,
        }),
      ).rejects.toThrow("Invalid hideInAll: expected boolean");
    }

    const stored = folderDb.getById(created.id);
    expect(stored?.name).toBe("ProtectedHidden");
    expect(stored?.hideInAll).toBe(true);
  });
});
