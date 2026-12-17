import fs from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeDatabase,
  computeSha256Hex,
  createCommunityShareLocalStore,
  EXIT_CODES,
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

function createJsonFetchResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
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

  it("advertises two-tier all|curated trust help copy and rejects invalid --trust values", async () => {
    const root = makeTempRoot(tempDirs, { seedDatabase: false });

    const storeHelp = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "--help",
    ]);
    expect(storeHelp.exitCode).toBe(0);
    expect(storeHelp.joinedStdout).toContain("--trust all|curated]");
    expect(storeHelp.joinedStdout).not.toContain(
      "--trust all|curated|upstream|unreviewed",
    );
    expect(storeHelp.joinedStdout).toContain("community-<shareId>");
    expect(storeHelp.joinedStdout).toContain("prompthub prompt store show <id>");
    expect(
      fs.existsSync(path.join(root, "user-data", "data", "prompthub.db")),
    ).toBe(false);

    const storeBareHelp = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
    ]);
    expect(storeBareHelp.exitCode).toBe(0);
    expect(storeBareHelp.joinedStdout).toBe(storeHelp.joinedStdout);

    const promptHelp = await execCli([
      ...withDataDir(root),
      "prompt",
      "--help",
    ]);
    expect(promptHelp.exitCode).toBe(0);
    expect(promptHelp.joinedStdout).toContain("--trust all|curated]");
    expect(promptHelp.joinedStdout).not.toContain(
      "--trust all|curated|upstream|unreviewed",
    );

    const invalidTrust = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "search",
      "--trust",
      "verified-only",
    ]);
    expect(invalidTrust.exitCode).toBe(EXIT_CODES.USAGE);
    expect(invalidTrust.errorJson?.error?.code).toBe("USAGE_ERROR");
    expect(invalidTrust.errorJson?.error?.message).toContain("all|curated");
  });

  it("merges community prompts, filters all vs curated, falls back titles in table output, and persists isolated provenance and deviceHash on install", async () => {
    const root = makeTempRoot(tempDirs, { seedDatabase: false });
    const storageContext = resolveRuntimeStorageContext(
      path.join(root, "user-data"),
    );
    const edgeBaseUrl = "https://market.example.test";
    const shareId = "ab23cd45ef67";
    const communityEntryId = `community-${shareId}`;
    const communityCoverUrl = `${edgeBaseUrl}/v1/community/shares/media/${shareId}/v2/cover.png`;
    process.env.PROMPTHUB_MARKET_EDGE_URL = edgeBaseUrl;

    const remoteIndex: PromptStoreIndexDocument = {
      schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
      generatedAt: "2026-12-17T00:00:00.000Z",
      version: "1.0.0-cli-community",
      items: [
        {
          schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
          id: "curated-english-only",
          version: "1.0.0",
          promptType: "text",
          title: {
            zh: "   ",
            en: "Curated English Fallback Title",
          },
          description: {
            zh: "",
            en: "English-only curated entry",
          },
          tags: ["curated", "writing"],
          variableCount: 0,
          recommendedModels: ["gpt-5"],
          author: { name: "PromptHub" },
          license: "MIT",
          trust: "curated",
          systemPrompt: { zh: "", en: "" },
          userPrompt: { zh: "Write clearly.", en: "Write clearly." },
          variables: [],
          media: {},
          safetyWarnings: [],
        },
        {
          schemaVersion: MARKET_DEFAULTS.PROMPT_STORE_SCHEMA_VERSION,
          id: "curated-id-fallback",
          version: "1.0.0",
          promptType: "text",
          title: {
            zh: "",
            en: "",
          },
          description: {
            zh: "",
            en: "No localized title",
          },
          tags: ["fallback"],
          variableCount: 0,
          recommendedModels: [],
          author: { name: "PromptHub" },
          license: "MIT",
          trust: "curated",
          systemPrompt: { zh: "", en: "" },
          userPrompt: { zh: "Fallback content", en: "Fallback content" },
          variables: [],
          media: {},
          safetyWarnings: [],
        },
      ],
    };

    const reportedPayloads: Array<{
      kind?: string;
      shareId?: string;
      deviceHash?: string;
    }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url === `${edgeBaseUrl}/v1/index/prompts`) {
        return createJsonFetchResponse(remoteIndex);
      }
      if (url.startsWith(`${edgeBaseUrl}/v1/stats/popular`)) {
        return createJsonFetchResponse({
          domain: "prompt",
          updatedAt: "2026-12-17T00:00:00.000Z",
          counts: {},
        });
      }
      if (url.startsWith(`${edgeBaseUrl}/v1/community/shares/prompt?`)) {
        return createJsonFetchResponse({
          kind: "prompt",
          items: [
            {
              shareId,
              kind: "prompt",
              version: 2,
              title: "Community Architecture Prompt",
              description: "Shared by community for architecture reviews.",
              author: "Alice",
              license: "CC-BY-4.0",
              tags: ["community", "architecture"],
              trust: "unreviewed",
              uses: 9,
              likes: 4,
              coverUrl: communityCoverUrl,
              shareUrl: `${edgeBaseUrl}/s/prompt/${shareId}`,
              deepLinkUrl: `prompthub://share/prompt/${shareId}`,
              createdAt: "2026-12-17T00:00:00.000Z",
              updatedAt: "2026-12-17T00:00:00.000Z",
              promptType: "image",
              variableCount: 1,
              recommendedModels: ["gpt-5"],
              aspectRatio: "16:9",
            },
          ],
          page: 1,
          pageSize: 50,
          total: 1,
          hasMore: false,
        });
      }
      if (url === `${edgeBaseUrl}/v1/community/shares/prompt/${shareId}`) {
        return createJsonFetchResponse({
          shareId,
          kind: "prompt",
          version: 2,
          title: "Community Architecture Prompt",
          description: "Shared by community for architecture reviews.",
          author: "Alice",
          license: "CC-BY-4.0",
          tags: ["community", "architecture"],
          trust: "unreviewed",
          uses: 9,
          likes: 4,
          shareUrl: `${edgeBaseUrl}/s/prompt/${shareId}`,
          deepLinkUrl: `prompthub://share/prompt/${shareId}`,
          payload: {
            kind: "prompt",
            promptType: "image",
            content: "Review {{service}} boundaries.",
            systemPrompt: "Act as a staff architect.",
            variables: [{ name: "service", required: true }],
            tags: ["community", "architecture"],
            models: ["gpt-5"],
            aspectRatio: "16:9",
          },
          media: [
            {
              filename: "cover.png",
              mimeType: "image/png",
              sha256: TEST_PNG_SHA256,
              sizeBytes: TEST_PNG_BYTES.byteLength,
              url: communityCoverUrl,
              caption: "Architecture diagram",
            },
          ],
        });
      }
      if (url === communityCoverUrl) {
        return new Response(Uint8Array.from(TEST_PNG_BYTES), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      if (
        url === `${edgeBaseUrl}/v1/community/shares/report` &&
        init?.method === "POST"
      ) {
        reportedPayloads.push(
          JSON.parse(String(init.body ?? "{}")) as {
            kind?: string;
            shareId?: string;
            deviceHash?: string;
          },
        );
        return createJsonFetchResponse({ ok: true, uses: 10 });
      }
      return createJsonFetchResponse({ error: "not found" }, 404);
    });

    const allSearch = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "search",
      "--trust",
      "all",
    ]);
    expect(allSearch.exitCode).toBe(0);
    expect(allSearch.json.items.map((item: { id: string }) => item.id)).toEqual(
      ["curated-english-only", "curated-id-fallback", communityEntryId],
    );
    expect(allSearch.json.items[2].communityShareId).toBe(shareId);
    expect(allSearch.json.items[2].trust).toBe("unreviewed");

    const curatedSearch = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "search",
      "--trust",
      "curated",
    ]);
    expect(curatedSearch.exitCode).toBe(0);
    expect(
      curatedSearch.json.items.map((item: { id: string }) => item.id),
    ).toEqual(["curated-english-only", "curated-id-fallback"]);

    // Legacy script compatibility: --trust unreviewed continues filtering community entries
    const legacyUnreviewedSearch = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "search",
      "--trust",
      "unreviewed",
    ]);
    expect(legacyUnreviewedSearch.exitCode).toBe(0);
    expect(
      legacyUnreviewedSearch.json.items.map((item: { id: string }) => item.id),
    ).toEqual([communityEntryId]);

    const tableSearch = await execCli([
      ...withDataDir(root),
      "--output",
      "table",
      "prompt",
      "store",
      "search",
    ]);
    expect(tableSearch.exitCode).toBe(0);
    expect(tableSearch.joinedStdout).toContain("source");
    expect(tableSearch.joinedStdout).toContain("curated");
    expect(tableSearch.joinedStdout).toContain("community");
    expect(tableSearch.joinedStdout).toContain("Curated English Fallback Title");
    expect(tableSearch.joinedStdout).toContain("curated-id-fallback");
    expect(tableSearch.joinedStdout).toContain("Community Architecture Prompt");

    const communitySharesFile = path.join(
      storageContext.secretsPath,
      "community-shares.json",
    );
    expect(fs.existsSync(communitySharesFile)).toBe(false);

    const showResult = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "show",
      communityEntryId,
    ]);
    expect(showResult.exitCode).toBe(0);
    expect(showResult.json.id).toBe(communityEntryId);
    expect(showResult.json.communityShareId).toBe(shareId);
    expect(showResult.json.userPrompt.zh).toBe("Review {{service}} boundaries.");
    expect(showResult.json.media.examples).toHaveLength(1);

    const installFirst = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "install",
      communityEntryId,
    ]);
    expect(installFirst.exitCode).toBe(0);
    expect(installFirst.json.alreadyInstalled).toBe(false);
    expect(installFirst.json.sourceRef).toBe(
      `prompthub-store:${communityEntryId}@2`,
    );
    expect(installFirst.json.copiedImages).toEqual([
      `store-${communityEntryId}-example-01.png`,
    ]);

    expect(fs.existsSync(communitySharesFile)).toBe(true);
    const localStore = createCommunityShareLocalStore({
      secretsDir: storageContext.secretsPath,
    });
    const importedRecord = localStore.findImportedSource("prompt", shareId);
    expect(importedRecord).not.toBeNull();
    expect(importedRecord?.assetId).toBe(installFirst.json.prompt.id);
    expect(importedRecord?.importedVersion).toBe(2);
    expect(localStore.listImportedSources()).toHaveLength(1);

    const rawStoreFile = JSON.parse(
      fs.readFileSync(communitySharesFile, "utf8"),
    ) as { deviceId?: string; imported?: unknown[] };
    expect(typeof rawStoreFile.deviceId).toBe("string");
    expect((rawStoreFile.deviceId ?? "").length).toBeGreaterThanOrEqual(16);
    const expectedDeviceHash = localStore.getOrCreateDeviceHash();
    expect(expectedDeviceHash).toMatch(/^[a-f0-9]{64}$/);

    await vi.waitFor(() => {
      expect(reportedPayloads).toHaveLength(1);
    });
    expect(reportedPayloads[0]).toEqual({
      kind: "prompt",
      shareId,
      deviceHash: expectedDeviceHash,
    });

    const installSecond = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "install",
      communityEntryId,
    ]);
    expect(installSecond.exitCode).toBe(0);
    expect(installSecond.json.alreadyInstalled).toBe(true);
    expect(installSecond.json.prompt.id).toBe(installFirst.json.prompt.id);
    expect(localStore.listImportedSources()).toHaveLength(1);
    expect(reportedPayloads).toHaveLength(1);

    const afterInstallSearch = await execCli([
      ...withDataDir(root),
      "prompt",
      "store",
      "search",
    ]);
    expect(afterInstallSearch.exitCode).toBe(0);
    expect(afterInstallSearch.json.installedIds).toContain(communityEntryId);

    const afterInstallTable = await execCli([
      ...withDataDir(root),
      "--output",
      "table",
      "prompt",
      "store",
      "search",
      communityEntryId,
    ]);
    expect(afterInstallTable.exitCode).toBe(0);
    expect(afterInstallTable.joinedStdout).toContain("community");
    expect(afterInstallTable.joinedStdout).toContain("yes");
  });
});
