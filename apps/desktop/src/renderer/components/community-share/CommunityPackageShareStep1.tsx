import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  Loader2Icon,
  RefreshCwIcon,
  XCircleIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  PackageShareCheckStatus,
  PackageShareInspectionResult,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { formatShareByteSize } from "./community-share-utils";
import styles from "./CommunityPackageShareWizard.module.css";

export interface CommunityPackageShareStep1Props {
  inspection: PackageShareInspectionResult | null;
  isInspecting: boolean;
  inspectError: string | null;
  onRescan: () => void;
  onNext: () => void;
  onClose: () => void;
}

/**
 * 按预检状态返回语义图标。
 *
 * @param {PackageShareCheckStatus} status 预检状态
 * @returns {JSX.Element} 图标节点
 * @throws {never} 纯函数不抛出异常
 */
function renderCheckStatusIcon(status: PackageShareCheckStatus): JSX.Element {
  if (status === "pass") {
    return (
      <CheckCircle2Icon
        aria-hidden="true"
        className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
      />
    );
  }
  if (status === "warning") {
    return (
      <AlertTriangleIcon
        aria-hidden="true"
        className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
      />
    );
  }
  return (
    <XCircleIcon
      aria-hidden="true"
      className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
    />
  );
}

/**
 * 轨道 A 分享向导第 1 步：展示包体摘要与安全/规范预检列表，存在阻断错误时禁用下一步。
 *
 * @param {CommunityPackageShareStep1Props} props 第 1 步入参
 * @returns {JSX.Element} 预检视图
 * @throws {never} 本组件不主动抛出异常
 */
export function CommunityPackageShareStep1({
  inspection,
  isInspecting,
  inspectError,
  onRescan,
  onNext,
  onClose,
}: CommunityPackageShareStep1Props): JSX.Element {
  const { t } = useTranslation();

  return (
    <div className={styles.wrapper} data-testid="community-package-step1">
      {isInspecting && (
        <div className={styles.metaBar}>
          <span className="flex items-center gap-2">
            <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
            <span>
              {t("communityShare.wizard.inspecting", {
                defaultValue: "Running safety and manifest checks...",
              })}
            </span>
          </span>
        </div>
      )}

      {inspectError && (
        <div role="alert" className={`${styles.checkRow} ${styles.checkRowError}`}>
          <XCircleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
          />
          <span className="text-sm text-destructive">{inspectError}</span>
        </div>
      )}

      {inspection && (
        <>
          <div className={styles.metaBar}>
            <span>
              {t("communityShare.wizard.packageSummary", {
                files: inspection.fileCount,
                size: formatShareByteSize(inspection.totalBytes),
                defaultValue: "{{files}} files · {{size}}",
              })}
            </span>
            <Button
              variant="secondary"
              size="sm"
              disabled={isInspecting}
              onClick={onRescan}
              className="whitespace-nowrap shrink-0"
            >
              <RefreshCwIcon aria-hidden="true" className="h-3.5 w-3.5" />
              <span>
                {t("communityShare.scan.rescan", { defaultValue: "Scan again" })}
              </span>
            </Button>
          </div>

          <div className={styles.checkList}>
            {inspection.checks.map((item) => {
              let rowClass = styles.checkRow;
              if (item.status === "error") {
                rowClass = `${styles.checkRow} ${styles.checkRowError}`;
              }
              return (
                <div key={item.id} className={rowClass}>
                  {renderCheckStatusIcon(item.status)}
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="text-sm font-medium text-foreground">
                      {item.title}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {item.message}
                    </div>
                    {item.suggestion && (
                      <div className="text-xs text-foreground">
                        {item.suggestion}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      <div className={styles.footer}>
        <Button variant="secondary" size="sm" onClick={onClose}>
          {t("common.cancel", { defaultValue: "Cancel" })}
        </Button>
        <Button
          variant="primary"
          size="sm"
          data-testid="community-package-next-step"
          disabled={!inspection || inspection.blocked || isInspecting}
          onClick={onNext}
        >
          {t("communityShare.wizard.nextStep", { defaultValue: "Next" })}
        </Button>
      </div>
    </div>
  );
}
