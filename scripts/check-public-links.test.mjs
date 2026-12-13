import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  collectPublicLinkTargets,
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
