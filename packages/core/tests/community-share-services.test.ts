import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseAdapter } from "@prompthub/db";
import {
  CommunityShareLocalStoreError,
  createCommunityShareClient,
  createCommunityShareLocalStore,
  createGitHubTopicDiscoveryService,
  exportPackageSubmissionBundle,
  inspectPackageDirectoryForShare,
  parseGitHubRepoForShare,
  withAsyncCommunityShareAssetLock,
  withSyncCommunityShareStoreLock,
  type CommunityShareLocalStore,
} from "../src/community-share";
import { scanPackageDirectoryFiles } from "../src/community-share/package-share-scanner";
import { createMarketEdgeWorker } from "../../../services/market-edge/src/worker";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  MarketEdgeEnv,
  R2BucketLike,
} from "../../../services/market-edge/src/types";

/**
 * 内存 SQLite 转 `D1DatabaseLike`，供核心客户端与 Worker 端到端联测。
 *
 * @param sqlite - 内存 SQLite 适配器
 * @returns D1 兼容接口
 * @throws {Error} 底层 SQL 异常原样抛出
 */
function wrapSqliteAsD1(sqlite: DatabaseAdapter.Database): D1DatabaseLike {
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

describe("community-share core services", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "community-share-core-"));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("persists local records with 0600 permissions and never exposes plaintext management token in public views", () => {
    const secretsDir = path.join(tempRoot, "secrets");
    const store = createCommunityShareLocalStore({ secretsDir });

    const saved = store.upsertAuthoredRecord(
      {
        shareId: "ab23cd45ef67",
        kind: "prompt",
        assetId: "prompt-1",
        version: 1,
        visibility: "public",
        title: "Daily Standup",
        author: "alice",
        license: "MIT",
        shareUrl: "https://market.example.com/s/prompt/ab23cd45ef67",
        deepLinkUrl: "prompthub://share/prompt/ab23cd45ef67",
        contentDigest: "a".repeat(64),
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
      "secret-management-token-value",
    );

    expect("token" in (saved as unknown as Record<string, unknown>)).toBe(false);
    const listed = store.listPublicRecords();
    expect(listed).toHaveLength(1);
    expect("token" in (listed[0] as unknown as Record<string, unknown>)).toBe(false);
    expect(store.getManagementToken("ab23cd45ef67")).toBe(
      "secret-management-token-value",
    );

    if (process.platform !== "win32") {
      const mode = fs.statSync(store.getFilePath()).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });

  it("end-to-end publishes, updates, previews with import state, and unpublishes against market-edge Worker", async () => {
    const sqlite = new DatabaseAdapter(":memory:");
    const worker = createMarketEdgeWorker();
    const r2: R2BucketLike = {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    };
    const env: MarketEdgeEnv = {
      SHARES_DB: wrapSqliteAsD1(sqlite),
      MARKET_BUCKET: r2,
      SHARE_PUBLIC_BASE_URL: "https://market.example.com",
    };

    const store = createCommunityShareLocalStore({
      secretsDir: path.join(tempRoot, "secrets"),
    });
    const client = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "https://market.example.com",
      localStore: store,
      fetchFn: async (input, init) => {
        const req = new Request(String(input), init);
        return worker.fetch(req, env);
      },
    });

    try {
      const published = await client.publishShare({
        kind: "rule",
        assetId: "rule-1",
        title: "Clean Architecture Rules",
        description: "Keep modules focused",
        author: "alice",
        license: "CC-BY-4.0",
        visibility: "public",
        payload: {
          kind: "rule",
          content: "# Architecture\nSeparate core domain from transport.",
          tags: ["architecture"],
        },
        media: [],
        redactions: [],
      });

      expect(published.version).toBe(1);
      expect(published.record.shareId).toMatch(/^[a-z2-7]{12}$/);
      expect(published.record.description).toBe("Keep modules focused");
      expect(published.record.tags).toEqual(["architecture"]);
      expect("token" in (published.record as unknown as Record<string, unknown>)).toBe(
        false,
      );

      // Simulate local import of v1
      store.upsertImportedSource({
        shareId: published.record.shareId,
        kind: "rule",
        assetId: "imported-rule-1",
        importedVersion: 1,
        importedAt: "2026-12-07T00:00:00.000Z",
      });

      // Author updates to v2
      const updated = await client.updateShare({
        shareId: published.record.shareId,
        kind: "rule",
        assetId: "rule-1",
        title: "Clean Architecture Rules v2",
        description: "Updated guide",
        author: "alice",
        license: "CC-BY-4.0",
        visibility: "public",
        payload: {
          kind: "rule",
          content: "# Architecture v2\nStrict boundaries.",
          tags: ["architecture"],
        },
        redactions: [],
      });
      expect(updated.version).toBe(2);

      // Remote preview detects update available (v1 -> v2)
      const preview = await client.fetchSharePreview(
        "rule",
        published.record.shareId,
      );
      expect(preview.version).toBe(2);
      expect(preview.blocked).toBe(false);
      expect(preview.existingImport).toEqual({
        assetId: "imported-rule-1",
        importedVersion: 1,
        hasUpdate: true,
      });

      // Unpublish removes remote and local authored record
      await client.unpublishShare(published.record.shareId);
      expect(store.listPublicRecords()).toHaveLength(0);
      await expect(
        client.fetchSharePreview("rule", published.record.shareId),
      ).rejects.toThrow(/not found/i);
    } finally {
      sqlite.close();
    }
  });

  it("inspects Track A Skill packages, detects GitHub repos, exports clean zip, and blocks secrets or symlinks", () => {
    const skillDir = path.join(tempRoot, "my-skill");
    fs.mkdirSync(path.join(skillDir, ".git"), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: my-skill\ndescription: Helpful skill\n---\n# Instructions\nDo great work.\n",
    );
    fs.writeFileSync(path.join(skillDir, "helper.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(skillDir, ".git", "config"), "private git");

    const inspection = inspectPackageDirectoryForShare({
      kind: "skill",
      assetId: "skill-1",
      name: "my-skill",
      description: "Helpful skill",
      packageDir: skillDir,
      sourceUrl: "https://github.com/octocat/my-skill/tree/main/skills/my-skill",
    });

    expect(inspection.blocked).toBe(false);
    expect(inspection.topicTag).toBe("prompthub-skill");
    expect(inspection.github?.owner).toBe("octocat");
    expect(inspection.github?.repo).toBe("my-skill");
    expect(inspection.github?.branch).toBe("main");
    expect(inspection.github?.subpath).toBe("skills/my-skill");
    expect(inspection.fileCount).toBe(2);

    const zipPath = path.join(tempRoot, "out", "my-skill-submission.zip");
    const exported = exportPackageSubmissionBundle({
      kind: "skill",
      assetId: "skill-1",
      name: "my-skill",
      description: "Helpful skill",
      packageDir: skillDir,
      outputPath: zipPath,
    });
    expect(exported.zipPath).toBe(zipPath);
    const entries = Object.keys(unzipSync(fs.readFileSync(zipPath)));
    expect(entries).toContain("SKILL.md");
    expect(entries).toContain("helper.ts");
    expect(entries).toContain("submission-meta.json");
    expect(entries).toContain("SUBMISSION-README.md");
    expect(entries.some((name) => name.includes(".git"))).toBe(false);

    // Adding a secret file blocks inspection and export
    fs.writeFileSync(path.join(skillDir, ".env"), "SECRET=123\n");
    const blockedInspection = inspectPackageDirectoryForShare({
      kind: "skill",
      assetId: "skill-1",
      name: "my-skill",
      packageDir: skillDir,
    });
    expect(blockedInspection.blocked).toBe(true);
    expect(() =>
      exportPackageSubmissionBundle({
        kind: "skill",
        assetId: "skill-1",
        name: "my-skill",
        packageDir: skillDir,
        outputPath: path.join(tempRoot, "blocked.zip"),
      }),
    ).toThrow(/blocked/i);

    expect(parseGitHubRepoForShare("git@github.com:foo/bar.git")?.repoUrl).toBe(
      "https://github.com/foo/bar",
    );
    expect(
      parseGitHubRepoForShare(
        "https://github.com/acme/repo",
        "release",
        "skills/weekly-format",
      ),
    ).toMatchObject({
      repoUrl: "https://github.com/acme/repo",
      owner: "acme",
      repo: "repo",
      branch: "release",
      subpath: "skills/weekly-format",
    });
    expect(
      parseGitHubRepoForShare("https://github.com/acme/repo", "release", "."),
    ).toMatchObject({
      repoUrl: "https://github.com/acme/repo",
      branch: "release",
      subpath: undefined,
    });
    expect(
      parseGitHubRepoForShare(
        "https://github.com/acme/repo/tree/release/skills/weekly-format",
        undefined,
        ".",
      ),
    ).toMatchObject({
      repoUrl: "https://github.com/acme/repo",
      branch: "release",
      subpath: "skills/weekly-format",
    });
    expect(
      parseGitHubRepoForShare(
        "https://github.com/acme/repo/tree/release/stable",
        "release/stable",
        ".",
      ),
    ).toMatchObject({
      repoUrl: "https://github.com/acme/repo",
      branch: "release/stable",
      subpath: undefined,
    });
    expect(
      parseGitHubRepoForShare(
        "https://github.com/acme/repo/tree/release/stable/skills/weekly-format",
        "release/stable",
        ".",
      ),
    ).toMatchObject({
      repoUrl: "https://github.com/acme/repo",
      branch: "release/stable",
      subpath: "skills/weekly-format",
    });
    expect(
      parseGitHubRepoForShare(
        "https://github.com/acme/repo/blob/release%2Fstable/skills/my%20skill",
        "release/stable",
        undefined,
      ),
    ).toMatchObject({
      repoUrl: "https://github.com/acme/repo",
      branch: "release/stable",
      subpath: "skills/my skill",
    });
    expect(
      parseGitHubRepoForShare(
        "https://github.com/acme/repo/tree/release%2Fstable/skills/fallback",
        undefined,
        ".",
      ),
    ).toMatchObject({
      repoUrl: "https://github.com/acme/repo",
      branch: "release/stable",
      subpath: "skills/fallback",
    });
  });

  it("discovers GitHub Topic repositories as unreviewed, caches with TTL, and reports rate limits honestly", async () => {
    let clockMs = Date.parse("2026-12-07T04:00:00.000Z");
    const fetchSpy = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          items: [
            {
              name: "awesome-skill",
              full_name: "community/awesome-skill",
              html_url: "https://github.com/community/awesome-skill",
              description: "Community skill",
              default_branch: "main",
              stargazers_count: 42,
              topics: ["prompthub-skill"],
              owner: { login: "community" },
              license: { spdx_id: "MIT" },
              updated_at: "2026-12-06T00:00:00Z",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const service = createGitHubTopicDiscoveryService({
      cacheDir: path.join(tempRoot, "cache"),
      ttlMs: 60_000,
      nowMs: () => clockMs,
      fetchFn: fetchSpy as unknown as typeof fetch,
    });

    const first = await service.discover("skill");
    expect(first.fromCache).toBe(false);
    expect(first.stale).toBe(false);
    expect(first.rateLimited).toBe(false);
    expect(first.items).toHaveLength(1);
    expect(first.items[0].trust).toBe("unreviewed");
    expect(first.items[0].sourceTopic).toBe("prompthub-skill");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Within TTL uses cache without calling GitHub
    const second = await service.discover("skill");
    expect(second.fromCache).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // After TTL expires, HTTP 403 rate limit returns honest stale + rateLimited flag
    clockMs += 120_000;
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: { "X-RateLimit-Reset": "1796620000" },
      }),
    );
    const rateLimited = await service.discover("skill");
    expect(rateLimited.rateLimited).toBe(true);
    expect(rateLimited.stale).toBe(true);
    expect(rateLimited.items).toHaveLength(1);
    expect(rateLimited.rateLimitResetAt).toBeDefined();
    expect(rateLimited.error).toContain("rate limit");

    // P2 ③: Tampered disk cache trust is forced back to unreviewed
    const cacheFile = path.join(tempRoot, "cache", "community-github-topic-skill.json");
    const rawCache = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as {
      fetchedAtMs: number;
      items: Array<Record<string, unknown>>;
    };
    rawCache.items[0].trust = "curated";
    fs.writeFileSync(cacheFile, JSON.stringify(rawCache), "utf8");

    const freshService = createGitHubTopicDiscoveryService({
      cacheDir: path.join(tempRoot, "cache"),
      ttlMs: 600_000,
      nowMs: () => rawCache.fetchedAtMs + 1_000,
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    const fromTamperedDisk = await freshService.discover("skill");
    expect(fromTamperedDisk.items[0].trust).toBe("unreviewed");

    // P2 ③: HTTP 200 response missing items array is treated as malformed and preserves cache
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ total_count: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const malformed = await freshService.discover("skill", { forceRefresh: true });
    expect(malformed.stale).toBe(true);
    expect(malformed.error).toContain("Malformed");
    expect(malformed.items).toHaveLength(1);
  });

  it("enforces HTTPS transport, binds management token to serviceOrigin, verifies remote identity, and blocks hardlinks and extensionless secrets", async () => {
    const store = createCommunityShareLocalStore({
      secretsDir: path.join(tempRoot, "secrets"),
    });

    // P1 ④: Reject non-loopback plain HTTP
    const insecureClient = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "http://evil-remote.example.com",
      localStore: store,
      fetchFn: async () => new Response("{}", { status: 200 }),
    });
    await expect(
      insecureClient.fetchSharePreview("prompt", "ab23cd45ef67"),
    ).rejects.toThrow(/HTTPS/i);

    // P1 ④: Reject sending management token when serviceOrigin changes
    store.upsertAuthoredRecord(
      {
        shareId: "ab23cd45ef67",
        kind: "rule",
        assetId: "r1",
        version: 1,
        visibility: "public",
        title: "Origin Bound",
        author: "alice",
        license: "MIT",
        shareUrl: "https://origin-a.example.com/s/rule/ab23cd45ef67",
        deepLinkUrl: "prompthub://share/rule/ab23cd45ef67",
        serviceOrigin: "https://origin-a.example.com",
        contentDigest: "a".repeat(64),
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
      "origin-bound-token",
    );
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    const switchedOriginClient = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "https://origin-b.example.com",
      localStore: store,
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    await expect(
      switchedOriginClient.unpublishShare("ab23cd45ef67"),
    ).rejects.toThrow(/mismatched service origin/i);
    expect(fetchSpy).not.toHaveBeenCalled();

    // P1 ⑧: Reject mismatched remote shareId/kind on preview
    const spoofedClient = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "https://origin-a.example.com",
      localStore: store,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            shareId: "zzzz22223333",
            kind: "rule",
            version: 1,
            title: "Spoofed",
            description: "",
            author: "mallory",
            license: "MIT",
            visibility: "public",
            trust: "unreviewed",
            shareUrl: "https://origin-a.example.com/s/rule/zzzz22223333",
            deepLinkUrl: "prompthub://share/rule/zzzz22223333",
            payload: { kind: "rule", content: "hi", tags: [] },
            media: [],
            uses: 0,
            likes: 0,
            createdAt: "2026-12-07T00:00:00.000Z",
            updatedAt: "2026-12-07T00:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    await expect(
      spoofedClient.fetchSharePreview("rule", "ab23cd45ef67"),
    ).rejects.toThrow(/identity mismatch/i);

    // P1 ⑤: Extensionless file secret & hardlink file both blocked
    const skillDir = path.join(tempRoot, "toctou-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: toctou-skill\ndescription: Test\n---\n# Body\n",
    );
    const secretVal = ["sk", "proj", "abcdef1234567890abcdef"].join("-");
    fs.writeFileSync(
      path.join(skillDir, "Makefile"),
      `deploy:\n\techo ${secretVal}\n`,
    );
    const extlessInspection = inspectPackageDirectoryForShare({
      kind: "skill",
      assetId: "s-extless",
      name: "toctou-skill",
      packageDir: skillDir,
    });
    expect(extlessInspection.blocked).toBe(true);
    fs.rmSync(path.join(skillDir, "Makefile"));

    // External hardlink inside package dir is rejected
    const outsideFile = path.join(tempRoot, "outside-secret.txt");
    fs.writeFileSync(outsideFile, "external data");
    fs.linkSync(outsideFile, path.join(skillDir, "hardlinked.txt"));
    const hardlinkInspection = inspectPackageDirectoryForShare({
      kind: "skill",
      assetId: "s-hardlink",
      name: "toctou-skill",
      packageDir: skillDir,
    });
    expect(hardlinkInspection.blocked).toBe(true);
    expect(hardlinkInspection.blockingReasons.join(" ")).toContain("硬链接");

    // Patch 2: PUT and DELETE management requests explicitly pass redirect: "error"
    const redirectChecks: Array<{ method?: string; redirect?: RequestRedirect }> = [];
    const redirectClient = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "https://origin-a.example.com",
      localStore: store,
      fetchFn: async (_input, init) => {
        redirectChecks.push({ method: init?.method, redirect: init?.redirect });
        return new Response(
          JSON.stringify({
            version: 2,
            shareUrl: "https://origin-a.example.com/s/rule/ab23cd45ef67",
            deepLinkUrl: "prompthub://share/rule/ab23cd45ef67",
            updatedAt: "2026-12-07T00:00:00.000Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    await redirectClient.updateShare({
      shareId: "ab23cd45ef67",
      kind: "rule",
      assetId: "r1",
      title: "Updated",
      description: "",
      author: "alice",
      license: "MIT",
      visibility: "public",
      payload: { kind: "rule", content: "# Updated", tags: [] },
      redactions: [],
    });
    await redirectClient.unpublishShare("ab23cd45ef67");
    expect(redirectChecks).toEqual([
      { method: "PUT", redirect: "error" },
      { method: "DELETE", redirect: "error" },
    ]);

    // Patch 3: Oversized file is blocked at lstat time before readFileSync is called
    const oversizedDir = path.join(tempRoot, "oversized-pkg");
    fs.mkdirSync(oversizedDir, { recursive: true });
    const bigFile = path.join(oversizedDir, "big.bin");
    fs.writeFileSync(bigFile, Buffer.alloc(2048, 0x41));
    const readSpy = vi.spyOn(fs, "readFileSync");
    const scanResult = scanPackageDirectoryFiles(oversizedDir, 1024);
    expect(scanResult.sizeLimitExceeded).toBe(true);
    expect(scanResult.files).toHaveLength(0);
    expect(
      readSpy.mock.calls.some((call) => String(call[0]) === bigFile),
    ).toBe(false);
    readSpy.mockRestore();
  });

  it("strictly requires reported === true for abuse reports and rejects legacy Worker responses missing reported", async () => {
    const store = createCommunityShareLocalStore({
      secretsDir: path.join(tempRoot, "secrets-report"),
    });
    const deviceHash = store.getOrCreateDeviceHash();

    // Legacy Worker returns { ok: true, uses: 15 } without reported: true -> must throw
    const legacyClient = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "https://market.example.com",
      localStore: store,
      fetchFn: async () =>
        new Response(JSON.stringify({ ok: true, uses: 15 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    await expect(
      legacyClient.reportShareAbuse(
        "prompt",
        "ab23cd45ef67",
        deviceHash,
        "spam content",
      ),
    ).rejects.toThrow(/did not confirm abuse report/i);

    // Explicit reported: false -> must throw
    const rejectedClient = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "https://market.example.com",
      localStore: store,
      fetchFn: async () =>
        new Response(JSON.stringify({ ok: true, reported: false, reports: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    await expect(
      rejectedClient.reportShareAbuse(
        "mcp",
        "ab23cd45ef67",
        deviceHash,
        "suspicious command",
      ),
    ).rejects.toThrow(/did not confirm abuse report/i);

    // New Worker returns { ok: true, reported: true, reports: 2 } -> succeeds
    const confirmedClient = createCommunityShareClient({
      resolveEdgeBaseUrl: () => "https://market.example.com",
      localStore: store,
      fetchFn: async () =>
        new Response(JSON.stringify({ ok: true, reported: true, reports: 2 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    await expect(
      confirmedClient.reportShareAbuse(
        "mcp",
        "ab23cd45ef67",
        deviceHash,
        "suspicious command",
        "extra context",
      ),
    ).resolves.toEqual({ reported: true, reports: 2 });
  });

  it("blocks publish before sending HTTP when secrets dir is read-only and auto-rolls back remote share if local persist fails mid-flight", async () => {
    const sqlite = new DatabaseAdapter(":memory:");
    const worker = createMarketEdgeWorker();
    const r2: R2BucketLike = {
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    };
    const env: MarketEdgeEnv = {
      SHARES_DB: wrapSqliteAsD1(sqlite),
      MARKET_BUCKET: r2,
      SHARE_PUBLIC_BASE_URL: "https://market.example.com",
    };

    try {
      // 1. Pre-flight read-only secrets directory must fail before any HTTP request
      if (process.platform !== "win32") {
        const readOnlySecrets = path.join(tempRoot, "ro-secrets");
        fs.mkdirSync(readOnlySecrets, { recursive: true, mode: 0o700 });
        fs.chmodSync(readOnlySecrets, 0o500);
        let fetchCalls = 0;
        const roStore = createCommunityShareLocalStore({
          secretsDir: readOnlySecrets,
        });
        const roClient = createCommunityShareClient({
          resolveEdgeBaseUrl: () => "https://market.example.com",
          localStore: roStore,
          fetchFn: async (input, init) => {
            fetchCalls += 1;
            return worker.fetch(new Request(String(input), init), env);
          },
        });
        try {
          await expect(
            roClient.publishShare({
              kind: "rule",
              assetId: "rule-ro",
              title: "ReadOnly Rule",
              description: "Should fail before POST",
              author: "alice",
              license: "MIT",
              visibility: "public",
              payload: { kind: "rule", content: "# Clean rule\n", tags: ["ro"] },
              media: [],
              redactions: [],
            }),
          ).rejects.toBeInstanceOf(CommunityShareLocalStoreError);
          expect(fetchCalls).toBe(0);
        } finally {
          fs.chmodSync(readOnlySecrets, 0o700);
        }
      }

      // 2. Mid-flight local persist failure after POST succeeds must auto-DELETE remote share
      const baseStore = createCommunityShareLocalStore({
        secretsDir: path.join(tempRoot, "rollback-secrets"),
      });
      const failingStore: CommunityShareLocalStore = {
        ...baseStore,
        upsertAuthoredRecord: () => {
          throw new CommunityShareLocalStoreError("Simulated EACCES during persist");
        },
      };
      const methodsSeen: string[] = [];
      let capturedToken = "";
      const rollbackClient = createCommunityShareClient({
        resolveEdgeBaseUrl: () => "https://market.example.com",
        localStore: failingStore,
        fetchFn: async (input, init) => {
          methodsSeen.push(init?.method ?? "GET");
          const res = await worker.fetch(new Request(String(input), init), env);
          if ((init?.method ?? "GET") === "POST") {
            const clone = (await res.clone().json()) as { token?: string };
            capturedToken = clone.token ?? "";
          }
          return res;
        },
      });

      let caughtRollback: unknown;
      try {
        await rollbackClient.publishShare({
          kind: "rule",
          assetId: "rule-midflight",
          title: "Midflight Failure Rule",
          description: "Triggers rollback",
          author: "alice",
          license: "MIT",
          visibility: "public",
          payload: { kind: "rule", content: "# Midflight rule\n", tags: [] },
          media: [],
          redactions: [],
        });
      } catch (err) {
        caughtRollback = err;
      }

      expect(caughtRollback).toBeInstanceOf(CommunityShareLocalStoreError);
      const rollbackErr = caughtRollback as CommunityShareLocalStoreError;
      expect(rollbackErr.rollbackStatus).toBe("rolled_back");
      expect(rollbackErr.remoteShareId).toMatch(/^[a-z2-7]{12}$/);
      expect(capturedToken.length).toBeGreaterThan(0);
      expect(rollbackErr.message).not.toContain(capturedToken);
      expect(methodsSeen).toEqual(["POST", "DELETE"]);
      // Remote share must have been deleted so no orphan remains
      const listAfterRollback = await rollbackClient.listCommunityShares({
        kind: "rule",
      });
      expect(listAfterRollback.items).toHaveLength(0);

      // 3. Mid-flight persist failure where rollback DELETE also fails must report honest status without leaking token
      const failedRollbackClient = createCommunityShareClient({
        resolveEdgeBaseUrl: () => "https://market.example.com",
        localStore: failingStore,
        fetchFn: async (input, init) => {
          if ((init?.method ?? "GET") === "DELETE") {
            return new Response(JSON.stringify({ error: "Service unavailable" }), {
              status: 503,
              headers: { "Content-Type": "application/json" },
            });
          }
          const res = await worker.fetch(new Request(String(input), init), env);
          if ((init?.method ?? "GET") === "POST") {
            const clone = (await res.clone().json()) as { token?: string };
            capturedToken = clone.token ?? "";
          }
          return res;
        },
      });

      let caughtFailedRollback: unknown;
      try {
        await failedRollbackClient.publishShare({
          kind: "rule",
          assetId: "rule-rollback-fail",
          title: "Rollback Fail Rule",
          description: "DELETE fails too",
          author: "alice",
          license: "MIT",
          visibility: "public",
          payload: { kind: "rule", content: "# Rollback fail\n", tags: [] },
          media: [],
          redactions: [],
        });
      } catch (err) {
        caughtFailedRollback = err;
      }
      expect(caughtFailedRollback).toBeInstanceOf(CommunityShareLocalStoreError);
      const failedErr = caughtFailedRollback as CommunityShareLocalStoreError;
      expect(failedErr.rollbackStatus).toBe("rollback_failed");
      expect(failedErr.remoteShareId).toMatch(/^[a-z2-7]{12}$/);
      expect(failedErr.remoteShareUrl).toContain(failedErr.remoteShareId!);
      expect(failedErr.message).not.toContain(capturedToken);
    } finally {
      sqlite.close();
    }
  });

  it("reclaims stale store and asset locks across dual-SIGKILL (dead lock + dead reclaim gate) while preserving malformed locks", async () => {
    const spawnDeadPid = (): number => {
      const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      if (typeof child.pid !== "number" || child.pid <= 0) {
        throw new Error("Failed to obtain exited child pid");
      }
      return child.pid;
    };

    const secretsDir = path.join(tempRoot, "dual-sigkill-secrets");
    const lockDir = path.join(secretsDir, ".community-share-locks");
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });

    // 1. Store lock: dead owner + dead first reclaimer gate -> new callers reclaim cleanly
    const deadOwnerPid = spawnDeadPid();
    const deadReclaimerPid = spawnDeadPid();
    const staleStoreLeaseId = "11111111-1111-4111-8111-111111111111";
    const staleGateLeaseId = "22222222-2222-4222-8222-222222222222";
    const storeLockPath = path.join(lockDir, "community-shares.store.lock");
    const storeGatePath = path.join(lockDir, `.reclaim-${staleStoreLeaseId}.lock`);
    fs.writeFileSync(
      storeLockPath,
      JSON.stringify({
        version: 1,
        kind: "lock",
        scope: "store",
        pid: deadOwnerPid,
        hostname: os.hostname(),
        leaseId: staleStoreLeaseId,
        acquiredAt: new Date().toISOString(),
      }),
      "utf8",
    );
    fs.writeFileSync(
      storeGatePath,
      JSON.stringify({
        version: 1,
        kind: "reclaim-gate",
        scope: "store:reclaim",
        staleLeaseId: staleStoreLeaseId,
        pid: deadReclaimerPid,
        hostname: os.hostname(),
        leaseId: staleGateLeaseId,
        acquiredAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const storeResult = withSyncCommunityShareStoreLock(
      secretsDir,
      () => "reclaimed-store-ok",
      2_000,
    );
    expect(storeResult).toBe("reclaimed-store-ok");
    expect(fs.existsSync(storeLockPath)).toBe(false);
    expect(fs.existsSync(storeGatePath)).toBe(false);

    // 2. Asset lock: dead owner + dead first reclaimer gate -> concurrent callers serialize cleanly without blocking
    const assetKind = "rule" as const;
    const assetId = "file:/tmp/dual-sigkill-rule.mdc";
    const cryptoMod = await import("node:crypto");
    const digest = cryptoMod
      .createHash("sha256")
      .update(`${assetKind}\u0000${assetId}`)
      .digest("hex")
      .slice(0, 32);
    const assetLockPath = path.join(lockDir, `asset-${digest}.lock`);
    const staleAssetLeaseId = "33333333-3333-4333-8333-333333333333";
    const staleAssetGateId = "44444444-4444-4444-8444-444444444444";
    const assetGatePath = path.join(lockDir, `.reclaim-${staleAssetLeaseId}.lock`);
    fs.writeFileSync(
      assetLockPath,
      JSON.stringify({
        version: 1,
        kind: "lock",
        scope: `asset:${assetKind}:${digest}`,
        pid: spawnDeadPid(),
        hostname: os.hostname(),
        leaseId: staleAssetLeaseId,
        acquiredAt: new Date().toISOString(),
      }),
      "utf8",
    );
    fs.writeFileSync(
      assetGatePath,
      JSON.stringify({
        version: 1,
        kind: "reclaim-gate",
        scope: `asset:${assetKind}:${digest}:reclaim`,
        staleLeaseId: staleAssetLeaseId,
        pid: spawnDeadPid(),
        hostname: os.hostname(),
        leaseId: staleAssetGateId,
        acquiredAt: new Date().toISOString(),
      }),
      "utf8",
    );

    let activeCount = 0;
    let maxActiveCount = 0;
    const [r1, r2] = await Promise.all([
      withAsyncCommunityShareAssetLock(
        secretsDir,
        assetKind,
        assetId,
        async () => {
          activeCount += 1;
          maxActiveCount = Math.max(maxActiveCount, activeCount);
          await new Promise((resolve) => setTimeout(resolve, 40));
          activeCount -= 1;
          return "first";
        },
        2_000,
      ),
      withAsyncCommunityShareAssetLock(
        secretsDir,
        assetKind,
        assetId,
        async () => {
          activeCount += 1;
          maxActiveCount = Math.max(maxActiveCount, activeCount);
          await new Promise((resolve) => setTimeout(resolve, 40));
          activeCount -= 1;
          return "second";
        },
        2_000,
      ),
    ]);
    expect([r1, r2].sort()).toEqual(["first", "second"]);
    expect(maxActiveCount).toBe(1);
    expect(fs.existsSync(assetLockPath)).toBe(false);
    expect(fs.existsSync(assetGatePath)).toBe(false);

    // 3. Fail-closed: malformed lock file must NOT be deleted or bypassed
    const malformedSecrets = path.join(tempRoot, "malformed-lock-secrets");
    const malformedLockDir = path.join(malformedSecrets, ".community-share-locks");
    fs.mkdirSync(malformedLockDir, { recursive: true, mode: 0o700 });
    const malformedPath = path.join(malformedLockDir, "community-shares.store.lock");
    fs.writeFileSync(malformedPath, "{not-json", "utf8");
    expect(() =>
      withSyncCommunityShareStoreLock(malformedSecrets, () => "nope", 120),
    ).toThrow(CommunityShareLocalStoreError);
    expect(fs.readFileSync(malformedPath, "utf8")).toBe("{not-json");

    // 4. Fail-closed: invalid PIDs (0, -1, 0.5) on main lock OR reclaim gate must reject and preserve inode & bytes
    for (const badPid of [0, -1, 0.5]) {
      const badSecrets = path.join(tempRoot, `bad-pid-${String(badPid)}`);
      const badLockDir = path.join(badSecrets, ".community-share-locks");
      fs.mkdirSync(badLockDir, { recursive: true, mode: 0o700 });

      // Store main lock with invalid PID
      const badStoreLockPath = path.join(badLockDir, "community-shares.store.lock");
      const badStoreBytes = JSON.stringify({
        version: 1,
        kind: "lock",
        scope: "store",
        pid: badPid,
        hostname: os.hostname(),
        leaseId: "55555555-5555-4555-8555-555555555555",
        acquiredAt: new Date().toISOString(),
      });
      fs.writeFileSync(badStoreLockPath, badStoreBytes, "utf8");
      const storeStatBefore = fs.lstatSync(badStoreLockPath);
      let storeCallbackEntered = false;
      expect(() =>
        withSyncCommunityShareStoreLock(
          badSecrets,
          () => {
            storeCallbackEntered = true;
            return "bad";
          },
          100,
        ),
      ).toThrow(CommunityShareLocalStoreError);
      expect(storeCallbackEntered).toBe(false);
      const storeStatAfter = fs.lstatSync(badStoreLockPath);
      expect(storeStatAfter.dev).toBe(storeStatBefore.dev);
      expect(storeStatAfter.ino).toBe(storeStatBefore.ino);
      expect(fs.readFileSync(badStoreLockPath, "utf8")).toBe(badStoreBytes);

      // Asset lock with valid dead owner + reclaim gate with invalid PID
      const badAssetId = `file:/tmp/bad-pid-rule-${String(badPid)}.mdc`;
      const badDigest = cryptoMod
        .createHash("sha256")
        .update(`rule\u0000${badAssetId}`)
        .digest("hex")
        .slice(0, 32);
      const deadMainLease = "66666666-6666-4666-8666-666666666666";
      const badAssetMainPath = path.join(badLockDir, `asset-${badDigest}.lock`);
      const badAssetGatePath = path.join(badLockDir, `.reclaim-${deadMainLease}.lock`);
      const badAssetMainBytes = JSON.stringify({
        version: 1,
        kind: "lock",
        scope: `asset:rule:${badDigest}`,
        pid: spawnDeadPid(),
        hostname: os.hostname(),
        leaseId: deadMainLease,
        acquiredAt: new Date().toISOString(),
      });
      const badAssetGateBytes = JSON.stringify({
        version: 1,
        kind: "reclaim-gate",
        scope: `asset:rule:${badDigest}:reclaim`,
        staleLeaseId: deadMainLease,
        pid: badPid,
        hostname: os.hostname(),
        leaseId: "77777777-7777-4777-8777-777777777777",
        acquiredAt: new Date().toISOString(),
      });
      fs.writeFileSync(badAssetMainPath, badAssetMainBytes, "utf8");
      fs.writeFileSync(badAssetGatePath, badAssetGateBytes, "utf8");
      const gateStatBefore = fs.lstatSync(badAssetGatePath);
      const mainStatBefore = fs.lstatSync(badAssetMainPath);
      let assetCallbackEntered = false;
      await expect(
        withAsyncCommunityShareAssetLock(
          badSecrets,
          "rule",
          badAssetId,
          async () => {
            assetCallbackEntered = true;
            return "bad";
          },
          100,
        ),
      ).rejects.toBeInstanceOf(CommunityShareLocalStoreError);
      expect(assetCallbackEntered).toBe(false);
      expect(fs.lstatSync(badAssetGatePath).ino).toBe(gateStatBefore.ino);
      expect(fs.readFileSync(badAssetGatePath, "utf8")).toBe(badAssetGateBytes);
      expect(fs.lstatSync(badAssetMainPath).ino).toBe(mainStatBefore.ino);
      expect(fs.readFileSync(badAssetMainPath, "utf8")).toBe(badAssetMainBytes);
    }

    // 5. Dead .tmp- lock files from exited local processes are cleaned on top-level acquire, while live/foreign/malformed .tmp- are preserved
    const tmpSecrets = path.join(tempRoot, "dead-tmp-secrets");
    const tmpLockDir = path.join(tmpSecrets, ".community-share-locks");
    fs.mkdirSync(tmpLockDir, { recursive: true, mode: 0o700 });
    const deadTmpPid = spawnDeadPid();
    const deadStoreTmp = path.join(
      tmpLockDir,
      `.tmp-community-shares.store.lock-${deadTmpPid}-88888888-8888-4888-8888-888888888888`,
    );
    const deadGateTmp = path.join(
      tmpLockDir,
      `.tmp-.reclaim-11111111-1111-4111-8111-111111111111.lock-${deadTmpPid}-99999999-9999-4999-8999-999999999999`,
    );
    const liveTmp = path.join(
      tmpLockDir,
      `.tmp-community-shares.store.lock-${process.pid}-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`,
    );
    const foreignTmp = path.join(
      tmpLockDir,
      `.tmp-community-shares.store.lock-${deadTmpPid}-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`,
    );
    const malformedTmp = path.join(
      tmpLockDir,
      `.tmp-community-shares.store.lock-${deadTmpPid}-cccccccc-cccc-4ccc-8ccc-cccccccccccc`,
    );
    fs.writeFileSync(
      deadStoreTmp,
      JSON.stringify({
        version: 1,
        kind: "lock",
        scope: "store",
        pid: deadTmpPid,
        hostname: os.hostname(),
        leaseId: "88888888-8888-4888-8888-888888888888",
        acquiredAt: new Date().toISOString(),
      }),
    );
    fs.writeFileSync(
      deadGateTmp,
      JSON.stringify({
        version: 1,
        kind: "reclaim-gate",
        scope: "store:reclaim",
        staleLeaseId: "11111111-1111-4111-8111-111111111111",
        pid: deadTmpPid,
        hostname: os.hostname(),
        leaseId: "99999999-9999-4999-8999-999999999999",
        acquiredAt: new Date().toISOString(),
      }),
    );
    fs.writeFileSync(
      liveTmp,
      JSON.stringify({
        version: 1,
        kind: "lock",
        scope: "store",
        pid: process.pid,
        hostname: os.hostname(),
        leaseId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        acquiredAt: new Date().toISOString(),
      }),
    );
    fs.writeFileSync(
      foreignTmp,
      JSON.stringify({
        version: 1,
        kind: "lock",
        scope: "store",
        pid: deadTmpPid,
        hostname: "other-host.invalid",
        leaseId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        acquiredAt: new Date().toISOString(),
      }),
    );
    fs.writeFileSync(malformedTmp, "{broken-tmp");

    expect(withSyncCommunityShareStoreLock(tmpSecrets, () => "cleaned", 1_000)).toBe(
      "cleaned",
    );
    expect(fs.existsSync(deadStoreTmp)).toBe(false);
    expect(fs.existsSync(deadGateTmp)).toBe(false);
    expect(fs.existsSync(liveTmp)).toBe(true);
    expect(fs.existsSync(foreignTmp)).toBe(true);
    expect(fs.existsSync(malformedTmp)).toBe(true);
  });
});
