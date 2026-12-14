import type {
  CommunityShareListItem,
  PluginMarketEntry,
} from "@prompthub/shared/types";

/**
 * 构造社区直传 Plugin 在本地库中的稳定来源 ID。
 *
 * @param shareId - 12 位社区分享短 ID
 * @returns 形如 `community-share:plugin:<shareId>` 的唯一标识
 * @throws {never} 纯函数不抛出异常
 */
export function buildCommunityPluginSourceId(shareId: string): string {
  return `community-share:plugin:${shareId}`;
}

/**
 * 将 `GET /v1/community/shares/plugin` 列表项映射为 Plugin 商店 `PluginMarketEntry`。
 * 固定归类为 `trustLevel: "community"`，绝不挂「精选 / 官方」徽章。
 *
 * @param item - 社区公开列表项
 * @returns 商店渲染用 `PluginMarketEntry`
 * @throws {never} 纯函数不抛出异常
 */
export function mapCommunityShareToPluginMarketEntry(
  item: CommunityShareListItem,
): PluginMarketEntry {
  const sourceMode =
    item.packageSourceMode ?? (item.packageGithubRepoUrl ? "github" : "zip");
  const sourceId = buildCommunityPluginSourceId(item.shareId);
  return {
    id: sourceId,
    marketplaceId: "prompthub-official",
    name: item.packageName || item.title,
    displayName: item.title,
    description: item.description,
    author: { name: item.author || "Community" },
    version: String(item.version),
    trustLevel: "community",
    source: {
      kind: "market",
      sourceId,
      label: "PromptHub Community",
      repository: item.packageGithubRepoUrl,
      branch: item.packageGithubRef,
      packagePath: item.packageGithubPath,
      url: item.packageGithubRepoUrl || item.shareUrl,
    },
    tags: item.tags,
    communityShareId: item.shareId,
    communitySourceMode: sourceMode,
    communityPackageSha256: item.packageSha256,
    communityPackageBytes: item.packageBytes,
    communityFileCount: item.packageFileCount,
    communityLikeCount: item.likes,
    communityUseCount: item.uses,
    communityLicense: item.license,
    communitySafetySummary: item.packageSafetySummary,
    communityShareUrl: item.shareUrl,
  };
}

/**
 * 拉取 PromptHub 社区公开发布的 Plugin 列表；离线、未配置或远端异常时优雅降级返回空数组。
 *
 * @returns 映射后的社区 `PluginMarketEntry[]`
 * @throws {never} 异常统一内部兜底，不影响官方精选与已配置市场源
 */
export async function loadCommunityPluginMarketEntries(): Promise<
  PluginMarketEntry[]
> {
  if (
    typeof window === "undefined" ||
    typeof window.api?.communityShare?.listCommunityShares !== "function"
  ) {
    return [];
  }
  try {
    const response = await window.api.communityShare.listCommunityShares({
      kind: "plugin",
      sort: "new",
      page: 1,
      pageSize: 50,
    });
    if (!response || !Array.isArray(response.items)) {
      return [];
    }
    return response.items.map(mapCommunityShareToPluginMarketEntry);
  } catch {
    return [];
  }
}
