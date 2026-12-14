import {
  COMMUNITY_PACKAGE_SHARE_KINDS,
  COMMUNITY_SHARE_ALL_KINDS,
  COMMUNITY_SHARE_ID_PATTERN,
  COMMUNITY_SHARE_KINDS,
  type CommunityPackageShareKind,
  type CommunityShareCatalogKind,
  type CommunityShareDeepLinkEvent,
  type CommunityShareKind,
} from "@prompthub/shared/types/community-share";

const MAX_SHARE_DEEP_LINK_LENGTH = 256;
const SHARE_KINDS_SET = new Set<string>(COMMUNITY_SHARE_KINDS);
const PACKAGE_SHARE_KINDS_SET = new Set<string>(COMMUNITY_PACKAGE_SHARE_KINDS);
const ALL_SHARE_KINDS_SET = new Set<string>(COMMUNITY_SHARE_ALL_KINDS);

/**
 * 判断类型字符串是否为合法的轨道 B 社区分享资产类型（`prompt` / `rule` / `mcp`）。
 *
 * @param value - 待校验的类型字符串
 * @returns 是否为合法的 `CommunityShareKind`
 * @throws {Error} 本函数不主动抛出异常
 */
export function isCommunityShareKind(
  value: unknown,
): value is CommunityShareKind {
  return typeof value === "string" && SHARE_KINDS_SET.has(value);
}

/**
 * 判断类型字符串是否为合法的轨道 A 包分享资产类型（`skill` / `plugin`）。
 *
 * @param value - 待校验的类型字符串
 * @returns 是否为合法的 `CommunityPackageShareKind`
 * @throws {Error} 本函数不主动抛出异常
 */
export function isCommunityPackageShareKind(
  value: unknown,
): value is CommunityPackageShareKind {
  return typeof value === "string" && PACKAGE_SHARE_KINDS_SET.has(value);
}

/**
 * 判断类型字符串是否为社区商店全量支持的 5 类资产类型之一。
 *
 * @param value - 待校验的类型字符串
 * @returns 是否为合法的 `CommunityShareCatalogKind`
 * @throws {Error} 本函数不主动抛出异常
 */
export function isCommunityShareCatalogKind(
  value: unknown,
): value is CommunityShareCatalogKind {
  return typeof value === "string" && ALL_SHARE_KINDS_SET.has(value);
}

/**
 * 判断分享 ID 是否符合 12 位小写 base32（`a-z2-7`）规范。
 *
 * @param value - 待校验的短 ID 字符串
 * @returns 是否合法
 * @throws {Error} 本函数不主动抛出异常
 */
export function isValidCommunityShareId(value: unknown): value is string {
  return typeof value === "string" && COMMUNITY_SHARE_ID_PATTERN.test(value);
}

/**
 * 判断原始 URL 是否以 `prompthub://share` 开头（供主进程深链路由器分流使用）。
 *
 * @param rawUrl - 操作系统传入的原始协议 URL
 * @returns 是否应交由社区分享深链通道处理
 * @throws {Error} 本函数不主动抛出异常
 */
export function isCommunityShareDeepLinkCandidate(rawUrl: string): boolean {
  const trimmed = rawUrl.trim().toLowerCase();
  return trimmed === "prompthub://share" || trimmed.startsWith("prompthub://share/");
}

/**
 * 严格解析并校验 `prompthub://share/<prompt|rule|mcp>/<12-char-id>` 深链。
 * 拒绝携带 query、hash、userinfo、端口、路径穿越或非法 ID 的输入。
 *
 * @param rawUrl - 原始深链 URL
 * @returns 若不是 `prompthub://share` 协议前缀则返回 `null`；否则返回 `share:open` 或 `share:error` 事件
 * @throws {Error} 本函数不主动抛出异常
 */
export function parseCommunityShareDeepLink(
  rawUrl: string,
): CommunityShareDeepLinkEvent | null {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!isCommunityShareDeepLinkCandidate(trimmed)) {
    return null;
  }
  if (trimmed.length > MAX_SHARE_DEEP_LINK_LENGTH) {
    return {
      type: "share:error",
      errorCode: "COMMUNITY_SHARE_LINK_INVALID",
      rawUrl: trimmed.slice(0, MAX_SHARE_DEEP_LINK_LENGTH),
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      type: "share:error",
      errorCode: "COMMUNITY_SHARE_LINK_INVALID",
      rawUrl: trimmed,
    };
  }

  if (
    parsed.protocol !== "prompthub:" ||
    parsed.hostname.toLowerCase() !== "share" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.port.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return {
      type: "share:error",
      errorCode: "COMMUNITY_SHARE_LINK_INVALID",
      rawUrl: trimmed,
    };
  }

  const rawPathname = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
  const segments = rawPathname.split("/");
  if (segments.length !== 2) {
    return {
      type: "share:error",
      errorCode: "COMMUNITY_SHARE_LINK_INVALID",
      rawUrl: trimmed,
    };
  }

  const kindSegment = segments[0];
  const idSegment = segments[1];
  if (
    kindSegment === undefined ||
    idSegment === undefined ||
    kindSegment.includes("%") ||
    idSegment.includes("%")
  ) {
    return {
      type: "share:error",
      errorCode: "COMMUNITY_SHARE_LINK_INVALID",
      rawUrl: trimmed,
    };
  }

  if (!isCommunityShareKind(kindSegment)) {
    return {
      type: "share:error",
      errorCode: "COMMUNITY_SHARE_LINK_UNSUPPORTED_KIND",
      rawUrl: trimmed,
    };
  }

  if (!isValidCommunityShareId(idSegment)) {
    return {
      type: "share:error",
      errorCode: "COMMUNITY_SHARE_LINK_INVALID",
      rawUrl: trimmed,
    };
  }

  return {
    type: "share:open",
    kind: kindSegment,
    shareId: idSegment,
    rawUrl: trimmed,
  };
}

/**
 * 构造标准社区分享客户端深链 URL（`prompthub://share/<kind>/<id>`）。
 *
 * @param kind - 分享资产类型
 * @param shareId - 12 位 base32 短 ID
 * @returns 标准深链 URL
 * @throws {Error} 当类型或短 ID 非法时抛出异常
 */
export function buildCommunityShareDeepLink(
  kind: CommunityShareCatalogKind,
  shareId: string,
): string {
  if (!isCommunityShareCatalogKind(kind)) {
    throw new Error(`Invalid community share kind: ${String(kind)}`);
  }
  if (!isValidCommunityShareId(shareId)) {
    throw new Error(`Invalid community share id: ${String(shareId)}`);
  }
  return `prompthub://share/${kind}/${shareId}`;
}

/**
 * 构造标准社区分享公网落地页短链（`<baseUrl>/s/<kind>/<id>`）。
 *
 * @param baseUrl - 边缘服务公开根域名
 * @param kind - 分享资产类型
 * @param shareId - 12 位 base32 短 ID
 * @returns 标准 HTTPS 短链 URL
 * @throws {Error} 当类型、短 ID 或根域名非法时抛出异常
 */
export function buildCommunityShareWebUrl(
  baseUrl: string,
  kind: CommunityShareCatalogKind,
  shareId: string,
): string {
  if (!isCommunityShareCatalogKind(kind)) {
    throw new Error(`Invalid community share kind: ${String(kind)}`);
  }
  if (!isValidCommunityShareId(shareId)) {
    throw new Error(`Invalid community share id: ${String(shareId)}`);
  }
  const normalizedBase = baseUrl.trim().replace(/\/+$/, "");
  if (!normalizedBase.startsWith("https://") && !normalizedBase.startsWith("http://")) {
    throw new Error(`Invalid community share base URL: ${baseUrl}`);
  }
  return `${normalizedBase}/s/${kind}/${shareId}`;
}
