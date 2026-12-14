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
  McpSetPausedOptions,
  McpSetPausedResult,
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
  hasTargetMcpServerKey,
  removeTargetMcpServers,
} from "./mcp-target-format";
import {
  assertMcpTargetPathNotSymlink,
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

const PAUSE_CONFLICT_REASON_EXTERNAL_MODIFIED =
  "目标配置中的同名 MCP 条目已在外部修改，已跳过暂停撤回以保护外部配置";
const RESUME_CONFLICT_REASON_EXTERNAL_ENTRY =
  "目标配置已存在内容不一致的同名 MCP 条目，已跳过恢复覆盖以保护外部配置";
const REDACTED_SECRET_PLACEHOLDER = "[REDACTED]";

export type DiskMcpEntryInspection =
  | { state: "absent" }
  | { state: "comparable"; digest: string }
  | { state: "non-comparable" };

export type InspectDiskMcpEntry = (
  filePath: string,
  target: McpTargetKind,
  serverName: string,
) => DiskMcpEntryInspection;

export type ReadDiskMcpEntryDigest = (
  filePath: string,
  target: McpTargetKind,
  serverName: string,
) => string | undefined;

export interface WithdrawPausedTargetConflictOptions {
  /** 延迟获取预期条目基线摘要（仅在目标存在且未强制时调用） */
  getExpectedDigest?: () => string | undefined;
  /** 统一三态检测磁盘目标条目（缺失 / 可比较 / 同名不可比较） */
  inspectDiskEntry?: InspectDiskMcpEntry;
  /** 兼容旧版回调：统一读取磁盘目标条目当前摘要 */
  readDiskEntryDigest?: ReadDiskMcpEntryDigest;
  /** 是否经用户明确确认强制撤回 */
  force?: boolean;
  /** 用于对异常消息做凭据脱敏的服务配置（含解封凭据或脱敏字段） */
  getSecretSource?: () => McpServerConfig | null;
}

export interface ReconcilePausedServerTargetsOptions {
  /** 允许强制撤回或强制覆盖的目标绑定 ID 列表 */
  forceBindingIds?: readonly string[];
  /** 切换前服务是否处于暂停态（用于区分 external-added 与 external-modified） */
  wasPaused?: boolean;
  /** 统一三态检测磁盘目标条目（缺失 / 可比较 / 同名不可比较） */
  inspectDiskEntry?: InspectDiskMcpEntry;
  /** 兼容旧版回调：统一读取磁盘目标条目当前摘要 */
  readDiskEntryDigest?: ReadDiskMcpEntryDigest;
  /** 计算当前 PromptHub 服务投影到目标平台后的预期条目摘要 */
  computeExpectedEntryDigest?: (target: McpTargetKind) => string;
  /** 判断目标是否仍有待合回的加密暂停扩展字段 */
  hasPendingPausedExtras?: (binding: McpTargetBinding) => boolean;
  /** 恢复时磁盘已与预期一致且无待合回扩展字段，仅刷新绑定摘要不改写原文件 */
  onConvergeDigestOnly?: (binding: McpTargetBinding) => void;
  /** 可选延迟获取完整服务配置，用于异常文案二次凭据脱敏 */
  getSecretSource?: () => McpServerConfig | null;
}

export interface ExecuteSetServerPausedParams {
  current: McpServerConfig;
  boundTargets: McpTargetBinding[];
  paused: boolean;
  updatedAt: number;
  options?: McpSetPausedOptions;
  inspectDiskEntry: InspectDiskMcpEntry;
  buildExpectedEntryDigest: (
    target: McpTargetKind,
    hydratedServer: McpServerConfig,
  ) => string;
  hydrateServer: (server: McpServerConfig) => McpServerConfig;
  applyTarget: (target: McpApplyTarget) => void;
  hasPendingPausedExtras: (binding: McpTargetBinding) => boolean;
  convergeBindingDigest: (
    binding: McpTargetBinding,
    hydratedServer: McpServerConfig,
    updatedAt: number,
  ) => void;
  setPausedFlag: (serverId: string, paused: boolean, updatedAt: number) => void;
  getLatestServer: (serverId: string) => McpServerConfig | null;
  onPersistPausedExtraFields?: (
    binding: McpTargetBinding,
    extraFields: Record<string, unknown> | null,
  ) => void;
}

function resolveDiskEntryInspection(
  filePath: string,
  target: McpTargetKind,
  serverName: string,
  inspectDiskEntry?: InspectDiskMcpEntry,
  readDiskEntryDigest?: ReadDiskMcpEntryDigest,
): DiskMcpEntryInspection | null {
  if (inspectDiskEntry !== undefined) {
    return inspectDiskEntry(filePath, target, serverName);
  }
  if (readDiskEntryDigest !== undefined) {
    const digest = readDiskEntryDigest(filePath, target, serverName);
    return digest === undefined
      ? { state: "absent" }
      : { state: "comparable", digest };
  }
  return null;
}

function collectSecretValuesForRedaction(
  server: McpServerConfig | null | undefined,
): string[] {
  if (!server) {
    return [];
  }
  const values: string[] = [];
  for (const map of [server.env, server.headers]) {
    if (!map) {
      continue;
    }
    for (const rawValue of Object.values(map)) {
      if (typeof rawValue === "string" && rawValue.length >= 4) {
        values.push(rawValue);
      }
    }
  }
  const clientSecret = server.oauth?.clientSecret;
  if (typeof clientSecret === "string" && clientSecret.length >= 4) {
    values.push(clientSecret);
  }
  return Array.from(new Set(values)).sort((a, b) => b.length - a.length);
}

function formatSafePauseErrorReason(
  error: unknown,
  getSecretSource?: () => McpServerConfig | null,
): string {
  let reason = error instanceof Error ? error.message : String(error);
  if (!getSecretSource) {
    return reason;
  }
  let secretSource: McpServerConfig | null = null;
  try {
    secretSource = getSecretSource();
  } catch {
    return reason;
  }
  for (const secretValue of collectSecretValuesForRedaction(secretSource)) {
    if (reason.includes(secretValue)) {
      reason = reason.split(secretValue).join(REDACTED_SECRET_PLACEHOLDER);
    }
  }
  return reason;
}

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
  conflictOptions?: WithdrawPausedTargetConflictOptions,
): McpPauseAffectedTarget {
  try {
    assertMcpTargetPathNotSymlink(binding.path);
    if (!fs.existsSync(binding.path)) {
      return {
        bindingId: binding.id,
        target: binding.target,
        path: binding.path,
        action: "skipped",
        reason: "目标配置文件不存在",
      };
    }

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
      if (
        conflictOptions?.force !== true &&
        conflictOptions?.getExpectedDigest !== undefined
      ) {
        const inspection = resolveDiskEntryInspection(
          binding.path,
          binding.target,
          serverName,
          conflictOptions.inspectDiskEntry,
          conflictOptions.readDiskEntryDigest,
        );
        if (inspection !== null && inspection.state !== "absent") {
          const expectedDigest = conflictOptions.getExpectedDigest();
          if (
            inspection.state === "non-comparable" ||
            (expectedDigest !== undefined &&
              inspection.digest !== expectedDigest)
          ) {
            return {
              bindingId: binding.id,
              target: binding.target,
              path: binding.path,
              action: "conflict",
              conflictKind: "external-modified",
              reason: PAUSE_CONFLICT_REASON_EXTERNAL_MODIFIED,
            };
          }
        }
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
    if (!hasTargetMcpServerKey(binding.target, existingContent, serverName)) {
      return {
        bindingId: binding.id,
        target: binding.target,
        path: binding.path,
        action: "skipped",
        reason: "目标配置文件当前未包含该 MCP 条目",
      };
    }

    if (
      conflictOptions?.force !== true &&
      conflictOptions?.getExpectedDigest !== undefined
    ) {
      const inspection = resolveDiskEntryInspection(
        binding.path,
        binding.target,
        serverName,
        conflictOptions.inspectDiskEntry,
        conflictOptions.readDiskEntryDigest,
      );
      if (inspection !== null && inspection.state !== "absent") {
        const expectedDigest = conflictOptions.getExpectedDigest();
        if (
          inspection.state === "non-comparable" ||
          (expectedDigest !== undefined &&
            inspection.digest !== expectedDigest)
        ) {
          return {
            bindingId: binding.id,
            target: binding.target,
            path: binding.path,
            action: "conflict",
            conflictKind: "external-modified",
            reason: PAUSE_CONFLICT_REASON_EXTERNAL_MODIFIED,
          };
        }
      }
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
        if (hasTargetMcpServerKey(binding.target, written, serverName)) {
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
    return {
      bindingId: binding.id,
      target: binding.target,
      path: binding.path,
      action: "failed",
      reason: formatSafePauseErrorReason(
        error,
        conflictOptions?.getSecretSource,
      ),
    };
  }
}

/**
 * 按暂停或恢复目标状态，对单个 MCP 服务的全部已绑定 Agent 目标执行撤回或自动重投，
 * 并在未显式强制覆盖时保护外部手工修改或新增的同名配置条目。
 *
 * @param {McpServerConfig} server 当前 MCP 服务配置
 * @param {McpTargetBinding[]} boundTargets 与该服务关联的全部目标绑定列表
 * @param {boolean} paused 目标暂停态（`true` 撤回，`false` 恢复重投）
 * @param {(target: McpApplyTarget) => void} applyTarget 恢复时调用的标准分发函数
 * @param {(binding: McpTargetBinding, extraFields: Record<string, unknown> | null) => void} [onPersistPausedExtraFields] 加密暂停扩展字段回调
 * @param {ReconcilePausedServerTargetsOptions} [reconcileOptions] 防冲突校验与强制覆盖控制项
 * @returns {McpPauseAffectedTarget[]} 各绑定目标的实际执行结果列表
 * @throws {Error} 本函数捕获单目标异常并折算为 `action: "failed"` 返回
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
  reconcileOptions?: ReconcilePausedServerTargetsOptions,
): McpPauseAffectedTarget[] {
  const affectedTargets: McpPauseAffectedTarget[] = [];
  const forceSet = new Set(
    (reconcileOptions?.forceBindingIds ?? [])
      .map((id) => id.trim())
      .filter(Boolean),
  );

  for (const binding of boundTargets) {
    const isForced = forceSet.has(binding.id);
    if (paused) {
      let persistExtrasCallback:
        | ((extraFields: Record<string, unknown> | null) => void)
        | undefined;
      if (onPersistPausedExtraFields !== undefined) {
        persistExtrasCallback = (extraFields) => {
          onPersistPausedExtraFields(binding, extraFields);
        };
      }
      const baselineDigest = binding.entryDigests?.[server.id]?.digest;
      affectedTargets.push(
        withdrawPausedServerFromTarget(
          binding,
          server.name,
          persistExtrasCallback,
          {
            force: isForced,
            inspectDiskEntry: reconcileOptions?.inspectDiskEntry,
            readDiskEntryDigest: reconcileOptions?.readDiskEntryDigest,
            getExpectedDigest: () =>
              baselineDigest ??
              reconcileOptions?.computeExpectedEntryDigest?.(binding.target),
            getSecretSource: reconcileOptions?.getSecretSource,
          },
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
      assertMcpTargetPathNotSymlink(binding.path);
      if (
        !isForced &&
        fs.existsSync(binding.path) &&
        reconcileOptions?.computeExpectedEntryDigest !== undefined
      ) {
        const inspection = resolveDiskEntryInspection(
          binding.path,
          binding.target,
          server.name,
          reconcileOptions.inspectDiskEntry,
          reconcileOptions.readDiskEntryDigest,
        );
        if (inspection !== null && inspection.state !== "absent") {
          const conflictKind =
            reconcileOptions.wasPaused === false
              ? "external-modified"
              : "external-added";
          if (inspection.state === "non-comparable") {
            affectedTargets.push({
              bindingId: binding.id,
              target: binding.target,
              path: binding.path,
              action: "conflict",
              conflictKind,
              reason: RESUME_CONFLICT_REASON_EXTERNAL_ENTRY,
            });
            continue;
          }
          const expectedDigest = reconcileOptions.computeExpectedEntryDigest(
            binding.target,
          );
          if (inspection.digest !== expectedDigest) {
            affectedTargets.push({
              bindingId: binding.id,
              target: binding.target,
              path: binding.path,
              action: "conflict",
              conflictKind,
              reason: RESUME_CONFLICT_REASON_EXTERNAL_ENTRY,
            });
            continue;
          }
          if (
            reconcileOptions.onConvergeDigestOnly !== undefined &&
            reconcileOptions.hasPendingPausedExtras?.(binding) !== true
          ) {
            reconcileOptions.onConvergeDigestOnly(binding);
            affectedTargets.push({
              bindingId: binding.id,
              target: binding.target,
              path: binding.path,
              action: "restored",
            });
            continue;
          }
        }
      }
      applyTarget({
        target: binding.target,
        scope: binding.scope,
        path: binding.path,
        serverIds: [server.id],
        ...(isForced ? { force: true } : {}),
      });
      affectedTargets.push({
        bindingId: binding.id,
        target: binding.target,
        path: binding.path,
        action: "restored",
      });
    } catch (error: unknown) {
      affectedTargets.push({
        bindingId: binding.id,
        target: binding.target,
        path: binding.path,
        action: "failed",
        reason: formatSafePauseErrorReason(
          error,
          reconcileOptions?.getSecretSource,
        ),
      });
    }
  }

  return affectedTargets;
}

/**
 * 协调单个 MCP 服务的全局暂停/恢复状态落库与多目标防冲突分发：
 * 仅当全部可操作目标均因冲突被拦截且零目标完成切换时保持原 `paused` 状态，
 * 避免出现状态卡死或与磁盘真实状态背离。
 *
 * @param {ExecuteSetServerPausedParams} params 执行所需的服务、绑定与回调集合
 * @returns {McpSetPausedResult} 最新服务态与逐目标受影响结果
 * @throws {Error} 当底层持久化调用异常时抛出
 */
export function executeSetServerPaused(
  params: ExecuteSetServerPausedParams,
): McpSetPausedResult {
  const {
    current,
    boundTargets,
    paused,
    updatedAt,
    options,
    inspectDiskEntry,
    buildExpectedEntryDigest,
    hydrateServer,
    applyTarget,
    hasPendingPausedExtras,
    convergeBindingDigest,
    setPausedFlag,
    getLatestServer,
    onPersistPausedExtraFields,
  } = params;
  const previousPaused = current.paused === true;
  let persistedPaused = previousPaused;
  let hydratedCache: McpServerConfig | null = null;
  const getHydratedServer = (): McpServerConfig => {
    if (hydratedCache === null) {
      hydratedCache = hydrateServer(current);
    }
    return hydratedCache;
  };
  const getSecretSource = (): McpServerConfig | null => hydratedCache ?? current;

  const affectedTargets = reconcilePausedServerTargets(
    current,
    boundTargets,
    paused,
    (target) => {
      if (persistedPaused !== false) {
        setPausedFlag(current.id, false, updatedAt);
        persistedPaused = false;
      }
      applyTarget(target);
    },
    onPersistPausedExtraFields,
    {
      forceBindingIds: options?.forceBindingIds,
      wasPaused: previousPaused,
      inspectDiskEntry,
      computeExpectedEntryDigest: (target) =>
        buildExpectedEntryDigest(target, getHydratedServer()),
      hasPendingPausedExtras,
      onConvergeDigestOnly: (binding) => {
        if (persistedPaused !== false) {
          setPausedFlag(current.id, false, updatedAt);
          persistedPaused = false;
        }
        convergeBindingDigest(binding, getHydratedServer(), updatedAt);
      },
      getSecretSource,
    },
  );

  const conflictCount = affectedTargets.filter(
    (item) => item.action === "conflict",
  ).length;
  const failedCount = affectedTargets.filter(
    (item) => item.action === "failed",
  ).length;
  const changedCount = affectedTargets.filter(
    (item) => item.action === "withdrawn" || item.action === "restored",
  ).length;
  const finalPaused =
    (conflictCount > 0 || failedCount > 0) && changedCount === 0
      ? previousPaused
      : paused;

  if (
    finalPaused !== persistedPaused ||
    (conflictCount === 0 && failedCount === 0)
  ) {
    setPausedFlag(current.id, finalPaused, updatedAt);
  }

  return {
    server: getLatestServer(current.id) ?? {
      ...current,
      paused: finalPaused,
      updatedAt,
    },
    paused: finalPaused,
    retainedBindingCount: boundTargets.length,
    affectedTargets,
  };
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
 * 判断指定目标绑定与服务在本地加密凭据库中是否仍有待合回的暂停扩展字段记录（不触发主密钥解密）。
 *
 * @param {McpStorageOptions} options MCP 存储上下文
 * @param {McpTargetKind} target 目标平台类型
 * @param {string} bindingId 目标绑定 ID
 * @param {string} serverId MCP 服务 ID
 * @returns {boolean} 是否存在待合回的加密扩展字段记录
 * @throws {Error} 当数据库未初始化时抛出异常
 */
export function hasPendingEncryptedPausedTargetExtras(
  options: McpStorageOptions,
  target: McpTargetKind,
  bindingId: string,
  serverId: string,
): boolean {
  if (!supportsEncryptedPausedTargetExtras(target)) {
    return false;
  }
  const ref = buildPausedTargetExtrasSecretRef(bindingId, serverId);
  return mcpRecords(options).secret(ref) !== null;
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
