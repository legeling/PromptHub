import {
  DEFAULT_LAUNCH_AT_STARTUP,
  DEFAULT_MINIMIZE_ON_LAUNCH,
  type CloseAction,
} from "@prompthub/shared/types";

export const HIDDEN_LAUNCH_ARG = "--hidden";

export type LoginItemSyncSource = "background-reconcile" | "user-action";

export interface LoginItemSettingsPayload {
  openAtLogin: boolean;
  openAsHidden?: boolean;
  path?: string;
  args: string[];
  enabled?: boolean;
}

export interface OsLaunchItemEntry {
  name?: string;
  path?: string;
  args?: readonly string[];
  scope?: string;
  enabled?: boolean;
}

export interface OsLoginItemSnapshot {
  openAtLogin?: boolean;
  openAsHidden?: boolean;
  wasOpenedAsHidden?: boolean;
  wasOpenedAtLogin?: boolean;
  executableWillLaunchAtLogin?: boolean;
  launchItems?: readonly OsLaunchItemEntry[];
}

export interface LoginItemQueryOptions {
  path?: string;
  args?: string[];
}

export interface AutoLaunchSyncResult {
  applied: boolean;
  skippedReason?:
    | "non-packaged-or-e2e"
    | "packaged-smoke"
    | "invalid-input"
    | "already-synced";
  error?: string;
  settings?: LoginItemSettingsPayload;
}

export interface BuildLoginItemSettingsOptions {
  enabled: boolean;
  minimizeOnLaunch: boolean;
  platform: NodeJS.Platform;
  execPath: string;
  winEnabled?: boolean;
}

export interface SyncLoginItemOptions extends BuildLoginItemSettingsOptions {
  isPackaged: boolean;
  isE2E: boolean;
  isPackagedSmoke?: boolean;
  source?: LoginItemSyncSource;
  getLoginItemSettings?: (
    options?: LoginItemQueryOptions,
  ) => OsLoginItemSnapshot;
  setLoginItemSettings: (settings: LoginItemSettingsPayload) => void;
  logger?: Pick<Console, "error" | "warn">;
}

export interface OsLoginLaunchSignals {
  wasOpenedAsHidden: boolean;
  wasOpenedAtLogin: boolean;
}

export interface StartupVisibilityInput extends OsLoginLaunchSignals {
  argv: readonly string[];
  isE2E: boolean;
  minimizeOnLaunch: boolean;
}

export interface TrayLifecycleInput {
  platform: NodeJS.Platform;
  minimizeToTray: boolean;
  closeAction: CloseAction;
  launchAtStartup: boolean;
  minimizeOnLaunch: boolean;
  windowHidden: boolean;
}

function normalizeWindowsPath(rawPath: string | undefined): string {
  if (!rawPath) {
    return "";
  }
  const trimmed = rawPath.trim().replace(/^"+|"+$/gu, "");
  return trimmed.replace(/\//gu, "\\").toLowerCase();
}

function argsEqual(
  actual: readonly string[] | undefined,
  expected: readonly string[],
): boolean {
  const normalizedActual = actual ?? [];
  if (normalizedActual.length !== expected.length) {
    return false;
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (normalizedActual[index] !== expected[index]) {
      return false;
    }
  }
  return true;
}

function findMatchingWindowsLaunchItems(
  launchItems: readonly OsLaunchItemEntry[] | undefined,
  execPath: string,
): OsLaunchItemEntry[] {
  if (!Array.isArray(launchItems)) {
    return [];
  }
  const normalizedTarget = normalizeWindowsPath(execPath);
  if (!normalizedTarget) {
    return [];
  }
  const matches: OsLaunchItemEntry[] = [];
  for (const item of launchItems) {
    if (item.scope && item.scope !== "user") {
      continue;
    }
    if (normalizeWindowsPath(item.path) === normalizedTarget) {
      matches.push(item);
    }
  }
  return matches;
}

function readWindowsReconcileSnapshot(
  getLoginItemSettings:
    | ((options?: LoginItemQueryOptions) => OsLoginItemSnapshot)
    | undefined,
  execPath: string,
  args: string[],
  logger: Pick<Console, "warn">,
): OsLoginItemSnapshot | null {
  if (!getLoginItemSettings) {
    return null;
  }
  try {
    return getLoginItemSettings({ path: execPath, args });
  } catch (error) {
    let message = String(error);
    if (error instanceof Error) {
      message = error.message;
    }
    logger.warn(
      "Failed to inspect existing Windows login item settings before reconcile:",
      message,
    );
    return null;
  }
}

/**
 * 构造跨平台 Electron 登录自启参数：
 * - Windows 显式传入 `path` 与 `args`（开启且勾选最小化时传 `["--hidden"]`，其余清空为 `[]`），
 *   并在需要保留任务管理器禁用态或显式启用时传递 `enabled`；
 * - macOS / 其他平台保留 `openAsHidden` 与 `args`，确保各版本系统行为一致。
 *
 * @param options - 登录项配置参数
 * @returns 规范化后的 `app.setLoginItemSettings` 参数对象
 */
export function buildLoginItemSettings(
  options: BuildLoginItemSettingsOptions,
): LoginItemSettingsPayload {
  const startHidden = options.enabled && options.minimizeOnLaunch;
  let args: string[] = [];
  if (startHidden) {
    args = [HIDDEN_LAUNCH_ARG];
  }
  if (options.platform === "win32") {
    const payload: LoginItemSettingsPayload = {
      openAtLogin: options.enabled,
      path: options.execPath,
      args,
    };
    if (typeof options.winEnabled === "boolean") {
      payload.enabled = options.winEnabled;
    }
    return payload;
  }
  return {
    openAtLogin: options.enabled,
    openAsHidden: startHidden,
    args,
  };
}

/**
 * 同步操作系统开机自启登录项：
 * - 非打包开发态、E2E 及打包冒烟模式自动跳过，绝不污染宿主机真实启动项；
 * - Windows 后台冷启对账（`source: "background-reconcile"`）会先读取本应用现有登录项：
 *   若已被用户在任务管理器禁用（`enabled: false`），绝不擅自重新启用；若现有路径/参数/状态已一致则跳过写入；
 * - 用户显式切换设置页开关（`source: "user-action"`）按用户意图直接生效并在 Windows 开启时显式传 `enabled: true`。
 *
 * @param options - 同步选项及 OS 登录项读写函数
 * @returns 包含执行状态、跳过原因或错误信息的回执对象
 */
export function syncLoginItemSettings(
  options: SyncLoginItemOptions,
): AutoLaunchSyncResult {
  if (options.isPackagedSmoke === true) {
    return {
      applied: false,
      skippedReason: "packaged-smoke",
    };
  }
  if (!options.isPackaged || options.isE2E) {
    return {
      applied: false,
      skippedReason: "non-packaged-or-e2e",
    };
  }
  const source: LoginItemSyncSource = options.source ?? "user-action";
  const logger = options.logger ?? console;
  let winEnabled: boolean | undefined;
  if (options.platform === "win32" && source === "user-action" && options.enabled) {
    winEnabled = true;
  }
  let settings = buildLoginItemSettings({
    enabled: options.enabled,
    minimizeOnLaunch: options.minimizeOnLaunch,
    platform: options.platform,
    execPath: options.execPath,
    winEnabled,
  });

  if (options.platform === "win32" && source === "background-reconcile") {
    const snapshot = readWindowsReconcileSnapshot(
      options.getLoginItemSettings,
      options.execPath,
      settings.args,
      logger,
    );
    if (snapshot) {
      const matchingItems = findMatchingWindowsLaunchItems(
        snapshot.launchItems,
        options.execPath,
      );
      if (options.enabled) {
        const disabledItem = matchingItems.find(
          (item) => item.enabled === false,
        );
        const exactMatch = matchingItems.find((item) =>
          argsEqual(item.args, settings.args),
        );
        if (disabledItem) {
          settings = buildLoginItemSettings({
            enabled: options.enabled,
            minimizeOnLaunch: options.minimizeOnLaunch,
            platform: options.platform,
            execPath: options.execPath,
            winEnabled: false,
          });
          if (
            exactMatch &&
            exactMatch.enabled === false &&
            matchingItems.length === 1
          ) {
            return {
              applied: false,
              skippedReason: "already-synced",
              settings,
            };
          }
        } else if (
          (exactMatch &&
            exactMatch.enabled !== false &&
            matchingItems.length === 1) ||
          (matchingItems.length === 0 &&
            snapshot.openAtLogin === true &&
            snapshot.executableWillLaunchAtLogin === true)
        ) {
          return {
            applied: false,
            skippedReason: "already-synced",
            settings,
          };
        }
      } else if (
        matchingItems.length === 0 &&
        snapshot.openAtLogin !== true &&
        snapshot.executableWillLaunchAtLogin !== true
      ) {
        return {
          applied: false,
          skippedReason: "already-synced",
          settings,
        };
      }
    }
  }

  try {
    options.setLoginItemSettings(settings);
    return {
      applied: true,
      settings,
    };
  } catch (error) {
    let message = String(error);
    if (error instanceof Error) {
      message = error.message;
    }
    logger.error(
      "app:setAutoLaunch failed to apply login item settings:",
      message,
    );
    return {
      applied: false,
      error: message,
      settings,
    };
  }
}

/**
 * 安全读取操作系统提供的登录自启信号，在缺少登录项服务的环境下回退为 `false`。
 *
 * @param readLoginItemSettings - 读取 `app.getLoginItemSettings()` 的回调
 * @param logger - 可选警告日志输出器
 * @returns OS 登录自启隐藏与自动登录信号
 */
export function readOsLoginLaunchSignals(
  readLoginItemSettings: () => OsLoginItemSnapshot,
  logger: Pick<Console, "warn"> = console,
): OsLoginLaunchSignals {
  try {
    const loginSettings = readLoginItemSettings();
    return {
      wasOpenedAsHidden: loginSettings.wasOpenedAsHidden === true,
      wasOpenedAtLogin: loginSettings.wasOpenedAtLogin === true,
    };
  } catch (error) {
    let message = String(error);
    if (error instanceof Error) {
      message = error.message;
    }
    logger.warn(
      "Failed to read login item settings; assuming normal manual launch:",
      message,
    );
    return {
      wasOpenedAsHidden: false,
      wasOpenedAtLogin: false,
    };
  }
}

/**
 * 判定应用冷启动时是否应隐藏主窗口进入托盘：
 * - E2E 携带 `--hidden` 时始终保持无头隐藏；
 * - 常规运行仅当由系统登录自启拉起（`--hidden` / `wasOpenedAsHidden` / `wasOpenedAtLogin`）
 *   且 `minimizeOnLaunch` 为 `true` 时静默隐藏；
 * - 普通用户手工双击启动绝不因 `minimizeOnLaunch` 隐藏主窗口。
 *
 * @param input - 启动参数、E2E 标记、OS 登录信号与最小化偏好
 * @returns `true` 表示启动时隐藏主窗口并进入托盘，`false` 表示正常显示主窗口
 */
export function shouldHideWindowOnStartup(
  input: StartupVisibilityInput,
): boolean {
  let hasHiddenArg = false;
  if (Array.isArray(input.argv)) {
    hasHiddenArg = input.argv.includes(HIDDEN_LAUNCH_ARG);
  }
  if (input.isE2E && hasHiddenArg) {
    return true;
  }
  const launchedByAutoStart =
    hasHiddenArg || input.wasOpenedAsHidden || input.wasOpenedAtLogin;
  return launchedByAutoStart && input.minimizeOnLaunch;
}

/**
 * 判定系统托盘图标是否必须保持存活，避免关闭某一设置项时误删其他场景依赖的托盘入口。
 *
 * @param input - 平台、托盘偏好、关闭行为、开机自启配置及窗口隐藏状态
 * @returns `true` 表示应创建或保留托盘，`false` 表示可安全销毁托盘
 */
export function shouldKeepTrayAlive(input: TrayLifecycleInput): boolean {
  if (input.minimizeToTray) {
    return true;
  }
  if (input.windowHidden) {
    return true;
  }
  if (input.platform === "win32" && input.closeAction === "minimize") {
    return true;
  }
  if (input.launchAtStartup && input.minimizeOnLaunch) {
    return true;
  }
  return false;
}

export interface StartupLaunchControllerOptions {
  argv: readonly string[];
  createTray: () => void;
  destroyTray: () => void;
  execPath: string;
  getCloseAction: () => CloseAction;
  getLoginItemSettings: (
    options?: LoginItemQueryOptions,
  ) => OsLoginItemSnapshot;
  getMinimizeToTray: () => boolean;
  isE2E: boolean;
  isPackaged: boolean;
  isPackagedSmoke?: boolean;
  isWindowHidden: () => boolean;
  platform: NodeJS.Platform;
  setLoginItemSettings: (settings: LoginItemSettingsPayload) => void;
}

/**
 * 统一托管主进程启动登录项状态、窗口首显隐藏判定与托盘存活协调。
 *
 * @param options - 平台、Electron API 及托盘回调依赖
 * @returns 登录项同步、首显隐藏判定与托盘刷新控制器
 */
export function createStartupLaunchController(
  options: StartupLaunchControllerOptions,
) {
  let launchAtStartup = DEFAULT_LAUNCH_AT_STARTUP;
  let minimizeOnLaunch = DEFAULT_MINIMIZE_ON_LAUNCH;

  const refreshTray = (): void => {
    if (
      shouldKeepTrayAlive({
        platform: options.platform,
        minimizeToTray: options.getMinimizeToTray(),
        closeAction: options.getCloseAction(),
        launchAtStartup,
        minimizeOnLaunch,
        windowHidden: options.isWindowHidden(),
      })
    ) {
      options.createTray();
    } else {
      options.destroyTray();
    }
  };

  const syncWithSource = (
    enabled: boolean,
    shouldMinimize: boolean,
    source: LoginItemSyncSource,
  ): AutoLaunchSyncResult => {
    launchAtStartup = enabled;
    minimizeOnLaunch = shouldMinimize;
    const result = syncLoginItemSettings({
      enabled,
      minimizeOnLaunch: shouldMinimize,
      isPackaged: options.isPackaged,
      isE2E: options.isE2E,
      isPackagedSmoke: options.isPackagedSmoke,
      source,
      platform: options.platform,
      execPath: options.execPath,
      getLoginItemSettings: options.getLoginItemSettings,
      setLoginItemSettings: options.setLoginItemSettings,
    });
    refreshTray();
    return result;
  };

  const reconcileAutoLaunchOnStartup = (
    enabled: boolean,
    shouldMinimize: boolean,
  ): AutoLaunchSyncResult =>
    syncWithSource(enabled, shouldMinimize, "background-reconcile");

  const syncAutoLaunch = (
    enabled: boolean,
    shouldMinimize: boolean,
  ): AutoLaunchSyncResult =>
    syncWithSource(enabled, shouldMinimize, "user-action");

  const shouldHideOnReadyToShow = (
    persistedMinimizeOnLaunch: boolean,
  ): boolean => {
    minimizeOnLaunch = persistedMinimizeOnLaunch;
    const loginSignals = readOsLoginLaunchSignals(() =>
      options.getLoginItemSettings(),
    );
    return shouldHideWindowOnStartup({
      argv: options.argv,
      isE2E: options.isE2E,
      minimizeOnLaunch: persistedMinimizeOnLaunch,
      wasOpenedAsHidden: loginSignals.wasOpenedAsHidden,
      wasOpenedAtLogin: loginSignals.wasOpenedAtLogin,
    });
  };

  return {
    getState: () => ({ launchAtStartup, minimizeOnLaunch }),
    reconcileAutoLaunchOnStartup,
    refreshTray,
    shouldHideOnReadyToShow,
    syncAutoLaunch,
  };
}
