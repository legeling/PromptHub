import { useEffect, useRef, useState } from "react";
import {
  AlertTriangleIcon,
  DownloadIcon,
  Loader2Icon,
  ShieldAlertIcon,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { isRuleFileId } from "@prompthub/shared";
import type {
  CommunityShareListItem,
  CommunityShareRemotePreview,
  ImportCommunityShareMode,
  ImportCommunityShareResult,
} from "@prompthub/shared/types";

import { useRulesStore } from "../../stores/rules.store";
import { CommunityShareEngagementBar } from "../community-share/CommunityShareEngagementBar";
import {
  AUTO_CREATE_RULE_TARGET,
  CommunityShareImportRuleTarget,
} from "../community-share/CommunityShareImportRuleTarget";
import {
  buildShareImportRequest,
  refreshImportedAssetStore,
} from "../community-share/community-share-import-sync";
import { getShareErrorMessage } from "../community-share/community-share-utils";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { MarketUnreviewedBanner } from "../ui/MarketUnreviewedBanner";
import { Modal } from "../ui/Modal";
import { useToast } from "../ui/Toast";

export interface RulesCommunityDetailModalProps {
  item: CommunityShareListItem | null;
  onClose: () => void;
  onLikesUpdated?: (shareId: string, likes: number) => void;
  onImported?: (result: ImportCommunityShareResult) => void;
}

/**
 * Rules 社区商店详情预览与安全一键导入弹窗：
 * 展示完整规则 Markdown 正文、平台/文件名提示、社区风险提醒、点赞/举报互动条与目标规则文件选择器；
 * 严格遵循防静默覆盖护栏，对已有内容目标要求二次确认，对外改冲突目标阻止直接覆写。
 *
 * @param {RulesCommunityDetailModalProps} props 弹窗入参
 * @returns {JSX.Element | null} 规则详情弹窗
 * @throws {never} 网络与导入异常均内联呈现
 */
export function RulesCommunityDetailModal({
  item,
  onClose,
  onLikesUpdated,
  onImported,
}: RulesCommunityDetailModalProps): JSX.Element | null {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const ruleFiles = useRulesStore((state) => state.availableFiles);

  const [preview, setPreview] = useState<CommunityShareRemotePreview | null>(
    null,
  );
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [selectedRuleTargetId, setSelectedRuleTargetId] = useState(
    AUTO_CREATE_RULE_TARGET,
  );
  const [pendingConfirm, setPendingConfirm] = useState<{
    mode: ImportCommunityShareMode;
    confirmRuleOverwrite: boolean;
  } | null>(null);

  const sessionRef = useRef(0);

  useEffect(() => {
    const currentSession = sessionRef.current + 1;
    sessionRef.current = currentSession;
    setPreview(null);
    setLoadError(null);
    setImportError(null);
    setIsImporting(false);
    setSelectedRuleTargetId(AUTO_CREATE_RULE_TARGET);
    setPendingConfirm(null);

    if (!item) {
      setIsLoading(false);
      return () => {
        sessionRef.current += 1;
      };
    }

    if (!useRulesStore.getState().hasLoadedFiles) {
      void useRulesStore
        .getState()
        .loadFiles({ selectInitial: false })
        .catch(() => undefined);
    }

    if (typeof window.api?.communityShare?.fetchSharePreview !== "function") {
      setLoadError(
        t("communityShare.import.unavailable", {
          defaultValue: "Community share import is unavailable in this runtime.",
        }),
      );
      setIsLoading(false);
      return () => {
        sessionRef.current += 1;
      };
    }

    setIsLoading(true);
    void window.api.communityShare
      .fetchSharePreview("rule", item.shareId)
      .then((result) => {
        if (sessionRef.current !== currentSession) {
          return;
        }
        setPreview(result);
      })
      .catch((error) => {
        if (sessionRef.current !== currentSession) {
          return;
        }
        setLoadError(
          getShareErrorMessage(
            error,
            t("rules.store.detailLoadFailed", {
              defaultValue: "Could not load rule details. Please try again.",
            }),
          ),
        );
      })
      .finally(() => {
        if (sessionRef.current === currentSession) {
          setIsLoading(false);
        }
      });

    return () => {
      sessionRef.current += 1;
    };
  }, [item, t]);

  if (!item) {
    return null;
  }

  const rulePayload =
    preview?.payload.kind === "rule" ? preview.payload : null;
  const displayTitle = preview?.title ?? item.title;
  const displayDescription = preview?.description ?? item.description;
  const displayVersion = preview?.version ?? item.version;
  const displayAuthor = preview?.author || item.author || "Community";
  const displayLicense = preview?.license ?? item.license;
  const displayTargetFormat =
    rulePayload?.targetFormat ?? item.ruleTargetFormat;
  const displayFileName = rulePayload?.fileName ?? item.ruleFileName;
  const displayTags = rulePayload?.tags ?? item.tags;

  const selectedTargetFile =
    selectedRuleTargetId !== AUTO_CREATE_RULE_TARGET
      ? (ruleFiles.find((file) => file.id === selectedRuleTargetId) ?? null)
      : null;
  const isSelectedTargetOutOfSync =
    selectedTargetFile?.syncStatus === "out-of-sync";
  const existingImport = preview?.existingImport;
  const existingRuleFile = existingImport
    ? (ruleFiles.find((file) => file.id === existingImport.assetId) ?? null)
    : null;

  const formatImportError = (error: unknown): string => {
    const raw = error instanceof Error ? error.message : String(error);
    const lower = raw.toLowerCase();
    if (
      lower.includes("out-of-sync") ||
      lower.includes("unsynced") ||
      lower.includes("rule_out_of_sync")
    ) {
      return t("rules.store.targetOutOfSyncBlocked", {
        defaultValue:
          "This rule file has unsynced external changes. Resolve the conflict in Rules first or create a new rule file instead.",
      });
    }
    return getShareErrorMessage(
      error,
      t("communityShare.import.failed", {
        defaultValue: "Could not import this item. Please try again.",
      }),
    );
  };

  const executeImport = async (
    mode: ImportCommunityShareMode,
    confirmRuleOverwrite: boolean,
  ): Promise<void> => {
    if (!preview || preview.blocked || isImporting) {
      return;
    }

    const built = buildShareImportRequest(
      preview,
      mode,
      {},
      selectedRuleTargetId,
      { confirmRuleOverwrite },
    );
    if ("missingMcpKeys" in built) {
      return;
    }

    const currentSession = sessionRef.current;
    setIsImporting(true);
    setImportError(null);
    try {
      const result = await window.api.communityShare.importShare(built.request);
      await refreshImportedAssetStore(result);
      if (sessionRef.current !== currentSession) {
        return;
      }

      useRulesStore.getState().setActiveView("editor");
      if (isRuleFileId(result.assetId)) {
        await useRulesStore
          .getState()
          .selectRule(result.assetId)
          .catch(() => undefined);
      }
      showToast(
        t("rules.store.importSuccess", {
          defaultValue: "Rule imported and opened in editor.",
        }),
        "success",
      );
      onImported?.(result);
      onClose();
    } catch (error) {
      if (sessionRef.current !== currentSession) {
        return;
      }
      setImportError(formatImportError(error));
    } finally {
      if (sessionRef.current === currentSession) {
        setIsImporting(false);
      }
    }
  };

  const handleRequestImport = (mode: ImportCommunityShareMode): void => {
    if (!preview || preview.blocked || isImporting) {
      return;
    }

    if (mode === "update") {
      if (existingRuleFile?.syncStatus === "out-of-sync") {
        setImportError(
          t("rules.store.targetOutOfSyncBlocked", {
            defaultValue:
              "This rule file has unsynced external changes. Resolve the conflict in Rules first or create a new rule file instead.",
          }),
        );
        return;
      }
      setPendingConfirm({ mode: "update", confirmRuleOverwrite: true });
      return;
    }

    if (mode === "create" && selectedTargetFile !== null) {
      if (selectedTargetFile.syncStatus === "out-of-sync") {
        setImportError(
          t("rules.store.targetOutOfSyncBlocked", {
            defaultValue:
              "This rule file has unsynced external changes. Resolve the conflict in Rules first or create a new rule file instead.",
          }),
        );
        return;
      }
      if (selectedTargetFile.exists) {
        setPendingConfirm({ mode: "create", confirmRuleOverwrite: true });
        return;
      }
    }

    void executeImport(mode, false);
  };

  const confirmTargetLabel =
    pendingConfirm?.mode === "update"
      ? existingRuleFile
        ? `${existingRuleFile.platformName} (${existingRuleFile.name})`
        : (existingImport?.assetId ?? "")
      : selectedTargetFile
        ? `${selectedTargetFile.platformName} (${selectedTargetFile.name})`
        : "";

  const canImport = Boolean(preview && !preview.blocked && !isLoading);

  const footer = (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button
        variant="secondary"
        size="sm"
        disabled={isImporting}
        onClick={onClose}
      >
        {t("common.close", { defaultValue: "Close" })}
      </Button>

      {canImport && existingImport && (
        <>
          <Button
            variant="secondary"
            size="sm"
            data-testid="rules-community-detail-save-new"
            disabled={isImporting}
            onClick={() => {
              handleRequestImport("save-as-new");
            }}
          >
            {t("communityShare.import.saveAsNew", {
              defaultValue: "Save as new copy",
            })}
          </Button>
          {existingImport.hasUpdate && (
            <Button
              variant="primary"
              size="sm"
              data-testid="rules-community-detail-update"
              disabled={isImporting}
              onClick={() => {
                handleRequestImport("update");
              }}
            >
              {isImporting ? (
                <Loader2Icon
                  aria-hidden="true"
                  className="h-3.5 w-3.5 animate-spin"
                />
              ) : (
                <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />
              )}
              <span>
                {t("communityShare.import.updateLocal", {
                  defaultValue: "Update local copy",
                })}
              </span>
            </Button>
          )}
        </>
      )}

      {canImport && !existingImport && (
        <Button
          variant="primary"
          size="sm"
          data-testid="rules-community-detail-import"
          disabled={isImporting || isSelectedTargetOutOfSync}
          onClick={() => {
            handleRequestImport("create");
          }}
        >
          {isImporting ? (
            <Loader2Icon
              aria-hidden="true"
              className="h-3.5 w-3.5 animate-spin"
            />
          ) : (
            <DownloadIcon aria-hidden="true" className="h-3.5 w-3.5" />
          )}
          <span>
            {t("rules.store.importAction", {
              defaultValue: "Import rule",
            })}
          </span>
        </Button>
      )}
    </div>
  );

  return (
    <>
      <Modal
        isOpen
        onClose={onClose}
        title={displayTitle}
        subtitle={displayDescription || undefined}
        footer={footer}
        closeOnBackdrop={!isImporting}
        closeOnEscape={!isImporting}
        size="xl"
      >
        <div
          className="space-y-4"
          data-testid="rules-community-detail-modal"
        >
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded-full bg-primary/10 px-2.5 py-1 font-medium text-primary">
              {t("communityShare.store.communityBadge", {
                defaultValue: "Community",
              })}
            </span>
            <span className="rounded-full bg-muted px-2.5 py-1 font-medium text-muted-foreground">
              v{displayVersion}
            </span>
            {displayTargetFormat && (
              <span className="rounded-full bg-muted px-2.5 py-1 font-medium text-muted-foreground">
                {displayTargetFormat}
              </span>
            )}
            {displayFileName && (
              <span className="rounded-full bg-muted px-2.5 py-1 font-mono text-muted-foreground">
                {displayFileName}
              </span>
            )}
            <span className="rounded-full bg-muted px-2.5 py-1 text-muted-foreground">
              {displayLicense}
            </span>
            <span className="text-muted-foreground">
              {t("rules.store.authorLabel", {
                author: displayAuthor,
                defaultValue: "By {{author}}",
              })}
            </span>
          </div>

          <MarketUnreviewedBanner
            variant="rule"
            compact
            testId="rules-community-detail-risk-banner"
          />

          <CommunityShareEngagementBar
            kind="rule"
            shareId={item.shareId}
            initialLikes={preview?.likes ?? item.likes}
            uses={preview?.uses ?? item.uses}
            onLikesUpdated={(likes) => {
              onLikesUpdated?.(item.shareId, likes);
            }}
          />

          {displayTags.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {displayTags.map((tag) => (
                <span
                  key={tag}
                  className="rounded-full border border-border bg-background px-2 py-0.5 text-[11px] text-muted-foreground"
                >
                  #{tag}
                </span>
              ))}
            </div>
          )}

          {isLoading && (
            <div
              className="flex items-center gap-2 rounded-xl border border-border bg-muted/40 px-4 py-6 text-xs text-muted-foreground"
              data-testid="rules-community-detail-loading"
            >
              <Loader2Icon
                aria-hidden="true"
                className="h-4 w-4 animate-spin"
              />
              <span>
                {t("communityShare.import.loading", {
                  defaultValue:
                    "Loading shared content and running safety checks...",
                })}
              </span>
            </div>
          )}

          {loadError && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-3 text-xs text-destructive"
              data-testid="rules-community-detail-error"
            >
              <AlertTriangleIcon
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0"
              />
              <span>{loadError}</span>
            </div>
          )}

          {preview?.blocked && (
            <div
              role="alert"
              className="space-y-1.5 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-3 text-xs text-destructive"
              data-testid="rules-community-detail-blocked"
            >
              <div className="flex items-center gap-2 font-semibold">
                <ShieldAlertIcon
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0"
                />
                <span>
                  {t("communityShare.import.blockedTitle", {
                    defaultValue:
                      "This shared item failed safety checks and cannot be imported.",
                  })}
                </span>
              </div>
              {preview.safetyIssues.map((issue, index) => (
                <div key={`${issue.code}-${index}`} className="leading-5">
                  {issue.message}
                </div>
              ))}
            </div>
          )}

          {rulePayload && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-foreground">
                {t("rules.store.contentPreviewLabel", {
                  defaultValue: "Rule content preview (Markdown)",
                })}
              </div>
              <pre
                data-testid="rules-community-detail-content"
                className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-muted/40 p-3.5 font-mono text-xs leading-5 text-foreground"
              >
                {rulePayload.content}
              </pre>
            </div>
          )}

          {preview && !preview.blocked && (
            <div className="space-y-3">
              {existingImport && (
                <div className="rounded-xl border border-primary/30 bg-primary/5 px-3.5 py-2.5 text-xs leading-5 text-foreground">
                  {existingImport.hasUpdate
                    ? t("communityShare.import.updateAvailableNotice", {
                        localVersion: existingImport.importedVersion,
                        remoteVersion: preview.version,
                        defaultValue:
                          "You imported v{{localVersion}} earlier. The author published v{{remoteVersion}}. Choose whether to update your local copy or save as a new item.",
                      })
                    : t("communityShare.import.alreadyImportedNotice", {
                        version: existingImport.importedVersion,
                        defaultValue:
                          "You already imported v{{version}} of this item. You can save another copy if needed.",
                      })}
                </div>
              )}

              <CommunityShareImportRuleTarget
                ruleFiles={ruleFiles}
                selectedTargetId={selectedRuleTargetId}
                existingRuleId={existingImport?.assetId}
                showUpdateTarget={Boolean(existingImport?.hasUpdate)}
                disabled={isImporting}
                onChange={(nextId) => {
                  setSelectedRuleTargetId(nextId);
                  if (importError) {
                    setImportError(null);
                  }
                }}
              />

              {!existingImport && isSelectedTargetOutOfSync && (
                <div
                  role="alert"
                  data-testid="rules-community-target-conflict-warning"
                  className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs leading-5 text-destructive"
                >
                  <AlertTriangleIcon
                    aria-hidden="true"
                    className="mt-0.5 h-4 w-4 shrink-0"
                  />
                  <span>
                    {t("rules.store.targetOutOfSyncBlocked", {
                      defaultValue:
                        "This rule file has unsynced external changes. Resolve the conflict in Rules first or create a new rule file instead.",
                    })}
                  </span>
                </div>
              )}

              {!existingImport &&
                !isSelectedTargetOutOfSync &&
                selectedTargetFile?.exists && (
                  <div
                    role="note"
                    data-testid="rules-community-target-overwrite-warning"
                    className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs leading-5 text-foreground"
                  >
                    <AlertTriangleIcon
                      aria-hidden="true"
                      className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
                    />
                    <span>
                      {t("rules.store.targetExistsWarning", {
                        name: `${selectedTargetFile.platformName} (${selectedTargetFile.name})`,
                        defaultValue:
                          "\"{{name}}\" already has content. You will be asked to confirm before overwriting, or keep \"Create new rule file\" to avoid overwriting.",
                      })}
                    </span>
                  </div>
                )}
            </div>
          )}

          {importError && (
            <div
              role="alert"
              data-testid="rules-community-detail-import-error"
              className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs leading-5 text-destructive"
            >
              <AlertTriangleIcon
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0"
              />
              <span>{importError}</span>
            </div>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        isOpen={pendingConfirm !== null}
        onClose={() => {
          setPendingConfirm(null);
        }}
        onConfirm={() => {
          const confirmed = pendingConfirm;
          setPendingConfirm(null);
          if (confirmed) {
            void executeImport(confirmed.mode, confirmed.confirmRuleOverwrite);
          }
        }}
        title={t("rules.store.overwriteConfirmTitle", {
          defaultValue: "Overwrite existing rule file?",
        })}
        message={t("rules.store.overwriteConfirmMessage", {
          name: confirmTargetLabel,
          defaultValue:
            "\"{{name}}\" already has local content. Importing into it will replace the current rule (PromptHub keeps a version snapshot in history). Choose \"Create new rule file\" if you want to keep both.",
        })}
        confirmText={t("rules.store.overwriteConfirmAction", {
          defaultValue: "Overwrite and import",
        })}
        cancelText={t("common.cancel", { defaultValue: "Cancel" })}
        variant="destructive"
        isLoading={isImporting}
      />
    </>
  );
}
