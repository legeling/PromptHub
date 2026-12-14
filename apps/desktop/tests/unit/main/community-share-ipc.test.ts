/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeDatabase,
  DatabaseAdapter,
  initDatabase,
  PromptDB,
} from "@prompthub/db";
import {
  configureRuntimePaths,
  CoreMcpLibraryService,
  createCommunityShareLocalStore,
  createPromptStoreService,
  initializeMcpStorage,
  resetRuntimePaths,
  SkillDB,
} from "@prompthub/core";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  CommunityShareLocalRecord,
  CommunitySharePublishResult,
  CommunityShareRemotePreview,
  ExportSubmissionBundleResult,
  ImportCommunityShareResult,
  PackageShareInspectionResult,
  PreparedCommunitySharePreview,
} from "@prompthub/shared/types";
import { createMarketEdgeWorker } from "../../../../../services/market-edge/src/worker";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  MarketEdgeEnv,
  R2BucketLike,
} from "../../../../../services/market-edge/src/types";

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

import { registerCommunityShareIPC } from "../../../src/main/ipc/community-share.ipc";
import { createCommunityShareDesktopService } from "../../../src/main/services/community-share-service";

/**
 * 内存 SQLite 封装为 D1 绑定供 Desktop IPC 集成单测。
 *
 * @param sqlite - 内存 SQLite 实例
 * @returns `D1DatabaseLike`
 * @throws {Error} 透传 SQL 异常
 */
function createInMemoryD1(sqlite: DatabaseAdapter.Database): D1DatabaseLike {
  const build = (query: string, bindings: unknown[]): D1PreparedStatementLike => ({
    bind: (...values: unknown[]) => build(query, values),
    first: async <T = Record<string, unknown>>(column?: string) => {
      const row = sqlite.get(query, ...bindings) as
        | Record<string, unknown>
        | undefined;
      if (row === undefined) {
        return null;
      }
      if (column !== undefined) {
        return (row[column] ?? null) as T | null;
      }
      return row as T;
    },
    all: async <T = Record<string, unknown>>() => ({
      results: sqlite.all(query, ...bindings) as T[],
      success: true,
    }),
    run: async () => {
      const info = sqlite.run(query, ...bindings);
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });
  return { prepare: (query: string) => build(query, []) };
}

describe("communityShare 9-method IPC contract", () => {
  let tempRoot: string;
  let workerSqlite: DatabaseAdapter.Database;
  let promptDB: PromptDB;
  let skillDB: SkillDB;
  let mcpLibrary: CoreMcpLibraryService;

  beforeEach(() => {
    ipcMocks.handlers.clear();
    ipcMocks.handle.mockClear();

    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "desktop-share-ipc-"));
    configureRuntimePaths({ userDataPath: tempRoot });
    const dbPath = path.join(tempRoot, "data", "prompthub.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = initDatabase(dbPath);
    initializeMcpStorage({ database: db });
    promptDB = new PromptDB(db);
    skillDB = new SkillDB(db);
    mcpLibrary = new CoreMcpLibraryService();

    workerSqlite = new DatabaseAdapter(":memory:");
    const worker = createMarketEdgeWorker();
    const r2: R2BucketLike = {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    };
    const env: MarketEdgeEnv = {
      SHARES_DB: createInMemoryD1(workerSqlite),
      MARKET_BUCKET: r2,
      SHARE_PUBLIC_BASE_URL: "https://market.example.com",
    };

    const localStore = createCommunityShareLocalStore({
      secretsDir: path.join(tempRoot, "secrets"),
    });
    const service = createCommunityShareDesktopService({
      promptDB,
      skillDB,
      mcpLibrary,
      localStore,
      resolveEdgeBaseUrl: () => "https://market.example.com",
      resolveImagesDir: () => path.join(tempRoot, "images"),
      resolveDownloadsDir: () => path.join(tempRoot, "downloads"),
      readRule: async () => ({ name: "CLAUDE.md", content: "# Rule\nBe concise." }),
      saveRule: async () => undefined,
      fetchFn: async (input, init) => worker.fetch(new Request(String(input), init), env),
    });

    registerCommunityShareIPC(promptDB, skillDB, service);
  });

  afterEach(() => {
    workerSqlite.close();
    closeDatabase();
    resetRuntimePaths();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("registers all 9 IPC channels and executes Track B publish, update, preview, import, unpublish without leaking tokens", async () => {
    const expectedChannels = [
      IPC_CHANNELS.COMMUNITY_SHARE_LIST_LOCAL_RECORDS,
      IPC_CHANNELS.COMMUNITY_SHARE_PREPARE,
      IPC_CHANNELS.COMMUNITY_SHARE_PUBLISH,
      IPC_CHANNELS.COMMUNITY_SHARE_UPDATE,
      IPC_CHANNELS.COMMUNITY_SHARE_UNPUBLISH,
      IPC_CHANNELS.COMMUNITY_SHARE_INSPECT_PACKAGE,
      IPC_CHANNELS.COMMUNITY_SHARE_EXPORT_SUBMISSION_BUNDLE,
      IPC_CHANNELS.COMMUNITY_SHARE_FETCH_PREVIEW,
      IPC_CHANNELS.COMMUNITY_SHARE_IMPORT,
    ];
    for (const channel of expectedChannels) {
      expect(ipcMocks.handlers.has(channel)).toBe(true);
    }

    const prompt = promptDB.create({
      title: "Architecture Reviewer",
      description: "Reviews PR architecture",
      userPrompt: "Evaluate modularity and error handling for {{module}}.",
      tags: ["review"],
    });

    const invoke = async <T>(channel: string, ...args: unknown[]): Promise<T> => {
      const handler = ipcMocks.handlers.get(channel);
      if (handler === undefined) {
        throw new Error(`Missing handler for ${channel}`);
      }
      return (await handler({}, ...args)) as T;
    };

    const prepared = await invoke<PreparedCommunitySharePreview>(
      IPC_CHANNELS.COMMUNITY_SHARE_PREPARE,
      { kind: "prompt", assetId: prompt.id, author: "alice" },
    );
    expect(prepared.blocked).toBe(false);
    expect(prepared.payload.kind).toBe("prompt");

    const published = await invoke<CommunitySharePublishResult>(
      IPC_CHANNELS.COMMUNITY_SHARE_PUBLISH,
      {
        kind: "prompt",
        assetId: prompt.id,
        author: "alice",
        license: "MIT",
        visibility: "public",
      },
    );
    expect(published.version).toBe(1);
    expect("token" in (published.record as unknown as Record<string, unknown>)).toBe(
      false,
    );

    const localRecords = await invoke<CommunityShareLocalRecord[]>(
      IPC_CHANNELS.COMMUNITY_SHARE_LIST_LOCAL_RECORDS,
    );
    expect(localRecords).toHaveLength(1);
    expect("token" in (localRecords[0] as unknown as Record<string, unknown>)).toBe(
      false,
    );

    const updated = await invoke<CommunitySharePublishResult>(
      IPC_CHANNELS.COMMUNITY_SHARE_UPDATE,
      { shareId: published.record.shareId, title: "Architecture Reviewer v2" },
    );
    expect(updated.version).toBe(2);

    const preview = await invoke<CommunityShareRemotePreview>(
      IPC_CHANNELS.COMMUNITY_SHARE_FETCH_PREVIEW,
      "prompt",
      published.record.shareId,
    );
    expect(preview.version).toBe(2);
    expect(preview.blocked).toBe(false);

    const imported = await invoke<ImportCommunityShareResult>(
      IPC_CHANNELS.COMMUNITY_SHARE_IMPORT,
      { kind: "prompt", shareId: published.record.shareId, mode: "create" },
    );
    expect(imported.version).toBe(2);
    expect(promptDB.getById(imported.assetId)?.title).toBe(
      "Architecture Reviewer v2",
    );

    // Repeat import without explicit mode is refused (never silently overwrites)
    await expect(
      invoke(IPC_CHANNELS.COMMUNITY_SHARE_IMPORT, {
        kind: "prompt",
        shareId: published.record.shareId,
      }),
    ).rejects.toThrow(/already imported/i);

    await invoke<void>(
      IPC_CHANNELS.COMMUNITY_SHARE_UNPUBLISH,
      published.record.shareId,
    );
    expect(
      await invoke<CommunityShareLocalRecord[]>(
        IPC_CHANNELS.COMMUNITY_SHARE_LIST_LOCAL_RECORDS,
      ),
    ).toHaveLength(0);
  });

  it("redacts MCP env secrets on prepare/publish and supports Track A inspection and zip bundle export", async () => {
    const invoke = async <T>(channel: string, ...args: unknown[]): Promise<T> => {
      return (await ipcMocks.handlers.get(channel)!({}, ...args)) as T;
    };

    const mcp = mcpLibrary.createServer({
      name: "github-mcp",
      displayName: "GitHub MCP",
      description: "GitHub tools",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_TOKEN: ["ghp", "secret1234567890abcdefghij1234"].join("_") },
      enabled: true,
      source: { type: "manual" },
    });

    const preparedMcp = await invoke<PreparedCommunitySharePreview>(
      IPC_CHANNELS.COMMUNITY_SHARE_PREPARE,
      { kind: "mcp", assetId: mcp.id, author: "bob" },
    );
    expect(preparedMcp.blocked).toBe(false);
    expect(preparedMcp.redactions).toHaveLength(1);
    expect(JSON.stringify(preparedMcp.payload)).not.toContain(
      "ghp_secret1234567890",
    );

    const skillDir = path.join(tempRoot, "my-skill-pkg");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: sample-skill\ndescription: Clean skill\n---\n# Sample\n",
    );
    const skill = skillDB.create({
      name: "sample-skill",
      description: "Clean skill",
      protocol_type: "skill",
      local_repo_path: skillDir,
      source_url: "https://github.com/octocat/sample-skill",
      content: "---\nname: sample-skill\ndescription: Clean skill\n---\n# Sample\n",
      is_favorite: false,
    });

    const inspection = await invoke<PackageShareInspectionResult>(
      IPC_CHANNELS.COMMUNITY_SHARE_INSPECT_PACKAGE,
      { kind: "skill", assetId: skill.id },
    );
    expect(inspection.blocked).toBe(false);
    expect(inspection.topicTag).toBe("prompthub-skill");
    expect(inspection.github?.repoUrl).toBe(
      "https://github.com/octocat/sample-skill",
    );

    const bundle = await invoke<ExportSubmissionBundleResult>(
      IPC_CHANNELS.COMMUNITY_SHARE_EXPORT_SUBMISSION_BUNDLE,
      { kind: "skill", assetId: skill.id },
    );
    expect(fs.existsSync(bundle.zipPath)).toBe(true);
    expect(bundle.fileCount).toBe(3);
  });

  it("blocks cross-origin/oversized media downloads, saves images with safe UUID names, and prevents Rule save-as-new overwrite", async () => {
    const { downloadVerifiedRemoteImages } = await import(
      "../../../src/main/services/community-share-helpers"
    );
    const { executeImportCommunityShare } = await import(
      "../../../src/main/services/community-share-import"
    );

    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const cryptoMod = await import("node:crypto");
    const pngSha = cryptoMod.createHash("sha256").update(pngBytes).digest("hex");

    // P1 ⑦: Cross-origin media URL refused (anti-SSRF)
    await expect(
      downloadVerifiedRemoteImages(
        {
          shareId: "ab23cd45ef67",
          kind: "prompt",
          version: 1,
          title: "Img Test",
          description: "",
          author: "alice",
          license: "MIT",
          visibility: "public",
          trust: "unreviewed",
          shareUrl: "https://market.example.com/s/prompt/ab23cd45ef67",
          deepLinkUrl: "prompthub://share/prompt/ab23cd45ef67",
          payload: { kind: "prompt", promptType: "image", content: "hi", tags: [] },
          media: [
            {
              filename: "../../evil.png",
              mimeType: "image/png",
              sha256: pngSha,
              sizeBytes: pngBytes.byteLength,
              url: "https://attacker.example.net/steal.png",
            },
          ],
          uses: 0,
          likes: 0,
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
          safetyIssues: [],
          blocked: false,
        },
        path.join(tempRoot, "images"),
        async () => new Response(pngBytes, { status: 200 }),
        "https://market.example.com",
      ),
    ).rejects.toThrow(/cross-origin/i);

    // P1 ⑧: Same-origin valid image saved with locally generated UUID name
    const saved = await downloadVerifiedRemoteImages(
      {
        shareId: "ab23cd45ef67",
        kind: "prompt",
        version: 1,
        title: "Img Test",
        description: "",
        author: "alice",
        license: "MIT",
        visibility: "public",
        trust: "unreviewed",
        shareUrl: "https://market.example.com/s/prompt/ab23cd45ef67",
        deepLinkUrl: "prompthub://share/prompt/ab23cd45ef67",
        payload: { kind: "prompt", promptType: "image", content: "hi", tags: [] },
        media: [
          {
            filename: "../../evil.png",
            mimeType: "image/png",
            sha256: pngSha,
            sizeBytes: pngBytes.byteLength,
            url: "https://market.example.com/v1/community/shares/media/ab23cd45ef67/v1/image-1.png",
          },
        ],
        uses: 0,
        likes: 0,
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
        safetyIssues: [],
        blocked: false,
      },
      path.join(tempRoot, "images"),
      async () => new Response(pngBytes, { status: 200 }),
      "https://market.example.com",
    );
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatch(/^share-img-[0-9a-f-]{36}\.png$/);

    // P1 ⑨: Rule save-as-new refuses overwriting existing rule and auto-creates distinct copy when omitted
    const savedRules = new Map<string, string>();
    savedRules.set("project:original-rule", "# Original Local Rule");
    const localStore = createCommunityShareLocalStore({
      secretsDir: path.join(tempRoot, "secrets-rule"),
    });
    const fakeClient = {
      computeContentDigest: () => "a".repeat(64),
      publishShare: async () => {
        throw new Error("unused");
      },
      updateShare: async () => {
        throw new Error("unused");
      },
      publishPackageShare: async () => {
        throw new Error("unused");
      },
      updatePackageShare: async () => {
        throw new Error("unused");
      },
      fetchPackageShareDetail: async () => {
        throw new Error("unused");
      },
      unpublishShare: async () => undefined,
      listCommunityShares: async () => {
        throw new Error("unused");
      },
      likeShare: async () => ({ liked: true, likes: 1 }),
      reportShareUse: async () => ({ uses: 1 }),
      reportShareAbuse: async () => ({ reported: true, reports: 1 }),
      fetchSharePreview: async () => ({
        shareId: "ab23cd45ef67",
        kind: "rule" as const,
        version: 2,
        title: "Shared Rules",
        description: "",
        author: "alice",
        license: "MIT" as const,
        visibility: "public" as const,
        trust: "unreviewed" as const,
        shareUrl: "https://market.example.com/s/rule/ab23cd45ef67",
        deepLinkUrl: "prompthub://share/rule/ab23cd45ef67",
        payload: { kind: "rule" as const, content: "# New Version Content", tags: [] },
        media: [],
        uses: 0,
        likes: 0,
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
        safetyIssues: [],
        blocked: false,
        existingImport: {
          assetId: "project:original-rule",
          importedVersion: 1,
          hasUpdate: true,
        },
      }),
    };

    // Passing the original ruleTargetId in save-as-new mode must throw and NOT overwrite
    await expect(
      executeImportCommunityShare(
        {
          client: fakeClient,
          localStore,
          promptDB,
          mcpLibrary,
          readRule: async (id) => ({
            name: id,
            content: savedRules.get(id) ?? "",
            exists: savedRules.has(id),
          }),
          saveRule: async (id, content) => {
            savedRules.set(id, content);
          },
          createDistinctRule: async () => "project:shared-rules-copy",
          resolveImagesDir: () => path.join(tempRoot, "images"),
          resolveEdgeBaseUrl: () => "https://market.example.com",
          fetchFn: fetch,
        },
        {
          kind: "rule",
          shareId: "ab23cd45ef67",
          mode: "save-as-new",
          ruleTargetId: "project:original-rule",
        },
      ),
    ).rejects.toThrow(/Refusing to overwrite/i);
    expect(savedRules.get("project:original-rule")).toBe("# Original Local Rule");

    // Omitting ruleTargetId in save-as-new mode creates a distinct new rule without touching original
    const distinctResult = await executeImportCommunityShare(
      {
        client: fakeClient,
        localStore,
        promptDB,
        mcpLibrary,
        readRule: async (id) => ({
          name: id,
          content: savedRules.get(id) ?? "",
          exists: savedRules.has(id),
        }),
        saveRule: async (id, content) => {
          savedRules.set(id, content);
        },
        createDistinctRule: async () => "project:shared-rules-copy",
        resolveImagesDir: () => path.join(tempRoot, "images"),
        resolveEdgeBaseUrl: () => "https://market.example.com",
        fetchFn: fetch,
      },
      {
        kind: "rule",
        shareId: "ab23cd45ef67",
        mode: "save-as-new",
      },
    );
    expect(distinctResult.assetId).toBe("project:shared-rules-copy");
    expect(savedRules.get("project:original-rule")).toBe("# Original Local Rule");
    expect(savedRules.get("project:shared-rules-copy")).toBe(
      "# New Version Content",
    );

    // Patch 4: readRule IO error in save-as-new propagates and never overwrites
    const ioSaveSpy = vi.fn();
    await expect(
      executeImportCommunityShare(
        {
          client: fakeClient,
          localStore,
          promptDB,
          mcpLibrary,
          readRule: async () => {
            const err = new Error("Permission denied") as NodeJS.ErrnoException;
            err.code = "EACCES";
            throw err;
          },
          saveRule: ioSaveSpy,
          createDistinctRule: async () => "project:unused",
          resolveImagesDir: () => path.join(tempRoot, "images"),
          resolveEdgeBaseUrl: () => "https://market.example.com",
          fetchFn: fetch,
        },
        {
          kind: "rule",
          shareId: "ab23cd45ef67",
          mode: "save-as-new",
          ruleTargetId: "project:another-rule",
        },
      ),
    ).rejects.toThrow(/Permission denied/i);
    expect(ioSaveSpy).not.toHaveBeenCalled();

    // Patch 5: Multi-image download failure cleans up already-written temp files
    const rollbackImagesDir = path.join(tempRoot, "images-rollback");
    let downloadCall = 0;
    await expect(
      downloadVerifiedRemoteImages(
        {
          shareId: "ab23cd45ef67",
          kind: "prompt",
          version: 1,
          title: "Multi Img",
          description: "",
          author: "alice",
          license: "MIT",
          visibility: "public",
          trust: "unreviewed",
          shareUrl: "https://market.example.com/s/prompt/ab23cd45ef67",
          deepLinkUrl: "prompthub://share/prompt/ab23cd45ef67",
          payload: { kind: "prompt", promptType: "image", content: "hi", tags: [] },
          media: [
            {
              filename: "image-1.png",
              mimeType: "image/png",
              sha256: pngSha,
              sizeBytes: pngBytes.byteLength,
              url: "https://market.example.com/v1/community/shares/media/ab23cd45ef67/v1/image-1.png",
            },
            {
              filename: "image-2.png",
              mimeType: "image/png",
              sha256: pngSha,
              sizeBytes: pngBytes.byteLength,
              url: "https://market.example.com/v1/community/shares/media/ab23cd45ef67/v1/image-2.png",
            },
          ],
          uses: 0,
          likes: 0,
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
          safetyIssues: [],
          blocked: false,
        },
        rollbackImagesDir,
        async () => {
          downloadCall += 1;
          if (downloadCall === 1) {
            return new Response(pngBytes, { status: 200 });
          }
          return new Response("server error", { status: 500 });
        },
        "https://market.example.com",
      ),
    ).rejects.toThrow(/HTTP 500/i);
    expect(fs.readdirSync(rollbackImagesDir)).toEqual([]);
  });

  it("marks share service as configured by default via official edge endpoint and respects explicit offline disable", async () => {
    const prevShareEnv = process.env.PROMPTHUB_COMMUNITY_SHARE_API_URL;
    const prevMarketEnv = process.env.PROMPTHUB_MARKET_EDGE_URL;
    delete process.env.PROMPTHUB_COMMUNITY_SHARE_API_URL;
    delete process.env.PROMPTHUB_MARKET_EDGE_URL;

    try {
      const prompt = promptDB.create({
        title: "Default Online Share Check",
        description: "Default online share check prompt",
        userPrompt: "Summarize key takeaways from {{notes}}.",
        tags: ["summary"],
      });

      const defaultService = createCommunityShareDesktopService({
        promptDB,
        skillDB,
        localStore: createCommunityShareLocalStore({
          secretsDir: path.join(tempRoot, "default-share-store"),
        }),
      });

      const onlinePreview = await defaultService.prepareShare({
        kind: "prompt",
        assetId: prompt.id,
      });
      expect(onlinePreview.serviceConfigured).toBe(true);

      process.env.PROMPTHUB_MARKET_EDGE_URL = "";
      const offlinePreview = await defaultService.prepareShare({
        kind: "prompt",
        assetId: prompt.id,
      });
      expect(offlinePreview.serviceConfigured).toBe(false);
    } finally {
      if (prevShareEnv === undefined) {
        delete process.env.PROMPTHUB_COMMUNITY_SHARE_API_URL;
      } else {
        process.env.PROMPTHUB_COMMUNITY_SHARE_API_URL = prevShareEnv;
      }
      if (prevMarketEnv === undefined) {
        delete process.env.PROMPTHUB_MARKET_EDGE_URL;
      } else {
        process.env.PROMPTHUB_MARKET_EDGE_URL = prevMarketEnv;
      }
    }
  });

  it("lists enriched community shares for prompt & mcp without leaking prompt body and supports anonymous like & abuse report via IPC", async () => {
    const worker = createMarketEdgeWorker();
    const r2Objects = new Map<string, Uint8Array>();
    const env: MarketEdgeEnv = {
      SHARES_DB: createInMemoryD1(workerSqlite),
      SHARE_PUBLIC_BASE_URL: "https://market.example.com",
      MARKET_BUCKET: {
        get: async (key: string) => {
          const value = r2Objects.get(key);
          if (!value) {
            return null;
          }
          return {
            arrayBuffer: async () => Uint8Array.from(value).buffer,
            text: async () => new TextDecoder().decode(value),
          };
        },
        put: async (key: string, value: ArrayBuffer | Uint8Array | string) => {
          if (typeof value === "string") {
            r2Objects.set(key, new TextEncoder().encode(value));
          } else if (value instanceof Uint8Array) {
            r2Objects.set(key, value);
          } else {
            r2Objects.set(key, new Uint8Array(value));
          }
        },
        delete: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const key of list) {
            r2Objects.delete(key);
          }
        },
      } as R2BucketLike,
    };

    const edgeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      return worker.fetch(new Request(url, init), env);
    }) as typeof fetch;

    const service = createCommunityShareDesktopService({
      promptDB,
      skillDB,
      mcpLibrary,
      localStore: createCommunityShareLocalStore({
        secretsDir: path.join(tempRoot, "list-like-report-store"),
      }),
      resolveEdgeBaseUrl: () => "https://market.example.com",
      fetchFn: edgeFetch,
    });
    registerCommunityShareIPC(promptDB, skillDB, service);

    const prompt = promptDB.create({
      title: "Public Prompt Listing",
      description: "Prompt summary for store",
      promptType: "image",
      userPrompt: "SUPER_SECRET_BODY_SHOULD_NOT_BE_IN_LIST {{topic}}",
      variables: [{ name: "topic", type: "text", required: true }],
      tags: ["design", "image"],
    });
    const syntheticGithubToken = [
      "ghp",
      "1234567890abcdef1234567890abcdef1234",
    ].join("_");
    const mcpServer = mcpLibrary.createServer({
      name: "demo-github-mcp",
      displayName: "Demo GitHub MCP",
      description: "Read-only GitHub MCP template",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: syntheticGithubToken },
      tags: ["github"],
    });

    const publishHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.COMMUNITY_SHARE_PUBLISH,
    )!;
    const listRemoteHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.COMMUNITY_SHARE_LIST_REMOTE,
    )!;
    const likeHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.COMMUNITY_SHARE_LIKE,
    )!;
    const reportHandler = ipcMocks.handlers.get(
      IPC_CHANNELS.COMMUNITY_SHARE_REPORT,
    )!;

    const publishedPrompt = (await publishHandler(
      {},
      {
        kind: "prompt",
        assetId: prompt.id,
        license: "CC-BY-4.0",
        visibility: "public",
      },
    )) as CommunitySharePublishResult;
    const publishedMcp = (await publishHandler(
      {},
      {
        kind: "mcp",
        assetId: mcpServer.id,
        license: "MIT",
        visibility: "public",
      },
    )) as CommunitySharePublishResult;

    const promptList = (await listRemoteHandler(
      {},
      { kind: "prompt", sort: "new", page: 1, pageSize: 20 },
    )) as { items: Array<Record<string, unknown>> };
    expect(promptList.items).toHaveLength(1);
    expect(promptList.items[0].shareId).toBe(publishedPrompt.record.shareId);
    expect(promptList.items[0].promptType).toBe("image");
    expect(promptList.items[0].variableCount).toBe(1);
    expect(JSON.stringify(promptList.items[0])).not.toContain(
      "SUPER_SECRET_BODY_SHOULD_NOT_BE_IN_LIST",
    );

    const mcpList = (await listRemoteHandler(
      {},
      { kind: "mcp", sort: "new", page: 1, pageSize: 20 },
    )) as { items: Array<Record<string, unknown>> };
    expect(mcpList.items).toHaveLength(1);
    expect(mcpList.items[0].shareId).toBe(publishedMcp.record.shareId);
    expect(mcpList.items[0].mcpName).toBe("demo-github-mcp");
    expect(mcpList.items[0].mcpTransport).toBe("stdio");
    expect(mcpList.items[0].mcpCommand).toBe("npx");
    expect(mcpList.items[0].mcpInputCount).toBe(1);
    expect(JSON.stringify(mcpList.items[0])).not.toContain("ghp_1234567890");

    const liked = (await likeHandler(
      {},
      { kind: "prompt", shareId: publishedPrompt.record.shareId },
    )) as { liked: boolean; likes: number };
    expect(liked.liked).toBe(true);
    expect(liked.likes).toBe(1);

    const unliked = (await likeHandler(
      {},
      { kind: "prompt", shareId: publishedPrompt.record.shareId, unlike: true },
    )) as { liked: boolean; likes: number };
    expect(unliked.liked).toBe(false);
    expect(unliked.likes).toBe(0);

    const reported = (await reportHandler(
      {},
      {
        kind: "mcp",
        shareId: publishedMcp.record.shareId,
        reason: "suspicious command",
        details: "Needs manual review",
      },
    )) as { reported: boolean; reports: number };
    expect(reported.reported).toBe(true);
    expect(reported.reports).toBe(1);

    await expect(
      reportHandler(
        {},
        {
          kind: "mcp",
          shareId: publishedMcp.record.shareId,
          reason: "   ",
        },
      ),
    ).rejects.toThrow(/reason must be a non-empty string/i);
  });

  it("blocks overwriting a same-name manual MCP server during community update while still updating properly bound community imports", async () => {
    const worker = createMarketEdgeWorker();
    const env: MarketEdgeEnv = {
      SHARES_DB: createInMemoryD1(workerSqlite),
      SHARE_PUBLIC_BASE_URL: "https://market.example.com",
      MARKET_BUCKET: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      } as R2BucketLike,
    };
    const edgeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      return worker.fetch(new Request(url, init), env);
    }) as typeof fetch;

    const authorStore = createCommunityShareLocalStore({
      secretsDir: path.join(tempRoot, "mcp-guard-author"),
    });
    const authorService = createCommunityShareDesktopService({
      promptDB,
      skillDB,
      mcpLibrary,
      localStore: authorStore,
      resolveEdgeBaseUrl: () => "https://market.example.com",
      fetchFn: edgeFetch,
    });

    const sourceMcp = mcpLibrary.createServer({
      name: "agenda-mcp",
      displayName: "社区日程一版",
      description: "Community agenda v1",
      transport: "stdio",
      command: "node",
      args: ["community-agenda-v1.js"],
      enabled: true,
      source: { type: "manual" },
    });

    const publishedV1 = await authorService.publishShare({
      kind: "mcp",
      assetId: sourceMcp.id,
      title: "社区日程一版",
      author: "author-a",
      license: "MIT",
      visibility: "public",
    });
    const shareId = publishedV1.record.shareId;

    // Delete author's local seed so consumer imports cleanly into the same library
    mcpLibrary.deleteServer(sourceMcp.id);

    const consumerStore = createCommunityShareLocalStore({
      secretsDir: path.join(tempRoot, "mcp-guard-consumer"),
    });
    const consumerService = createCommunityShareDesktopService({
      promptDB,
      skillDB,
      mcpLibrary,
      localStore: consumerStore,
      resolveEdgeBaseUrl: () => "https://market.example.com",
      fetchFn: edgeFetch,
    });

    // 1. Consumer imports community MCP v1
    const importedV1 = await consumerService.importShare({
      kind: "mcp",
      shareId,
      mode: "create",
    });
    const v1Server = mcpLibrary
      .read()
      .servers.find((item) => item.id === importedV1.assetId);
    expect(v1Server?.source).toMatchObject({
      type: "market",
      id: `community-share:${shareId}`,
    });

    // 2. Consumer deletes the imported community MCP and creates a manual MCP with the same technical name
    mcpLibrary.deleteServer(importedV1.assetId);
    const manualServer = mcpLibrary.createServer({
      name: "agenda-mcp",
      displayName: "我的手动日程",
      description: "Local manual agenda server",
      transport: "stdio",
      command: "node",
      args: ["manual-agenda.js"],
      enabled: true,
      source: { type: "manual" },
    });

    // 3. Author publishes v2 (create a temporary author asset matching sourceMcp.id via updateShare)
    const authorV2Seed = mcpLibrary.createServer({
      name: "agenda-mcp-author-v2",
      displayName: "社区日程二版",
      description: "Community agenda v2",
      transport: "stdio",
      command: "node",
      args: ["community-agenda-v2.js"],
      enabled: true,
      source: { type: "manual" },
    });
    authorStore.updateAuthoredRecord(shareId, { assetId: authorV2Seed.id });
    await authorService.updateShare({
      shareId,
      title: "社区日程二版",
    });
    mcpLibrary.deleteServer(authorV2Seed.id);

    // 4. Preview must clear stale existingImport because importedV1 was deleted
    const previewAfterDelete = await consumerService.fetchSharePreview(
      "mcp",
      shareId,
    );
    expect(previewAfterDelete.existingImport).toBeUndefined();

    // 5. Direct update targeting manualServer.id or deleted importedV1.assetId MUST be rejected
    await expect(
      consumerService.importShare({
        kind: "mcp",
        shareId,
        mode: "update",
        targetAssetId: manualServer.id,
      }),
    ).rejects.toThrow(/Cannot update MCP server|Refusing to update MCP server/i);
    await expect(
      consumerService.importShare({
        kind: "mcp",
        shareId,
        mode: "update",
        targetAssetId: importedV1.assetId,
      }),
    ).rejects.toThrow(/Cannot update MCP server|Refusing to update MCP server/i);

    // Assert manual MCP is 100% untouched
    const manualAfterReject = mcpLibrary
      .read()
      .servers.find((item) => item.id === manualServer.id);
    expect(manualAfterReject).toMatchObject({
      id: manualServer.id,
      name: "agenda-mcp",
      displayName: "我的手动日程",
      args: ["manual-agenda.js"],
      source: { type: "manual" },
    });

    // 6. Installing via create mode saves as a distinct server without touching manualServer
    const installedCopyV2 = await consumerService.importShare({
      kind: "mcp",
      shareId,
      mode: "create",
    });
    expect(installedCopyV2.assetId).not.toBe(manualServer.id);
    const copyV2Server = mcpLibrary
      .read()
      .servers.find((item) => item.id === installedCopyV2.assetId);
    expect(copyV2Server?.source).toMatchObject({
      type: "market",
      id: `community-share:${shareId}`,
    });
    expect(
      mcpLibrary.read().servers.find((item) => item.id === manualServer.id),
    ).toMatchObject({
      id: manualServer.id,
      displayName: "我的手动日程",
      args: ["manual-agenda.js"],
      source: { type: "manual" },
    });

    // 7. Positive case: author publishes v3 and properly bound copyV2Server CAN be updated in place
    const authorV3Seed = mcpLibrary.createServer({
      name: "agenda-mcp-author-v3",
      displayName: "社区日程三版",
      description: "Community agenda v3",
      transport: "stdio",
      command: "node",
      args: ["community-agenda-v3.js"],
      enabled: true,
      source: { type: "manual" },
    });
    authorStore.updateAuthoredRecord(shareId, { assetId: authorV3Seed.id });
    await authorService.updateShare({
      shareId,
      title: "社区日程三版",
    });
    mcpLibrary.deleteServer(authorV3Seed.id);

    const previewBeforeV3Update = await consumerService.fetchSharePreview(
      "mcp",
      shareId,
    );
    expect(previewBeforeV3Update.existingImport).toEqual({
      assetId: installedCopyV2.assetId,
      importedVersion: 2,
      hasUpdate: true,
    });

    const updatedV3 = await consumerService.importShare({
      kind: "mcp",
      shareId,
      mode: "update",
      targetAssetId: installedCopyV2.assetId,
    });
    expect(updatedV3.assetId).toBe(installedCopyV2.assetId);
    expect(updatedV3.version).toBe(3);
    const updatedServer = mcpLibrary
      .read()
      .servers.find((item) => item.id === installedCopyV2.assetId);
    expect(updatedServer?.args).toEqual(["community-agenda-v3.js"]);
    expect(updatedServer?.source).toMatchObject({
      type: "market",
      id: `community-share:${shareId}`,
    });
    // Manual server still completely unchanged
    expect(
      mcpLibrary.read().servers.find((item) => item.id === manualServer.id),
    ).toMatchObject({
      id: manualServer.id,
      displayName: "我的手动日程",
      args: ["manual-agenda.js"],
      source: { type: "manual" },
    });
  });

  it("keeps Prompt Store favorite and deep-link import symmetrically deduplicated in both directions", async () => {
    const worker = createMarketEdgeWorker();
    const env: MarketEdgeEnv = {
      SHARES_DB: createInMemoryD1(workerSqlite),
      SHARE_PUBLIC_BASE_URL: "https://market.example.com",
      MARKET_BUCKET: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      } as R2BucketLike,
    };
    const edgeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      return worker.fetch(new Request(url, init), env);
    }) as typeof fetch;

    const sharedLocalStore = createCommunityShareLocalStore({
      secretsDir: path.join(tempRoot, "prompt-dedup-store"),
    });
    const shareService = createCommunityShareDesktopService({
      promptDB,
      skillDB,
      mcpLibrary,
      localStore: sharedLocalStore,
      resolveEdgeBaseUrl: () => "https://market.example.com",
      fetchFn: edgeFetch,
    });
    const promptStoreService = createPromptStoreService({
      promptDb: promptDB,
      cacheDir: path.join(tempRoot, "prompt-store-cache"),
      configDir: path.join(tempRoot, "prompt-store-config"),
      imagesDir: path.join(tempRoot, "prompt-store-images"),
      videosDir: path.join(tempRoot, "prompt-store-videos"),
      defaultEdgeBaseUrl: "https://market.example.com",
      fetchFn: async (url, init) => {
        const res = await edgeFetch(url, init);
        return {
          ok: res.ok,
          status: res.status,
          arrayBuffer: () => res.arrayBuffer(),
        };
      },
      onCommunityPromptInstalled: ({ shareId, assetId, importedVersion }) => {
        sharedLocalStore.upsertImportedSource({
          shareId,
          kind: "prompt",
          assetId,
          importedVersion,
          importedAt: new Date().toISOString(),
        });
      },
    });

    // Direction A: Prompt Store favorite FIRST -> deep-link preview & import SECOND
    const seedA = promptDB.create({
      title: "Bidirectional Prompt A",
      description: "First direction",
      userPrompt: "Draft checklist for {{service}}.",
      tags: ["ops"],
    });
    const pubA = await shareService.publishShare({
      kind: "prompt",
      assetId: seedA.id,
      author: "alice",
      license: "MIT",
      visibility: "public",
    });
    const shareIdA = pubA.record.shareId;
    const countBeforeStoreInstall = promptDB.getAllMeta().length;

    const storeInstalledA = await promptStoreService.install({
      id: `community-${shareIdA}`,
    });
    expect(storeInstalledA.alreadyInstalled).toBe(false);
    expect(promptDB.getAllMeta()).toHaveLength(countBeforeStoreInstall + 1);

    // Deep-link preview finds the store-installed prompt immediately
    const previewA = await shareService.fetchSharePreview("prompt", shareIdA);
    expect(previewA.existingImport).toEqual({
      assetId: storeInstalledA.prompt.id,
      importedVersion: 1,
      hasUpdate: false,
    });

    // Even with a fresh localStore (e.g. legacy store install before sync), sourceRef fallback still detects it
    const freshLocalStoreService = createCommunityShareDesktopService({
      promptDB,
      skillDB,
      mcpLibrary,
      localStore: createCommunityShareLocalStore({
        secretsDir: path.join(tempRoot, "prompt-dedup-fresh-store"),
      }),
      resolveEdgeBaseUrl: () => "https://market.example.com",
      fetchFn: edgeFetch,
    });
    const fallbackPreviewA = await freshLocalStoreService.fetchSharePreview(
      "prompt",
      shareIdA,
    );
    expect(fallbackPreviewA.existingImport).toEqual({
      assetId: storeInstalledA.prompt.id,
      importedVersion: 1,
      hasUpdate: false,
    });

    // Importing via deep link without explicit mode is refused (no duplicate created)
    await expect(
      freshLocalStoreService.importShare({ kind: "prompt", shareId: shareIdA }),
    ).rejects.toThrow(/already imported/i);
    expect(promptDB.getAllMeta()).toHaveLength(countBeforeStoreInstall + 1);

    // Updating to v2 via deep link reuses the exact same assetId without duplicating
    await shareService.updateShare({
      shareId: shareIdA,
      title: "Bidirectional Prompt A v2",
    });
    const updatedViaDeepLink = await shareService.importShare({
      kind: "prompt",
      shareId: shareIdA,
      mode: "update",
    });
    expect(updatedViaDeepLink.assetId).toBe(storeInstalledA.prompt.id);
    expect(promptDB.getAllMeta()).toHaveLength(countBeforeStoreInstall + 1);
    expect(promptDB.getById(storeInstalledA.prompt.id)?.title).toBe(
      "Bidirectional Prompt A v2",
    );

    // Direction B: Deep-link import FIRST -> Prompt Store favorite SECOND
    const seedB = promptDB.create({
      title: "Bidirectional Prompt B",
      description: "Reverse direction",
      userPrompt: "Review SQL plan for {{table}}.",
      tags: ["sql"],
    });
    const pubB = await shareService.publishShare({
      kind: "prompt",
      assetId: seedB.id,
      author: "bob",
      license: "MIT",
      visibility: "public",
    });
    const shareIdB = pubB.record.shareId;
    const countBeforeDeepLinkB = promptDB.getAllMeta().length;

    const importedB = await shareService.importShare({
      kind: "prompt",
      shareId: shareIdB,
      mode: "create",
    });
    expect(promptDB.getAllMeta()).toHaveLength(countBeforeDeepLinkB + 1);

    const storeRepeatB = await promptStoreService.install({
      id: `community-${shareIdB}`,
    });
    expect(storeRepeatB.alreadyInstalled).toBe(true);
    expect(storeRepeatB.prompt.id).toBe(importedB.assetId);
    expect(promptDB.getAllMeta()).toHaveLength(countBeforeDeepLinkB + 1);
  });

  it("publishes Rules to community catalog and enforces anti-overwrite & out-of-sync guardrails on import", async () => {
    const ruleWorkerSqlite = new DatabaseAdapter(":memory:");
    const worker = createMarketEdgeWorker();
    const edgeEnv: MarketEdgeEnv = {
      SHARES_DB: createInMemoryD1(ruleWorkerSqlite),
      MARKET_BUCKET: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
      },
      SHARE_PUBLIC_BASE_URL: "https://market.example.com",
    };
    const edgeFetch: typeof fetch = async (input, init) =>
      worker.fetch(new Request(String(input), init), edgeEnv);

    const ruleStore = new Map<
      string,
      {
        name: string;
        content: string;
        exists: boolean;
        platformId: string;
        platformName: string;
        syncStatus?: string;
      }
    >([
      [
        "claude-global",
        {
          name: "CLAUDE.md",
          content: "# Existing Claude Rule\nKeep my manual guidelines.",
          exists: true,
          platformId: "claude",
          platformName: "Claude Code",
          syncStatus: "synced",
        },
      ],
      [
        "codex-global",
        {
          name: "AGENTS.md",
          content: "# External Modified Rule",
          exists: true,
          platformId: "codex",
          platformName: "Codex",
          syncStatus: "out-of-sync",
        },
      ],
      [
        "gemini-global",
        {
          name: "GEMINI.md",
          content: "",
          exists: false,
          platformId: "gemini",
          platformName: "Gemini CLI",
          syncStatus: "target-missing",
        },
      ],
    ]);
    const saveCalls: Array<{
      id: string;
      content: string;
      options?: { rejectOutOfSync?: boolean };
    }> = [];

    const shareService = createCommunityShareDesktopService({
      promptDB,
      skillDB,
      mcpLibrary,
      localStore: createCommunityShareLocalStore({
        secretsDir: path.join(tempRoot, "rules-store-secrets"),
      }),
      resolveEdgeBaseUrl: () => "https://market.example.com",
      fetchFn: edgeFetch,
      readRule: async (id) => {
        const found = ruleStore.get(id);
        if (!found) {
          const err = new Error(`ENOENT: ${id}`) as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        }
        return found;
      },
      listRules: async () =>
        Array.from(ruleStore.entries()).map(([id, entry]) => ({
          id: id as "claude-global",
          platformId: entry.platformId as "claude",
          platformName: entry.platformName,
          platformIcon: "Bot",
          platformDescription: "",
          name: entry.name,
          description: "",
          path: `/tmp/${entry.name}`,
          exists: entry.exists,
          group: "assistant" as const,
        })),
      saveRule: async (id, content, options) => {
        saveCalls.push({ id, content, options });
        const existing = ruleStore.get(id);
        ruleStore.set(id, {
          name: existing?.name ?? "AGENTS.md",
          content,
          exists: true,
          platformId: existing?.platformId ?? "workspace",
          platformName: existing?.platformName ?? "Workspace",
          syncStatus: "synced",
        });
      },
      createDistinctRule: async () => "project:imported-community-rule",
    });

    try {
      // 1. Publish rule to community store and verify lightweight catalog listing
      const published = await shareService.publishShare({
        kind: "rule",
        assetId: "claude-global",
        title: "Claude Clean Architecture",
        description: "Strict modular TypeScript rules",
        author: "alice",
        license: "CC-BY-4.0",
        visibility: "public",
        tags: ["claude", "architecture"],
      });
      const listed = await shareService.listCommunityShares({
        kind: "rule",
        sort: "new",
      });
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0]).toMatchObject({
        shareId: published.record.shareId,
        title: "Claude Clean Architecture",
        ruleTargetFormat: "Claude Code",
        ruleFileName: "CLAUDE.md",
      });

      // 2. Reject silent overwrite of populated target without confirmRuleOverwrite
      await expect(
        shareService.importShare({
          kind: "rule",
          shareId: published.record.shareId,
          mode: "create",
          ruleTargetId: "claude-global",
        }),
      ).rejects.toThrow(/without explicit confirmation/i);
      expect(saveCalls).toHaveLength(0);

      // 3. Reject out-of-sync external file EVEN IF confirmRuleOverwrite is true
      await expect(
        shareService.importShare({
          kind: "rule",
          shareId: published.record.shareId,
          mode: "create",
          ruleTargetId: "codex-global",
          confirmRuleOverwrite: true,
        }),
      ).rejects.toThrow(/unsynced local changes/i);
      expect(saveCalls).toHaveLength(0);

      // 4. Auto-create distinct rule succeeds with rejectOutOfSync: true without touching existing rules
      const autoImported = await shareService.importShare({
        kind: "rule",
        shareId: published.record.shareId,
        mode: "create",
      });
      expect(autoImported.assetId).toBe("project:imported-community-rule");
      expect(saveCalls[0]).toMatchObject({
        id: "project:imported-community-rule",
        options: { rejectOutOfSync: true },
      });
      expect(ruleStore.get("claude-global")?.content).toBe(
        "# Existing Claude Rule\nKeep my manual guidelines.",
      );

      // 5. Removing imported rule clears stale existingImport in preview
      ruleStore.delete("project:imported-community-rule");
      const previewAfterDelete = await shareService.fetchSharePreview(
        "rule",
        published.record.shareId,
      );
      expect(previewAfterDelete.existingImport).toBeUndefined();

      // 6. Strict mode="update" guardrails for kind="rule" (binding + target match + confirmRuleOverwrite + synced)
      const unboundBefore = ruleStore.get("claude-global")?.content;
      await expect(
        shareService.importShare({ kind: "rule", shareId: published.record.shareId, mode: "update", ruleTargetId: "claude-global" }),
      ).rejects.toThrow(/no valid community import record/i);
      await expect(
        shareService.importShare({ kind: "rule", shareId: published.record.shareId, mode: "update", ruleTargetId: "claude-global", confirmRuleOverwrite: true }),
      ).rejects.toThrow(/no valid community import record/i);
      expect(ruleStore.get("claude-global")?.content).toBe(unboundBefore);

      // Bind claude-global via confirmed create overwrite
      const confirmedOverwrite = await shareService.importShare({
        kind: "rule",
        shareId: published.record.shareId,
        mode: "create",
        ruleTargetId: "claude-global",
        confirmRuleOverwrite: true,
      });
      expect(confirmedOverwrite.assetId).toBe("claude-global");
      expect(saveCalls[1]).toMatchObject({ id: "claude-global", options: { rejectOutOfSync: true } });

      // Bound update rejects mismatched target, missing confirmRuleOverwrite, and out-of-sync target
      await expect(
        shareService.importShare({ kind: "rule", shareId: published.record.shareId, mode: "update", ruleTargetId: "gemini-global", confirmRuleOverwrite: true }),
      ).rejects.toThrow(/does not match previously imported rule/i);
      await expect(
        shareService.importShare({ kind: "rule", shareId: published.record.shareId, mode: "update", ruleTargetId: "claude-global" }),
      ).rejects.toThrow(/without explicit overwrite confirmation/i);
      ruleStore.set("claude-global", { ...ruleStore.get("claude-global")!, syncStatus: "out-of-sync" });
      await expect(
        shareService.importShare({ kind: "rule", shareId: published.record.shareId, mode: "update", ruleTargetId: "claude-global", confirmRuleOverwrite: true }),
      ).rejects.toThrow(/unsynced local changes/i);
      expect(saveCalls).toHaveLength(2);

      // Bound synced update WITH explicit confirmRuleOverwrite succeeds
      ruleStore.set("claude-global", { ...ruleStore.get("claude-global")!, syncStatus: "synced" });
      const confirmedUpdate = await shareService.importShare({
        kind: "rule",
        shareId: published.record.shareId,
        mode: "update",
        ruleTargetId: "claude-global",
        confirmRuleOverwrite: true,
      });
      expect(confirmedUpdate).toMatchObject({ assetId: "claude-global", mode: "update" });
      expect(saveCalls[2]).toMatchObject({ id: "claude-global", options: { rejectOutOfSync: true } });

      // 7. Unpublish removes rule from catalog
      await shareService.unpublishShare(published.record.shareId);
      const listedAfter = await shareService.listCommunityShares({
        kind: "rule",
      });
      expect(listedAfter.items).toHaveLength(0);
    } finally {
      ruleWorkerSqlite.close();
    }
  });
});
