/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, initDatabase, PromptDB } from "@prompthub/db";
import {
  computeSha256Hex,
  configureRuntimePaths,
  createPromptStoreService,
  resetRuntimePaths,
} from "@prompthub/core";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import {
  MARKET_DEFAULTS,
  type MarketMirrorPreferences,
  type MarketUpstreamListResponse,
  type PromptStoreEntryDetail,
  type PromptStoreIndexDocument,
  type PromptStoreInstallResult,
  type PromptStoreListResponse,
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
    fetchWithNetworkProxy: vi.fn(),
  };
});

vi.mock("electron", () => ({
  ipcMain: {
    handle: ipcMocks.handle,
  },
}));

vi.mock("../../../src/main/services/network-proxy", () => ({
  fetchWithNetworkProxy: ipcMocks.fetchWithNetworkProxy,
}));

import { registerPromptStoreIPC } from "../../../src/main/ipc/prompt-store.ipc";

const MINIMAL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const MINIMAL_PNG_DATA_URI = `data:image/png;base64,${MINIMAL_PNG_BASE64}`;
const MINIMAL_PNG_SHA256 = computeSha256Hex(
  Buffer.from(MINIMAL_PNG_BASE64, "base64"),
);

/**
 * 构造用于 Desktop IPC 单元测试的最小测试夹具索引。
 *
 * @returns 仅用于单测的 1 条视频 Prompt 夹具索引
 */
function buildIpcTestFixtureIndex(): PromptStoreIndexDocument {
  return {
    schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
    generatedAt: "2026-04-01T00:00:00.000Z",
    version: "1.0.0-ipc-fixture",
    items: [
      {
        schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
        id: "ipc-fixture-video",
        version: "1.0.0",
        promptType: "video",
        title: {
          zh: "IPC 测试视频模板",
          en: "IPC Fixture Video",
        },
        description: {
          zh: "测试 IPC 详情与收藏流程",
          en: "Test IPC detail and install flow",
        },
        tags: ["video", "test"],
        variableCount: 0,
        recommendedModels: ["Veo 3"],
        aspectRatio: "16:9",
        cameraMotion: "Slow pan",
        durationSec: 5,
        coverUrl: MINIMAL_PNG_DATA_URI,
        coverSha256: MINIMAL_PNG_SHA256,
        author: {
          name: "IPC Test",
        },
        license: "CC-BY-4.0",
        trust: "curated",
        systemPrompt: {
          zh: "",
          en: "",
        },
        userPrompt: {
          zh: "测试视频提示词",
          en: "Fixture video prompt",
        },
        variables: [],
        media: {
          cover: "prompts/ipc-fixture-video/media/cover.png",
          coverSha256: MINIMAL_PNG_SHA256,
          coverDataUri: MINIMAL_PNG_DATA_URI,
          examples: [],
        },
        safetyWarnings: [],
      },
    ],
  };
}

describe("prompt-store IPC handlers", () => {
  let tempRoot: string;
  let promptDb: PromptDB;

  beforeEach(() => {
    ipcMocks.handlers.clear();
    ipcMocks.handle.mockClear();
    ipcMocks.fetchWithNetworkProxy.mockReset();

    tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "prompthub-prompt-store-ipc-"),
    );
    configureRuntimePaths({
      userDataPath: tempRoot,
    });

    const db = initDatabase(path.join(tempRoot, "prompthub.db"));
    promptDb = new PromptDB(db);
  });

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("exposes default online edge endpoint in production preferences and falls back to empty L0 when edge is disabled", async () => {
    const prevEnv = process.env.PROMPTHUB_MARKET_EDGE_URL;
    delete process.env.PROMPTHUB_MARKET_EDGE_URL;
    try {
      registerPromptStoreIPC(promptDb);
      const getPrefsHandler = ipcMocks.handlers.get(
        IPC_CHANNELS.MARKET_PREFERENCES_GET,
      );
      const defaultPrefs = (await getPrefsHandler?.(
        null,
      )) as MarketMirrorPreferences;
      expect(defaultPrefs.edgeBaseUrl).toBe(
        MARKET_DEFAULTS.DEFAULT_EDGE_BASE_URL,
      );

      process.env.PROMPTHUB_MARKET_EDGE_URL = "";
      const listHandler = ipcMocks.handlers.get(IPC_CHANNELS.PROMPT_STORE_LIST);
      const listResult = (await listHandler?.(
        null,
        {},
      )) as PromptStoreListResponse;
      expect(listResult.items).toEqual([]);
      expect(listResult.status.sourceLayer).toBe("l0");
    } finally {
      if (prevEnv === undefined) {
        delete process.env.PROMPTHUB_MARKET_EDGE_URL;
      } else {
        process.env.PROMPTHUB_MARKET_EDGE_URL = prevEnv;
      }
    }
  });

  it("registers all 7 prompt store and market IPC channels and serves list/detail/install with test fixtures", async () => {
    const fixtureService = createPromptStoreService({
      promptDb,
      defaultEdgeBaseUrl: "",
      builtInIndex: buildIpcTestFixtureIndex(),
    });
    registerPromptStoreIPC(promptDb, fixtureService);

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
    expect(listResult.items).toHaveLength(1);
    expect(listResult.status.sourceLayer).toBe("l0");

    const detail = (await detailHandler?.(
      null,
      "ipc-fixture-video",
    )) as PromptStoreEntryDetail | null;
    expect(detail?.id).toBe("ipc-fixture-video");
    expect(detail?.cameraMotion).toBe("Slow pan");

    const firstInstall = (await installHandler?.(null, {
      id: "ipc-fixture-video",
      locale: "zh",
    })) as PromptStoreInstallResult;
    expect(firstInstall.alreadyInstalled).toBe(false);
    expect(firstInstall.copiedImages).toEqual([
      "store-ipc-fixture-video-cover.png",
    ]);

    const repeatInstall = (await installHandler?.(null, {
      id: "ipc-fixture-video",
    })) as PromptStoreInstallResult;
    expect(repeatInstall.alreadyInstalled).toBe(true);
    expect(repeatInstall.prompt.id).toBe(firstInstall.prompt.id);

    const installedIds = (await installedIdsHandler?.(null)) as string[];
    expect(installedIds).toEqual(["ipc-fixture-video"]);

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
    registerPromptStoreIPC(promptDb);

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
      installHandler?.(null, { id: "ipc-fixture-video", locale: "fr" }),
    ).rejects.toThrow(/Invalid locale/i);
  });

  it("injects fetchWithNetworkProxy by default when no serviceOverride is provided", async () => {
    const fixtureIndex = buildIpcTestFixtureIndex();
    ipcMocks.fetchWithNetworkProxy.mockImplementation(
      async (url: string) => {
        if (url.endsWith("/v1/index/prompts")) {
          const payload = Buffer.from(JSON.stringify(fixtureIndex), "utf8");
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => Uint8Array.from(payload).buffer,
          };
        }

        if (url.includes("/v1/stats/popular")) {
          const payload = Buffer.from(
            JSON.stringify({
              domain: "prompt",
              updatedAt: "2026-12-16T00:00:00.000Z",
              counts: {
                "ipc-fixture-video": 42,
              },
            }),
            "utf8",
          );
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => Uint8Array.from(payload).buffer,
          };
        }

        const emptyCommunity = Buffer.from(
          JSON.stringify({
            items: [],
            page: 1,
            pageSize: 50,
            total: 0,
            hasMore: false,
          }),
          "utf8",
        );
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => Uint8Array.from(emptyCommunity).buffer,
        };
      },
    );

    const prevEnv = process.env.PROMPTHUB_MARKET_EDGE_URL;
    process.env.PROMPTHUB_MARKET_EDGE_URL = "https://market.example.test";
    try {
      registerPromptStoreIPC(promptDb);

      const listHandler = ipcMocks.handlers.get(IPC_CHANNELS.PROMPT_STORE_LIST);
      const listResult = (await listHandler?.(null, {
        forceRefresh: true,
      })) as PromptStoreListResponse;

      expect(listResult.items).toHaveLength(1);
      expect(listResult.items[0]?.id).toBe("ipc-fixture-video");
      expect(listResult.items[0]?.installCount).toBe(42);
      expect(ipcMocks.fetchWithNetworkProxy).toHaveBeenCalled();

      const indexCall = ipcMocks.fetchWithNetworkProxy.mock.calls.find(
        (call) => call[0] === "https://market.example.test/v1/index/prompts",
      );
      expect(indexCall).toBeDefined();
      expect(indexCall?.[1]).toMatchObject({
        method: "GET",
        redirect: "manual",
      });
    } finally {
      if (prevEnv === undefined) {
        delete process.env.PROMPTHUB_MARKET_EDGE_URL;
      } else {
        process.env.PROMPTHUB_MARKET_EDGE_URL = prevEnv;
      }
    }
  });
});
