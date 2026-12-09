import fs from "node:fs";
import type {
  McpApplyTarget,
  McpHandshakeProbeResult,
  McpInstallResolvedRequest,
  McpInstallResolvedResult,
  McpPauseAffectedTarget,
  McpServerConfig,
  McpServerDraft,
  McpTargetBinding,
  McpTargetKind,
} from "@prompthub/shared/types/mcp";
import {
  probeMcpHandshake,
  type ProbeMcpHandshakeOptions,
} from "./mcp-handshake";
import { redactMcpServerConfig } from "@prompthub/shared/utils/mcp-config";
import {
  listTargetMcpServerNames,
  removeTargetMcpServers,
} from "./mcp-target-format";
import {
  commitMcpTargetProjection,
  readMcpTargetFileStrictUtf8,
} from "./mcp-target-projection";
import { isZedMcpTarget, readZedMcpEntryExtraFields } from "./mcp-zed-jsonc";

/**
 * 在保留数据库绑定记录与全部环境变量的前提下，仅从单个目标 Agent 配置文件中安全撤回指定 MCP 条目。
 *
 * @param {McpTargetBinding} binding 关联的 Agent 目标绑定记录
 * @param {string} serverName 待撤回的 MCP 服务名称
 * @returns {McpPauseAffectedTarget} 单个目标的撤回执行结果
 * @throws {Error} 本函数捕获文件读写与解析异常并折算为 `action: "failed"` 返回
 */
export function withdrawPausedServerFromTarget(
  binding: McpTargetBinding,
  serverName: string,
  onPersistPausedExtraFields?: (extraFields: Record<string, unknown>) => void,
): McpPauseAffectedTarget {
  if (!fs.existsSync(binding.path)) {
    return {
      bindingId: binding.id,
      target: binding.target,
      path: binding.path,
      action: "skipped",
      reason: "目标配置文件不存在",
    };
  }

  try {
    const existingContent = readMcpTargetFileStrictUtf8(binding.path);
    const existingNames = listTargetMcpServerNames(
      binding.target,
      existingContent,
    );

    if (!existingNames.includes(serverName)) {
      return {
        bindingId: binding.id,
        target: binding.target,
        path: binding.path,
        action: "skipped",
        reason: "目标配置文件当前未包含该 MCP 条目",
      };
    }

    let zedExtraFields: Record<string, unknown> | null = null;
    if (isZedMcpTarget(binding.target)) {
      zedExtraFields = readZedMcpEntryExtraFields(existingContent, serverName);
    }

    const nextContent = removeTargetMcpServers(
      binding.target,
      existingContent,
      [serverName],
    );

    commitMcpTargetProjection({
      filePath: binding.path,
      previousContent: existingContent,
      nextContent,
      verify: () => {
        const written = readMcpTargetFileStrictUtf8(binding.path);
        if (written !== nextContent) {
          throw new Error("撤回写入字节校验不一致");
        }
        const remainingNames = listTargetMcpServerNames(
          binding.target,
          written,
        );
        if (remainingNames.includes(serverName)) {
          throw new Error(`撤回校验失败，目标配置仍残留 ${serverName}`);
        }
      },
      persist: () => {
        // 全局暂停刻意保留 SQLite 中的 binding 记录与环境变量，不删除绑定关系；
        // 对 Zed 目标同步持久化条目上的非传输扩展字段，以便恢复时无损合回。
        if (
          zedExtraFields !== null &&
          onPersistPausedExtraFields !== undefined
        ) {
          onPersistPausedExtraFields(zedExtraFields);
        }
      },
    });

    return {
      bindingId: binding.id,
      target: binding.target,
      path: binding.path,
      action: "withdrawn",
    };
  } catch (error: unknown) {
    let reason = String(error);
    if (error instanceof Error) {
      reason = error.message;
    }
    return {
      bindingId: binding.id,
      target: binding.target,
      path: binding.path,
      action: "failed",
      reason,
    };
  }
}

/**
 * 按暂停或恢复目标状态，对单个 MCP 服务的全部已绑定 Agent 目标执行撤回或自动重投。
 *
 * @param {McpServerConfig} server 当前 MCP 服务配置
 * @param {McpTargetBinding[]} boundTargets 与该服务关联的全部目标绑定列表
 * @param {boolean} paused 目标暂停态（`true` 撤回，`false` 恢复重投）
 * @param {(target: McpApplyTarget) => void} applyTarget 恢复时调用的标准分发函数
 * @returns {McpPauseAffectedTarget[]} 各绑定目标的实际执行结果列表
 * @throws {Error} 本函数捕获单目标恢复异常并折算为 `action: "failed"` 返回
 */
export function reconcilePausedServerTargets(
  server: McpServerConfig,
  boundTargets: McpTargetBinding[],
  paused: boolean,
  applyTarget: (target: McpApplyTarget) => void,
  onPersistPausedExtraFields?: (
    binding: McpTargetBinding,
    extraFields: Record<string, unknown>,
  ) => void,
): McpPauseAffectedTarget[] {
  const affectedTargets: McpPauseAffectedTarget[] = [];

  for (const binding of boundTargets) {
    if (paused) {
      let persistExtrasCallback:
        | ((extraFields: Record<string, unknown>) => void)
        | undefined;
      if (onPersistPausedExtraFields !== undefined) {
        persistExtrasCallback = (extraFields) => {
          onPersistPausedExtraFields(binding, extraFields);
        };
      }
      affectedTargets.push(
        withdrawPausedServerFromTarget(
          binding,
          server.name,
          persistExtrasCallback,
        ),
      );
      continue;
    }
    if (!server.enabled) {
      affectedTargets.push({
        bindingId: binding.id,
        target: binding.target,
        path: binding.path,
        action: "skipped",
        reason: "该 MCP 服务本身处于禁用状态，已取消暂停但未自动分发",
      });
      continue;
    }
    if (!binding.enabled) {
      affectedTargets.push({
        bindingId: binding.id,
        target: binding.target,
        path: binding.path,
        action: "skipped",
        reason: "该目标绑定处于禁用状态",
      });
      continue;
    }
    try {
      applyTarget({
        target: binding.target,
        scope: binding.scope,
        path: binding.path,
        serverIds: [server.id],
        force: true,
      });
      affectedTargets.push({
        bindingId: binding.id,
        target: binding.target,
        path: binding.path,
        action: "restored",
      });
    } catch (error: unknown) {
      let reason = String(error);
      if (error instanceof Error) {
        reason = error.message;
      }
      affectedTargets.push({
        bindingId: binding.id,
        target: binding.target,
        path: binding.path,
        action: "failed",
        reason,
      });
    }
  }

  return affectedTargets;
}

/**
 * 从既有目标绑定的 `entryDigests` 中提取待应用服务在暂停期间快照保存的扩展字段映射。
 *
 * @param {McpTargetBinding | undefined} binding 目标绑定记录
 * @param {McpServerConfig[]} servers 本次待应用的服务列表
 * @returns {Map<string, Record<string, unknown>>} `serverName -> pausedExtraFields` 映射
 * @throws {never} 本函数不主动抛出异常
 */
export function collectRestoredPausedExtraFields(
  binding: McpTargetBinding | undefined,
  servers: McpServerConfig[],
): Map<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>();
  if (!binding?.entryDigests) {
    return result;
  }
  for (const server of servers) {
    const pausedExtras = binding.entryDigests[server.id]?.pausedExtraFields;
    if (pausedExtras && Object.keys(pausedExtras).length > 0) {
      result.set(server.name, pausedExtras);
    }
  }
  return result;
}

/**
 * 合并贴址解析草稿与用户输入环境变量，创建 MCP 服务并按需执行真实协议握手探活。
 *
 * @param {McpInstallResolvedRequest} request 解析草稿、环境变量与探活选项
 * @param {(draft: McpServerDraft) => McpServerConfig} createServer 创建服务回调
 * @param {(server: McpServerConfig) => McpServerConfig} hydrateServer 解封凭据回调
 * @param {{ probeOptions?: ProbeMcpHandshakeOptions; probeFn?: typeof probeMcpHandshake }} options 可选探活配置
 * @returns {Promise<McpInstallResolvedResult>} 新创建的 MCP 服务与可选握手探活结果
 * @throws {Error} 当创建服务或凭据解封失败时抛出异常
 */
export async function executeInstallResolvedMcp(
  request: McpInstallResolvedRequest,
  createServer: (draft: McpServerDraft) => McpServerConfig,
  hydrateServer: (server: McpServerConfig) => McpServerConfig,
  options?: {
    probeOptions?: ProbeMcpHandshakeOptions;
    probeFn?: typeof probeMcpHandshake;
  },
): Promise<McpInstallResolvedResult> {
  let mergedEnv = request.draft.env;
  if (request.envValues !== undefined) {
    mergedEnv = {
      ...(request.draft.env ?? {}),
      ...request.envValues,
    };
  }
  const created = createServer({
    ...request.draft,
    env: mergedEnv,
  });
  let probeResult: McpHandshakeProbeResult | undefined;
  if (request.probeAfterInstall === true) {
    const probeFn = options?.probeFn ?? probeMcpHandshake;
    probeResult = await probeFn(
      hydrateServer(created),
      options?.probeOptions,
    );
  }
  return {
    server: redactMcpServerConfig(created),
    probeResult,
  };
}
