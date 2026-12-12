import { useState, useRef, memo } from "react";
import type { ReactNode } from "react";
import { EyeIcon, EyeOffIcon, XIcon, AlertTriangleIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Select } from "../ui/Select";
import { getShortcutKey } from "../../services/shortcut-key";
import { useSettingsSearchTarget } from "./settings-search-target";

export const SHORTCUT_KEY_CLASS_NAME =
  "w-36 h-9 shrink-0 px-2.5 text-center font-sans text-xs font-medium rounded-md border text-foreground";

export function ShortcutSettingRow({
  label,
  feedback,
  children,
}: {
  label: string;
  feedback?: ReactNode;
  children: ReactNode;
}): JSX.Element {
  const { ref, highlighted } = useSettingsSearchTarget(label);
  return (
    <div
      ref={ref}
      tabIndex={highlighted ? -1 : undefined}
      data-setting-target={highlighted || undefined}
      className={`flex flex-wrap items-center justify-between gap-x-4 gap-y-3 px-4 py-3 border-b border-border/50 last:border-0 transition-colors hover:bg-muted/10 ${highlighted ? "rounded-lg ring-2 ring-inset ring-primary/50 outline-none" : ""}`}
    >
      <div className="flex-1 min-w-[12rem]">
        <div className="text-sm font-medium text-foreground">{label}</div>
        {feedback}
      </div>
      {children}
    </div>
  );
}

// Settings section component - flattened design
// 设置区块组件 - 扁平化设计
export function SettingSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const { ref, highlighted } = useSettingsSearchTarget(title);
  return (
    <div
      ref={ref}
      tabIndex={highlighted ? -1 : undefined}
      data-setting-target={highlighted || undefined}
      className={`relative space-y-3 ${highlighted ? "rounded-lg ring-2 ring-primary/50 outline-none" : ""}`}
    >
      <h3 className="text-sm font-medium text-muted-foreground">{title}</h3>
      <div className="app-settings-card">{children}</div>
    </div>
  );
}

// Settings item component
// 设置项组件
export function SettingItem({
  label,
  description,
  status,
  children,
}: {
  label: string;
  description?: string;
  status?: string;
  children: ReactNode;
}) {
  const { ref, highlighted } = useSettingsSearchTarget(label);
  return (
    <div
      ref={ref}
      tabIndex={highlighted ? -1 : undefined}
      data-setting-target={highlighted || undefined}
      className={`flex items-center justify-between px-4 py-3 border-b border-border/70 last:border-0 transition-colors hover:bg-muted/20 ${highlighted ? "rounded-lg ring-2 ring-inset ring-primary/50 outline-none" : ""}`}
    >
      <div className="pr-4">
        <div className="text-sm font-medium">{label}</div>
        {description && (
          <div className="text-xs text-muted-foreground mt-0.5">
            {description}
          </div>
        )}
        {status && (
          <div className="text-xs text-muted-foreground mt-0.5">{status}</div>
        )}
      </div>
      {children}
    </div>
  );
}

// Toggle switch component
// 开关组件
interface ToggleSwitchProps {
  checked?: boolean;
  onChange?: (checked: boolean) => void;
  defaultChecked?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}

export function ToggleSwitch({
  checked,
  onChange,
  defaultChecked = false,
  disabled = false,
  ariaLabel,
}: ToggleSwitchProps) {
  const [internalChecked, setInternalChecked] = useState(defaultChecked);
  const isControlled = checked !== undefined;
  const isChecked = isControlled ? checked : internalChecked;

  const handleClick = () => {
    if (disabled) {
      return;
    }
    const newValue = !isChecked;
    if (!isControlled) {
      setInternalChecked(newValue);
    }
    onChange?.(newValue);
  };

  return (
    <button
      type="button"
      role="switch"
      aria-checked={isChecked}
      aria-label={ariaLabel}
      onClick={handleClick}
      disabled={disabled}
      className={`relative w-12 h-7 rounded-full transition-all duration-base flex-shrink-0 border-2 ${
        isChecked
          ? "bg-primary border-primary"
          : "bg-muted border-border dark:bg-primary/20 dark:border-primary/40"
      } ${disabled ? "opacity-50 cursor-not-allowed" : ""}`}
    >
      <span
        className={`absolute top-0.5 w-5 h-5 rounded-full transition-all duration-base ${
          isChecked
            ? "left-[22px] bg-white"
            : "left-0.5 bg-muted-foreground/50 dark:bg-primary/60"
        }`}
      />
    </button>
  );
}

// Reusable password input component - wrapped with React.memo for performance
// 可复用的密码输入组件 - 使用 React.memo 包装以提升性能
export const PasswordInput = memo(function PasswordInput({
  value,
  onChange,
  placeholder,
  className = "",
  disabled = false,
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const [show, setShow] = useState(false);
  const { t } = useTranslation();

  return (
    <div className="relative">
      <input
        type={show ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        aria-label={ariaLabel}
        className={`w-full h-10 px-3 pr-10 rounded-lg app-settings-input text-sm placeholder:text-muted-foreground/60 ${className}`}
      />
      <button
        type="button"
        aria-label={
          show
            ? t("common.hidePassword", "Hide password")
            : t("common.showPassword", "Show password")
        }
        aria-pressed={show}
        onClick={() => setShow(!show)}
        disabled={disabled}
        className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
      >
        {show ? (
          <EyeOffIcon aria-hidden="true" className="w-4 h-4" />
        ) : (
          <EyeIcon aria-hidden="true" className="w-4 h-4" />
        )}
      </button>
    </div>
  );
});

// Shortcut input component - wrapped with React.memo for performance
// 快捷键输入组件 - 使用 React.memo 包装以提升性能
export const ShortcutItem = memo(function ShortcutItem({
  label,
  shortcut,
  onShortcutChange,
  onClear,
  conflict,
  mode,
  onModeChange,
}: {
  label: string;
  shortcut: string;
  onShortcutChange: (shortcut: string) => void;
  onClear: () => void;
  conflict?: string;
  mode?: "global" | "local";
  onModeChange?: (mode: "global" | "local") => void;
}) {
  const { t } = useTranslation();
  const [recording, setRecording] = useState(false);
  const [tempKeys, setTempKeys] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  const formatShortcut = (shortcut: string) => {
    if (!shortcut) return t("settings.notSet");
    return shortcut
      .replace(
        "CommandOrControl",
        navigator.platform.includes("Mac") ? "⌘" : "Ctrl",
      )
      .replace("Control", navigator.platform.includes("Mac") ? "⌃" : "Ctrl")
      .replace("Alt", navigator.platform.includes("Mac") ? "⌥" : "Alt")
      .replace("Shift", navigator.platform.includes("Mac") ? "⇧" : "Shift")
      .replace("Meta", "⌘")
      .replace(/\+/g, " + ");
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!recording) return;
    e.preventDefault();
    e.stopPropagation();

    const keys: string[] = [];
    if (e.metaKey || e.ctrlKey) keys.push("CommandOrControl");
    if (e.altKey) keys.push("Alt");
    if (e.shiftKey) keys.push("Shift");

    const key = getShortcutKey(e);
    if (!["CONTROL", "ALT", "SHIFT", "META"].includes(key)) {
      keys.push(key === " " ? "Space" : key);
    }

    setTempKeys(keys);

    // Finish recording when there are modifiers and a regular key
    // 如果有修饰键和普通键，完成录制
    if (
      keys.length >= 2 &&
      !["CONTROL", "ALT", "SHIFT", "META"].includes(key)
    ) {
      const shortcutStr = keys.join("+");
      setRecording(false);
      setTempKeys([]);
      onShortcutChange(shortcutStr);
    }
  };

  const handleBlur = () => {
    setRecording(false);
    setTempKeys([]);
  };

  return (
    <ShortcutSettingRow
      label={label}
      feedback={
        conflict && (
          <div className="text-xs text-red-500 mt-2 flex items-center gap-1.5 font-medium">
            <AlertTriangleIcon aria-hidden="true" className="w-3.5 h-3.5" />
            {t("settings.conflictWith", { key: conflict })}
          </div>
        )
      }
    >
      <div className="ml-auto flex items-center gap-2 flex-shrink-0">
        {mode && onModeChange && (
          <div className="w-24">
            <Select
              value={mode}
              onChange={(value) => onModeChange(value as "global" | "local")}
              options={[
                { value: "global", label: t("settings.shortcutModeGlobal") },
                { value: "local", label: t("settings.shortcutModeLocal") },
              ]}
              ariaLabel={t("settings.shortcutMode")}
              triggerClassName="flex h-9 w-full items-center justify-between gap-2 rounded-md border border-border bg-muted px-2.5 text-xs text-left transition-colors hover:bg-muted/80 focus:outline-none focus:ring-2 focus:ring-primary/30"
            />
          </div>
        )}
        <input
          ref={inputRef}
          type="text"
          readOnly
          aria-label={t("settings.shortcutInputLabel", { key: label })}
          value={
            recording
              ? tempKeys.length > 0
                ? formatShortcut(tempKeys.join("+"))
                : t("settings.pressKeys")
              : formatShortcut(shortcut)
          }
          onFocus={() => setRecording(true)}
          onBlur={handleBlur}
          onKeyDown={handleKeyDown}
          className={`${SHORTCUT_KEY_CLASS_NAME} cursor-pointer transition-colors ${
            recording
              ? "border-primary ring-2 ring-primary/20 bg-primary/5 text-primary"
              : "app-settings-input hover:bg-accent/70 hover:text-accent-foreground"
          }`}
        />
        <div className="w-8 flex justify-center">
          {shortcut && (
            <button
              type="button"
              onClick={onClear}
              aria-label={t("settings.clearShortcutFor", { key: label })}
              className="p-2 rounded-full hover:bg-muted text-muted-foreground hover:text-destructive transition-colors"
              title={t("settings.clearShortcutFor", { key: label })}
            >
              <XIcon className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </ShortcutSettingRow>
  );
});
