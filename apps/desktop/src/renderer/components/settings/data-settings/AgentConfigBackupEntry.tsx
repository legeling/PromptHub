import { lazy, Suspense, useState } from "react";
import { ArchiveIcon, SearchIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { DataSettingsSection } from "./DataSettingsSection";
import { hasDesktopAgentConfigBackupApi } from "./agent-config-backup-utils";
import type { AgentConfigBackupModalTab } from "./AgentConfigBackupModal";

const AgentConfigBackupModal = lazy(() =>
  import("./AgentConfigBackupModal").then((module) => ({
    default: module.AgentConfigBackupModal,
  })),
);

/**
 * 桌面端「设置 → 数据同步」下的轻量级集中配置备份入口卡片。
 * Web 运行时或缺少桌面 Preload 通道时自动隐藏且零报错；弹窗本体按需懒加载。
 */
export function AgentConfigBackupEntry() {
  const { t } = useTranslation();
  const [modalOpen, setModalOpen] = useState(false);
  const [initialTab, setInitialTab] =
    useState<AgentConfigBackupModalTab>("backups");

  if (!hasDesktopAgentConfigBackupApi()) {
    return null;
  }

  const openModalWithTab = (tab: AgentConfigBackupModalTab) => {
    setInitialTab(tab);
    setModalOpen(true);
  };

  return (
    <>
      <DataSettingsSection title={t("settings.agentConfigBackup.sectionTitle")}>
        <div
          data-testid="agent-config-backup-entry"
          className="flex flex-wrap items-center justify-between gap-3 p-4"
        >
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm font-medium text-foreground">
              {t("settings.agentConfigBackup.entryTitle")}
            </p>
            <p className="text-xs leading-5 text-muted-foreground">
              {t("settings.agentConfigBackup.entryDesc")}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => openModalWithTab("legacy")}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-muted px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted/80"
            >
              <SearchIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {t("settings.agentConfigBackup.openLegacyAction")}
            </button>
            <button
              type="button"
              onClick={() => openModalWithTab("backups")}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-medium text-white transition-colors hover:bg-primary/90"
            >
              <ArchiveIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {t("settings.agentConfigBackup.openManagerAction")}
            </button>
          </div>
        </div>
      </DataSettingsSection>

      {modalOpen && (
        <Suspense fallback={null}>
          <AgentConfigBackupModal
            isOpen={modalOpen}
            initialTab={initialTab}
            onClose={() => setModalOpen(false)}
          />
        </Suspense>
      )}
    </>
  );
}
