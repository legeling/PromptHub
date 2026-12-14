import type {
  CommunityShareListItem,
  CommunityShareMcpInputSpec,
} from "@prompthub/shared/types";
import type {
  McpEnvRequirement,
  McpMarketTemplate,
  McpTransport,
} from "@prompthub/shared/types/mcp";

/** 社区直传 MCP 模板来源标识。 */
export const COMMUNITY_MCP_SOURCE_ID = "community-share";

/** 社区 MCP 公开目录单页拉取上限。 */
export const COMMUNITY_MCP_PAGE_SIZE = 50;

const COMMUNITY_MCP_TEMPLATE_ID_PREFIX = "community-share:";
const DEFAULT_COMMUNITY_AUTHOR = "Community";

/**
 * 将社区分享 MCP 传输协议映射为本地 `McpTransport` 枚举。
 *
 * @param {string | undefined} rawTransport 社区摘要中的传输协议
 * @returns {McpTransport} 标准桌面 MCP 传输协议
 * @throws {never} 本函数不主动抛出异常
 */
function normalizeCommunityMcpTransport(
  rawTransport: string | undefined,
): McpTransport {
  if (rawTransport === "http") {
    return "streamable-http";
  }
  if (rawTransport === "sse") {
    return "sse";
  }
  return "stdio";
}

/**
 * 从社区分享 MCP 摘要的 `mcpInputSpecs` 构造脱敏占位映射与必填提示，便于卡片与详情预览。
 *
 * @param {readonly CommunityShareMcpInputSpec[] | undefined} specs 脱敏待填参数规范
 * @returns {{ env?: Record<string, string>; headers?: Record<string, string>; requiredEnv?: McpEnvRequirement[] }} 映射结果
 * @throws {never} 本函数不主动抛出异常
 */
function buildPreviewRequirementsFromSpecs(
  specs: readonly CommunityShareMcpInputSpec[] | undefined,
): {
  env?: Record<string, string>;
  headers?: Record<string, string>;
  requiredEnv?: McpEnvRequirement[];
} {
  if (!Array.isArray(specs) || specs.length === 0) {
    return {};
  }

  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const requiredEnv: McpEnvRequirement[] = [];

  for (const spec of specs) {
    if (typeof spec.key !== "string" || spec.key.trim().length === 0) {
      continue;
    }
    const placeholder = spec.placeholder || `<${spec.key}>`;
    if (spec.target === "header") {
      headers[spec.key] = placeholder;
      requiredEnv.push({
        name: spec.key,
        required: spec.required === true,
        description: spec.description,
        placeholder,
        source: "headers",
      });
    } else {
      env[spec.key] = placeholder;
      requiredEnv.push({
        name: spec.key,
        required: spec.required === true,
        description: spec.description,
        placeholder,
        source: "env",
      });
    }
  }

  const result: {
    env?: Record<string, string>;
    headers?: Record<string, string>;
    requiredEnv?: McpEnvRequirement[];
  } = {};

  if (Object.keys(env).length > 0) {
    result.env = env;
  }
  if (Object.keys(headers).length > 0) {
    result.headers = headers;
  }
  if (requiredEnv.length > 0) {
    result.requiredEnv = requiredEnv;
  }

  return result;
}

/**
 * 将 `GET /v1/community/shares/mcp` 返回的社区列表项转换为 `McpMarketTemplate`（强制标记为 `community` 非精选）。
 *
 * @param {CommunityShareListItem} item 边缘服务返回的社区 MCP 列表摘要项
 * @returns {McpMarketTemplate | null} 标准化 MCP 商店模板；非法条目返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function mapCommunityShareItemToMcpTemplate(
  item: CommunityShareListItem,
): McpMarketTemplate | null {
  if (item.kind !== "mcp" || typeof item.shareId !== "string" || item.shareId.trim().length === 0) {
    return null;
  }

  const shareId = item.shareId.trim();
  const transport = normalizeCommunityMcpTransport(item.mcpTransport);
  let technicalName = shareId;
  if (typeof item.mcpName === "string" && item.mcpName.trim().length > 0) {
    technicalName = item.mcpName.trim();
  }

  let displayName = technicalName;
  if (typeof item.title === "string" && item.title.trim().length > 0) {
    displayName = item.title.trim();
  }

  let description = "";
  if (typeof item.description === "string") {
    description = item.description.trim();
  }

  let author = DEFAULT_COMMUNITY_AUTHOR;
  if (typeof item.author === "string" && item.author.trim().length > 0) {
    author = item.author.trim();
  }

  const tags: string[] = [];
  if (Array.isArray(item.tags)) {
    for (const tag of item.tags) {
      if (typeof tag === "string" && tag.trim().length > 0) {
        tags.push(tag.trim());
      }
    }
  }

  const requirements = buildPreviewRequirementsFromSpecs(item.mcpInputSpecs);

  let version = "1";
  if (typeof item.version === "number" && Number.isInteger(item.version) && item.version >= 1) {
    version = String(item.version);
  }

  return {
    id: `${COMMUNITY_MCP_TEMPLATE_ID_PREFIX}${shareId}`,
    version,
    name: technicalName,
    displayName,
    description,
    transport,
    command: item.mcpCommand,
    args: item.mcpArgs,
    url: item.mcpUrl,
    env: requirements.env,
    headers: requirements.headers,
    requiredEnv: requirements.requiredEnv,
    tags,
    source: {
      id: COMMUNITY_MCP_SOURCE_ID,
      label: "Community Share",
      url: item.shareUrl,
      trustLevel: "community",
    },
    communityShareId: shareId,
    author,
    license: item.license,
    likeCount: item.likes,
    useCount: item.uses,
    shareUrl: item.shareUrl,
  };
}

export interface CommunityMcpMarketPageResult {
  templates: McpMarketTemplate[];
  nextCursor: string | null;
  totalCount: number;
  totalCountIsLowerBound: boolean;
  query: string;
  degraded: boolean;
}

/**
 * 从主进程社区分享 API 分页拉取公开 MCP 列表；离线或接口异常时优雅降级返回空列表而不报错阻断官方列表。
 *
 * @param {{ query?: string; page?: number; pageSize?: number }} params 查询参数
 * @returns {Promise<CommunityMcpMarketPageResult>} 社区 MCP 商店分页结果
 * @throws {never} 网络或 API 异常被安全吞掉并返回 `degraded: true`
 */
export async function loadCommunityMcpMarketPage(params: {
  query?: string;
  page?: number;
  pageSize?: number;
}): Promise<CommunityMcpMarketPageResult> {
  const normalizedQuery = (params.query ?? "").trim();
  const page = params.page ?? 1;
  const pageSize = params.pageSize ?? COMMUNITY_MCP_PAGE_SIZE;

  if (
    typeof window === "undefined" ||
    typeof window.api?.communityShare?.listCommunityShares !== "function"
  ) {
    return {
      templates: [],
      nextCursor: null,
      totalCount: 0,
      totalCountIsLowerBound: false,
      query: normalizedQuery,
      degraded: true,
    };
  }

  try {
    let queryParam: string | undefined;
    if (normalizedQuery.length > 0) {
      queryParam = normalizedQuery;
    }

    const response = await window.api.communityShare.listCommunityShares({
      kind: "mcp",
      sort: "new",
      query: queryParam,
      page,
      pageSize,
    });

    const templates: McpMarketTemplate[] = [];
    if (Array.isArray(response.items)) {
      for (const item of response.items) {
        const mapped = mapCommunityShareItemToMcpTemplate(item);
        if (mapped !== null) {
          templates.push(mapped);
        }
      }
    }

    let nextCursor: string | null = null;
    if (response.hasMore === true) {
      nextCursor = String(page + 1);
    }

    let totalCount = templates.length;
    if (typeof response.total === "number" && Number.isFinite(response.total)) {
      totalCount = response.total;
    }

    return {
      templates,
      nextCursor,
      totalCount,
      totalCountIsLowerBound: false,
      query: normalizedQuery,
      degraded: false,
    };
  } catch {
    return {
      templates: [],
      nextCursor: null,
      totalCount: 0,
      totalCountIsLowerBound: false,
      query: normalizedQuery,
      degraded: true,
    };
  }
}
