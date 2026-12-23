import { useId } from "react";
import { FolderOpenIcon, LoaderIcon, RefreshCwIcon, SearchIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { RuleFileDescriptor } from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import {
  RuleProjectScanList,
  RuleProjectScanResultPanel,
} from "./RuleProjectScanList";
import { useRuleProjectScanController } from "./useRuleProjectScanController";

export interface RuleProjectScanDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onImported?: (firstImported: RuleFileDescriptor) => void;
}

/**
 * 桌面端「扫描并导入项目规则」独立弹窗（按需懒加载）。
 *
 * 支持系统目录选择器与手动路径输入、多平台只读白名单扫描、新增/已纳管/全局冲突状态区分、
 * 可选自定义项目名与批量纳管后自动刷新规则主库。
 *
 * @param props - 弹窗开关状态、关闭回调与导入成功回调
 * @returns 规则扫描导入弹窗节点
 * @throws {never} 本组件不主动抛出异常
 */
export function RuleProjectScanDialog({
  isOpen,
  onClose,
  onImported,
}: RuleProjectScanDialogProps) {
  const { t } = useTranslation();
  const rootPathInputId = useId();
  const projectNameInputId = useId();
  const controller = useRuleProjectScanController({
    isOpen,
    onImported,
  });

  const handleRequestClose = () => {
    if (controller.isImporting) {
      return;
    }
    onClose();
  };

  const selectedCount = controller.selectedSelectableCandidates.length;
  const isImportDisabled =
    controller.isScanning ||
    controller.isImporting ||
    controller.isPickingFolder ||
    controller.isRootPathDirty ||
    selectedCount === 0;

  let scanButtonLabel = t("rules.projectScanScanAction", "Scan");
  let scanButtonIcon = <SearchIcon aria-hidden="true" className="h-3.5 w-3.5" />;
  if (controller.scanResult !== null) {
    scanButtonLabel = t("rules.projectScanRescanAction", "Rescan");
    let rescanIconClass = "h-3.5 w-3.5";
    if (controller.isScanning) {
      rescanIconClass = "h-3.5 w-3.5 animate-spin";
    }
    scanButtonIcon = (
      <RefreshCwIcon aria-hidden="true" className={rescanIconClass} />
    );
  }

  let importButtonLabel = t("rules.projectScanImportAction", {
    count: selectedCount,
    defaultValue: "Import selected ({{count}})",
  });
  if (controller.isImporting) {
    importButtonLabel = t("rules.projectScanImporting", "Importing...");
  }

  const footer = (
    <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-4">
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={controller.isImporting}
        onClick={handleRequestClose}
      >
        {t("common.cancel", "Cancel")}
      </Button>
      <Button
        type="button"
        variant="primary"
        size="sm"
        disabled={isImportDisabled}
        onClick={() => void controller.handleImport()}
      >
        {controller.isImporting && (
          <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
        )}
        <span>{importButtonLabel}</span>
      </Button>
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleRequestClose}
      title={t("rules.projectScanDialogTitle", "Scan and import project rules")}
      subtitle={t(
        "rules.projectScanDialogSubtitle",
        "Read-only scan for supported AI rule files in a project folder. Original files are never modified during scan or import.",
      )}
      size="lg"
      closeOnBackdrop={!controller.isImporting}
      closeOnEscape={!controller.isImporting}
      footer={footer}
    >
      <div className="space-y-3">
        <div className="space-y-2.5 rounded-xl border border-border bg-muted/40 p-3">
          <div className="space-y-1.5">
            <label
              htmlFor={rootPathInputId}
              className="block text-xs font-medium text-foreground"
            >
              {t("rules.projectScanPathLabel", "Project directory")}
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                id={rootPathInputId}
                type="text"
                value={controller.rootPathInput}
                onChange={(event) =>
                  controller.setRootPathInput(event.target.value)
                }
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    void controller.runScan();
                  }
                }}
                disabled={controller.isImporting}
                placeholder={t(
                  "rules.projectScanPathPlaceholder",
                  "Choose or enter a project root directory path",
                )}
                className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 text-xs text-foreground outline-none transition-colors focus:border-primary/50 focus:ring-2 focus:ring-primary/20 disabled:opacity-50"
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={
                  controller.isPickingFolder ||
                  controller.isScanning ||
                  controller.isImporting
                }
                onClick={() => void controller.handlePickFolder()}
              >
                <FolderOpenIcon aria-hidden="true" className="h-3.5 w-3.5" />
                <span>
                  {t("rules.projectScanChooseFolder", "Choose folder")}
                </span>
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={
                  controller.isScanning ||
                  controller.isImporting ||
                  controller.isPickingFolder ||
                  controller.rootPathInput.trim().length === 0
                }
                onClick={() => void controller.runScan()}
              >
                {scanButtonIcon}
                <span>{scanButtonLabel}</span>
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor={projectNameInputId}
              className="block text-xs font-medium text-foreground"
            >
              {t("rules.projectScanProjectNameLabel", "Project name (optional)")}
            </label>
            <input
              id={projectNameInputId}
              type="text"
              value={controller.projectNameInput}
              onChange={(event) =>
                controller.setProjectNameInput(event.target.value)
              }
              disabled={controller.isImporting}
              placeholder={t(
                "rules.projectScanProjectNamePlaceholder",
                "Leave blank to use folder name",
              )}
              className="h-9 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground outline-none transition-colors focus:border-primary/50 focus:ring-2 focus:ring-primary/20 disabled:opacity-50"
            />
          </div>
        </div>

        {!controller.isScanning && controller.isRootPathDirty && (
          <div
            role="status"
            className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
          >
            {t(
              "rules.projectScanPathDirtyHint",
              "Directory path has changed. Rescan before importing.",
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

        {controller.importResult && (
          <RuleProjectScanResultPanel result={controller.importResult} t={t} />
        )}

        <div className="max-h-80 space-y-3 overflow-y-auto pr-1">
          {controller.isScanning && (
            <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/30 py-8 text-sm text-muted-foreground">
              <LoaderIcon aria-hidden="true" className="h-4 w-4 animate-spin" />
              <span>
                {t(
                  "rules.projectScanScanning",
                  "Scanning project directory for rule files...",
                )}
              </span>
            </div>
          )}

          {!controller.isScanning && (
            <RuleProjectScanList controller={controller} t={t} />
          )}
        </div>
      </div>
    </Modal>
  );
}
