import {
  DEFAULT_SKILL_PLATFORM_ORDER,
  getAgentPlatformFamily,
  getPlatformSearchTerms,
} from "@prompthub/shared/constants/platforms";
import { RULE_PLATFORM_ORDER } from "@prompthub/shared/constants/rules";
import { isRulePlatformId } from "@prompthub/shared/types";
import type { RuleFileDescriptor } from "@prompthub/shared/types";

/**
 * Order global rule cards the same way Agent management / Skills do:
 * user `skillPlatformOrder` first, then shared DEFAULT_SKILL_PLATFORM_ORDER,
 * then rules-only whitelist, then any remaining discovered platforms.
 */
export function getOrderedGlobalRuleFiles(
  files: RuleFileDescriptor[],
  preferredOrder: string[] = [],
): RuleFileDescriptor[] {
  const filesByPlatformId = new Map<string, RuleFileDescriptor[]>();
  for (const file of files) {
    if (file.id.startsWith("project:")) continue;
    const platformFiles = filesByPlatformId.get(file.platformId);
    if (platformFiles) platformFiles.push(file);
    else filesByPlatformId.set(file.platformId, [file]);
  }
  const seenPlatformIds = new Set<string>();
  const ordered: RuleFileDescriptor[] = [];

  const pushPlatform = (platformId: string) => {
    if (
      !platformId ||
      seenPlatformIds.has(platformId) ||
      !isRulePlatformId(platformId)
    ) {
      return;
    }
    seenPlatformIds.add(platformId);
    const platformFiles = filesByPlatformId.get(platformId);
    if (platformFiles) {
      for (const file of platformFiles) ordered.push(file);
    }
  };

  for (const platformId of [
    ...preferredOrder,
    ...DEFAULT_SKILL_PLATFORM_ORDER,
    ...RULE_PLATFORM_ORDER,
    ...filesByPlatformId.keys(),
  ]) {
    pushPlatform(platformId);
  }

  return ordered;
}

export function partitionGlobalRuleFilesByFamily(
  files: RuleFileDescriptor[],
): {
  codeWork: RuleFileDescriptor[];
  claw: RuleFileDescriptor[];
} {
  const codeWork: RuleFileDescriptor[] = [];
  const claw: RuleFileDescriptor[] = [];

  for (const file of files) {
    if (getAgentPlatformFamily(file.platformId) === "claw") {
      claw.push(file);
    } else {
      codeWork.push(file);
    }
  }

  return { codeWork, claw };
}

/**
 * 判断规则描述符是否匹配搜索关键词：
 * 除规则自身平台展示名、说明、文件名与路径外，复用共享平台定义补充所属 `platformId`
 * 对应的当前平台名称及历史别名，使旧库升级保留原名的项目规则可按新旧品牌名准确检索命中。
 *
 * @param file - 规则描述符
 * @param searchQuery - 用户输入的搜索关键词
 * @returns 命中时返回 `true`，空白关键词默认返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function matchesRuleSearchQuery(
  file: RuleFileDescriptor,
  searchQuery: string,
): boolean {
  const normalizedQuery = searchQuery.trim().toLowerCase();
  if (normalizedQuery.length === 0) {
    return true;
  }

  let projectRootPath = "";
  if (file.projectRootPath) {
    projectRootPath = file.projectRootPath;
  }

  const haystack = [
    file.platformId,
    file.platformName,
    file.platformDescription,
    file.name,
    file.description,
    file.path,
    projectRootPath,
    ...getPlatformSearchTerms(file.platformId),
  ]
    .join(" ")
    .toLowerCase();

  return haystack.includes(normalizedQuery);
}
