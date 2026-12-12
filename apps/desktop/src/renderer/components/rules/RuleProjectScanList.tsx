import type { TFunction } from "i18next";
import {
  CheckIcon,
  CheckSquareIcon,
  FolderIcon,
  SquareIcon,
} from "lucide-react";
import type {
  ImportScannedProjectRulesResult,
  ScannedProjectRuleCandidate,
  ScannedProjectRuleStatus,
} from "@prompthub/shared/types";

import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { PlatformIcon } from "../ui/PlatformIcon";
import {
  isScannedRuleSelectable,
  type RuleProjectScanController,
} from "./useRuleProjectScanController";

const WORKSPACE_PLATFORM_ID = "workspace";

const STATUS_BADGE_CLASS_MAP: Record<ScannedProjectRuleStatus, string> = {
  new: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  "already-managed": "bg-muted text-muted-foreground",
  "global-conflict": "bg-amber-500/10 text-amber-700 dark:text-amber-300",
};

function getCandidateStatusLabel(
  status: ScannedProjectRuleStatus,
  t: TFunction,
): string {
  if (status === "new") {
    return t("rules.projectScanStatusNew", "New");
  }
  if (status === "already-managed") {
    return t("rules.projectScanStatusAlreadyManaged", "Already managed");
  }
  return t("rules.projectScanStatusGlobalConflict", "Global conflict");
}

function getCandidateDisabledReason(
  status: ScannedProjectRuleStatus,
  t: TFunction,
): string | null {
  if (status === "already-managed") {
    return t(
      "rules.projectScanReasonAlreadyManaged",
      "Already managed under Project Rules; no need to import again.",
    );
  }
  if (status === "global-conflict") {
    return t(
      "rules.projectScanReasonGlobalConflict",
      "Conflicts with an existing Global Rule path. Manage it directly in Global Rules.",
    );
  }
  return null;
}

function getPlatformDisplayName(
  candidate: ScannedProjectRuleCandidate,
  t: TFunction,
): string {
  if (candidate.platformId === WORKSPACE_PLATFORM_ID) {
    return t("rules.projectScanPlatformWorkspace", "Workspace");
  }
  return candidate.platformName;
}

function getSkippedReasonLabel(
  reason: ImportScannedProjectRulesResult["skipped"][number]["reason"],
  t: TFunction,
): string {
  if (reason === "global-conflict") {
    return t("rules.projectScanStatusGlobalConflict", "Global conflict");
  }
  return t("rules.projectScanStatusAlreadyManaged", "Already managed");
}

function renderPlatformIcon(candidate: ScannedProjectRuleCandidate) {
  if (candidate.platformId === WORKSPACE_PLATFORM_ID) {
    return (
      <FolderIcon
        aria-hidden="true"
        className="h-4 w-4 shrink-0 text-primary"
      />
    );
  }

  return (
    <PlatformIcon
      aria-hidden="true"
      platformId={candidate.platformId}
      size={16}
      className="h-4 w-4 shrink-0"
    />
  );
}

interface RuleProjectScanListProps {
  controller: RuleProjectScanController;
  t: TFunction;
}

/**
 * 渲染项目规则扫描发现的多平台候选项清单、状态徽章与全选/取消全选控制条。
 *
 * @param props - 扫描控制器状态与 i18n 翻译函数
 * @returns 候选项列表或引导/空态视图
 * @throws {never} 本组件不主动抛出异常
 */
export function RuleProjectScanList({
  controller,
  t,
}: RuleProjectScanListProps) {
  if (!controller.scanResult) {
    return (
      <div className="rounded-xl border border-border bg-muted/30 px-4 py-6 text-center text-xs leading-relaxed text-muted-foreground">
        {t(
          "rules.projectScanInitialHint",
          "Choose or enter a project folder to run a read-only scan for Claude Code, Grok Build (Cursor), Devin Desktop (Windsurf), Cline, Kilo Code, GitHub Copilot, and AGENTS.md rules.",
        )}
      </div>
    );
  }

  if (controller.candidates.length === 0) {
    return (
      <div className="space-y-1.5 rounded-xl border border-border bg-muted/30 px-4 py-6 text-center">
        <div className="text-sm font-medium text-foreground">
          {t("rules.projectScanEmptyTitle", "No supported rule files found")}
        </div>
        <div className="text-xs leading-relaxed text-muted-foreground">
          {t(
            "rules.projectScanEmptyDescription",
            "No supported rule paths were found in this directory (CLAUDE.md, .claude/rules, .cursor/rules, .cursorrules, .devin/rules, .windsurf/rules, .windsurfrules, .clinerules, .kilocode/rules, .github/copilot-instructions.md, .github/instructions, or AGENTS.md).",
          )}
        </div>
      </div>
    );
  }

  let selectAllLabel = t("rules.projectScanSelectAll", "Select all importable");
  let selectAllIcon = <CheckSquareIcon aria-hidden="true" className="h-3.5 w-3.5" />;
  if (controller.allSelectableSelected) {
    selectAllLabel = t("rules.projectScanDeselectAll", "Deselect all");
    selectAllIcon = <SquareIcon aria-hidden="true" className="h-3.5 w-3.5" />;
  }

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
        <div className="text-xs text-muted-foreground">
          {t("rules.projectScanSummaryCount", {
            total: controller.candidates.length,
            selectable: controller.selectableCandidates.length,
            selected: controller.selectedSelectableCandidates.length,
            defaultValue:
              "Found {{total}} · {{selectable}} importable · {{selected}} selected",
          })}
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={
            controller.selectableCandidates.length === 0 ||
            controller.isImporting
          }
          onClick={controller.toggleSelectAll}
        >
          {selectAllIcon}
          <span>{selectAllLabel}</span>
        </Button>
      </div>

      <div className="space-y-2">
        {controller.candidates.map((candidate) => {
          const selectable = isScannedRuleSelectable(candidate);
          const isSelected =
            selectable &&
            controller.selectedRelativePaths.has(candidate.relativePath);
          const disabledReason = getCandidateDisabledReason(
            candidate.status,
            t,
          );
          const statusBadgeClass = STATUS_BADGE_CLASS_MAP[candidate.status];
          const platformLabel = getPlatformDisplayName(candidate, t);

          let rowClassName =
            "flex items-start gap-3 rounded-xl border px-3 py-2.5 transition-colors";
          if (!selectable) {
            rowClassName = `${rowClassName} border-border bg-muted/20 opacity-75 cursor-not-allowed`;
          } else if (isSelected) {
            rowClassName = `${rowClassName} border-primary/40 bg-primary/5`;
          } else {
            rowClassName = `${rowClassName} border-border bg-card hover:bg-muted/40`;
          }

          return (
            <div key={candidate.relativePath} className={rowClassName}>
              <div className="pt-0.5">
                <Checkbox
                  checked={isSelected}
                  disabled={!selectable || controller.isImporting}
                  ariaLabel={t("rules.projectScanSelectItem", {
                    path: candidate.relativePath,
                    defaultValue: "Select {{path}}",
                  })}
                  onChange={() => controller.toggleCandidate(candidate)}
                />
              </div>

              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground">
                    {renderPlatformIcon(candidate)}
                    <span>{platformLabel}</span>
                  </span>
                  <span
                    className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-medium ${statusBadgeClass}`}
                  >
                    {getCandidateStatusLabel(candidate.status, t)}
                  </span>
                </div>

                <div
                  className="break-words font-mono text-xs text-foreground"
                  title={candidate.targetPath}
                >
                  {candidate.relativePath}
                </div>

                {disabledReason && (
                  <div className="text-[11px] leading-relaxed text-muted-foreground">
                    {disabledReason}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface RuleProjectScanResultPanelProps {
  result: ImportScannedProjectRulesResult;
  t: TFunction;
}

/**
 * 渲染项目规则批量导入完成后的统计摘要与跳过条目原因明细。
 *
 * @param props - 导入结果对象与 i18n 翻译函数
 * @returns 导入结果卡片节点
 * @throws {never} 本组件不主动抛出异常
 */
export function RuleProjectScanResultPanel({
  result,
  t,
}: RuleProjectScanResultPanelProps) {
  return (
    <div
      role="status"
      className="space-y-2 rounded-xl border border-border bg-muted/40 p-3"
    >
      <div className="flex items-center gap-2 text-xs font-medium text-foreground">
        <CheckIcon
          aria-hidden="true"
          className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
        />
        <span>{t("rules.projectScanResultTitle", "Import complete")}</span>
        <span className="text-muted-foreground">
          {t("rules.projectScanResultSummary", {
            imported: result.imported.length,
            skipped: result.skipped.length,
            defaultValue:
              "Imported {{imported}}, skipped {{skipped}}",
          })}
        </span>
      </div>

      {result.skipped.length > 0 && (
        <div className="max-h-32 space-y-1 overflow-y-auto">
          {result.skipped.map((item) => (
            <div
              key={`${item.relativePath}-${item.reason}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-[11px]"
            >
              <span className="min-w-0 break-words font-mono text-foreground">
                {item.relativePath}
              </span>
              <span className="shrink-0 text-muted-foreground">
                {getSkippedReasonLabel(item.reason, t)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
