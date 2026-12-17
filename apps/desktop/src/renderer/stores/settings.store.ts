import { create } from "zustand";
import { persist } from "zustand/middleware";
import type {
  BuiltinAgentOverrideConfig,
  Settings,
} from "@prompthub/shared/types";
import type { AIProtocol } from "@prompthub/shared/types";
import { normalizeNetworkProxySettings } from "@prompthub/shared/utils/network-proxy";
import {
  normalizeGitLabHost,
  sanitizeGitLabCredentialField,
} from "@prompthub/shared/utils/gitlab-auth";
import {
  normalizeBuiltinAgentOverrides,
  normalizeCustomAgents,
} from "../services/agent-root-paths";
import { createAgentSettingsActions } from "./settings/settings-agent-actions";
import { createAISettingsActions } from "./settings/settings-ai-actions";
import {
  attachProviderIdsToAIModels,
  buildAISettingsSyncPayload,
  normalizeAIProtocol,
  normalizeModelRouteDefaults,
  normalizePersistedAIModels,
  normalizePersistedAIProviders,
} from "./settings/settings-ai";
import { createDefaultSettingsValues } from "./settings/settings-defaults";
import { createGeneralSettingsActions } from "./settings/settings-general-actions";
import {
  buildMainProcessSyncSettings,
  clampSyncProvider,
  normalizeSyncProvider,
} from "./settings/settings-normalizers";
import {
  getPersistedLanguageSetting,
  mergeSettingsState,
  migrateSettingsState,
  rehydrateSettingsState,
  stripEphemeralSettings,
} from "./settings/settings-persistence";
import { createSyncSettingsActions } from "./settings/settings-sync-actions";
import { applyBackgroundImageVars } from "./settings/settings-appearance";
import type {
  AIModelConfig,
  AIProviderConfig,
  ModelRouteDefaults,
  SettingsState,
} from "./settings/settings-types";
import {
  SUPPORTED_LANGUAGES,
  type SupportedLanguage,
} from "./settings/settings-types";
import { normalizeAgentIdentityPreferences } from "../services/agent-identity";
import { changeLanguage } from "../i18n";

export {
  FONT_SIZES,
  getRenderedBackgroundImageBlur,
  getRenderedBackgroundImageOpacity,
  MORANDI_THEMES,
} from "./settings/settings-appearance";
export { AI_SCENARIO_MODEL_ROUTE } from "./settings/settings-ai";
export {
  DEFAULT_SKILL_LIST_PAGE_SIZE,
  SKILL_LIST_PAGE_SIZE_OPTIONS,
} from "./settings/settings-normalizers";
export { DESKTOP_HOME_MODULES } from "./settings/settings-types";
export type {
  AIModelCapabilities,
  AIModelConfig,
  AIModelRoute,
  AIModelType,
  AIProviderConfig,
  AIUsageScenario,
  ChatModelParams,
  CreationMode,
  DesktopHomeModule,
  ImageModelParams,
  ModelRouteDefaults,
  SaveGitlabAuthSettingsInput,
  ScenarioModelDefaults,
  SupportedLanguage,
  TagFilterMode,
  ThemeMode,
  TranslationMode,
} from "./settings/settings-types";

const SETTINGS_PERSISTENCE_UNAVAILABLE_ERROR =
  "Settings persistence is unavailable";

/**
 * 将设置补丁耐久写入 Electron 主进程，并在桥接不可用或写入失败时显式拒绝。
 *
 * @param {Partial<Settings>} settings 待持久化的设置补丁
 * @returns {Promise<void>} 主进程写入确认后的 Promise
 * @throws {Error} 当设置桥接不可用或主进程写入失败时拒绝
 */
function persistSettingsToMain(settings: Partial<Settings>): Promise<void> {
  const setSettings = window.api?.settings?.set;
  if (typeof setSettings !== "function") {
    return Promise.reject(new Error(SETTINGS_PERSISTENCE_UNAVAILABLE_ERROR));
  }

  return Promise.resolve(setSettings(settings)).then(() => undefined);
}

function syncSettingsToMain(settings: Partial<Settings>): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  const setSettings = window.api?.settings?.set;
  if (typeof setSettings !== "function") return Promise.resolve();
  return Promise.resolve(setSettings(settings))
    .then(() => undefined)
    .catch((error: unknown) =>
      console.warn("Failed to sync settings to main process:", error),
    );
}

function refreshRulesWorkspace(): void {
  void import("./rules.store").then(({ useRulesStore }) => {
    void useRulesStore.getState().loadFiles({ force: true });
  });
}

function refreshLoadedAgentWorkspace(): void {
  void import("./agent.store").then(({ useAgentStore }) => {
    const agentState = useAgentStore.getState();
    if (agentState.hasLoaded) void agentState.refresh();
  });
}

/**
 * 在 Agent 相关设置完成主进程持久化后，刷新规则与已加载的 Agent 工作台状态。
 *
 * @returns {void}
 * @throws {Error} 本函数不主动抛出异常
 */
function refreshAfterAgentSettingsPersist(): void {
  refreshRulesWorkspace();
  refreshLoadedAgentWorkspace();
}

function syncSettingsToMainThenRefreshRules(settings: Partial<Settings>): void {
  void syncSettingsToMain(settings).then(() => {
    refreshAfterAgentSettingsPersist();
  });
}

function sanitizeGithubToken(token: string): string {
  return token.replace(/[\r\n\x00-\x1f\x7f]/g, "").trim();
}

let persistedRendererLanguage: SupportedLanguage | null = null;

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set, get) => {
      const setTouched = (partial: Partial<SettingsState>) =>
        set({
          ...partial,
          settingsUpdatedAt: new Date().toISOString(),
        } as SettingsState);
      const commitAISettings = (partial: Partial<SettingsState>) => {
        setTouched(partial);
        void syncSettingsToMain(buildAISettingsSyncPayload(get()));
      };
      const context = {
        set,
        get,
        setTouched,
        commitAISettings,
        persistSettingsToMain,
        syncSettingsToMain,
        syncSettingsToMainThenRefreshRules,
        refreshAfterAgentSettingsPersist,
      };
      return {
        ...createDefaultSettingsValues(),
        ...createGeneralSettingsActions(context),
        ...createSyncSettingsActions(context),
        ...createAISettingsActions(context),
        ...createAgentSettingsActions(context),
      };
    },
    {
      name: "prompthub-settings",
      version: 20,
      // Preserve the original snapshot until the main-process migration acknowledges it.
      skipHydration:
        typeof window !== "undefined" &&
        window.__PROMPTHUB_WEB__ !== true &&
        Boolean(window.api?.settings?.rendererPersistence),
      partialize: stripEphemeralSettings,
      merge: (persistedState, currentState) => {
        persistedRendererLanguage = getPersistedLanguageSetting(persistedState);
        return mergeSettingsState(persistedState, currentState);
      },
      migrate: migrateSettingsState,
      onRehydrateStorage: () => (state, error) => {
        if (error) {
          console.error("Failed to rehydrate settings store:", error);
          return;
        }
        queueMicrotask(() => {
          rehydrateSettingsState(
            state,
            useSettingsStore.setState,
            syncSettingsToMain,
            persistedRendererLanguage !== null,
          );
        });
      },
    },
  ),
);

applyBackgroundImageVars(useSettingsStore.getState());

function resolveHydratedBooleanSetting(
  rawSettings: Record<string, unknown>,
  key: "launchAtStartup" | "minimizeOnLaunch",
  missingFallback: boolean,
): { value: boolean; isMissing: boolean } {
  const hasKey = Object.prototype.hasOwnProperty.call(rawSettings, key);
  const rawValue = rawSettings[key];
  if (!hasKey || rawValue === undefined) {
    return { value: missingFallback, isMissing: true };
  }
  if (typeof rawValue === "boolean") {
    return { value: rawValue, isMissing: false };
  }
  return { value: false, isMissing: false };
}

/** Load settings owned by the Electron main process into the renderer store. */
export async function loadSettingsFromMainProcess(): Promise<void> {
  if (typeof window === "undefined") return;
  if (typeof window.api?.settings?.get !== "function") {
    throw new Error("Current settings bridge is unavailable");
  }
  const settings = await window.api.settings.get();
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error(
      "Invalid settings snapshot from the current settings bridge",
    );
  }
  const aiSettings = settings as Settings & {
    aiProvider?: string;
    aiApiProtocol?: AIProtocol;
    aiApiKey?: string;
    aiApiUrl?: string;
    aiModel?: string;
    aiProviders?: AIProviderConfig[];
    aiModels?: AIModelConfig[];
    modelRouteDefaults?: ModelRouteDefaults;
  };
  const state = useSettingsStore.getState();
  const hydratedSettings = mergeSettingsState(settings, state);
  const hydratedValues = Object.fromEntries(
    Object.entries(hydratedSettings).filter(
      ([key, value]) => key !== "language" && typeof value !== "function",
    ),
  ) as Partial<SettingsState>;
  const mainProcessLanguage =
    typeof settings.language === "string" &&
    SUPPORTED_LANGUAGES.includes(settings.language as SupportedLanguage)
      ? (settings.language as SupportedLanguage)
      : null;
  const restoredLanguage =
    (window.api.settings.rendererPersistence
      ? mainProcessLanguage
      : (persistedRendererLanguage ?? mainProcessLanguage)) ?? state.language;
  const rawSettingsRecord = settings as Record<string, unknown>;
  const launchAtStartupResolved = resolveHydratedBooleanSetting(
    rawSettingsRecord,
    "launchAtStartup",
    state.launchAtStartup,
  );
  const minimizeOnLaunchResolved = resolveHydratedBooleanSetting(
    rawSettingsRecord,
    "minimizeOnLaunch",
    state.minimizeOnLaunch,
  );
  const launchAtStartup = launchAtStartupResolved.value;
  const minimizeOnLaunch = minimizeOnLaunchResolved.value;
  const githubToken = sanitizeGithubToken(settings.githubToken ?? "");
  const gitlabHost = normalizeGitLabHost(settings.gitlabHost ?? "");
  const gitlabUsername = sanitizeGitLabCredentialField(
    settings.gitlabUsername ?? "",
  );
  const gitlabToken = sanitizeGitLabCredentialField(settings.gitlabToken ?? "");
  const canonicalSyncProvider = (
    settings as Settings & { syncProvider?: unknown }
  ).syncProvider;
  const syncProvider = clampSyncProvider(
    normalizeSyncProvider(canonicalSyncProvider ?? settings.sync?.provider),
    hydratedSettings,
  );
  const customAgents = normalizeCustomAgents(
    settings.customAgents ?? state.customAgents,
  );
  const configuredOverrides = normalizeBuiltinAgentOverrides(
    settings.builtinAgentOverrides ?? state.builtinAgentOverrides,
  );
  const builtinAgentOverrides = configuredOverrides;
  const aiProviders = Array.isArray(aiSettings.aiProviders)
    ? normalizePersistedAIProviders(aiSettings.aiProviders)
    : state.aiProviders;
  const aiModels = Array.isArray(aiSettings.aiModels)
    ? attachProviderIdsToAIModels(
        aiProviders,
        normalizePersistedAIModels(aiSettings.aiModels),
      )
    : state.aiModels;
  const aiProvider =
    typeof aiSettings.aiProvider === "string"
      ? aiSettings.aiProvider
      : state.aiProvider;
  const aiApiUrl =
    typeof aiSettings.aiApiUrl === "string"
      ? aiSettings.aiApiUrl
      : state.aiApiUrl;
  const networkProxy = normalizeNetworkProxySettings(
    settings.networkProxy ?? state.networkProxy,
  );
  const agentIdentityPreferences = normalizeAgentIdentityPreferences(
    settings.agentIdentityPreferences ?? state.agentIdentityPreferences,
  );

  useSettingsStore.setState({
    ...hydratedValues,
    language: restoredLanguage,
    customAgents,
    builtinAgentOverrides,
    agentIdentityPreferences,
    launchAtStartup,
    minimizeOnLaunch,
    githubToken,
    gitlabHost,
    gitlabUsername,
    gitlabToken,
    syncProvider,
    aiProvider,
    aiApiProtocol: normalizeAIProtocol(
      aiSettings.aiApiProtocol ?? state.aiApiProtocol,
      aiProvider,
      aiApiUrl,
    ),
    aiApiKey:
      typeof aiSettings.aiApiKey === "string"
        ? aiSettings.aiApiKey
        : state.aiApiKey,
    aiApiUrl,
    aiModel:
      typeof aiSettings.aiModel === "string"
        ? aiSettings.aiModel
        : state.aiModel,
    aiProviders,
    aiModels,
    modelRouteDefaults: normalizeModelRouteDefaults(
      aiSettings.modelRouteDefaults ?? state.modelRouteDefaults,
    ),
    networkProxy,
  });
  const nextState = useSettingsStore.getState();
  window.electron?.setCloseAction?.(nextState.closeAction);
  window.electron?.setMinimizeToTray?.(nextState.minimizeOnLaunch);

  if (launchAtStartupResolved.isMissing)
    void syncSettingsToMain({ launchAtStartup });
  if (minimizeOnLaunchResolved.isMissing)
    void syncSettingsToMain({ minimizeOnLaunch });
  if (settings.sync?.provider !== syncProvider)
    void syncSettingsToMain({
      sync: buildMainProcessSyncSettings(syncProvider),
    });
  if (window.__PROMPTHUB_WEB__ !== true && !settings.networkProxy) {
    void syncSettingsToMain({ networkProxy });
  }
  // Applying saved preferences is not a new user edit or a settings write.
  await changeLanguage(restoredLanguage);
}
