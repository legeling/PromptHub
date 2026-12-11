/** 默认 GitLab 实例主机名（未配置自托管实例时生效）。 */
export const DEFAULT_GITLAB_HOST = "gitlab.com";

/** GitLab PAT / Project Access Token 走 HTTP Basic Auth 时的默认用户名。 */
export const DEFAULT_GITLAB_USERNAME = "oauth2";

const CONTROL_CHAR_PATTERN = /[\r\n\x00-\x1f\x7f]/;
const WHITESPACE_PATTERN = /\s/;
const HTTP_SCHEME_PREFIX_PATTERN = /^https?:\/\//i;
const BASIC_AUTH_COLON = ":";

/**
 * 判断原始 `gitlabHost` 输入是否为空（`undefined`、`null` 或不含控制字符的纯空白字符串）。
 * 含控制字符（如 `"\r\n"`、`"\x00"`）的输入视为非法非空值，交由后续校验 fail-closed 拒绝，绝不回落 `gitlab.com`。
 *
 * @param rawHost - 原始 `gitlabHost` 字段值
 * @returns 未显式配置时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isEmptyGitLabHostInput(rawHost: unknown): boolean {
  if (rawHost === undefined || rawHost === null) {
    return true;
  }
  if (typeof rawHost !== "string") {
    return false;
  }
  if (CONTROL_CHAR_PATTERN.test(rawHost)) {
    return false;
  }
  return rawHost.trim().length === 0;
}

/**
 * 校验并清理 HTTP Basic Auth 用户名字段：按 RFC 7617 拒绝冒号 `:` 与控制字符，
 * 避免 Base64 编码后破坏 `username:password` 边界。
 *
 * @param value - 原始用户名输入
 * @returns 空/未填写返回 `""`，合法返回清理后用户名，非法返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function sanitizeGitLabUsernameField(value: unknown): string | null {
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    return null;
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return "";
  }
  if (trimmed.includes(BASIC_AUTH_COLON)) {
    return null;
  }
  return trimmed;
}

/** 规范化后的 GitLab 认证配置（仅当 token 非空时构造）。 */
export interface GitLabAuthConfig {
  /** 规范化后的目标 `host[:port]`（小写，不含协议或路径），默认 `gitlab.com`。 */
  host: string;
  /** 规范化后的用户名，未填写时默认 `oauth2`。 */
  username: string;
  /** 经控制字符校验后的 Access Token 或密码。 */
  token: string;
  /** 用户是否显式填写了非默认自托管 `gitlabHost`。 */
  isCustomHost: boolean;
}

/** 原始设置对象中可能包含的 GitLab 认证字段。 */
export interface GitLabAuthInput {
  gitlabHost?: unknown;
  gitlabUsername?: unknown;
  gitlabToken?: unknown;
}

/**
 * 校验并清理 GitLab 用户名或令牌等单行敏感/配置字段，拒绝控制字符防止 HTTP 头注入。
 *
 * @param value - 原始输入值
 * @returns 去除首尾空白后的合法字符串；非法或空白时返回空字符串
 * @throws {never} 本函数不主动抛出异常
 */
export function sanitizeGitLabCredentialField(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  if (CONTROL_CHAR_PATTERN.test(value)) {
    return "";
  }
  return value.trim();
}

/**
 * 将用户填写的 GitLab 实例地址（支持 `gitlab.company.com`、`gitlab.company.com:8443` 或
 * `https://gitlab.company.com:8443`）规范化为小写 `host[:port]`。
 *
 * 拒绝携带内嵌凭据（`@`）、查询串、片段或子路径的输入，避免产生歧义作用域。
 *
 * @param rawHost - 用户填写的 GitLab 实例主机或 origin
 * @returns 规范化后的小写 `host[:port]`；空值或非法输入返回空字符串
 * @throws {never} 本函数不主动抛出异常
 */
export function normalizeGitLabHost(rawHost: unknown): string {
  if (typeof rawHost !== "string") {
    return "";
  }
  if (CONTROL_CHAR_PATTERN.test(rawHost)) {
    return "";
  }
  const trimmed = rawHost.trim();
  if (trimmed.length === 0 || WHITESPACE_PATTERN.test(trimmed)) {
    return "";
  }
  if (trimmed.includes("@")) {
    return "";
  }

  let candidate = trimmed;
  if (!HTTP_SCHEME_PREFIX_PATTERN.test(candidate)) {
    candidate = `https://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return "";
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "";
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return "";
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    return "";
  }
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    return "";
  }
  if (parsed.hostname.length === 0) {
    return "";
  }

  return parsed.host.toLowerCase();
}

/**
 * 解析当前生效的 GitLab 主机（含显式非默认端口）：
 * - 未配置（空值/空白）时回退 `gitlab.com`；
 * - 已显式填写非空但格式非法的值时返回空字符串，严禁静默回退到 `gitlab.com`。
 *
 * @param rawHost - 用户配置的 `gitlabHost`
 * @returns 规范化后的有效 `host[:port]`；显式配置但非法时返回空字符串
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveEffectiveGitLabHost(rawHost: unknown): string {
  if (isEmptyGitLabHostInput(rawHost)) {
    return DEFAULT_GITLAB_HOST;
  }
  return normalizeGitLabHost(rawHost);
}

/**
 * 从设置对象中解析完整的 GitLab 认证配置；未配置有效 `gitlabToken`、显式 `gitlabHost` 非法
 * 或 `gitlabUsername` 含冒号/控制字符时严格 fail-closed 返回 `null`，绝不将自托管令牌错绑到 `gitlab.com`。
 *
 * @param input - 设置记录或局部认证输入
 * @returns 规范化后的 `GitLabAuthConfig` 或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveGitLabAuthConfig(
  input: GitLabAuthInput | null | undefined,
): GitLabAuthConfig | null {
  if (!input) {
    return null;
  }
  const token = sanitizeGitLabCredentialField(input.gitlabToken);
  if (token.length === 0) {
    return null;
  }

  let host = DEFAULT_GITLAB_HOST;
  let isCustomHost = false;
  if (!isEmptyGitLabHostInput(input.gitlabHost)) {
    const normalizedCustomHost = normalizeGitLabHost(input.gitlabHost);
    if (normalizedCustomHost.length === 0) {
      return null;
    }
    host = normalizedCustomHost;
    isCustomHost = normalizedCustomHost !== DEFAULT_GITLAB_HOST;
  }

  const sanitizedUsername = sanitizeGitLabUsernameField(input.gitlabUsername);
  if (sanitizedUsername === null) {
    return null;
  }
  let username = sanitizedUsername;
  if (username.length === 0) {
    username = DEFAULT_GITLAB_USERNAME;
  }

  return {
    host,
    username,
    token,
    isCustomHost,
  };
}

/**
 * 判断用户名是否为非默认自定义账号（空值或 `oauth2` 视为标准 Token 模式，走 `PRIVATE-TOKEN` 头；
 * 自定义用户名视为企业账密/指定账号模式，走 HTTP Basic Auth）。
 *
 * @param username - 用户名
 * @returns 为自定义用户名时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isGitLabCustomUsername(username: string | undefined): boolean {
  const sanitized = sanitizeGitLabCredentialField(username);
  if (sanitized.length === 0) {
    return false;
  }
  return sanitized.toLowerCase() !== DEFAULT_GITLAB_USERNAME;
}

/**
 * 提取目标 URL 或主机字符串的规范化 `host[:port]`（小写）。
 *
 * @param targetUrlOrHost - 请求 URL 对象、URL 字符串或主机名
 * @returns 小写 `host[:port]`，无法解析时返回空字符串
 * @throws {never} 本函数不主动抛出异常
 */
function extractNormalizedTargetHost(targetUrlOrHost: string | URL): string {
  if (targetUrlOrHost instanceof URL) {
    return targetUrlOrHost.host.toLowerCase();
  }
  const trimmed = targetUrlOrHost.trim();
  if (HTTP_SCHEME_PREFIX_PATTERN.test(trimmed)) {
    try {
      return new URL(trimmed).host.toLowerCase();
    } catch {
      return "";
    }
  }
  return normalizeGitLabHost(trimmed);
}

/**
 * 严格按 `host[:port]`（大小写不敏感、非默认端口精确比对）判断目标是否匹配已配置的 GitLab 实例，
 * 确保 GitLab 凭据绝不发送到 GitHub 或其他第三方主机。
 *
 * @param targetUrlOrHost - 目标仓库或请求 URL / host
 * @param configuredHost - 已配置的 `gitlabHost`（空值按 `gitlab.com` 处理）
 * @returns 精确命中目标 GitLab 主机时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function matchesGitLabTargetHost(
  targetUrlOrHost: string | URL,
  configuredHost: unknown,
): boolean {
  const targetHost = extractNormalizedTargetHost(targetUrlOrHost);
  if (targetHost.length === 0) {
    return false;
  }
  const expectedHost = resolveEffectiveGitLabHost(configuredHost);
  if (expectedHost.length === 0) {
    return false;
  }
  return targetHost === expectedHost;
}

/**
 * 判断目标仓库主机是否应按 GitLab 实例处理（命中官方 `gitlab.com` 或用户显式配置的自托管 `gitlabHost`），
 * 用于决定是否走 GitLab 归档路径 `/-/archive/<ref>/<repo>-<ref>.zip` 及 Git 克隆扫描。
 *
 * @param repoHost - 仓库解析出的 `host[:port]`
 * @param configuredHost - 用户配置的自托管 `gitlabHost`
 * @returns 属于 `gitlab.com` 或已配置自托管 GitLab 主机时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isConfiguredGitLabRepoHost(
  repoHost: string,
  configuredHost: unknown,
): boolean {
  const normalizedTarget = extractNormalizedTargetHost(repoHost);
  if (normalizedTarget.length === 0) {
    return false;
  }
  if (normalizedTarget === DEFAULT_GITLAB_HOST) {
    return true;
  }
  const normalizedConfigured = normalizeGitLabHost(configuredHost);
  if (normalizedConfigured.length === 0) {
    return false;
  }
  return normalizedTarget === normalizedConfigured;
}
