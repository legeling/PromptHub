import { useEffect, useState } from "react";
import { ArchiveIcon, SearchIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Modal } from "../../ui";
import { AgentConfigBackupListTab } from "./AgentConfigBackupListTab";
import { AgentLegacyArtifactTab } from "./AgentLegacyArtifactTab";

export type AgentConfigBackupModalTab = "backups" | "legacy";

interface AgentConfigBackupModalProps {
  isOpen: boolean;
  initialTab: AgentConfigBackupModalTab;
  onClose: () => void;
}

/**
 * 桌面端独立的「Agent 配置备份与历史残留管理」懒加载弹窗。
 * 提供集中配置备份管理与历史 `*.prompthub-*` 残留安全迁移两个标签页。
 */
export function AgentConfigBackupModal({
  isOpen,
  initialTab,
  onClose,
}: AgentConfigBackupModalProps) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] =
    useState<AgentConfigBackupModalTab>(initialTab);
  const [backupRefreshToken, setBackupRefreshToken] = useState(0);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
    }
  }, [isOpen, initialTab]);

  let backupsTabClass =
    "inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground";
  let legacyTabClass =
    "inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground";
  if (activeTab === "backups") {
    backupsTabClass =
      "inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-sm border border-border";
  } else {
    legacyTabClass =
      "inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-card px-3 py-1.5 text-xs font-medium text-foreground shadow-sm border border-border";
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      size="xl"
      title={t("settings.agentConfigBackup.modalTitle")}
      subtitle={t("settings.agentConfigBackup.modalSubtitle")}
    >
      <div className="space-y-4">
        <div
          role="tablist"
          aria-label={t("settings.agentConfigBackup.modalTitle")}
          className="flex items-center gap-1 rounded-xl border border-border bg-muted/40 p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "backups"}
            onClick={() => setActiveTab("backups")}
            className={backupsTabClass}
          >
            <ArchiveIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span>{t("settings.agentConfigBackup.tabBackups")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "legacy"}
            onClick={() => setActiveTab("legacy")}
            className={legacyTabClass}
          >
            <SearchIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            <span>{t("settings.agentConfigBackup.tabLegacy")}</span>
          </button>
        </div>

        {activeTab === "backups" && (
          <AgentConfigBackupListTab
            isActive={isOpen && activeTab === "backups"}
            refreshToken={backupRefreshToken}
          />
        )}

        {activeTab === "legacy" && (
          <AgentLegacyArtifactTab
            onMigrationSuccess={() =>
              setBackupRefreshToken((previous) => previous + 1)
            }
            onSwitchToBackups={() => {
              setBackupRefreshToken((previous) => previous + 1);
              setActiveTab("backups");
            }}
          />
        )}
      </div>
    </Modal>
  );
}
