import type { ReactElement } from "react";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CrossDeviceCredentialCategory,
  CrossDeviceMigrationBlockerCode,
  CrossDeviceMigrationDiagnostic,
  CrossDeviceMigrationRepairResult,
} from "@prompthub/shared/types/cross-device-migration";
import { Button } from "../ui/Button";
import {
  collectRepairBackupFileNames,
  computeRepairCredentialBreakdown,
  getBlockerGuidanceKeys,
  getCredentialCategoryLabelKey,
} from "./cross-device-migration-model";

const GENERIC_BLOCKER_FALLBACK_KEY = "GENERIC_BLOCKER";
const SECONDARY_TEXT_CLASS = "text-slate-600 dark:text-slate-300";

/**
 * 渲染待重填凭据类别的轻量中性标签列表。
 *
 * @param props - 去重有序的凭据类别列表
 * @returns 标签列表节点或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function CredentialCategoryPills({
  categories,
}: {
  categories: readonly CrossDeviceCredentialCategory[];
}): ReactElement | null {
  const { t } = useTranslation();

  if (categories.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2">
      <p className={`text-xs font-medium ${SECONDARY_TEXT_CLASS}`}>
        {t("crossDeviceMigration.reenterCategoriesLabel")}
      </p>
      <ul className="flex flex-wrap gap-1.5">
        {categories.map((category) => (
          <li
            key={category}
            className="rounded-md border border-border bg-card px-2.5 py-1 text-xs text-foreground"
          >
            {t(getCredentialCategoryLabelKey(category))}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * 渲染修复完成后的结果摘要与重启入口卡片。
 *
 * @param props - 修复结果、忙碌状态、重启报错与重启回调
 * @returns 修复成功摘要卡片
 * @throws {never} 本函数不主动抛出异常
 */
export function RepairedSummaryCard({
  result,
  isRestarting,
  restartFailed,
  onRestart,
}: {
  result: CrossDeviceMigrationRepairResult;
  isRestarting: boolean;
  restartFailed: boolean;
  onRestart: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const breakdown = computeRepairCredentialBreakdown(result);
  const backupFileNames = collectRepairBackupFileNames(result);
  const needsFullRestartToReload =
    !result.success && result.repaired && result.needsRestart;

  let clearedSummaryText = t("crossDeviceMigration.repairedNoCredentialsCleared");
  if (breakdown.totalCount > 0) {
    clearedSummaryText = t("crossDeviceMigration.repairedClearedSummary", {
      total: breakdown.totalCount,
    });
  }

  let restartLabel = t("crossDeviceMigration.restartNowButton");
  if (isRestarting) {
    restartLabel = t("crossDeviceMigration.restartingButton");
  }

  return (
    <section
      data-testid="cross-device-repaired-card"
      role="status"
      className="w-full max-w-2xl space-y-5 rounded-xl border border-border bg-card p-6 text-left shadow-sm"
    >
      <div className="flex items-start gap-3">
        <CheckCircle2Icon
          aria-hidden="true"
          className="mt-0.5 h-6 w-6 shrink-0 text-primary"
        />
        <div className="space-y-1">
          <h2 className="text-lg font-semibold text-foreground">
            {t("crossDeviceMigration.repairedTitle")}
          </h2>
          <p className={`text-sm leading-6 ${SECONDARY_TEXT_CLASS}`}>
            {t("crossDeviceMigration.repairedDescription")}
          </p>
        </div>
      </div>

      {needsFullRestartToReload && (
        <div
          data-testid="cross-device-rebind-restart-note"
          className="rounded-lg border border-border bg-muted/40 p-3 text-xs leading-5 text-foreground"
        >
          {t("crossDeviceMigration.repairedNeedsFullRestartNote")}
        </div>
      )}

      <div className="space-y-4 rounded-lg border border-border bg-muted/40 p-4">
        <p className="text-sm font-medium text-foreground">
          {clearedSummaryText}
        </p>

        <dl className="grid grid-cols-3 gap-3">
          <div className="rounded-lg border border-border bg-card p-3">
            <dt className={`text-xs ${SECONDARY_TEXT_CLASS}`}>
              {t("crossDeviceMigration.statSettingsCredentials")}
            </dt>
            <dd
              data-testid="cross-device-cleared-settings"
              className="mt-1 text-lg font-semibold text-foreground"
            >
              {breakdown.settingsCount}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-card p-3">
            <dt className={`text-xs ${SECONDARY_TEXT_CLASS}`}>
              {t("crossDeviceMigration.statMcpCredentials")}
            </dt>
            <dd
              data-testid="cross-device-cleared-mcp"
              className="mt-1 text-lg font-semibold text-foreground"
            >
              {breakdown.mcpCount}
            </dd>
          </div>
          <div className="rounded-lg border border-border bg-card p-3">
            <dt className={`text-xs ${SECONDARY_TEXT_CLASS}`}>
              {t("crossDeviceMigration.statAgentCredentials")}
            </dt>
            <dd
              data-testid="cross-device-cleared-agent"
              className="mt-1 text-lg font-semibold text-foreground"
            >
              {breakdown.agentCount}
            </dd>
          </div>
        </dl>

        {backupFileNames.length > 0 && (
          <div className={`space-y-1 text-xs ${SECONDARY_TEXT_CLASS}`}>
            <p className="font-medium text-foreground">
              {t("crossDeviceMigration.backupPreservedTitle")}
            </p>
            <p>{t("crossDeviceMigration.backupPreservedDesc")}</p>
            <ul className="space-y-1 pt-1 font-mono text-foreground">
              {backupFileNames.map((fileName) => (
                <li key={fileName} className="break-all">
                  {fileName}
                </li>
              ))}
            </ul>
          </div>
        )}

        <CredentialCategoryPills
          categories={result.credentialCategoriesToReenter}
        />
      </div>

      {restartFailed && (
        <div
          data-testid="cross-device-restart-error"
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground"
        >
          <AlertCircleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
          />
          <span>{t("crossDeviceMigration.errors.restartFailed")}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          data-testid="cross-device-restart-button"
          disabled={isRestarting}
          onClick={onRestart}
        >
          {isRestarting && (
            <Loader2Icon
              aria-hidden="true"
              className="h-4 w-4 animate-spin"
            />
          )}
          {!isRestarting && (
            <RefreshCwIcon aria-hidden="true" className="h-4 w-4" />
          )}
          {restartLabel}
        </Button>
      </div>
    </section>
  );
}

/**
 * 渲染存在不可自动修复阻断项时的精准人话排查指引卡片（严格不展示一键修复按钮）。
 *
 * @param props - 诊断阻断列表、忙碌态与重新检测回调
 * @returns 阻断指引卡片
 * @throws {never} 本函数不主动抛出异常
 */
export function BlockedMigrationCard({
  diagnostic,
  isBusy,
  onRecheck,
}: {
  diagnostic: CrossDeviceMigrationDiagnostic;
  isBusy: boolean;
  onRecheck: () => void;
}): ReactElement {
  const { t } = useTranslation();

  let blockersToRender: ReadonlyArray<CrossDeviceMigrationBlockerCode | string> =
    diagnostic.blockers;
  if (blockersToRender.length === 0) {
    blockersToRender = [GENERIC_BLOCKER_FALLBACK_KEY];
  }

  return (
    <section
      data-testid="cross-device-blocked-card"
      role="alert"
      className="w-full max-w-2xl space-y-5 rounded-xl border border-border bg-card p-6 text-left shadow-sm"
    >
      <div className="flex items-start gap-3">
        <ShieldAlertIcon
          aria-hidden="true"
          className="mt-0.5 h-6 w-6 shrink-0 text-amber-600 dark:text-amber-400"
        />
        <div className="space-y-1.5">
          <h2 className="text-lg font-semibold text-foreground">
            {t("crossDeviceMigration.blockedTitle")}
          </h2>
          <p className={`text-sm leading-6 ${SECONDARY_TEXT_CLASS}`}>
            {t("crossDeviceMigration.blockedDescription")}
          </p>
        </div>
      </div>

      <ul className="space-y-3">
        {blockersToRender.map((blocker) => {
          const guidance = getBlockerGuidanceKeys(blocker);
          return (
            <li
              key={blocker}
              data-testid={`cross-device-blocker-${blocker}`}
              className="space-y-1 rounded-lg border border-border bg-muted/40 p-3.5"
            >
              <p className="text-sm font-medium text-foreground">
                {t(guidance.titleKey)}
              </p>
              <p className={`text-xs leading-5 ${SECONDARY_TEXT_CLASS}`}>
                {t(guidance.descriptionKey)}
              </p>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          data-testid="cross-device-recheck-button"
          variant="secondary"
          disabled={isBusy}
          onClick={onRecheck}
        >
          {isBusy && (
            <Loader2Icon
              aria-hidden="true"
              className="h-4 w-4 animate-spin"
            />
          )}
          {!isBusy && <RefreshCwIcon aria-hidden="true" className="h-4 w-4" />}
          {t("crossDeviceMigration.recheckButton")}
        </Button>
      </div>
    </section>
  );
}
