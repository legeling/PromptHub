import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { AlertCircleIcon, Loader2Icon } from "lucide-react";
import { useTranslation } from "react-i18next";

import type {
  PromptStoreEntryDetail,
  PromptStoreVariable,
  Variable,
  VariableType,
} from "@prompthub/shared/types";

import {
  copyTextToClipboard,
  hasUserDefinedPromptVariables,
  resolvePromptCopyText,
} from "../prompt/prompt-copy-utils";
import { VariableInputModal } from "../prompt/VariableInputModal";
import { Modal } from "../ui/Modal";
import { useToast } from "../ui/Toast";
import {
  STORE_VARIABLE_CACHE_PREFIX,
  resolveDefaultContentLang,
  resolveLocalizedStoreText,
  type PromptStoreCollectStatus,
} from "./prompt-store-utils";
import { PromptStoreDetailBody } from "./PromptStoreDetailBody";
import { PromptStoreDetailFooter } from "./PromptStoreDetailFooter";
import styles from "./PromptStoreDetailModal.module.css";

export interface PromptStoreDetailModalProps {
  isOpen: boolean;
  detail: PromptStoreEntryDetail | null;
  isLoading: boolean;
  notFound: boolean;
  loadError: string | null;
  isCollected: boolean;
  collectStatus: PromptStoreCollectStatus;
  collectErrorAsset: string | null;
  collectErrorMessage: string | null;
  canOpenInLibrary: boolean;
  onClose: () => void;
  onCollect: (locale: "zh" | "en") => Promise<void>;
  onOpenInLibrary: () => void;
}

const DEFAULT_STORE_VARIABLE_TYPE: VariableType = "textarea";
const SELECT_STORE_VARIABLE_TYPE: VariableType = "select";

/**
 * 将商店条目的 `PromptStoreVariable[]` 结构化声明映射为 `VariableInputModal` 所需的 `Variable[]` 定义，
 * 确保商店免收藏试用与工作区保持一致的必填校验与下拉选项约束。
 *
 * @param storeVariables - 商店条目变量声明列表
 * @returns 标准化 `Variable[]` 定义数组
 * @throws {never} 本函数为纯数据映射，不抛出异常
 */
function mapStoreVariablesToDefinitions(
  storeVariables: readonly PromptStoreVariable[] | undefined,
): Variable[] {
  if (!storeVariables || storeVariables.length === 0) {
    return [];
  }

  return storeVariables.map((item) => {
    let variableType: VariableType = DEFAULT_STORE_VARIABLE_TYPE;
    if (item.type) {
      variableType = item.type;
    } else if (item.options && item.options.length > 0) {
      variableType = SELECT_STORE_VARIABLE_TYPE;
    }

    const mapped: Variable = {
      name: item.name,
      type: variableType,
      required: item.required === true,
    };
    if (item.defaultValue !== undefined) {
      mapped.defaultValue = item.defaultValue;
    }
    if (item.options && item.options.length > 0) {
      mapped.options = [...item.options];
    }
    return mapped;
  });
}

/**
 * 商店条目详情弹窗：整合多模态预览、免收藏直调 `VariableInputModal` 试用、安全提示及收藏闭环。
 *
 * @param {PromptStoreDetailModalProps} props 详情弹窗属性
 * @returns {JSX.Element | null} 弹窗元素
 * @throws {Error} 本函数不主动抛出异常
 */
export function PromptStoreDetailModal({
  isOpen,
  detail,
  isLoading,
  notFound,
  loadError,
  isCollected,
  collectStatus,
  collectErrorAsset,
  collectErrorMessage,
  canOpenInLibrary,
  onClose,
  onCollect,
  onOpenInLibrary,
}: PromptStoreDetailModalProps): JSX.Element | null {
  const { i18n, t } = useTranslation();
  const { showToast } = useToast();

  const [contentLang, setContentLang] = useState<"zh" | "en">(() =>
    resolveDefaultContentLang(i18n.language),
  );
  const [isVariableModalOpen, setIsVariableModalOpen] = useState(false);

  useEffect(() => {
    setIsVariableModalOpen(false);
    setContentLang(resolveDefaultContentLang(i18n.language));
  }, [detail?.id, i18n.language]);

  const mappedVariableDefinitions = useMemo(
    () => mapStoreVariablesToDefinitions(detail?.variables),
    [detail?.variables],
  );

  if (!isOpen) {
    return null;
  }

  let modalTitle = t("promptStore.title", {
    defaultValue: "Prompt Store",
  });
  let modalSubtitle: string | undefined;
  let activeUserPrompt = "";
  let activeSystemPrompt = "";

  if (detail) {
    modalTitle = resolveLocalizedStoreText(detail.title, i18n.language);
    modalSubtitle = resolveLocalizedStoreText(detail.description, i18n.language);
    activeUserPrompt = resolveLocalizedStoreText(detail.userPrompt, contentLang);
    activeSystemPrompt = resolveLocalizedStoreText(
      detail.systemPrompt,
      contentLang,
    );
  }

  const needsVariableFill = hasUserDefinedPromptVariables(
    undefined,
    activeUserPrompt,
  );
  const hasBlockedSafety = Boolean(
    detail?.safetyWarnings.some((item) => item.severity === "blocked"),
  );
  const effectiveCollected =
    isCollected ||
    collectStatus === "collected" ||
    collectStatus === "already_installed";

  const handleTryCopy = async (): Promise<void> => {
    if (!detail) {
      return;
    }

    if (needsVariableFill) {
      setIsVariableModalOpen(true);
      return;
    }

    const text = await resolvePromptCopyText({
      systemPrompt: activeSystemPrompt,
      userPrompt: activeUserPrompt,
    });
    try {
      await copyTextToClipboard(text);
      showToast(
        t("toast.copied", {
          defaultValue: "Copied",
        }),
        "success",
      );
    } catch {
      showToast(
        t("promptStore.detailCopyError", {
          defaultValue: "Could not copy to clipboard. Please try again.",
        }),
        "error",
      );
    }
  };

  let bodyContent: ReactNode;
  if (isLoading) {
    bodyContent = (
      <div className={styles.centerState} data-testid="prompt-store-detail-loading">
        <Loader2Icon aria-hidden="true" className="h-6 w-6 animate-spin" />
        <span>
          {t("promptStore.detailLoading", {
            defaultValue: "Loading prompt details...",
          })}
        </span>
      </div>
    );
  } else if (notFound) {
    bodyContent = (
      <div className={styles.centerState} data-testid="prompt-store-detail-not-found">
        <AlertCircleIcon aria-hidden="true" className="h-6 w-6" />
        <span>
          {t("promptStore.detailNotFound", {
            defaultValue: "This prompt could not be found.",
          })}
        </span>
      </div>
    );
  } else if (loadError || !detail) {
    bodyContent = (
      <div className={styles.centerState} data-testid="prompt-store-detail-error">
        <AlertCircleIcon aria-hidden="true" className="h-6 w-6" />
        <span>{loadError}</span>
      </div>
    );
  } else {
    bodyContent = (
      <PromptStoreDetailBody
        detail={detail}
        modalTitle={modalTitle}
        contentLang={contentLang}
        activeSystemPrompt={activeSystemPrompt}
        activeUserPrompt={activeUserPrompt}
        onContentLangChange={setContentLang}
      />
    );
  }

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        size="xl"
        showCloseButton
        title={modalTitle}
        subtitle={modalSubtitle}
      >
        <div className={styles.container}>
          <div className={styles.body}>{bodyContent}</div>

          {detail && (
            <PromptStoreDetailFooter
              needsVariableFill={needsVariableFill}
              mediaCount={detail.media.examples?.length ?? 0}
              hasBlockedSafety={hasBlockedSafety}
              effectiveCollected={effectiveCollected}
              collectStatus={collectStatus}
              collectErrorAsset={collectErrorAsset}
              collectErrorMessage={collectErrorMessage}
              canOpenInLibrary={canOpenInLibrary}
              communityShareId={detail.communityShareId}
              likeCount={detail.likeCount}
              useCount={detail.installCount}
              onTryCopy={() => {
                void handleTryCopy();
              }}
              onCollect={() => {
                void onCollect(contentLang);
              }}
              onOpenInLibrary={onOpenInLibrary}
            />
          )}
        </div>
      </Modal>

      {detail && isVariableModalOpen && (
        <VariableInputModal
          isOpen={isVariableModalOpen}
          onClose={() => {
            setIsVariableModalOpen(false);
          }}
          promptId={`${STORE_VARIABLE_CACHE_PREFIX}${detail.id}`}
          systemPrompt={undefined}
          userPrompt={activeUserPrompt}
          variableDefinitions={mappedVariableDefinitions}
          mode="copy"
          onCopy={async (filledPrompt) => {
            // 免收藏试用只写剪贴板，不写 SQLite 也不触发本地使用次数更新。
            try {
              await copyTextToClipboard(filledPrompt);
              showToast(
                t("toast.copied", {
                  defaultValue: "Copied",
                }),
                "success",
              );
              setIsVariableModalOpen(false);
              return true;
            } catch {
              showToast(
                t("promptStore.detailCopyError", {
                  defaultValue: "Could not copy to clipboard. Please try again.",
                }),
                "error",
              );
              return false;
            }
          }}
        />
      )}
    </>
  );
}
