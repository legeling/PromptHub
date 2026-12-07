import { useEffect } from "react";
import { create } from "zustand";
import type {
  CommunityShareKind,
  CommunityShareLocalRecord,
} from "@prompthub/shared/types";

/** 社区分享状态胶囊枚举。 */
export type CommunityShareBadgeStatus =
  | "unshared"
  | "public"
  | "unlisted"
  | "outdated";

interface CommunityShareStoreState {
  records: CommunityShareLocalRecord[];
  hasLoaded: boolean;
  isLoading: boolean;
  loadRecords: (force?: boolean) => Promise<CommunityShareLocalRecord[]>;
  upsertRecord: (record: CommunityShareLocalRecord) => void;
  removeRecordByShareId: (shareId: string) => void;
  reset: () => void;
}

let inFlightLoadPromise: Promise<CommunityShareLocalRecord[]> | null = null;
let recordsMutationSeq = 0;

/**
 * 计算单条资产的社区分享徽章状态。
 *
 * @param {CommunityShareLocalRecord | undefined} record 本地已分享记录
 * @param {string | undefined} currentContentDigest 本地当前内容摘要（用于检测待同步漂移）
 * @returns {CommunityShareBadgeStatus} 分享状态
 * @throws {never} 纯函数不抛出异常
 */
export function resolveCommunityShareBadgeStatus(
  record: CommunityShareLocalRecord | undefined,
  currentContentDigest?: string,
): CommunityShareBadgeStatus {
  if (!record) {
    return "unshared";
  }

  if (
    typeof currentContentDigest === "string" &&
    currentContentDigest.length > 0 &&
    record.contentDigest.length > 0 &&
    currentContentDigest !== record.contentDigest
  ) {
    return "outdated";
  }

  if (record.visibility === "unlisted") {
    return "unlisted";
  }

  return "public";
}

/**
 * 判断渲染环境是否具备桌面端社区分享 Preload API。
 *
 * @returns {boolean} 是否可调用 `window.api.communityShare`
 * @throws {never} 纯函数不抛出异常
 */
export function hasCommunityShareApi(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.api?.communityShare?.listLocalRecords === "function"
  );
}

/**
 * 社区分享本地记录全局 Store：同步详情页徽章、发布/更新/下架状态，绝不缓存明文管理 Token。
 */
export const useCommunityShareStore = create<CommunityShareStoreState>(
  (set, get) => ({
    records: [],
    hasLoaded: false,
    isLoading: false,

    loadRecords: async (force = false) => {
      if (!hasCommunityShareApi()) {
        set({ hasLoaded: true, isLoading: false });
        return get().records;
      }

      if (!force && get().hasLoaded) {
        return get().records;
      }

      if (!force && inFlightLoadPromise !== null) {
        return inFlightLoadPromise;
      }

      const seq = ++recordsMutationSeq;
      set({ isLoading: true });
      const request = window.api.communityShare
        .listLocalRecords()
        .then((records) => {
          if (seq === recordsMutationSeq) {
            set({
              records,
              hasLoaded: true,
              isLoading: false,
            });
          } else {
            set({ isLoading: false });
          }
          return get().records;
        })
        .catch(() => {
          set({ isLoading: false });
          return get().records;
        })
        .finally(() => {
          if (inFlightLoadPromise === request) {
            inFlightLoadPromise = null;
          }
        });

      inFlightLoadPromise = request;
      return request;
    },

    upsertRecord: (record) => {
      recordsMutationSeq += 1;
      set((state) => {
        const nextRecords: CommunityShareLocalRecord[] = [];
        let replaced = false;

        for (const existing of state.records) {
          const isSameRecord =
            existing.shareId === record.shareId ||
            (existing.kind === record.kind &&
              existing.assetId === record.assetId);
          if (isSameRecord) {
            if (!replaced) {
              nextRecords.push(record);
              replaced = true;
            }
            continue;
          }
          nextRecords.push(existing);
        }

        if (!replaced) {
          nextRecords.unshift(record);
        }

        return {
          records: nextRecords,
          hasLoaded: true,
        };
      });
    },

    removeRecordByShareId: (shareId) => {
      recordsMutationSeq += 1;
      set((state) => ({
        records: state.records.filter((item) => item.shareId !== shareId),
      }));
    },

    reset: () => {
      recordsMutationSeq += 1;
      inFlightLoadPromise = null;
      set({
        records: [],
        hasLoaded: false,
        isLoading: false,
      });
    },
  }),
);

/**
 * 订阅指定资产的社区分享本地记录与状态胶囊枚举，并在首次挂载时自动拉取本地索引。
 *
 * @param {CommunityShareKind} kind 资产类型（`prompt` / `rule` / `mcp`）
 * @param {string | null | undefined} assetId 本地资产 ID
 * @param {string | undefined} currentContentDigest 可选当前内容摘要，用于判定待更新漂移态
 * @returns {{ record: CommunityShareLocalRecord | undefined; status: CommunityShareBadgeStatus; refreshRecords: () => Promise<CommunityShareLocalRecord[]> }} 分享状态视图
 * @throws {never} 内部消化加载错误，不抛出异常
 */
export function useCommunityShareRecord(
  kind: CommunityShareKind,
  assetId: string | null | undefined,
  currentContentDigest?: string,
): {
  record: CommunityShareLocalRecord | undefined;
  status: CommunityShareBadgeStatus;
  refreshRecords: () => Promise<CommunityShareLocalRecord[]>;
} {
  const records = useCommunityShareStore((state) => state.records);
  const hasLoaded = useCommunityShareStore((state) => state.hasLoaded);
  const loadRecords = useCommunityShareStore((state) => state.loadRecords);

  useEffect(() => {
    if (!hasLoaded && assetId) {
      void loadRecords(false);
    }
  }, [assetId, hasLoaded, loadRecords]);

  let record: CommunityShareLocalRecord | undefined = undefined;
  if (assetId) {
    record = records.find(
      (item) => item.kind === kind && item.assetId === assetId,
    );
  }

  const status = resolveCommunityShareBadgeStatus(record, currentContentDigest);

  return {
    record,
    status,
    refreshRecords: () => loadRecords(true),
  };
}
