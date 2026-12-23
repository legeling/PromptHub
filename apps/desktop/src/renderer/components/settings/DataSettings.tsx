import { lazy, Suspense } from "react";
import {
  DataSettingsControllerProvider,
  type BackupImportControllerLike,
  type DataSettingsSubsectionId,
  useDataSettingsController,
} from "./data-settings/useDataSettingsController";
import { LocalDataPanel } from "./data-settings/LocalDataPanel";
import { SelfHostedSyncPanel } from "./data-settings/SelfHostedSyncPanel";
import { WebDAVSyncPanel } from "./data-settings/WebDAVSyncPanel";
import { S3SyncPanel } from "./data-settings/S3SyncPanel";
import { AutoSyncHistoryPanel } from "./data-settings/AutoSyncHistoryPanel";
import { BackupPanel } from "./data-settings/BackupPanel";
import { DangerPanel } from "./data-settings/DangerPanel";

const RecoveryPanel = lazy(() =>
  import("./data-settings/RecoveryPanel").then((module) => ({
    default: module.RecoveryPanel,
  })),
);

const DataSettingsDialogs = lazy(() =>
  import("./data-settings/DataSettingsDialogs").then((module) => ({
    default: module.DataSettingsDialogs,
  })),
);

const AgentConfigBackupEntry = lazy(() =>
  import("./data-settings/AgentConfigBackupEntry").then((module) => ({
    default: module.AgentConfigBackupEntry,
  })),
);

export type { DataSettingsSubsectionId };

interface DataSettingsProps {
  activeSubsection?: DataSettingsSubsectionId;
  backupImportController?: BackupImportControllerLike;
}

/**
 * Composes the data-path, sync, backup, recovery, and danger workflows.
 * Durable storage and sync behavior remains owned by renderer services.
 */
export function DataSettings({
  activeSubsection = "local",
  backupImportController,
}: DataSettingsProps) {
  const controller = useDataSettingsController({
    activeSubsection,
    backupImportController,
  });
  const shouldRenderDialogs =
    controller.pendingDataPathChange !== null ||
    controller.showClearConfirm ||
    controller.restoreCandidate !== null ||
    controller.deleteCandidate !== null ||
    controller.showRecoveryBrowser ||
    (!controller.backupImportController &&
      controller.localBackupImportController.importPreview !== null);

  return (
    <DataSettingsControllerProvider value={controller}>
      <div
        className={
          controller.webRuntime
            ? "space-y-6"
            : "data-settings-shell min-w-0 space-y-6"
        }
      >
        <LocalDataPanel />
        {!controller.webRuntime && activeSubsection === "recovery" && (
          <Suspense fallback={null}>
            <RecoveryPanel />
          </Suspense>
        )}
        <SelfHostedSyncPanel />
        <WebDAVSyncPanel />
        <S3SyncPanel />
        <AutoSyncHistoryPanel />
        <BackupPanel />
        {!controller.webRuntime &&
          (activeSubsection === "local" || activeSubsection === "backup") && (
            <Suspense fallback={null}>
              <AgentConfigBackupEntry />
            </Suspense>
          )}
        <DangerPanel />
      </div>
      {shouldRenderDialogs ? (
        <Suspense fallback={null}>
          <DataSettingsDialogs />
        </Suspense>
      ) : null}
    </DataSettingsControllerProvider>
  );
}
