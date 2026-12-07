import { useEffect, useRef, useState } from "react";
import { AlertTriangleIcon, Loader2Icon } from "lucide-react";
import { useTranslation } from "react-i18next";
import type {
  CommunityShareDeepLinkEvent,
  CommunityShareRemotePreview,
  ImportCommunityShareMode,
  ImportCommunityShareResult,
} from "@prompthub/shared/types";

import { useMcpStore } from "../../stores/mcp.store";
import { usePromptStore } from "../../stores/prompt.store";
import { useUIStore } from "../../stores/ui.store";
import { Modal } from "../ui/Modal";
import { useToast } from "../ui/Toast";
import {
  CommunityShareImportErrorModal,
  CommunityShareImportFooter,
} from "./CommunityShareImportFooter";
import { CommunityShareImportPreviewBody } from "./CommunityShareImportPreviewBody";
import {
  getShareErrorMessage,
  splitShareMcpInputValues,
} from "./community-share-utils";
import styles from "./CommunityShareImportDialog.module.css";

export interface CommunityShareImportDialogProps {
  event: CommunityShareDeepLinkEvent | null;
  onClose: () => void;
  onImported?: (result: ImportCommunityShareResult) => void;
}

/**
 * `prompthub://share/<kind>/<id>` 深链唤起预览与安全确认弹窗。
 * 严格遵循“绝不静默入库”原则，支持 MCP `inputSpecs` 填参与重复导入二选一。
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
        onClose={props.onClose}
      />
    );
  }

  return (
    <CommunityShareImportDialogOpen
      event={props.event}
      onClose={props.onClose}
      onImported={props.onImported}
    />
  );
}

function CommunityShareImportDialogOpen({
  event,
  onClose,
  onImported,
}: {
  event: Extract<CommunityShareDeepLinkEvent, { type: "share:open" }>;
  onClose: () => void;
  onImported?: (result: ImportCommunityShareResult) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const { showToast } = useToast();

  const [preview, setPreview] = useState<CommunityShareRemotePreview | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [mcpInputValues, setMcpInputValues] = useState<Record<string, string>>({});
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});
  const [missingMcpKeys, setMissingMcpKeys] = useState<Set<string>>(() => new Set());

  const fetchSeqRef = useRef(0);

  useEffect(() => {
    fetchSeqRef.current += 1;
    setPreview(null);
    setLoadError(null);
    setImportError(null);
    setMcpInputValues({});
    setRevealedKeys({});
    setMissingMcpKeys(new Set());

    if (typeof window.api?.communityShare?.fetchSharePreview !== "function") {
      setLoadError(
        t("communityShare.import.unavailable", {
          defaultValue: "Community share import is unavailable in this runtime.",
        }),
      );
      return;
    }

    const requestSeq = fetchSeqRef.current;
    setIsLoading(true);
    void window.api.communityShare
      .fetchSharePreview(event.kind, event.shareId)
      .then((result) => {
        if (fetchSeqRef.current !== requestSeq) {
          return;
        }
        setPreview(result);
      })
      .catch((error) => {
        if (fetchSeqRef.current !== requestSeq) {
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
        if (fetchSeqRef.current === requestSeq) {
          setIsLoading(false);
        }
      });
  }, [event, t]);

  const handleImport = async (mode: ImportCommunityShareMode) => {
    if (!preview || preview.blocked || isImporting) {
      return;
    }

    let mcpEnvValues: Record<string, string> | undefined = undefined;
    let mcpHeaderValues: Record<string, string> | undefined = undefined;
    if (preview.payload.kind === "mcp") {
      const parsed = splitShareMcpInputValues(
        preview.payload.inputSpecs,
        mcpInputValues,
      );
      if (parsed.missingKeys.size > 0) {
        setMissingMcpKeys(parsed.missingKeys);
        setImportError(
          t("communityShare.import.missingMcpInputs", {
            defaultValue: "Please fill in all required configuration fields.",
          }),
        );
        return;
      }
      mcpEnvValues = parsed.envValues;
      mcpHeaderValues = parsed.headerValues;
    }

    setIsImporting(true);
    setImportError(null);
    try {
      let targetAssetId: string | undefined = undefined;
      if (mode === "update") {
        targetAssetId = preview.existingImport?.assetId;
      }
      const result = await window.api.communityShare.importShare({
        kind: preview.kind,
        shareId: preview.shareId,
        mode,
        targetAssetId,
        mcpEnvValues,
        mcpHeaderValues,
      });

      if (result.kind === "prompt") {
        await usePromptStore.getState().fetchPrompts().catch(() => undefined);
        useUIStore.getState().setAppModule("prompt");
        usePromptStore.getState().selectPrompt(result.assetId);
      } else if (result.kind === "mcp") {
        await useMcpStore.getState().refreshLibrary().catch(() => undefined);
        useUIStore.getState().setAppModule("mcp");
        useMcpStore.getState().selectServer(result.assetId);
        useMcpStore.getState().setSelectedTab("library");
      } else {
        useUIStore.getState().setAppModule("rules");
      }

      showToast(
        t("communityShare.import.success", {
          defaultValue: "Imported to your library.",
        }),
        "success",
      );
      onImported?.(result);
      onClose();
    } catch (error) {
      setImportError(
        getShareErrorMessage(
          error,
          t("communityShare.import.failed", {
            defaultValue: "Could not import this item. Please try again.",
          }),
        ),
      );
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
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
            <span>
              {t("communityShare.import.loading", {
                defaultValue: "Loading shared content and running safety checks...",
              })}
            </span>
          </div>
        )}

        {loadError && (
          <div
            role="alert"
            className={`${styles.notice} ${styles.noticeError}`}
            data-testid="community-share-import-error"
          >
            <AlertTriangleIcon
              aria-hidden="true"
              className="mt-0.5 h-4 w-4 shrink-0"
            />
            <span>{loadError}</span>
          </div>
        )}

        {preview && (
          <CommunityShareImportPreviewBody
            preview={preview}
            mcpInputValues={mcpInputValues}
            revealedKeys={revealedKeys}
            missingMcpKeys={missingMcpKeys}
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
              setRevealedKeys((current) => ({
                ...current,
                [key]: !current[key],
              }));
            }}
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
          onClose={onClose}
        />
      </div>
    </Modal>
  );
}
