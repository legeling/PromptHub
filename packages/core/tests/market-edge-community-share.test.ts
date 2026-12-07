import { describe, expect, it } from "vitest";
import { DatabaseAdapter } from "@prompthub/db";
import { createMarketEdgeWorker } from "../../../services/market-edge/src/worker";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  MarketEdgeEnv,
  R2BucketLike,
  R2PutOptionsLike,
} from "../../../services/market-edge/src/types";

const BASE_URL = "https://market.example.com";
const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const VALID_PNG_BASE64 = Buffer.from(VALID_PNG_BYTES).toString("base64");

/**
 * 将本地 SQLite 内存库包装为 `D1DatabaseLike`，用于真实 SQL 验证社区分享边缘 Worker。
 *
 * @param sqlite - 内存 SQLite 适配器实例
 * @returns 符合 D1 接口契约的数据库绑定
 * @throws {Error} 当 SQL 执行报错时透传底层异常
 */
function createSqliteD1(sqlite: DatabaseAdapter.Database): D1DatabaseLike {
  const buildStatement = (
    query: string,
    bindings: unknown[],
  ): D1PreparedStatementLike => ({
    bind: (...values: unknown[]) => buildStatement(query, values),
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
    all: async <T = Record<string, unknown>>() => {
      const rows = sqlite.all(query, ...bindings) as T[];
      return { results: rows, success: true };
    },
    run: async () => {
      const info = sqlite.run(query, ...bindings);
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });

  return {
    prepare: (query: string) => buildStatement(query, []),
    exec: async (query: string) => {
      sqlite.exec(query);
    },
  };
}

/**
 * 创建可读写内存 R2 Bucket 模拟实例，记录写入与删除键。
 *
 * @returns R2 模拟绑定与底层存储 Map
 * @throws {Error} 本函数不主动抛出异常
 */
function createWritableMemoryR2(): R2BucketLike & {
  objects: Map<string, { bytes: Uint8Array; contentType: string }>;
} {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    objects,
    get: async (key: string) => {
      const stored = objects.get(key);
      if (stored === undefined) {
        return null;
      }
      return {
        etag: `"etag-${key}"`,
        httpMetadata: { contentType: stored.contentType },
        arrayBuffer: async () => {
          const copy = new Uint8Array(stored.bytes.byteLength);
          copy.set(stored.bytes);
          return copy.buffer;
        },
        text: async () => new TextDecoder().decode(stored.bytes),
      };
    },
    put: async (
      key: string,
      value: ArrayBuffer | Uint8Array | string,
      options?: R2PutOptionsLike,
    ) => {
      let bytes: Uint8Array;
      if (typeof value === "string") {
        bytes = new TextEncoder().encode(value);
      } else if (value instanceof Uint8Array) {
        bytes = new Uint8Array(value);
      } else {
        bytes = new Uint8Array(value);
      }
      objects.set(key, {
        bytes,
        contentType: options?.httpMetadata?.contentType ?? "application/octet-stream",
      });
    },
    delete: async (keys: string | string[]) => {
      let list: string[];
      if (Array.isArray(keys)) {
        list = keys;
      } else {
        list = [keys];
      }
      for (const key of list) {
        objects.delete(key);
      }
    },
  };
}

describe("Cloudflare market-edge community shares API", () => {
  it("supports full create, media fetch, update with token verification, HTML share page, and delete with R2 cleanup", async () => {
    const sqlite = new DatabaseAdapter(":memory:");
    const r2 = createWritableMemoryR2();
    let clockMs = Date.parse("2026-12-07T02:00:00.000Z");
    const worker = createMarketEdgeWorker({ nowMs: () => clockMs });
    const env: MarketEdgeEnv = {
      MARKET_BUCKET: r2,
      SHARES_DB: createSqliteD1(sqlite),
      SHARE_ADMIN_TOKEN: "admin-moderator-secret-token-value",
      SHARE_PUBLIC_BASE_URL: BASE_URL,
    };

    try {
      const createRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/prompt`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "203.0.113.10",
          },
          body: JSON.stringify({
            title: "Code Review Checklist <script>alert(1)</script>",
            description: "Structured review prompt",
            author: "alice",
            license: "MIT",
            visibility: "public",
            tags: ["review", "quality"],
            payload: {
              kind: "prompt",
              promptType: "text",
              content: "Review this diff carefully for correctness and edge cases.",
              tags: ["review", "quality"],
            },
            media: [
              {
                filename: "cover.png",
                mimeType: "image/png",
                base64Data: VALID_PNG_BASE64,
                caption: "Preview shot",
              },
            ],
          }),
        }),
        env,
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        shareId: string;
        token: string;
        version: number;
        shareUrl: string;
        deepLinkUrl: string;
        media: Array<{ url: string; filename: string; sha256: string }>;
      };
      expect(created.shareId).toMatch(/^[a-z2-7]{12}$/);
      expect(created.token).toMatch(/^[a-f0-9]{64}$/);
      expect(created.version).toBe(1);
      expect(created.shareUrl).toBe(`${BASE_URL}/s/prompt/${created.shareId}`);
      expect(created.deepLinkUrl).toBe(`prompthub://share/prompt/${created.shareId}`);
      expect(created.media).toHaveLength(1);
      expect(r2.objects.size).toBe(1);

      // Token is NEVER stored in plaintext in D1
      const rawRow = sqlite.get(
        "SELECT token_hash FROM community_shares WHERE id = ?",
        created.shareId,
      ) as { token_hash: string };
      expect(rawRow.token_hash).not.toBe(created.token);
      expect(rawRow.token_hash).toMatch(/^[a-f0-9]{64}$/);

      // Fetch stored media image
      const mediaRes = await worker.fetch(new Request(created.media[0].url), env);
      expect(mediaRes.status).toBe(200);
      expect(mediaRes.headers.get("Content-Type")).toBe("image/png");

      // Fetch HTML share page and verify XSS escaping
      const htmlRes = await worker.fetch(new Request(created.shareUrl), env);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(html).not.toContain("<script>alert(1)</script>");
      expect(html).toContain(`prompthub://share/prompt/${created.shareId}`);

      // Wrong token on PUT returns 403
      const wrongPutRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/prompt/${created.shareId}`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer wrong-token",
          },
          body: JSON.stringify({
            title: "Tampered",
            description: "Should fail",
            author: "mallory",
            license: "MIT",
            visibility: "public",
            payload: { kind: "prompt", promptType: "text", content: "bad", tags: [] },
          }),
        }),
        env,
      );
      expect(wrongPutRes.status).toBe(403);

      // Valid token on PUT increments version
      clockMs += 5000;
      const okPutRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/prompt/${created.shareId}`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${created.token}`,
          },
          body: JSON.stringify({
            title: "Code Review Checklist v2",
            description: "Updated checklist",
            author: "alice",
            license: "MIT",
            visibility: "public",
            payload: {
              kind: "prompt",
              promptType: "text",
              content: "Updated thorough review instructions.",
              tags: ["review"],
            },
          }),
        }),
        env,
      );
      expect(okPutRes.status).toBe(200);
      const updated = (await okPutRes.json()) as { version: number; title: string };
      expect(updated.version).toBe(2);
      expect(updated.title).toBe("Code Review Checklist v2");

      // Batch ids query returns version metadata
      const batchRes = await worker.fetch(
        new Request(
          `${BASE_URL}/v1/community/shares/prompt?ids=${created.shareId}`,
        ),
        env,
      );
      expect(batchRes.status).toBe(200);
      const batchJson = (await batchRes.json()) as {
        items: Array<{ shareId: string; version: number }>;
      };
      expect(batchJson.items).toHaveLength(1);
      expect(batchJson.items[0].version).toBe(2);

      // Admin token can delete and clean up R2 media
      const deleteRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/prompt/${created.shareId}`, {
          method: "DELETE",
          headers: {
            Authorization: "Bearer admin-moderator-secret-token-value",
          },
        }),
        env,
      );
      expect(deleteRes.status).toBe(200);
      expect(r2.objects.size).toBe(0);

      const afterDeleteGet = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/prompt/${created.shareId}`),
        env,
      );
      expect(afterDeleteGet.status).toBe(404);
    } finally {
      sqlite.close();
    }
  });

  it("rejects secrets, unredacted MCP env, ad links, bad image magic bytes, and enforces hourly rate limits", async () => {
    const sqlite = new DatabaseAdapter(":memory:");
    const r2 = createWritableMemoryR2();
    const worker = createMarketEdgeWorker({
      nowMs: () => Date.parse("2026-12-07T03:00:00.000Z"),
    });
    const env: MarketEdgeEnv = {
      MARKET_BUCKET: r2,
      SHARES_DB: createSqliteD1(sqlite),
      SHARE_RATE_LIMIT_PUBLISH_PER_HOUR: "2",
      SHARE_RATE_LIMIT_INTERACTION_PER_HOUR: "2",
    };

    try {
      const secretRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/mcp`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.5",
          },
          body: JSON.stringify({
            title: "Buy now at https://spam.example.com",
            description: "Leaks key",
            author: "bob",
            license: "MIT",
            visibility: "public",
            payload: {
              kind: "mcp",
              name: "bad-mcp",
              transport: "http",
              url: "http://127.0.0.1:8080/mcp",
              envPlaceholders: {
                API_KEY: "sk-proj-secret1234567890abcdef",
              },
              inputSpecs: [],
              tags: [],
            },
            media: [
              {
                filename: "evil.png",
                mimeType: "image/png",
                base64Data: Buffer.from("<svg onload=alert(1)>").toString("base64"),
              },
            ],
          }),
        }),
        env,
      );
      expect(secretRes.status).toBe(400);
      const errJson = (await secretRes.json()) as { reasons: string[] };
      expect(errJson.reasons.length).toBeGreaterThanOrEqual(4);

      // Second request consumes remaining publish quota
      const okRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/rule`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.5",
          },
          body: JSON.stringify({
            title: "TypeScript Strict Rules",
            description: "Clean strict coding rules",
            author: "bob",
            license: "CC0-1.0",
            visibility: "public",
            payload: {
              kind: "rule",
              content: "# Strict TS\nAlways annotate return types.",
              tags: ["typescript"],
            },
          }),
        }),
        env,
      );
      expect(okRes.status).toBe(201);
      const createdRule = (await okRes.json()) as { shareId: string };

      // Third publish in same hour hits 429
      const rateLimitedRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/rule`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.5",
          },
          body: JSON.stringify({
            title: "Another Rule",
            description: "Rate limited",
            author: "bob",
            license: "CC0-1.0",
            visibility: "public",
            payload: { kind: "rule", content: "Test", tags: [] },
          }),
        }),
        env,
      );
      expect(rateLimitedRes.status).toBe(429);

      // Deduplicated anonymous likes & active-user reports
      const like1 = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/like`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.6",
          },
          body: JSON.stringify({
            kind: "rule",
            shareId: createdRule.shareId,
            deviceHash: "device-hash-0000000000000001",
          }),
        }),
        env,
      );
      expect(like1.status).toBe(200);
      expect(((await like1.json()) as { likes: number }).likes).toBe(1);

      // Repeat like from same device does not double-count
      const like2 = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/like`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.6",
          },
          body: JSON.stringify({
            kind: "rule",
            shareId: createdRule.shareId,
            deviceHash: "device-hash-0000000000000001",
          }),
        }),
        env,
      );
      expect(like2.status).toBe(200);
      expect(((await like2.json()) as { likes: number }).likes).toBe(1);

      // Third interaction in same hour hits 429
      const interact3 = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/report`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.6",
          },
          body: JSON.stringify({
            kind: "rule",
            shareId: createdRule.shareId,
            deviceHash: "device-hash-0000000000000001",
          }),
        }),
        env,
      );
      expect(interact3.status).toBe(429);
    } finally {
      sqlite.close();
    }
  });

  it("enforces per-kind payload whitelisting, versioned media updates with rollback, strict delete, streaming 413 cap, and inline media headers", async () => {
    const sqlite = new DatabaseAdapter(":memory:");
    const r2 = createWritableMemoryR2();
    const worker = createMarketEdgeWorker({
      nowMs: () => Date.parse("2026-12-07T05:00:00.000Z"),
    });
    const env: MarketEdgeEnv = {
      MARKET_BUCKET: r2,
      SHARES_DB: createSqliteD1(sqlite),
      SHARE_PUBLIC_BASE_URL: BASE_URL,
    };

    try {
      // P1 ②: extra unwhitelisted fields are stripped on storage
      const createRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/prompt`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "Clean Prompt",
            description: "Whitelist test",
            author: "alice",
            license: "MIT",
            visibility: "public",
            payload: {
              kind: "prompt",
              promptType: "text",
              content: "Summarize the pull request.",
              tags: ["pr"],
              evilInjectedField: "must-never-be-stored",
            },
            media: [
              {
                filename: "cover.png",
                mimeType: "image/png",
                base64Data: VALID_PNG_BASE64,
              },
            ],
          }),
        }),
        env,
      );
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        shareId: string;
        token: string;
        payload: Record<string, unknown>;
        media: Array<{ url: string }>;
      };
      expect("evilInjectedField" in created.payload).toBe(false);
      expect(created.media[0].url).toContain(`/${created.shareId}/v1/image-1.png`);

      // P2 ④: Media GET returns Content-Disposition: inline and verified Content-Type
      const mediaGet = await worker.fetch(new Request(created.media[0].url), env);
      expect(mediaGet.status).toBe(200);
      expect(mediaGet.headers.get("Content-Disposition")).toBe("inline");
      expect(mediaGet.headers.get("Content-Type")).toBe("image/png");

      // P1 ②: MCP inputSpecs ad link rejected by server
      const badSpecRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "MCP Spec Test",
            description: "Desc",
            author: "alice",
            license: "MIT",
            visibility: "public",
            payload: {
              kind: "mcp",
              name: "spec-mcp",
              transport: "stdio",
              command: "npx",
              inputSpecs: [
                {
                  key: "API_KEY",
                  target: "env",
                  placeholder: "${API_KEY}",
                  description: "Get key at https://promo.example.com",
                  required: true,
                  sensitive: true,
                },
              ],
              tags: [],
            },
          }),
        }),
        env,
      );
      expect(badSpecRes.status).toBe(400);

      // P1 ⑥: Updating media writes v2 key and cleans up old v1 key
      const updateRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/prompt/${created.shareId}`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${created.token}`,
          },
          body: JSON.stringify({
            title: "Clean Prompt v2",
            description: "Updated media",
            author: "alice",
            license: "MIT",
            visibility: "public",
            payload: {
              kind: "prompt",
              promptType: "text",
              content: "Updated summary prompt.",
              tags: ["pr"],
            },
            media: [
              {
                filename: "cover2.png",
                mimeType: "image/png",
                base64Data: VALID_PNG_BASE64,
              },
            ],
          }),
        }),
        env,
      );
      expect(updateRes.status).toBe(200);
      const updated = (await updateRes.json()) as { media: Array<{ url: string }> };
      expect(updated.media[0].url).toContain(`/${created.shareId}/v2/image-1.png`);
      expect(r2.objects.has(`community-shares/${created.shareId}/v2/image-1.png`)).toBe(true);
      expect(r2.objects.has(`community-shares/${created.shareId}/v1/image-1.png`)).toBe(false);

      // P1 ⑥: DELETE refuses partial delete when media exists but R2 delete binding is unavailable
      const readOnlyBucketEnv: MarketEdgeEnv = {
        ...env,
        MARKET_BUCKET: { get: r2.get },
      };
      const partialDeleteRes = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/prompt/${created.shareId}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${created.token}` },
        }),
        readOnlyBucketEnv,
      );
      expect(partialDeleteRes.status).toBe(503);
      const stillExists = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/prompt/${created.shareId}`),
        env,
      );
      expect(stillExists.status).toBe(200);

      // P1 ⑦: Unknown-length streamed body exceeding limit returns 413 immediately
      const bigStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("x".repeat(9000)));
          controller.close();
        },
      });
      const streamInit: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: bigStream,
        duplex: "half",
      };
      const streamedTooBig = await worker.fetch(
        new Request(`${BASE_URL}/v1/community/shares/like`, streamInit),
        env,
      );
      expect(streamedTooBig.status).toBe(413);
    } finally {
      sqlite.close();
    }
  });
});
