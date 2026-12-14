import {
  isResourceGalleryColumns,
  type ResourceGalleryColumns,
} from "@prompthub/shared/constants/resource-library";
import type { ResourceDistributionSnapshot } from "@prompthub/shared/types/resource-observation";
import { mergeDistributionObservations } from "@prompthub/shared/utils/resource-observation";
import { publishNotification } from "../services/application-notifications";
import { create } from "zustand";
import { createResourceRequest } from "../services/resource-request";
import { persist } from "zustand/middleware";
import { loadDeployableAgentPlatformIds } from "../services/platform-visibility";
import type {
  PluginDistributeMode,
  PluginDistributeResult,
  PluginDeleteOptions,
  PluginImportChildMcpResult,
  PluginImportLocalRequest,
  PluginImportSourceRequest,
  PluginInstallResult,
  PluginLibraryFile,
  PluginMarketEntry,
  PluginMarketPreview,
  PluginMarketSource,
  PluginMetadataUpdate,
  PluginPackageHealthCheck,
  PluginSourceUpdateCheck,
  PluginSourceUpdateResult,
  PluginTargetCompatibility,
  PluginUndistributeResult,
  PluginVersion,
  PluginVersionRollbackResult,
} from "@prompthub/shared/types/plugin";
import {
  addCustomStoreSource as addCustomStoreSourceToList,
  removeCustomStoreSource as removeCustomStoreSourceFromList,
  toggleCustomStoreSource as toggleCustomStoreSourceInList,
  toPluginMarketSources,
  updateCustomStoreSource as updateCustomStoreSourceInList,
  type CustomStoreSource,
  type CustomStoreSourceType,
} from "../services/custom-store-source";
import { loadCommunityPluginMarketEntries } from "../services/plugin-community-store";

export type PluginLibraryViewMode = "gallery" | "list";
export type PluginLibraryGalleryColumnMode = ResourceGalleryColumns;

interface PluginState {
  library: PluginLibraryFile | null;
  distributionSnapshot: ResourceDistributionSnapshot;
  distributionError: string | null;
  refreshDistributionStatus: (pluginId?: string) => Promise<void>;
  marketEntries: PluginMarketEntry[];
  marketPreviews: Record<string, PluginMarketPreview>;
  marketSources: PluginMarketSource[];
  customStoreSources: CustomStoreSource[];
  targetMatrix: PluginTargetCompatibility[];
  deployablePlatformIds: string[];
  sourceUpdateChecks: Record<string, PluginSourceUpdateCheck>;
  packageHealthChecks: Record<string, PluginPackageHealthCheck>;
  versionsByPluginId: Record<string, PluginVersion[]>;
  selectedTab: "library" | "market" | "targets";
  selectedMarketSourceId: string;
  libraryViewMode: PluginLibraryViewMode;
  libraryGalleryColumns: PluginLibraryGalleryColumnMode;
  filterTags: string[];
  searchQuery: string;
  isLoading: boolean;
  error: string | null;
  marketErrors: Record<string, string>;
  isLoadingMarkets: boolean;
  hasLoadedTargetInventory: boolean;
  isLoadingTargetInventory: boolean;
  targetInventoryError: string | null;
  load: (options?: { force?: boolean }) => Promise<void>;
  loadTargetInventory: (options?: { force?: boolean }) => Promise<void>;
  mutateCodexPlugin: (request: import("@prompthub/shared/types/codex-plugin").CodexPluginMutation) => Promise<void>;
  setSelectedTab: (tab: PluginState["selectedTab"]) => void;
  setSelectedMarketSourceId: (sourceId: string) => void;
  setLibraryViewMode: (mode: PluginLibraryViewMode) => void;
  setLibraryGalleryColumns: (mode: PluginLibraryGalleryColumnMode) => void;
  toggleFilterTag: (tag: string) => void;
  clearFilterTags: () => void;
  setSearchQuery: (query: string) => void;
  addCustomStoreSource: (
    name: string,
    url: string,
    type?: CustomStoreSourceType,
    options?: { branch?: string; directory?: string },
  ) => void;
  updateCustomStoreSource: (payload: {
    branch?: string;
    directory?: string;
    id: string;
    name: string;
    type: CustomStoreSourceType;
    url: string;
  }) => void;
  removeCustomStoreSource: (id: string) => void;
  toggleCustomStoreSource: (id: string) => void;
  previewMarketPlugin: (entryId: string) => Promise<PluginMarketPreview>;
  installMarketPlugin: (entryId: string) => Promise<PluginInstallResult>;
  importLocalPluginPackage: (
    request: PluginImportLocalRequest,
  ) => Promise<PluginInstallResult>;
  previewSourcePlugin: (
    request: PluginImportSourceRequest,
  ) => Promise<PluginMarketPreview>;
  importSourcePlugin: (
    request: PluginImportSourceRequest,
  ) => Promise<PluginInstallResult>;
  getPluginSourceUpdateStatus: (
    pluginId: string,
  ) => Promise<PluginSourceUpdateCheck>;
  updatePluginFromSource: (
    pluginId: string,
    options?: { overwriteLocalChanges?: boolean },
  ) => Promise<PluginSourceUpdateResult>;
  updatePluginMetadata: (
    pluginId: string,
    metadata: PluginMetadataUpdate,
  ) => Promise<PluginLibraryFile>;
  distributePlugin: (
    pluginId: string,
    targetIds: string[],
    mode: PluginDistributeMode,
  ) => Promise<PluginDistributeResult>;
  removePluginDistribution: (
    pluginId: string,
    targetIds: string[],
  ) => Promise<PluginUndistributeResult>;
  importChildMcpServers: (
    pluginId: string,
  ) => Promise<PluginImportChildMcpResult>;
  checkInstalledPluginPackage: (
    pluginId: string,
  ) => Promise<PluginPackageHealthCheck>;
  loadPluginVersions: (pluginId: string) => Promise<PluginVersion[]>;
  createPluginVersion: (
    pluginId: string,
    note?: string,
  ) => Promise<PluginVersion>;
  rollbackPluginVersion: (
    pluginId: string,
    version: number,
  ) => Promise<PluginVersionRollbackResult | null>;
  deletePluginVersion: (
    pluginId: string,
    versionId: string,
  ) => Promise<boolean>;
  deletePlugin: (id: string, options?: PluginDeleteOptions) => Promise<void>;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
const loadPluginResources = createResourceRequest();
const loadPluginDistribution = createResourceRequest();

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPluginMarketEntryLike(value: unknown): value is PluginMarketEntry {
  if (!isObjectRecord(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.marketplaceId === "string" &&
    typeof value.name === "string" &&
    typeof value.displayName === "string" &&
    isObjectRecord(value.source)
  );
}

function isPluginMarketSourceLike(value: unknown): value is PluginMarketSource {
  if (!isObjectRecord(value)) {
    return false;
  }
  return (
    typeof value.id === "string" &&
    typeof value.displayName === "string" &&
    typeof value.repository === "string" &&
    typeof value.marketplaceFile === "string" &&
    typeof value.rawJsonUrl === "string"
  );
}

function mergePluginMarketSources(
  builtinSources: PluginMarketSource[],
  customSources: CustomStoreSource[],
): PluginMarketSource[] {
  const builtinIds = new Set(builtinSources.map((source) => source.id));
  return [
    ...builtinSources,
    ...toPluginMarketSources(customSources).filter(
      (source) => !builtinIds.has(source.id),
    ),
  ];
}

function getBuiltinPluginMarketSources(
  marketSources: PluginMarketSource[],
  customSources: CustomStoreSource[],
): PluginMarketSource[] {
  const customIds = new Set(customSources.map((source) => source.id));
  return marketSources.filter((source) => !customIds.has(source.id));
}

function resolvePluginMarketSourceId(
  sourceId: string,
  marketSources: PluginMarketSource[],
): string {
  if (
    sourceId === "all" ||
    sourceId === "new-custom" ||
    marketSources.some((source) => source.id === sourceId)
  ) {
    return sourceId;
  }
  return marketSources[0]?.id ?? "prompthub-official";
}

function prioritizePluginMarketSources(
  marketSources: PluginMarketSource[],
  selectedSourceId: string,
): PluginMarketSource[] {
  if (selectedSourceId === "all" || selectedSourceId === "new-custom") {
    return marketSources;
  }
  const selectedSource = marketSources.find(
    (source) => source.id === selectedSourceId,
  );
  if (!selectedSource) {
    return marketSources;
  }
  return [
    selectedSource,
    ...marketSources.filter((source) => source.id !== selectedSource.id),
  ];
}

function mergeMarketEntriesForSource(
  currentEntries: PluginMarketEntry[],
  sourceEntries: PluginMarketEntry[],
  sourceId: string,
  marketSources: PluginMarketSource[],
): PluginMarketEntry[] {
  const entriesBySource = new Map<string, PluginMarketEntry[]>();
  for (const entry of currentEntries) {
    if (entry.marketplaceId === sourceId) {
      continue;
    }
    const entries = entriesBySource.get(entry.marketplaceId) ?? [];
    entries.push(entry);
    entriesBySource.set(entry.marketplaceId, entries);
  }
  entriesBySource.set(sourceId, sourceEntries);

  const sourceIds = new Set(marketSources.map((source) => source.id));
  const orderedEntries = marketSources.flatMap(
    (source) => entriesBySource.get(source.id) ?? [],
  );
  const customEntries = Array.from(entriesBySource.entries())
    .filter(([entrySourceId]) => !sourceIds.has(entrySourceId))
    .flatMap(([, entries]) => entries);
  return [...orderedEntries, ...customEntries];
}

function pruneMarketEntriesToSources(
  entries: PluginMarketEntry[],
  marketSources: PluginMarketSource[],
): PluginMarketEntry[] {
  const sourceIds = new Set(marketSources.map((source) => source.id));
  return entries.filter((entry) => sourceIds.has(entry.marketplaceId));
}

function normalizePersistedPluginMarketSources(
  value: unknown,
): PluginMarketSource[] {
  return Array.isArray(value) ? value.filter(isPluginMarketSourceLike) : [];
}

function normalizePersistedPluginMarketEntries(
  value: unknown,
  marketSources: PluginMarketSource[],
): PluginMarketEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return pruneMarketEntriesToSources(
    value.filter(isPluginMarketEntryLike),
    marketSources,
  );
}

let pluginTargetInventoryInFlight: Promise<void> | null = null;

export const usePluginStore = create<PluginState>()(
  persist(
    (set, get) => ({
      library: null,
      distributionSnapshot: {},
      distributionError: null,
      refreshDistributionStatus: (pluginId) => {
        const refresh = async () => {
          try {
            const next =
              await window.api.plugin.getDistributionStatus(pluginId);
            const errors = Object.values(next).flatMap((targets) =>
              Object.values(targets).flatMap((entry) =>
                entry.error ? [entry.error] : [],
              ),
            );
            set((state) => ({
              distributionSnapshot: {
                ...(pluginId ? state.distributionSnapshot : {}),
                ...mergeDistributionObservations(
                  state.distributionSnapshot,
                  next,
                ),
              },
              distributionError: errors[0] ?? null,
            }));
          } catch (error) {
            set({ distributionError: getErrorMessage(error) });
          }
        };
        return pluginId ? refresh() : loadPluginDistribution(refresh);
      },
      marketEntries: [],
      marketPreviews: {},
      marketSources: [],
      customStoreSources: [],
      targetMatrix: [],
      deployablePlatformIds: [],
      sourceUpdateChecks: {},
      packageHealthChecks: {},
      versionsByPluginId: {},
      selectedTab: "market",
      selectedMarketSourceId: "prompthub-official",
      libraryViewMode: "gallery",
      libraryGalleryColumns: "auto",
      filterTags: [],
      searchQuery: "",
      isLoading: false,
      error: null,
      marketErrors: {},
      isLoadingMarkets: false,
      hasLoadedTargetInventory: false,
      isLoadingTargetInventory: false,
      targetInventoryError: null,

      mutateCodexPlugin: async (request) => {
        const result = await window.api.plugin.mutateCodexPlugin(request);
        if (result.success === false) {
          try {
            await get().loadTargetInventory({ force: true });
          } catch (error) {
            console.warn("Codex plugin inventory refresh failed", error);
          }
          throw new Error(`codex-plugin:${result.errorCode}`);
        }
        set((state) => ({
          library: result.library,
          targetMatrix: state.targetMatrix.map((target) => target.id === "codex" ? result.target : target),
        }));
        await get().refreshDistributionStatus();
      },

      loadTargetInventory: (options) => {
        if (pluginTargetInventoryInFlight) {
          return pluginTargetInventoryInFlight;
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
            const [targetMatrix, deployablePlatformIds] = await Promise.all([
              window.api.plugin.getTargetMatrix(),
              loadDeployableAgentPlatformIds(),
            ]);
            set({
              targetMatrix,
              deployablePlatformIds,
              hasLoadedTargetInventory: true,
              isLoadingTargetInventory: false,
              targetInventoryError: null,
            });
          } catch (error) {
            const message = getErrorMessage(error);
            set({
              isLoadingTargetInventory: false,
              targetInventoryError: message,
            });
            throw error instanceof Error ? error : new Error(message);
          } finally {
            pluginTargetInventoryInFlight = null;
          }
        })();
        pluginTargetInventoryInFlight = request;
        return request;
      },

      load: (options) =>
        loadPluginResources(async () => {
          set({ isLoading: true, isLoadingMarkets: true, error: null });
          const libraryPromise = window.api.plugin.getLibrary().then(
            (library) => {
              set({ library, isLoading: false });
              return get().refreshDistributionStatus();
            },
            (error) => set({ error: getErrorMessage(error), isLoading: false }),
          );
          const targetMatrixPromise = get()
            .loadTargetInventory({ force: true })
            .catch(() => {
              // The target inventory action exposes its own error without discarding the library.
            });
          try {
            const force = options?.force === true;
            const builtinSources = await window.api.plugin.listMarketSources();
            const marketSources = mergePluginMarketSources(
              builtinSources,
              get().customStoreSources,
            );
            const selectedMarketSourceId = resolvePluginMarketSourceId(
              get().selectedMarketSourceId,
              marketSources,
            );
            set((state) => ({
              marketEntries: pruneMarketEntriesToSources(
                state.marketEntries,
                marketSources,
              ),
              marketSources,
              selectedMarketSourceId,
            }));

            const marketEntriesPromise = Promise.all(
              prioritizePluginMarketSources(
                marketSources,
                selectedMarketSourceId,
              ).map(async (source) => {
                if (
                  !force &&
                  get().marketEntries.some(
                    (entry) => entry.marketplaceId === source.id,
                  )
                ) {
                  return;
                }
                try {
                  const [sourceEntries, communityEntries] = await Promise.all([
                    window.api.plugin.listMarket([source]),
                    source.id === "prompthub-official"
                      ? loadCommunityPluginMarketEntries()
                      : Promise.resolve<PluginMarketEntry[]>([]),
                  ]);
                  const mergedEntries =
                    communityEntries.length > 0
                      ? [
                          ...sourceEntries,
                          ...communityEntries.filter(
                            (item) =>
                              !sourceEntries.some(
                                (existing) => existing.id === item.id,
                              ),
                          ),
                        ]
                      : sourceEntries;
                  set((state) => ({
                    marketErrors: Object.fromEntries(
                      Object.entries(state.marketErrors).filter(
                        ([id]) => id !== source.id,
                      ),
                    ),
                    marketEntries: mergeMarketEntriesForSource(
                      state.marketEntries,
                      mergedEntries,
                      source.id,
                      marketSources,
                    ),
                  }));
                } catch (sourceError) {
                  if (source.id === "prompthub-official") {
                    const communityEntries =
                      await loadCommunityPluginMarketEntries();
                    if (communityEntries.length > 0) {
                      set((state) => ({
                        marketEntries: mergeMarketEntriesForSource(
                          state.marketEntries,
                          communityEntries,
                          source.id,
                          marketSources,
                        ),
                      }));
                    }
                  }
                  set((state) => ({
                    marketErrors: {
                      ...state.marketErrors,
                      [source.id]: getErrorMessage(sourceError),
                    },
                  }));
                }
              }),
            );

            await Promise.all([
              libraryPromise,
              targetMatrixPromise,
              marketEntriesPromise,
            ]);
            set({ isLoading: false });
          } catch (error) {
            set({ error: getErrorMessage(error), isLoading: false });
          }
          await Promise.all([libraryPromise, targetMatrixPromise]);
          set({ isLoadingMarkets: false });
        }),

      setSelectedTab: (tab) => set({ selectedTab: tab }),
      setSelectedMarketSourceId: (sourceId) =>
        set({ selectedMarketSourceId: sourceId }),
      setLibraryViewMode: (mode) => set({ libraryViewMode: mode }),
      setLibraryGalleryColumns: (mode) => set({ libraryGalleryColumns: mode }),
      toggleFilterTag: (tag) =>
        set((state) => ({
          filterTags: state.filterTags.includes(tag)
            ? state.filterTags.filter((item) => item !== tag)
            : [...state.filterTags, tag],
        })),
      clearFilterTags: () => set({ filterTags: [] }),
      setSearchQuery: (query) => set({ searchQuery: query }),

      addCustomStoreSource: (name, url, type = "marketplace-json", options) => {
        const result = addCustomStoreSourceToList(get().customStoreSources, {
          name,
          url,
          type,
          branch: options?.branch,
          directory: options?.directory,
        });
        if (!result) return;
        const builtinSources = getBuiltinPluginMarketSources(
          get().marketSources,
          get().customStoreSources,
        );
        set({
          customStoreSources: result.sources,
          marketSources: mergePluginMarketSources(
            builtinSources,
            result.sources,
          ),
          selectedMarketSourceId: result.source.id,
          selectedTab: "market",
        });
      },

      updateCustomStoreSource: (payload) => {
        set((state) => {
          const nextSources = updateCustomStoreSourceInList(
            state.customStoreSources,
            payload,
          );
          const builtinSources = getBuiltinPluginMarketSources(
            state.marketSources,
            state.customStoreSources,
          );
          const marketPreviews = Object.fromEntries(
            Object.entries(state.marketPreviews).filter(
              ([, preview]) => preview.entry.marketplaceId !== payload.id,
            ),
          );
          return {
            customStoreSources: nextSources,
            marketEntries: state.marketEntries.filter(
              (entry) => entry.marketplaceId !== payload.id,
            ),
            marketPreviews,
            marketSources: mergePluginMarketSources(
              builtinSources,
              nextSources,
            ),
          };
        });
      },

      removeCustomStoreSource: (id) => {
        set((state) => {
          const fallbackSourceId =
            state.marketSources[0]?.id ?? "prompthub-official";
          const next = removeCustomStoreSourceFromList(
            {
              customStoreSources: state.customStoreSources,
              selectedStoreSourceId: state.selectedMarketSourceId,
            },
            id,
            fallbackSourceId,
          );
          const builtinSources = getBuiltinPluginMarketSources(
            state.marketSources,
            state.customStoreSources,
          );
          return {
            customStoreSources: next.customStoreSources,
            marketEntries: state.marketEntries.filter(
              (entry) => entry.marketplaceId !== id,
            ),
            marketPreviews: Object.fromEntries(
              Object.entries(state.marketPreviews).filter(
                ([, preview]) => preview.entry.marketplaceId !== id,
              ),
            ),
            marketSources: mergePluginMarketSources(
              builtinSources,
              next.customStoreSources,
            ),
            selectedMarketSourceId: next.selectedStoreSourceId,
          };
        });
      },

      toggleCustomStoreSource: (id) => {
        set((state) => {
          const nextSources = toggleCustomStoreSourceInList(
            state.customStoreSources,
            id,
          );
          const builtinSources = getBuiltinPluginMarketSources(
            state.marketSources,
            state.customStoreSources,
          );
          return {
            customStoreSources: nextSources,
            marketSources: mergePluginMarketSources(
              builtinSources,
              nextSources,
            ),
            selectedMarketSourceId:
              state.selectedMarketSourceId === id
                ? (state.marketSources[0]?.id ?? "prompthub-official")
                : state.selectedMarketSourceId,
          };
        });
      },

      previewMarketPlugin: async (entryId) => {
        const cached = get().marketPreviews[entryId];
        if (cached) {
          return cached;
        }
        const preview = await window.api.plugin.previewMarketPlugin(
          entryId,
          get().marketSources,
        );
        set((state) => ({
          marketPreviews: {
            ...state.marketPreviews,
            [entryId]: preview,
          },
          marketEntries: state.marketEntries.map((entry) =>
            entry.id === entryId ? preview.entry : entry,
          ),
        }));
        return preview;
      },

      installMarketPlugin: async (entryId) => {
        const result = await window.api.plugin.installMarketPlugin(
          entryId,
          get().marketSources,
        );
        set({ library: result.library, selectedTab: "library" });
        return result;
      },

      importLocalPluginPackage: async (request) => {
        const result =
          await window.api.plugin.importLocalPluginPackage(request);
        set({ library: result.library });
        await get().refreshDistributionStatus(result.plugin.id);
        return result;
      },

      previewSourcePlugin: async (request) =>
        window.api.plugin.previewSourcePlugin(request),

      importSourcePlugin: async (request) => {
        const result = await window.api.plugin.importSourcePlugin(request);
        set({ library: result.library, selectedTab: "library" });
        return result;
      },

      getPluginSourceUpdateStatus: async (pluginId) => {
        const check = await window.api.plugin.getPluginSourceUpdateStatus(
          pluginId,
          get().marketSources,
        );
        if (check.status === "update-available" || check.status === "conflict")
          publishNotification({
            category: "resourceUpdate",
            outcome: check.status === "conflict" ? "attention" : "available",
            id: `${pluginId}:${check.remotePackageHash ?? check.remoteManifestHash ?? "update"}`,
            module: "plugin",
          });
        set((state) => ({
          sourceUpdateChecks: {
            ...state.sourceUpdateChecks,
            [pluginId]: check,
          },
        }));
        return check;
      },

      updatePluginFromSource: async (pluginId, options) => {
        const result = await window.api.plugin.updatePluginFromSource(
          pluginId,
          options,
          get().marketSources,
        );
        const nextCheck =
          result.status === "updated"
            ? {
                ...result.check,
                status: "up-to-date" as const,
                plugin: result.plugin,
                localModified: false,
                remoteChanged: false,
                installedManifestHash: result.plugin.installedManifestHash,
                installedPackageHash: result.plugin.installedPackageHash,
                localPackageHash: result.plugin.installedPackageHash,
              }
            : result.check;
        set((state) => ({
          library: result.library,
          sourceUpdateChecks: {
            ...state.sourceUpdateChecks,
            [pluginId]: nextCheck,
          },
        }));
        return result;
      },

      updatePluginMetadata: async (pluginId, metadata) => {
        const library = await window.api.plugin.updatePluginMetadata(
          pluginId,
          metadata,
        );
        set({ library });
        return library;
      },

      distributePlugin: async (pluginId, targetIds, mode) => {
        const result = await window.api.plugin.distributePlugin({
          pluginId,
          targetIds,
          mode,
        });
        // The mutation confirms publication; inventory reads must not delay its feedback.
        set((state) => ({
          library: result.library,
          distributionSnapshot: {
            ...state.distributionSnapshot,
            [pluginId]: {
              ...state.distributionSnapshot[pluginId],
              ...Object.fromEntries(
                result.targets.map((target) => [
                  target.targetId,
                  { installed: true, checkedAt: Date.now() },
                ]),
              ),
            },
          },
        }));
        void get().refreshDistributionStatus(pluginId);
        if (targetIds.includes("codex")) {
          void get()
            .loadTargetInventory({ force: true })
            .catch((error) => {
              // loadTargetInventory owns the visible refresh error, separate from publication.
              console.warn("Plugin target inventory refresh failed:", error);
            });
        }
        if (result.failures?.length)
          throw new Error(
            result.failures
              .map((failure) => `${failure.targetId}: ${failure.error}`)
              .join("\n"),
          );
        return result;
      },

      removePluginDistribution: async (pluginId, targetIds) => {
        const result = await window.api.plugin.removePluginDistribution({
          pluginId,
          targetIds,
        });
        set({ library: result.library });
        await get().refreshDistributionStatus(pluginId);
        if (targetIds.includes("codex")) await get().loadTargetInventory({ force: true });
        if (result.failures?.length)
          throw new Error(
            result.failures
              .map((failure) => `${failure.targetId}: ${failure.error}`)
              .join("\n"),
          );
        return result;
      },

      importChildMcpServers: async (pluginId) =>
        window.api.plugin.importChildMcpServers(pluginId),

      checkInstalledPluginPackage: async (pluginId) => {
        const check =
          await window.api.plugin.checkInstalledPluginPackage(pluginId);
        set((state) => ({
          packageHealthChecks: {
            ...state.packageHealthChecks,
            [pluginId]: check,
          },
        }));
        return check;
      },

      loadPluginVersions: async (pluginId) => {
        const versions = await window.api.plugin.versionGetAll(pluginId);
        set((state) => ({
          versionsByPluginId: {
            ...state.versionsByPluginId,
            [pluginId]: versions,
          },
        }));
        return versions;
      },

      createPluginVersion: async (pluginId, note) => {
        const version = await window.api.plugin.versionCreate(pluginId, note);
        await get().loadPluginVersions(pluginId);
        return version;
      },

      rollbackPluginVersion: async (pluginId, version) => {
        const result = await window.api.plugin.versionRollback(
          pluginId,
          version,
        );
        if (!result) {
          return null;
        }
        set({
          library: result.library,
        });
        await get().loadPluginVersions(pluginId);
        return result;
      },

      deletePluginVersion: async (pluginId, versionId) => {
        const deleted = await window.api.plugin.versionDelete(
          pluginId,
          versionId,
        );
        if (deleted) {
          await get().loadPluginVersions(pluginId);
        }
        return deleted;
      },

      deletePlugin: async (id, options) => {
        const library = await window.api.plugin.deletePlugin(id, options);
        set((state) => {
          const { [id]: _deletedHealth, ...packageHealthChecks } =
            state.packageHealthChecks;
          const { [id]: _deletedUpdate, ...sourceUpdateChecks } =
            state.sourceUpdateChecks;
          const { [id]: _deletedVersions, ...versionsByPluginId } =
            state.versionsByPluginId;
          return {
            library,
            packageHealthChecks,
            sourceUpdateChecks,
            versionsByPluginId,
          };
        });
      },
    }),
    {
      name: "plugin-store",
      partialize: (state) => ({
        ...(typeof window === "undefined" ||
        window.__PROMPTHUB_WEB__ === true ||
        !window.api?.settings?.rendererPersistence
          ? { customStoreSources: state.customStoreSources }
          : {}),
        marketEntries: normalizePersistedPluginMarketEntries(
          state.marketEntries,
          state.marketSources,
        ),
        marketSources: normalizePersistedPluginMarketSources(
          state.marketSources,
        ),
        selectedMarketSourceId: state.selectedMarketSourceId,
        libraryViewMode: state.libraryViewMode,
        libraryGalleryColumns: state.libraryGalleryColumns,
      }),
      merge: (persisted, current) => {
        const persistedState = isObjectRecord(persisted)
          ? (persisted as Partial<PluginState>)
          : undefined;
        const marketSources = normalizePersistedPluginMarketSources(
          persistedState?.marketSources,
        );
        return {
          ...current,
          customStoreSources: Array.isArray(persistedState?.customStoreSources)
            ? persistedState.customStoreSources
            : current.customStoreSources,
          marketEntries: normalizePersistedPluginMarketEntries(
            persistedState?.marketEntries,
            marketSources,
          ),
          marketSources,
          selectedMarketSourceId:
            typeof persistedState?.selectedMarketSourceId === "string"
              ? persistedState.selectedMarketSourceId
              : current.selectedMarketSourceId,
          libraryViewMode:
            persistedState?.libraryViewMode === "list" ||
            persistedState?.libraryViewMode === "gallery"
              ? persistedState.libraryViewMode
              : current.libraryViewMode,
          libraryGalleryColumns: isResourceGalleryColumns(
            persistedState?.libraryGalleryColumns,
          )
            ? persistedState.libraryGalleryColumns
            : current.libraryGalleryColumns,
        };
      },
    },
  ),
);
