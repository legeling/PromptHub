import { useCallback, useRef, useState } from "react";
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
 * 管理商店条目详情读取、一键收藏四态（按 `entryId` 严格隔离异步回执）以及回跳本地提示词库。
 *
 * @param {Set<string>} installedIds 当前已收藏的商店 ID 集合
 * @param {(id: string) => void} onEntryCollected 收藏成功回调（用于同步全局已收藏态并防迟到列表覆盖）
 * @returns {PromptStoreDetailController} 详情与收藏状态控制器
 * @throws {Error} 本函数不主动抛出异常
 */
export function usePromptStoreDetail(
  installedIds: Set<string>,
  onEntryCollected: (id: string) => void,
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

  // 递增详情序号与当前选中 ID ref 共同隔离并发响应，防止切换条目后迟到回执污染新弹窗。
  const detailRequestIdRef = useRef(0);
  const selectedEntryIdRef = useRef<string | null>(null);
  const collectingIdsRef = useRef<Set<string>>(new Set());

  const openEntryDetail = useCallback(
    async (id: string): Promise<void> => {
      const requestId = detailRequestIdRef.current + 1;
      detailRequestIdRef.current = requestId;
      selectedEntryIdRef.current = id;

      setSelectedEntryId(id);
      setSelectedDetail(null);
      setIsDetailLoading(true);
      setDetailNotFound(false);
      setDetailError(null);
      setCollectErrorAsset(null);
      setCollectErrorMessage(null);

      if (collectingIdsRef.current.has(id)) {
        setCollectStatus("collecting");
      } else if (installedIds.has(id)) {
        setCollectStatus("collected");
      } else {
        setCollectStatus("idle");
      }

      try {
        const detail = await window.api.promptStore.getDetail(id);
        if (
          detailRequestIdRef.current !== requestId ||
          selectedEntryIdRef.current !== id
        ) {
          return;
        }

        if (detail === null) {
          setDetailNotFound(true);
          return;
        }

        setSelectedDetail(detail);
      } catch {
        if (
          detailRequestIdRef.current !== requestId ||
          selectedEntryIdRef.current !== id
        ) {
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
    selectedEntryIdRef.current = null;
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
      if (!selectedDetail) {
        return;
      }

      // 锁定本次收藏目标 ID，确保异步返回时只更新归属条目而不污染已切换的新详情弹窗。
      const targetId = selectedDetail.id;
      if (collectingIdsRef.current.has(targetId)) {
        return;
      }

      collectingIdsRef.current.add(targetId);
      if (selectedEntryIdRef.current === targetId) {
        setCollectStatus("collecting");
        setCollectErrorAsset(null);
        setCollectErrorMessage(null);
      }

      try {
        const result = await window.api.promptStore.install({
          id: targetId,
          locale,
        });

        collectingIdsRef.current.delete(targetId);
        onEntryCollected(targetId);

        setLocalPromptIdsByStoreId((previous) => ({
          ...previous,
          [targetId]: result.prompt.id,
        }));

        if (result.alreadyInstalled) {
          if (selectedEntryIdRef.current === targetId) {
            setCollectStatus("already_installed");
          }
          showToast(
            t("promptStore.detailAlreadyCollectedToast", {
              defaultValue: "Already in your prompt library",
            }),
            "info",
          );
          return;
        }

        if (selectedEntryIdRef.current === targetId) {
          setCollectStatus("collected");
        }
        showToast(
          t("promptStore.detailCollectedToast", {
            defaultValue: "Saved to your prompt library",
          }),
          "success",
        );
        await fetchPrompts();
      } catch (error) {
        collectingIdsRef.current.delete(targetId);

        if (selectedEntryIdRef.current !== targetId) {
          return;
        }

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
    [fetchPrompts, onEntryCollected, selectedDetail, showToast, t],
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
