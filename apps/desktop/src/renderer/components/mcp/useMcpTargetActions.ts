import { getPlatformById } from "@prompthub/shared/constants/platforms";
import { requestConfirmation } from "../ui/confirmation";
import { notifyTaskResult } from "../../services/application-notifications";
import type { McpTargetPreset } from "@prompthub/core";
import type {
  McpApplyTarget,
  McpPauseAffectedTarget,
  McpServerConfig,
  McpSetPausedResult,
} from "@prompthub/shared/types/mcp";
import {
  buildAgentMcpImportRequest,
  findAgentMcpServer,
} from "./mcp-manager-utils";
import type { McpErrorReporter } from "./mcp-manager-action-utils";
import type { McpManagerBindings } from "./useMcpManagerBindings";
import type { McpManagerState } from "./useMcpManagerState";
import type { McpManagerTargets } from "./useMcpManagerTargets";

interface McpTargetActionOptions {
  bindings: McpManagerBindings;
  openServerDetail: (server: McpServerConfig) => void;
  reportError: McpErrorReporter;
  state: McpManagerState;
  targets: McpManagerTargets;
}

function isMcpTargetConflict(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("TARGET_CONFLICT") || message.includes("同名 MCP 服务")
  );
}

function createTargetOverwriteConfirmation(bindings: McpManagerBindings) {
  return async (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return await requestConfirmation({
      message: bindings.t("mcp.confirmTargetOverwrite", {
        message,
        defaultValue: `${message}\n\nOverwrite the existing target MCP entry?`,
      }),
    });
  };
}

function createConflictAwareTargetApply(options: McpTargetActionOptions) {
  const confirmOverwrite = createTargetOverwriteConfirmation(options.bindings);
  return async (targets: McpApplyTarget[]) => {
    for (const target of targets) {
      try {
        await options.bindings.mcpStore.applyTarget(target);
      } catch (error) {
        if (!isMcpTargetConflict(error) || !(await confirmOverwrite(error)))
          throw error;
        await options.bindings.mcpStore.applyTarget({ ...target, force: true });
      }
    }
  };
}

function createApplyPresetsToServers(options: McpTargetActionOptions) {
  const applyTargets = createConflictAwareTargetApply(options);
  return async (presets: McpTargetPreset[], serverIds: string[], notify = false) => {
    const allowed = presets.filter((preset) =>
      options.targets.visibleTargetPresetIds.has(preset.id),
    );
    if (allowed.length === 0) {
      throw new Error(
        options.bindings.t(
          "mcp.noVisibleAgentTargets",
          "No enabled MCP targets are available. Enable the platform in Settings first.",
        ),
      );
    }
    await applyTargets(
      allowed.map((preset) => ({
        target: preset.target,
        scope: preset.scope,
        path: preset.path,
        serverIds,
      })),
    );
    await options.targets.refreshVisibleTargetStatus();
    if (notify) notifyTaskResult("resourceTask", "success", "mcp");
    else options.bindings.showToast(options.bindings.t("mcp.applied", "MCP applied"), "success");
  };
}

function createDetailPresetApply(
  applyPresets: (
    presets: McpTargetPreset[],
    serverIds: string[],
  ) => Promise<void>,
  reportError: McpErrorReporter,
) {
  return async (presets: McpTargetPreset[], serverIds: string[]) => {
    try {
      await applyPresets(presets, serverIds);
    } catch (error) {
      reportError(error);
    }
  };
}

function createBatchPresetApply(
  applyPresets: (
    presets: McpTargetPreset[],
    serverIds: string[],
    notify?: boolean,
  ) => Promise<void>,
  state: McpManagerState,
) {
  return async (presets: McpTargetPreset[], serverIds: string[]) => {
    try { await applyPresets(presets, serverIds, true); }
    catch (error) { notifyTaskResult("resourceTask", "error", "mcp"); throw error; }
    state.setSelectedServerIds(new Set());
    state.setIsSelectionMode(false);
  };
}

function createPresetRemove(options: McpTargetActionOptions) {
  return async (preset: McpTargetPreset, serverIds: string[]) => {
    try {
      await options.bindings.mcpStore.removeTarget({
        target: preset.target,
        scope: preset.scope,
        path: preset.path,
        serverIds,
      });
      await options.targets.refreshVisibleTargetStatus();
      options.bindings.showToast(
        options.bindings.t("mcp.removed", "MCP removed"),
        "success",
      );
    } catch (error) {
      options.reportError(error);
    }
  };
}

function createAgentMcpImport(options: McpTargetActionOptions) {
  return async (preset: McpTargetPreset, serverName: string) => {
    try {
      const agentServer = findAgentMcpServer(
        options.targets.visibleTargetStatus,
        preset.id,
        serverName,
      );
      if (!agentServer)
        throw new Error(
          options.bindings.t(
            "mcp.agentEntryUnavailable",
            "Agent MCP entry details are unavailable. Refresh Agent MCP and try again.",
          ),
        );
      const result = await options.bindings.mcpStore.createFromSource(
        buildAgentMcpImportRequest(agentServer, preset),
      );
      const server = result.imported[0];
      if (!server)
        throw new Error(options.bindings.t("mcp.agentEntryUnavailable"));
      options.openServerDetail(server);
      options.bindings.showToast(
        options.bindings.t("mcp.imported", "MCP imported"),
        "success",
      );
    } catch (error) {
      options.reportError(error);
    }
  };
}

function createAgentConfigOpen(options: McpTargetActionOptions) {
  return async (preset: McpTargetPreset) => {
    try {
      const result = await window.electron?.openPath?.(preset.path);
      if (result && !result.success)
        throw new Error(result.error || "Failed to open MCP config");
      const key =
        preset.scope === "workspace"
          ? "mcp.projectConfigOpened"
          : "mcp.agentConfigOpened";
      const fallback =
        preset.scope === "workspace"
          ? "Project config opened"
          : "Agent config opened";
      options.bindings.showToast(options.bindings.t(key, fallback), "success");
    } catch (error) {
      options.reportError(error);
    }
  };
}

function createAgentRemovalRequest(state: McpManagerState) {
  return async (preset: McpTargetPreset, serverName: string) => {
    state.setPendingAgentRemoval({ preset, serverName });
  };
}

function createAgentRemovalConfirm(options: McpTargetActionOptions) {
  return async () => {
    const pending = options.state.pendingAgentRemoval;
    if (!pending || options.state.isRemovingAgentEntry) return;
    options.state.setIsRemovingAgentEntry(true);
    try {
      await options.bindings.mcpStore.removeTargetNames({
        target: pending.preset.target,
        scope: pending.preset.scope,
        path: pending.preset.path,
        serverNames: [pending.serverName],
      });
      await options.targets.refreshVisibleTargetStatus();
      options.state.setPendingAgentRemoval(null);
      options.bindings.showToast(
        options.bindings.t("mcp.removed", "MCP removed"),
        "success",
      );
    } catch (error) {
      options.reportError(error);
    } finally {
      options.state.setIsRemovingAgentEntry(false);
    }
  };
}

function createServerHealthCheck(options: McpTargetActionOptions) {
  return async (serverId: string) => {
    try {
      const result = await options.bindings.mcpStore.checkServer(serverId);
      const [message, type] = getHealthCheckToast(
        result.status,
        options.bindings,
      );
      options.bindings.showToast(message, type);
      return result;
    } catch (error) {
      options.reportError(error);
      throw error;
    }
  };
}

function getHealthCheckToast(
  status: "ok" | "warning" | "error",
  bindings: McpManagerBindings,
) {
  if (status === "ok")
    return [
      bindings.t("mcp.healthCheckedOk", "MCP static check passed"),
      "success",
    ] as const;
  if (status === "warning")
    return [
      bindings.t("mcp.healthCheckedWarning", "MCP static check found warnings"),
      "warning",
    ] as const;
  return [
    bindings.t("mcp.healthCheckedError", "MCP static check found errors"),
    "error",
  ] as const;
}

function createTargetSyncCheck(options: McpTargetActionOptions) {
  return async (serverId: string) => {
    try {
      const checks = await options.bindings.mcpStore.checkTargetSync(serverId, {
        disabledPlatformIds: options.bindings.disabledPlatformIds,
      });
      const blocked = checks.filter(isMcpBlockedTargetSync).length;
      const key =
        blocked > 0
          ? "mcp.targetSync.checkedWithReview"
          : "mcp.targetSync.checked";
      const fallback =
        blocked > 0 ? "{{count}} target(s) need review" : "Target sync checked";
      options.bindings.showToast(
        options.bindings.t(key, { count: blocked, defaultValue: fallback }),
        blocked > 0 ? "warning" : "success",
      );
      return checks;
    } catch (error) {
      options.reportError(error);
      throw error;
    }
  };
}

function isMcpBlockedTargetSync(check: {
  safeToReapply: boolean;
  status: string;
}) {
  return (
    !check.safeToReapply &&
    check.status !== "synced" &&
    !check.status.startsWith("skipped-")
  );
}

function createTargetSync(options: McpTargetActionOptions) {
  return async (serverId: string) => {
    try {
      const result = await options.bindings.mcpStore.syncTargets(serverId, {
        disabledPlatformIds: options.bindings.disabledPlatformIds,
      });
      const blocked = result.blocked.length + result.failed.length;
      const key =
        blocked > 0
          ? "mcp.targetSync.completedWithReview"
          : "mcp.targetSync.completed";
      const values =
        blocked > 0
          ? {
              updated: result.updated.length,
              blocked,
              defaultValue:
                "{{updated}} target(s) synced, {{blocked}} need review",
            }
          : {
              count: result.updated.length,
              defaultValue: "{{count}} target(s) synced",
            };
      options.bindings.showToast(
        options.bindings.t(key, values),
        blocked > 0 ? "warning" : "success",
      );
      return result;
    } catch (error) {
      options.reportError(error);
      throw error;
    }
  };
}

function createEnvImport(options: McpTargetActionOptions) {
  return async (
    serverId: string,
    envFilePath: string,
    selectedKeys?: string[],
  ) => {
    try {
      const result = await options.bindings.mcpStore.importEnv(
        serverId,
        envFilePath,
        selectedKeys,
      );
      options.bindings.showToast(
        options.bindings.t("mcp.envImported", {
          count: result.importedKeys.length,
          defaultValue: "{{count}} env value(s) imported",
        }),
        "success",
      );
      return result;
    } catch (error) {
      options.reportError(error);
      throw error;
    }
  };
}

function createAgentDeploy(
  applyPresets: (
    presets: McpTargetPreset[],
    serverIds: string[],
  ) => Promise<void>,
  state: McpManagerState,
) {
  return async (serverIds: string[]) => {
    if (!state.agentDeployPreset) return;
    await applyPresets([state.agentDeployPreset], serverIds);
    state.setAgentDeployPreset(null);
  };
}

/**
 * 创建 MCP 真实协议握手探活处理器，并按探活结果反馈简洁提示。
 *
 * @param {McpTargetActionOptions} options 动作依赖集合
 * @returns {(serverId: string) => Promise<void>} 探活执行回调
 * @throws {Error} 捕获探活异常并上报 Toast
 */
function createHandshakeProbe(options: McpTargetActionOptions) {
  return async (serverId: string) => {
    try {
      const result = await options.bindings.mcpStore.probeHandshake(serverId);
      if (result.status === "healthy") {
        options.bindings.showToast(
          options.bindings.t("mcp.handshake.probeSuccessToast", {
            count: result.toolCount,
          }),
          "success",
        );
        return;
      }
      if (result.requiresOAuth) {
        options.bindings.showToast(
          options.bindings.t("mcp.handshake.requiresOAuth"),
          "warning",
        );
        return;
      }
      options.bindings.showToast(
        options.bindings.t("mcp.handshake.probeFailedToast"),
        "error",
      );
    } catch (error) {
      options.reportError(error);
    }
  };
}

function resolvePauseConflictTargetLabel(
  item: McpPauseAffectedTarget,
  presets?: McpTargetPreset[],
): string {
  const exactMatch = presets?.find(
    (preset) => preset.target === item.target && preset.path === item.path,
  );
  if (exactMatch?.label) {
    return exactMatch.label;
  }
  const targetMatch = presets?.find((preset) => preset.target === item.target);
  if (targetMatch?.label) {
    return targetMatch.label;
  }
  const platformName = getPlatformById(item.target)?.name;
  if (platformName) {
    return platformName;
  }
  return item.target;
}

function formatPauseConflictTargets(
  conflictTargets: McpPauseAffectedTarget[],
  presets?: McpTargetPreset[],
): string {
  return conflictTargets
    .map((item) => {
      const label = resolvePauseConflictTargetLabel(item, presets);
      return `• ${label} (${item.path})`;
    })
    .join("\n");
}

function showPauseOutcomeToast(
  result: McpSetPausedResult,
  requestedPaused: boolean,
  options: McpTargetActionOptions,
): void {
  const conflictCount = result.affectedTargets.filter(
    (target) => target.action === "conflict",
  ).length;
  const failedCount = result.affectedTargets.filter(
    (target) => target.action === "failed",
  ).length;
  const succeededCount = result.affectedTargets.filter(
    (target) =>
      target.action === "withdrawn" || target.action === "restored",
  ).length;
  const stayedUnchanged = result.paused !== requestedPaused;

  if (conflictCount > 0 && failedCount > 0) {
    if (stayedUnchanged) {
      options.bindings.showToast(
        options.bindings.t(
          requestedPaused
            ? "mcp.pause.pauseMixedNoSuccessToast"
            : "mcp.pause.resumeMixedNoSuccessToast",
          {
            kept: conflictCount,
            failed: failedCount,
          },
        ),
        "warning",
      );
      return;
    }
    options.bindings.showToast(
      options.bindings.t(
        requestedPaused
          ? "mcp.pause.pausedMixedOutcomeToast"
          : "mcp.pause.resumedMixedOutcomeToast",
        {
          succeeded: succeededCount,
          kept: conflictCount,
          failed: failedCount,
        },
      ),
      "warning",
    );
    return;
  }

  if (conflictCount > 0) {
    if (stayedUnchanged) {
      options.bindings.showToast(
        options.bindings.t(
          requestedPaused
            ? "mcp.pause.pauseAllConflictsKeptToast"
            : "mcp.pause.resumeAllConflictsKeptToast",
          {
            kept: conflictCount,
          },
        ),
        "warning",
      );
      return;
    }
    options.bindings.showToast(
      options.bindings.t(
        requestedPaused
          ? "mcp.pause.pausedWithKeptConflictsToast"
          : "mcp.pause.resumedWithKeptConflictsToast",
        {
          kept: conflictCount,
          succeeded: succeededCount,
        },
      ),
      "warning",
    );
    return;
  }

  if (failedCount > 0) {
    if (stayedUnchanged) {
      options.bindings.showToast(
        options.bindings.t(
          requestedPaused
            ? "mcp.pause.pauseAllFailedToast"
            : "mcp.pause.resumeAllFailedToast",
          {
            failed: failedCount,
          },
        ),
        "error",
      );
      return;
    }
    if (requestedPaused) {
      options.bindings.showToast(
        options.bindings.t("mcp.pause.pausedPartialFailureToast", {
          succeeded: succeededCount,
          failed: failedCount,
          retained: result.retainedBindingCount,
        }),
        "warning",
      );
      return;
    }
    options.bindings.showToast(
      options.bindings.t("mcp.pause.resumedPartialFailureToast", {
        succeeded: succeededCount,
        failed: failedCount,
      }),
      "warning",
    );
    return;
  }

  if (result.paused) {
    options.bindings.showToast(
      options.bindings.t("mcp.pause.pausedToast", {
        count: result.retainedBindingCount,
      }),
      "info",
    );
    return;
  }
  options.bindings.showToast(
    options.bindings.t("mcp.pause.resumedToast", {
      count: result.retainedBindingCount,
    }),
    "success",
  );
}

/**
 * 按 bindingId 合并冲突确认前后的两轮暂停/恢复结果：
 * 首轮已完成撤回且次轮因磁盘条目已移除而返回 skipped 的目标，
 * 保留为本次操作的 withdrawn 成果；不把原本就 skipped 的目标计为成功，
 * 也不对恢复场景已存在的 restored 项重复累加。
 *
 * @param {McpSetPausedResult} initialResult 首轮默认调用返回结果
 * @param {McpSetPausedResult} forcedResult 用户确认覆盖后次轮调用返回结果
 * @returns {McpSetPausedResult} 合并后的单次用户操作最终结果
 */
function mergePauseOverwriteResult(
  initialResult: McpSetPausedResult,
  forcedResult: McpSetPausedResult,
): McpSetPausedResult {
  const initialByBindingId = new Map<string, McpPauseAffectedTarget>(
    initialResult.affectedTargets.map((target) => [target.bindingId, target]),
  );
  return {
    ...forcedResult,
    affectedTargets: forcedResult.affectedTargets.map((target) => {
      if (target.action === "skipped") {
        const initialTarget = initialByBindingId.get(target.bindingId);
        if (initialTarget?.action === "withdrawn") {
          return initialTarget;
        }
      }
      return target;
    }),
  };
}

/**
 * 创建 MCP 全局暂停/恢复切换处理器：暂停时保留绑定与环境变量；
 * 命中外部同名配置冲突时弹出明确确认框，让用户选择保留外部配置或仅覆盖冲突目标。
 *
 * @param {McpTargetActionOptions} options 动作依赖集合
 * @returns {(serverId: string, paused: boolean) => Promise<void>} 切换回调
 * @throws {Error} 捕获切换异常并上报 Toast
 */
function createPauseToggle(options: McpTargetActionOptions) {
  return async (serverId: string, paused: boolean) => {
    try {
      let result = await options.bindings.mcpStore.setServerPaused(
        serverId,
        paused,
      );
      const conflictTargets = result.affectedTargets.filter(
        (target) => target.action === "conflict",
      );
      if (conflictTargets.length > 0) {
        const availablePresets = [
          ...(options.targets?.visibleTargetPresets ?? []),
          ...(options.bindings.mcpStore?.targetPresets ?? []),
        ];
        const targetLines = formatPauseConflictTargets(
          conflictTargets,
          availablePresets,
        );
        const shouldOverwrite = await requestConfirmation({
          title: options.bindings.t(
            paused
              ? "mcp.pause.pauseConflictTitle"
              : "mcp.pause.resumeConflictTitle",
          ),
          message: options.bindings.t(
            paused
              ? "mcp.pause.pauseConflictMessage"
              : "mcp.pause.resumeConflictMessage",
            {
              count: conflictTargets.length,
              targets: targetLines,
            },
          ),
          confirmText: options.bindings.t("mcp.pause.conflictOverwriteButton"),
          cancelText: options.bindings.t("mcp.pause.conflictKeepExternalButton"),
          variant: "destructive",
          size: "md",
          messageAlign: "left",
        });
        if (shouldOverwrite) {
          const forcedResult = await options.bindings.mcpStore.setServerPaused(
            serverId,
            paused,
            {
              forceBindingIds: conflictTargets.map((item) => item.bindingId),
            },
          );
          result = mergePauseOverwriteResult(result, forcedResult);
        }
      }
      await options.targets?.refreshVisibleTargetStatus?.();
      showPauseOutcomeToast(result, paused, options);
    } catch (error) {
      options.reportError(error);
    }
  };
}

export function useMcpTargetActions(options: McpTargetActionOptions) {
  const applyPresetsToServers = createApplyPresetsToServers(options);
  return {
    handleApplyPresets: createDetailPresetApply(
      applyPresetsToServers,
      options.reportError,
    ),
    handleBatchApplyPresets: createBatchPresetApply(
      applyPresetsToServers,
      options.state,
    ),
    handleQuickApplyPresets: applyPresetsToServers,
    handleRemovePreset: createPresetRemove(options),
    handleImportAgentMcp: createAgentMcpImport(options),
    handleOpenAgentConfig: createAgentConfigOpen(options),
    handleRemoveAgentMcp: createAgentRemovalRequest(options.state),
    confirmRemoveAgentMcp: createAgentRemovalConfirm(options),
    handleCheckServer: createServerHealthCheck(options),
    handleProbeHandshake: createHandshakeProbe(options),
    handleTogglePaused: createPauseToggle(options),
    handleCheckTargetSync: createTargetSyncCheck(options),
    handleSyncTargets: createTargetSync(options),
    handleImportEnv: createEnvImport(options),
    handleOpenAgentDeployDialog: (preset: McpTargetPreset) =>
      options.state.setAgentDeployPreset(preset),
    handleAgentDeployFromLibrary: createAgentDeploy(
      applyPresetsToServers,
      options.state,
    ),
  };
}
