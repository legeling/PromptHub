import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  findLatestStableRelease,
  parseReleaseChannels,
} from "../website/scripts/release-metadata.mjs";
import { validateChangelogReleaseFormat } from "./changelog-format-guard.mjs";

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DEVELOPMENT_BADGE = "development-main";
const RELEASE_CHANNELS_FILE = "release-channels.json";
const CHANGELOG_FILE = "CHANGELOG.md";
const WEBSITE_CHANGELOG_FILE = "website/src/content/docs/changelog.md";
const GENERATED_RELEASE_FILE = "website/src/generated/release.ts";
const CLI_TYPES_FILE = "packages/core/src/cli/types.ts";
const MOBILE_APP_CONFIG_FILE = "apps/mobile/app.json";

const SHIPPED_MANIFESTS = [
  "package.json",
  "apps/desktop/package.json",
  "apps/cli/package.json",
  "apps/web/package.json",
  "apps/web-cloudflare/package.json",
  "apps/mobile/package.json",
];

const PRODUCT_READMES = [
  "README.md",
  "docs/README.en.md",
  "docs/README.zh-TW.md",
  "docs/README.ja.md",
  "docs/README.de.md",
  "docs/README.es.md",
  "docs/README.fr.md",
];

const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const EXPECTED_VERSION = readJson("package.json").version;

/**
 * 读取并解析仓库内 JSON 文件。
 *
 * @param {string} relativePath 相对仓库根目录路径
 * @returns {Record<string, unknown>} 解析后的 JSON 对象
 * @throws {Error} 当文件不存在或 JSON 无效时抛出异常
 */
function readJson(relativePath) {
  return JSON.parse(
    fs.readFileSync(path.join(REPOSITORY_ROOT, relativePath), "utf8"),
  );
}

/**
 * 读取仓库内 UTF-8 文本文件。
 *
 * @param {string} relativePath 相对仓库根目录路径
 * @returns {string} 文件全文
 * @throws {Error} 当文件不存在或不可读时抛出异常
 */
function readText(relativePath) {
  return fs.readFileSync(path.join(REPOSITORY_ROOT, relativePath), "utf8");
}

/**
 * 判断当前开发版本号是否已被 `release-channels.json` 声明为已发布的预览版。
 *
 * @param {Record<string, unknown>} channels 已解析的发布渠道配置
 * @param {string} candidateVersion 当前仓库 `package.json` 版本号
 * @returns {boolean} 是否匹配已发布预览版
 * @throws {Error} 本函数不主动抛出异常
 */
function isPublishedPreviewCandidate(channels, candidateVersion) {
  const preview = channels.preview;
  if (typeof preview !== "object" || preview === null) {
    return false;
  }

  return (
    preview.version === candidateVersion &&
    preview.published === true &&
    preview.tag === `v${candidateVersion}` &&
    typeof preview.releasedAt === "string" &&
    ISO_DATE_PATTERN.test(preview.releasedAt)
  );
}

test("gives the release candidate a semver identity, changelog section, and valid release-channels.json", () => {
  assert.match(EXPECTED_VERSION, SEMVER_PATTERN);
  assert.ok(readText(CHANGELOG_FILE).includes(`## [${EXPECTED_VERSION}]`));

  const channels = parseReleaseChannels(readText(RELEASE_CHANNELS_FILE));
  const stable = findLatestStableRelease(readText(CHANGELOG_FILE), channels);
  assert.equal(stable.version, channels.stable.version);
});

test("keeps every shipped distribution on the release candidate version", () => {
  for (const relativePath of SHIPPED_MANIFESTS) {
    assert.equal(readJson(relativePath).version, EXPECTED_VERSION, relativePath);
  }

  assert.equal(
    readJson(MOBILE_APP_CONFIG_FILE).expo.version,
    EXPECTED_VERSION,
  );
});

test("keeps the standalone CLI runtime version aligned", () => {
  const source = readText(CLI_TYPES_FILE);
  const escapedVersion = EXPECTED_VERSION.replaceAll(".", String.raw`\.`);
  assert.match(
    source,
    new RegExp(`export const CLI_VERSION = ["']${escapedVersion}["']`),
  );
});

test("separates development identity from published downloads in every README", () => {
  const channels = parseReleaseChannels(readText(RELEASE_CHANNELS_FILE));
  const stableRelease = findLatestStableRelease(
    readText(CHANGELOG_FILE),
    channels,
  );
  const stableBadge = `release-v${stableRelease.version}_stable`;
  const isPrereleaseCandidate = EXPECTED_VERSION.includes("-");
  const previewPublished = isPublishedPreviewCandidate(
    channels,
    EXPECTED_VERSION,
  );

  for (const relativePath of PRODUCT_READMES) {
    const source = readText(relativePath);
    let changelogPath = "./CHANGELOG.md#unreleased";
    if (relativePath.startsWith("docs/")) {
      changelogPath = "../CHANGELOG.md#unreleased";
    }

    assert.ok(source.includes(DEVELOPMENT_BADGE), relativePath);
    assert.ok(source.includes(stableBadge), relativePath);
    assert.ok(source.includes(changelogPath), relativePath);
    assert.ok(source.includes(`\`${EXPECTED_VERSION}\``), relativePath);
    assert.ok(source.includes("releases/latest/download/"), relativePath);

    const downloads = [
      ...source.matchAll(/releases\/latest\/download\/([^\s)]+)/g),
    ];
    for (const [, filename] of downloads) {
      assert.ok(
        filename.includes(`-${stableRelease.version}-`),
        `${relativePath}: ${filename}`,
      );
    }

    assert.ok(source.includes(`### v${stableRelease.version}`), relativePath);
    assert.doesNotMatch(source, /Preview-v0\.6\.0--beta/, relativePath);
    assert.doesNotMatch(source, /spec\/releases\//, relativePath);

    if (isPrereleaseCandidate) {
      const releaseTagUrl = `releases/tag/v${EXPECTED_VERSION}`;
      if (previewPublished) {
        assert.ok(
          source.includes(releaseTagUrl),
          `${relativePath} must link published preview ${EXPECTED_VERSION} to ${releaseTagUrl}`,
        );
      } else {
        assert.equal(
          source.includes(releaseTagUrl),
          false,
          `${relativePath} must not link unpublished candidate ${EXPECTED_VERSION} as a published release tag`,
        );
        assert.ok(
          source.includes("CHANGELOG.md"),
          `${relativePath} must point unpublished candidate ${EXPECTED_VERSION} to CHANGELOG.md`,
        );
      }
    }

    assert.doesNotMatch(source, /^(?:<{7}|={7}|>{7})/m, relativePath);
  }
});

test("publishes main-only changes as unreleased and synchronizes website history", () => {
  const changelog = readText(CHANGELOG_FILE);
  const channels = parseReleaseChannels(readText(RELEASE_CHANNELS_FILE));
  const stableRelease = findLatestStableRelease(changelog, channels);

  const unreleased = changelog.match(
    /^## \[Unreleased\]\r?\n([\s\S]*?)(?=^## \[)/m,
  );
  assert.ok(unreleased, "The changelog must separate unreleased main changes");
  assert.ok(unreleased[1].includes(stableRelease.version));
  assert.ok(unreleased[1].includes("###"));
  assert.equal(readText(WEBSITE_CHANGELOG_FILE), changelog);

  assert.ok(
    readText(GENERATED_RELEASE_FILE).includes(
      `export const RELEASE_VERSION = "${stableRelease.version}";`,
    ),
    "Website downloads must still use the explicit published stable record",
  );
});

test("enforces release notes format contract for 0.6.4 and 0.6.5+ changelog sections", () => {
  const result = validateChangelogReleaseFormat(readText(CHANGELOG_FILE));
  assert.ok(
    result.checkedVersions.includes("0.6.4"),
    "Format guard must inspect 0.6.4 and newer sections",
  );
  assert.deepEqual(result.violations, []);
});

test("enforces <!-- lang:zh --> block-split on 0.6.5+, keeps 0.6.4 whitelist check, and ignores older archives", () => {
  const validV065Sample = `## [0.6.5] - 2026-12-20

### Community Ecosystem

- **Community Store**: Browse and import shared prompts.

---

<!-- lang:zh -->

### 社区生态

- **社区商店**：浏览并导入社区分享的提示词。
`;
  const validResult = validateChangelogReleaseFormat(validV065Sample);
  assert.deepEqual(validResult.checkedVersions, ["0.6.5"]);
  assert.deepEqual(validResult.violations, []);

  const invalidSample = `## [0.6.6] - 2026-12-28

### Features

- **Mixed leak**: 这里不该出现中文。

---

<!-- lang:zh -->

### Only English

- Missing Chinese content here.

## [0.6.5-beta.1]

### Features

- Missing lang:zh marker completely.

## [0.6.4] - 2026-12-07

### 性能优化 / Performance

- 无加粗中文说明。
  - Unbolded English description.

## [0.6.4-beta.1]

### 问题修复 / Fixes

- 历史预发布无加粗条目应跳过检查。
  - Historical prerelease entry should be ignored.

## [0.6.3] - 2026-11-21

### 新功能与改进 / Features and improvements

- 历史版本旧标题应跳过检查。
  - Historical section heading should be ignored.
`;
  const result = validateChangelogReleaseFormat(invalidSample);
  assert.deepEqual(result.checkedVersions, ["0.6.6", "0.6.5-beta.1", "0.6.4"]);
  assert.ok(result.violations.some((msg) => msg.includes("上半英文块严禁混入中文")));
  assert.ok(result.violations.some((msg) => msg.includes("下半中文块必须包含有效中文")));
  assert.ok(result.violations.some((msg) => msg.includes("必须包含独立一行 <!-- lang:zh -->")));
  assert.ok(result.violations.some((msg) => msg.includes("Performance")));
  assert.ok(result.violations.some((msg) => msg.includes("中文主条目必须使用")));
});
