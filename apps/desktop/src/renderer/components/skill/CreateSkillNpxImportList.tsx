import type { TFunction } from "i18next";
import {
  AlertTriangleIcon,
  CheckIcon,
  GlobeIcon,
} from "lucide-react";
import type {
  DiscoveredNpxSkillEntry,
  ImportNpxSkillItemResult,
  ImportNpxSkillsResult,
  NpxSkillLockScope,
} from "@prompthub/shared/types";
import { Checkbox } from "../ui/Checkbox";
import {
  isNpxSkillEntrySelectable,
  type CreateSkillNpxImportController,
} from "./useCreateSkillNpxImport";

/**
 * 将扫描来源作用域枚举映射为本地化显示标签。
 *
 * @param scope - 锁文件来源作用域
 * @param t - i18next 翻译函数
 * @returns 本地化后的作用域短标签
 * @throws {never} 本函数不主动抛出异常
 */
export function localizeNpxLockScope(
  scope: NpxSkillLockScope,
  t: TFunction,
): string {
  if (scope === "global") {
    return t("skill.npxScopeGlobal", "Global");
  }
  if (scope === "project") {
    return t("skill.npxScopeProject", "Project");
  }
  return t("skill.npxScopeCustom", "Custom");
}

/**
 * 将后端返回的常见 `npx skills` 无效锁条目校验错误映射为本地化友好提示；
 * 未命中已知模式时安全回落脱敏原文，空值回落默认提示。
 *
 * @param rawError - 后端返回的条目校验错误信息
 * @param t - i18next 翻译函数
 * @returns 可直接呈现的本地化无效原因
 * @throws {never} 本函数不主动抛出异常
 */
export function localizeNpxInvalidEntryReason(
  rawError: string | undefined,
  t: TFunction,
): string {
  const trimmed = rawError?.trim() ?? "";
  if (trimmed.length === 0) {
    return t(
      "skill.npxInvalidEntryFallback",
      "This entry is invalid and cannot be imported.",
    );
  }

  if (
    trimmed ===
    "computedHash must be a 64-character hexadecimal SHA-256 digest"
  ) {
    return t(
      "skill.npxInvalidReasonComputedHash",
      "Invalid checksum hash (must be a 64-character hexadecimal SHA-256 digest).",
    );
  }
  if (/^Disallowed remote URL protocol:/i.test(trimmed)) {
    return t(
      "skill.npxInvalidReasonRemoteProtocol",
      "Remote repository URL uses an unsupported protocol (only http/https are allowed).",
    );
  }
  if (trimmed === "Remote URL must not embed credentials") {
    return t(
      "skill.npxInvalidReasonRemoteCredentials",
      "Remote repository URL must not include embedded credentials.",
    );
  }
  if (/^Remote URL\b/i.test(trimmed)) {
    return t(
      "skill.npxInvalidReasonRemoteUrl",
      "Remote repository URL is invalid or contains unsafe characters.",
    );
  }
  if (/^skillPath\b/i.test(trimmed)) {
    return t(
      "skill.npxInvalidReasonSkillPath",
      "Skill subpath must be a safe relative path without directory traversal.",
    );
  }
  if (/^(?:branch|ref) contains /i.test(trimmed)) {
    return t(
      "skill.npxInvalidReasonGitRef",
      "Git branch or ref contains unsafe characters or invalid path syntax.",
    );
  }
  if (trimmed === "commit must be a 7-40 character hexadecimal Git SHA") {
    return t(
      "skill.npxInvalidReasonCommitSha",
      "Git commit hash must be a 7-40 character hexadecimal SHA.",
    );
  }
  if (
    /^Skill lock entry key\b/i.test(trimmed) ||
    /^Unsafe skill directory name:/i.test(trimmed) ||
    /cannot be normalized to a valid skill name/i.test(trimmed)
  ) {
    return t(
      "skill.npxInvalidReasonEntryKey",
      "Skill name or directory name is invalid or contains unsafe path characters.",
    );
  }
  if (
    /^Skill lock entry ".+" must be an object$/i.test(trimmed) ||
    /^Skill lock entry ".+" field ".+" (?:must be a string|contains unsafe or oversized text)$/i.test(
      trimmed,
    )
  ) {
    return t(
      "skill.npxInvalidReasonEntryField",
      "Lockfile entry contains an invalid field type or unsafe text.",
    );
  }
  if (
    trimmed ===
    "Local skill directory not found and no remote source URL is available"
  ) {
    return t(
      "skill.npxInvalidReasonMissingSource",
      "Local skill directory was not found and no remote repository URL is available.",
    );
  }
  if (/^Refusing to (?:follow|traverse) symbolic link/i.test(trimmed)) {
    return t(
      "skill.npxInvalidReasonSymlink",
      "Skipped symbolic link skill directory for security reasons.",
    );
  }

  return trimmed;
}

function getConflictBadge(
  entry: DiscoveredNpxSkillEntry,
  t: TFunction,
): { label: string; className: string } {
  if (entry.conflictStatus === "new") {
    return {
      label: t("skill.npxStatusNew", "New"),
      className: "border-primary/25 bg-primary/10 text-primary",
    };
  }
  if (entry.conflictStatus === "conflict") {
    return {
      label: t("skill.npxStatusConflict", "Conflict"),
      className:
        "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    };
  }
  return {
    label: t("skill.npxStatusUnchanged", "Synced"),
    className: "border-border bg-muted/60 text-muted-foreground",
  };
}

function getAvailabilityBadge(
  entry: DiscoveredNpxSkillEntry,
  t: TFunction,
): { label: string; className: string } | null {
  if (entry.availability === "remote-only") {
    return {
      label: t("skill.npxStatusRemoteOnly", "Remote only"),
      className: "border-border bg-muted/60 text-foreground",
    };
  }
  if (entry.availability === "invalid") {
    return {
      label: t("skill.npxStatusInvalid", "Invalid"),
      className: "border-destructive/30 bg-destructive/10 text-destructive",
    };
  }
  return null;
}

function getImportActionBadge(
  item: ImportNpxSkillItemResult,
  t: TFunction,
): { label: string; className: string } {
  if (item.action === "imported") {
    return {
      label: t("skill.npxResultImported", "Imported"),
      className: "border-primary/25 bg-primary/10 text-primary",
    };
  }
  if (item.action === "overwritten") {
    return {
      label: t("skill.npxResultOverwritten", "Overwritten"),
      className:
        "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    };
  }
  if (item.action === "renamed") {
    return {
      label: t("skill.npxResultRenamed", "Renamed"),
      className: "border-primary/25 bg-primary/10 text-primary",
    };
  }
  if (item.action === "skipped") {
    return {
      label: t("skill.npxResultSkipped", "Skipped"),
      className: "border-border bg-muted/60 text-muted-foreground",
    };
  }
  return {
    label: t("skill.npxResultFailed", "Failed"),
    className: "border-destructive/30 bg-destructive/10 text-destructive",
  };
}

/**
 * 渲染扫描发现的 `npx skills` 候选条目列表（含状态徽章、来源元信息与禁用原因）。
 *
 * @param props - 控制器与翻译函数
 * @returns 候选条目列表区域
 * @throws {never} 本组件不主动抛出异常
 */
export function CreateSkillNpxEntryList({
  controller,
  t,
}: {
  controller: CreateSkillNpxImportController;
  t: TFunction;
}) {
  if (controller.entries.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-muted/30 px-4 py-8 text-center text-sm text-muted-foreground">
        {t(
          "skill.npxNoEntriesFound",
          "No npx skills lockfile entries found in the selected locations.",
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {controller.entries.map((entry) => {
        const selectable = isNpxSkillEntrySelectable(
          entry,
          controller.includeRemote,
        );
        const checked =
          selectable && controller.selectedEntryIds.has(entry.entryId);
        const conflictBadge = getConflictBadge(entry, t);
        const availabilityBadge = getAvailabilityBadge(entry, t);
        const sourceText = entry.source || entry.sourceUrl || "";

        let rowClassName =
          "rounded-xl border border-border bg-card/70 px-3 py-2.5 transition-colors";
        if (checked) {
          rowClassName =
            "rounded-xl border border-primary/35 bg-primary/[0.04] px-3 py-2.5 transition-colors";
        } else if (!selectable) {
          rowClassName =
            "rounded-xl border border-border bg-muted/30 px-3 py-2.5 opacity-80";
        }

        return (
          <div key={entry.entryId} className={rowClassName}>
            <div className="flex items-start gap-3">
              <div className="pt-0.5">
                <Checkbox
                  checked={checked}
                  disabled={!selectable || controller.isImporting}
                  ariaLabel={entry.name || entry.key}
                  onChange={() => controller.toggleEntry(entry)}
                />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-sm font-medium text-foreground">
                    {entry.originalName || entry.name || entry.key}
                  </span>
                  {entry.availability !== "invalid" && (
                    <span
                      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${conflictBadge.className}`}
                    >
                      {conflictBadge.label}
                    </span>
                  )}
                  {availabilityBadge && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${availabilityBadge.className}`}
                    >
                      {entry.availability === "remote-only" && (
                        <GlobeIcon aria-hidden="true" className="h-3 w-3" />
                      )}
                      {entry.availability === "invalid" && (
                        <AlertTriangleIcon
                          aria-hidden="true"
                          className="h-3 w-3"
                        />
                      )}
                      {availabilityBadge.label}
                    </span>
                  )}
                  {entry.sourceType && (
                    <span className="inline-flex items-center rounded-full border border-border bg-background/80 px-2 py-0.5 text-[11px] text-muted-foreground">
                      {entry.sourceType}
                    </span>
                  )}
                  {entry.version && (
                    <span className="text-[11px] text-muted-foreground">
                      v{entry.version}
                    </span>
                  )}
                </div>

                {sourceText.length > 0 && (
                  <div className="truncate text-xs text-muted-foreground">
                    {sourceText}
                  </div>
                )}

                {entry.description && (
                  <p className="line-clamp-2 text-xs text-muted-foreground">
                    {entry.description}
                  </p>
                )}

                {entry.availability === "remote-only" &&
                  !controller.includeRemote && (
                    <p className="text-xs text-muted-foreground">
                      {t(
                        "skill.npxRemoteLockedHint",
                        "Enable remote fetch above to select and download this remote-only skill.",
                      )}
                    </p>
                  )}

                {entry.availability === "invalid" && (
                  <p className="text-xs text-destructive">
                    {localizeNpxInvalidEntryReason(entry.error, t)}
                  </p>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * 渲染导入执行后的汇总统计与逐条结果明细。
 *
 * @param props - 导入结果对象与翻译函数
 * @returns 结果反馈面板
 * @throws {never} 本组件不主动抛出异常
 */
export function CreateSkillNpxImportResultPanel({
  result,
  t,
}: {
  result: ImportNpxSkillsResult;
  t: TFunction;
}) {
  const { summary, items } = result;
  let failedSummaryClass = "";
  if (summary.failed > 0) {
    failedSummaryClass = "text-destructive font-medium";
  }
  return (
    <div
      data-testid="npx-import-result-panel"
      className="space-y-2.5 rounded-xl border border-border bg-muted/40 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <CheckIcon aria-hidden="true" className="h-3.5 w-3.5 text-primary" />
          <span>{t("skill.npxImportResultTitle", "Import Summary")}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>
            {t("skill.npxSummaryImported", {
              count: summary.imported,
              defaultValue: "Imported {{count}}",
            })}
          </span>
          <span>
            {t("skill.npxSummaryOverwritten", {
              count: summary.overwritten,
              defaultValue: "Overwritten {{count}}",
            })}
          </span>
          <span>
            {t("skill.npxSummaryRenamed", {
              count: summary.renamed,
              defaultValue: "Renamed {{count}}",
            })}
          </span>
          <span>
            {t("skill.npxSummarySkipped", {
              count: summary.skipped,
              defaultValue: "Skipped {{count}}",
            })}
          </span>
          <span className={failedSummaryClass}>
            {t("skill.npxSummaryFailed", {
              count: summary.failed,
              defaultValue: "Failed {{count}}",
            })}
          </span>
        </div>
      </div>

      {items.length > 0 && (
        <div className="max-h-40 space-y-1.5 overflow-y-auto pr-1">
          {items.map((item) => {
            const badge = getImportActionBadge(item, t);
            let displayName = item.name || item.key;
            if (item.finalName && item.finalName !== displayName) {
              displayName = `${displayName} → ${item.finalName}`;
            }

            return (
              <div
                key={item.entryId}
                className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border bg-card/80 px-2.5 py-1.5 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-foreground">
                    {displayName}
                  </div>
                  {item.error && (
                    <div className="mt-0.5 text-destructive">{item.error}</div>
                  )}
                </div>
                <span
                  className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${badge.className}`}
                >
                  {badge.label}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
