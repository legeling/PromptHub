/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, initDatabase, PromptDB } from "@prompthub/db";
import { configureRuntimePaths, resetRuntimePaths } from "@prompthub/core";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  MarketMirrorPreferences,
  MarketUpstreamListResponse,
  PromptStoreEntryDetail,
  PromptStoreInstallResult,
  PromptStoreListResponse,
} from "@prompthub/shared/types";

type IpcHandlerFn = (
  event: unknown,
  ...args: unknown[]
) => Promise<unknown>;

const ipcMocks = vi.hoisted(() => {
  const handlers = new Map<string, IpcHandlerFn>();
  return {
    handlers,
    handle: vi.fn((channel: string, listener: IpcHandlerFn) => {
      handlers.set(channel, listener);
    }),
  };
});

vi.mock("electron", () => ({
  ipcMain: {
    handle: ipcMocks.handle,
  },
}));

import { registerPromptStoreIPC } from "../../../src/main/ipc/prompt-store.ipc";

describe("prompt-store IPC handlers", () => {
  let tempRoot: string;

  beforeEach(() => {
    ipcMocks.handlers.clear();
    ipcMocks.handle.mockClear();

    tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "prompthub-prompt-store-ipc-"),
    );
    configureRuntimePaths({
      userDataPath: tempRoot,
    });

    const db = initDatabase(path.join(tempRoot, "prompthub.db"));
    const promptDb = new PromptDB(db);
    registerPromptStoreIPC(promptDb);
  });

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("registers all 7 prompt store and market IPC channels and serves offline L0 list/detail/install", async () => {
    const listHandler = ipcMocks.handlers.get(IPC_CHANNELS.PROMPT_STORE_LIST);
    const detailHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.PROMPT_STORE_GET_DETAIL,
    );
    const installHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.PROMPT_STORE_INSTALL,
    );
    const installedIdsHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.PROMPT_STORE_LIST_INSTALLED_IDS,
    );
    const getPrefsHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.MARKET_PREFERENCES_GET,
    );
    const setPrefsHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.MARKET_PREFERENCES_SET,
    );
    const upstreamHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.MARKET_UPSTREAM_LIST,
    );

    expect(listHandler).toBeDefined();
    expect(detailHandler).toBeDefined();
    expect(installHandler).toBeDefined();
    expect(installedIdsHandler).toBeDefined();
    expect(getPrefsHandler).toBeDefined();
    expect(setPrefsHandler).toBeDefined();
    expect(upstreamHandler).toBeDefined();

    const listResult = (await listHandler?.(null, {
      promptType: "video",
    })) as PromptStoreListResponse;
    expect(listResult.items.length).toBe(8);
    expect(listResult.status.sourceLayer).toBe("l0");

    const detail = (await detailHandler?.(
      null,
      "fpv-drone-coastal-cliff",
    )) as PromptStoreEntryDetail | null;
    expect(detail?.id).toBe("fpv-drone-coastal-cliff");
    expect(detail?.cameraMotion).toBeDefined();

    const firstInstall = (await installHandler?.(null, {
      id: "fpv-drone-coastal-cliff",
      locale: "zh",
    })) as PromptStoreInstallResult;
    expect(firstInstall.alreadyInstalled).toBe(false);
    expect(firstInstall.copiedImages.length).toBeGreaterThanOrEqual(1);

    const repeatInstall = (await installHandler?.(null, {
      id: "fpv-drone-coastal-cliff",
    })) as PromptStoreInstallResult;
    expect(repeatInstall.alreadyInstalled).toBe(true);
    expect(repeatInstall.prompt.id).toBe(firstInstall.prompt.id);

    const installedIds = (await installedIdsHandler?.(null)) as string[];
    expect(installedIds).toEqual(["fpv-drone-coastal-cliff"]);

    const prefs = (await setPrefsHandler?.(null, {
      mirrorMode: "official",
    })) as MarketMirrorPreferences;
    expect(prefs.mirrorMode).toBe("official");

    const readBackPrefs = (await getPrefsHandler?.(
      null,
    )) as MarketMirrorPreferences;
    expect(readBackPrefs.mirrorMode).toBe("official");

    const upstream = (await upstreamHandler?.(null, {
      domain: "all",
    })) as MarketUpstreamListResponse;
    expect(upstream.items).toEqual([]);
    expect(upstream.status.sourceLayer).toBe("l0");
  });

  it("rejects malformed IPC inputs with descriptive errors", async () => {
    const listHandler = ipcMocks.handlers.get(IPC_CHANNELS.PROMPT_STORE_LIST);
    const detailHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.PROMPT_STORE_GET_DETAIL,
    );
    const installHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.PROMPT_STORE_INSTALL,
    );

    await expect(
      listHandler?.(null, { promptType: "audio" }),
    ).rejects.toThrow(/Invalid promptType/i);
    await expect(detailHandler?.(null, "")).rejects.toThrow(
      /non-empty string/i,
    );
    await expect(
      installHandler?.(null, { id: "code-review-architect", locale: "fr" }),
    ).rejects.toThrow(/Invalid locale/i);
  });
});
