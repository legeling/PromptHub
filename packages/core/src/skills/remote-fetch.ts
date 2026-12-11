/**
 * Remote fetching and SSRF protection for skill installation.
 *
 * Contains network-level utilities (DNS resolution, private IP detection,
 * HTTP(S) fetching) and the high-level install-from-remote methods.
 */
import * as dns from "dns/promises";
import * as http from "http";
import * as https from "https";
import * as nodeNet from "net";
import {
  DEFAULT_GITLAB_HOST,
  isConfiguredGitLabRepoHost,
  isGitLabCustomUsername,
  matchesGitLabTargetHost,
  sanitizeGitLabUsernameField,
  type GitLabAuthConfig,
} from "@prompthub/shared/utils/gitlab-auth";

// ==================== Constants ====================

const REMOTE_FETCH_TIMEOUT_MS = 30_000;
/** Total time allowed for reading the response body (protects against slowloris) */
const REMOTE_FETCH_TRANSFER_TIMEOUT_MS = 60_000;
const REMOTE_FETCH_MAX_BYTES = 10 * 1024 * 1024;
const REMOTE_FETCH_MAX_REDIRECTS = 5;
const REMOTE_FETCH_TRUSTED_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "raw.githubusercontent.com",
  "skills.sh",
  "www.skills.sh",
  "clawhub.ai",
  "www.clawhub.ai",
]);

interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface ResolvePublicAddressOptions {
  allowPrivateNetwork?: boolean;
  /**
   * Allows synthetic 198.18/15 DNS answers used by a configured local proxy.
   * Real private addresses remain blocked unless allowPrivateNetwork is set.
   */
  allowProxyCompatibilityAddress?: boolean;
  /**
   * Allows plain HTTP only after DNS/IP validation proves the target is a
   * private network address. This is for user-selected LAN Git/Gitea servers,
   * not for arbitrary public remote content.
   */
  allowInsecurePrivateNetworkHttp?: boolean;
}

// ==================== SSRF protection ====================

export function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "localhost.localdomain" ||
    normalized.endsWith(".localdomain")
  );
}

export function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    return false;
  }

  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    // CGNAT (Carrier-grade NAT)
    (a === 100 && b >= 64 && b <= 127) ||
    // Multicast
    (a >= 224 && a <= 239) ||
    // Reserved for future use
    a >= 240 ||
    // Benchmark testing
    (a === 198 && (b === 18 || b === 19)) ||
    // Documentation ranges (TEST-NET-1, TEST-NET-2, TEST-NET-3)
    (a === 192 && b === 0 && parts[2] === 2) ||
    (a === 198 && b === 51 && parts[2] === 100) ||
    (a === 203 && b === 0 && parts[2] === 113)
  );
}

export function isPrivateIPv6(address: string): boolean {
  const normalized = address.toLowerCase().split("%")[0];
  if (normalized === "::" || normalized === "::1") {
    return true;
  }

  if (normalized.startsWith("::ffff:")) {
    const mappedAddress = normalized.slice("::ffff:".length);
    return nodeNet.isIP(mappedAddress) === 4 && isPrivateIPv4(mappedAddress);
  }

  // Expand :: into the correct number of zero groups to get all 8 hextets
  const halves = normalized.split("::");
  let segments: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    segments = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    segments = normalized.split(":");
  }

  if (segments.length < 2) {
    return false;
  }

  const firstHextet = Number.parseInt(segments[0], 16);
  if (Number.isNaN(firstHextet)) {
    return false;
  }
  const secondHextet = Number.parseInt(segments[1], 16) || 0;

  return (
    // ULA (Unique Local Address)
    (firstHextet & 0xfe00) === 0xfc00 ||
    // Link-local
    (firstHextet & 0xffc0) === 0xfe80 ||
    // 6to4 relay
    firstHextet === 0x2002 ||
    // Teredo tunneling
    (firstHextet === 0x2001 && secondHextet === 0x0000) ||
    // Documentation
    (firstHextet === 0x2001 && secondHextet === 0x0db8) ||
    // Discard prefix
    firstHextet === 0x0100 ||
    // NAT64
    (firstHextet === 0x0064 && secondHextet === 0xff9b)
  );
}

export function isPrivateAddress(address: string): boolean {
  const family = nodeNet.isIP(address);
  if (family === 4) {
    return isPrivateIPv4(address);
  }
  if (family === 6) {
    return isPrivateIPv6(address);
  }
  return false;
}

function isTrustedRemoteHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return REMOTE_FETCH_TRUSTED_HOSTS.has(normalized);
}

function expandIPv6Segments(address: string): string[] | null {
  const normalized = address.toLowerCase().split("%")[0];
  if (nodeNet.isIP(normalized) !== 6) {
    return null;
  }

  const halves = normalized.split("::");
  let segments: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    segments = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    segments = normalized.split(":");
  }

  if (segments.length !== 8) {
    return null;
  }

  return segments.map((segment) => segment.padStart(4, "0"));
}

function decodeTrustedCompatibilityIPv6(address: string): string | null {
  const segments = expandIPv6Segments(address);
  if (!segments) {
    return null;
  }

  const standardMappedPrefix = ["0000", "0000", "0000", "0000", "0000", "ffff"];
  const translatedPrefix = ["0000", "0000", "0000", "0000", "ffff", "0000"];
  const prefix = segments.slice(0, 6);
  const hasSupportedPrefix =
    prefix.every((segment, index) => segment === standardMappedPrefix[index]) ||
    prefix.every((segment, index) => segment === translatedPrefix[index]);
  if (!hasSupportedPrefix) {
    return null;
  }

  const high = Number.parseInt(segments[6], 16);
  const low = Number.parseInt(segments[7], 16);
  if (Number.isNaN(high) || Number.isNaN(low)) {
    return null;
  }

  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function isProxyCompatibilityAddress(address: string): boolean {
  if (address.startsWith("198.18.") || address.startsWith("198.19.")) {
    return true;
  }

  const decodedIPv4 = decodeTrustedCompatibilityIPv6(address);
  return decodedIPv4 !== null && isProxyCompatibilityAddress(decodedIPv4);
}

// ==================== HTTP helpers ====================

function toRequestPath(parsedUrl: URL): string {
  return `${parsedUrl.pathname}${parsedUrl.search}`;
}

function getRequestModule(protocol: string): typeof http | typeof https {
  return protocol === "https:" ? https : http;
}

function getSingleHeaderValue(
  header: string | string[] | undefined,
): string | undefined {
  return Array.isArray(header) ? header[0] : header;
}

export async function resolvePublicAddress(
  hostname: string,
  options: ResolvePublicAddressOptions = {},
): Promise<ResolvedAddress> {
  if (isBlockedHostname(hostname)) {
    throw new Error("Access to local network addresses is not allowed");
  }

  if (nodeNet.isIP(hostname)) {
    if (isPrivateAddress(hostname)) {
      if (options.allowPrivateNetwork) {
        return { address: hostname, family: nodeNet.isIP(hostname) as 4 | 6 };
      }
      if (
        isProxyCompatibilityAddress(hostname) &&
        (options.allowProxyCompatibilityAddress ||
          isTrustedRemoteHostname(hostname))
      ) {
        return { address: hostname, family: nodeNet.isIP(hostname) as 4 | 6 };
      }
      throw new Error("Access to internal network addresses is not allowed");
    }
    return { address: hostname, family: nodeNet.isIP(hostname) as 4 | 6 }; // Safe: isIP returns 0|4|6, and 0 is caught above
  }

  const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  if (addresses.length === 0) {
    throw new Error("Failed to resolve remote host");
  }

  const trustedCompatibilityAddresses = addresses.filter((entry) =>
    isProxyCompatibilityAddress(entry.address),
  );
  if (
    trustedCompatibilityAddresses.length > 0 &&
    trustedCompatibilityAddresses.length === addresses.length &&
    (options.allowProxyCompatibilityAddress ||
      isTrustedRemoteHostname(hostname))
  ) {
    const firstTrustedAddress = trustedCompatibilityAddresses[0];
    return {
      address: firstTrustedAddress.address,
      family: firstTrustedAddress.family === 6 ? 6 : 4,
    };
  }

  if (
    !options.allowPrivateNetwork &&
    addresses.some((entry) => isPrivateAddress(entry.address))
  ) {
    throw new Error("Access to internal network addresses is not allowed");
  }

  const firstAddress = addresses[0];
  return {
    address: firstAddress.address,
    family: firstAddress.family === 6 ? 6 : 4,
  };
}

/**
 * Hosts on which the user's GitHub token is safe to attach. We only send the
 * Authorization header to these trusted endpoints so the token is never
 * leaked to third-party redirects.
 */
const GITHUB_AUTH_HOSTS = new Set([
  "api.github.com",
  "raw.githubusercontent.com",
]);

/**
 * Exported for testability. Returns true iff the hostname is one of the
 * trusted GitHub endpoints for which it is safe to attach the user's PAT.
 */
export function shouldAttachGithubAuth(hostname: string): boolean {
  return GITHUB_AUTH_HOSTS.has(hostname.toLowerCase());
}

/**
 * 判断是否应为当前请求附带 GitLab 认证头：
 * 严格比对 `host[:port]` 命中已配置的 GitLab 目标；默认 `gitlab.com` 强制要求 HTTPS，
 * 绝不向第三方主机或 GitHub 发送 GitLab 凭据。
 *
 * @param parsedUrl - 已解析的目标请求 URL
 * @param gitlabAuth - 规范化后的 GitLab 认证配置
 * @returns 允许附带 GitLab 认证头时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function shouldAttachGitlabAuth(
  parsedUrl: URL,
  gitlabAuth: GitLabAuthConfig | null | undefined,
): boolean {
  if (!gitlabAuth || !gitlabAuth.token) {
    return false;
  }
  if (!matchesGitLabTargetHost(parsedUrl, gitlabAuth.host)) {
    return false;
  }
  if (
    gitlabAuth.host === DEFAULT_GITLAB_HOST &&
    parsedUrl.protocol !== "https:"
  ) {
    return false;
  }
  return parsedUrl.protocol === "https:" || parsedUrl.protocol === "http:";
}

/**
 * 为命中作用域的 GitLab HTTP(S) 请求注入认证头：
 * 默认/空/`oauth2` 用户名附带 `PRIVATE-TOKEN`，自定义用户名附带 HTTP Basic Auth。
 *
 * @param headers - 待修改的请求头字典
 * @param parsedUrl - 目标请求 URL
 * @param gitlabAuth - 规范化后的 GitLab 认证配置
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function applyGitlabAuthHeaders(
  headers: Record<string, string>,
  parsedUrl: URL,
  gitlabAuth: GitLabAuthConfig | null | undefined,
): void {
  if (!gitlabAuth || !shouldAttachGitlabAuth(parsedUrl, gitlabAuth)) {
    return;
  }
  const safeUsername = sanitizeGitLabUsernameField(gitlabAuth.username);
  if (safeUsername === null) {
    return;
  }
  if (isGitLabCustomUsername(safeUsername)) {
    const basicPayload = Buffer.from(
      `${safeUsername}:${gitlabAuth.token}`,
      "utf8",
    ).toString("base64");
    headers.Authorization = `Basic ${basicPayload}`;
    return;
  }
  headers["PRIVATE-TOKEN"] = gitlabAuth.token;
}

/**
 * 为 HTTP 3xx 重定向的下一跳按逐跳边界重算认证与网络权限：
 * - 任何跨 origin（协议/主机/端口变更）重定向立即剥离 GitLab 认证、收回首跳赋予的内网与不安全 HTTP 特权，
 *   防止自托管内网 GitLab 重定向至其他内网端口或明文服务导致 SSRF 扩大；
 * - GitHub 令牌仅在下一跳仍属官方受信任 GitHub 主机时保留。
 *
 * @param currentUrl - 当前请求 URL
 * @param nextUrlString - 重定向目标 URL 字符串
 * @param options - 当前抓取选项
 * @returns 下一跳受限抓取选项
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveRedirectFetchOptions(
  currentUrl: URL,
  nextUrlString: string,
  options: FetchRemoteTextOptions,
): FetchRemoteTextOptions {
  let nextUrl: URL | null = null;
  try {
    nextUrl = new URL(nextUrlString);
  } catch {
    nextUrl = null;
  }

  let nextGithubToken: string | null | undefined;
  if (nextUrl && shouldAttachGithubAuth(nextUrl.hostname)) {
    nextGithubToken = options.githubToken;
  }

  const isSameOrigin =
    nextUrl !== null &&
    nextUrl.origin.toLowerCase() === currentUrl.origin.toLowerCase();

  let nextGitlabAuth: GitLabAuthConfig | undefined;
  if (
    isSameOrigin &&
    nextUrl &&
    options.gitlabAuth &&
    shouldAttachGitlabAuth(nextUrl, options.gitlabAuth)
  ) {
    nextGitlabAuth = options.gitlabAuth;
  }

  let nextGitlabHost: string | undefined;
  if (
    isSameOrigin &&
    nextUrl &&
    options.gitlabHost &&
    isConfiguredGitLabRepoHost(nextUrl.host, options.gitlabHost)
  ) {
    nextGitlabHost = options.gitlabHost;
  }

  let nextAllowPrivateNetwork = false;
  let nextAllowInsecurePrivateNetworkHttp = false;
  if (isSameOrigin) {
    nextAllowPrivateNetwork = options.allowPrivateNetwork === true;
    nextAllowInsecurePrivateNetworkHttp =
      options.allowInsecurePrivateNetworkHttp === true;
  }

  return {
    ...options,
    githubToken: nextGithubToken,
    gitlabAuth: nextGitlabAuth,
    gitlabHost: nextGitlabHost,
    allowPrivateNetwork: nextAllowPrivateNetwork,
    allowInsecurePrivateNetworkHttp: nextAllowInsecurePrivateNetworkHttp,
  };
}

/**
 * 格式化非 200 HTTP 响应的错误前缀，保留 GitHub / GitLab 来源标识以便精准归类 401/403 认证错误；
 * 即便用户尚未填写 `gitlabToken`，只要命中 `gitlab.com` 或已配置自托管 `gitlabHost` 亦归类为 GitLab HTTP 错误。
 *
 * @param parsedUrl - 目标请求 URL
 * @param statusCode - HTTP 状态码
 * @param gitlabAuth - 可选 GitLab 认证配置
 * @param gitlabHost - 可选已配置自托管 GitLab 主机（含未填令牌场景）
 * @returns 规范化的 HTTP 错误消息
 * @throws {never} 本函数不主动抛出异常
 */
function formatRemoteHttpStatusError(
  parsedUrl: URL,
  statusCode: number,
  gitlabAuth: GitLabAuthConfig | null | undefined,
  gitlabHost?: string | null,
): string {
  if (shouldAttachGithubAuth(parsedUrl.hostname)) {
    return `GitHub HTTP ${statusCode} fetching remote content`;
  }
  if (
    shouldAttachGitlabAuth(parsedUrl, gitlabAuth) ||
    isConfiguredGitLabRepoHost(parsedUrl.host, gitlabHost)
  ) {
    return `GitLab HTTP ${statusCode} fetching remote content`;
  }
  return `HTTP ${statusCode} fetching remote content`;
}

/**
 * 计算 TLS SNI `servername`：按 RFC 6066 仅对非 IP 字面量域名设置 `servername`，
 * 避免 Node 26+ 对 IP 直连 HTTPS 抛出 `ERR_INVALID_ARG_VALUE`。
 *
 * @param hostname - 目标 URL 的 `hostname`（IPv6 可能含方括号）
 * @returns 域名形式返回原 `hostname`，IPv4/IPv6 字面量返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveTlsServername(hostname: string): string | undefined {
  let candidate = hostname;
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }
  if (nodeNet.isIP(candidate) !== 0) {
    return undefined;
  }
  return hostname;
}

/**
 * 组装 `http.request` / `https.request` 请求选项，并在目标为 IP 字面量时省略 `servername`。
 *
 * @param parsedUrl - 已解析的目标 URL
 * @param resolvedAddress - 经 SSRF 校验的解析地址与地址族
 * @param headers - 请求头对象
 * @param agent - 可选代理 Agent
 * @returns Node HTTP(S) 请求选项对象
 * @throws {never} 本函数不主动抛出异常
 */
function buildRemoteRequestOptions(
  parsedUrl: URL,
  resolvedAddress: { address: string; family: 4 | 6 },
  headers: Record<string, string>,
  agent: http.Agent | https.Agent | undefined,
): https.RequestOptions {
  let port = 80;
  if (parsedUrl.port) {
    port = Number(parsedUrl.port);
  } else if (parsedUrl.protocol === "https:") {
    port = 443;
  }

  const requestOptions: https.RequestOptions = {
    protocol: parsedUrl.protocol,
    hostname: resolvedAddress.address,
    family: resolvedAddress.family,
    port,
    path: toRequestPath(parsedUrl),
    method: "GET",
    headers,
    agent,
    timeout: REMOTE_FETCH_TIMEOUT_MS,
  };
  if (agent) {
    requestOptions.hostname = parsedUrl.hostname;
    delete requestOptions.family;
  }
  const servername = resolveTlsServername(parsedUrl.hostname);
  if (servername !== undefined) {
    requestOptions.servername = servername;
  }
  return requestOptions;
}

export function getRemoteFetchMaxBytes(targetUrl: URL): number {
  void targetUrl;
  return REMOTE_FETCH_MAX_BYTES;
}

export interface FetchRemoteTextOptions {
  requestAgent?: (url: URL) => http.Agent | https.Agent | undefined;
  /**
   * Optional GitHub personal access token. Attached as `Authorization:
   * Bearer <token>` only when the target host is an official GitHub API
   * endpoint (api.github.com or raw.githubusercontent.com). Redirects to
   * any other host will drop the token (#108).
   */
  githubToken?: string | null;
  /**
   * Optional GitLab authentication config. Attached strictly when the target
   * URL host[:port] matches the configured GitLab host (defaulting to
   * gitlab.com over HTTPS). Any cross-origin redirect immediately drops it.
   */
  gitlabAuth?: GitLabAuthConfig | null;
  /**
   * Optional configured self-hosted GitLab host[:port] (even when no token is
   * set yet) so HTTP 401/403 responses classify cleanly as gitlab-authentication.
   */
  gitlabHost?: string | null;
  /**
   * Default remote fetches block private network addresses to prevent SSRF.
   * User-selected Git/Gitea repositories may opt in because private/self-hosted
   * Git servers commonly resolve to RFC1918 addresses.
   */
  allowPrivateNetwork?: boolean;
  /**
   * HTTP is only allowed for user-selected private Git repositories. Public
   * remote fetches still require HTTPS.
   */
  allowInsecurePrivateNetworkHttp?: boolean;
}

export interface FetchRemoteBytesOptions extends FetchRemoteTextOptions {}

export async function fetchRemoteText(
  targetUrl: string,
  redirectCount = 0,
  options: FetchRemoteTextOptions = {},
): Promise<string> {
  if (redirectCount > REMOTE_FETCH_MAX_REDIRECTS) {
    throw new Error("Too many redirects while fetching remote content");
  }

  const parsedUrl = new URL(targetUrl);
  const agent = options.requestAgent?.(parsedUrl);
  const resolvedAddress = await resolvePublicAddress(parsedUrl.hostname, {
    allowPrivateNetwork: options.allowPrivateNetwork,
    allowProxyCompatibilityAddress: agent !== undefined,
  });
  if (parsedUrl.protocol !== "https:") {
    const isAllowedPrivateHttp =
      parsedUrl.protocol === "http:" &&
      options.allowInsecurePrivateNetworkHttp === true &&
      isPrivateAddress(resolvedAddress.address);
    if (!isAllowedPrivateHttp) {
      throw new Error(
        "Only HTTPS URLs are allowed unless a user-selected private Git repository uses HTTP",
      );
    }
  }
  const requestModule = getRequestModule(parsedUrl.protocol);
  const maxBytes = getRemoteFetchMaxBytes(parsedUrl);

  const baseHeaders: Record<string, string> = {
    Host: parsedUrl.host,
    "User-Agent": "PromptHub/remote-skill-fetch",
    Accept: "text/plain, application/json;q=0.9, */*;q=0.1",
  };
  // Only attach the user's GitHub token for trusted GitHub endpoints.
  // Any redirect to a different host will drop the token via the options
  // fall-through below.
  if (options.githubToken && shouldAttachGithubAuth(parsedUrl.hostname)) {
    baseHeaders.Authorization = `Bearer ${options.githubToken}`;
    baseHeaders["X-GitHub-Api-Version"] = "2022-11-28";
  } else {
    applyGitlabAuthHeaders(baseHeaders, parsedUrl, options.gitlabAuth);
  }

  const requestOptions = buildRemoteRequestOptions(
    parsedUrl,
    resolvedAddress,
    baseHeaders,
    agent,
  );

  return new Promise((resolve, reject) => {
    const request = requestModule.request(
      requestOptions,
      (response) => {
        const statusCode = response.statusCode ?? 0;
        const location = response.headers.location;

        if (
          statusCode >= 300 &&
          statusCode < 400 &&
          typeof location === "string"
        ) {
          response.resume();
          const nextUrl = new URL(location, parsedUrl).toString();
          const nextOptions = resolveRedirectFetchOptions(
            parsedUrl,
            nextUrl,
            options,
          );
          void fetchRemoteText(nextUrl, redirectCount + 1, nextOptions)
            .then(resolve)
            .catch(reject);
          return;
        }

        if (statusCode !== 200) {
          const rateLimitRemaining = getSingleHeaderValue(
            response.headers["x-ratelimit-remaining"],
          );
          if (
            parsedUrl.hostname === "api.github.com" &&
            (statusCode === 403 || statusCode === 429) &&
            rateLimitRemaining === "0"
          ) {
            response.resume();
            reject(new Error("GitHub API rate limit reached"));
            return;
          }
          response.resume();
          reject(
            new Error(
              formatRemoteHttpStatusError(
                parsedUrl,
                statusCode,
                options.gitlabAuth,
                options.gitlabHost,
              ),
            ),
          );
          return;
        }

        const contentLengthHeader = response.headers["content-length"];
        const contentLength = Array.isArray(contentLengthHeader)
          ? Number.parseInt(contentLengthHeader[0], 10)
          : Number.parseInt(contentLengthHeader ?? "", 10);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          response.resume();
          reject(new Error("Remote content exceeds size limit"));
          return;
        }

        let receivedBytes = 0;
        const chunks: Buffer[] = [];

        // Guard against slowloris: cap total time spent reading the body
        const transferTimer = setTimeout(() => {
          response.destroy(
            new Error(
              "Remote content transfer timed out (slowloris protection)",
            ),
          );
        }, REMOTE_FETCH_TRANSFER_TIMEOUT_MS);

        response.on("data", (chunk: Buffer) => {
          receivedBytes += chunk.length;
          if (receivedBytes > maxBytes) {
            response.destroy(new Error("Remote content exceeds size limit"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          clearTimeout(transferTimer);
          resolve(Buffer.concat(chunks).toString("utf-8"));
        });
        response.on("error", (error) => {
          clearTimeout(transferTimer);
          reject(error);
        });
      },
    );

    request.on("timeout", () => {
      request.destroy(new Error("Remote content request timed out"));
    });
    request.on("error", (error) => reject(error));
    request.end();
  });
}

export async function fetchRemoteBytes(
  targetUrl: string,
  redirectCount = 0,
  options: FetchRemoteBytesOptions = {},
): Promise<Uint8Array> {
  if (redirectCount > REMOTE_FETCH_MAX_REDIRECTS) {
    throw new Error("Too many redirects while fetching remote content");
  }

  const parsedUrl = new URL(targetUrl);
  const agent = options.requestAgent?.(parsedUrl);
  const resolvedAddress = await resolvePublicAddress(parsedUrl.hostname, {
    allowPrivateNetwork: options.allowPrivateNetwork,
    allowProxyCompatibilityAddress: agent !== undefined,
  });
  if (parsedUrl.protocol !== "https:") {
    const isAllowedPrivateHttp =
      parsedUrl.protocol === "http:" &&
      options.allowInsecurePrivateNetworkHttp === true &&
      isPrivateAddress(resolvedAddress.address);
    if (!isAllowedPrivateHttp) {
      throw new Error(
        "Only HTTPS URLs are allowed unless a user-selected private Git repository uses HTTP",
      );
    }
  }
  const requestModule = getRequestModule(parsedUrl.protocol);
  const maxBytes = getRemoteFetchMaxBytes(parsedUrl);

  const baseHeaders: Record<string, string> = {
    Host: parsedUrl.host,
    "User-Agent": "PromptHub/remote-skill-fetch",
    Accept:
      "application/octet-stream, application/json;q=0.9, text/plain;q=0.8, */*;q=0.1",
  };

  if (options.githubToken && shouldAttachGithubAuth(parsedUrl.hostname)) {
    baseHeaders.Authorization = `Bearer ${options.githubToken}`;
    baseHeaders["X-GitHub-Api-Version"] = "2022-11-28";
  } else {
    applyGitlabAuthHeaders(baseHeaders, parsedUrl, options.gitlabAuth);
  }

  const requestOptions = buildRemoteRequestOptions(
    parsedUrl,
    resolvedAddress,
    baseHeaders,
    agent,
  );

  return new Promise((resolve, reject) => {
    const request = requestModule.request(
      requestOptions,
      (response) => {
        const statusCode = response.statusCode ?? 0;
        const location = response.headers.location;

        if (
          statusCode >= 300 &&
          statusCode < 400 &&
          typeof location === "string"
        ) {
          response.resume();
          const nextUrl = new URL(location, parsedUrl).toString();
          const nextOptions = resolveRedirectFetchOptions(
            parsedUrl,
            nextUrl,
            options,
          );
          void fetchRemoteBytes(nextUrl, redirectCount + 1, nextOptions)
            .then(resolve)
            .catch(reject);
          return;
        }

        if (statusCode !== 200) {
          const rateLimitRemaining = getSingleHeaderValue(
            response.headers["x-ratelimit-remaining"],
          );
          if (
            parsedUrl.hostname === "api.github.com" &&
            (statusCode === 403 || statusCode === 429) &&
            rateLimitRemaining === "0"
          ) {
            response.resume();
            reject(new Error("GitHub API rate limit reached"));
            return;
          }
          response.resume();
          reject(
            new Error(
              formatRemoteHttpStatusError(
                parsedUrl,
                statusCode,
                options.gitlabAuth,
                options.gitlabHost,
              ),
            ),
          );
          return;
        }

        const contentLengthHeader = response.headers["content-length"];
        const contentLength = Array.isArray(contentLengthHeader)
          ? Number.parseInt(contentLengthHeader[0], 10)
          : Number.parseInt(contentLengthHeader ?? "", 10);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          response.resume();
          reject(new Error("Remote content exceeds size limit"));
          return;
        }

        let receivedBytes = 0;
        const chunks: Buffer[] = [];

        const transferTimer = setTimeout(() => {
          response.destroy(
            new Error(
              "Remote content transfer timed out (slowloris protection)",
            ),
          );
        }, REMOTE_FETCH_TRANSFER_TIMEOUT_MS);

        response.on("data", (chunk: Buffer) => {
          receivedBytes += chunk.length;
          if (receivedBytes > maxBytes) {
            response.destroy(new Error("Remote content exceeds size limit"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          clearTimeout(transferTimer);
          resolve(new Uint8Array(Buffer.concat(chunks)));
        });
        response.on("error", (error) => {
          clearTimeout(transferTimer);
          reject(error);
        });
      },
    );

    request.on("timeout", () => {
      request.destroy(new Error("Remote content request timed out"));
    });
    request.on("error", (error) => reject(error));
    request.end();
  });
}
