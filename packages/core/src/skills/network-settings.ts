import type { Agent } from "node:http";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import {
  buildProxyUrl,
  normalizeNetworkProxySettings,
  shouldBypassProxyForHostname,
} from "@prompthub/shared/utils/network-proxy";
import {
  matchesGitLabTargetHost,
  normalizeGitLabHost,
  resolveGitLabAuthConfig,
  sanitizeGitLabUsernameField,
} from "@prompthub/shared/utils/gitlab-auth";
import { getDatabase } from "../database";
import { getUserDataPath } from "../runtime-paths";
import { CoreSettingsStore } from "../settings-store";
import type { FetchRemoteBytesOptions } from "./remote-fetch";

export function readSkillNetworkSettings(): Record<string, unknown> {
  return new CoreSettingsStore({
    database: getDatabase(),
    rootPath: getUserDataPath(),
  }).read();
}

export function resolveSkillProxyUrl(
  url: URL,
  input: unknown,
): string | undefined {
  const settings = normalizeNetworkProxySettings(input);
  if (settings.mode === "direct") return undefined;
  const bypass =
    settings.mode === "manual"
      ? settings.bypass
      : (process.env.no_proxy ?? process.env.NO_PROXY ?? "");
  if (shouldBypassProxyForHostname(url.hostname, bypass)) return undefined;
  if (settings.mode === "manual") return buildProxyUrl(settings) ?? undefined;
  return (
    (url.protocol === "https:"
      ? (process.env.https_proxy ?? process.env.HTTPS_PROXY)
      : (process.env.http_proxy ?? process.env.HTTP_PROXY)) ??
    process.env.all_proxy ??
    process.env.ALL_PROXY
  );
}

function requestAgent(url: URL, proxy: unknown): Agent | undefined {
  const value = resolveSkillProxyUrl(url, proxy);
  if (!value) return undefined;
  // socks-proxy-agent 7 uses older Node Agent declarations, but implements the request agent interface.
  if (new URL(value).protocol.startsWith("socks"))
    return new SocksProxyAgent(value) as unknown as Agent;
  return url.protocol === "https:"
    ? new HttpsProxyAgent(value)
    : new HttpProxyAgent(value);
}

export function skillFetchOptions(
  settings: Record<string, unknown>,
): FetchRemoteBytesOptions {
  let githubToken: string | undefined;
  if (typeof settings.githubToken === "string") {
    githubToken = settings.githubToken;
  }
  const gitlabAuth = resolveGitLabAuthConfig(settings);
  const configuredGitlabHost = normalizeGitLabHost(settings.gitlabHost);
  const options: FetchRemoteBytesOptions = {
    githubToken,
    gitlabAuth,
    requestAgent: (url) => requestAgent(url, settings.networkProxy),
  };
  if (configuredGitlabHost.length > 0) {
    options.gitlabHost = configuredGitlabHost;
  }
  return options;
}

/**
 * 为 Git 子进程构造单次隔离环境变量：凭据仅通过 `GIT_CONFIG_*` 作用域头注入对应 origin，
 * 严禁写入克隆 URL、`.git/config` 或持久化工件；同时强制禁用交互提示与 curl 明文追踪。
 *
 * @param source - 目标 Git 仓库 URL
 * @param settings - 当前设置记录（含代理、GitHub/GitLab 认证字段）
 * @returns 传递给 `git` 子进程的环境变量副本
 * @throws {TypeError} 当 HTTP(S) 源 URL 格式非法导致 `new URL` 失败时抛出
 */
export function skillGitEnvironment(
  source: string,
  settings: Record<string, unknown>,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["GIT_TRACE", "GIT_TRACE_CURL", "GIT_CURL_VERBOSE"]) {
    delete env[key];
  }
  if (!source.startsWith("https://") && !source.startsWith("http://")) {
    return env;
  }
  const url = new URL(source);
  const config: Array<[string, string]> = [];
  const proxy = resolveSkillProxyUrl(url, settings.networkProxy);
  if (
    normalizeNetworkProxySettings(settings.networkProxy).mode !== "system" ||
    proxy
  ) {
    config.push(["http.proxy", proxy ?? ""]);
  }
  if (
    url.protocol === "https:" &&
    url.hostname.toLowerCase() === "github.com" &&
    typeof settings.githubToken === "string" &&
    settings.githubToken
  ) {
    config.push([
      "http.https://github.com/.extraHeader",
      `Authorization: Basic ${Buffer.from(`x-access-token:${settings.githubToken}`).toString("base64")}`,
    ]);
  }
  const gitlabAuth = resolveGitLabAuthConfig(settings);
  let safeGitlabUsername: string | null = null;
  if (gitlabAuth) {
    safeGitlabUsername = sanitizeGitLabUsernameField(gitlabAuth.username);
  }
  if (
    gitlabAuth &&
    safeGitlabUsername !== null &&
    safeGitlabUsername.length > 0 &&
    matchesGitLabTargetHost(url, gitlabAuth.host) &&
    (url.protocol === "https:" ||
      (gitlabAuth.isCustomHost && url.protocol === "http:"))
  ) {
    const basicPayload = Buffer.from(
      `${safeGitlabUsername}:${gitlabAuth.token}`,
      "utf8",
    ).toString("base64");
    config.push([
      `http.${url.origin}/.extraHeader`,
      `Authorization: Basic ${basicPayload}`,
    ]);
  }
  const inherited = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  let offset = 0;
  if (Number.isSafeInteger(inherited) && inherited >= 0) {
    offset = inherited;
  }
  for (const [index, [key, value]] of config.entries()) {
    env[`GIT_CONFIG_KEY_${offset + index}`] = key;
    env[`GIT_CONFIG_VALUE_${offset + index}`] = value;
  }
  env.GIT_CONFIG_COUNT = String(offset + config.length);
  return env;
}
