import { useEffect } from "react";
import { create } from "zustand";
import type {
  CommunityShareCatalogKind,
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
  catalogRevisionByKind: Record<CommunityShareCatalogKind, number>;
  loadRecords: (force?: boolean) => Promise<CommunityShareLocalRecord[]>;
  upsertRecord: (record: CommunityShareLocalRecord) => void;
  removeRecordByShareId: (shareId: string) => void;
  notifyCatalogChanged: (kind: CommunityShareCatalogKind) => void;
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

  if (record.hasPendingChanges === true) {
    return "outdated";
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
    catalogRevisionByKind: {
      prompt: 0,
      rule: 0,
      mcp: 0,
      skill: 0,
      plugin: 0,
    },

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

    notifyCatalogChanged: (kind) => {
      set((state) => ({
        catalogRevisionByKind: {
          ...state.catalogRevisionByKind,
          [kind]: state.catalogRevisionByKind[kind] + 1,
        },
      }));
    },

    reset: () => {
      recordsMutationSeq += 1;
      inFlightLoadPromise = null;
      set({
        records: [],
        hasLoaded: false,
        isLoading: false,
        catalogRevisionByKind: {
          prompt: 0,
          rule: 0,
          mcp: 0,
          skill: 0,
          plugin: 0,
        },
      });
    },
  }),
);

/**
 * 若指定资产已存在本地社区分享记录，则静默强制刷新分享记录索引，使详情顶栏实时反映 `hasPendingChanges`；
 * 未分享资产不触发任何多余 IPC。
 *
 * @param {CommunityShareKind} kind 资产类型（`prompt` / `rule` / `mcp`）
 * @param {string | null | undefined} assetId 本地资产 ID
 * @returns {void}
 * @throws {never} 静默刷新不抛出异常
 */
export function refreshCommunityShareRecordIfShared(
  kind: CommunityShareCatalogKind,
  assetId: string | null | undefined,
): void {
  if (!assetId || !hasCommunityShareApi()) {
    return;
  }

  const state = useCommunityShareStore.getState();
  const isShared = state.records.some(
    (item) => item.kind === kind && item.assetId === assetId,
  );
  if (!isShared) {
    return;
  }

  void state.loadRecords(true);
}

/**
 * 工作区级刷新时，仅当本机已缓存社区分享记录时才静默同步一次，避免未分享用户产生多余 IPC。
 *
 * @returns {void}
 * @throws {never} 静默刷新不抛出异常
 */
export function refreshCommunityShareRecordsIfLoaded(): void {
  if (!hasCommunityShareApi()) {
    return;
  }

  const state = useCommunityShareStore.getState();
  if (state.records.length === 0) {
    return;
  }

  void state.loadRecords(true);
}

/**
 * 通知对应资产类型的社区商店列表发生发布/更新/下架变更，触发商店即时刷新。
 *
 * @param {CommunityShareKind} kind 发生变更的社区资产类型
 * @returns {void}
 * @throws {never} 本函数不主动抛出异常
 */
export function notifyCommunityCatalogChanged(
  kind: CommunityShareCatalogKind,
): void {
  useCommunityShareStore.getState().notifyCatalogChanged(kind);
}

/**
 * 订阅指定资产的社区分享本地记录与状态胶囊枚举，并在首次挂载时自动拉取本地索引。
 *
 * @param {CommunityShareCatalogKind} kind 资产类型（`prompt` / `rule` / `mcp` / `skill` / `plugin`）
 * @param {string | null | undefined} assetId 本地资产 ID
 * @param {string | undefined} currentContentDigest 可选当前内容摘要，用于判定待更新漂移态
 * @returns {{ record: CommunityShareLocalRecord | undefined; status: CommunityShareBadgeStatus; refreshRecords: () => Promise<CommunityShareLocalRecord[]> }} 分享状态视图
 * @throws {never} 内部消化加载错误，不抛出异常
 */
export function useCommunityShareRecord(
  kind: CommunityShareCatalogKind,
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
