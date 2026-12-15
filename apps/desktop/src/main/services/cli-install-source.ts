import type {
  CliInstallSourceOrigin,
  CliReleaseLookupWarningCode,
} from "@prompthub/shared/types";
import bundledReleaseChannels from "../../../../../release-channels.json";

export interface CliInstallSource {
  location: string;
  releaseTag: string;
  origin?: CliInstallSourceOrigin;
  fallback?: boolean;
  warningCode?: CliReleaseLookupWarningCode;
  warningMessage?: string;
}

export interface ResolveCliInstallSourceOptions {
  /** Override bundled `release-channels.json` metadata; pass `null` to disable local fallback. */
  bundledChannels?: unknown;
  /** Explicitly toggle the Cloudflare R2 mirror channel (defaults to `mirrors.cdnMirrorOptIn`). */
  r2MirrorEnabled?: boolean;
}

const EXPECTED_REPOSITORY = "legeling/PromptHub";
const RELEASES_API_URL =
  "https://api.github.com/repos/legeling/PromptHub/releases";
const LATEST_RELEASE_URL =
  "https://github.com/legeling/PromptHub/releases/latest";
const DOWNLOAD_ROOT = "https://github.com/legeling/PromptHub/releases/download";
const ALLOWED_R2_BASE_URL =
  "https://pub-fff1cbc0121241d480624bd3de5a2735.r2.dev";
const MIN_BUNDLED_CLI_VERSION = "0.7.0";
const R2_TIMEOUT_MS = 5_000;
const REDIRECT_TIMEOUT_MS = 5_000;
const API_TIMEOUT_MS = 6_000;

const STABLE_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const STABLE_TAG_RE = /^v?(\d+\.\d+\.\d+)$/;
const CLI_TARBALL_NAME_RE = /^prompthub-cli-(\d+\.\d+\.\d+)\.tgz$/;
const R2_CLI_DOWNLOAD_NAME_RE = /^prompthub-cli-(?:latest|\d+\.\d+\.\d+)\.tgz$/;
const GITHUB_LATEST_TAG_URL_RE =
  /^https:\/\/github\.com\/legeling\/PromptHub\/releases\/tag\/(v?(\d+\.\d+\.\d+))$/;
const GITHUB_DOWNLOAD_URL_RE =
  /^https:\/\/github\.com\/legeling\/PromptHub\/releases\/download\/(v?(\d+\.\d+\.\d+))\/prompthub-cli-(\d+\.\d+\.\d+)\.tgz$/;
const SHELL_UNSAFE_RE = /[\s"'`$&|;<>\\()[\]{}*?~!#\r\n\0]/;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareStableSemver(left: string, right: string): number {
  const leftMatch = STABLE_SEMVER_RE.exec(left);
  const rightMatch = STABLE_SEMVER_RE.exec(right);
  if (!leftMatch || !rightMatch) return -1;
  for (let index = 1; index <= 3; index += 1) {
    const diff = Number(leftMatch[index]) - Number(rightMatch[index]);
    if (diff !== 0) return diff;
  }
  return 0;
}

function normalizeTrustedR2Base(rawBase: unknown): string | null {
  if (typeof rawBase !== "string" || SHELL_UNSAFE_RE.test(rawBase)) {
    return null;
  }
  try {
    const parsed = new URL(rawBase);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    const normalized = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    return normalized === ALLOWED_R2_BASE_URL ? normalized : null;
  } catch {
    return null;
  }
}

function hasControlOrWhitespaceChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}

/**
 * 校验仅供 `HEAD` 探测使用的 GitHub 资产跳转目标地址：
 * 仅允许官方 `https://github.com` 与 `https://*.githubusercontent.com` 主机，
 * 允许带正常签名查询参数（`?` / `&`），但拒绝空白、控制字符、带凭据或非官方域名。
 * 该跳转地址绝不作为最终安装命令返回给包管理器。
 */
function isAllowedGitHubAssetRedirectUrl(rawUrl: string): boolean {
  if (!rawUrl || hasControlOrWhitespaceChar(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return false;
    }
    return (
      parsed.hostname === "github.com" ||
      parsed.hostname.endsWith(".githubusercontent.com")
    );
  } catch {
    return false;
  }
}

/**
 * 校验 CLI tarball 下载地址是否严格属于受信任的官方 GitHub Release 或已启用 R2 镜像白名单，
 * 且不包含任何 shell 元字符或越权路径。
 */
export function assertTrustedCliDownloadUrl(
  url: string,
  options?: { allowedR2Base?: string | null },
): string {
  if (typeof url !== "string" || !url || SHELL_UNSAFE_RE.test(url)) {
    throw new Error("Invalid CLI release asset URL");
  }

  const githubMatch = GITHUB_DOWNLOAD_URL_RE.exec(url);
  if (githubMatch && githubMatch[2] === githubMatch[3]) {
    return url;
  }

  const trustedR2Base = normalizeTrustedR2Base(options?.allowedR2Base);
  if (trustedR2Base && url.startsWith(`${trustedR2Base}/v`)) {
    const suffix = url.slice(`${trustedR2Base}/v`.length);
    const r2Match = /^(\d+\.\d+\.\d+)\/prompthub-cli-(\d+\.\d+\.\d+)\.tgz$/.exec(
      suffix,
    );
    if (r2Match && r2Match[1] === r2Match[2]) {
      return url;
    }
  }

  throw new Error("Invalid CLI release asset URL");
}

function getBundledR2Config(
  rawChannels: unknown,
  explicitEnabled?: boolean,
): { enabled: boolean; baseUrl: string | null } {
  const channels =
    rawChannels === undefined ? bundledReleaseChannels : rawChannels;
  const mirrors =
    record(channels) && record(channels.mirrors) ? channels.mirrors : null;
  const enabled =
    typeof explicitEnabled === "boolean"
      ? explicitEnabled
      : mirrors?.cdnMirrorOptIn === true;
  const baseUrl = normalizeTrustedR2Base(
    mirrors?.r2PublicBase ??
      (explicitEnabled === true ? ALLOWED_R2_BASE_URL : null),
  );
  return { enabled, baseUrl };
}

/**
 * 从随应用打包的 `release-channels.json` 解析已发布的稳定版 CLI tarball 兜底地址。
 * 仅认可 `schemaVersion === 1`、`stable.published === true` 且版本 `>= 0.7.0` 的纯稳定版。
 */
export function getBundledCliInstallSource(
  rawChannels: unknown = bundledReleaseChannels,
): (CliInstallSource & { origin: "bundled-fallback" }) | null {
  if (rawChannels === null || !record(rawChannels)) return null;
  if (
    rawChannels.schemaVersion !== 1 ||
    rawChannels.repository !== EXPECTED_REPOSITORY ||
    !record(rawChannels.stable) ||
    rawChannels.stable.published !== true
  ) {
    return null;
  }

  const version = rawChannels.stable.version;
  const tag = rawChannels.stable.tag;
  if (
    typeof version !== "string" ||
    !STABLE_SEMVER_RE.test(version) ||
    compareStableSemver(version, MIN_BUNDLED_CLI_VERSION) < 0 ||
    tag !== `v${version}`
  ) {
    return null;
  }

  const location = assertTrustedCliDownloadUrl(
    `${DOWNLOAD_ROOT}/${tag}/prompthub-cli-${version}.tgz`,
  );
  return {
    location,
    releaseTag: tag,
    origin: "bundled-fallback",
  };
}

/**
 * 将在线探测阶段收集到的异常归类为面向设置页的降级提示码。
 */
export function classifyCliReleaseLookupError(
  errors: readonly unknown[],
): CliReleaseLookupWarningCode {
  const combined = errors
    .map((error) =>
      error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    )
    .join("\n");

  if (/\bHTTP (?:403|429)\b|rate limit/i.test(combined)) {
    return "rate-limited";
  }
  if (
    /\b(?:TimeoutError|AbortError|ETIMEDOUT)\b|timed?\s*out|aborted/i.test(
      combined,
    )
  ) {
    return "timeout";
  }
  if (
    /\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ERR_NETWORK|ERR_INTERNET_DISCONNECTED)\b|fetch failed|network/i.test(
      combined,
    )
  ) {
    return "network";
  }
  return "unavailable";
}

function summarizeLookupErrors(errors: readonly unknown[]): string {
  const uniqueMessages = Array.from(
    new Set(
      errors
        .map((error) =>
          error instanceof Error ? error.message.trim() : String(error).trim(),
        )
        .filter(Boolean),
    ),
  );
  return uniqueMessages.join("; ");
}

async function resolveFromR2Mirror(
  fetcher: typeof fetch,
  r2Base: string,
): Promise<CliInstallSource> {
  const response = await fetcher(`${r2Base}/latest/latest.json`, {
    headers: {
      Accept: "application/json",
      "User-Agent": "PromptHub",
    },
    signal: AbortSignal.timeout(R2_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`CLI R2 mirror lookup failed: HTTP ${response.status}`);
  }
  const payload: unknown = await response.json();
  if (!record(payload)) {
    throw new Error("Invalid CLI R2 mirror manifest");
  }
  const version = payload.version;
  const tag = payload.tag;
  const downloads = payload.downloads;
  if (
    typeof version !== "string" ||
    !STABLE_SEMVER_RE.test(version) ||
    tag !== `v${version}` ||
    !record(downloads) ||
    typeof downloads.cli !== "string" ||
    !R2_CLI_DOWNLOAD_NAME_RE.test(downloads.cli)
  ) {
    throw new Error("Invalid CLI R2 mirror manifest");
  }

  const location = assertTrustedCliDownloadUrl(
    `${r2Base}/v${version}/prompthub-cli-${version}.tgz`,
    { allowedR2Base: r2Base },
  );
  return {
    location,
    releaseTag: tag,
    origin: "r2-mirror",
    fallback: false,
  };
}

async function fetchHeadWithRedirectSupport(
  fetcher: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<Response> {
  const response = await fetcher(url, {
    method: "HEAD",
    redirect: "manual",
    headers: {
      "User-Agent": "PromptHub",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.type === "opaqueredirect" || response.status === 0) {
    return fetcher(url, {
      method: "HEAD",
      redirect: "follow",
      headers: {
        "User-Agent": "PromptHub",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
  return response;
}

async function resolveFromGitHubLatestRedirect(
  fetcher: typeof fetch,
): Promise<CliInstallSource | null> {
  const latestResponse = await fetchHeadWithRedirectSupport(
    fetcher,
    LATEST_RELEASE_URL,
    REDIRECT_TIMEOUT_MS,
  );

  let targetUrl = "";
  if (latestResponse.status >= 300 && latestResponse.status < 400) {
    const locationHeader = latestResponse.headers.get("location")?.trim();
    if (!locationHeader) {
      throw new Error("Invalid CLI latest release redirect URL");
    }
    try {
      targetUrl = new URL(locationHeader, LATEST_RELEASE_URL).toString();
    } catch {
      throw new Error("Invalid CLI latest release redirect URL");
    }
  } else if (latestResponse.ok) {
    targetUrl = latestResponse.url;
  } else {
    throw new Error(
      `CLI latest release lookup failed: HTTP ${latestResponse.status}`,
    );
  }

  const tagMatch = GITHUB_LATEST_TAG_URL_RE.exec(targetUrl);
  if (!tagMatch) {
    throw new Error("Invalid CLI latest release redirect URL");
  }
  const [, releaseTag, version] = tagMatch;
  const candidateUrl = assertTrustedCliDownloadUrl(
    `${DOWNLOAD_ROOT}/${releaseTag}/prompthub-cli-${version}.tgz`,
  );

  const assetResponse = await fetchHeadWithRedirectSupport(
    fetcher,
    candidateUrl,
    REDIRECT_TIMEOUT_MS,
  );
  if (assetResponse.status === 404) {
    // Latest release has no CLI tarball (e.g. desktop-only release); let the
    // Releases API walk older stable releases.
    return null;
  }
  if (assetResponse.status >= 300 && assetResponse.status < 400) {
    const assetLocation = assetResponse.headers.get("location")?.trim();
    if (assetLocation && !isAllowedGitHubAssetRedirectUrl(assetLocation)) {
      throw new Error("Invalid CLI release asset redirect URL");
    }
    return {
      location: candidateUrl,
      releaseTag,
      origin: "github-latest-redirect",
      fallback: false,
    };
  }
  if (assetResponse.ok) {
    if (
      assetResponse.url &&
      !isAllowedGitHubAssetRedirectUrl(assetResponse.url)
    ) {
      throw new Error("Invalid CLI release asset redirect URL");
    }
    return {
      location: candidateUrl,
      releaseTag,
      origin: "github-latest-redirect",
      fallback: false,
    };
  }

  throw new Error(
    `CLI release asset probe failed: HTTP ${assetResponse.status}`,
  );
}

function findCliAsset(releases: unknown): CliInstallSource | null {
  if (!Array.isArray(releases)) {
    throw new Error("Invalid CLI release list response");
  }
  for (const release of releases) {
    if (
      !record(release) ||
      release.draft !== false ||
      release.prerelease !== false
    ) {
      continue;
    }
    const tag = release.tag_name;
    if (
      typeof tag !== "string" ||
      !STABLE_TAG_RE.test(tag) ||
      !Array.isArray(release.assets)
    ) {
      continue;
    }
    for (const asset of release.assets) {
      if (!record(asset) || typeof asset.name !== "string") {
        continue;
      }
      const assetMatch = CLI_TARBALL_NAME_RE.exec(asset.name);
      if (!assetMatch) {
        continue;
      }
      const expectedUrl = `${DOWNLOAD_ROOT}/${tag}/${asset.name}`;
      if (asset.browser_download_url !== expectedUrl) {
        throw new Error("Invalid CLI release asset URL");
      }
      return {
        location: assertTrustedCliDownloadUrl(expectedUrl),
        releaseTag: tag,
        origin: "github-releases-api",
        fallback: false,
      };
    }
  }
  return null;
}

async function resolveFromGitHubReleasesApi(
  fetcher: typeof fetch,
): Promise<CliInstallSource> {
  for (let page = 1; page <= 3; page += 1) {
    const response = await fetcher(
      `${RELEASES_API_URL}?per_page=100&page=${page}`,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "PromptHub",
        },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      throw new Error(`CLI release lookup failed: HTTP ${response.status}`);
    }
    const source = findCliAsset(await response.json());
    if (source) return source;
    if (!response.headers.get("link")?.includes('rel="next"')) break;
  }
  throw new Error(
    "No published CLI package was found in the available releases",
  );
}

/**
 * 多线路有序解析已发布的稳定版 CLI tarball 下载地址：
 * 1. 当 R2 镜像开启且通过域名白名单校验时，优先查询 R2 `latest/latest.json`；
 * 2. 查询轻量级 `github.com/.../releases/latest` 重定向并 `HEAD` 校验 tarball 存在性（不受 GitHub API 60 次/小时匿名限流影响）；
 * 3. 回退查询 GitHub Releases API（兼容最新 Release 未附带 CLI 资产的历史版本检索）；
 * 4. 若全部在线线路受限或超时，兜底返回随应用打包的 `release-channels.json` 已发布稳定版（>= 0.7.0）并标记降级提示。
 */
export async function resolveCliInstallSource(
  fetcher: typeof fetch = fetch,
  options?: ResolveCliInstallSourceOptions,
): Promise<CliInstallSource> {
  const errors: unknown[] = [];

  const r2Config = getBundledR2Config(
    options?.bundledChannels,
    options?.r2MirrorEnabled,
  );
  if (r2Config.enabled) {
    if (r2Config.baseUrl) {
      try {
        return await resolveFromR2Mirror(fetcher, r2Config.baseUrl);
      } catch (error) {
        errors.push(error);
      }
    } else {
      errors.push(new Error("Invalid CLI R2 mirror base URL"));
    }
  }

  try {
    const redirected = await resolveFromGitHubLatestRedirect(fetcher);
    if (redirected) return redirected;
  } catch (error) {
    errors.push(error);
  }

  try {
    return await resolveFromGitHubReleasesApi(fetcher);
  } catch (error) {
    errors.push(error);
  }

  const bundledFallback = getBundledCliInstallSource(options?.bundledChannels);
  if (bundledFallback) {
    return {
      ...bundledFallback,
      fallback: true,
      warningCode: classifyCliReleaseLookupError(errors),
      warningMessage: summarizeLookupErrors(errors),
    };
  }

  const lastError = errors[errors.length - 1];
  if (lastError instanceof Error) throw lastError;
  throw new Error(
    summarizeLookupErrors(errors) ||
      "No published CLI package was found in the available releases",
  );
}
