import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentUsageQuota } from "@prompthub/shared/types";
import type { AntigravityLocalUsageResult } from "../../../src/main/services/agent-usage-antigravity-local";
import { createAgentUsageService } from "../../../src/main/services/agent-usage-service";
import type { KimiOAuthTokenService } from "../../../src/main/services/kimi-oauth-token-service";

const HOME = "/Users/tester";
const KIMI_ROOT = "/Users/tester/.kimi-code";
const INITIAL_CLOCK = 1_800_000_000_000;

const KIMI_TOKEN = "kimi-access-token-for-tests";
const ANTIGRAVITY_TOKEN = "antigravity-access-token-for-tests";
const GEMINI_TOKEN = "gemini-access-token-for-tests";
const COPILOT_TOKEN = "ghu_copilot-token-for-tests";

const ANTIGRAVITY_TOKEN_PATH = path.join(
  HOME,
  ".gemini",
  "antigravity-cli",
  "antigravity-oauth-token",
);
const GEMINI_CREDENTIALS_PATH = path.join(HOME, ".gemini", "oauth_creds.json");
const GH_HOSTS_PATH = path.join(HOME, ".config", "gh", "hosts.yml");
const COPILOT_HOSTS_PATH = path.join(
  HOME,
  ".config",
  "github-copilot",
  "hosts.json",
);

interface Harness {
  service: ReturnType<typeof createAgentUsageService>;
  fetchImpl: ReturnType<typeof vi.fn>;
  antigravityLocalGetUsage: ReturnType<typeof vi.fn>;
  commandRunner: {
    resolve: ReturnType<typeof vi.fn>;
    run: ReturnType<typeof vi.fn>;
  };
  setFile: (filePath: string, raw: string | null) => void;
  setDir: (dirPath: string, entries: string[] | null) => void;
}

// The fetch mock only needs the Response surface the service consumes;
// the cast keeps the fixture minimal without pulling in a full Response.
function fakeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function createHarness(
  options: {
    platform?: NodeJS.Platform;
    antigravityLocalResult?: AntigravityLocalUsageResult;
    kimiOAuthTokenService?: KimiOAuthTokenService;
    pathExists?: boolean;
  } = {},
): Harness {
  const files = new Map<string, string>();
  const dirs = new Map<string, string[]>();
  const fetchImpl = vi.fn();
  const commandRunner = {
    resolve: vi.fn(async () => null),
    run: vi.fn(async () => ({ stdout: "", stderr: "" })),
  };
  const readFile = vi.fn(async (filePath: string): Promise<string> => {
    const raw = files.get(filePath);
    if (raw === undefined) throw new Error("ENOENT");
    return raw;
  });
  const readDir = vi.fn(async (dirPath: string): Promise<string[]> => {
    const entries = dirs.get(dirPath);
    if (entries === undefined) throw new Error("ENOENT");
    return entries;
  });
  const antigravityLocalGetUsage = vi.fn(
    async (): Promise<AntigravityLocalUsageResult> =>
      options.antigravityLocalResult ?? { kind: "not-running" },
  );
  const service = createAgentUsageService({
    resolveConfigRoot: (agentId: string) => {
      const roots: Record<string, string> = {
        kimi: KIMI_ROOT,
        antigravity: "/Users/tester/.config/antigravity",
        gemini: "/Users/tester/.gemini",
        copilot: "/Users/tester/.config/github-copilot",
      };
      const root = roots[agentId];
      if (!root) throw new Error(`Unknown Agent platform: ${agentId}`);
      return root;
    },
    fetchImpl: fetchImpl as unknown as typeof fetch,
    commandRunner,
    readFile,
    readDir,
    pathExists: vi.fn(async () => options.pathExists ?? true),
    now: () => INITIAL_CLOCK,
    homeDir: HOME,
    platform: options.platform ?? "linux",
    antigravityLocalClient: {
      getUsage: antigravityLocalGetUsage,
    },
    kimiOAuthTokenService: options.kimiOAuthTokenService,
  });
  return {
    service,
    fetchImpl,
    antigravityLocalGetUsage,
    commandRunner,
    setFile: (filePath, raw) => {
      if (raw === null) files.delete(filePath);
      else files.set(filePath, raw);
    },
    setDir: (dirPath, entries) => {
      if (entries === null) dirs.delete(dirPath);
      else dirs.set(dirPath, entries);
    },
  };
}

function expectNoTokenLeak(value: unknown, token: string): void {
  expect(JSON.stringify(value)).not.toContain(token);
}

function metricById(quota: AgentUsageQuota, id: string) {
  return quota.metrics.find((metric) => metric.id === id);
}

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function kimiCredentialsPayload(
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    access_token: KIMI_TOKEN,
    expires_at: "2027-06-01T00:00:00.000Z",
    ...overrides,
  });
}

function kimiUsagePayload(overrides: Record<string, unknown> = {}) {
  return {
    usage: {
      limit: 100,
      remaining: 58,
      resetTime: "2027-01-15T00:00:00.000Z",
    },
    limits: [
      {
        detail: {
          limit: 50,
          remaining: 40,
          resetTime: "2027-01-08T12:00:00.000Z",
        },
        window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      },
    ],
    totalQuota: { limit: 999, remaining: 999 },
    user: { membership: { level: "LEVEL_INTERMEDIATE" } },
    ...overrides,
  };
}

describe("Agent usage service (Kimi adapter)", () => {
  describe("credential resolution", () => {
    it("queries quota with an access token renewed by the current Kimi credential service", async () => {
      const getAccessToken = vi.fn().mockResolvedValue({
        kind: "ok",
        accessToken: "renewed-kimi-access-token",
      });
      const h = createHarness({
        kimiOAuthTokenService: { getAccessToken },
      });
      h.fetchImpl.mockResolvedValue(fakeResponse(200, kimiUsagePayload()));

      const quota = await h.service.getUsage("kimi");

      expect(quota.status).toBe("ok");
      expect(getAccessToken).toHaveBeenCalledWith(KIMI_ROOT);
      expect(h.fetchImpl).toHaveBeenCalledWith(
        "https://api.kimi.com/coding/v1/usages",
        expect.objectContaining({
          headers: { Authorization: "Bearer renewed-kimi-access-token" },
        }),
      );
    });

    it("keeps Kimi renewal failures explicit and sanitized", async () => {
      const h = createHarness({
        kimiOAuthTokenService: {
          getAccessToken: vi.fn().mockResolvedValue({
            kind: "unavailable",
            errorCode: "credential-write-error",
          }),
        },
      });

      const quota = await h.service.getUsage("kimi");

      expect(quota).toMatchObject({
        status: "unavailable",
        errorCode: "credential-write-error",
      });
      expect(h.fetchImpl).not.toHaveBeenCalled();
    });

    it("forces one token renewal and retries usage after an accepted token returns 401", async () => {
      const getAccessToken = vi
        .fn()
        .mockResolvedValueOnce({ kind: "ok", accessToken: KIMI_TOKEN })
        .mockResolvedValueOnce({
          kind: "ok",
          accessToken: "renewed-kimi-access-token",
        });
      const h = createHarness({
        kimiOAuthTokenService: { getAccessToken },
      });
      h.fetchImpl
        .mockResolvedValueOnce(fakeResponse(401, {}))
        .mockResolvedValueOnce(fakeResponse(200, kimiUsagePayload()));

      const quota = await h.service.getUsage("kimi");

      expect(quota.status).toBe("ok");
      expect(getAccessToken).toHaveBeenNthCalledWith(1, KIMI_ROOT);
      expect(getAccessToken).toHaveBeenNthCalledWith(2, KIMI_ROOT, {
        forceRefresh: true,
      });
      expect(h.fetchImpl).toHaveBeenCalledTimes(2);
    });

    it("returns no-credentials without a network call when no credential file exists", async () => {
      const h = createHarness();

      const quota = await h.service.getUsage("kimi");

      expect(quota).toMatchObject({
        agentId: "kimi",
        adapter: "kimi-oauth-v1",
        status: "no-credentials",
        metrics: [],
        plan: null,
        fetchedAt: INITIAL_CLOCK,
      });
      expect(h.fetchImpl).not.toHaveBeenCalled();
    });

    it("returns no-credentials for malformed credential JSON", async () => {
      const h = createHarness();
      h.setFile(
        path.join(KIMI_ROOT, "credentials", "kimi-code.json"),
        "{ nope",
      );

      const quota = await h.service.getUsage("kimi");

      expect(quota.status).toBe("no-credentials");
      expect(h.fetchImpl).not.toHaveBeenCalled();
    });

    it("returns no-credentials when access_token is blank", async () => {
      const h = createHarness();
      h.setFile(
        path.join(KIMI_ROOT, "credentials", "kimi-code.json"),
        kimiCredentialsPayload({ access_token: "   " }),
      );

      const quota = await h.service.getUsage("kimi");

      expect(quota.status).toBe("no-credentials");
      expect(h.fetchImpl).not.toHaveBeenCalled();
    });

    it("falls back to json files under the oauth directory", async () => {
      const h = createHarness();
      h.setDir(path.join(KIMI_ROOT, "oauth"), ["notes.txt", "kimi-code.json"]);
      h.setFile(
        path.join(KIMI_ROOT, "oauth", "kimi-code.json"),
        kimiCredentialsPayload(),
      );
      h.fetchImpl.mockResolvedValue(fakeResponse(200, kimiUsagePayload()));

      const quota = await h.service.getUsage("kimi");

      expect(quota.status).toBe("ok");
      expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("short-circuits to expired when expires_at is in the past, without a network call", async () => {
      const h = createHarness();
      h.setFile(
        path.join(KIMI_ROOT, "credentials", "kimi-code.json"),
        kimiCredentialsPayload({ expires_at: "2020-01-01T00:00:00.000Z" }),
      );

      const quota = await h.service.getUsage("kimi");

      expect(quota).toMatchObject({ status: "expired", metrics: [] });
      expect(h.fetchImpl).not.toHaveBeenCalled();
    });

    it("accepts expires_at as epoch seconds", async () => {
      const h = createHarness();
      h.setFile(
        path.join(KIMI_ROOT, "credentials", "kimi-code.json"),
        kimiCredentialsPayload({ expires_at: INITIAL_CLOCK / 1000 + 3600 }),
      );
      h.fetchImpl.mockResolvedValue(fakeResponse(200, kimiUsagePayload()));

      const quota = await h.service.getUsage("kimi");

      expect(quota.status).toBe("ok");
    });
  });

  describe("request and response mapping", () => {
    it("requests the usages endpoint with a Bearer header", async () => {
      const h = createHarness();
      h.setFile(
        path.join(KIMI_ROOT, "credentials", "kimi-code.json"),
        kimiCredentialsPayload(),
      );
      h.fetchImpl.mockResolvedValue(fakeResponse(200, kimiUsagePayload()));

      await h.service.getUsage("kimi");

      expect(h.fetchImpl).toHaveBeenCalledWith(
        "https://api.kimi.com/coding/v1/usages",
        expect.objectContaining({
          method: "GET",
          headers: { Authorization: `Bearer ${KIMI_TOKEN}` },
        }),
      );
    });

    it("maps the live usage shape to weekly and rolling metrics plus plan", async () => {
      const h = createHarness();
      h.setFile(
        path.join(KIMI_ROOT, "credentials", "kimi-code.json"),
        kimiCredentialsPayload(),
      );
      h.fetchImpl.mockResolvedValue(fakeResponse(200, kimiUsagePayload()));

      const quota = await h.service.getUsage("kimi");

      expect(quota).toMatchObject({
        agentId: "kimi",
        adapter: "kimi-oauth-v1",
        status: "ok",
        plan: "LEVEL_INTERMEDIATE",
        fetchedAt: INITIAL_CLOCK,
      });
      expect(metricById(quota, "weekly")).toEqual({
        id: "weekly",
        label: "Weekly quota",
        scope: { kind: "account" },
        period: { kind: "calendar", unit: "week" },
        value: {
          kind: "amount",
          remainingPercent: 58,
          remainingAmount: 58,
          limitAmount: 100,
          unit: "requests",
        },
        resetsAt: Date.parse("2027-01-15T00:00:00.000Z"),
      });
      expect(metricById(quota, "rolling")).toEqual({
        id: "rolling",
        label: "Rolling window",
        scope: { kind: "account" },
        period: { kind: "rolling", durationSeconds: 18_000 },
        value: {
          kind: "amount",
          remainingPercent: 80,
          remainingAmount: 40,
          limitAmount: 50,
          unit: "requests",
        },
        resetsAt: Date.parse("2027-01-08T12:00:00.000Z"),
      });
      expect(quota.metrics).toHaveLength(2);
    });

    it("keeps compatibility with Kimi payloads that report used amounts and plain time units", async () => {
      const h = createHarness();
      h.setFile(
        path.join(KIMI_ROOT, "credentials", "kimi-code.json"),
        kimiCredentialsPayload(),
      );
      h.fetchImpl.mockResolvedValue(
        fakeResponse(
          200,
          kimiUsagePayload({
            usage: {
              limit: 100,
              used: 42,
              resetTime: "2027-01-15T00:00:00.000Z",
            },
            limits: [
              {
                detail: { used: 10, limit: 50 },
                window: { duration: 5, timeUnit: "hours" },
              },
            ],
          }),
        ),
      );

      const quota = await h.service.getUsage("kimi");

      expect(metricById(quota, "weekly")).toMatchObject({
        value: { remainingPercent: 58, remainingAmount: 58 },
      });
      expect(metricById(quota, "rolling")).toMatchObject({
        period: { kind: "rolling", durationSeconds: 18_000 },
        value: { remainingPercent: 80, remainingAmount: 40 },
      });
    });

    it("omits amounts and reports zero utilization when the weekly limit is 0", async () => {
      const h = createHarness();
      h.setFile(
        path.join(KIMI_ROOT, "credentials", "kimi-code.json"),
        kimiCredentialsPayload(),
      );
      h.fetchImpl.mockResolvedValue(
        fakeResponse(200, kimiUsagePayload({ usage: { limit: 0, used: 0 } })),
      );

      const quota = await h.service.getUsage("kimi");

      expect(metricById(quota, "weekly")).toMatchObject({
        value: { kind: "unknown" },
      });
    });

    it("keeps incomplete Kimi quota rows unknown instead of inventing values", async () => {
      const h = createHarness();
      h.setFile(
        path.join(KIMI_ROOT, "credentials", "kimi-code.json"),
        kimiCredentialsPayload(),
      );
      h.fetchImpl.mockResolvedValue(
        fakeResponse(
          200,
          kimiUsagePayload({
            usage: { limit: 100 },
            limits: [
              {
                detail: { remaining: 40 },
                window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
              },
            ],
          }),
        ),
      );

      const quota = await h.service.getUsage("kimi");

      expect(metricById(quota, "weekly")).toMatchObject({
        value: { kind: "unknown" },
      });
      expect(quota.metrics.some((metric) => metric.id === "rolling")).toBe(
        false,
      );
    });
  });

  describe("error mapping and secret isolation", () => {
    function seedCredentials(h: Harness): void {
      h.setFile(
        path.join(KIMI_ROOT, "credentials", "kimi-code.json"),
        kimiCredentialsPayload(),
      );
    }

    it.each([401, 403])("maps HTTP %i to expired", async (status) => {
      const h = createHarness();
      seedCredentials(h);
      h.fetchImpl.mockResolvedValue(fakeResponse(status, {}));

      const quota = await h.service.getUsage("kimi");

      expect(quota).toMatchObject({ status: "expired" });
      expectNoTokenLeak(quota, KIMI_TOKEN);
    });

    it("maps HTTP 500 to unavailable with http-error", async () => {
      const h = createHarness();
      seedCredentials(h);
      h.fetchImpl.mockResolvedValue(fakeResponse(500, {}));

      const quota = await h.service.getUsage("kimi");

      expect(quota).toMatchObject({
        status: "unavailable",
        errorCode: "http-error",
      });
    });

    it("maps a rejected fetch to network-error and an abort to timeout", async () => {
      const h = createHarness();
      seedCredentials(h);
      h.fetchImpl.mockRejectedValueOnce(new Error("socket hang up"));

      const network = await h.service.getUsage("kimi");
      expect(network).toMatchObject({
        status: "unavailable",
        errorCode: "network-error",
      });

      h.fetchImpl.mockRejectedValueOnce(abortError());
      const timeout = await h.service.getUsage("kimi", {
        forceRefresh: true,
      });
      expect(timeout).toMatchObject({
        status: "unavailable",
        errorCode: "timeout",
      });
    });

    it("never exposes the token in returned quotas", async () => {
      const h = createHarness();
      seedCredentials(h);
      h.fetchImpl.mockResolvedValue(fakeResponse(200, kimiUsagePayload()));

      const quota = await h.service.getUsage("kimi");

      expectNoTokenLeak(quota, KIMI_TOKEN);
    });
  });
});

function antigravityTokenPayload(
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    token: {
      access_token: ANTIGRAVITY_TOKEN,
      expiry: "2027-06-01T00:00:00.000Z",
      ...overrides,
    },
  });
}

function antigravityKeychainPayload(
  overrides: Record<string, unknown> = {},
): string {
  const payload = antigravityTokenPayload(overrides);
  return `account-reference:${Buffer.from(payload).toString("base64url")}`;
}

describe("Agent usage service (Antigravity adapter)", () => {
  describe("credential resolution", () => {
    it("does not probe an Agent whose configured root is not detected", async () => {
      const h = createHarness({
        pathExists: false,
        platform: "darwin",
        antigravityLocalResult: {
          kind: "ok",
          plan: "Pro",
          metrics: [],
        },
      });

      await expect(h.service.getUsage("antigravity")).resolves.toMatchObject({
        agentId: "antigravity",
        adapter: "agent-installation-guard-v1",
        status: "unavailable",
        errorCode: "agent-not-installed",
      });
      expect(h.antigravityLocalGetUsage).not.toHaveBeenCalled();
      expect(h.commandRunner.resolve).not.toHaveBeenCalled();
      expect(h.fetchImpl).not.toHaveBeenCalled();
    });

    it("prefers the running Antigravity desktop session over stale stored tokens", async () => {
      const h = createHarness({
        platform: "darwin",
        antigravityLocalResult: {
          kind: "ok",
          plan: "Pro",
          metrics: [
            {
              id: "antigravity:gemini-weekly:weekly",
              label: "Weekly quota",
              scope: {
                kind: "model-group",
                id: "group-0",
                label: "Gemini Models",
              },
              period: { kind: "calendar", unit: "week" },
              value: { kind: "percentage", remainingPercent: 75 },
              resetsAt: null,
            },
          ],
        },
      });
      h.commandRunner.resolve.mockResolvedValue("/usr/bin/security");
      h.commandRunner.run.mockResolvedValue({
        stdout: antigravityKeychainPayload({
          expiry: "2020-01-01T00:00:00.000Z",
        }),
        stderr: "",
      });

      const quota = await h.service.getUsage("antigravity");

      expect(quota).toMatchObject({
        status: "ok",
        adapter: "antigravity-local-v1",
        plan: "Pro",
      });
      expect(
        metricById(quota, "antigravity:gemini-weekly:weekly"),
      ).toMatchObject({
        value: { kind: "percentage", remainingPercent: 75 },
      });
      expect(metricById(quota, "promptCredits")).toBeUndefined();
      expect(h.fetchImpl).not.toHaveBeenCalled();
      expect(h.commandRunner.resolve).not.toHaveBeenCalled();
    });

    it("keeps the open-app fallback when the local helper is unavailable for a renewable session", async () => {
      const h = createHarness({
        platform: "darwin",
        antigravityLocalResult: { kind: "not-running" },
      });
      h.commandRunner.resolve.mockResolvedValue("/usr/bin/security");
      h.commandRunner.run.mockResolvedValue({
        stdout: antigravityKeychainPayload({
          expiry: "2020-01-01T00:00:00.000Z",
          refresh_token: "refresh-token-for-tests",
        }),
        stderr: "",
      });

      const quota = await h.service.getUsage("antigravity");

      expect(quota).toMatchObject({
        status: "unavailable",
        errorCode: "antigravity-not-running",
      });
      expect(JSON.stringify(quota)).not.toContain("refresh-token-for-tests");
      expect(h.fetchImpl).not.toHaveBeenCalled();
    });

    it.each(["not-running", "unavailable"] as const)(
      "never borrows CLI or Gemini credentials when desktop is %s",
      async (kind) => {
        const h = createHarness({
          antigravityLocalResult:
            kind === "not-running"
              ? { kind }
              : { kind, errorCode: "antigravity-session-unavailable" },
        });
        h.setFile(ANTIGRAVITY_TOKEN_PATH, antigravityTokenPayload());
        h.setFile(
          GEMINI_CREDENTIALS_PATH,
          JSON.stringify({ access_token: GEMINI_TOKEN }),
        );
        const quota = await h.service.getUsage("antigravity");
        expect(quota).toMatchObject({
          status: "unavailable",
          errorCode:
            kind === "not-running"
              ? "antigravity-not-running"
              : "antigravity-session-unavailable",
        });
        expect(h.fetchImpl).not.toHaveBeenCalled();
        expect(h.commandRunner.resolve).not.toHaveBeenCalled();
        expectNoTokenLeak(quota, ANTIGRAVITY_TOKEN);
      },
    );
  });
});

function geminiCredentialsPayload(
  overrides: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    access_token: GEMINI_TOKEN,
    expiry_date: INITIAL_CLOCK + 3_600_000,
    ...overrides,
  });
}

function geminiQuotaPayload() {
  return {
    buckets: [
      {
        modelId: "gemini-2.5-pro",
        remainingFraction: 0.5,
        resetTime: "2027-01-02T00:00:00.000Z",
      },
      { modelId: "gemini-2.5-flash", remainingFraction: 0.75 },
    ],
  };
}

function copilotUserPayload(overrides: Record<string, unknown> = {}) {
  return {
    copilot_plan: "pro",
    quota_reset_date: "2027-02-01T00:00:00.000Z",
    quota_snapshots: {
      premium_interactions: {
        entitlement: 300,
        remaining: 150,
        percent_used: 50,
      },
      chat: {
        entitlement: 1000,
        remaining: 250,
        percent_used: 75,
      },
    },
    ...overrides,
  };
}

const GEMINI_CLOUDCODE_BASE = "https://cloudcode-pa.googleapis.com/v1internal";
const COPILOT_ENDPOINT = "https://api.github.com/copilot_internal/user";

describe("Agent usage service (Gemini CLI adapter)", () => {
  it("returns no-credentials on missing or malformed oauth_creds.json without network calls", async () => {
    const h = createHarness();
    const missing = await h.service.getUsage("gemini");
    expect(missing).toMatchObject({
      agentId: "gemini",
      adapter: "gemini-oauth-v1",
      status: "no-credentials",
      metrics: [],
    });

    h.setFile(GEMINI_CREDENTIALS_PATH, "{ not-json");
    const malformed = await h.service.getUsage("gemini", {
      forceRefresh: true,
    });
    expect(malformed.status).toBe("no-credentials");
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("short-circuits expired oauth_creds.json without calling Cloud Code Assist", async () => {
    const h = createHarness();
    h.setFile(
      GEMINI_CREDENTIALS_PATH,
      geminiCredentialsPayload({ expiry_date: INITIAL_CLOCK - 1 }),
    );
    const quota = await h.service.getUsage("gemini");
    expect(quota).toMatchObject({ status: "expired", metrics: [] });
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("queries Cloud Code Assist, maps per-model quota buckets, and redacts credentials", async () => {
    const h = createHarness();
    h.setFile(GEMINI_CREDENTIALS_PATH, geminiCredentialsPayload());
    h.fetchImpl
      .mockResolvedValueOnce(
        fakeResponse(200, {
          cloudaicompanionProject: "projects/proj-123",
          currentTier: { id: "pro", name: "Pro" },
        }),
      )
      .mockResolvedValueOnce(fakeResponse(200, geminiQuotaPayload()));

    const quota = await h.service.getUsage("gemini");

    expect(quota).toMatchObject({
      agentId: "gemini",
      adapter: "gemini-oauth-v1",
      status: "ok",
      plan: "Pro",
    });
    expect(quota.metrics.find((item) => item.id === "model:gemini-2.5-pro")).toEqual({
      id: "model:gemini-2.5-pro",
      label: "Model quota",
      scope: { kind: "model", id: "gemini-2.5-pro", label: "gemini-2.5-pro" },
      period: { kind: "provider-defined", label: "Provider quota" },
      value: { kind: "percentage", remainingPercent: 50 },
      resetsAt: Date.parse("2027-01-02T00:00:00.000Z"),
    });
    expect(h.fetchImpl).toHaveBeenNthCalledWith(
      1,
      `${GEMINI_CLOUDCODE_BASE}:loadCodeAssist`,
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: `Bearer ${GEMINI_TOKEN}`,
        }),
      }),
    );
    expect(h.fetchImpl).toHaveBeenNthCalledWith(
      2,
      `${GEMINI_CLOUDCODE_BASE}:retrieveUserQuota`,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ project: "projects/proj-123" }),
      }),
    );
    expect(JSON.stringify(quota)).not.toContain(GEMINI_TOKEN);
  });

  it("maps HTTP 403/500 responses and honors custom Gemini config root", async () => {
    const customRoot = "/custom/gemini-profile";
    const fetchImpl = vi.fn();
    const readFile = vi.fn(async (filePath: string) => {
      if (filePath === path.join(customRoot, "oauth_creds.json")) {
        return geminiCredentialsPayload();
      }
      throw new Error("ENOENT");
    });
    const service = createAgentUsageService({
      resolveConfigRoot: () => customRoot,
      pathExists: vi.fn(async () => true),
      readFile,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => INITIAL_CLOCK,
    });

    fetchImpl.mockResolvedValueOnce(fakeResponse(403, {}));
    const expired = await service.getUsage("gemini", { forceRefresh: true });
    expect(expired.status).toBe("expired");
    expect(JSON.stringify(expired)).not.toContain(GEMINI_TOKEN);

    fetchImpl
      .mockResolvedValueOnce(
        fakeResponse(200, {
          cloudaicompanionProject: "projects/proj-123",
          currentTier: { name: "Pro" },
        }),
      )
      .mockResolvedValueOnce(fakeResponse(500, {}));
    const failed = await service.getUsage("gemini", { forceRefresh: true });
    expect(failed).toMatchObject({
      status: "unavailable",
      errorCode: "http-error",
    });
  });
});

describe("Agent usage service (GitHub Copilot adapter)", () => {
  it("returns no-credentials when neither gh hosts.yml nor copilot hosts.json has a token", async () => {
    const h = createHarness();
    const quota = await h.service.getUsage("copilot");
    expect(quota).toMatchObject({
      agentId: "copilot",
      adapter: "copilot-oauth-v1",
      status: "no-credentials",
      metrics: [],
    });
    expect(h.fetchImpl).not.toHaveBeenCalled();

    h.setFile(COPILOT_HOSTS_PATH, "{ malformed");
    const malformed = await h.service.getUsage("copilot", {
      forceRefresh: true,
    });
    expect(malformed.status).toBe("no-credentials");
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("reads gh hosts.yml or falls back to copilot hosts.json, maps snapshots, and redacts tokens", async () => {
    const h = createHarness();
    h.setFile(GH_HOSTS_PATH, `github.com:\n  oauth_token: ${COPILOT_TOKEN}\n`);
    h.fetchImpl.mockResolvedValueOnce(fakeResponse(200, copilotUserPayload()));

    const quota = await h.service.getUsage("copilot");
    expect(quota).toMatchObject({
      agentId: "copilot",
      adapter: "copilot-oauth-v1",
      status: "ok",
      plan: "pro",
    });
    expect(quota.metrics.find((item) => item.id === "premium")).toEqual({
      id: "premium",
      label: "Premium requests",
      scope: { kind: "feature", id: "premium", label: "Premium requests" },
      period: { kind: "calendar", unit: "billing-cycle" },
      value: {
        kind: "amount",
        remainingPercent: 50,
        remainingAmount: 150,
        limitAmount: 300,
        unit: "requests",
      },
      resetsAt: Date.parse("2027-02-01T00:00:00.000Z"),
    });
    expect(h.fetchImpl).toHaveBeenCalledWith(
      COPILOT_ENDPOINT,
      expect.objectContaining({
        method: "GET",
        headers: expect.objectContaining({
          Authorization: `token ${COPILOT_TOKEN}`,
        }),
      }),
    );
    expect(JSON.stringify(quota)).not.toContain(COPILOT_TOKEN);

    h.setFile(GH_HOSTS_PATH, null);
    h.setFile(
      COPILOT_HOSTS_PATH,
      JSON.stringify({ "github.com": { oauth_token: COPILOT_TOKEN } }),
    );
    h.fetchImpl.mockResolvedValueOnce(
      fakeResponse(
        200,
        copilotUserPayload({
          quota_snapshots: {
            premium_interactions: { unlimited: true },
          },
        }),
      ),
    );
    const fallbackQuota = await h.service.getUsage("copilot", {
      forceRefresh: true,
    });
    expect(
      fallbackQuota.metrics.find((item) => item.id === "premium"),
    ).toMatchObject({ value: { kind: "unlimited" } });
    expect(JSON.stringify(fallbackQuota)).not.toContain(COPILOT_TOKEN);
  });

  it("maps HTTP 401/403 to expired and HTTP 500 to unavailable", async () => {
    const h = createHarness();
    h.setFile(GH_HOSTS_PATH, `github.com:\n  oauth_token: ${COPILOT_TOKEN}\n`);

    h.fetchImpl.mockResolvedValueOnce(fakeResponse(401, {}));
    const expired = await h.service.getUsage("copilot", { forceRefresh: true });
    expect(expired).toMatchObject({ status: "expired" });
    expect(JSON.stringify(expired)).not.toContain(COPILOT_TOKEN);

    h.fetchImpl.mockResolvedValueOnce(fakeResponse(500, {}));
    const unavailable = await h.service.getUsage("copilot", {
      forceRefresh: true,
    });
    expect(unavailable).toMatchObject({
      status: "unavailable",
      errorCode: "http-error",
    });
  });

  it("prefers custom Copilot configRoot hosts.json and strictly selects only github.com host credentials", async () => {
    const customRoot = "/custom/copilot-profile";
    const customToken = "ghu_custom-root-github-token";
    const enterpriseToken = "ghu_enterprise-secret-never-send";
    const publicToken = "ghu_public-github-token";
    const files = new Map<string, string>();
    const fetchImpl = vi.fn();

    const service = createAgentUsageService({
      resolveConfigRoot: () => customRoot,
      pathExists: vi.fn(async () => true),
      readFile: vi.fn(async (filePath: string) => {
        const content = files.get(filePath);
        if (content === undefined) {
          throw new Error("ENOENT");
        }
        return content;
      }),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      homeDir: HOME,
      now: () => INITIAL_CLOCK,
    });

    files.set(
      path.join(customRoot, "hosts.json"),
      JSON.stringify({
        "ghe.corp.local": { oauth_token: enterpriseToken },
        "github.com:Iv1.b507a08c87ecfe98": { oauth_token: customToken },
      }),
    );
    files.set(
      GH_HOSTS_PATH,
      `github.com:\n  oauth_token: ${publicToken}\n`,
    );
    fetchImpl.mockResolvedValueOnce(fakeResponse(200, copilotUserPayload()));

    const customQuota = await service.getUsage("copilot", {
      forceRefresh: true,
    });
    expect(customQuota.status).toBe("ok");
    expect(fetchImpl).toHaveBeenLastCalledWith(
      COPILOT_ENDPOINT,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `token ${customToken}`,
        }),
      }),
    );

    files.delete(path.join(customRoot, "hosts.json"));
    files.set(
      GH_HOSTS_PATH,
      [
        "ghe.corp.local:",
        `  oauth_token: ${enterpriseToken}`,
        "github.com:",
        `  oauth_token: ${publicToken}`,
      ].join("\n"),
    );
    fetchImpl.mockResolvedValueOnce(fakeResponse(200, copilotUserPayload()));

    const multiHostGhQuota = await service.getUsage("copilot", {
      forceRefresh: true,
    });
    expect(multiHostGhQuota.status).toBe("ok");
    expect(fetchImpl).toHaveBeenLastCalledWith(
      COPILOT_ENDPOINT,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: `token ${publicToken}`,
        }),
      }),
    );

    files.set(
      GH_HOSTS_PATH,
      [
        "ghe.corp.local:",
        `  oauth_token: ${enterpriseToken}`,
        "github.com.corp.local:",
        `  oauth_token: ${enterpriseToken}`,
      ].join("\n"),
    );
    files.set(
      COPILOT_HOSTS_PATH,
      JSON.stringify({
        "ghe.corp.local": { oauth_token: enterpriseToken },
        "github.com.corp.local": { oauth_token: enterpriseToken },
      }),
    );
    fetchImpl.mockClear();

    const enterpriseOnlyQuota = await service.getUsage("copilot", {
      forceRefresh: true,
    });
    expect(enterpriseOnlyQuota).toMatchObject({
      agentId: "copilot",
      adapter: "copilot-oauth-v1",
      status: "no-credentials",
      metrics: [],
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("Agent usage service (filesystem credential safety guards)", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      tempRoots
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  it("blocks dangling symlink credentials before readFile across Gemini, Grok, Copilot, and Kimi", async () => {
    if (process.platform === "win32") {
      return;
    }
    const sandbox = await makeTempDir("usage-symlink-");
    const homeDir = path.join(sandbox, "home");
    const geminiRoot = path.join(sandbox, "gemini");
    const grokRoot = path.join(sandbox, "grok");
    const copilotRoot = path.join(sandbox, "copilot");
    const kimiRoot = path.join(sandbox, "kimi");
    await Promise.all([
      fs.mkdir(path.join(homeDir, ".config", "gh"), { recursive: true }),
      fs.mkdir(path.join(homeDir, ".config", "github-copilot"), {
        recursive: true,
      }),
      fs.mkdir(geminiRoot, { recursive: true }),
      fs.mkdir(grokRoot, { recursive: true }),
      fs.mkdir(copilotRoot, { recursive: true }),
      fs.mkdir(path.join(kimiRoot, "credentials"), { recursive: true }),
      fs.mkdir(path.join(kimiRoot, "oauth"), { recursive: true }),
    ]);

    const missing = path.join(sandbox, "does-not-exist");
    await Promise.all([
      fs.symlink(missing, path.join(geminiRoot, "oauth_creds.json")),
      fs.symlink(missing, path.join(grokRoot, "auth.json")),
      fs.symlink(missing, path.join(copilotRoot, "hosts.json")),
      fs.symlink(missing, path.join(homeDir, ".config", "gh", "hosts.yml")),
      fs.symlink(
        missing,
        path.join(homeDir, ".config", "github-copilot", "hosts.json"),
      ),
      fs.symlink(missing, path.join(kimiRoot, "credentials", "kimi-code.json")),
      fs.symlink(missing, path.join(kimiRoot, "oauth", "kimi-code.json")),
    ]);

    const fetchImpl = vi.fn();
    const readFileSpy = vi.spyOn(fs, "readFile");
    const service = createAgentUsageService({
      resolveConfigRoot: (agentId: string) => {
        const roots: Record<string, string> = {
          gemini: geminiRoot,
          grok: grokRoot,
          copilot: copilotRoot,
          kimi: kimiRoot,
        };
        return roots[agentId];
      },
      homeDir,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => INITIAL_CLOCK,
    });

    expect((await service.getUsage("gemini")).status).toBe("no-credentials");
    expect((await service.getUsage("grok")).status).toBe("no-credentials");
    expect((await service.getUsage("copilot")).status).toBe("no-credentials");
    expect(await service.getUsage("kimi")).toMatchObject({
      status: "unavailable",
      errorCode: "unsafe-credential-file",
    });
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("blocks 300 KiB oversized credential files via lstat before calling fs.readFile", async () => {
    const sandbox = await makeTempDir("usage-oversized-");
    const homeDir = path.join(sandbox, "home");
    const geminiRoot = path.join(sandbox, "gemini");
    const grokRoot = path.join(sandbox, "grok");
    const copilotRoot = path.join(sandbox, "copilot");
    const kimiRoot = path.join(sandbox, "kimi");
    await Promise.all([
      fs.mkdir(path.join(homeDir, ".config", "gh"), { recursive: true }),
      fs.mkdir(geminiRoot, { recursive: true }),
      fs.mkdir(grokRoot, { recursive: true }),
      fs.mkdir(copilotRoot, { recursive: true }),
      fs.mkdir(path.join(kimiRoot, "credentials"), { recursive: true }),
    ]);

    const oversizedPadding = " ".repeat(300 * 1024);
    await Promise.all([
      fs.writeFile(
        path.join(geminiRoot, "oauth_creds.json"),
        `${geminiCredentialsPayload()}${oversizedPadding}`,
      ),
      fs.writeFile(
        path.join(grokRoot, "auth.json"),
        `${JSON.stringify({ "https://auth.x.ai::cli": { key: "tok" } })}${oversizedPadding}`,
      ),
      fs.writeFile(
        path.join(copilotRoot, "hosts.json"),
        `${JSON.stringify({ "github.com": { oauth_token: COPILOT_TOKEN } })}${oversizedPadding}`,
      ),
      fs.writeFile(
        path.join(homeDir, ".config", "gh", "hosts.yml"),
        `github.com:\n  oauth_token: ${COPILOT_TOKEN}\n# ${oversizedPadding}\n`,
      ),
      fs.writeFile(
        path.join(kimiRoot, "credentials", "kimi-code.json"),
        `${kimiCredentialsPayload()}${oversizedPadding}`,
      ),
    ]);

    const fetchImpl = vi.fn();
    const readFileSpy = vi.spyOn(fs, "readFile");
    const service = createAgentUsageService({
      resolveConfigRoot: (agentId: string) => {
        const roots: Record<string, string> = {
          gemini: geminiRoot,
          grok: grokRoot,
          copilot: copilotRoot,
          kimi: kimiRoot,
        };
        return roots[agentId];
      },
      homeDir,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => INITIAL_CLOCK,
    });

    expect((await service.getUsage("gemini")).status).toBe("no-credentials");
    expect((await service.getUsage("grok")).status).toBe("no-credentials");
    expect((await service.getUsage("copilot")).status).toBe("no-credentials");
    expect((await service.getUsage("kimi")).status).toBe("no-credentials");
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
