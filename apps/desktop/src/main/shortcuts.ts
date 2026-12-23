import { globalShortcut, BrowserWindow, ipcMain, app } from 'electron';
import path from 'path';
import fs from 'fs';
import { getConfigDir } from './runtime-paths';

// Shortcut config storage path
// 快捷键配置存储路径
const getLegacyShortcutsPath = () => path.join(app.getPath('userData'), 'shortcuts.json');
const getLegacyShortcutModePath = () => path.join(app.getPath('userData'), 'shortcut-mode.json');
const getConfiguredShortcutsPath = () => path.join(getConfigDir(), 'shortcuts.json');
const getConfiguredShortcutModePath = () =>
  path.join(getConfigDir(), 'shortcut-mode.json');
const getShortcutsPath = () => {
  const configPath = getConfiguredShortcutsPath();
  return fs.existsSync(configPath) ? configPath : getLegacyShortcutsPath();
};
const getShortcutModePath = () => {
  const configPath = getConfiguredShortcutModePath();
  return fs.existsSync(configPath) ? configPath : getLegacyShortcutModePath();
};

// Default shortcut configuration
// 默认快捷键配置
// Notes: prefer uncommon combos to avoid conflicts with system/common shortcuts
// 注意：使用不常用的组合键，避免与系统和常用应用冲突
// - Avoid Cmd/Ctrl+N (new), Cmd/Ctrl+F (find), Cmd/Ctrl+, (settings), etc.
// - 避免 Cmd/Ctrl+N (新建)、Cmd/Ctrl+F (搜索)、Cmd/Ctrl+, (设置) 等常用快捷键
// - Use Alt/Option combos to reduce conflicts
// - 使用 Alt/Option 组合键更不容易冲突
const DEFAULT_SHORTCUTS: Record<string, string> = {
  showApp: 'Alt+Shift+P',           // Show/hide app
                                   // 显示/隐藏应用
  quickPicker: 'Alt+Shift+Space',   // Quick Picker floating panel
                                   // 轻量悬浮快速呼出面板
  newPrompt: 'Alt+Shift+N',         // Create new prompt
                                   // 新建 Prompt
  search: 'Alt+Shift+F',            // Search
                                   // 搜索
  settings: 'Alt+Shift+S',          // Open settings
                                   // 打开设置
};
const DEFAULT_SHORTCUT_MODES: Record<string, 'global' | 'local'> = {
  showApp: 'global',
  quickPicker: 'global',
  newPrompt: 'local',
  search: 'local',
  settings: 'local',
};

// Current shortcut configuration
// 当前快捷键配置
let currentShortcuts: Record<string, string> = { ...DEFAULT_SHORTCUTS };

// Current shortcut modes: 'global' (system-wide) or 'local' (only when app is focused)
// 当前快捷键模式：'global' (全局) 或 'local' (仅在应用聚焦时)
// Default: showApp is global, others are local to avoid conflicts
// 默认：showApp 为全局，其他为局部以避免冲突
let shortcutModes: Record<string, 'global' | 'local'> = {
  ...DEFAULT_SHORTCUT_MODES,
};

type ShortcutWindow = Pick<
  BrowserWindow,
  'isMinimized' | 'restore' | 'isVisible' | 'show' | 'hide' | 'focus'
>;

type DispatchableMainWindow = ShortcutWindow & {
  isDestroyed?: () => boolean;
  webContents: {
    isDestroyed?: () => boolean;
    send: (channel: string, ...args: unknown[]) => void;
  };
};

export interface ShortcutWindowTargets {
  getMainWindow: () => DispatchableMainWindow | null;
  toggleQuickPicker: () => void | Promise<void>;
  emitMainWindowVisibility?: (isVisible: boolean) => void;
}

let configuredWindowTargets: ShortcutWindowTargets | null = null;

/**
 * 显式注入主窗口与 Quick Picker 浮窗的分派目标，避免多窗共存时误取 `BrowserWindow.getAllWindows()[0]`。
 *
 * @param targets - 主窗口读取器、Quick Picker 切换回调与可选主窗可见性同步回调；传 `null` 恢复默认回退
 * @throws {never} 本函数仅更新模块内目标引用，不抛出异常
 */
export function configureShortcutWindowTargets(
  targets: ShortcutWindowTargets | null,
): void {
  configuredWindowTargets = targets;
}

/**
 * 解析主窗口实例：优先使用显式注入的 `getMainWindow`，仅在未注入的旧测试环境下回退到窗口列表首项。
 *
 * @returns 可用的主窗口实例；不可用或已销毁时返回 `null`
 * @throws {never} 本函数不抛出异常
 */
function resolveMainWindowForShortcut(): DispatchableMainWindow | null {
  if (configuredWindowTargets) {
    const mainWin = configuredWindowTargets.getMainWindow();
    if (!mainWin) {
      return null;
    }
    if (typeof mainWin.isDestroyed === 'function' && mainWin.isDestroyed()) {
      return null;
    }
    return mainWin;
  }

  const windows = BrowserWindow.getAllWindows();
  if (windows.length === 0) {
    return null;
  }

  const fallbackWin = windows[0] as unknown as DispatchableMainWindow;
  if (
    typeof fallbackWin.isDestroyed === 'function' &&
    fallbackWin.isDestroyed()
  ) {
    return null;
  }
  return fallbackWin;
}

export function toggleWindowForShowApp(
  win: ShortcutWindow,
  onVisibilityChange?: (isVisible: boolean) => void,
): void {
  if (win.isMinimized()) {
    win.restore();
    win.show();
    win.focus();
    onVisibilityChange?.(true);
    return;
  }

  if (win.isVisible()) {
    win.hide();
    onVisibilityChange?.(false);
    return;
  }

  win.show();
  win.focus();
  onVisibilityChange?.(true);
}

/**
 * Load shortcut configuration
 * 加载快捷键配置
 */
function loadShortcuts(): Record<string, string> {
  try {
    const shortcutsPath = getShortcutsPath();
    if (fs.existsSync(shortcutsPath)) {
      const data = fs.readFileSync(shortcutsPath, 'utf-8');
      return { ...DEFAULT_SHORTCUTS, ...JSON.parse(data) };
    }
  } catch (error) {
    console.error('Failed to load shortcuts:', error);
  }
  return { ...DEFAULT_SHORTCUTS };
}

/**
 * Load shortcut modes
 * 加载快捷键模式
 */
function loadShortcutModes(): Record<string, 'global' | 'local'> {
  try {
    const modePath = getShortcutModePath();
    if (fs.existsSync(modePath)) {
      const data = fs.readFileSync(modePath, 'utf-8');
      const parsed = JSON.parse(data);
      return normalizeShortcutModes(parsed);
    }
  } catch (error) {
    console.error('Failed to load shortcut modes:', error);
  }
  return { ...DEFAULT_SHORTCUT_MODES };
}

function normalizeShortcutModes(value: unknown): Record<string, 'global' | 'local'> {
  const normalized: Record<string, 'global' | 'local'> = {
    ...DEFAULT_SHORTCUT_MODES,
  };

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return normalized;
  }

  const input = value as Record<string, unknown>;
  for (const action of Object.keys(DEFAULT_SHORTCUT_MODES)) {
    const mode = input[action];
    if (mode === 'global' || mode === 'local') {
      normalized[action] = mode;
    }
  }

  return normalized;
}

/**
 * Save shortcut configuration
 * 保存快捷键配置
 */
function saveShortcuts(shortcuts: Record<string, string>): boolean {
  try {
    const shortcutsPath = getConfiguredShortcutsPath();
    fs.mkdirSync(path.dirname(shortcutsPath), { recursive: true });
    fs.writeFileSync(shortcutsPath, JSON.stringify(shortcuts, null, 2));
    return true;
  } catch (error) {
    console.error('Failed to save shortcuts:', error);
    return false;
  }
}

/**
 * Save shortcut modes
 * 保存快捷键模式
 */
function saveShortcutModes(modes: Record<string, 'global' | 'local'>): boolean {
  try {
    const modePath = getConfiguredShortcutModePath();
    fs.mkdirSync(path.dirname(modePath), { recursive: true });
    fs.writeFileSync(modePath, JSON.stringify(modes, null, 2));
    return true;
  } catch (error) {
    console.error('Failed to save shortcut modes:', error);
    return false;
  }
}

/**
 * Register a single global shortcut
 * 注册单个全局快捷键
 */
function registerSingleShortcut(action: string, accelerator: string): boolean {
  if (!accelerator) {
    return false;
  }

  try {
    const success = globalShortcut.register(accelerator, () => {
      if (action === 'quickPicker') {
        if (configuredWindowTargets) {
          void Promise.resolve(
            configuredWindowTargets.toggleQuickPicker(),
          ).catch((error: unknown) => {
            console.error('Failed to toggle Quick Picker via shortcut:', error);
          });
        }
        return;
      }

      const win = resolveMainWindowForShortcut();
      if (!win) {
        return;
      }

      // 如果是显示应用快捷键，切换主窗口显示状态
      if (action === 'showApp') {
        toggleWindowForShowApp(win, (isVisible) => {
          if (configuredWindowTargets?.emitMainWindowVisibility) {
            configuredWindowTargets.emitMainWindowVisibility(isVisible);
            return;
          }
          if (
            typeof win.webContents.isDestroyed !== 'function' ||
            !win.webContents.isDestroyed()
          ) {
            win.webContents.send('window:visibility-changed', isVisible);
          }
        });
      }

      // 发送快捷键触发事件到主窗口渲染进程
      if (
        typeof win.webContents.isDestroyed !== 'function' ||
        !win.webContents.isDestroyed()
      ) {
        win.webContents.send('shortcut:triggered', action);
      }
    });

    if (!success) {
      console.warn(`Failed to register shortcut: ${accelerator} for action: ${action}`);
    }
    return success;
  } catch (error) {
    console.error(`Error registering shortcut ${accelerator}:`, error);
    return false;
  }
}

/**
 * Register all global shortcuts (only if mode is 'global' for that shortcut)
 * 注册全局快捷键（仅当该快捷键模式为 'global' 时）
 */
export function registerShortcuts(): void {
  // Load saved shortcut configuration
  // 加载保存的快捷键配置
  currentShortcuts = loadShortcuts();
  shortcutModes = loadShortcutModes();
  
  // Unregister all existing shortcuts
  // 注销所有现有快捷键
  globalShortcut.unregisterAll();
  
  // Register each shortcut
  // 注册每个快捷键
  for (const [action, accelerator] of Object.entries(currentShortcuts)) {
    if (accelerator) {
      // Check mode for this shortcut
      // 检查该快捷键的模式
      const mode = shortcutModes[action] || 'local'; // Default to local for safety / 默认为 local
      if (mode === 'global') {
        registerSingleShortcut(action, accelerator);
      }
    }
  }
}

/**
 * Unregister all global shortcuts
 * 注销所有全局快捷键
 */
export function unregisterShortcuts(): void {
  globalShortcut.unregisterAll();
}

/**
 * Send shortcut event to renderer process
 * 发送快捷键事件到渲染进程
 */
export function sendShortcutToRenderer(channel: string): void {
  const win = BrowserWindow.getFocusedWindow();
  if (win) {
    win.webContents.send(channel);
  }
}

/**
 * Get current shortcut modes
 * 获取当前快捷键模式
 */
export function getShortcutModes(): Record<string, 'global' | 'local'> {
  return shortcutModes;
}

/**
 * Get current shortcuts configuration
 * 获取当前快捷键配置
 */
export function getCurrentShortcuts(): Record<string, string> {
  return currentShortcuts;
}

/**
 * Register shortcut-related IPC handlers
 * 注册快捷键相关的 IPC 处理程序
 */
export function registerShortcutsIPC(): void {
  // Get shortcut configuration
  // 获取快捷键配置
  ipcMain.handle('shortcuts:get', () => {
    return currentShortcuts;
  });

  // Set shortcut configuration
  // 设置快捷键配置
  ipcMain.handle('shortcuts:set', (_event, shortcuts: Record<string, string>) => {
    currentShortcuts = shortcuts;
    const saved = saveShortcuts(shortcuts);
    
    // Re-register shortcuts (only if global mode)
    // 重新注册快捷键（仅当全局模式时）
    globalShortcut.unregisterAll();
    
    for (const [action, accelerator] of Object.entries(shortcuts)) {
      if (accelerator) {
        const mode = shortcutModes[action] || 'local';
        if (mode === 'global') {
          registerSingleShortcut(action, accelerator);
        }
      }
    }

    // Broadcast update to all windows (for local shortcut handling)
    // 广播更新给所有窗口（用于局部快捷键处理）
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('shortcuts:updated', shortcuts);
      }
    });
    
    return saved;
  });

  // Set shortcut modes
  // 设置快捷键模式
  ipcMain.on('shortcuts:setMode', (_event, modes: Record<string, 'global' | 'local'>) => {
    shortcutModes = normalizeShortcutModes(modes);
    saveShortcutModes(shortcutModes);
    
    // Re-register shortcuts based on mode
    // 根据模式重新注册快捷键
    globalShortcut.unregisterAll();
    
    for (const [action, accelerator] of Object.entries(currentShortcuts)) {
      if (accelerator) {
        const mode = shortcutModes[action] || 'local';
        if (mode === 'global') {
          registerSingleShortcut(action, accelerator);
        }
      }
    }
  });

  // Get shortcut modes
  // 获取快捷键模式
  ipcMain.handle('shortcuts:getMode', () => {
    return shortcutModes;
  });
}
