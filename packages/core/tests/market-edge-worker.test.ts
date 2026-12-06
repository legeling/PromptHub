import { describe, expect, it, vi } from "vitest";
import { createMarketEdgeWorker } from "../../../services/market-edge/src/worker";
import type {
  KVNamespaceLike,
  MarketEdgeEnv,
  R2BucketLike,
} from "../../../services/market-edge/src/types";

const BASE_WORKER_URL = "https://market-edge.example.com";
const GITHUB_RAW_BASE =
  "https://raw.githubusercontent.com/legeling/prompthub-registry/dist";

/**
 * 创建纯内存 R2 Bucket 模拟对象用于边缘 Worker 单测。
 *
 * @param {Record<string, string>} objects 对象键到字符串内容的初始映射
 * @returns {R2BucketLike} 内存 R2 Bucket 模拟实例
 * @throws {Error} 本函数不主动抛出异常
 */
function createMemoryR2(objects: Record<string, string>): R2BucketLike {
  return {
    get: async (key: string) => {
      const value = objects[key];
      if (value === undefined) {
        return null;
      }

      const bytes = new TextEncoder().encode(value);
      return {
        etag: `"etag-${key}"`,
        httpMetadata: {
          contentType: "application/json; charset=utf-8",
        },
        arrayBuffer: async () =>
          bytes.buffer.slice(
            bytes.byteOffset,
            bytes.byteOffset + bytes.byteLength,
          ),
        text: async () => value,
      };
    },
  };
}

/**
 * 创建纯内存 KV 模拟对象用于匿名热度计数与频控单测。
 *
 * @returns {KVNamespaceLike & { store: Map<string, string> }} 内存 KV 模拟实例
 * @throws {Error} 本函数不主动抛出异常
 */
function createMemoryKv(): KVNamespaceLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key: string) => {
      return store.get(key) ?? null;
    },
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe("Cloudflare market-edge Worker", () => {
  it("serves static catalog from R2 first and falls back to GitHub dist Raw without forwarding auth headers", async () => {
    const promptsJson = JSON.stringify({
      schemaVersion: 1,
      items: [
        {
          id: "cinematic-product-shot",
        },
      ],
    });
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => {
        return new Response(promptsJson, {
          status: 200,
          headers: {
            "Content-Type": "application/json",
          },
        });
      },
    );

    const worker = createMarketEdgeWorker({
      fetchFn: fetchSpy as unknown as typeof fetch,
    });

    const envWithR2: MarketEdgeEnv = {
      MARKET_BUCKET: createMemoryR2({
        "dist/prompts-index.json": promptsJson,
      }),
      GITHUB_DIST_RAW_BASE_URL: GITHUB_RAW_BASE,
    };

    const r2Response = await worker.fetch(
      new Request(`${BASE_WORKER_URL}/v1/index/prompts`),
      envWithR2,
    );
    expect(r2Response.status).toBe(200);
    expect(r2Response.headers.get("X-Market-Source")).toBe("r2");
    expect(fetchSpy).not.toHaveBeenCalled();

    const envWithoutR2: MarketEdgeEnv = {
      GITHUB_DIST_RAW_BASE_URL: GITHUB_RAW_BASE,
    };

    const fallbackResponse = await worker.fetch(
      new Request(`${BASE_WORKER_URL}/v1/index/prompts`, {
        headers: {
          Authorization: "Bearer should-never-be-forwarded",
          Cookie: "secret=1",
        },
      }),
      envWithoutR2,
    );
    expect(fallbackResponse.status).toBe(200);
    expect(fallbackResponse.headers.get("X-Market-Source")).toBe("github-raw");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const forwardedInit = fetchSpy.mock.calls[0]?.[1];
    expect(forwardedInit?.headers).toEqual({
      Accept: "*/*",
    });
    expect(forwardedInit?.redirect).toBe("manual");

    const redirectSpy = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 302,
          headers: {
            Location: "https://evil.example.com/hijack.json",
          },
        });
      },
    );
    const redirectWorker = createMarketEdgeWorker({
      fetchFn: redirectSpy as unknown as typeof fetch,
    });
    const redirectResponse = await redirectWorker.fetch(
      new Request(`${BASE_WORKER_URL}/v1/index/prompts`),
      envWithoutR2,
    );
    expect(redirectResponse.status).toBe(404);
    expect(redirectSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks path traversal and malformed encodings on media proxy and enforces upstream prefix", async () => {
    const fetchSpy = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) => {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: {
            "Content-Type": "image/png",
          },
        });
      },
    );
    const worker = createMarketEdgeWorker({
      fetchFn: fetchSpy as unknown as typeof fetch,
    });
    const env: MarketEdgeEnv = {
      GITHUB_DIST_RAW_BASE_URL: GITHUB_RAW_BASE,
    };

    const maliciousPaths = [
      "..%2F..%2Fsecrets.png",
      "prompts/demo/%2e%2e%2fsecret.png",
      "prompts/demo/a%5Cb.png",
      "prompts/demo/%252e%252e/cover.png",
      "prompts/demo/bad%00.png",
      "prompts//demo/cover.png",
    ];

    for (const badPath of maliciousPaths) {
      const response = await worker.fetch(
        new Request(`${BASE_WORKER_URL}/v1/media/${badPath}`),
        env,
      );
      expect(response.status).toBe(400);
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const validResponse = await worker.fetch(
      new Request(
        `${BASE_WORKER_URL}/v1/media/prompts/studio-shot/media/cover.png`,
      ),
      env,
    );
    expect(validResponse.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const fetchedUrl = String(fetchSpy.mock.calls[0]?.[0]);
    expect(fetchedUrl).toBe(
      `${GITHUB_RAW_BASE}/dist/media/prompts/studio-shot/media/cover.png`,
    );
  });

  it("counts anonymous installs only for allowlisted public IDs, rejects extra privacy fields, and enforces rate limit", async () => {
    const kv = createMemoryKv();
    const env: MarketEdgeEnv = {
      MARKET_BUCKET: createMemoryR2({
        "dist/prompts-index.json": JSON.stringify({
          schemaVersion: 1,
          items: [
            {
              id: "cinematic-product-shot",
            },
          ],
        }),
      }),
      MARKET_STATS_KV: kv,
      RATE_LIMIT_MAX_PER_MINUTE: "2",
    };

    const worker = createMarketEdgeWorker({
      nowMs: () => Date.parse("2026-12-06T01:00:00.000Z"),
    });

    const privacyRejected = await worker.fetch(
      new Request(`${BASE_WORKER_URL}/v1/stats/install`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          domain: "prompt",
          marketId: "cinematic-product-shot",
          userId: "should-be-rejected",
        }),
      }),
      env,
    );
    expect(privacyRejected.status).toBe(400);

    const unknownIdRejected = await worker.fetch(
      new Request(`${BASE_WORKER_URL}/v1/stats/install`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          domain: "prompt",
          marketId: "unlisted-private-prompt",
        }),
      }),
      env,
    );
    expect(unknownIdRejected.status).toBe(404);

    const firstOk = await worker.fetch(
      new Request(`${BASE_WORKER_URL}/v1/stats/install`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          domain: "prompt",
          marketId: "cinematic-product-shot",
        }),
      }),
      env,
    );
    expect(firstOk.status).toBe(200);
    expect(await firstOk.json()).toEqual({
      ok: true,
      domain: "prompt",
      marketId: "cinematic-product-shot",
      count: 1,
    });

    const secondOk = await worker.fetch(
      new Request(`${BASE_WORKER_URL}/v1/stats/install`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          domain: "prompt",
          marketId: "cinematic-product-shot",
        }),
      }),
      env,
    );
    expect(secondOk.status).toBe(200);

    const rateLimited = await worker.fetch(
      new Request(`${BASE_WORKER_URL}/v1/stats/install`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          domain: "prompt",
          marketId: "cinematic-product-shot",
        }),
      }),
      env,
    );
    expect(rateLimited.status).toBe(429);

    const popularResponse = await worker.fetch(
      new Request(`${BASE_WORKER_URL}/v1/stats/popular?domain=prompt&limit=10`),
      env,
    );
    expect(popularResponse.status).toBe(200);
    const popularBody = (await popularResponse.json()) as {
      domain: string;
      counts: Record<string, number>;
    };
    expect(popularBody.domain).toBe("prompt");
    expect(popularBody.counts["cinematic-product-shot"]).toBe(2);
  });
});
