import type { ReactElement } from "react";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  Loader2Icon,
  RefreshCwIcon,
  ShieldCheckIcon,
  WrenchIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CrossDeviceMigrationDiagnostic } from "@prompthub/shared/types/cross-device-migration";
import { Button } from "../ui/Button";
import {
  resolveRepairFailureDescriptionKey,
  summarizeDiagnosticCredentials,
} from "./cross-device-migration-model";
import {
  BlockedMigrationCard,
  CredentialCategoryPills,
  RepairedSummaryCard,
} from "./CrossDeviceMigrationStatusCards";
import type { CrossDeviceMigrationRecoveryState } from "./useCrossDeviceMigrationRecovery";

const SECONDARY_TEXT_CLASS = "text-slate-600 dark:text-slate-300";

/** 跨机目录直搬引导卡片入参。 */
export interface CrossDeviceMigrationPanelProps {
  /** 诊断与修复状态机返回值。 */
  state: CrossDeviceMigrationRecoveryState;
  /** 是否处于主进程早期启动恢复模式（决定是否展示健康态重启按钮与加载态）。 */
  isEarlyRecoveryMode: boolean;
}

/**
 * 渲染可安全自动修复时的跨机迁移自愈引导卡片。
 *
 * @param props - 诊断摘要、修复状态、报错键与交互回调
 * @returns 可自愈引导卡片
 * @throws {never} 本函数不主动抛出异常
 */
function RepairableMigrationCard({
  diagnostic,
  isRepairing,
  isBusy,
  repairErrorKey,
  onRepair,
  onRecheck,
}: {
  diagnostic: CrossDeviceMigrationDiagnostic;
  isRepairing: boolean;
  isBusy: boolean;
  repairErrorKey: string | null;
  onRepair: () => void;
  onRecheck: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const summary = summarizeDiagnosticCredentials(diagnostic);

  const affectedDomainLabels: string[] = [];
  if (summary.hasSettingsImpact) {
    affectedDomainLabels.push(t("crossDeviceMigration.domainSettings"));
  }
  if (summary.hasMcpImpact) {
    affectedDomainLabels.push(t("crossDeviceMigration.domainMcp"));
  }
  if (summary.hasAgentImpact) {
    affectedDomainLabels.push(t("crossDeviceMigration.domainAgent"));
  }

  let credentialSummaryLine = t("crossDeviceMigration.affectedRebindOnlySummary");
  if (summary.danglingReferenceCount > 0) {
    credentialSummaryLine = t(
      "crossDeviceMigration.affectedCredentialCountSummary",
      {
        count: summary.danglingReferenceCount,
      },
    );
  }

  let repairButtonText = t("crossDeviceMigration.repairButton");
  if (isRepairing) {
    repairButtonText = t("crossDeviceMigration.repairingButton");
  }

  return (
    <section
      data-testid="cross-device-repairable-card"
      className="w-full max-w-2xl space-y-5 rounded-xl border border-border bg-card p-6 text-left shadow-sm"
    >
      <div className="flex items-start gap-3">
        <ShieldCheckIcon
          aria-hidden="true"
          className="mt-0.5 h-6 w-6 shrink-0 text-primary"
        />
        <div className="space-y-1.5">
          <h2 className="text-lg font-semibold text-foreground">
            {t("crossDeviceMigration.repairableTitle")}
          </h2>
          <p className={`text-sm leading-6 ${SECONDARY_TEXT_CLASS}`}>
            {t("crossDeviceMigration.repairableDescription")}
          </p>
        </div>
      </div>

      <div className="space-y-3 rounded-lg border border-border bg-muted/40 p-4">
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">
            {credentialSummaryLine}
          </p>
          {affectedDomainLabels.length > 0 && (
            <p className={`text-xs ${SECONDARY_TEXT_CLASS}`}>
              {t("crossDeviceMigration.affectedScopesLine", {
                scopes: affectedDomainLabels.join(" · "),
              })}
            </p>
          )}
        </div>

        <CredentialCategoryPills categories={summary.categories} />

        <p className={`text-xs leading-5 ${SECONDARY_TEXT_CLASS}`}>
          {t("crossDeviceMigration.reversiblePromise")}
        </p>
      </div>

      {repairErrorKey && (
        <div
          data-testid="cross-device-repair-error"
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-foreground"
        >
          <AlertCircleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0 text-destructive"
          />
          <span>{t(repairErrorKey)}</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button
          data-testid="cross-device-repair-button"
          disabled={isBusy}
          onClick={onRepair}
        >
          {isRepairing && (
            <Loader2Icon
              aria-hidden="true"
              className="h-4 w-4 animate-spin"
            />
          )}
          {!isRepairing && <WrenchIcon aria-hidden="true" className="h-4 w-4" />}
          {repairButtonText}
        </Button>

        <Button
          data-testid="cross-device-recheck-button"
          variant="secondary"
          disabled={isBusy}
          onClick={onRecheck}
        >
          <RefreshCwIcon aria-hidden="true" className="h-4 w-4" />
          {t("crossDeviceMigration.recheckButton")}
        </Button>
      </div>
    </section>
  );
}

/**
 * 跨机目录直搬诊断与一键受控自愈主展示面板，按当前状态分发至检测中、可修复、阻断排查、已修复或早期恢复健康态。
 *
 * @param props - 恢复状态机对象与是否处于早期恢复模式
 * @returns 对应状态的引导卡片或 `null`（常规错误页且无跨机问题时静默隐藏）
 * @throws {never} 本函数不主动抛出异常
 */
export function CrossDeviceMigrationPanel({
  state,
  isEarlyRecoveryMode,
}: CrossDeviceMigrationPanelProps): ReactElement | null {
  const { t } = useTranslation();

  if (!state.available) {
    if (!isEarlyRecoveryMode) {
      return null;
    }

    return (
      <section
        data-testid="cross-device-unavailable-card"
        role="alert"
        className="w-full max-w-2xl rounded-xl border border-border bg-card p-6 text-left shadow-sm"
      >
        <p className={`text-sm ${SECONDARY_TEXT_CLASS}`}>
          {t("crossDeviceMigration.errors.apiUnavailable")}
        </p>
      </section>
    );
  }

  if (state.phase === "checking") {
    if (!isEarlyRecoveryMode && state.diagnostic === null) {
      return null;
    }

    return (
      <section
        data-testid="cross-device-checking-card"
        role="status"
        className="flex w-full max-w-2xl items-center gap-3 rounded-xl border border-border bg-card p-6 text-left shadow-sm"
      >
        <Loader2Icon
          aria-hidden="true"
          className="h-5 w-5 shrink-0 animate-spin text-primary"
        />
        <p className="text-sm text-foreground">
          {t("crossDeviceMigration.checkingStatus")}
        </p>
      </section>
    );
  }

  if (
    (state.phase === "repaired" || state.phase === "restarting") &&
    state.repairResult
  ) {
    return (
      <RepairedSummaryCard
        result={state.repairResult}
        isRestarting={state.phase === "restarting"}
        restartFailed={state.restartFailed}
        onRestart={() => {
          void state.runRestart();
        }}
      />
    );
  }

  if (state.diagnoseFailed) {
    if (!isEarlyRecoveryMode) {
      return null;
    }

    return (
      <section
        data-testid="cross-device-diagnose-error-card"
        role="alert"
        className="w-full max-w-2xl space-y-4 rounded-xl border border-border bg-card p-6 text-left shadow-sm"
      >
        <div className="flex items-start gap-2.5">
          <AlertCircleIcon
            aria-hidden="true"
            className="mt-0.5 h-5 w-5 shrink-0 text-destructive"
          />
          <p className="text-sm leading-6 text-foreground">
            {t("crossDeviceMigration.errors.diagnoseFailed")}
          </p>
        </div>
        <Button
          data-testid="cross-device-recheck-button"
          variant="secondary"
          disabled={state.isBusy}
          onClick={() => {
            void state.runDiagnose();
          }}
        >
          <RefreshCwIcon aria-hidden="true" className="h-4 w-4" />
          {t("crossDeviceMigration.recheckButton")}
        </Button>
      </section>
    );
  }

  if (!state.diagnostic) {
    return null;
  }

  if (state.diagnostic.canRepair) {
    let repairErrorKey: string | null = null;
    if (state.repairErrorCode) {
      repairErrorKey = resolveRepairFailureDescriptionKey(
        state.repairErrorCode,
      );
    }

    return (
      <RepairableMigrationCard
        diagnostic={state.diagnostic}
        isRepairing={state.phase === "repairing"}
        isBusy={state.isBusy}
        repairErrorKey={repairErrorKey}
        onRepair={() => {
          void state.runRepair();
        }}
        onRecheck={() => {
          void state.runDiagnose();
        }}
      />
    );
  }

  if (state.diagnostic.blockers.length > 0 || state.diagnostic.detected) {
    return (
      <BlockedMigrationCard
        diagnostic={state.diagnostic}
        isBusy={state.isBusy}
        onRecheck={() => {
          void state.runDiagnose();
        }}
      />
    );
  }

  if (!isEarlyRecoveryMode) {
    return null;
  }

  const isRestartingHealthy = state.phase === "restarting";
  let healthyRestartLabel = t("crossDeviceMigration.restartNowButton");
  if (isRestartingHealthy) {
    healthyRestartLabel = t("crossDeviceMigration.restartingButton");
  }

  return (
    <section
      data-testid="cross-device-healthy-card"
      role="status"
      className="w-full max-w-2xl space-y-4 rounded-xl border border-border bg-card p-6 text-left shadow-sm"
    >
      <div className="flex items-start gap-3">
        <CheckCircle2Icon
          aria-hidden="true"
          className="mt-0.5 h-6 w-6 shrink-0 text-primary"
        />
        <div className="space-y-1">
          <h2 className="text-lg font-semibold text-foreground">
            {t("crossDeviceMigration.healthyTitle")}
          </h2>
          <p className={`text-sm leading-6 ${SECONDARY_TEXT_CLASS}`}>
            {t("crossDeviceMigration.healthyDescription")}
          </p>
        </div>
      </div>

      {state.restartFailed && (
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
          disabled={state.isBusy}
          onClick={() => {
            void state.runRestart();
          }}
        >
          {isRestartingHealthy && (
            <Loader2Icon
              aria-hidden="true"
              className="h-4 w-4 animate-spin"
            />
          )}
          {!isRestartingHealthy && (
            <RefreshCwIcon aria-hidden="true" className="h-4 w-4" />
          )}
          {healthyRestartLabel}
        </Button>

        <Button
          data-testid="cross-device-recheck-button"
          variant="secondary"
          disabled={state.isBusy}
          onClick={() => {
            void state.runDiagnose();
          }}
        >
          {t("crossDeviceMigration.recheckButton")}
        </Button>
      </div>
    </section>
  );
}
