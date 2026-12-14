import { ipcMain } from "electron";
import { registerMcpVersionIPC } from "./mcp-version.ipc";
import {
  resolveMcpAddress,
  type McpTargetPreset,
} from "@prompthub/core";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import { isMcpTargetKind } from "@prompthub/shared/types/mcp";
import {
  mergeMcpLibraryFromTransport,
  redactMcpLibraryForTransport,
  redactMcpServerConfig,
} from "@prompthub/shared/utils/mcp-config";
import { SkillInstaller } from "../services/skill-installer";
import {
  authorizeMcpMarketFetch,
  readRegisteredMcpMarketSources,
  replaceCustomMcpMarketSources,
} from "@prompthub/core/mcp-market-source-registry";
import type {
  McpApplyTarget,
  McpCreateFromSourceRequest,
  McpCreateFromSourceResult,
  McpLibraryFile,
  McpEnvImportResult,
  McpImportResult,
  McpInstallResolvedRequest,
  McpInstallResolvedResult,
  McpMarketTemplate,
  McpMarketFetchRequest,
  McpMarketSource,
  McpMarketUpdateResult,
  McpRemoveTargetNames,
  McpServerDraft,
  McpSetPausedOptions,
  McpSetPausedResult,
  McpTargetSyncOptions,
  McpTargetKind,
  McpTargetScope,
} from "@prompthub/shared/types/mcp";
import {
  createDesktopMcpLibraryService,
  getDesktopMcpTargetPresets,
} from "../services/desktop-mcp-library";
import { exportMcpStorageFiles, restoreMcpStorageFiles } from "../services/mcp-storage-file-snapshot";

const MCP_TARGET_SCOPES = new Set<McpTargetScope>([
  "global",
  "workspace",
  "custom",
]);

function normalizeMcpTargetPresetPayload(
  presets: unknown,
): McpTargetPreset[] | undefined {
  if (!Array.isArray(presets)) {
    return undefined;
  }

  return presets.flatMap((preset): McpTargetPreset[] => {
    if (!preset || typeof preset !== "object" || Array.isArray(preset)) {
      return [];
    }
    const record = preset as Record<string, unknown>;
    if (
      typeof record.id !== "string" ||
      !isMcpTargetKind(record.target) ||
      typeof record.scope !== "string" ||
      !MCP_TARGET_SCOPES.has(record.scope as McpTargetScope) ||
      typeof record.label !== "string" ||
      typeof record.path !== "string" ||
      record.path.trim().length === 0
    ) {
      return [];
    }

    return [
      {
        id: record.id,
        target: record.target,
        scope: record.scope as McpTargetScope,
        label: record.label,
        path: record.path,
        platformId:
          typeof record.platformId === "string" ? record.platformId : undefined,
      },
    ];
  });
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
  return items.length > 0 ? Array.from(new Set(items)) : undefined;
}

function normalizeMcpTargetSyncOptions(
  value: unknown,
): McpTargetSyncOptions | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  return {
    disabledPlatformIds: normalizeStringArray(record.disabledPlatformIds),
    includeDisabled: record.includeDisabled === true,
    recreateMissing: record.recreateMissing === true,
    forceConflicts: record.forceConflicts === true,
    targetBindingIds: normalizeStringArray(record.targetBindingIds),
  };
}

const MAX_PAUSE_FORCE_BINDING_IDS = 200;
const MAX_PAUSE_BINDING_ID_LENGTH = 1024;

function normalizeMcpSetPausedOptions(
  value: unknown,
  channel: string,
): McpSetPausedOptions | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${channel} requires options to be a plain object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`${channel} requires options to be a plain object`);
  }
  const record = value as Record<string, unknown>;
  if (record.forceBindingIds === undefined) {
    return {};
  }
  if (!Array.isArray(record.forceBindingIds)) {
    throw new Error(
      `${channel} requires options.forceBindingIds to be an array of non-empty strings`,
    );
  }
  if (record.forceBindingIds.length > MAX_PAUSE_FORCE_BINDING_IDS) {
    throw new Error(
      `${channel} options.forceBindingIds exceeds limit (${MAX_PAUSE_FORCE_BINDING_IDS})`,
    );
  }
  const normalizedIds: string[] = [];
  for (const item of record.forceBindingIds) {
    if (typeof item !== "string") {
      throw new Error(
        `${channel} options.forceBindingIds must contain only strings`,
      );
    }
    if (/[\0\r\n]/.test(item)) {
      throw new Error(
        `${channel} options.forceBindingIds contains an invalid binding id`,
      );
    }
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_PAUSE_BINDING_ID_LENGTH) {
      throw new Error(
        `${channel} options.forceBindingIds contains an invalid binding id`,
      );
    }
    normalizedIds.push(trimmed);
  }
  return {
    forceBindingIds: Array.from(new Set(normalizedIds)),
  };
}

function assertNonEmptyIdentifier(
  identifier: unknown,
  channel: string,
): string {
  if (typeof identifier !== "string" || identifier.trim().length === 0) {
    throw new Error(`${channel} requires a non-empty server identifier`);
  }
  return identifier.trim();
}

function redactMcpImportResult(result: McpImportResult): McpImportResult {
  return {
    ...result,
    imported: result.imported.map(redactMcpServerConfig),
  };
}

function redactMcpCreateFromSourceResult(
  result: McpCreateFromSourceResult,
): McpCreateFromSourceResult {
  return {
    ...result,
    imported: result.imported.map(redactMcpServerConfig),
  };
}

function redactMcpEnvImportResult(
  result: McpEnvImportResult,
): McpEnvImportResult {
  return { ...result, server: redactMcpServerConfig(result.server) };
}

function redactMcpMarketUpdateResult(
  result: McpMarketUpdateResult,
): McpMarketUpdateResult {
  return { ...result, server: redactMcpServerConfig(result.server) };
}

/**
 * 脱敏贴址即装返回结果中的 MCP 服务敏感凭据字段。
 *
 * @param {McpInstallResolvedResult} result 原始安装结果
 * @returns {McpInstallResolvedResult} 脱敏后的安装结果
 * @throws {Error} 本函数不主动抛出异常
 */
function redactMcpInstallResolvedResult(
  result: McpInstallResolvedResult,
): McpInstallResolvedResult {
  return { ...result, server: redactMcpServerConfig(result.server) };
}

/**
 * 脱敏暂停/恢复切换返回结果中的 MCP 服务敏感凭据字段。
 *
 * @param {McpSetPausedResult} result 原始暂停切换结果
 * @returns {McpSetPausedResult} 脱敏后的暂停切换结果
 * @throws {Error} 本函数不主动抛出异常
 */
function redactMcpSetPausedResult(
  result: McpSetPausedResult,
): McpSetPausedResult {
  return { ...result, server: redactMcpServerConfig(result.server) };
}

export function registerMcpIPC(
  service = createDesktopMcpLibraryService(),
): void {
  registerMcpVersionIPC(service);
  ipcMain.handle(IPC_CHANNELS.MCP_LIBRARY_GET, async () =>
    redactMcpLibraryForTransport(service.readForTransport()),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_LIBRARY_REPLACE,
    async (_event, library: McpLibraryFile) =>
      redactMcpLibraryForTransport(
        service.write(mergeMcpLibraryFromTransport(service.readForTransport(), library)),
      ),
  );
  ipcMain.handle(IPC_CHANNELS.MCP_LIBRARY_EXPORT_FILES, async () =>
    exportMcpStorageFiles(),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_LIBRARY_RESTORE_FILES,
    async (_event, files) => {
      restoreMcpStorageFiles(files);
    },
  );
  ipcMain.handle(IPC_CHANNELS.MCP_MARKET_LIST, async () =>
    service.getMarketTemplates(),
  );
  ipcMain.handle(IPC_CHANNELS.MCP_MARKET_SOURCES, async () =>
    readRegisteredMcpMarketSources(),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_MARKET_SOURCES_REPLACE,
    async (_event, sources: McpMarketSource[]) =>
      replaceCustomMcpMarketSources(Array.isArray(sources) ? sources : []),
  );
  ipcMain.handle(IPC_CHANNELS.MCP_TARGET_PRESETS, async () =>
    getDesktopMcpTargetPresets(),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_SERVER_CREATE,
    async (_event, draft: McpServerDraft) =>
      redactMcpServerConfig(service.createServer(draft)),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_SERVER_CREATE_FROM_SOURCE,
    async (_event, request: McpCreateFromSourceRequest) =>
      redactMcpCreateFromSourceResult(service.createFromSource(request)),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_SERVER_UPDATE,
    async (_event, id: string, draft: McpServerDraft) =>
      redactMcpServerConfig(service.updateServer(id, draft)),
  );
  ipcMain.handle(IPC_CHANNELS.MCP_SERVER_DELETE, async (_event, id: string) =>
    redactMcpLibraryForTransport(service.deleteServer(id)),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_TEMPLATE_INSTALL,
    async (_event, templateId: string) =>
      redactMcpServerConfig(service.installTemplate(templateId)),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_MARKET_INSTALL_TEMPLATE,
    async (_event, template: McpMarketTemplate) =>
      redactMcpServerConfig(service.installMarketTemplate(template)),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_MARKET_CHECK_UPDATE,
    async (_event, identifier: string, template: McpMarketTemplate) =>
      service.checkMarketTemplateUpdate(identifier, template),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_MARKET_APPLY_UPDATE,
    async (
      _event,
      identifier: string,
      template: McpMarketTemplate,
      force?: boolean,
    ) =>
      redactMcpMarketUpdateResult(
        service.updateFromMarketTemplate(identifier, template, force === true),
      ),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_FETCH_REMOTE_CONTENT,
    async (_event, request: McpMarketFetchRequest) => {
      if (
        !request ||
        typeof request !== "object" ||
        typeof request.sourceId !== "string" ||
        typeof request.url !== "string" ||
        request.url.trim().length === 0
      ) {
        throw new Error("mcp:fetchRemoteContent requires a non-empty url");
      }
      const authorized = authorizeMcpMarketFetch(request.sourceId, request.url);
      return await SkillInstaller.fetchRemoteContent(authorized.url, {
        allowPrivateNetwork: authorized.allowPrivateNetwork,
        allowInsecurePrivateNetworkHttp:
          authorized.allowInsecurePrivateNetworkHttp,
      });
    },
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_PREVIEW,
    async (_event, target: McpTargetKind, serverIds: string[]) =>
      service.preview(target, serverIds),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_APPLY,
    async (_event, target: McpApplyTarget) => service.apply(target),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_REMOVE,
    async (_event, target: McpApplyTarget) => service.removeFromTarget(target),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_REMOVE_NAMES,
    async (_event, target: McpRemoveTargetNames) =>
      service.removeNamesFromTarget(target),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_TARGET_STATUS,
    async (_event, presets?: McpTargetPreset[]) => {
      const normalizedPresets = normalizeMcpTargetPresetPayload(presets);
      let targetPresets = normalizedPresets;
      if (targetPresets === undefined) {
        targetPresets = getDesktopMcpTargetPresets();
      }
      return service.getTargetStatus(targetPresets);
    },
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_IMPORT_FILE,
    async (_event, filePath: string) =>
      redactMcpImportResult(service.importFromFile(filePath)),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_HEALTH_CHECK,
    async (_event, identifier: string) => service.checkServer(identifier),
  );
  ipcMain.handle(IPC_CHANNELS.MCP_HEALTH_CHECK_ALL, async () =>
    service.checkAllServers(),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_ENV_IMPORT,
    async (
      _event,
      identifier: string,
      envFilePath: string,
      selectedKeys?: string[],
    ) =>
      redactMcpEnvImportResult(
        service.importEnvForServer(identifier, envFilePath, selectedKeys),
      ),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_TARGET_SYNC_CHECK,
    async (_event, identifier: string, options?: McpTargetSyncOptions) =>
      service.checkServerTargetSync(
        assertNonEmptyIdentifier(
          identifier,
          IPC_CHANNELS.MCP_TARGET_SYNC_CHECK,
        ),
        normalizeMcpTargetSyncOptions(options),
      ),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_TARGET_SYNC_APPLY,
    async (_event, identifier: string, options?: McpTargetSyncOptions) =>
      service.syncServerToBoundTargets(
        assertNonEmptyIdentifier(
          identifier,
          IPC_CHANNELS.MCP_TARGET_SYNC_APPLY,
        ),
        normalizeMcpTargetSyncOptions(options),
      ),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_RESOLVE_ADDRESS,
    async (_event, input: string) => {
      if (typeof input !== "string" || input.trim().length === 0) {
        throw new Error(
          `${IPC_CHANNELS.MCP_RESOLVE_ADDRESS} requires a non-empty address input`,
        );
      }
      return resolveMcpAddress(input);
    },
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_INSTALL_RESOLVED,
    async (_event, request: McpInstallResolvedRequest) => {
      if (
        !request ||
        typeof request !== "object" ||
        Array.isArray(request) ||
        !request.draft ||
        typeof request.draft !== "object" ||
        Array.isArray(request.draft)
      ) {
        throw new Error(
          `${IPC_CHANNELS.MCP_INSTALL_RESOLVED} requires a request object with draft`,
        );
      }
      const installed = await service.installResolved(request);
      return redactMcpInstallResolvedResult(installed);
    },
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_PROBE_HANDSHAKE,
    async (_event, serverId: string) =>
      service.probeHandshake(
        assertNonEmptyIdentifier(serverId, IPC_CHANNELS.MCP_PROBE_HANDSHAKE),
      ),
  );
  ipcMain.handle(
    IPC_CHANNELS.MCP_SET_PAUSED,
    async (
      _event,
      serverId: string,
      paused: boolean,
      options?: McpSetPausedOptions,
    ) => {
      if (typeof paused !== "boolean") {
        throw new Error(
          `${IPC_CHANNELS.MCP_SET_PAUSED} requires paused to be a boolean`,
        );
      }
      const normalizedId = assertNonEmptyIdentifier(
        serverId,
        IPC_CHANNELS.MCP_SET_PAUSED,
      );
      const normalizedOptions = normalizeMcpSetPausedOptions(
        options,
        IPC_CHANNELS.MCP_SET_PAUSED,
      );
      const result =
        normalizedOptions !== undefined
          ? service.setServerPaused(normalizedId, paused, normalizedOptions)
          : service.setServerPaused(normalizedId, paused);
      return redactMcpSetPausedResult(result);
    },
  );
}
