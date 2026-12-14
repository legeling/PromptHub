import { useEffect, useMemo, useState } from "react";
import type {
  RuleConflictResolutionStrategy,
  RuleFileContent,
} from "@prompthub/shared/types";
import { FolderIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import type { RuleConflictDialogMode } from "../../stores/rules.store";
import { generateTextDiff } from "../skill/detail-utils";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Modal } from "../ui/Modal";
import { PlatformIcon } from "../ui/PlatformIcon";

interface RuleConflictModalProps {
  conflictFile: RuleFileContent | null;
  draftContent: string;
  isBusy: boolean;
  mode: RuleConflictDialogMode;
  onDismiss: () => void;
  onForceSaveDraft: () => Promise<void>;
  onResolveSyncConflict: (
    strategy: RuleConflictResolutionStrategy,
  ) => Promise<void>;
}

/**
 * 规则外部冲突对比弹窗，同时承接两类场景：
 * - `sync` 模式：打开或部署规则时检测到托管副本与磁盘文件偏离，提供二次确认双向裁决；
 * - `save` 模式：保存编辑器草稿时命中外部改动，保留未保存草稿并提供「覆盖外部文件（保存我的修改）」「放弃草稿并采用磁盘最新内容」「取消」三选一。
 *
 * @param props - 冲突文件、当前草稿、模式及交互回调
 * @returns 对比弹窗及 `sync` 模式二次确认弹窗
 * @throws {never} 组件不主动抛出异常
 */
export function RuleConflictModal({
  conflictFile,
  draftContent,
  isBusy,
  mode,
  onDismiss,
  onForceSaveDraft,
  onResolveSyncConflict,
}: RuleConflictModalProps) {
  const { t } = useTranslation();
  const [conflictViewMode, setConflictViewMode] = useState<
    "diff" | "side-by-side"
  >("diff");
  const [pendingSyncStrategy, setPendingSyncStrategy] =
    useState<RuleConflictResolutionStrategy | null>(null);

  useEffect(() => {
    setConflictViewMode("diff");
    setPendingSyncStrategy(null);
  }, [conflictFile?.id, mode]);

  const isSaveConflict = mode === "save";
  const isTargetMissing = Boolean(conflictFile && !conflictFile.exists);
  const localContent = isSaveConflict
    ? draftContent
    : (conflictFile?.content ?? "");
  const externalContent = conflictFile?.targetContent ?? "";

  const conflictDiff = useMemo(() => {
    if (!conflictFile) return null;
    if (isTargetMissing) {
      if (localContent.length === 0) {
        return [];
      }
      return localContent.split("\n").map((line, index) => ({
        type: "remove" as const,
        content: line,
        oldLineNum: index + 1,
        newLineNum: undefined,
      }));
    }
    return generateTextDiff(localContent, externalContent);
  }, [conflictFile, externalContent, isTargetMissing, localContent]);

  const conflictDiffStats = useMemo(() => {
    if (!conflictDiff) return { added: 0, removed: 0 };
    return {
      added: conflictDiff.filter((line) => line.type === "add").length,
      removed: conflictDiff.filter((line) => line.type === "remove").length,
    };
  }, [conflictDiff]);

  const handleClose = () => {
    if (!conflictFile || isBusy) {
      return;
    }
    setPendingSyncStrategy(null);
    onDismiss();
  };

  const leftSourceLabel = isSaveConflict
    ? t("rules.conflictDraftVersion", "Your unsaved draft")
    : t("rules.conflictPromptHubVersion", "PromptHub managed version");
  const leftSourceHint = isSaveConflict
    ? t("rules.conflictDraftSourceHint", "Unsaved edits in editor")
    : t("rules.conflictManagedSourceHint", "PromptHub internal copy");
  const diffLegend = isSaveConflict
    ? t(
        "rules.conflictSaveDiffLegend",
        "− Your unsaved draft · + External file version",
      )
    : t(
        "rules.conflictDiffLegend",
        "− PromptHub managed version · + External file version",
      );

  return (
    <>
      <Modal
        isOpen={Boolean(conflictFile)}
        onClose={handleClose}
        title={
          isSaveConflict
            ? t("rules.saveConflictTitle", "External file changed before saving")
            : t("rules.conflictTitle", "Rule conflict")
        }
        subtitle={
          isTargetMissing
            ? t(
                "rules.saveConflictMissingNotice",
                "The external target file was removed. Confirm to recreate it with your draft, or cancel to keep editing.",
              )
            : isSaveConflict
              ? t(
                  "rules.saveConflictMessage",
                  "The file on disk changed outside PromptHub. Your unsaved draft is still kept below. Choose how to proceed.",
                )
              : t(
                  "rules.conflictMessage",
                  "Choose which version to keep. The other will be overwritten.",
                )
        }
        size="full"
        contentClassName="flex flex-col overflow-hidden p-0"
        closeOnBackdrop={!isBusy}
        closeOnEscape={!isBusy}
        headerActions={
          conflictFile ? (
            <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-foreground">
                {conflictFile.platformId === "workspace" ? (
                  <FolderIcon
                    aria-hidden="true"
                    className="h-3.5 w-3.5 text-primary"
                  />
                ) : (
                  <PlatformIcon
                    platformId={conflictFile.platformId}
                    size={14}
                    className="h-3.5 w-3.5"
                  />
                )}
                {conflictFile.platformName}
              </span>
              <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                {conflictFile.name}
              </span>
            </div>
          ) : null
        }
      >
        {conflictFile ? (
          <div
            className="flex min-h-0 flex-1 flex-col overflow-hidden pt-4"
            data-testid="rules-conflict-layout"
          >
            <div className="shrink-0 space-y-2.5 px-6 pb-3">
              <p
                className="truncate font-mono text-[11px] text-muted-foreground"
                title={conflictFile.path || undefined}
              >
                {conflictFile.path ||
                  t("rules.pathUnknown", "Path unavailable")}
              </p>

              <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
                <div
                  role="tablist"
                  aria-label={t("rules.conflictViewMode", "Compare mode")}
                  className="inline-flex w-fit shrink-0 rounded-lg border border-border bg-background p-0.5"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={conflictViewMode === "diff"}
                    onClick={() => setConflictViewMode("diff")}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                      conflictViewMode === "diff"
                        ? "bg-muted text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t("rules.conflictViewDiff", "Diff")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={conflictViewMode === "side-by-side"}
                    onClick={() => setConflictViewMode("side-by-side")}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                      conflictViewMode === "side-by-side"
                        ? "bg-muted text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t("rules.conflictViewSideBySide", "Side by side")}
                  </button>
                </div>
                <div
                  className="flex min-w-0 flex-wrap items-center gap-2"
                  data-testid="rules-conflict-source-key"
                >
                  <div
                    className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-destructive/25 bg-destructive/5 px-2.5 py-1 sm:w-[19rem]"
                    data-testid="rules-conflict-managed-source"
                  >
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 shrink-0 rounded-sm bg-destructive"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-semibold text-foreground">
                        {leftSourceLabel}
                      </div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {leftSourceHint}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-xs font-semibold text-destructive">
                      −{conflictDiffStats.removed}
                    </span>
                  </div>
                  <div
                    className="flex w-full min-w-0 items-center gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/5 px-2.5 py-1 sm:w-[19rem]"
                    data-testid="rules-conflict-external-source"
                  >
                    <span
                      aria-hidden="true"
                      className="h-2.5 w-2.5 shrink-0 rounded-sm bg-emerald-500"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-semibold text-foreground">
                        {t(
                          "rules.conflictExternalVersion",
                          "External file version",
                        )}
                      </div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        {isTargetMissing
                          ? t("rules.targetMissing", "Target missing")
                          : t("rules.conflictExternalSourceHint", "File on disk")}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                      +{conflictDiffStats.added}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            <div
              role="region"
              aria-label={
                isSaveConflict
                  ? t(
                      "rules.saveConflictTitle",
                      "External file changed before saving",
                    )
                  : t("rules.conflictTitle", "Rule conflict")
              }
              tabIndex={0}
              className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-5 focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              {conflictViewMode === "diff" && conflictDiff ? (
                <div className="overflow-hidden rounded-xl border border-border bg-background">
                  <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/70 bg-muted/20 px-3 py-2 text-[11px] text-muted-foreground">
                    <span>{diffLegend}</span>
                    <span>
                      {isTargetMissing
                        ? t("rules.targetMissing", "Target missing")
                        : conflictDiffStats.added === 0 &&
                            conflictDiffStats.removed === 0
                          ? t("rules.conflictNoDiff", "No line differences")
                          : t(
                              "rules.conflictDiffCount",
                              "{{added}} added · {{removed}} removed",
                              {
                                added: conflictDiffStats.added,
                                removed: conflictDiffStats.removed,
                              },
                            )}
                    </span>
                  </div>
                  {isTargetMissing ? (
                    <div
                      role="status"
                      data-testid="rules-conflict-missing-notice"
                      className="border-b border-border/70 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    >
                      <span className="font-semibold">
                        {t("rules.targetMissing", "Target missing")}
                      </span>
                      {" · "}
                      <span>
                        {t(
                          "rules.saveConflictMissingNotice",
                          "The external target file was removed. Confirm to recreate it with your draft, or cancel to keep editing.",
                        )}
                      </span>
                    </div>
                  ) : null}
                  <div data-testid="rules-conflict-diff-content">
                    <div className="font-mono text-xs leading-relaxed">
                      {conflictDiff.map((line, idx) => (
                        <div
                          key={`${line.type}-${idx}-${line.oldLineNum ?? 0}-${line.newLineNum ?? 0}`}
                          className={`flex items-start ${
                            line.type === "add"
                              ? "bg-emerald-500/10"
                              : line.type === "remove"
                                ? "bg-destructive/10"
                                : "hover:bg-muted/30"
                          }`}
                        >
                          <div className="flex shrink-0 select-none border-r border-border/40 text-muted-foreground/50">
                            <span className="w-10 px-2 py-1 text-right">
                              {line.type !== "add"
                                ? (line.oldLineNum ?? "")
                                : ""}
                            </span>
                            <span className="w-10 px-2 py-1 text-right">
                              {line.type !== "remove"
                                ? (line.newLineNum ?? "")
                                : ""}
                            </span>
                          </div>
                          <span
                            className={`w-5 shrink-0 py-1 text-center font-bold select-none ${
                              line.type === "add"
                                ? "text-emerald-600 dark:text-emerald-400"
                                : line.type === "remove"
                                  ? "text-destructive"
                                  : "text-muted-foreground/30"
                            }`}
                          >
                            {line.type === "add"
                              ? "+"
                              : line.type === "remove"
                                ? "-"
                                : " "}
                          </span>
                          <span
                            className={`min-w-0 flex-1 whitespace-pre-wrap break-words py-1 pr-3 ${
                              line.type === "add"
                                ? "text-emerald-700 dark:text-emerald-300"
                                : line.type === "remove"
                                  ? "text-destructive"
                                  : "text-foreground/85"
                            }`}
                          >
                            {line.content || " "}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="grid gap-3 md:grid-cols-2">
                  <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-background">
                    <div className="flex shrink-0 items-center justify-between border-b border-border/70 bg-muted/20 px-3 py-2">
                      <span className="text-xs font-medium text-foreground">
                        {leftSourceLabel}
                      </span>
                      <span className="text-[11px] text-muted-foreground">
                        {localContent.split("\n").length}{" "}
                        {t("rules.conflictLines", "lines")}
                      </span>
                    </div>
                    <pre
                      className="flex-1 whitespace-pre-wrap break-words p-3 font-mono text-xs leading-relaxed text-muted-foreground"
                      data-testid="rules-conflict-managed-content"
                    >
                      {localContent ||
                        t("rules.emptyHint", "Rule content will appear here.")}
                    </pre>
                  </div>
                  <div className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-background">
                    <div className="flex shrink-0 items-center justify-between border-b border-border/70 bg-muted/20 px-3 py-2">
                      <span className="text-xs font-medium text-foreground">
                        {t("rules.conflictExternalVersion", "External file")}
                      </span>
                      <span className="text-[11px] text-muted-foreground">
                        {isTargetMissing
                          ? t("rules.targetMissing", "Target missing")
                          : `${externalContent.split("\n").length} ${t("rules.conflictLines", "lines")}`}
                      </span>
                    </div>
                    <pre
                      className="flex-1 whitespace-pre-wrap break-words p-3 font-mono text-xs leading-relaxed text-muted-foreground"
                      data-testid="rules-conflict-external-content"
                    >
                      {externalContent ||
                        (!conflictFile.exists
                          ? t("rules.targetMissing", "Target missing")
                          : t(
                              "rules.emptyHint",
                              "Rule content will appear here.",
                            ))}
                    </pre>
                  </div>
                </div>
              )}
            </div>

            <div className="flex shrink-0 flex-col-reverse flex-wrap gap-2 border-t border-border bg-card px-6 py-3.5 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="secondary"
                disabled={isBusy}
                onClick={handleClose}
              >
                {t("common.cancel")}
              </Button>
              {isSaveConflict ? (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={isBusy || !conflictFile.exists}
                    onClick={() => {
                      void onResolveSyncConflict("use-target");
                    }}
                  >
                    {t(
                      "rules.conflictDiscardDraftUseTarget",
                      "Discard draft & use disk version",
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    disabled={isBusy}
                    onClick={() => {
                      void onForceSaveDraft();
                    }}
                  >
                    {isBusy
                      ? t("common.saving", "Saving...")
                      : t(
                          "rules.conflictOverwriteWithDraft",
                          "Overwrite external file (save my changes)",
                        )}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={isBusy}
                    onClick={() => setPendingSyncStrategy("use-managed")}
                  >
                    {t("rules.conflictUseManaged", "Keep PromptHub version")}
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    disabled={isBusy || !conflictFile.exists}
                    onClick={() => setPendingSyncStrategy("use-target")}
                  >
                    {isBusy
                      ? t("common.saving", "Saving...")
                      : t(
                          "rules.conflictUseTarget",
                          "Keep external file version",
                        )}
                  </Button>
                </>
              )}
            </div>
          </div>
        ) : null}
      </Modal>
      <ConfirmDialog
        isOpen={!isSaveConflict && pendingSyncStrategy !== null}
        onClose={() => setPendingSyncStrategy(null)}
        onConfirm={() => {
          if (!pendingSyncStrategy) return;
          const strategy = pendingSyncStrategy;
          setPendingSyncStrategy(null);
          void onResolveSyncConflict(strategy);
        }}
        title={
          pendingSyncStrategy === "use-managed"
            ? t(
                "rules.conflictConfirmUseManagedTitle",
                "Keep PromptHub version?",
              )
            : t("rules.conflictConfirmUseTargetTitle", "Keep external version?")
        }
        message={
          pendingSyncStrategy === "use-managed"
            ? t(
                "rules.conflictConfirmUseManagedMessage",
                "Overwrite the external file with the PromptHub copy for {{platformName}}.",
                {
                  platformName: conflictFile?.platformName ?? "",
                },
              )
            : t(
                "rules.conflictConfirmUseTargetMessage",
                "Overwrite the PromptHub copy with the external file for {{platformName}}.",
                {
                  platformName: conflictFile?.platformName ?? "",
                },
              )
        }
        confirmText={
          pendingSyncStrategy === "use-managed"
            ? t("rules.conflictConfirmUseManagedAction", "Overwrite external")
            : t("rules.conflictConfirmUseTargetAction", "Overwrite PromptHub")
        }
        cancelText={t("common.cancel")}
        isLoading={isBusy}
      />
    </>
  );
}
