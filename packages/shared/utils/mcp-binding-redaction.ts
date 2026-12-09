import type {
  McpTargetBinding,
  McpTargetEntryDigest,
  McpTargetKind,
} from "../types/mcp";

export type TomlMcpTarget = "codex" | "custom-toml" | "grok" | "grok-app";

/**
 * 判断 MCP 目标是否采用 TOML `[mcp_servers.<name>]` 协议格式。
 *
 * @param target - MCP 目标类型
 * @returns 为 `codex` / `custom-toml` / `grok` / `grok-app` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isTomlMcpTarget(
  target: McpTargetKind,
): target is TomlMcpTarget {
  return (
    target === "codex" ||
    target === "custom-toml" ||
    target === "grok" ||
    target === "grok-app"
  );
}

/**
 * 脱敏单个 MCP 目标绑定以供 IPC 传输与工作区导出：
 * 仅白名单保留标准绑定与摘要字段，彻底剥离 `pausedTargetExtras`、`pausedExtraFields`
 * 及任何未声明的私有扩展快照，防止私密字段（如 Zed `oauth.client_secret`）经绑定载荷泄露。
 *
 * @param binding - 原始 MCP 目标绑定记录
 * @returns 剥离扩展快照后的纯净目标绑定副本
 * @throws {never} 本函数不主动抛出异常
 */
export function redactMcpBindingForTransport(
  binding: McpTargetBinding,
): McpTargetBinding {
  const sanitized: McpTargetBinding = {
    id: binding.id,
    serverIds: [...binding.serverIds],
    target: binding.target,
    scope: binding.scope,
    path: binding.path,
    enabled: binding.enabled,
    createdAt: binding.createdAt,
    updatedAt: binding.updatedAt,
  };
  if (binding.lastAppliedAt !== undefined) {
    sanitized.lastAppliedAt = binding.lastAppliedAt;
  }
  if (binding.entryDigests !== undefined) {
    const cleanDigests: Record<string, McpTargetEntryDigest> = {};
    for (const [serverId, digest] of Object.entries(binding.entryDigests)) {
      cleanDigests[serverId] = {
        algorithm: digest.algorithm,
        digest: digest.digest,
        serverName: digest.serverName,
        recordedAt: digest.recordedAt,
      };
    }
    sanitized.entryDigests = cleanDigests;
  }
  return sanitized;
}
