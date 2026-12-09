import { useMemo, useState, type ReactElement } from "react";
import { CopyIcon, RefreshCwIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { CrossDeviceMigrationApi } from "@prompthub/shared/types/cross-device-migration";
import { Button } from "../ui/Button";
import { copyTextToClipboard } from "../../utils/clipboard";
import { formatStartupErrorLog } from "../../utils/startup-error-log";
import { IndexedDbRecoveryRequired } from "../../services/migrations/indexeddb";
import { CrossDeviceMigrationPanel } from "./CrossDeviceMigrationPanel";
import { STARTUP_RECOVERY_MODE_CROSS_DEVICE } from "./cross-device-migration-model";
import { IndexedDbRecovery } from "./IndexedDbRecovery";
import { useCrossDeviceMigrationRecovery } from "./useCrossDeviceMigrationRecovery";

/** 启动错误与跨机恢复页入参。 */
export interface StartupErrorPageProps {
  /** 常规启动失败捕获到的异常（早期跨机恢复模式下可省略）。 */
  error?: Error;
  /** 重新加载窗口回调。 */
  reload?: () => void;
  /** 当前是否处于主进程早期跨机恢复模式。 */
  recoveryMode?: typeof STARTUP_RECOVERY_MODE_CROSS_DEVICE | null;
  /** 可选注入的跨机迁移诊断与自愈 API（便于单测隔离）。 */
  crossDeviceMigrationApi?: CrossDeviceMigrationApi | null;
}

/**
 * 触发当前渲染窗口刷新。
 *
 * @throws {never} 本函数不主动抛出异常
 */
function reloadWindow(): void {
  window.location.reload();
}

/**
 * 渲染启动错误页的日志复制与重新加载按钮组。
 *
 * @param props - 脱敏错误日志文本与重载回调
 * @returns 操作按钮与复制状态提示
 * @throws {never} 本函数不主动抛出异常
 */
function StartupErrorActions({
  log,
  reload,
}: {
  log: string;
  reload: () => void;
}): ReactElement {
  const { t } = useTranslation();
  const [copyState, setCopyState] = useState<
    "idle" | "pending" | "copied" | "failed"
  >("idle");

  const copy = async (): Promise<void> => {
    setCopyState("pending");
    try {
      await copyTextToClipboard(log);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  return (
    <>
      <div className="flex flex-wrap justify-center gap-3">
        <Button
          onClick={() => {
            void copy();
          }}
          disabled={copyState === "pending"}
        >
          <CopyIcon aria-hidden="true" className="h-4 w-4" />
          {t("common.copyErrorLog")}
        </Button>
        <Button variant="secondary" onClick={reload}>
          <RefreshCwIcon aria-hidden="true" className="h-4 w-4" />
          {t("common.reloadPromptHub")}
        </Button>
      </div>
      <p
        role="status"
        className="min-h-5 text-sm text-slate-600 dark:text-slate-300"
      >
        {copyState === "copied" && t("common.errorLogCopied")}
        {copyState === "failed" && t("common.errorLogCopyFailed")}
      </p>
    </>
  );
}

/**
 * 启动失败与跨机目录直搬恢复统一页面：
 * 1. 命中历史浏览器数据冲突时优先转入 `IndexedDbRecovery`；
 * 2. 桌面端自动执行只读跨机诊断，按诊断结论展示一键受控自愈或精准阻断指引；
 * 3. 常规启动错误模式下继续保留脱敏日志复制与重载兜底入口。
 *
 * @param props - 错误对象、重载回调、恢复模式与可选跨机迁移 API
 * @returns 启动错误或跨机恢复页面
 * @throws {never} 本函数不主动抛出异常
 */
export function StartupErrorPage({
  error,
  reload = reloadWindow,
  recoveryMode = null,
  crossDeviceMigrationApi,
}: StartupErrorPageProps): ReactElement {
  const { t } = useTranslation();
  const isIndexedDbRecovery = error instanceof IndexedDbRecoveryRequired;
  const isEarlyRecoveryMode =
    recoveryMode === STARTUP_RECOVERY_MODE_CROSS_DEVICE;

  const log = useMemo(() => {
    if (!error) {
      return "";
    }
    return formatStartupErrorLog(error);
  }, [error]);

  const migrationState = useCrossDeviceMigrationRecovery({
    api: crossDeviceMigrationApi,
    autoRun: !isIndexedDbRecovery,
  });

  if (isIndexedDbRecovery) {
    return <IndexedDbRecovery reload={reload} />;
  }

  if (isEarlyRecoveryMode) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-background p-6 text-foreground sm:p-10">
        <header className="w-full max-w-2xl space-y-2 text-left">
          <h1 className="text-2xl font-semibold text-foreground">
            {t("crossDeviceMigration.pageTitle")}
          </h1>
          <p className="text-sm leading-6 text-slate-600 dark:text-slate-300">
            {t("crossDeviceMigration.pageSubtitle")}
          </p>
        </header>

        <CrossDeviceMigrationPanel
          state={migrationState}
          isEarlyRecoveryMode={true}
        />

        {log.length > 0 && (
          <details className="w-full max-w-2xl text-left">
            <summary className="cursor-pointer rounded text-sm focus-visible:outline focus-visible:outline-primary">
              {t("common.errorDetails")}
            </summary>
            <pre
              data-testid="startup-error-log"
              tabIndex={0}
              className="mt-3 max-h-64 select-text overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-4 text-xs"
            >
              {log}
            </pre>
          </details>
        )}
      </main>
    );
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-5 bg-background p-8 text-center text-foreground">
      <div role="alert" className="max-w-2xl space-y-3">
        <h1 className="text-xl font-semibold">
          {t("common.storageInitializationFailed")}
        </h1>
        <p className="text-sm text-slate-600 dark:text-slate-300">
          {t("common.storageInitializationFailedDescription")}
        </p>
      </div>

      <CrossDeviceMigrationPanel
        state={migrationState}
        isEarlyRecoveryMode={false}
      />

      <StartupErrorActions key={log} log={log} reload={reload} />

      <details className="w-full max-w-2xl text-left">
        <summary className="cursor-pointer rounded text-sm focus-visible:outline focus-visible:outline-primary">
          {t("common.errorDetails")}
        </summary>
        <pre
          data-testid="startup-error-log"
          tabIndex={0}
          className="mt-3 max-h-64 select-text overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-card p-4 text-xs"
        >
          {log}
        </pre>
      </details>
    </main>
  );
}
