import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  findLatestStableRelease,
  parseReleaseChannels,
} from "./release-metadata.mjs";

const CDN_MIRROR_ENV_KEY = "PROMPTHUB_USE_CDN_MIRROR";
const CDN_MIRROR_ENABLED_VALUE = "1";
const DEFAULT_CDN_PUBLIC_BASE =
  "https://pub-fff1cbc0121241d480624bd3de5a2735.r2.dev";
const GITHUB_RELEASE_DOWNLOAD_BASE =
  "https://github.com/legeling/PromptHub/releases/latest/download";
const ZH_SKILL_HEADING_PATTERN =
  /### 🧩 Skill 技能管理（v\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?）/;
const EN_SKILL_HEADING_PATTERN =
  /### 🧩 Skill Management \(v\d+\.\d+\.\d+(?:-[A-Za-z0-9.]+)?\)/;

const currentFilePath = fileURLToPath(import.meta.url);
const currentDirPath = path.dirname(currentFilePath);
const websiteRoot = path.resolve(currentDirPath, "..");
const repoRoot = path.resolve(websiteRoot, "..");

const rootChangelogPath = path.join(repoRoot, "CHANGELOG.md");
const releaseChannelsPath = path.join(repoRoot, "release-channels.json");
const generatedReleasePath = path.join(websiteRoot, "src/generated/release.ts");
const websiteChangelogPath = path.join(
  websiteRoot,
  "src/content/docs/changelog.md",
);
const zhIntroPath = path.join(websiteRoot, "src/content/docs/introduction.md");
const enIntroPath = path.join(
  websiteRoot,
  "src/content/docs/en/introduction.md",
);

const changelog = fs.readFileSync(rootChangelogPath, "utf8");
const rawChannels = fs.readFileSync(releaseChannelsPath, "utf8");
const channels = parseReleaseChannels(rawChannels);
const {
  version,
  date: releaseDate,
  tag: releaseTag,
} = findLatestStableRelease(changelog, channels);

// Public website metadata follows the explicit published stable entry in
// release-channels.json, never the development build version in package.json.
// The CDN mirror stays opt-in until R2 latest/ binaries are confirmed 200 OK.
const useCdnMirror =
  process.env[CDN_MIRROR_ENV_KEY] === CDN_MIRROR_ENABLED_VALUE;

let cdnPublicBase = DEFAULT_CDN_PUBLIC_BASE;
if (
  typeof channels.mirrors === "object" &&
  channels.mirrors !== null &&
  typeof channels.mirrors.r2PublicBase === "string" &&
  channels.mirrors.r2PublicBase.trim().length > 0
) {
  cdnPublicBase = channels.mirrors.r2PublicBase.trim();
}

/**
 * 按是否启用 R2 镜像生成 6 平台稳定版下载地址映射。
 *
 * @param {boolean} enableMirror 是否切换至 R2 固定文件名镜像
 * @param {string} stableVersion 已发布稳定版版本号
 * @param {string} mirrorBase R2 公开访问基址
 * @returns {Record<string, string>} 6 平台下载链接对象
 * @throws {Error} 本函数不主动抛出异常
 */
function buildDownloadUrls(enableMirror, stableVersion, mirrorBase) {
  if (enableMirror) {
    return {
      macArm64: `${mirrorBase}/latest/PromptHub-arm64.dmg`,
      macX64: `${mirrorBase}/latest/PromptHub-x64.dmg`,
      windowsX64: `${mirrorBase}/latest/PromptHub-Setup-x64.exe`,
      windowsArm64: `${mirrorBase}/latest/PromptHub-Setup-arm64.exe`,
      linuxAppImage: `${mirrorBase}/latest/PromptHub-x64.AppImage`,
      linuxDeb: `${mirrorBase}/latest/PromptHub-amd64.deb`,
    };
  }

  return {
    macArm64: `${GITHUB_RELEASE_DOWNLOAD_BASE}/PromptHub-${stableVersion}-arm64.dmg`,
    macX64: `${GITHUB_RELEASE_DOWNLOAD_BASE}/PromptHub-${stableVersion}-x64.dmg`,
    windowsX64: `${GITHUB_RELEASE_DOWNLOAD_BASE}/PromptHub-Setup-${stableVersion}-x64.exe`,
    windowsArm64: `${GITHUB_RELEASE_DOWNLOAD_BASE}/PromptHub-Setup-${stableVersion}-arm64.exe`,
    linuxAppImage: `${GITHUB_RELEASE_DOWNLOAD_BASE}/PromptHub-${stableVersion}-x64.AppImage`,
    linuxDeb: `${GITHUB_RELEASE_DOWNLOAD_BASE}/PromptHub-${stableVersion}-amd64.deb`,
  };
}

const downloadUrls = buildDownloadUrls(useCdnMirror, version, cdnPublicBase);

const generatedReleaseSource = `export const RELEASE_VERSION = "${version}";
export const RELEASE_TAG = "${releaseTag}";
export const RELEASE_DATE = "${releaseDate}";

export const HERO_VERSION_BADGE = {
  zh: "${releaseTag} 版已发布",
  en: "${releaseTag} Released",
} as const;

export const RELEASE_DOWNLOAD_URLS = {
  macArm64:
    "${downloadUrls.macArm64}",
  macX64:
    "${downloadUrls.macX64}",
  windowsX64:
    "${downloadUrls.windowsX64}",
  windowsArm64:
    "${downloadUrls.windowsArm64}",
  linuxAppImage:
    "${downloadUrls.linuxAppImage}",
  linuxDeb:
    "${downloadUrls.linuxDeb}",
} as const;
`;

fs.mkdirSync(path.dirname(generatedReleasePath), {
  recursive: true,
});
fs.writeFileSync(generatedReleasePath, generatedReleaseSource);
fs.writeFileSync(websiteChangelogPath, changelog);

const zhIntro = fs
  .readFileSync(zhIntroPath, "utf8")
  .replace(ZH_SKILL_HEADING_PATTERN, `### 🧩 Skill 技能管理（${releaseTag}）`);
fs.writeFileSync(zhIntroPath, zhIntro);

const enIntro = fs
  .readFileSync(enIntroPath, "utf8")
  .replace(EN_SKILL_HEADING_PATTERN, `### 🧩 Skill Management (${releaseTag})`);
fs.writeFileSync(enIntroPath, enIntro);

let dateSuffix = "";
if (releaseDate.length > 0) {
  dateSuffix = ` (${releaseDate})`;
}

console.log(`[website] synced release metadata: ${releaseTag}${dateSuffix}`);
