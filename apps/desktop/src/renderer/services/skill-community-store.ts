import type {
  CommunityShareListItem,
  RegistrySkill,
} from "@prompthub/shared/types";

/**
 * 构造社区直传 Skill 在本地库中的稳定来源 ID。
 *
 * @param shareId - 12 位社区分享短 ID
 * @returns 形如 `community-share:skill:<shareId>` 的唯一标识
 * @throws {never} 纯函数不抛出异常
 */
export function buildCommunitySkillSourceId(shareId: string): string {
  return `community-share:skill:${shareId}`;
}

/**
 * 将 `GET /v1/community/shares/skill` 列表项映射为 Skill 商店 `RegistrySkill` 条目。
 *
 * @param item - 社区公开列表项
 * @returns 商店渲染用 `RegistrySkill`（保留非精选社区元数据）
 * @throws {never} 纯函数不抛出异常
 */
export function mapCommunityShareToRegistrySkill(
  item: CommunityShareListItem,
): RegistrySkill {
  const sourceMode =
    item.packageSourceMode ?? (item.packageGithubRepoUrl ? "github" : "zip");
  const sourceId = buildCommunitySkillSourceId(item.shareId);
  return {
    slug: `community-${item.shareId}`,
    install_name: item.packageName || item.title,
    name: item.title,
    description: item.description,
    author: item.author || "Community",
    version: `v${item.version}`,
    category: "general",
    tags: item.tags,
    content: "",
    source_id: sourceId,
    source_label: "PromptHub Community",
    source_url: item.packageGithubRepoUrl || item.shareUrl,
    source_branch: item.packageGithubRef,
    source_directory: item.packageGithubPath,
    community_share_id: item.shareId,
    community_source_mode: sourceMode,
    community_package_sha256: item.packageSha256,
    community_package_bytes: item.packageBytes,
    community_file_count: item.packageFileCount,
    community_like_count: item.likes,
    community_use_count: item.uses,
    community_license: item.license,
    community_safety_summary: item.packageSafetySummary,
    community_share_url: item.shareUrl,
  };
}

/**
 * 拉取 PromptHub 社区公开发布的 Skill 列表；离线、未配置或远端异常时优雅降级返回空数组。
 *
 * @returns 映射后的社区 `RegistrySkill[]`
 * @throws {never} 异常统一内部兜底，不影响精选与已配置市场源
 */
export async function loadCommunitySkillStoreItems(): Promise<RegistrySkill[]> {
  if (
    typeof window === "undefined" ||
    typeof window.api?.communityShare?.listCommunityShares !== "function"
  ) {
    return [];
  }
  try {
    const response = await window.api.communityShare.listCommunityShares({
      kind: "skill",
      sort: "new",
      page: 1,
      pageSize: 50,
    });
    if (!response || !Array.isArray(response.items)) {
      return [];
    }
    return response.items.map(mapCommunityShareToRegistrySkill);
  } catch {
    return [];
  }
}
