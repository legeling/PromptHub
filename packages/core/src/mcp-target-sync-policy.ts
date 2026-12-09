import fs from "node:fs";
import path from "node:path";

import type {
  McpTargetBinding,
  McpTargetEntryDigest,
  McpTargetSyncCheck,
  McpTargetSyncOptions,
  McpTargetSyncStatus,
} from "@prompthub/shared/types/mcp";

const CASE_INSENSITIVE_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set([
  "darwin",
  "win32",
]);

const SYNC_REASONS: Record<McpTargetSyncStatus, string> = {
  synced: "target matches current PromptHub MCP projection",
  "needs-sync": "PromptHub MCP changed after the last target apply",
  "external-modified": "target MCP entry changed outside PromptHub",
  conflict: "PromptHub MCP and target MCP entry both changed",
  "missing-target": "target config file is missing",
  "missing-entry": "target config file no longer contains this MCP entry",
  "parse-error": "target config file cannot be parsed",
  "legacy-needs-review":
    "legacy binding has no baseline and target differs from PromptHub",
  "skipped-disabled-platform": "target platform is disabled in settings",
  "skipped-server-disabled": "MCP server is disabled in PromptHub",
};

export function getMcpTargetSyncReason(status: McpTargetSyncStatus): string {
  return SYNC_REASONS[status];
}

export function canRewriteTomlManagedSibling(
  check: McpTargetSyncCheck,
  options?: McpTargetSyncOptions,
): boolean {
  if (check.status === "synced" || check.status === "needs-sync") return true;
  if (
    (check.status === "missing-target" || check.status === "missing-entry") &&
    options?.recreateMissing
  ) {
    return true;
  }
  return Boolean(
    (check.status === "conflict" ||
      check.status === "external-modified" ||
      check.status === "legacy-needs-review" ||
      check.status === "parse-error") &&
    options?.forceConflicts,
  );
}

export function shouldSkipDisabledMcpPlatform(
  binding: McpTargetBinding,
  options?: McpTargetSyncOptions,
): boolean {
  if (options?.includeDisabled) return false;
  return new Set(options?.disabledPlatformIds ?? []).has(binding.target);
}

/**
 * 沿最长存在祖先路径执行 `fs.realpathSync.native`，消除符号链接与 `/var` 别名差异。
 *
 * @param candidatePath - 待规范化的绝对或相对路径
 * @returns 物理归一化路径
 * @throws {Error} 本函数不主动抛出异常
 */
function resolveLongestExistingRealpath(candidatePath: string): string {
  const resolved = path.resolve(candidatePath);
  const trailingSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const realCursor = fs.realpathSync.native(cursor);
      if (trailingSegments.length === 0) {
        return realCursor;
      }
      return path.join(realCursor, ...trailingSegments.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * 规范化 MCP 目标配置文件路径，用于在跨端共享同一配置文件（如 `~/.gemini/config/mcp_config.json`）时识别兄弟平台绑定。
 *
 * @param filePath - MCP 目标配置文件路径
 * @param platform - 可选操作系统标识（默认取当前 `process.platform`）
 * @returns 用于等价比较的规范化路径键
 * @throws {Error} 本函数不主动抛出异常
 */
export function normalizeMcpTargetFilePath(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const realPath = resolveLongestExistingRealpath(filePath);
  if (CASE_INSENSITIVE_PLATFORMS.has(platform)) {
    return realPath.toLowerCase();
  }
  return realPath;
}

/**
 * 判断两条 MCP 绑定路径是否指向同一个物理目标配置文件。
 *
 * @param leftPath - 左侧路径
 * @param rightPath - 右侧路径
 * @param platform - 可选操作系统标识
 * @returns 是否指向同一规范化目标文件
 * @throws {Error} 本函数不主动抛出异常
 */
export function isSameMcpTargetFile(
  leftPath: string,
  rightPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    normalizeMcpTargetFilePath(leftPath, platform) ===
    normalizeMcpTargetFilePath(rightPath, platform)
  );
}

/**
 * 收集所有指向同一规范化目标配置文件的 PromptHub 受管绑定中的服务 ID 集合，
 * 使共享同一配置文件的兄弟平台（如 `antigravity` 与 `antigravity-cli`）互相识别已受管条目而非误报外部冲突。
 *
 * @param bindings - MCP 绑定列表
 * @param targetPath - 当前应用目标文件路径
 * @returns 所有归属同一目标文件的受管服务 ID 集合
 * @throws {Error} 本函数不主动抛出异常
 */
export function collectManagedServerIdsForTargetFile(
  bindings: readonly McpTargetBinding[],
  targetPath: string,
): Set<string> {
  const normalizedTarget = normalizeMcpTargetFilePath(targetPath);
  const managedIds = new Set<string>();
  for (const binding of bindings) {
    if (normalizeMcpTargetFilePath(binding.path) !== normalizedTarget) {
      continue;
    }
    for (const serverId of binding.serverIds) {
      managedIds.add(serverId);
    }
  }
  return managedIds;
}

/**
 * 当某一平台向共享 MCP 目标文件应用服务后，同步刷新指向同一物理文件的兄弟平台绑定中的已登记服务摘要，
 * 避免兄弟绑定残留旧基线摘要导致后续同步误报外部修改冲突。
 *
 * @param bindings - 现有绑定列表（不含主绑定自身或含主绑定均可）
 * @param primaryBindingId - 当前正在写入的主绑定 ID
 * @param targetPath - 当前目标文件路径
 * @param appliedDigests - 本次应用的服务摘要映射
 * @param updatedAt - 更新时间戳
 * @returns 同步摘要后的兄弟绑定列表（不含 `primaryBindingId`）
 * @throws {Error} 本函数不主动抛出异常
 */
export function syncSiblingBindingEntryDigests(
  bindings: readonly McpTargetBinding[],
  primaryBindingId: string,
  targetPath: string,
  appliedDigests: Readonly<Record<string, McpTargetEntryDigest>>,
  updatedAt: number,
): McpTargetBinding[] {
  const normalizedTarget = normalizeMcpTargetFilePath(targetPath);
  const appliedIds = Object.keys(appliedDigests);
  const result: McpTargetBinding[] = [];

  for (const binding of bindings) {
    if (binding.id === primaryBindingId) {
      continue;
    }
    if (
      appliedIds.length === 0 ||
      normalizeMcpTargetFilePath(binding.path) !== normalizedTarget
    ) {
      result.push(binding);
      continue;
    }
    let changed = false;
    const nextDigests: Record<string, McpTargetEntryDigest> = {
      ...(binding.entryDigests ?? {}),
    };
    for (const serverId of appliedIds) {
      if (!binding.serverIds.includes(serverId)) {
        continue;
      }
      nextDigests[serverId] = appliedDigests[serverId];
      changed = true;
    }
    if (!changed) {
      result.push(binding);
      continue;
    }
    result.push({
      ...binding,
      entryDigests: nextDigests,
      updatedAt,
    });
  }

  return result;
}

/**
 * 从指定共享 MCP 目标文件移除服务时，同步清理所有指向同一规范化路径的兄弟绑定记录并丢弃空绑定，
 * 防止残留的兄弟绑定在后续同步或恢复时把已移除的服务重新写回文件。
 *
 * @param bindings - 现有绑定列表
 * @param targetPath - 被移除服务的目标文件路径
 * @param removedServerIds - 本次移除的服务 ID 集合
 * @param updatedAt - 更新时间戳
 * @returns 清理后的有效绑定列表
 * @throws {Error} 本函数不主动抛出异常
 */
export function pruneServersFromSharedTargetBindings(
  bindings: readonly McpTargetBinding[],
  targetPath: string,
  removedServerIds: ReadonlySet<string>,
  updatedAt: number,
): McpTargetBinding[] {
  const normalizedTarget = normalizeMcpTargetFilePath(targetPath);
  const nextBindings: McpTargetBinding[] = [];

  for (const binding of bindings) {
    if (normalizeMcpTargetFilePath(binding.path) !== normalizedTarget) {
      nextBindings.push(binding);
      continue;
    }
    const remainingIds = binding.serverIds.filter(
      (serverId) => !removedServerIds.has(serverId),
    );
    if (remainingIds.length === 0) {
      continue;
    }
    let nextDigests: Record<string, McpTargetEntryDigest> | undefined;
    if (binding.entryDigests) {
      nextDigests = Object.fromEntries(
        Object.entries(binding.entryDigests).filter(
          ([serverId]) => !removedServerIds.has(serverId),
        ),
      );
    }
    nextBindings.push({
      ...binding,
      serverIds: remainingIds,
      entryDigests: nextDigests,
      updatedAt,
    });
  }

  return nextBindings;
}
