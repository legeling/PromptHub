import { useState, type ReactElement } from "react";
import { AlertTriangleIcon, FolderOpenIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "../ui/Button";
import { revealRuleFile, type RuleOpenPath } from "./rule-open-location";

/** 规则覆写提示条入参。 */
export interface RuleOverrideNoticeBannerProps {
  /** 当前展示的规则文件名（如 `AGENTS.md`）。 */
  ruleFileName: string;
  /** 同目录中优先级更高的覆盖规则文件名（如 `AGENTS.override.md`）。 */
  overriddenByFileName?: string;
  /** 同目录覆盖规则文件的只读绝对路径（供「打开所在位置」定位）。 */
  overrideRulePath?: string;
  /** 可选自定义路径打开实现（默认使用 `window.electron?.openPath`）。 */
  openPath?: RuleOpenPath;
  /** 打开路径失败时的提示回调。 */
  onOpenError?: (message: string) => void;
  /** 可选外层布局补充类名。 */
  className?: string;
}

/**
 * 当同目录存在更高优先级的覆盖规则文件（如 Codex / Pi 的 `AGENTS.override.md`）时，
 * 渲染一条克制但醒目的提示条，并通过 `revealRuleFile` 提供「打开所在位置」快捷入口；
 * 无覆盖文件时返回 `null`，零渲染、零影响既有交互。
 *
 * @param props - 规则文件名、覆盖文件名、覆盖路径及打开回调
 * @returns 规则覆盖提示条或 `null`
 * @throws {never} 本组件捕获并转化路径打开失败，不向上抛异常
 */
export function RuleOverrideNoticeBanner({
  ruleFileName,
  overriddenByFileName,
  overrideRulePath,
  openPath,
  onOpenError,
  className,
}: RuleOverrideNoticeBannerProps): ReactElement | null {
  const { t } = useTranslation();
  const [isOpening, setIsOpening] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const normalizedOverrideName = overriddenByFileName?.trim();
  const normalizedOverridePath = overrideRulePath?.trim();
  if (!normalizedOverrideName || !normalizedOverridePath) {
    return null;
  }

  const handleOpenOverrideLocation = async (): Promise<void> => {
    if (isOpening) {
      return;
    }

    setIsOpening(true);
    setInlineError(null);
    try {
      const opener = openPath ?? window.electron?.openPath;
      const result = await revealRuleFile(normalizedOverridePath, opener);
      if (!result.success) {
        const message =
          result.error ||
          t("rules.openLocationFailed", "Failed to open location");
        if (onOpenError) {
          onOpenError(message);
        } else {
          setInlineError(message);
        }
      }
    } finally {
      setIsOpening(false);
    }
  };

  let containerClassName =
    "flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/35 bg-amber-500/[0.08] px-3.5 py-2.5 text-left text-xs";
  if (className) {
    containerClassName = `${containerClassName} ${className}`;
  }

  return (
    <div
      role="note"
      data-testid="rule-override-notice"
      className={containerClassName}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <AlertTriangleIcon
          aria-hidden="true"
          className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
        />
        <div className="min-w-0 space-y-1">
          <p className="min-w-0 leading-5 text-slate-700 dark:text-slate-200">
            {t("rules.overrideFileNotice", {
              overrideFileName: normalizedOverrideName,
              ruleFileName,
              defaultValue:
                "{{overrideFileName}} exists in the same folder and takes priority at runtime, so changes to {{ruleFileName}} may not take effect directly.",
            })}
          </p>
          {inlineError && (
            <p role="alert" className="text-destructive">
              {inlineError}
            </p>
          )}
        </div>
      </div>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        data-testid="rule-override-open-location-button"
        disabled={isOpening}
        onClick={() => {
          void handleOpenOverrideLocation();
        }}
        className="shrink-0 whitespace-nowrap rounded-lg"
      >
        <FolderOpenIcon aria-hidden="true" className="h-3.5 w-3.5" />
        <span>{t("rules.openLocation", "Open Location")}</span>
      </Button>
    </div>
  );
}
