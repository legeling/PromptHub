import { useState, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useSettingsStore } from "../../stores/settings.store";
import { useToast } from "../ui/Toast";
import { SettingSection, ShortcutItem } from "./shared";
import { ShortcutReference } from "./ShortcutReference";

const DEFAULT_UI_SHORTCUTS: Record<string, string> = {
  showApp: "Alt+Shift+P",
  quickPicker: "Alt+Shift+Space",
  newPrompt: "Alt+Shift+N",
  search: "Alt+Shift+F",
  settings: "Alt+Shift+S",
};

/**
 * 将快捷键动作键映射为对应的本地化展示标签，避免动态拼接不存在的旧键名。
 *
 * @param actionKey - 快捷键动作标识
 * @param t - i18next 翻译函数
 * @returns 展示给用户的动作名称
 * @throws {never} 本函数不抛出异常
 */
function resolveShortcutActionLabel(
  actionKey: string,
  t: (key: string) => string,
): string {
  if (actionKey === "showApp") {
    return t("settings.shortcutShowApp");
  }
  if (actionKey === "quickPicker") {
    return t("quickPicker.shortcutLabel");
  }
  if (actionKey === "newPrompt") {
    return t("settings.shortcutNewPrompt");
  }
  if (actionKey === "search") {
    return t("settings.shortcutSearch");
  }
  if (actionKey === "settings") {
    return t("settings.shortcutSettings");
  }
  return actionKey;
}

export function ShortcutsSettings() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const settings = useSettingsStore();
  const mountedRef = useRef(true);

  // Shortcut state
  // 快捷键状态
  const [shortcuts, setShortcuts] =
    useState<Record<string, string>>(DEFAULT_UI_SHORTCUTS);
  const [shortcutConflicts, setShortcutConflicts] = useState<
    Record<string, string | undefined>
  >({});

  // Load shortcut settings
  // 加载快捷键设置
  useEffect(() => {
    mountedRef.current = true;

    async function loadShortcuts() {
      try {
        const savedShortcuts = await window.electron?.getShortcuts?.();
        if (mountedRef.current && savedShortcuts) {
          setShortcuts(savedShortcuts);
        }
      } catch {
        if (mountedRef.current) {
          showToast(t("settings.shortcutLoadFailed"), "error");
        }
      }
    }

    void loadShortcuts();

    return () => {
      mountedRef.current = false;
    };
  }, [showToast, t]);

  const persistShortcuts = async (
    newShortcuts: Record<string, string>,
    successMessage: string,
  ) => {
    const previousShortcuts = shortcuts;
    setShortcuts(newShortcuts);

    try {
      await window.electron?.setShortcuts?.(newShortcuts);
      if (mountedRef.current) {
        showToast(successMessage, "success");
      }
    } catch {
      if (mountedRef.current) {
        setShortcuts(previousShortcuts);
        showToast(t("settings.shortcutSaveFailed"), "error");
      }
    }
  };

  // Check shortcut conflicts
  // 检查快捷键冲突
  const checkShortcutConflict = (
    key: string,
    shortcut: string,
  ): string | undefined => {
    for (const [k, v] of Object.entries(shortcuts)) {
      if (k !== key && v === shortcut) {
        return k;
      }
    }
    return undefined;
  };

  // Handle shortcut change
  // 处理快捷键更改
  const handleShortcutChange = async (key: string, shortcut: string) => {
    const conflict = checkShortcutConflict(key, shortcut);
    if (conflict) {
      setShortcutConflicts({ ...shortcutConflicts, [key]: conflict });
      showToast(
        t("settings.shortcutConflict", {
          key: resolveShortcutActionLabel(conflict, t),
        }),
        "error",
      );
      return;
    }
    setShortcutConflicts({ ...shortcutConflicts, [key]: undefined });
    const newShortcuts = { ...shortcuts, [key]: shortcut };
    await persistShortcuts(newShortcuts, t("settings.shortcutUpdated"));
  };

  // Clear shortcut
  // 清除快捷键
  const handleShortcutClear = async (key: string) => {
    const newShortcuts = { ...shortcuts, [key]: "" };
    setShortcutConflicts({ ...shortcutConflicts, [key]: undefined });
    await persistShortcuts(newShortcuts, t("settings.shortcutCleared"));
  };

  return (
    <div className="space-y-5">
      <SettingSection title={t("settings.shortcutReference.custom")}>
        <div>
          <ShortcutItem
            label={t("settings.shortcutShowApp")}
            shortcut={shortcuts.showApp || ""}
            onShortcutChange={(shortcut) =>
              handleShortcutChange("showApp", shortcut)
            }
            onClear={() => handleShortcutClear("showApp")}
            conflict={shortcutConflicts.showApp}
            mode={settings.shortcutModes?.showApp || "global"}
            onModeChange={(mode) => settings.setShortcutMode?.("showApp", mode)}
          />
          <ShortcutItem
            label={t("quickPicker.shortcutLabel")}
            shortcut={shortcuts.quickPicker || ""}
            onShortcutChange={(shortcut) =>
              handleShortcutChange("quickPicker", shortcut)
            }
            onClear={() => handleShortcutClear("quickPicker")}
            conflict={shortcutConflicts.quickPicker}
            mode={settings.shortcutModes?.quickPicker || "global"}
            onModeChange={(mode) =>
              settings.setShortcutMode?.("quickPicker", mode)
            }
          />
          <ShortcutItem
            label={t("settings.shortcutNewPrompt")}
            shortcut={shortcuts.newPrompt || ""}
            onShortcutChange={(shortcut) =>
              handleShortcutChange("newPrompt", shortcut)
            }
            onClear={() => handleShortcutClear("newPrompt")}
            conflict={shortcutConflicts.newPrompt}
            mode={settings.shortcutModes?.newPrompt || "local"}
            onModeChange={(mode) =>
              settings.setShortcutMode?.("newPrompt", mode)
            }
          />
          <ShortcutItem
            label={t("settings.shortcutSearch")}
            shortcut={shortcuts.search || ""}
            onShortcutChange={(shortcut) =>
              handleShortcutChange("search", shortcut)
            }
            onClear={() => handleShortcutClear("search")}
            conflict={shortcutConflicts.search}
            mode={settings.shortcutModes?.search || "local"}
            onModeChange={(mode) => settings.setShortcutMode?.("search", mode)}
          />
          <ShortcutItem
            label={t("settings.shortcutSettings")}
            shortcut={shortcuts.settings || ""}
            onShortcutChange={(shortcut) =>
              handleShortcutChange("settings", shortcut)
            }
            onClear={() => handleShortcutClear("settings")}
            conflict={shortcutConflicts.settings}
            mode={settings.shortcutModes?.settings || "local"}
            onModeChange={(mode) =>
              settings.setShortcutMode?.("settings", mode)
            }
          />
        </div>
      </SettingSection>
      <ShortcutReference />
    </div>
  );
}
