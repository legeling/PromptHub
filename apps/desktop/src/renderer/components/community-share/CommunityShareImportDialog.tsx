import { useEffect, useRef, useState } from "react";
import { AlertTriangleIcon, Loader2Icon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunityShareDeepLinkEvent,
  CommunityShareRemotePreview,
  ImportCommunityShareMode,
  ImportCommunityShareResult,
} from "@prompthub/shared/types";

import { useRulesStore } from "../../stores/rules.store";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Modal } from "../ui/Modal";
import { useToast } from "../ui/Toast";
import {
  CommunityShareImportErrorModal,
  CommunityShareImportFooter,
} from "./CommunityShareImportFooter";
import { CommunityShareImportPreviewBody } from "./CommunityShareImportPreviewBody";
import { AUTO_CREATE_RULE_TARGET } from "./CommunityShareImportRuleTarget";
import {
  buildShareImportRequest,
  navigateToImportedAsset,
  refreshImportedAssetStore,
} from "./community-share-import-sync";
import { getShareErrorMessage } from "./community-share-utils";
import styles from "./CommunityShareImportDialog.module.css";

export interface CommunityShareImportDialogProps {
  event: CommunityShareDeepLinkEvent | null;
  sessionId?: number;
  onClose: (sessionId?: number) => void;
  onImported?: (result: ImportCommunityShareResult) => void;
}

/**
 * `prompthub://share/<kind>/<id>` 深链唤起预览与安全确认弹窗。
 * 严格遵循“绝不静默入库”原则，支持 MCP `inputSpecs` 填参、Rules 目标选择、重复导入二选一与会话竞态隔离。
 *
 * @param {CommunityShareImportDialogProps} props 深链弹窗入参
 * @returns {JSX.Element | null} 确认导入弹窗
 * @throws {never} 所有网络与导入异常均内联呈现
 */
export function CommunityShareImportDialog(
  props: CommunityShareImportDialogProps,
): JSX.Element | null {
  if (!props.event) {
    return null;
  }

  if (props.event.type === "share:error") {
    return (
      <CommunityShareImportErrorModal
        errorCode={props.event.errorCode}
        onClose={() => {
          props.onClose(props.sessionId);
        }}
      />
    );
  }

  return (
    <CommunityShareImportDialogOpen
      event={props.event}
      sessionId={props.sessionId}
      onClose={props.onClose}
      onImported={props.onImported}
    />
  );
}

function CommunityShareImportDialogOpen({
  event,
  sessionId,
  onClose,
  onImported,
}: {
  event: Extract<CommunityShareDeepLinkEvent, { type: "share:open" }>;
  sessionId?: number;
  onClose: (sessionId?: number) => void;
  onImported?: (result: ImportCommunityShareResult) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const ruleFiles = useRulesStore((state) => state.availableFiles);

  const [preview, setPreview] = useState<CommunityShareRemotePreview | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [mcpInputValues, setMcpInputValues] = useState<Record<string, string>>({});
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [missingMcpKeys, setMissingMcpKeys] = useState<Set<string>>(() => new Set());
  const [selectedRuleTargetId, setSelectedRuleTargetId] = useState(AUTO_CREATE_RULE_TARGET);
  const [pendingOverwriteMode, setPendingOverwriteMode] =
    useState<ImportCommunityShareMode | null>(null);

  const activeSessionRef = useRef(0);

  useEffect(() => {
    const currentSession = activeSessionRef.current + 1;
    activeSessionRef.current = currentSession;
    setPreview(null);
    setLoadError(null);
    setImportError(null);
    setIsImporting(false);
    setMcpInputValues({});
    setRevealedKeys({});
    setMissingMcpKeys(new Set());
    setSelectedRuleTargetId(AUTO_CREATE_RULE_TARGET);
    setPendingOverwriteMode(null);

    if (event.kind === "rule" && !useRulesStore.getState().hasLoadedFiles) {
      void useRulesStore.getState().loadFiles({ selectInitial: false }).catch(() => undefined);
    }

    if (typeof window.api?.communityShare?.fetchSharePreview !== "function") {
      setLoadError(
        t("communityShare.import.unavailable", {
          defaultValue: "Community share import is unavailable in this runtime.",
        }),
      );
      setIsLoading(false);
      return () => {
        activeSessionRef.current += 1;
      };
    }

    setIsLoading(true);
    void window.api.communityShare
      .fetchSharePreview(event.kind, event.shareId)
      .then((result) => {
        if (activeSessionRef.current !== currentSession) {
          return;
        }
        setPreview(result);
      })
      .catch((error) => {
        if (activeSessionRef.current !== currentSession) {
          return;
        }
        setLoadError(
          getShareErrorMessage(
            error,
            t("communityShare.import.fetchFailed", {
              defaultValue:
                "This share link is unavailable or was removed by its author.",
            }),
          ),
        );
      })
      .finally(() => {
        if (activeSessionRef.current === currentSession) {
          setIsLoading(false);
        }
      });

    return () => {
      activeSessionRef.current += 1;
    };
  }, [event, sessionId, t]);

  const handleClose = () => {
    onClose(sessionId);
  };

  const selectedRuleTargetFile =
    selectedRuleTargetId !== AUTO_CREATE_RULE_TARGET
      ? (ruleFiles.find((file) => file.id === selectedRuleTargetId) ?? null)
      : null;
  const existingImport = preview?.existingImport;
  const existingRuleFile =
    preview?.payload.kind === "rule" && existingImport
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
  ) => {
    if (!preview || preview.blocked || isImporting) {
      return;
    }

    const built = buildShareImportRequest(
      preview,
      mode,
      mcpInputValues,
      selectedRuleTargetId,
      { confirmRuleOverwrite },
    );
    if ("missingMcpKeys" in built) {
      setMissingMcpKeys(built.missingMcpKeys);
      setImportError(
        t("communityShare.import.missingMcpInputs", {
          defaultValue: "Please fill in all required configuration fields.",
        }),
      );
      return;
    }

    const currentSession = activeSessionRef.current;
    const currentExternalSessionId = sessionId;
    setIsImporting(true);
    setImportError(null);
    try {
      const result = await window.api.communityShare.importShare(built.request);

      await refreshImportedAssetStore(result);
      if (activeSessionRef.current !== currentSession) {
        return;
      }

      navigateToImportedAsset(result);
      showToast(
        t("communityShare.import.success", { defaultValue: "Imported to your library." }),
        "success",
      );
      onImported?.(result);
      onClose(currentExternalSessionId);
    } catch (error) {
      if (activeSessionRef.current !== currentSession) {
        return;
      }
      setImportError(formatImportError(error));
    } finally {
      if (activeSessionRef.current === currentSession) {
        setIsImporting(false);
      }
    }
  };

  const handleImport = async (mode: ImportCommunityShareMode) => {
    if (!preview || preview.blocked || isImporting) {
      return;
    }

    if (preview.payload.kind === "rule" && mode === "update") {
      if (existingRuleFile?.syncStatus === "out-of-sync") {
        setImportError(
          t("rules.store.targetOutOfSyncBlocked", {
            defaultValue:
              "This rule file has unsynced external changes. Resolve the conflict in Rules first or create a new rule file instead.",
          }),
        );
        return;
      }
      setPendingOverwriteMode("update");
      return;
    }

    if (
      preview.payload.kind === "rule" &&
      mode === "create" &&
      selectedRuleTargetFile !== null
    ) {
      if (selectedRuleTargetFile.syncStatus === "out-of-sync") {
        setImportError(
          t("rules.store.targetOutOfSyncBlocked", {
            defaultValue:
              "This rule file has unsynced external changes. Resolve the conflict in Rules first or create a new rule file instead.",
          }),
        );
        return;
      }
      if (selectedRuleTargetFile.exists) {
        setPendingOverwriteMode(mode);
        return;
      }
    }

    await executeImport(mode, false);
  };

  const confirmTargetLabel =
    pendingOverwriteMode === "update"
      ? existingRuleFile
        ? `${existingRuleFile.platformName} (${existingRuleFile.name})`
        : (existingImport?.assetId ?? "")
      : selectedRuleTargetFile
        ? `${selectedRuleTargetFile.platformName} (${selectedRuleTargetFile.name})`
        : "";

  return (
    <>
      <Modal
      isOpen
      onClose={handleClose}
      title={t("communityShare.import.title", {
        defaultValue: "Import from Community Share",
      })}
      subtitle={preview?.title}
      closeOnBackdrop={!isImporting}
      closeOnEscape={!isImporting}
      showCloseButton={!isImporting}
      size="xl"
    >
      <div className={styles.container} data-testid="community-share-import-dialog">
        {isLoading && (
          <div className={styles.notice} data-testid="community-share-import-loading">
            <Loader2Icon aria-hidden="true" className="h-4 w-4 animate-spin" />
            <span>{t("communityShare.import.loading", { defaultValue: "Loading shared content and running safety checks..." })}</span>
          </div>
        )}
        {loadError && (
          <div role="alert" className={`${styles.notice} ${styles.noticeError}`} data-testid="community-share-import-error">
            <AlertTriangleIcon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{loadError}</span>
          </div>
        )}

        {preview && (
          <CommunityShareImportPreviewBody
            preview={preview}
            mcpInputValues={mcpInputValues}
            revealedKeys={revealedKeys}
            missingMcpKeys={missingMcpKeys}
            ruleFiles={ruleFiles}
            selectedRuleTargetId={selectedRuleTargetId}
            isImporting={isImporting}
            onMcpInputChange={(key, value) => {
              setMcpInputValues((current) => ({ ...current, [key]: value }));
              setMissingMcpKeys((current) => {
                if (!current.has(key)) {
                  return current;
                }
                const next = new Set(current);
                next.delete(key);
                return next;
              });
            }}
            onToggleReveal={(key) => {
              setRevealedKeys((current) => ({ ...current, [key]: !current[key] }));
            }}
            onRuleTargetChange={setSelectedRuleTargetId}
          />
        )}

        {importError && (
          <div role="alert" className={`${styles.notice} ${styles.noticeError}`}>
            <span>{importError}</span>
          </div>
        )}

        <CommunityShareImportFooter
          preview={preview}
          isImporting={isImporting}
          onImport={(mode) => {
            void handleImport(mode);
          }}
          onClose={handleClose}
        />
      </div>
    </Modal>

    <ConfirmDialog
      isOpen={pendingOverwriteMode !== null}
      onClose={() => {
        setPendingOverwriteMode(null);
      }}
      onConfirm={() => {
        const modeToRun = pendingOverwriteMode;
        setPendingOverwriteMode(null);
        if (modeToRun) {
          void executeImport(modeToRun, true);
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
