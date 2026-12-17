/**
 * Settings type definitions
 */

import type { SkillProject } from "./skill";
import type { NotificationPreferences } from "./notifications";

export interface AgentAssetConfig {
  rootPath?: string;
  skillsRelativePath?: string;
  mcpRelativePath?: string;
  pluginsRelativePath?: string;
  rulesRelativePath?: string;
  agentsRelativePath?: string;
  commandsRelativePath?: string;
  configRelativePaths?: string[];
}

export interface BuiltinAgentOverrideConfig extends AgentAssetConfig {}

export type AgentIdentityChoice = "codex" | "chatgpt";

export interface AgentIdentityPreference {
  name: AgentIdentityChoice;
  icon: AgentIdentityChoice;
}

export type AgentIdentityPreferences = Partial<
  Record<"codex", AgentIdentityPreference>
>;

export interface CustomAgentConfig {
  id: string;
  name: string;
  rootPath: string;
  enabled?: boolean;
  skillsRelativePath?: string;
  mcpRelativePath?: string;
  pluginsRelativePath?: string;
  rulesRelativePath?: string;
  agentsRelativePath?: string;
  commandsRelativePath?: string;
  configRelativePaths?: string[];
}

export type NetworkProxyMode = "system" | "direct" | "manual";

export type NetworkProxyProtocol = "http" | "https" | "socks5";

export type CloseAction = "ask" | "minimize" | "exit";

export interface NetworkProxySettings {
  mode: NetworkProxyMode;
  protocol: NetworkProxyProtocol;
  host: string;
  port: number;
  username: string;
  password: string;
  bypass: string;
}

export const STARTUP_FOLDER_MODES = ["default", "last", "pinned"] as const;
export type StartupFolderMode = (typeof STARTUP_FOLDER_MODES)[number];

export const PROMPT_WORKSPACE_PREFERENCE_KEYS = [
  "startupFolderMode",
  "pinnedStartFolderId",
  "lastActiveFolderId",
  "backupGuideCollapsed",
] as const;

export interface Settings {
  notificationPreferences?: NotificationPreferences;
  theme: Theme;
  language: Language;
  autoSave: boolean;
  tagFilterMode?: "single" | "multi";
  promptTagCatalog?: string[];
  defaultFolderId?: string;
  backgroundImageFileName?: string;
  backgroundImageOpacity?: number;
  backgroundImageBlur?: number;
  builtinAgentOverrides?: Record<string, BuiltinAgentOverrideConfig>;
  agentIdentityPreferences?: AgentIdentityPreferences;
  customPlatformRootPaths?: Record<string, string>;
  customAgents?: CustomAgentConfig[];
  customAgentRootPaths?: string[];
  disabledPlatformIds?: string[];
  customSkillPlatformPaths?: Record<string, string>;
  skillPlatformOrder?: string[];
  skillProjects?: SkillProject[];
  lastManualBackupAt?: string;
  lastManualBackupVersion?: string;
  autoSyncHistory?: AutoSyncHistoryEntry[];
  sync?: SyncSettings;
  device?: DeviceManagementSettings;
  updateChannel?: UpdateChannel;
  // Startup behavior — main process reads these to honor "minimize on launch"
  launchAtStartup?: boolean;
  minimizeOnLaunch?: boolean;
  closeAction?: CloseAction;
  startupFolderMode?: StartupFolderMode;
  pinnedStartFolderId?: string | null;
  lastActiveFolderId?: string | null;
  backupGuideCollapsed?: boolean;
  // GitHub personal access token (optional). Used to authenticate GitHub
  // API calls in the skill store so the user isn't limited to 60 req/h.
  // Never sent to third-party hosts; only attached for api.github.com and
  // raw.githubusercontent.com. See #108.
  githubToken?: string;
  // GitLab instance & credentials (optional). Host defaults to gitlab.com when
  // empty; username defaults to oauth2; token is stored only in the device vault
  // and scoped strictly to the configured GitLab host. See #250.
  gitlabHost?: string;
  gitlabUsername?: string;
  gitlabToken?: string;
  // Global desktop network proxy. Proxy passwords currently use the same
  // settings storage path as WebDAV/S3/AI credentials.
  networkProxy?: NetworkProxySettings;
  // Security
  security?: {
    masterPasswordConfigured: boolean;
    unlocked: boolean;
  };
}

export interface SyncSettings {
  enabled: boolean;
  provider: SyncProviderKind;
  endpoint?: string;
  username?: string;
  password?: string;
  remotePath?: string;
  autoSync?: boolean;
  lastSyncAt?: string;
}

export type SyncProviderKind = "manual" | "webdav" | "self-hosted" | "s3";

export type AutoSyncProviderKind = Exclude<SyncProviderKind, "manual">;

export type AutoSyncReason =
  | "manual"
  | "startup"
  | "startup-resume"
  | "interval";

export type AutoSyncStatus = "success" | "failed" | "skipped";

export interface AutoSyncHistoryEntry {
  id: string;
  provider: AutoSyncProviderKind;
  reason: AutoSyncReason;
  status: AutoSyncStatus;
  startedAt: string;
  finishedAt: string;
  message: string;
  localChanged?: boolean;
}

export interface DeviceManagementSettings {
  syncCadence?: "manual" | "15m" | "1h" | "1d";
  storeAutoSync?: boolean;
  storeSyncCadence?: "manual" | "1h" | "1d";
}

export type Theme = "light" | "dark" | "system";
export type Language = "en" | "zh" | "zh-TW" | "ja" | "fr" | "de" | "es";
export type UpdateChannel = "stable" | "preview";

export const DEFAULT_LAUNCH_AT_STARTUP = false;
export const DEFAULT_MINIMIZE_ON_LAUNCH = true;

export const DEFAULT_NETWORK_PROXY_SETTINGS: NetworkProxySettings = {
  mode: "system",
  protocol: "http",
  host: "",
  port: 7890,
  username: "",
  password: "",
  bypass: "<local>,localhost,127.0.0.1,::1",
};

export const DEFAULT_DISABLED_PLATFORM_IDS: readonly string[] = Object.freeze([
  "gemini",
]);

export const DEFAULT_SETTINGS: Settings = {
  theme: "system",
  language: "zh",
  autoSave: true,
  tagFilterMode: "multi",
  promptTagCatalog: [],
  startupFolderMode: "default",
  pinnedStartFolderId: null,
  lastActiveFolderId: null,
  backupGuideCollapsed: false,
  backgroundImageOpacity: 0.22,
  backgroundImageBlur: 14,
  builtinAgentOverrides: {},
  customPlatformRootPaths: {},
  customAgents: [],
  customAgentRootPaths: [],
  disabledPlatformIds: [...DEFAULT_DISABLED_PLATFORM_IDS],
  customSkillPlatformPaths: {},
  skillPlatformOrder: [],
  skillProjects: [],
  sync: {
    enabled: false,
    provider: "manual",
    autoSync: false,
  },
  device: {
    syncCadence: "manual",
    storeAutoSync: true,
    storeSyncCadence: "1d",
  },
  updateChannel: "stable",
  networkProxy: DEFAULT_NETWORK_PROXY_SETTINGS,
};
