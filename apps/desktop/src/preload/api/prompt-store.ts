import { ipcRenderer } from "electron";

import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  MarketMirrorPreferences,
  MarketUpstreamListResponse,
  MarketUpstreamQuery,
  PromptStoreEntryDetail,
  PromptStoreInstallRequest,
  PromptStoreInstallResult,
  PromptStoreListQuery,
  PromptStoreListResponse,
} from "@prompthub/shared/types";

/**
 * 渲染进程访问零后端多模态 Prompt Store 的强类型 Preload API（挂载于 `window.api.promptStore`）。
 */
export const promptStoreApi = {
  /**
   * 检索商店 Prompt 列表（支持文本/生图/生视频筛选、信任分级、标签、搜索词与强制刷新）。
   *
   * @param query - 可选过滤与刷新参数
   * @returns 商店条目摘要、本地已收藏 ID、可用标签与诚实拉取状态
   */
  list: (query?: PromptStoreListQuery): Promise<PromptStoreListResponse> => {
    return ipcRenderer.invoke(IPC_CHANNELS.PROMPT_STORE_LIST, query);
  },

  /**
   * `list` 的语义化别名，便于前端搜索框直接调用。
   *
   * @param query - 检索参数
   * @returns 商店检索结果
   */
  search: (query?: PromptStoreListQuery): Promise<PromptStoreListResponse> => {
    return ipcRenderer.invoke(IPC_CHANNELS.PROMPT_STORE_LIST, query);
  },

  /**
   * 按 ID 读取商店条目的完整正文、变量声明、多模态媒体预览与安全预检告警（支持免收藏 Fill & Copy）。
   *
   * @param id - 商店条目公开 slug ID
   * @returns 完整详情对象；不存在时返回 `null`
   */
  getDetail: (id: string): Promise<PromptStoreEntryDetail | null> => {
    return ipcRenderer.invoke(IPC_CHANNELS.PROMPT_STORE_GET_DETAIL, id);
  },

  /**
   * 一键收藏商店 Prompt 到本地 SQLite，并校验 SHA-256 后落盘关联图片/视频预览文件（重复收藏幂等）。
   *
   * @param request - 安装请求（条目 ID、语言偏好、可选目标文件夹）
   * @returns 本地 `Prompt`、是否已安装标识、溯源串及已复制的媒体文件名
   */
  install: (
    request: PromptStoreInstallRequest,
  ): Promise<PromptStoreInstallResult> => {
    return ipcRenderer.invoke(IPC_CHANNELS.PROMPT_STORE_INSTALL, request);
  },

  /**
   * 列出当前本地 Prompt 库中所有已从 Prompt Store 收藏入库的商店 ID。
   *
   * @returns 已安装商店 ID 升序列表
   */
  listInstalledIds: (): Promise<string[]> => {
    return ipcRenderer.invoke(IPC_CHANNELS.PROMPT_STORE_LIST_INSTALLED_IDS);
  },
};

/**
 * 渲染进程访问四合一市场公共偏好设置与上游聚合列表的 Preload API（挂载于 `window.api.market`）。
 */
export const marketApi = {
  /**
   * 读取市场镜像策略（`auto` / `official` / `mirror`）、可选 Edge 地址与上游聚合开关。
   *
   * @returns 当前市场偏好配置
   */
  getPreferences: (): Promise<MarketMirrorPreferences> => {
    return ipcRenderer.invoke(IPC_CHANNELS.MARKET_PREFERENCES_GET);
  },

  /**
   * 更新并持久化市场镜像策略与上游聚合开关。
   *
   * @param patch - 偏好增量更新字段
   * @returns 更新后的完整市场偏好配置
   */
  setPreferences: (
    patch: Partial<MarketMirrorPreferences>,
  ): Promise<MarketMirrorPreferences> => {
    return ipcRenderer.invoke(IPC_CHANNELS.MARKET_PREFERENCES_SET, patch);
  },

  /**
   * 查询四合一市场（Prompt / Skill / MCP / Plugin）上游聚合索引列表。
   *
   * @param query - 领域、信任分级、搜索词与强制刷新参数
   * @returns 上游聚合条目与诚实拉取状态
   */
  listUpstream: (
    query?: MarketUpstreamQuery,
  ): Promise<MarketUpstreamListResponse> => {
    return ipcRenderer.invoke(IPC_CHANNELS.MARKET_UPSTREAM_LIST, query);
  },
};
