import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  collectPublicLinkTargets,
  hasHtmlAnchor,
  runPublicLinkGuard,
} from "./check-public-links.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function createTempRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-public-links-"));
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf8");
  }
  return root;
}

function buildMinimalCompliantRepoFiles(overrides = {}) {
  return {
    "packages/shared/types/market.ts": `
      export const MARKET_DEFAULTS = {
        DEFAULT_EDGE_BASE_URL: "https://market.prompthub.test",
        DEFAULT_STATIC_DIST_RAW_BASE_URL: "https://raw.githubusercontent.com/legeling/prompthub-market/dist",
      } as const;
    `,
    "packages/shared/types/community-share.ts": `
      export const COMMUNITY_MARKET_REPOSITORY = "legeling/prompthub-market";
    `,
    "packages/core/src/community-share/package-share.ts": `
      const guide = {
        submissionGuideUrl: \`https://github.com/\${COMMUNITY_MARKET_REPOSITORY}#contributing\`,
      };
    `,
    "apps/desktop/src/renderer/utils/feedback-links.ts": `
      export const PROMPTHUB_GITHUB_REPO_URL = "https://github.com/legeling/PromptHub";
      export const PROMPTHUB_ISSUES_NEW_URL = "https://github.com/legeling/PromptHub/issues/new";
      export const PROMPTHUB_DISCORD_URL = "https://discord.gg/zmfWguWFB";
      const templates = ["bug-report.yml", "feature-request.yml"];
    `,
    ".github/ISSUE_TEMPLATE/bug-report.yml": "name: Bug Report\n",
    ".github/ISSUE_TEMPLATE/feature-request.yml": "name: Feature Request\n",
    "apps/desktop/src/renderer/components/resources/ResourcesModal.tsx": `
      const RESOURCES = [{ url: "https://docs.anthropic.com/en/docs/prompt-engineering" }];
    `,
    "apps/desktop/src/renderer/components/settings/AboutSettings.tsx": `
      export const About = () => <a href="https://github.com/legeling/PromptHub/releases/latest">Releases</a>;
    `,
    "packages/core/src/plugin-library/marketplace.ts": `
      export const SOURCES = [{ rawJsonUrl: "https://raw.githubusercontent.com/legeling/PromptHub/main/.agents/plugins/marketplace.json" }];
    `,
    ...overrides,
  };
}

function makeResponse(
  body,
  status = 200,
  contentType = "application/json",
  onRelease = undefined,
) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const bytes = Buffer.from(text, "utf8");
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => (name.toLowerCase() === "content-type" ? contentType : null),
    },
    arrayBuffer: async () => {
      if (onRelease) onRelease();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
    json: async () => JSON.parse(text),
    text: async () => {
      if (onRelease) onRelease();
      return text;
    },
  };
}

test("extracts real user-facing public targets from the repository in offline static mode", () => {
  const { targets, errors } = collectPublicLinkTargets(REPO_ROOT);
  assert.deepEqual(errors, []);
  assert.ok(targets.length >= 15, `expected >= 15 targets, got ${targets.length}`);

  const ids = new Set(targets.map((target) => target.id));
  for (const expectedId of [
    "market-edge-health",
    "market-edge-prompts-index",
    "market-edge-community-shares",
    "market-static-prompts-index",
    "market-static-prompts-subpath-index",
    "community-market-contributing",
    "community-market-issues-new",
    "feedback-github-repo",
    "feedback-discord",
    "feedback-issue-template-bug-report.yml",
    "feedback-issue-template-feature-request.yml",
  ]) {
    assert.equal(ids.has(expectedId), true, `missing extracted target ${expectedId}`);
  }
});

test("rejects placeholder URLs and missing issue templates in static mode", () => {
  const root = createTempRepo(
    buildMinimalCompliantRepoFiles({
      "packages/shared/types/market.ts": `
        export const MARKET_DEFAULTS = {
          DEFAULT_EDGE_BASE_URL: "https://market.example.com",
          DEFAULT_STATIC_DIST_RAW_BASE_URL: "https://raw.githubusercontent.com/<org>/repo/dist",
        } as const;
      `,
    }),
  );
  fs.unlinkSync(path.join(root, ".github/ISSUE_TEMPLATE/feature-request.yml"));

  try {
    const { errors } = collectPublicLinkTargets(root);
    assert.ok(errors.some((e) => e.includes("disallowed placeholder/local/proxy host")));
    assert.ok(errors.some((e) => e.includes("unexpanded placeholder")));
    assert.ok(errors.some((e) => e.includes("feature-request.yml")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("passes live verification when all targets return 200, anchors exist, prompt index is non-empty, and covers resolve", async () => {
  const root = createTempRepo(buildMinimalCompliantRepoFiles());
  const sampleIndex = {
    schemaVersion: 1,
    items: [
      {
        id: "sample-image-prompt",
        coverUrl: "prompts/sample-image-prompt/media/cover.png",
      },
    ],
  };

  try {
    const report = await runPublicLinkGuard(root, {
      live: true,
      fetchFn: async (url) => {
        if (url.endsWith("/health")) {
          return makeResponse({ ok: true });
        }
        if (url.endsWith("/v1/index/prompts") || url.endsWith("prompts-index.json") || url.endsWith("prompts/index.json")) {
          return makeResponse(sampleIndex);
        }
        if (url.endsWith("/v1/community/shares/prompt")) {
          return makeResponse({ kind: "prompt", items: [] });
        }
        if (url.endsWith("/cover.png")) {
          return makeResponse("PNGDATA", 200, "image/png");
        }
        if (url === "https://github.com/legeling/prompthub-market") {
          return makeResponse('<h2 id="user-content-contributing">Contributing</h2>', 200, "text/html");
        }
        if (url.endsWith("marketplace.json")) {
          return makeResponse({ plugins: [] });
        }
        return makeResponse("ok", 200, "text/html");
      },
    });

    assert.deepEqual(report.errors, []);
    assert.ok(report.checkedCount >= 10);
    assert.equal(report.mediaCheckedCount, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("fails closed in live mode on 404 link, missing anchor, empty prompt index, or broken cover", async () => {
  const root = createTempRepo(buildMinimalCompliantRepoFiles());

  try {
    const report = await runPublicLinkGuard(root, {
      live: true,
      fetchFn: async (url) => {
        if (url.endsWith("/health")) {
          return makeResponse({ ok: true });
        }
        if (url.endsWith("/v1/index/prompts")) {
          return makeResponse({ schemaVersion: 1, items: [] });
        }
        if (url.endsWith("prompts-index.json")) {
          return makeResponse({
            schemaVersion: 1,
            items: [{ id: "broken-cover", coverUrl: "prompts/broken-cover/media/cover.png" }],
          });
        }
        if (url.endsWith("prompts/index.json")) {
          return makeResponse({ schemaVersion: 1, items: [{ id: "ok" }] });
        }
        if (url.endsWith("/cover.png")) {
          return makeResponse("missing", 404, "text/plain");
        }
        if (url.endsWith("/v1/community/shares/prompt")) {
          return makeResponse({ kind: "prompt", items: [] });
        }
        if (url === "https://github.com/legeling/prompthub-market") {
          return makeResponse("<h1>No contributing section here</h1>", 200, "text/html");
        }
        if (url.includes("docs.anthropic.com")) {
          return makeResponse("Not Found", 404, "text/html");
        }
        if (url.endsWith("marketplace.json")) {
          return makeResponse({ plugins: [] });
        }
        return makeResponse("ok", 200, "text/html");
      },
    });

    assert.ok(report.errors.some((e) => e.includes("must be non-empty")));
    assert.ok(report.errors.some((e) => e.includes("Missing expected anchor #contributing")));
    assert.ok(report.errors.some((e) => e.includes("Expected HTTP 200") && e.includes("docs.anthropic.com")));
    assert.ok(report.errors.some((e) => e.includes("broken-cover") && e.includes("HTTP 404")));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("rejects pages that only link to #anchor via href without a real target id/name and always drains bodies", async () => {
  const root = createTempRepo(buildMinimalCompliantRepoFiles());
  let totalRequests = 0;
  let releasedBodies = 0;

  try {
    const report = await runPublicLinkGuard(root, {
      live: true,
      fetchFn: async (url) => {
        totalRequests += 1;
        const markReleased = () => {
          releasedBodies += 1;
        };
        if (url.endsWith("/health")) {
          return makeResponse({ ok: true }, 200, "application/json", markReleased);
        }
        if (url.endsWith("/v1/index/prompts") || url.endsWith("prompts-index.json") || url.endsWith("prompts/index.json")) {
          return makeResponse({ schemaVersion: 1, items: [{ id: "ok" }] }, 200, "application/json", markReleased);
        }
        if (url.endsWith("/v1/community/shares/prompt")) {
          return makeResponse({ kind: "prompt", items: [] }, 200, "application/json", markReleased);
        }
        if (url === "https://github.com/legeling/prompthub-market") {
          return makeResponse(
            '<nav><a href="#contributing">Jump to Contributing</a></nav><h1>No heading id here</h1>',
            200,
            "text/html",
            markReleased,
          );
        }
        if (url.endsWith("marketplace.json")) {
          return makeResponse({ plugins: [] }, 200, "application/json", markReleased);
        }
        return makeResponse("ok", 200, "text/html", markReleased);
      },
    });

    assert.ok(
      report.errors.some((e) => e.includes("Missing expected anchor #contributing")),
      `expected href-only anchor to fail, got: ${JSON.stringify(report.errors)}`,
    );
    assert.equal(releasedBodies, totalRequests);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("hasHtmlAnchor parses real element id and anchor name attributes while rejecting data-id, comments, scripts, and meta name", () => {
  assert.equal(
    hasHtmlAnchor('<div data-id="contributing">Not an anchor</div>', "contributing"),
    false,
  );
  assert.equal(
    hasHtmlAnchor('<!-- <h2 id="contributing">Commented heading</h2> --><p>Body</p>', "contributing"),
    false,
  );
  assert.equal(
    hasHtmlAnchor('<script>const s = \'<h2 id="contributing">Fake</h2>\';</script>', "contributing"),
    false,
  );
  assert.equal(
    hasHtmlAnchor('<meta name="contributing" content="1">', "contributing"),
    false,
  );
  assert.equal(
    hasHtmlAnchor('<a href="#contributing">Link only</a>', "contributing"),
    false,
  );

  assert.equal(
    hasHtmlAnchor('<h2 id = "contributing">Contributing</h2>', "contributing"),
    true,
  );
  assert.equal(
    hasHtmlAnchor("<h2 id = 'user-content-contributing'>Contributing</h2>", "contributing"),
    true,
  );
  assert.equal(
    hasHtmlAnchor("<h2 id = contributing>Contributing</h2>", "contributing"),
    true,
  );
  assert.equal(
    hasHtmlAnchor('<a name = "contributing"></a>', "contributing"),
    true,
  );
  assert.equal(
    hasHtmlAnchor('<div title="a > b" id="contributing">Quoted gt</div>', "contributing"),
    true,
  );
});

test("live anchor guard rejects data-id and commented headings while accepting spaced id attribute", async () => {
  const scenarios = [
    {
      name: "data-id only",
      html: '<div data-id="contributing">Data attribute only</div>',
      shouldPass: false,
    },
    {
      name: "commented heading only",
      html: '<!-- <h2 id="contributing">Old heading</h2> --><h1>Current</h1>',
      shouldPass: false,
    },
    {
      name: "valid spaced id attribute",
      html: '<section><h2 class="heading" id = "contributing">How to contribute</h2></section>',
      shouldPass: true,
    },
  ];

  for (const scenario of scenarios) {
    const root = createTempRepo(buildMinimalCompliantRepoFiles());
    try {
      const report = await runPublicLinkGuard(root, {
        live: true,
        fetchFn: async (url) => {
          if (url.endsWith("/health")) {
            return makeResponse({ ok: true });
          }
          if (
            url.endsWith("/v1/index/prompts") ||
            url.endsWith("prompts-index.json") ||
            url.endsWith("prompts/index.json")
          ) {
            return makeResponse({ schemaVersion: 1, items: [{ id: "ok" }] });
          }
          if (url.endsWith("/v1/community/shares/prompt")) {
            return makeResponse({ kind: "prompt", items: [] });
          }
          if (url === "https://github.com/legeling/prompthub-market") {
            return makeResponse(scenario.html, 200, "text/html");
          }
          if (url.endsWith("marketplace.json")) {
            return makeResponse({ plugins: [] });
          }
          return makeResponse("ok", 200, "text/html");
        },
      });

      const hasAnchorError = report.errors.some((e) =>
        e.includes("Missing expected anchor #contributing"),
      );
      if (scenario.shouldPass) {
        assert.deepEqual(
          report.errors,
          [],
          `expected ${scenario.name} to pass, got: ${JSON.stringify(report.errors)}`,
        );
      } else {
        assert.equal(
          hasAnchorError,
          true,
          `expected ${scenario.name} to fail anchor check, got: ${JSON.stringify(report.errors)}`,
        );
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("retries and fails when cover image body stalls mid-stream after HTTP 200", async () => {
  const root = createTempRepo(buildMinimalCompliantRepoFiles());
  const openSockets = new Set();
  let coverRequests = 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/stall-cover.png") {
      coverRequests += 1;
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": "800",
      });
      res.write(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      // Intentionally keep response open after 8 bytes to simulate mid-stream stall
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const sampleIndex = {
      schemaVersion: 1,
      items: [
        {
          id: "stalled-cover-item",
          coverUrl: "prompts/stalled-cover-item/media/cover.png",
        },
      ],
    };

    const report = await runPublicLinkGuard(root, {
      live: true,
      timeoutMs: 150,
      maxAttempts: 2,
      fetchFn: async (url, init) => {
        if (url.endsWith("/cover.png")) {
          return fetch(`${baseUrl}/stall-cover.png`, init);
        }
        if (url.endsWith("/health")) {
          return makeResponse({ ok: true });
        }
        if (
          url.endsWith("/v1/index/prompts") ||
          url.endsWith("prompts-index.json") ||
          url.endsWith("prompts/index.json")
        ) {
          return makeResponse(sampleIndex);
        }
        if (url.endsWith("/v1/community/shares/prompt")) {
          return makeResponse({ kind: "prompt", items: [] });
        }
        if (url === "https://github.com/legeling/prompthub-market") {
          return makeResponse(
            '<h2 id="user-content-contributing">Contributing</h2>',
            200,
            "text/html",
          );
        }
        if (url.endsWith("marketplace.json")) {
          return makeResponse({ plugins: [] });
        }
        return makeResponse("ok", 200, "text/html");
      },
    });

    // Two prompt indices with mediaBaseUrl × 2 maxAttempts = 4 cover requests
    assert.equal(coverRequests, 4, `expected 4 cover attempts (2 covers × 2 retries), got ${coverRequests}`);
    const coverErrors = report.errors.filter((e) => e.includes("stalled-cover-item"));
    assert.equal(
      coverErrors.length,
      2,
      `expected 2 cover errors for stalled streams, got: ${JSON.stringify(report.errors)}`,
    );
  } finally {
    for (const socket of openSockets) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("retries and fails on HTTP 200 zero-byte responses for both cover images and http200 pages, and recovers when retry succeeds", async () => {
  const root = createTempRepo(buildMinimalCompliantRepoFiles());
  let emptyCoverAttempts = 0;
  let emptyPageAttempts = 0;
  let flakyPageAttempts = 0;

  const server = http.createServer((req, res) => {
    if (req.url === "/empty-cover.png") {
      emptyCoverAttempts += 1;
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": "0",
      });
      res.end();
      return;
    }
    if (req.url === "/empty-page") {
      emptyPageAttempts += 1;
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Content-Length": "0",
      });
      res.end();
      return;
    }
    if (req.url === "/flaky-page") {
      flakyPageAttempts += 1;
      if (flakyPageAttempts === 1) {
        res.writeHead(200, {
          "Content-Type": "text/html",
          "Content-Length": "0",
        });
        res.end();
        return;
      }
      const body = "<html><body>recovered</body></html>";
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Content-Length": String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const sampleIndex = {
      schemaVersion: 1,
      items: [
        {
          id: "empty-cover-item",
          coverUrl: "prompts/empty-cover-item/media/cover.png",
        },
      ],
    };

    const report = await runPublicLinkGuard(root, {
      live: true,
      timeoutMs: 1000,
      maxAttempts: 2,
      fetchFn: async (url, init) => {
        if (url.endsWith("/cover.png")) {
          return fetch(`${baseUrl}/empty-cover.png`, init);
        }
        if (url.includes("docs.anthropic.com")) {
          return fetch(`${baseUrl}/empty-page`, init);
        }
        if (url.includes("discord.gg")) {
          return fetch(`${baseUrl}/flaky-page`, init);
        }
        if (url.endsWith("/health")) {
          return makeResponse({ ok: true });
        }
        if (
          url.endsWith("/v1/index/prompts") ||
          url.endsWith("prompts-index.json") ||
          url.endsWith("prompts/index.json")
        ) {
          return makeResponse(sampleIndex);
        }
        if (url.endsWith("/v1/community/shares/prompt")) {
          return makeResponse({ kind: "prompt", items: [] });
        }
        if (url === "https://github.com/legeling/prompthub-market") {
          return makeResponse(
            '<h2 id="user-content-contributing">Contributing</h2>',
            200,
            "text/html",
          );
        }
        if (url.endsWith("marketplace.json")) {
          return makeResponse({ plugins: [] });
        }
        return makeResponse("ok", 200, "text/html");
      },
    });

    assert.equal(emptyCoverAttempts, 4, `expected 2 covers × 2 retries = 4, got ${emptyCoverAttempts}`);
    assert.equal(emptyPageAttempts, 2, `expected 1 empty http200 page × 2 retries = 2, got ${emptyPageAttempts}`);
    assert.equal(flakyPageAttempts, 2, `expected flaky http200 page to retry once and recover, got ${flakyPageAttempts}`);

    const coverErrors = report.errors.filter((e) => e.includes("empty-cover-item"));
    assert.equal(coverErrors.length, 2, `expected 2 empty cover errors, got: ${JSON.stringify(report.errors)}`);
    assert.ok(
      report.errors.some((e) => e.includes("docs.anthropic.com") && e.includes("Empty HTTP 200 response body")),
      `expected empty http200 page error, got: ${JSON.stringify(report.errors)}`,
    );
    assert.equal(
      report.errors.some((e) => e.includes("discord.gg")),
      false,
      `expected flaky http200 page to recover on retry, got: ${JSON.stringify(report.errors)}`,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
