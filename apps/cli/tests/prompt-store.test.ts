import fs from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeDatabase,
  computeSha256Hex,
  resetRuntimePaths,
  resolveRuntimeStorageContext,
  writeMarketDiskCache,
} from "@prompthub/core";
import {
  MARKET_DEFAULTS,
  type PromptStoreIndexDocument,
} from "@prompthub/shared/types";

import { execCli, makeTempRoot, withDataDir } from "./helpers/cli-harness";

const tempDirs: string[] = [];
let previousMarketEdgeUrl: string | undefined;

beforeEach(() => {
  previousMarketEdgeUrl = process.env.PROMPTHUB_MARKET_EDGE_URL;
  process.env.PROMPTHUB_MARKET_EDGE_URL = "";
});
const TEST_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const TEST_PNG_SHA256 = computeSha256Hex(TEST_PNG_BYTES);
const TEST_PNG_DATA_URI = `data:image/png;base64,${TEST_PNG_BYTES.toString("base64")}`;

afterEach(() => {
  if (previousMarketEdgeUrl === undefined) {
    delete process.env.PROMPTHUB_MARKET_EDGE_URL;
  } else {
    process.env.PROMPTHUB_MARKET_EDGE_URL = previousMarketEdgeUrl;
  }
  closeDatabase();
  resetRuntimePaths();
  for (const directory of tempDirs.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("prompthub prompt store CLI", () => {
  it("returns honest empty L0 state by default and NOT_FOUND for unknown entries", async () => {
    const root = makeTempRoot(tempDirs, { seedDatabase: false });

    const emptySearch = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "search",
    ]);
    expect(emptySearch.exitCode).toBe(0);
    expect(emptySearch.json.status.sourceLayer).toBe("l0");
    expect(emptySearch.json.items).toEqual([]);

    const missingResult = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "show",
      "nonexistent-prompt-id",
    ]);
    expect(missingResult.exitCode).not.toBe(0);
  });

  it("searches, shows detail, and idempotently installs prompts from cached store catalog", async () => {
    const root = makeTempRoot(tempDirs, { seedDatabase: false });
    const storageContext = resolveRuntimeStorageContext(
      path.join(root, "user-data"),
    );

    const fixtureDoc: PromptStoreIndexDocument = {
      schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
      generatedAt: "2026-04-01T00:00:00.000Z",
      version: "1.0.0-cli-fixture",
      items: [
        {
          schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
          id: "cli-fixture-poster",
          version: "1.0.0",
          promptType: "image",
          title: {
            zh: "CLI 测试海报模板",
            en: "CLI Fixture Poster",
          },
          description: {
            zh: "用于 CLI 商店命令测试的最小夹具",
            en: "Minimal fixture for CLI prompt store commands",
          },
          tags: ["image", "poster"],
          variableCount: 1,
          recommendedModels: ["Flux 1.1 Pro"],
          aspectRatio: "4:5",
          coverUrl: TEST_PNG_DATA_URI,
          coverSha256: TEST_PNG_SHA256,
          author: {
            name: "CLI Fixture",
          },
          license: "CC-BY-4.0",
          trust: "curated",
          systemPrompt: {
            zh: "",
            en: "",
          },
          userPrompt: {
            zh: "海报：{{topic}}",
            en: "Poster: {{topic}}",
          },
          variables: [
            {
              name: "topic",
              defaultValue: "demo",
              description: "主题",
              type: "text",
              required: true,
            },
          ],
          media: {
            cover: "prompts/cli-fixture-poster/media/cover.png",
            coverSha256: TEST_PNG_SHA256,
            coverDataUri: TEST_PNG_DATA_URI,
            examples: [
              {
                kind: "image",
                path: "prompts/cli-fixture-poster/media/example-01.png",
                sha256: TEST_PNG_SHA256,
                mimeType: "image/png",
                dataUri: TEST_PNG_DATA_URI,
              },
            ],
          },
          safetyWarnings: [],
        },
      ],
    };

    const marketCacheDir = path.join(storageContext.cachePath, "market");
    const nowMs = Date.now();
    writeMarketDiskCache(
      marketCacheDir,
      "prompts-index|mode=auto|official=none|mirrors=",
      {
        fetchedAtMs: nowMs,
        fetchedAt: new Date(nowMs).toISOString(),
        sourceLayer: "official",
        mirrorUsed: false,
        data: fixtureDoc,
      },
    );

    const searchResult = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "search",
      "--type",
      "image",
    ]);
    expect(searchResult.exitCode).toBe(0);
    expect(searchResult.json.status.sourceLayer).toBe("cache");
    expect(searchResult.json.items).toHaveLength(1);
    expect(searchResult.json.items[0].id).toBe("cli-fixture-poster");

    const showResult = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "show",
      "cli-fixture-poster",
    ]);
    expect(showResult.exitCode).toBe(0);
    expect(showResult.json.id).toBe("cli-fixture-poster");
    expect(showResult.json.variables).toHaveLength(1);
    expect(showResult.json.media.coverSha256).toBe(TEST_PNG_SHA256);

    const installFirst = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "install",
      "cli-fixture-poster",
      "--locale",
      "en",
    ]);
    expect(installFirst.exitCode).toBe(0);
    expect(installFirst.json.alreadyInstalled).toBe(false);
    expect(installFirst.json.sourceRef).toBe(
      "prompthub-store:cli-fixture-poster@1.0.0",
    );
    expect(installFirst.json.copiedImages).toEqual([
      "store-cli-fixture-poster-cover.png",
      "store-cli-fixture-poster-example-01.png",
    ]);

    const installSecond = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "install",
      "cli-fixture-poster",
    ]);
    expect(installSecond.exitCode).toBe(0);
    expect(installSecond.json.alreadyInstalled).toBe(true);
    expect(installSecond.json.prompt.id).toBe(installFirst.json.prompt.id);

    const listLocal = await execCli([
      ...withDataDir(root),
      "prompt",
      "list",
    ]);
    expect(listLocal.exitCode).toBe(0);
    expect(listLocal.json).toHaveLength(1);
    expect(listLocal.json[0].source).toBe(
      "prompthub-store:cli-fixture-poster@1.0.0",
    );

    const savedCoverPath = path.join(
      storageContext.imagesPath,
      "store-cli-fixture-poster-cover.png",
    );
    expect(fs.existsSync(savedCoverPath)).toBe(true);
  });
});
