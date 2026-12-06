import { useCallback, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { useTranslation } from "react-i18next";

import type { PromptStoreEntryDetail } from "@prompthub/shared/types";
import {
  MARKET_SHA256_MISMATCH_CODE,
  parseMarketIntegrityError,
} from "@prompthub/shared/utils/market-security";

import { usePromptStore } from "../../stores/prompt.store";
import { useToast } from "../ui/Toast";
import type { PromptStoreCollectStatus } from "./prompt-store-utils";

export interface PromptStoreDetailController {
  selectedEntryId: string | null;
  selectedDetail: PromptStoreEntryDetail | null;
  isDetailLoading: boolean;
  detailNotFound: boolean;
  detailError: string | null;
  collectStatus: PromptStoreCollectStatus;
  collectErrorAsset: string | null;
  collectErrorMessage: string | null;
  collectedLocalPromptId: string | null;
  openEntryDetail: (id: string) => Promise<void>;
  closeEntryDetail: () => void;
  collectSelectedEntry: (locale: "zh" | "en") => Promise<void>;
  openCollectedPromptInLibrary: () => void;
}

/**
 * 管理商店条目详情读取、一键收藏四态（含幂等与 SHA-256 校验失败）以及回跳本地提示词库。
 *
 * @param {Set<string>} installedIds 当前已收藏的商店 ID 集合
 * @param {Dispatch<SetStateAction<Set<string>>>} setInstalledIds 更新已收藏集合的方法
 * @returns {PromptStoreDetailController} 详情与收藏状态控制器
 * @throws {Error} 本函数不主动抛出异常
 */
export function usePromptStoreDetail(
  installedIds: Set<string>,
  setInstalledIds: Dispatch<SetStateAction<Set<string>>>,
): PromptStoreDetailController {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const fetchPrompts = usePromptStore((state) => state.fetchPrompts);
  const selectPrompt = usePromptStore((state) => state.selectPrompt);
  const returnToListView = usePromptStore((state) => state.returnToListView);

  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] =
    useState<PromptStoreEntryDetail | null>(null);
  const [isDetailLoading, setIsDetailLoading] = useState(false);
  const [detailNotFound, setDetailNotFound] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [collectStatus, setCollectStatus] =
    useState<PromptStoreCollectStatus>("idle");
  const [collectErrorAsset, setCollectErrorAsset] = useState<string | null>(
    null,
  );
  const [collectErrorMessage, setCollectErrorMessage] = useState<string | null>(
    null,
  );
  const [localPromptIdsByStoreId, setLocalPromptIdsByStoreId] = useState<
    Record<string, string>
  >({});

  // 递增序号避免快速切换卡片时旧详情响应覆盖新选中条目。
  const detailRequestIdRef = useRef(0);

  const openEntryDetail = useCallback(
    async (id: string): Promise<void> => {
      const requestId = detailRequestIdRef.current + 1;
      detailRequestIdRef.current = requestId;

      setSelectedEntryId(id);
      setSelectedDetail(null);
      setIsDetailLoading(true);
      setDetailNotFound(false);
      setDetailError(null);
      setCollectErrorAsset(null);
      setCollectErrorMessage(null);

      if (installedIds.has(id)) {
        setCollectStatus("collected");
      } else {
        setCollectStatus("idle");
      }

      try {
        const detail = await window.api.promptStore.getDetail(id);
        if (detailRequestIdRef.current !== requestId) {
          return;
        }

        if (detail === null) {
          setDetailNotFound(true);
          return;
        }

        setSelectedDetail(detail);
      } catch {
        if (detailRequestIdRef.current !== requestId) {
          return;
        }

        setDetailError(
          t("promptStore.loadError", {
            defaultValue: "Could not load this prompt. Please try again.",
          }),
        );
      } finally {
        if (detailRequestIdRef.current === requestId) {
          setIsDetailLoading(false);
        }
      }
    },
    [installedIds, t],
  );

  const closeEntryDetail = useCallback(() => {
    detailRequestIdRef.current += 1;
    setSelectedEntryId(null);
    setSelectedDetail(null);
    setIsDetailLoading(false);
    setDetailNotFound(false);
    setDetailError(null);
    setCollectStatus("idle");
    setCollectErrorAsset(null);
    setCollectErrorMessage(null);
  }, []);

  const collectSelectedEntry = useCallback(
    async (locale: "zh" | "en"): Promise<void> => {
      if (!selectedDetail || collectStatus === "collecting") {
        return;
      }

      setCollectStatus("collecting");
      setCollectErrorAsset(null);
      setCollectErrorMessage(null);

      try {
        const result = await window.api.promptStore.install({
          id: selectedDetail.id,
          locale,
        });

        setInstalledIds((previous) => {
          const next = new Set(previous);
          next.add(selectedDetail.id);
          return next;
        });

        setLocalPromptIdsByStoreId((previous) => ({
          ...previous,
          [selectedDetail.id]: result.prompt.id,
        }));

        if (result.alreadyInstalled) {
          setCollectStatus("already_installed");
          showToast(
            t("promptStore.detailAlreadyCollectedToast", {
              defaultValue: "Already in your prompt library",
            }),
            "info",
          );
          return;
        }

        setCollectStatus("collected");
        showToast(
          t("promptStore.detailCollectedToast", {
            defaultValue: "Saved to your prompt library",
          }),
          "success",
        );
        await fetchPrompts();
      } catch (error) {
        const integrityError = parseMarketIntegrityError(error);
        if (
          integrityError !== null &&
          integrityError.code === MARKET_SHA256_MISMATCH_CODE
        ) {
          setCollectStatus("integrity_error");
          setCollectErrorAsset(integrityError.assetName);
          return;
        }

        setCollectStatus("error");
        setCollectErrorMessage(
          t("promptStore.detailCollectError", {
            defaultValue: "Could not save this prompt. Please try again.",
          }),
        );
      }
    },
    [
      collectStatus,
      fetchPrompts,
      selectedDetail,
      setInstalledIds,
      showToast,
      t,
    ],
  );

  const openCollectedPromptInLibrary = useCallback(() => {
    if (!selectedEntryId) {
      return;
    }

    const localId = localPromptIdsByStoreId[selectedEntryId];
    if (localId) {
      selectPrompt(localId);
    }

    closeEntryDetail();
    returnToListView();
  }, [
    closeEntryDetail,
    localPromptIdsByStoreId,
    returnToListView,
    selectPrompt,
    selectedEntryId,
  ]);

  let collectedLocalPromptId: string | null = null;
  if (selectedEntryId && localPromptIdsByStoreId[selectedEntryId]) {
    collectedLocalPromptId = localPromptIdsByStoreId[selectedEntryId];
  }

  return {
    selectedEntryId,
    selectedDetail,
    isDetailLoading,
    detailNotFound,
    detailError,
    collectStatus,
    collectErrorAsset,
    collectErrorMessage,
    collectedLocalPromptId,
    openEntryDetail,
    closeEntryDetail,
    collectSelectedEntry,
    openCollectedPromptInLibrary,
  };
}
