import fs from "node:fs";
import { buildPausedTargetExtrasSecretRef } from "@prompthub/db";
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
  createMcpMasterKeyStore,
  decryptMcpSecret,
  encryptMcpSecret,
} from "./mcp-credentials";
import {
  probeMcpHandshake,
  type ProbeMcpHandshakeOptions,
} from "./mcp-handshake";
import { redactMcpServerConfig } from "@prompthub/shared/utils/mcp-config";
import { mcpRecords, type McpStorageOptions } from "./mcp-storage";
import {
  listTargetMcpServerNames,
  removeTargetMcpServers,
} from "./mcp-target-format";
import {
  commitMcpTargetProjection,
  readMcpTargetFileStrictUtf8,
} from "./mcp-target-projection";
import {
  isAlmaMcpTarget,
  readAlmaMcpEntryExtraFields,
} from "./mcp-alma-json";
import {
  isCrushMcpTarget,
  readCrushMcpEntryExtraFields,
} from "./mcp-crush-json";
import {
  isMiniMaxCodeMcpTarget,
  readMiniMaxMcpEntryExtraFields,
} from "./mcp-minimax-json";
import {
  isDevecoMcpTarget,
  readDevecoMcpEntryExtraFields,
} from "./mcp-deveco-json";
import {
  isPiDesktopMcpTarget,
  readPiDesktopMcpEntryExtraFieldsFromScan,
  removePiDesktopMcpServersFromDir,
  scanPiDesktopMcpDirectory,
} from "./mcp-pi-desktop-dir";
import {
  isDevinMcpTarget,
  readDevinMcpEntryExtraFields,
} from "./mcp-devin-json";
import {
  isDroidMcpTarget,
  readDroidMcpEntryExtraFields,
} from "./mcp-droid-json";
import {
  isGooseMcpTarget,
  readGooseMcpEntryExtraFields,
} from "./mcp-goose-yaml";
import { isZedMcpTarget, readZedMcpEntryExtraFields } from "./mcp-zed-jsonc";

function supportsEncryptedPausedTargetExtras(target: McpTargetKind): boolean {
  return (
    isZedMcpTarget(target) ||
    isGooseMcpTarget(target) ||
    isDevinMcpTarget(target) ||
    isDroidMcpTarget(target) ||
    isAlmaMcpTarget(target) ||
    isCrushMcpTarget(target) ||
    isMiniMaxCodeMcpTarget(target) ||
    isDevecoMcpTarget(target) ||
    isPiDesktopMcpTarget(target)
  );
}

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
  onPersistPausedExtraFields?: (
    extraFields: Record<string, unknown> | null,
  ) => void,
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
    if (isPiDesktopMcpTarget(binding.target)) {
      const scan = scanPiDesktopMcpDirectory(binding.path);
      if (scan.duplicateIds.has(serverName)) {
        const dupFiles = scan.duplicateIds.get(serverName) ?? [];
        throw new Error(
          `PI-Desktop servers 目录存在多个声明同一服务 ID "${serverName}" 的配置文件（${dupFiles.join(", ")}），已拒绝暂停撤回以避免误删备份文件`,
        );
      }
      if (!scan.exists || !scan.byId.has(serverName)) {
        return {
          bindingId: binding.id,
          target: binding.target,
          path: binding.path,
          action: "skipped",
          reason: "目标配置目录当前未包含该 MCP 条目",
        };
      }
      const pausedExtraFields = readPiDesktopMcpEntryExtraFieldsFromScan(
        scan,
        serverName,
      );
      removePiDesktopMcpServersFromDir({
        dirPath: binding.path,
        serverNames: [serverName],
        persist: () => {
          if (onPersistPausedExtraFields !== undefined) {
            onPersistPausedExtraFields(pausedExtraFields);
          }
        },
      });
      return {
        bindingId: binding.id,
        target: binding.target,
        path: binding.path,
        action: "withdrawn",
      };
    }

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

    let pausedExtraFields: Record<string, unknown> | null = null;
    if (isZedMcpTarget(binding.target)) {
      pausedExtraFields = readZedMcpEntryExtraFields(existingContent, serverName);
    } else if (isGooseMcpTarget(binding.target)) {
      pausedExtraFields = readGooseMcpEntryExtraFields(
        existingContent,
        serverName,
      );
    } else if (isDevinMcpTarget(binding.target)) {
      pausedExtraFields = readDevinMcpEntryExtraFields(
        existingContent,
        serverName,
      );
    } else if (isDroidMcpTarget(binding.target)) {
      pausedExtraFields = readDroidMcpEntryExtraFields(
        existingContent,
        serverName,
      );
    } else if (isAlmaMcpTarget(binding.target)) {
      pausedExtraFields = readAlmaMcpEntryExtraFields(
        existingContent,
        serverName,
      );
    } else if (isCrushMcpTarget(binding.target)) {
      pausedExtraFields = readCrushMcpEntryExtraFields(
        existingContent,
        serverName,
      );
    } else if (isMiniMaxCodeMcpTarget(binding.target)) {
      pausedExtraFields = readMiniMaxMcpEntryExtraFields(
        existingContent,
        serverName,
      );
    } else if (isDevecoMcpTarget(binding.target)) {
      pausedExtraFields = readDevecoMcpEntryExtraFields(
        existingContent,
        serverName,
      );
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
        // 对 Zed / Goose 目标通过本地加密凭据库同步持久化或清理非传输扩展字段，绝不写入明文绑定。
        if (
          supportsEncryptedPausedTargetExtras(binding.target) &&
          onPersistPausedExtraFields !== undefined
        ) {
          onPersistPausedExtraFields(pausedExtraFields);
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
    extraFields: Record<string, unknown> | null,
  ) => void,
): McpPauseAffectedTarget[] {
  const affectedTargets: McpPauseAffectedTarget[] = [];

  for (const binding of boundTargets) {
    if (paused) {
      let persistExtrasCallback:
        | ((extraFields: Record<string, unknown> | null) => void)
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
 * 将暂停撤回的 Zed 条目非传输扩展字段通过设备主密钥 AES-256-GCM 加密写入 `mcp_secrets`；
 * 若条目不再含扩展字段则清理既有凭据条目，避免在 SQLite 绑定或导出载荷中出现任何明文。
 *
 * @param {McpStorageOptions} options MCP 存储与主密钥上下文
 * @param {string} bindingId 目标绑定 ID
 * @param {string} serverId MCP 服务 ID
 * @param {Record<string, unknown> | null} extraFields 扩展字段映射或 `null`
 * @returns {void} 无返回值
 * @throws {Error} 当主密钥不可用或数据库未初始化时抛出异常
 */
export function persistEncryptedPausedTargetExtras(
  options: McpStorageOptions,
  bindingId: string,
  serverId: string,
  extraFields: Record<string, unknown> | null,
): void {
  const records = mcpRecords(options);
  const ref = buildPausedTargetExtrasSecretRef(bindingId, serverId);
  if (extraFields === null || Object.keys(extraFields).length === 0) {
    records.deleteSecret(ref);
    return;
  }
  const state = records.state();
  if (!state) {
    throw new Error("MCP storage state is missing");
  }
  const keys = options.masterKeyStore ?? createMcpMasterKeyStore();
  const encrypted = encryptMcpSecret(
    { ref, serverId, keyId: state.keyId },
    JSON.stringify(extraFields),
    keys,
    !records.hasSecretsForKey(state.keyId),
  );
  records.upsertSecret(encrypted);
}

/**
 * 从本地 `mcp_secrets` 加密凭据库解密并读取待恢复 Zed 服务的暂停扩展字段映射，
 * 仅在存在加密记录时才访问设备主密钥库，并返回落盘成功后待清理的凭据引用列表。
 *
 * @param {McpStorageOptions} options MCP 存储与主密钥上下文
 * @param {McpTargetKind} target 目标平台类型
 * @param {string} bindingId 目标绑定 ID
 * @param {McpServerConfig[]} servers 本次待应用的服务列表
 * @returns {{ extraFieldsByServerName: Map<string, Record<string, unknown>>; consumedRefs: string[] }} 解密后的扩展字段映射与待清理凭据引用
 * @throws {Error} 当已有加密记录但主密钥解密失败时抛出异常
 */
export function loadEncryptedPausedTargetExtras(
  options: McpStorageOptions,
  target: McpTargetKind,
  bindingId: string,
  servers: McpServerConfig[],
): {
  extraFieldsByServerName: Map<string, Record<string, unknown>>;
  consumedRefs: string[];
} {
  const extraFieldsByServerName = new Map<string, Record<string, unknown>>();
  const consumedRefs: string[] = [];
  if (!supportsEncryptedPausedTargetExtras(target) || servers.length === 0) {
    return { extraFieldsByServerName, consumedRefs };
  }
  const records = mcpRecords(options);
  let keys: ReturnType<typeof createMcpMasterKeyStore> | null = null;
  for (const server of servers) {
    const ref = buildPausedTargetExtrasSecretRef(bindingId, server.id);
    const stored = records.secret(ref);
    if (!stored) {
      continue;
    }
    consumedRefs.push(ref);
    if (stored.availability !== "available") {
      continue;
    }
    if (keys === null) {
      keys = options.masterKeyStore ?? createMcpMasterKeyStore();
    }
    const decrypted = decryptMcpSecret(stored, keys);
    const parsed: unknown = JSON.parse(decrypted);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Object.keys(parsed as Record<string, unknown>).length > 0
    ) {
      extraFieldsByServerName.set(
        server.name,
        parsed as Record<string, unknown>,
      );
    }
  }
  return { extraFieldsByServerName, consumedRefs };
}

/**
 * 在目标配置恢复落盘校验成功后，立即删除已消费的暂停扩展字段加密凭据条目。
 *
 * @param {McpStorageOptions} options MCP 存储上下文
 * @param {string[]} refs 已消费的凭据引用键列表
 * @returns {void} 无返回值
 * @throws {Error} 当数据库不可用时抛出异常
 */
export function consumeEncryptedPausedTargetExtras(
  options: McpStorageOptions,
  refs: readonly string[],
): void {
  if (refs.length === 0) {
    return;
  }
  const records = mcpRecords(options);
  for (const ref of refs) {
    records.deleteSecret(ref);
  }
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
