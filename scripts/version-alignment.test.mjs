import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  findLatestStableRelease,
  parseReleaseChannels,
} from "../website/scripts/release-metadata.mjs";

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const HAN_CHARACTER_PATTERN = /\p{Script=Han}/u;
const LATIN_LETTER_PATTERN = /[A-Za-z]/;
const ALLOWED_RELEASE_CATEGORY_HEADINGS = new Set([
  "### 新功能 / Features",
  "### 改进 / Improvements",
  "### 问题修复 / Fixes",
  "### 安全 / Security",
  "### 维护 / Maintenance",
  "### 升级说明 / Upgrade notes",
]);
const CHINESE_BOLD_ENTRY_PATTERN = /^- \*\*([^*]+)\*\*[：:]\s*\S/;
const ENGLISH_BOLD_SUBENTRY_PATTERN = /^  - \*\*([^*]+)\*\*:\s*\S/;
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

/**
 * 判断 SemVer 版本号是否大于等于 `0.6.4`（严格遵循 SemVer 规则，`0.6.4-beta.1 < 0.6.4`）。
 *
 * @param {string} version 符合 `SEMVER_PATTERN` 的版本号
 * @returns {boolean} 是否需要执行新版更新日志格式守卫
 * @throws {Error} 本函数不主动抛出异常
 */
function isVersionAtLeast064(version) {
  const [corePart] = version.split("-");
  const [majorStr, minorStr, patchStr] = corePart.split(".");
  const major = Number(majorStr);
  const minor = Number(minorStr);
  const patch = Number(patchStr);

  if (major !== 0) {
    return major > 0;
  }
  if (minor !== 6) {
    return minor > 6;
  }
  if (patch !== 4) {
    return patch > 4;
  }
  return !version.includes("-");
}

/**
 * 校验 `CHANGELOG.md` 中 `0.6.4` 及之后版本章节的分类标题白名单与双语加粗条目结构。
 *
 * @param {string} changelogContent `CHANGELOG.md` 全文
 * @returns {{ checkedVersions: string[]; violations: string[] }} 已检版本列表与违规说明列表
 * @throws {Error} 本函数不主动抛出异常
 */
function validateChangelogReleaseFormat(changelogContent) {
  const headingMatches = [
    ...changelogContent.matchAll(/^## \[([^\]\r\n]+)\].*$/gm),
  ];
  const checkedVersions = [];
  const violations = [];

  for (let idx = 0; idx < headingMatches.length; idx += 1) {
    const label = headingMatches[idx][1].trim();
    if (label === "Unreleased" || !SEMVER_PATTERN.test(label)) {
      continue;
    }
    if (!isVersionAtLeast064(label)) {
      continue;
    }

    checkedVersions.push(label);
    const startOffset =
      headingMatches[idx].index + headingMatches[idx][0].length;
    let endOffset = changelogContent.length;
    if (idx + 1 < headingMatches.length) {
      endOffset = headingMatches[idx + 1].index;
    }
    const sectionBody = changelogContent.slice(startOffset, endOffset);
    const lines = sectionBody.split(/\r?\n/);

    let inCodeFence = false;
    let currentCategory = null;
    let categoryCount = 0;
    let entriesInCategory = 0;

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const rawLine = lines[lineIndex];
      const trimmed = rawLine.trim();

      if (trimmed.startsWith("```")) {
        inCodeFence = !inCodeFence;
        continue;
      }
      if (inCodeFence || trimmed.length === 0) {
        continue;
      }

      if (rawLine.startsWith("### ")) {
        if (currentCategory !== null && entriesInCategory === 0) {
          violations.push(
            `[${label}] 分类 "${currentCategory}" 缺少更新条目`,
          );
        }
        if (!ALLOWED_RELEASE_CATEGORY_HEADINGS.has(trimmed)) {
          violations.push(
            `[${label}] 非白名单分类标题 "${trimmed}"（允许：${[...ALLOWED_RELEASE_CATEGORY_HEADINGS].join(" / ")}）`,
          );
        }
        currentCategory = trimmed;
        categoryCount += 1;
        entriesInCategory = 0;
        continue;
      }

      if (rawLine.startsWith("- ")) {
        if (currentCategory === null) {
          violations.push(`[${label}] 条目未归属任何三级分类标题: ${trimmed}`);
        }
        const zhMatch = CHINESE_BOLD_ENTRY_PATTERN.exec(rawLine);
        if (zhMatch === null || !HAN_CHARACTER_PATTERN.test(zhMatch[1])) {
          violations.push(
            `[${label}] 中文主条目必须使用 "- **中文短标题**：中文说明" 格式: ${trimmed}`,
          );
        }

        const nextLine = lines[lineIndex + 1] ?? "";
        const enMatch = ENGLISH_BOLD_SUBENTRY_PATTERN.exec(nextLine);
        if (
          enMatch === null ||
          HAN_CHARACTER_PATTERN.test(enMatch[1]) ||
          !LATIN_LETTER_PATTERN.test(enMatch[1])
        ) {
          violations.push(
            `[${label}] 中文条目 "${trimmed.slice(0, 48)}" 下方必须紧跟 2 空格缩进英文加粗子条目 "- **English Title**: English description"`,
          );
          if (/^\s+- /.test(nextLine)) {
            lineIndex += 1;
          }
        } else {
          lineIndex += 1;
        }
        entriesInCategory += 1;
        continue;
      }

      if (/^\s+- /.test(rawLine)) {
        violations.push(`[${label}] 出现未与中文主条目配对的缩进子条目: ${trimmed}`);
      }
    }

    if (categoryCount === 0) {
      violations.push(`[${label}] 缺少任何白名单三级分类标题`);
    } else if (currentCategory !== null && entriesInCategory === 0) {
      violations.push(`[${label}] 分类 "${currentCategory}" 缺少更新条目`);
    }
  }

  return { checkedVersions, violations };
}

test("enforces bilingual category whitelist and bold-entry format for 0.6.4+ changelog sections", () => {
  const result = validateChangelogReleaseFormat(readText(CHANGELOG_FILE));
  assert.ok(
    result.checkedVersions.includes("0.6.4"),
    "Format guard must inspect 0.6.4 and newer sections",
  );
  assert.deepEqual(result.violations, []);
});

test("rejects non-whitelisted headings and unbolded or unpaired entries on 0.6.4+ while ignoring older archives", () => {
  const invalidSample = `## [0.6.5] - 2026-12-20

### 新功能与改进 / Features and improvements

- **合法标题**：中文说明。
  - **Valid title**: English description.

### 性能优化 / Performance

- 无加粗中文说明。
  - Unbolded English description.

### 问题修复 / Fixes

- **缺失英文配对**：只有中文行。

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
  assert.deepEqual(result.checkedVersions, ["0.6.5"]);
  assert.equal(result.violations.length, 5);
  assert.ok(
    result.violations.some((msg) => msg.includes("Features and improvements")),
  );
  assert.ok(result.violations.some((msg) => msg.includes("Performance")));
  assert.ok(result.violations.some((msg) => msg.includes("中文主条目必须使用")));
  assert.ok(result.violations.some((msg) => msg.includes("紧跟 2 空格缩进英文加粗子条目")));
});
