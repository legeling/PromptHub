import { mergeMcpTargetObservations } from "@prompthub/shared/utils/mcp-target-observation";
import { create } from "zustand";
import { createResourceRequest } from "../services/resource-request";
import { persist } from "zustand/middleware";
import { loadDeployableAgentPlatformIds } from "../services/platform-visibility";
import {
  refreshCommunityShareRecordIfShared,
  refreshCommunityShareRecordsIfLoaded,
} from "../components/community-share/useCommunityShareState";
import type { McpTargetPreset } from "@prompthub/core";
import type {
  McpCreateFromSourceRequest,
  McpCreateFromSourceResult,
  McpEnvImportResult,
  McpHandshakeProbeResult,
  McpHealthCheckResult,
  McpApplyResult,
  McpApplyTarget,
  McpLibraryFile,
  McpMarketSource,
  McpMarketTemplate,
  McpMarketUpdateCheck,
  McpMarketUpdateResult,
  McpRemoveResult,
  McpRemoveTargetNames,
  McpServerConfig,
  McpServerDraft,
  McpSetPausedOptions,
  McpSetPausedResult,
  McpTargetKind,
  McpTargetSyncApplyResult,
  McpTargetSyncCheck,
  McpTargetSyncOptions,
  McpTargetStatusEntry,
} from "@prompthub/shared/types/mcp";
import {
  BUILTIN_MCP_MARKET_SOURCES,
  MCP_OFFICIAL_MARKET_SOURCE_ID,
} from "@prompthub/shared/constants/mcp-market";
import {
  loadMcpRemoteStore,
  type McpRemoteStoreResult,
} from "../services/mcp-remote-store";
import { loadCommunityMcpMarketPage } from "../services/mcp-community-store";
import {
  addCustomStoreSource as addCustomStoreSourceToList,
  removeCustomStoreSource as removeCustomStoreSourceFromList,
  toggleCustomStoreSource as toggleCustomStoreSourceInList,
  toMcpMarketSource,
  updateCustomStoreSource as updateCustomStoreSourceInList,
  type CustomStoreSource,
  type CustomStoreSourceType,
} from "../services/custom-store-source";

interface McpMarketEntry extends McpRemoteStoreResult {
  error?: string | null;
  loadedAt?: number;
  loading?: boolean;
  sourceId: string;
}

interface McpState {
  library: McpLibraryFile | null;
  marketTemplates: McpMarketTemplate[];
  marketSources: McpMarketSource[];
  customStoreSources: CustomStoreSource[];
  remoteMarketEntries: Record<string, McpMarketEntry>;
  loadingMarketSourceId: string | null;
  loadingMoreMarketSourceId: string | null;
  marketError: string | null;
  targetPresets: McpTargetPreset[];
  deployablePlatformIds: string[];
  targetStatus: McpTargetStatusEntry[];
  healthChecks: McpHealthCheckResult[];
  handshakeResults: Record<string, McpHandshakeProbeResult>;
  probingServerIds: Record<string, boolean>;
  pausingServerIds: Record<string, boolean>;
  targetSyncChecks: McpTargetSyncCheck[];
  lastTargetSyncResult: McpTargetSyncApplyResult | null;
  selectedServerId: string | null;
  selectedTab: "library" | "market" | "projects" | "targets";
  selectedMarketSourceId: string;
  selectedTargetId: string | null;
  filterTags: string[];
  searchQuery: string;
  marketSearchQuery: string;
  preview: string;
  pendingPluginChildDeployServerIds: string[];
  isLoading: boolean;
  error: string | null;
  hasLoadedTargetInventory: boolean;
  isLoadingTargetInventory: boolean;
  targetInventoryError: string | null;
  load: () => Promise<void>;
  refreshLibrary: (options?: {
    includeTargetInventory?: boolean;
    throwOnError?: boolean;
  }) => Promise<McpLibraryFile | null>;
  loadTargetInventory: (options?: { force?: boolean }) => Promise<void>;
  loadMarketSource: (sourceId?: string, force?: boolean) => Promise<void>;
  loadMoreMarketSource: (sourceId?: string) => Promise<void>;
  refreshTargetStatus: () => Promise<void>;
  selectServer: (id: string | null) => void;
  requestPluginChildMcpDeploy: (serverIds: string[]) => void;
  consumePluginChildMcpDeployRequest: () => string[];
  setSearchQuery: (query: string) => void;
  setMarketSearchQuery: (query: string) => void;
  setSelectedTab: (tab: McpState["selectedTab"]) => void;
  setSelectedMarketSourceId: (sourceId: string) => void;
  setSelectedTargetId: (id: string | null) => void;
  toggleFilterTag: (tag: string) => void;
  clearFilterTags: () => void;
  addCustomStoreSource: (
    name: string,
    url: string,
    type?: CustomStoreSourceType,
    options?: { branch?: string; directory?: string },
  ) => Promise<void>;
  updateCustomStoreSource: (payload: {
    branch?: string;
    directory?: string;
    id: string;
    name: string;
    type: CustomStoreSourceType;
    url: string;
  }) => Promise<void>;
  removeCustomStoreSource: (id: string) => Promise<void>;
  toggleCustomStoreSource: (id: string) => Promise<void>;
  createServer: (draft: McpServerDraft) => Promise<McpServerConfig>;
  createFromSource: (
    request: McpCreateFromSourceRequest,
  ) => Promise<McpCreateFromSourceResult>;
  updateServer: (id: string, draft: McpServerDraft) => Promise<McpServerConfig>;
  deleteServer: (id: string) => Promise<void>;
  installTemplate: (
    templateOrId: McpMarketTemplate | string,
  ) => Promise<McpServerConfig>;
  checkMarketUpdate: (
    identifier: string,
    template: McpMarketTemplate,
  ) => Promise<McpMarketUpdateCheck>;
  applyMarketUpdate: (
    identifier: string,
    template: McpMarketTemplate,
    force?: boolean,
  ) => Promise<McpMarketUpdateResult>;
  importFile: (filePath: string) => Promise<void>;
  importEnv: (
    identifier: string,
    envFilePath: string,
    selectedKeys?: string[],
  ) => Promise<McpEnvImportResult>;
  checkServer: (identifier: string) => Promise<McpHealthCheckResult>;
  checkAllServers: () => Promise<McpHealthCheckResult[]>;
  probeHandshake: (serverId: string) => Promise<McpHandshakeProbeResult>;
  recordHandshakeResult: (result: McpHandshakeProbeResult) => void;
  setServerPaused: (
    serverId: string,
    paused: boolean,
    options?: McpSetPausedOptions,
  ) => Promise<McpSetPausedResult>;
  checkTargetSync: (
    identifier: string,
    options?: McpTargetSyncOptions,
  ) => Promise<McpTargetSyncCheck[]>;
  syncTargets: (
    identifier: string,
    options?: McpTargetSyncOptions,
  ) => Promise<McpTargetSyncApplyResult>;
  refreshPreview: (
    target: McpTargetKind,
    serverIds: string[],
  ) => Promise<string>;
  applyTarget: (target: McpApplyTarget) => Promise<McpApplyResult>;
  removeTarget: (target: McpApplyTarget) => Promise<McpRemoveResult>;
  removeTargetNames: (target: McpRemoveTargetNames) => Promise<McpRemoveResult>;
}

const DEFAULT_MCP_MARKET_SOURCE_ID = MCP_OFFICIAL_MARKET_SOURCE_ID;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getMarketEntryKey(sourceId: string, query: string): string {
  return `${sourceId}:${query.trim().toLowerCase()}`;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function dedupeMcpMarketTemplates(
  templates: McpMarketTemplate[],
): McpMarketTemplate[] {
  const byId = new Map<string, McpMarketTemplate>();
  for (const template of templates) {
    byId.set(template.id || template.name, template);
  }
  return Array.from(byId.values());
}

function resolveMarketEntryTotalCount(
  previousCount: number | undefined,
  previousCountIsLowerBound: boolean | undefined,
  result: McpRemoteStoreResult,
  loadedCount: number,
): number | undefined {
  if (
    typeof result.pageCount === "number" &&
    (result.totalCountIsLowerBound || previousCountIsLowerBound)
  ) {
    return (previousCount ?? 0) + (result.pageCount ?? result.totalCount ?? 0);
  }

  const candidateCount = Math.max(
    previousCount ?? 0,
    result.totalCount ?? 0,
    loadedCount,
  );
  return candidateCount > 0 ? candidateCount : undefined;
}

function resolveMarketEntryTotalCountIsLowerBound(
  result: McpRemoteStoreResult,
): boolean {
  return Boolean(result.totalCountIsLowerBound && result.nextCursor);
}

function normalizeRemoteMarketEntries(
  value: unknown,
): Record<string, McpMarketEntry> {
  if (!isObjectRecord(value)) {
    return {};
  }

  const entries: Record<string, McpMarketEntry> = {};
  for (const [key, rawEntry] of Object.entries(value)) {
    if (!isObjectRecord(rawEntry) || !Array.isArray(rawEntry.templates)) {
      continue;
    }
    if (rawEntry.templates.length === 0) {
      continue;
    }

    const sourceId =
      typeof rawEntry.sourceId === "string"
        ? rawEntry.sourceId
        : key.split(":")[0];
    if (!sourceId) {
      continue;
    }

    entries[key] = {
      ...(rawEntry as Partial<McpMarketEntry>),
      sourceId,
      templates: rawEntry.templates as McpMarketTemplate[],
      loadedAt: typeof rawEntry.loadedAt === "number" ? rawEntry.loadedAt : 0,
      error: null,
      loading: false,
    };
  }

  return entries;
}

function resolveMarketSourceId(
  selectedSourceId: string,
  sources: McpMarketSource[],
): string {
  if (sources.some((source) => source.id === selectedSourceId)) {
    return selectedSourceId;
  }
  return sources[0]?.id ?? DEFAULT_MCP_MARKET_SOURCE_ID;
}

async function loadMcpWorkspaceSnapshot(library: McpLibraryFile): Promise<{
  library: McpLibraryFile;
  marketTemplates: McpMarketTemplate[];
  marketSources: McpMarketSource[];
}> {
  const [marketTemplates, marketSources] = await Promise.all([
    window.api.mcp.listMarket(),
    window.api.mcp.listMarketSources(),
  ]);
  return {
    library,
    marketTemplates,
    marketSources,
  };
}

let mcpTargetInventoryInFlight: Promise<void> | null = null;
let mcpLibraryRefreshSeq = 0;
const loadMcpResources = createResourceRequest();
const handshakeRequestSeqByServerId = new Map<string, number>();

/**
 * 解析库刷新后的当前选中服务 ID，优先保留仍然存在的旧选中项。
 *
 * @param {string | null} currentSelectedId 刷新前选中的服务 ID
 * @param {McpLibraryFile} library 最新的服务端 MCP 库快照
 * @returns {string | null} 刷新后应保持选中的服务 ID
 * @throws {never} 纯函数不抛出异常
 */
function resolveSelectedServerIdAfterLibraryRefresh(
  currentSelectedId: string | null,
  library: McpLibraryFile,
): string | null {
  if (
    currentSelectedId !== null &&
    library.servers.some((server) => server.id === currentSelectedId)
  ) {
    return currentSelectedId;
  }
  const firstServer = library.servers[0];
  if (firstServer) {
    return firstServer.id;
  }
  return null;
}

/**
 * 归一化异常对象，确保向调用方重新抛出标准 Error 实例。
 *
 * @param {unknown} error 捕获到的原始异常
 * @param {string} message 提取后的错误文本
 * @returns {Error} 标准 Error 实例
 * @throws {never} 纯函数不抛出异常
 */
function toNormalizedError(error: unknown, message: string): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(message);
}

function toRegisteredMcpMarketSources(
  sources: CustomStoreSource[],
): McpMarketSource[] {
  return sources.flatMap((source) => {
    const marketSource = toMcpMarketSource(source);
    return marketSource ? [marketSource] : [];
  });
}

function reconcileMcpMarketSourceMigration(
  registeredSources: McpMarketSource[],
  rendererSources: CustomStoreSource[],
): {
  customSources: CustomStoreSource[];
  sourcesToRegister: McpMarketSource[];
} {
  const builtinIds = new Set(
    BUILTIN_MCP_MARKET_SOURCES.map((source) => source.id),
  );
  const rendererIds = new Set(rendererSources.map((source) => source.id));
  const registeredCustomSources = registeredSources.filter(
    (source) => !builtinIds.has(source.id),
  );
  const recoveredSources = registeredCustomSources
    .filter((source) => !rendererIds.has(source.id))
    .map(
      (source, index): CustomStoreSource => ({
        id: source.id,
        name: source.label,
        type: "marketplace-json",
        url: source.url,
        enabled: true,
        order: rendererSources.length + index,
        createdAt: 0,
      }),
    );
  const customSources = [...rendererSources, ...recoveredSources];
  return {
    customSources,
    sourcesToRegister: toRegisteredMcpMarketSources(customSources),
  };
}

async function persistMcpMarketSources(
  sources: CustomStoreSource[],
): Promise<McpMarketSource[]> {
  return window.api.mcp.replaceMarketSources(
    toRegisteredMcpMarketSources(sources),
  );
}

function pruneRemoteMarketEntriesForSources(
  entries: Record<string, McpMarketEntry>,
  sources: McpMarketSource[],
): Record<string, McpMarketEntry> {
  const sourceIds = new Set(sources.map((source) => source.id));
  return Object.fromEntries(
    Object.entries(entries).filter(([key, entry]) => {
      const sourceId = entry.sourceId || key.split(":")[0];
      return sourceIds.has(sourceId);
    }),
  );
}

export const useMcpStore = create<McpState>()(
  persist(
    (set, get) => ({
      library: null,
      marketTemplates: [],
      marketSources: [],
      customStoreSources: [],
      remoteMarketEntries: {},
      loadingMarketSourceId: null,
      loadingMoreMarketSourceId: null,
      marketError: null,
      targetPresets: [],
      deployablePlatformIds: [],
      targetStatus: [],
      healthChecks: [],
      handshakeResults: {},
      probingServerIds: {},
      pausingServerIds: {},
      targetSyncChecks: [],
      lastTargetSyncResult: null,
      selectedServerId: null,
      selectedTab: "library",
      selectedMarketSourceId: DEFAULT_MCP_MARKET_SOURCE_ID,
      selectedTargetId: null,
      filterTags: [],
      searchQuery: "",
      marketSearchQuery: "",
      preview: "",
      pendingPluginChildDeployServerIds: [],
      isLoading: false,
      error: null,
      hasLoadedTargetInventory: false,
      isLoadingTargetInventory: false,
      targetInventoryError: null,

      loadTargetInventory: (options) => {
        if (mcpTargetInventoryInFlight) {
          return mcpTargetInventoryInFlight;
        }
        const current = get();
        if (
          !options?.force &&
          (current.hasLoadedTargetInventory ||
            current.isLoadingTargetInventory ||
            current.targetInventoryError)
        ) {
          return Promise.resolve();
        }

        set({
          isLoadingTargetInventory: true,
          targetInventoryError: null,
        });
        const request = (async (): Promise<void> => {
          try {
            const [targetPresets, targetStatus, deployablePlatformIds] =
              await Promise.all([
                window.api.mcp.getTargetPresets(),
                window.api.mcp.getTargetStatus(),
                loadDeployableAgentPlatformIds(),
              ]);
            set({
              targetPresets,
              targetStatus: mergeMcpTargetObservations(
                get().targetStatus,
                targetStatus,
              ),
              deployablePlatformIds,
              hasLoadedTargetInventory: true,
              isLoadingTargetInventory: false,
              targetInventoryError:
                targetStatus.find((entry) => entry.error)?.error ?? null,
            });
          } catch (error) {
            const message = getErrorMessage(error);
            set({
              isLoadingTargetInventory: false,
              targetInventoryError: message,
            });
            throw error instanceof Error ? error : new Error(message);
          } finally {
            mcpTargetInventoryInFlight = null;
          }
        })();
        mcpTargetInventoryInFlight = request;
        return request;
      },

      load: () =>
        loadMcpResources(async () => {
          const refreshSeq = ++mcpLibraryRefreshSeq;
          set({ isLoading: true, error: null });
          const inventory = get()
            .loadTargetInventory({ force: true })
            .catch(() => {
              // loadTargetInventory retains the last result and exposes targetInventoryError.
            });
          try {
            const library = await window.api.mcp.getLibrary();
            if (refreshSeq === mcpLibraryRefreshSeq) {
              set({ library, isLoading: false });
            } else {
              set({ isLoading: false });
            }
            const snapshot = await loadMcpWorkspaceSnapshot(library);
            const migration = reconcileMcpMarketSourceMigration(
              snapshot.marketSources,
              get().customStoreSources,
            );
            const marketSources = await window.api.mcp.replaceMarketSources(
              migration.sourcesToRegister,
            );
            const selectedMarketSourceId = resolveMarketSourceId(
              get().selectedMarketSourceId,
              marketSources,
            );
            const currentState = get();
            const isCurrentLibraryRefresh =
              refreshSeq === mcpLibraryRefreshSeq;
            let latestLibrary = snapshot.library;
            if (!isCurrentLibraryRefresh && currentState.library !== null) {
              latestLibrary = currentState.library;
            }
            let nextSelectedServerId = currentState.selectedServerId;
            if (isCurrentLibraryRefresh && nextSelectedServerId === null) {
              nextSelectedServerId = latestLibrary.servers[0]?.id ?? null;
            }
            set({
              ...snapshot,
              library: latestLibrary,
              customStoreSources: migration.customSources,
              marketSources,
              marketError: null,
              remoteMarketEntries: pruneRemoteMarketEntriesForSources(
                currentState.remoteMarketEntries,
                marketSources,
              ),
              selectedMarketSourceId,
              selectedTargetId:
                currentState.selectedTargetId ??
                currentState.targetPresets[0]?.id ??
                null,
              selectedServerId: nextSelectedServerId,
              isLoading: false,
            });
          } catch (error) {
            if (refreshSeq === mcpLibraryRefreshSeq) {
              set({ error: getErrorMessage(error), isLoading: false });
            } else {
              set({ isLoading: false });
            }
          }
          await inventory;
        }),

      refreshLibrary: async (options) => {
        const refreshSeq = ++mcpLibraryRefreshSeq;
        const shouldRefreshTargets = options?.includeTargetInventory === true;
        const shouldThrowOnError = options?.throwOnError === true;
        let inventoryPromise: Promise<void> | null = null;
        if (shouldRefreshTargets) {
          inventoryPromise = get()
            .loadTargetInventory({ force: true })
            .catch(() => {
              // loadTargetInventory 保留上次目标快照并写入 targetInventoryError。
            });
        }

        try {
          // 仅向主进程拉取本地 MCP 库（含服务端确认与凭据脱敏），不触碰市场目录与来源注册。
          const library = await window.api.mcp.getLibrary();
          if (refreshSeq === mcpLibraryRefreshSeq) {
            const currentState = get();
            const nextSelectedServerId =
              resolveSelectedServerIdAfterLibraryRefresh(
                currentState.selectedServerId,
                library,
              );
            const nextSelectedTargetId =
              currentState.selectedTargetId ??
              currentState.targetPresets[0]?.id ??
              null;
            set({
              library,
              error: null,
              selectedServerId: nextSelectedServerId,
              selectedTargetId: nextSelectedTargetId,
            });
          }
          if (inventoryPromise !== null) {
            await inventoryPromise;
          }
          if (shouldRefreshTargets) {
            refreshCommunityShareRecordsIfLoaded();
          }
          return library;
        } catch (error) {
          const message = getErrorMessage(error);
          if (refreshSeq === mcpLibraryRefreshSeq) {
            set({ error: message });
          }
          if (inventoryPromise !== null) {
            await inventoryPromise;
          }
          if (shouldThrowOnError) {
            throw toNormalizedError(error, message);
          }
          return null;
        }
      },

      refreshTargetStatus: async () => {
        set({
          isLoadingTargetInventory: true,
          targetInventoryError: null,
        });
        try {
          const currentPresets = get().targetPresets;
          let targetStatus: McpTargetStatusEntry[];
          if (currentPresets.length > 0) {
            targetStatus = await window.api.mcp.getTargetStatus(currentPresets);
          } else {
            targetStatus = await window.api.mcp.getTargetStatus();
          }
          set({
            targetStatus: mergeMcpTargetObservations(
              get().targetStatus,
              targetStatus,
            ),
            hasLoadedTargetInventory: true,
            isLoadingTargetInventory: false,
            targetInventoryError:
              targetStatus.find((entry) => entry.error)?.error ?? null,
          });
        } catch (error) {
          const message = getErrorMessage(error);
          set({
            isLoadingTargetInventory: false,
            targetInventoryError: message,
          });
          throw error instanceof Error ? error : new Error(message);
        }
      },

      selectServer: (id) => set({ selectedServerId: id }),
      requestPluginChildMcpDeploy: (serverIds) => {
        const normalizedIds = Array.from(
          new Set(serverIds.filter((id) => id.trim().length > 0)),
        );
        set({ pendingPluginChildDeployServerIds: normalizedIds });
      },
      consumePluginChildMcpDeployRequest: () => {
        const pendingIds = get().pendingPluginChildDeployServerIds;
        set({ pendingPluginChildDeployServerIds: [] });
        return pendingIds;
      },
      setSearchQuery: (query) => set({ searchQuery: query }),
      setMarketSearchQuery: (query) => set({ marketSearchQuery: query }),
      setSelectedTab: (tab) => set({ selectedTab: tab }),
      setSelectedMarketSourceId: (sourceId) =>
        set({ selectedMarketSourceId: sourceId }),
      setSelectedTargetId: (id) => set({ selectedTargetId: id }),
      toggleFilterTag: (tag) =>
        set((state) => ({
          filterTags: state.filterTags.includes(tag)
            ? state.filterTags.filter((item) => item !== tag)
            : [...state.filterTags, tag],
        })),
      clearFilterTags: () => set({ filterTags: [] }),

      addCustomStoreSource: async (
        name,
        url,
        type = "marketplace-json",
        options,
      ) => {
        const result = addCustomStoreSourceToList(
          get().customStoreSources,
          {
            name,
            url,
            type,
            branch: options?.branch,
            directory: options?.directory,
          },
          { allowInsecureHttp: true },
        );
        if (!result) return;
        const marketSources = await persistMcpMarketSources(result.sources);
        set({
          customStoreSources: result.sources,
          marketSources,
          selectedMarketSourceId: result.source.id,
          selectedTab: "market",
        });
      },

      updateCustomStoreSource: async (payload) => {
        const state = get();
        const nextSources = updateCustomStoreSourceInList(
          state.customStoreSources,
          payload,
          { allowInsecureHttp: true },
        );
        const marketSources = await persistMcpMarketSources(nextSources);
        const remoteMarketEntries = Object.fromEntries(
          Object.entries(state.remoteMarketEntries).filter(
            ([key]) => !key.startsWith(`${payload.id}:`),
          ),
        );
        set({
          customStoreSources: nextSources,
          marketSources,
          remoteMarketEntries,
        });
      },

      removeCustomStoreSource: async (id) => {
        const state = get();
        const next = removeCustomStoreSourceFromList(
          {
            customStoreSources: state.customStoreSources,
            selectedStoreSourceId: state.selectedMarketSourceId,
          },
          id,
          DEFAULT_MCP_MARKET_SOURCE_ID,
        );
        const marketSources = await persistMcpMarketSources(
          next.customStoreSources,
        );
        const remoteMarketEntries = Object.fromEntries(
          Object.entries(state.remoteMarketEntries).filter(
            ([key]) => !key.startsWith(`${id}:`),
          ),
        );
        set({
          customStoreSources: next.customStoreSources,
          marketSources,
          remoteMarketEntries,
          selectedMarketSourceId: next.selectedStoreSourceId,
        });
      },

      toggleCustomStoreSource: async (id) => {
        const state = get();
        const nextSources = toggleCustomStoreSourceInList(
          state.customStoreSources,
          id,
        );
        const marketSources = await persistMcpMarketSources(nextSources);
        set({
          customStoreSources: nextSources,
          marketSources,
          selectedMarketSourceId:
            state.selectedMarketSourceId === id
              ? DEFAULT_MCP_MARKET_SOURCE_ID
              : state.selectedMarketSourceId,
        });
      },

      createServer: async (draft) => {
        const server = await window.api.mcp.createServer(draft);
        await get().refreshLibrary();
        set({ selectedServerId: server.id, selectedTab: "library" });
        return server;
      },

      createFromSource: async (request) => {
        const result = await window.api.mcp.createFromSource(request);
        await get().refreshLibrary();
        set({
          selectedServerId: result.imported[0]?.id ?? get().selectedServerId,
          selectedTab: "library",
        });
        return result;
      },

      updateServer: async (id, draft) => {
        const server = await window.api.mcp.updateServer(id, draft);
        await get().refreshLibrary();
        set({ selectedServerId: server.id });
        refreshCommunityShareRecordIfShared("mcp", server.id);
        return server;
      },

      deleteServer: async (id) => {
        // 删除前先递增库代际，阻断删除前发起的在途 refreshLibrary/load 迟到覆盖。
        mcpLibraryRefreshSeq += 1;
        const library = await window.api.mcp.deleteServer(id);
        mcpLibraryRefreshSeq += 1;
        set({
          library,
          selectedServerId: library.servers[0]?.id ?? null,
          preview: "",
        });
      },

      loadMarketSource: async (sourceId, force = false) => {
        const state = get();
        const selectedSourceId = sourceId ?? state.selectedMarketSourceId;
        const source = state.marketSources.find(
          (item) => item.id === selectedSourceId,
        );
        if (!source) {
          return;
        }

        const query = state.marketSearchQuery.trim();
        const entryKey = getMarketEntryKey(source.id, query);
        const existing = state.remoteMarketEntries[entryKey];

        if (source.id === MCP_OFFICIAL_MARKET_SOURCE_ID) {
          if (!force && existing?.loadedAt) {
            return;
          }
          set((current) => ({
            loadingMarketSourceId: source.id,
            marketError: null,
            remoteMarketEntries: {
              ...current.remoteMarketEntries,
              [entryKey]: {
                ...(current.remoteMarketEntries[entryKey] ?? {
                  sourceId: source.id,
                  templates: [],
                }),
                loading: true,
                error: null,
                query,
              },
            },
          }));
          const result = await loadCommunityMcpMarketPage({
            query,
            page: 1,
          });
          const latest = get();
          if (
            latest.selectedMarketSourceId !== source.id ||
            latest.marketSearchQuery.trim() !== query
          ) {
            return;
          }
          set((current) => ({
            loadingMarketSourceId: null,
            marketError: null,
            remoteMarketEntries: {
              ...current.remoteMarketEntries,
              [entryKey]: {
                templates: result.templates,
                nextCursor: result.nextCursor,
                totalCount: result.totalCount,
                totalCountIsLowerBound: result.totalCountIsLowerBound,
                query: result.query,
                sourceId: source.id,
                error: null,
                loadedAt: Date.now(),
                loading: false,
              },
            },
          }));
          return;
        }

        if (typeof window.api.mcp.fetchRemoteContent !== "function") {
          return;
        }
        if (!force && existing?.loadedAt && existing.templates.length > 0) {
          return;
        }

        set((current) => ({
          loadingMarketSourceId: source.id,
          marketError: null,
          remoteMarketEntries: {
            ...current.remoteMarketEntries,
            [entryKey]: {
              ...(current.remoteMarketEntries[entryKey] ?? {
                sourceId: source.id,
                templates: [],
              }),
              loading: true,
              error: null,
              query,
            },
          },
        }));

        try {
          const result = await loadMcpRemoteStore({
            source,
            query,
            fetchRemoteContent: (url) =>
              window.api.mcp.fetchRemoteContent(source.id, url),
          });
          const latest = get();
          if (
            latest.selectedMarketSourceId !== source.id ||
            latest.marketSearchQuery.trim() !== query
          ) {
            return;
          }
          set((current) => ({
            loadingMarketSourceId: null,
            remoteMarketEntries: {
              ...current.remoteMarketEntries,
              [entryKey]: {
                ...result,
                sourceId: source.id,
                error: null,
                loadedAt: Date.now(),
                loading: false,
              },
            },
          }));
        } catch (error) {
          const message = getErrorMessage(error);
          set((current) => ({
            loadingMarketSourceId: null,
            marketError: message,
            remoteMarketEntries: {
              ...current.remoteMarketEntries,
              [entryKey]: {
                ...(current.remoteMarketEntries[entryKey] ?? {
                  sourceId: source.id,
                  templates: [],
                }),
                error: message,
                loading: false,
                query,
              },
            },
          }));
        }
      },

      loadMoreMarketSource: async (sourceId) => {
        const state = get();
        const selectedSourceId = sourceId ?? state.selectedMarketSourceId;
        const source = state.marketSources.find(
          (item) => item.id === selectedSourceId,
        );
        if (!source) {
          return;
        }

        const query = state.marketSearchQuery.trim();
        const entryKey = getMarketEntryKey(source.id, query);
        const existing = state.remoteMarketEntries[entryKey];
        const cursor = existing?.nextCursor;
        if (
          !cursor ||
          existing.loading ||
          state.loadingMarketSourceId === source.id ||
          state.loadingMoreMarketSourceId === source.id
        ) {
          return;
        }

        if (source.id === MCP_OFFICIAL_MARKET_SOURCE_ID) {
          const nextPage = Number.parseInt(cursor, 10);
          if (!Number.isFinite(nextPage) || nextPage < 2) {
            return;
          }
          set({ loadingMoreMarketSourceId: source.id, marketError: null });
          try {
            const result = await loadCommunityMcpMarketPage({
              query,
              page: nextPage,
            });
            const latest = get();
            if (
              latest.selectedMarketSourceId !== source.id ||
              latest.marketSearchQuery.trim() !== query
            ) {
              return;
            }
            set((current) => {
              const currentEntry =
                current.remoteMarketEntries[entryKey] ?? existing;
              const nextTemplates = dedupeMcpMarketTemplates([
                ...(currentEntry?.templates ?? []),
                ...result.templates,
              ]);
              return {
                remoteMarketEntries: {
                  ...current.remoteMarketEntries,
                  [entryKey]: {
                    ...(currentEntry ?? { sourceId: source.id, templates: [] }),
                    templates: nextTemplates,
                    nextCursor: result.nextCursor,
                    totalCount: result.totalCount,
                    totalCountIsLowerBound: false,
                    query,
                    sourceId: source.id,
                    error: null,
                    loadedAt: Date.now(),
                    loading: false,
                  },
                },
              };
            });
          } finally {
            set({ loadingMoreMarketSourceId: null });
          }
          return;
        }

        if (typeof window.api.mcp.fetchRemoteContent !== "function") {
          return;
        }

        set({ loadingMoreMarketSourceId: source.id, marketError: null });
        try {
          const result = await loadMcpRemoteStore({
            source,
            query,
            cursor,
            fetchRemoteContent: (url) =>
              window.api.mcp.fetchRemoteContent(source.id, url),
          });
          const latest = get();
          if (
            latest.selectedMarketSourceId !== source.id ||
            latest.marketSearchQuery.trim() !== query
          ) {
            return;
          }
          set((current) => {
            const currentEntry =
              current.remoteMarketEntries[entryKey] ?? existing;
            const nextTemplates = dedupeMcpMarketTemplates([
              ...(currentEntry?.templates ?? []),
              ...result.templates,
            ]);
            return {
              remoteMarketEntries: {
                ...current.remoteMarketEntries,
                [entryKey]: {
                  ...(currentEntry ?? { sourceId: source.id, templates: [] }),
                  templates: nextTemplates,
                  nextCursor: result.nextCursor ?? null,
                  totalCount: resolveMarketEntryTotalCount(
                    currentEntry?.totalCount,
                    currentEntry?.totalCountIsLowerBound,
                    result,
                    nextTemplates.length,
                  ),
                  totalCountIsLowerBound:
                    resolveMarketEntryTotalCountIsLowerBound(result),
                  query,
                  sourceId: source.id,
                  error: null,
                  loadedAt: Date.now(),
                  loading: false,
                },
              },
            };
          });
        } catch (error) {
          const message = getErrorMessage(error);
          set((current) => ({
            marketError: message,
            remoteMarketEntries: {
              ...current.remoteMarketEntries,
              [entryKey]: {
                ...(current.remoteMarketEntries[entryKey] ??
                  existing ?? {
                    sourceId: source.id,
                    templates: [],
                  }),
                error: message,
                query,
                loading: false,
              },
            },
          }));
        } finally {
          set((current) => ({
            loadingMoreMarketSourceId:
              current.loadingMoreMarketSourceId === source.id
                ? null
                : current.loadingMoreMarketSourceId,
          }));
        }
      },

      installTemplate: async (templateOrId) => {
        let server: McpServerConfig;
        if (typeof templateOrId === "string") {
          server = await window.api.mcp.installTemplate(templateOrId);
        } else {
          server = await window.api.mcp.installMarketTemplate(templateOrId);
        }
        await get().refreshLibrary();
        set({ selectedServerId: server.id, selectedTab: "library" });
        return server;
      },

      checkMarketUpdate: (identifier, template) =>
        window.api.mcp.checkMarketUpdate(identifier, template),

      applyMarketUpdate: async (identifier, template, force) => {
        const result = await window.api.mcp.applyMarketUpdate(
          identifier,
          template,
          force,
        );
        await get().refreshLibrary();
        set({ selectedServerId: result.server.id });
        return result;
      },

      importFile: async (filePath) => {
        const result = await window.api.mcp.importFile(filePath);
        await get().refreshLibrary();
        set({
          selectedServerId: result.imported[0]?.id ?? get().selectedServerId,
          selectedTab: "library",
        });
      },

      importEnv: async (identifier, envFilePath, selectedKeys) => {
        const result = await window.api.mcp.importEnv(
          identifier,
          envFilePath,
          selectedKeys,
        );
        await get().refreshLibrary();
        set({ selectedServerId: result.server.id, selectedTab: "library" });
        return result;
      },

      checkServer: async (identifier) => {
        const result = await window.api.mcp.checkServer(identifier);
        set({
          healthChecks: [
            result,
            ...get().healthChecks.filter(
              (item) => item.serverId !== result.serverId,
            ),
          ],
        });
        return result;
      },

      checkAllServers: async () => {
        const healthChecks = await window.api.mcp.checkAllServers();
        set({ healthChecks });
        return healthChecks;
      },

      recordHandshakeResult: (result) => {
        set((state) => ({
          handshakeResults: {
            ...state.handshakeResults,
            [result.serverId]: result,
          },
        }));
      },

      probeHandshake: async (serverId) => {
        const nextSeq = (handshakeRequestSeqByServerId.get(serverId) ?? 0) + 1;
        handshakeRequestSeqByServerId.set(serverId, nextSeq);
        set((state) => ({
          probingServerIds: {
            ...state.probingServerIds,
            [serverId]: true,
          },
        }));
        try {
          const result = await window.api.mcp.probeHandshake(serverId);
          if (handshakeRequestSeqByServerId.get(serverId) === nextSeq) {
            set((state) => ({
              handshakeResults: {
                ...state.handshakeResults,
                [serverId]: result,
              },
              probingServerIds: {
                ...state.probingServerIds,
                [serverId]: false,
              },
            }));
          }
          return result;
        } catch (error) {
          if (handshakeRequestSeqByServerId.get(serverId) === nextSeq) {
            const existingServer = get().library?.servers.find(
              (item) => item.id === serverId,
            );
            // IPC 异常不把原始 error.message 暴露到徽章或 tooltip，由前端展示统一脱敏兜底文案。
            set((state) => ({
              handshakeResults: {
                ...state.handshakeResults,
                [serverId]: {
                  serverId,
                  serverName: existingServer?.name ?? serverId,
                  status: "failed",
                  tools: [],
                  toolCount: 0,
                  durationMs: 0,
                  checkedAt: new Date().toISOString(),
                  requiresOAuth: false,
                  errorReason: undefined,
                },
              },
              probingServerIds: {
                ...state.probingServerIds,
                [serverId]: false,
              },
            }));
          }
          throw error;
        }
      },

      setServerPaused: async (serverId, paused, options) => {
        if (get().pausingServerIds[serverId]) {
          throw new Error("Pause state update is already in progress");
        }
        set((state) => ({
          pausingServerIds: {
            ...state.pausingServerIds,
            [serverId]: true,
          },
        }));
        try {
          mcpLibraryRefreshSeq += 1;
          const result =
            options !== undefined
              ? await window.api.mcp.setPaused(serverId, paused, options)
              : await window.api.mcp.setPaused(serverId, paused);
          mcpLibraryRefreshSeq += 1;
          set((state) => {
            if (!state.library) {
              return {};
            }
            const nextServers = state.library.servers.map((server) => {
              if (server.id === serverId) {
                return result.server;
              }
              return server;
            });
            return {
              library: {
                ...state.library,
                servers: nextServers,
              },
            };
          });
          await get()
            .refreshTargetStatus()
            .catch(() => undefined);
          return result;
        } finally {
          set((state) => ({
            pausingServerIds: {
              ...state.pausingServerIds,
              [serverId]: false,
            },
          }));
        }
      },

      checkTargetSync: async (identifier, options) => {
        const checks = await window.api.mcp.checkTargetSync(
          identifier,
          options,
        );
        set({ targetSyncChecks: checks });
        return checks;
      },

      syncTargets: async (identifier, options) => {
        const result = await window.api.mcp.syncTargets(identifier, options);
        await get().refreshLibrary({ includeTargetInventory: true });
        const checks = await window.api.mcp.checkTargetSync(
          identifier,
          options,
        );
        set({
          lastTargetSyncResult: result,
          targetSyncChecks: checks,
        });
        return result;
      },

      refreshPreview: async (target, serverIds) => {
        const preview = await window.api.mcp.preview(target, serverIds);
        set({ preview });
        return preview;
      },

      applyTarget: async (target) => {
        const result = await window.api.mcp.apply(target);
        await get().refreshLibrary({ includeTargetInventory: true });
        set({ preview: result.content });
        return result;
      },

      removeTarget: async (target) => {
        const result = await window.api.mcp.remove(target);
        await get().refreshLibrary({ includeTargetInventory: true });
        set({ preview: result.content });
        return result;
      },

      removeTargetNames: async (target) => {
        const result = await window.api.mcp.removeNames(target);
        await get().refreshLibrary({ includeTargetInventory: true });
        set({ preview: result.content });
        return result;
      },
    }),
    {
      name: "mcp-store",
      partialize: (state) => ({
        ...(typeof window === "undefined" ||
        window.__PROMPTHUB_WEB__ === true ||
        !window.api?.settings?.rendererPersistence
          ? { customStoreSources: state.customStoreSources }
          : {}),
        remoteMarketEntries: normalizeRemoteMarketEntries(
          state.remoteMarketEntries,
        ),
        selectedMarketSourceId: state.selectedMarketSourceId,
      }),
      merge: (persisted, current) => {
        const persistedState = isObjectRecord(persisted)
          ? (persisted as Partial<McpState>)
          : undefined;
        return {
          ...current,
          customStoreSources: Array.isArray(persistedState?.customStoreSources)
            ? persistedState.customStoreSources
            : current.customStoreSources,
          remoteMarketEntries: normalizeRemoteMarketEntries(
            persistedState?.remoteMarketEntries,
          ),
          selectedMarketSourceId:
            typeof persistedState?.selectedMarketSourceId === "string"
              ? persistedState.selectedMarketSourceId
              : current.selectedMarketSourceId,
        };
      },
    },
  ),
);
