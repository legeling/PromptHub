import { describe, expect, it, vi } from "vitest";
import {
  assertTrustedCliDownloadUrl,
  getBundledCliInstallSource,
  resolveCliInstallSource,
} from "../../../src/main/services/cli-install-source";

const R2_BASE = "https://pub-fff1cbc0121241d480624bd3de5a2735.r2.dev";

function release(
  version: string,
  options: { cli?: boolean; prerelease?: boolean; draft?: boolean } = {},
) {
  const { cli = true, prerelease = false, draft = false } = options;
  return {
    tag_name: `v${version}`,
    draft,
    prerelease,
    assets: cli
      ? [
          {
            name: `prompthub-cli-${version}.tgz`,
            browser_download_url: `https://github.com/legeling/PromptHub/releases/download/v${version}/prompthub-cli-${version}.tgz`,
          },
        ]
      : [],
  };
}

function redirectToTag(tag: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      location: `https://github.com/legeling/PromptHub/releases/tag/${tag}`,
    },
  });
}

const SIGNED_ASSET_REDIRECT_URL =
  "https://release-assets.githubusercontent.com/github-production-release-asset/123456/prompthub-cli-0.7.1.tgz?jwt=eyJhbGciOiJIUzI1NiJ9.payload.sig&se=2026-12-15T04%3A00%3A00Z&sp=r&sv=2025-07-05&sr=b&rscd=attachment%3B+filename%3Dprompthub-cli-0.7.1.tgz&sig=abc%2F123%3D";

function responseWithUrl(body: BodyInit | null, init: ResponseInit, url: string): Response {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
}

describe("latest published CLI source", () => {
  it("resolves directly from GitHub /releases/latest redirect (302 with signed query params) without calling api.github.com", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://github.com/legeling/PromptHub/releases/latest") {
        return redirectToTag("v0.7.1");
      }
      if (
        url ===
        "https://github.com/legeling/PromptHub/releases/download/v0.7.1/prompthub-cli-0.7.1.tgz"
      ) {
        return new Response(null, {
          status: 302,
          headers: {
            location: SIGNED_ASSET_REDIRECT_URL,
          },
        });
      }
      if (url.startsWith("https://api.github.com/")) {
        return new Response("API rate limit exceeded", { status: 403 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(resolveCliInstallSource(fetcher)).resolves.toEqual({
      releaseTag: "v0.7.1",
      location:
        "https://github.com/legeling/PromptHub/releases/download/v0.7.1/prompthub-cli-0.7.1.tgz",
      origin: "github-latest-redirect",
      fallback: false,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(
      fetcher.mock.calls.some(([url]) => String(url).includes("api.github.com")),
    ).toBe(false);
  });

  it("resolves directly when HEAD follows redirect to 200 on signed GitHub asset URL without calling api.github.com", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://github.com/legeling/PromptHub/releases/latest") {
        return responseWithUrl(
          null,
          { status: 200 },
          "https://github.com/legeling/PromptHub/releases/tag/v0.7.1",
        );
      }
      if (
        url ===
        "https://github.com/legeling/PromptHub/releases/download/v0.7.1/prompthub-cli-0.7.1.tgz"
      ) {
        return responseWithUrl(
          null,
          { status: 200 },
          SIGNED_ASSET_REDIRECT_URL,
        );
      }
      if (url.startsWith("https://api.github.com/")) {
        return new Response("API rate limit exceeded", { status: 403 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(resolveCliInstallSource(fetcher)).resolves.toEqual({
      releaseTag: "v0.7.1",
      location:
        "https://github.com/legeling/PromptHub/releases/download/v0.7.1/prompthub-cli-0.7.1.tgz",
      origin: "github-latest-redirect",
      fallback: false,
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(
      fetcher.mock.calls.some(([url]) => String(url).includes("api.github.com")),
    ).toBe(false);
  });

  it("falls through to GitHub Releases API when latest release has no CLI asset and skips drafts/prereleases", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://github.com/legeling/PromptHub/releases/latest") {
        return redirectToTag("v0.7.2");
      }
      if (
        url ===
        "https://github.com/legeling/PromptHub/releases/download/v0.7.2/prompthub-cli-0.7.2.tgz"
      ) {
        return new Response("Not Found", { status: 404 });
      }
      if (
        url ===
        "https://api.github.com/repos/legeling/PromptHub/releases?per_page=100&page=1"
      ) {
        return new Response(
          JSON.stringify([
            release("0.8.0", { draft: true }),
            release("0.8.0-beta.1", { prerelease: true }),
            release("0.7.2", { cli: false }),
            release("0.7.1"),
            release("0.7.0"),
          ]),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(resolveCliInstallSource(fetcher)).resolves.toEqual({
      releaseTag: "v0.7.1",
      location:
        "https://github.com/legeling/PromptHub/releases/download/v0.7.1/prompthub-cli-0.7.1.tgz",
      origin: "github-releases-api",
      fallback: false,
    });
  });

  it("continues to older API pages when the first page has no CLI package", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://github.com/legeling/PromptHub/releases/latest") {
        return redirectToTag("v0.7.2");
      }
      if (
        url ===
        "https://github.com/legeling/PromptHub/releases/download/v0.7.2/prompthub-cli-0.7.2.tgz"
      ) {
        return new Response("Not Found", { status: 404 });
      }
      if (url.endsWith("page=1")) {
        return new Response(JSON.stringify([release("0.7.2", { cli: false })]), {
          headers: {
            link: '<https://api.github.com/repos/legeling/PromptHub/releases?page=2>; rel="next"',
          },
        });
      }
      if (url.endsWith("page=2")) {
        return new Response(JSON.stringify([release("0.7.0")]));
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(resolveCliInstallSource(fetcher)).resolves.toMatchObject({
      releaseTag: "v0.7.0",
      origin: "github-releases-api",
      fallback: false,
    });
  });

  it("uses the trusted Cloudflare R2 mirror when enabled", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === `${R2_BASE}/latest/latest.json`) {
        return new Response(
          JSON.stringify({
            version: "0.7.1",
            tag: "v0.7.1",
            downloads: { cli: "prompthub-cli-latest.tgz" },
          }),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(
      resolveCliInstallSource(fetcher, { r2MirrorEnabled: true }),
    ).resolves.toEqual({
      releaseTag: "v0.7.1",
      location: `${R2_BASE}/v0.7.1/prompthub-cli-0.7.1.tgz`,
      origin: "r2-mirror",
      fallback: false,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects untrusted R2 mirror domains and falls through to official GitHub redirect", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("evil.example")) {
        throw new Error("Must never fetch untrusted R2 domain");
      }
      if (url === "https://github.com/legeling/PromptHub/releases/latest") {
        return redirectToTag("v0.7.0");
      }
      if (
        url ===
        "https://github.com/legeling/PromptHub/releases/download/v0.7.0/prompthub-cli-0.7.0.tgz"
      ) {
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(
      resolveCliInstallSource(fetcher, {
        r2MirrorEnabled: true,
        bundledChannels: {
          schemaVersion: 1,
          repository: "legeling/PromptHub",
          stable: { version: "0.7.0", tag: "v0.7.0", published: true },
          mirrors: {
            r2PublicBase: "https://evil.example",
            cdnMirrorOptIn: true,
          },
        },
      }),
    ).resolves.toEqual({
      releaseTag: "v0.7.0",
      location:
        "https://github.com/legeling/PromptHub/releases/download/v0.7.0/prompthub-cli-0.7.0.tgz",
      origin: "github-latest-redirect",
      fallback: false,
    });
  });

  it("falls back to the bundled published stable tarball when GitHub returns HTTP 403 rate limit", async () => {
    const bundled = getBundledCliInstallSource();
    expect(bundled).not.toBeNull();

    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("API rate limit exceeded", { status: 403 }));

    await expect(resolveCliInstallSource(fetcher)).resolves.toEqual({
      releaseTag: bundled!.releaseTag,
      location: bundled!.location,
      origin: "bundled-fallback",
      fallback: true,
      warningCode: "rate-limited",
      warningMessage: expect.stringContaining("HTTP 403"),
    });
  });

  it("falls back to the bundled published stable tarball on timeout or offline network errors", async () => {
    const bundled = getBundledCliInstallSource();
    expect(bundled).not.toBeNull();

    const timeoutError = new DOMException(
      "The operation was aborted due to timeout",
      "TimeoutError",
    );
    await expect(
      resolveCliInstallSource(
        vi.fn<typeof fetch>().mockRejectedValue(timeoutError),
      ),
    ).resolves.toEqual({
      releaseTag: bundled!.releaseTag,
      location: bundled!.location,
      origin: "bundled-fallback",
      fallback: true,
      warningCode: "timeout",
      warningMessage: expect.stringContaining("timeout"),
    });

    await expect(
      resolveCliInstallSource(
        vi.fn<typeof fetch>().mockRejectedValue(new TypeError("fetch failed")),
      ),
    ).resolves.toEqual({
      releaseTag: bundled!.releaseTag,
      location: bundled!.location,
      origin: "bundled-fallback",
      fallback: true,
      warningCode: "network",
      warningMessage: expect.stringContaining("fetch failed"),
    });
  });

  it("rejects untrusted asset hosts, shell syntax, captive portal redirects, and prerelease redirects", async () => {
    const invalid = release("0.7.1");
    invalid.assets[0].browser_download_url =
      "https://untrusted.example/cli.tgz&echo";

    const hostileFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://github.com/legeling/PromptHub/releases/latest") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://captive-portal.example/login" },
        });
      }
      return new Response(JSON.stringify([invalid]));
    });

    await expect(
      resolveCliInstallSource(hostileFetcher, { bundledChannels: null }),
    ).rejects.toThrow("Invalid CLI release asset URL");

    // With bundled fallback active, untrusted URLs are still blocked and replaced by the verified official tarball.
    const fallbackResult = await resolveCliInstallSource(hostileFetcher);
    expect(fallbackResult.origin).toBe("bundled-fallback");
    expect(fallbackResult.fallback).toBe(true);
    expect(fallbackResult.location).toMatch(
      /^https:\/\/github\.com\/legeling\/PromptHub\/releases\/download\/v\d+\.\d+\.\d+\/prompthub-cli-\d+\.\d+\.\d+\.tgz$/,
    );
    expect(fallbackResult.location).not.toContain("untrusted.example");
    expect(fallbackResult.warningMessage).toContain(
      "Invalid CLI release asset URL",
    );

    // Prerelease redirect tags and non-GitHub asset download redirects are rejected.
    const prereleaseRedirectFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://github.com/legeling/PromptHub/releases/latest") {
        return redirectToTag("v0.8.0-beta.1");
      }
      return new Response(
        JSON.stringify([release("0.8.0-beta.1", { prerelease: true })]),
      );
    });
    await expect(
      resolveCliInstallSource(prereleaseRedirectFetcher, {
        bundledChannels: null,
      }),
    ).rejects.toThrow("No published CLI package");

    const portalAssetRedirectFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://github.com/legeling/PromptHub/releases/latest") {
        return redirectToTag("v0.7.1");
      }
      if (url.endsWith(".tgz")) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://wifi.portal.local/captive?jwt=1&a=2" },
        });
      }
      return new Response("rate limited", { status: 403 });
    });
    const portalResult = await resolveCliInstallSource(
      portalAssetRedirectFetcher,
    );
    expect(portalResult.origin).toBe("bundled-fallback");
    expect(portalResult.warningMessage).toContain(
      "Invalid CLI release asset redirect URL",
    );

    // Non-HTTPS or whitespace/control-char asset redirects are also rejected.
    const insecureAssetRedirectFetcher = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === "https://github.com/legeling/PromptHub/releases/latest") {
        return redirectToTag("v0.7.1");
      }
      if (url.endsWith(".tgz")) {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              "http://release-assets.githubusercontent.com/prompthub-cli-0.7.1.tgz?jwt=1",
          },
        });
      }
      return new Response("rate limited", { status: 403 });
    });
    const insecureResult = await resolveCliInstallSource(
      insecureAssetRedirectFetcher,
    );
    expect(insecureResult.origin).toBe("bundled-fallback");
    expect(insecureResult.warningMessage).toContain(
      "Invalid CLI release asset redirect URL",
    );
  });

  it("refuses to fabricate a bundled fallback when stable metadata is unpublished or below 0.7.0", async () => {
    expect(
      getBundledCliInstallSource({
        schemaVersion: 1,
        repository: "legeling/PromptHub",
        stable: { version: "0.7.1", tag: "v0.7.1", published: false },
      }),
    ).toBeNull();
    expect(
      getBundledCliInstallSource({
        schemaVersion: 1,
        repository: "legeling/PromptHub",
        stable: { version: "0.6.9", tag: "v0.6.9", published: true },
      }),
    ).toBeNull();

    await expect(
      resolveCliInstallSource(
        vi.fn<typeof fetch>().mockResolvedValue(new Response("fail", { status: 403 })),
        {
          bundledChannels: {
            schemaVersion: 1,
            repository: "legeling/PromptHub",
            stable: { version: "0.6.9", tag: "v0.6.9", published: true },
          },
        },
      ),
    ).rejects.toThrow("HTTP 403");
  });

  it("enforces strict URL allowlist in assertTrustedCliDownloadUrl", () => {
    expect(
      assertTrustedCliDownloadUrl(
        "https://github.com/legeling/PromptHub/releases/download/v0.7.0/prompthub-cli-0.7.0.tgz",
      ),
    ).toContain("prompthub-cli-0.7.0.tgz");
    expect(
      assertTrustedCliDownloadUrl(
        `${R2_BASE}/v0.7.0/prompthub-cli-0.7.0.tgz`,
        { allowedR2Base: R2_BASE },
      ),
    ).toContain("r2.dev");
    expect(() =>
      assertTrustedCliDownloadUrl(
        "https://github.com/legeling/PromptHub/releases/download/v0.7.0/prompthub-cli-0.7.1.tgz",
      ),
    ).toThrow("Invalid CLI release asset URL");
    expect(() =>
      assertTrustedCliDownloadUrl(
        `${R2_BASE}/v0.7.0/prompthub-cli-0.7.0.tgz`,
      ),
    ).toThrow("Invalid CLI release asset URL");
    expect(() =>
      assertTrustedCliDownloadUrl(
        "https://github.com/legeling/PromptHub/releases/download/v0.7.0/prompthub-cli-0.7.0.tgz;id",
      ),
    ).toThrow("Invalid CLI release asset URL");
    expect(() =>
      assertTrustedCliDownloadUrl(
        "https://github.com/legeling/PromptHub/releases/download/v0.7.0/prompthub-cli-0.7.0.tgz?jwt=1&sig=2",
      ),
    ).toThrow("Invalid CLI release asset URL");
  });
});
