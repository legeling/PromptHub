import { useTranslation } from "react-i18next";
import {
  CheckIcon,
  CheckSquareIcon,
  FileTextIcon,
  FolderOpenIcon,
  LoaderIcon,
  RefreshCwIcon,
  SquareIcon,
} from "lucide-react";
import type { NpxSkillConflictStrategy } from "@prompthub/shared/types";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import {
  CreateSkillNpxEntryList,
  CreateSkillNpxImportResultPanel,
  localizeNpxLockScope,
} from "./CreateSkillNpxImportList";
import {
  useCreateSkillNpxImport,
  type CreateSkillNpxImportController,
} from "./useCreateSkillNpxImport";

interface CreateSkillNpxImportPanelProps {
  onBack: () => void;
  onClose: () => void;
}

/**
 * 「从 `npx skills` 导入」一键迁移面板。
 *
 * 按需通过 `React.lazy` 挂载，支持自动扫描默认全局锁文件、选择项目目录或指定锁文件、
 * 区分 5 种条目状态、显式开启远端拉取、3 种冲突策略与逐条结果明细反馈。
 *
 * @param props - 返回方式选择与关闭弹窗回调
 * @returns 完整的 `npx skills` 导入面板节点
 * @throws {never} 本组件不主动抛出异常
 */
export function CreateSkillNpxImportPanel({
  onBack,
  onClose,
}: CreateSkillNpxImportPanelProps) {
  const { t } = useTranslation();
  const controller = useCreateSkillNpxImport();

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
      <NpxSourceBar controller={controller} />

      {!controller.isScanning && controller.isSourceInputDirty && (
        <div
          role="status"
          className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          {t(
            "skill.npxSourceDirtyHint",
            "Source paths have changed. Rescan before importing.",
          )}
        </div>
      )}

      {controller.scanError && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {controller.scanError}
        </div>
      )}

      {controller.importError && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {controller.importError}
        </div>
      )}

      <NpxOptionsBar controller={controller} />

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
        {controller.isScanning && (
          <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/30 py-8 text-sm text-muted-foreground">
            <LoaderIcon aria-hidden="true" className="h-4 w-4 animate-spin" />
            <span>
              {t("skill.npxScanning", "Scanning npx skills lockfiles...")}
            </span>
          </div>
        )}

        {!controller.isScanning && (
          <CreateSkillNpxEntryList controller={controller} t={t} />
        )}

        {controller.importResult && (
          <CreateSkillNpxImportResultPanel
            result={controller.importResult}
            t={t}
          />
        )}
      </div>

      <NpxFooterBar
        controller={controller}
        onBack={onBack}
        onClose={onClose}
      />
    </div>
  );
}

function NpxSourceBar({
  controller,
}: {
  controller: CreateSkillNpxImportController;
}) {
  const { t } = useTranslation();
  const sources = controller.scanResult?.sources ?? [];
  let rescanIconClass = "h-3.5 w-3.5";
  if (controller.isScanning) {
    rescanIconClass = "h-3.5 w-3.5 animate-spin";
  }

  return (
    <div className="space-y-2.5 rounded-xl border border-border bg-muted/40 p-3">
      <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={controller.projectDirInput}
            onChange={(event) =>
              controller.setProjectDirInput(event.target.value)
            }
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                void controller.runScan();
              }
            }}
            aria-label={t("skill.npxProjectDirLabel", "Project directory")}
            placeholder={t(
              "skill.npxProjectDirPlaceholder",
              "Optional project directory (auto-detects skills-lock.json)",
            )}
            className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none transition-colors focus:border-primary/50 focus:ring-2 focus:ring-primary/20"
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={controller.isScanning || controller.isImporting}
            onClick={() => void controller.handlePickProjectDir()}
            aria-label={t(
              "skill.npxPickProjectDir",
              "Choose project folder",
            )}
            title={t("skill.npxPickProjectDir", "Choose project folder")}
          >
            <FolderOpenIcon aria-hidden="true" className="h-3.5 w-3.5" />
            <span>{t("skill.npxPickFolderShort", "Folder")}</span>
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          <input
            type="text"
            value={controller.lockPathInput}
            onChange={(event) =>
              controller.setLockPathInput(event.target.value)
            }
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                void controller.runScan();
              }
            }}
            aria-label={t("skill.npxLockPathLabel", "Lockfile path")}
            placeholder={t(
              "skill.npxLockPathPlaceholder",
              "Optional lockfile path (.skill-lock.json / skills-lock.json)",
            )}
            className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground outline-none transition-colors focus:border-primary/50 focus:ring-2 focus:ring-primary/20"
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={controller.isScanning || controller.isImporting}
            onClick={() => void controller.handlePickLockFile()}
            aria-label={t("skill.npxPickLockFile", "Choose lockfile")}
            title={t("skill.npxPickLockFile", "Choose lockfile")}
          >
            <FileTextIcon aria-hidden="true" className="h-3.5 w-3.5" />
            <span>{t("skill.npxPickFileShort", "File")}</span>
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={controller.isScanning || controller.isImporting}
            onClick={() => void controller.runScan()}
            aria-label={t("skill.npxRescan", "Rescan")}
          >
            <RefreshCwIcon
              aria-hidden="true"
              className={rescanIconClass}
            />
            <span>{t("skill.npxRescan", "Rescan")}</span>
          </Button>
        </div>
      </div>

      {sources.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] font-medium text-muted-foreground">
            {t("skill.npxScannedSourcesLabel", "Scanned sources")}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {sources.map((source) => (
              <div
                key={`${source.scope}-${source.path}`}
                className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-background/80 px-2 py-1 text-[11px] text-muted-foreground"
              >
                <span className="rounded bg-muted px-1.5 py-0.5 font-medium text-foreground">
                  {localizeNpxLockScope(source.scope, t)}
                </span>
                <span className="truncate">{source.path}</span>
                <span>({source.entryCount})</span>
                {source.error && (
                  <span className="text-destructive">{source.error}</span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function NpxOptionsBar({
  controller,
}: {
  controller: CreateSkillNpxImportController;
}) {
  const { t } = useTranslation();
  const strategyOptions: Array<{
    value: NpxSkillConflictStrategy;
    label: string;
  }> = [
    { value: "skip", label: t("skill.npxStrategySkip", "Skip existing") },
    {
      value: "overwrite",
      label: t("skill.npxStrategyOverwrite", "Overwrite & keep history"),
    },
    { value: "rename", label: t("skill.npxStrategyRename", "Auto rename") },
  ];

  let strategyDescription = t(
    "skill.npxStrategySkipDesc",
    "Skip skills that already exist in PromptHub and only import new ones.",
  );
  if (controller.strategy === "overwrite") {
    strategyDescription = t(
      "skill.npxStrategyOverwriteDesc",
      "Update existing skills in place while preserving their version history.",
    );
  } else if (controller.strategy === "rename") {
    strategyDescription = t(
      "skill.npxStrategyRenameDesc",
      "Keep existing skills untouched and save conflicting items under a new name.",
    );
  }

  let selectAllLabel = t("common.selectAll", "Select All");
  if (controller.allSelectableSelected) {
    selectAllLabel = t("skill.npxDeselectAll", "Deselect All");
  }

  return (
    <div className="space-y-2.5 rounded-xl border border-border bg-card/60 p-3">
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
        <div className="space-y-1">
          <div className="text-xs font-medium text-foreground">
            {t("skill.npxConflictStrategyLabel", "Conflict strategy")}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {strategyDescription}
          </p>
        </div>
        <div
          role="group"
          aria-label={t("skill.npxConflictStrategyLabel", "Conflict strategy")}
          className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-border bg-muted/40 p-0.5"
        >
          {strategyOptions.map((option) => {
            const active = controller.strategy === option.value;
            let buttonClass =
              "rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground";
            if (active) {
              buttonClass =
                "rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors";
            }
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                disabled={controller.isImporting}
                onClick={() => controller.setStrategy(option.value)}
                className={buttonClass}
              >
                {option.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
        <Checkbox
          checked={controller.includeRemote}
          disabled={controller.isImporting}
          onChange={controller.setIncludeRemote}
          label={t(
            "skill.npxIncludeRemoteToggle",
            "Fetch remote-only skills (download from repository)",
          )}
        />

        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {t("skill.npxSelectionSummary", {
              selected: controller.selectedSelectableEntries.length,
              total: controller.selectableEntries.length,
              defaultValue: "{{selected}} / {{total}} selectable",
            })}
          </span>
          <button
            type="button"
            disabled={
              controller.isScanning ||
              controller.isImporting ||
              controller.selectableEntries.length === 0
            }
            onClick={controller.toggleSelectAll}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {controller.allSelectableSelected && (
              <CheckSquareIcon
                aria-hidden="true"
                className="h-3.5 w-3.5 text-primary"
              />
            )}
            {!controller.allSelectableSelected && (
              <SquareIcon
                aria-hidden="true"
                className="h-3.5 w-3.5 text-muted-foreground"
              />
            )}
            <span>{selectAllLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

function NpxFooterBar({
  controller,
  onBack,
  onClose,
}: {
  controller: CreateSkillNpxImportController;
  onBack: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const selectedCount = controller.selectedSelectableEntries.length;
  const disableImport =
    controller.isScanning ||
    controller.isImporting ||
    controller.isSourceInputDirty ||
    selectedCount === 0;

  let importButtonLabel = t("skill.npxStartImport", {
    count: selectedCount,
    defaultValue: "Import Selected ({{count}})",
  });
  if (controller.isImporting) {
    importButtonLabel = t("skill.importing", "Importing...");
  }

  return (
    <div className="flex items-center justify-between gap-3 border-t border-border pt-3 shrink-0">
      <Button
        variant="ghost"
        size="sm"
        disabled={controller.isImporting}
        onClick={onBack}
      >
        {t("common.back", "Back")}
      </Button>

      <div className="flex items-center gap-2">
        {controller.importResult && (
          <Button variant="secondary" size="sm" onClick={onClose}>
            {t("common.done", "Done")}
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          disabled={disableImport}
          onClick={() => void controller.handleImport()}
        >
          {controller.isImporting && (
            <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
          )}
          {!controller.isImporting && (
            <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          <span>{importButtonLabel}</span>
        </Button>
      </div>
    </div>
  );
}
