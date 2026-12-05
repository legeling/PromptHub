import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { findLatestStableRelease } from "./release-metadata.mjs";

const SCHEMA_VERSION = 1;
const REPOSITORY_SLUG = "legeling/PromptHub";
const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "../..");

/**
 * 构造测试用的 `release-channels.json` 序列化文本。
 *
 * @param {Record<string, unknown>} stable 稳定通道配置对象
 * @returns {string} JSON 字符串
 * @throws {Error} 当对象无法序列化时抛出异常
 */
function buildChannelsJson(stable) {
  return JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    repository: REPOSITORY_SLUG,
    stable,
  });
}

test("keeps a prepared stable version behind the explicitly published stable release", () => {
  const changelog = `## [Unreleased]

## [0.6.0] - 2026-07-30

## [0.5.9] - 2026-07-14
`;
  const channelsJson = buildChannelsJson({
    version: "0.5.9",
    tag: "v0.5.9",
    published: true,
    releasedAt: "2026-07-14",
  });

  assert.deepEqual(findLatestStableRelease(changelog, channelsJson), {
    version: "0.5.9",
    date: "2026-07-14",
    tag: "v0.5.9",
  });
});

test("rejects release-channels without an explicitly published stable release", () => {
  const channelsJson = buildChannelsJson({
    version: "0.6.0",
    tag: "v0.6.0",
    published: false,
    releasedAt: "2026-07-30",
  });

  assert.throws(() => {
    findLatestStableRelease("## [0.6.0] - 2026-07-30", channelsJson);
  }, /No published stable release found/);
});

test("rejects prerelease versions declared in the stable channel", () => {
  const channelsJson = buildChannelsJson({
    version: "0.6.4-beta.1",
    tag: "v0.6.4-beta.1",
    published: true,
    releasedAt: "2026-11-25",
  });

  assert.throws(() => {
    findLatestStableRelease("## [0.6.4-beta.1] - 2026-11-25", channelsJson);
  }, /Published stable version must be plain semver/);
});

test("rejects published stable releases without a dated changelog entry", () => {
  const changelog = `## [Unreleased]

## [0.6.0-beta.1] - 2026-07-30
`;
  const channelsJson = buildChannelsJson({
    version: "0.5.9",
    tag: "v0.5.9",
    published: true,
    releasedAt: "2026-07-14",
  });

  assert.throws(() => {
    findLatestStableRelease(changelog, channelsJson);
  }, /No dated changelog entry found for published stable 0\.5\.9/);
});

test("rejects date drift between release-channels.json and CHANGELOG.md", () => {
  const changelog = `## [Unreleased]

## [0.6.3] - 2026-11-21
`;
  const channelsJson = buildChannelsJson({
    version: "0.6.3",
    tag: "v0.6.3",
    published: true,
    releasedAt: "2026-11-22",
  });

  assert.throws(() => {
    findLatestStableRelease(changelog, channelsJson);
  }, /does not match release-channels\.json releasedAt/);
});

test("resolves the live repository release-channels.json against CHANGELOG.md", () => {
  const changelog = fs.readFileSync(
    path.join(REPO_ROOT, "CHANGELOG.md"),
    "utf8",
  );
  const channelsJson = fs.readFileSync(
    path.join(REPO_ROOT, "release-channels.json"),
    "utf8",
  );

  const stable = findLatestStableRelease(changelog, channelsJson);
  assert.match(stable.version, /^\d+\.\d+\.\d+$/);
  assert.match(stable.date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(stable.tag, `v${stable.version}`);
});
