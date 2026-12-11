import type { SkillPackageReadErrorCode } from "../types/skill-package-read";

const patterns: ReadonlyArray<[SkillPackageReadErrorCode, RegExp]> = [
  ["github-rate-limit", /github.*rate limit|github.*http 429/i],
  ["github-authentication", /github.*(?:http (401|403)|bad credentials)/i],
  [
    "gitlab-authentication",
    /gitlab.*(?:http (401|403)|authentication failed|access denied|invalid token|could not read username|the requested url returned error: 40[13])/i,
  ],
  [
    "ssh-authentication",
    /permission denied \([^)]*publickey|no supported authentication methods|could not open a connection to your authentication agent/i,
  ],
  [
    "ssh-host-key",
    /host key verification failed|remote host identification has changed/i,
  ],
  [
    "git-ref-not-found",
    /remote branch .* not found|couldn't find remote ref|not a valid object name/i,
  ],
  [
    "repository-access",
    /repository .*not found|http 404|authentication failed|could not read username/i,
  ],
  ["tls-error", /certificate|unable_to_verify|cert_has_expired/i],
  [
    "package-limit",
    /too many (files|filesystem entries)|(?:file|total|directory|path|package).*limit exceeded|content exceeds size limit/i,
  ],
  [
    "proxy-unavailable",
    /(?:failed to connect|econnrefused|connect)[^\n]*(?:127\.0\.0\.1|localhost|::1)|proxy.*(?:refused|failed|unavailable)/i,
  ],
  ["network-timeout", /etimedout|timed out|timeout/i],
  [
    "permission-denied",
    /eacces|eperm|permission denied|http (401|403)|authentication failed/i,
  ],
  ["storage-full", /enospc|no space left|disk full/i],
  ["git-unavailable", /git_executable_unavailable/i],
  [
    "invalid-package",
    /traversal|skill\.md not found|invalid.*(?:package|zip)|duplicate path|one repository root/i,
  ],
  [
    "network-unavailable",
    /econn|enotfound|couldn't connect|failed to fetch|fetch failed|could not resolve host|connection refused|network|http \d{3}|http archive fallback failed/i,
  ],
  ["repository-access", /could not read from remote repository/i],
];

const ELECTRON_IPC_INVOKE_PREFIX_PATTERN =
  /^(?:Error:\s*)?Error invoking remote method '[^']+':\s*(?:[A-Za-z0-9_$]*Error:\s*)?/i;

/**
 * 剥离 Electron `ipcRenderer.invoke` 自动附加的远端调用包装前缀（如
 * `Error invoking remote method 'skill:scanRemoteGithub': Error: ...`），
 * 避免通道名中的 `Github` 等关键字误触发业务错误正则分类。
 *
 * @param rawMessage - 原始错误文本
 * @returns 剥离 IPC 包装前缀后的真实业务错误文本
 * @throws {never} 本函数不主动抛出异常
 */
export function stripElectronIpcErrorPrefix(rawMessage: string): string {
  let normalized = rawMessage.trim();
  while (ELECTRON_IPC_INVOKE_PREFIX_PATTERN.test(normalized)) {
    const stripped = normalized
      .replace(ELECTRON_IPC_INVOKE_PREFIX_PATTERN, "")
      .trim();
    if (stripped === normalized) {
      break;
    }
    normalized = stripped;
  }
  return normalized;
}

/**
 * 将 Skill 包读取异常归一化为稳定错误码（优先识别显式 `SKILL_PACKAGE_READ:` 标记，
 * 再剥离 Electron IPC 包装前缀后执行正则匹配）。
 *
 * @param error - 捕获到的异常对象或消息
 * @returns 归一化后的稳定错误码
 * @throws {never} 本函数不主动抛出异常
 */
export function getSkillPackageReadErrorCode(
  error: unknown,
): SkillPackageReadErrorCode {
  let rawMessage = String(error);
  if (error instanceof Error) {
    rawMessage = error.message;
  }
  const marker = rawMessage.match(
    /(?:^|:\s)SKILL_PACKAGE_READ:([a-z-]+)(?:;|$)/,
  )?.[1];
  if (marker) {
    const known = patterns.find(([code]) => code === marker);
    if (known) {
      return known[0];
    }
  }
  const normalizedMessage = stripElectronIpcErrorPrefix(rawMessage);
  for (const [code, pattern] of patterns) {
    if (
      normalizedMessage === `SKILL_PACKAGE_READ:${code}` ||
      pattern.test(normalizedMessage)
    ) {
      return code;
    }
  }
  return "read-failed";
}
