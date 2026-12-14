import { ipcRenderer } from "electron";

import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  CommunityPackageShareKind,
  CommunityShareDeepLinkEvent,
  CommunityShareKind,
  CommunityShareListResponse,
  CommunityShareLocalRecord,
  CommunitySharePackageRemoteDetail,
  CommunitySharePublishResult,
  CommunityShareRemotePreview,
  ExportSubmissionBundleResult,
  ImportCommunityShareRequest,
  ImportCommunityShareResult,
  InstallCommunityPackageRequest,
  InstallCommunityPackageResult,
  LikeCommunityShareRequest,
  LikeCommunityShareResult,
  ListCommunitySharesRequest,
  PackageShareInspectionResult,
  PrepareCommunityShareRequest,
  PreparedCommunitySharePreview,
  PublishCommunityPackageShareRequest,
  PublishCommunityShareRequest,
  ReportCommunityShareRequest,
  ReportCommunityShareResult,
  UpdateCommunityPackageShareRequest,
  UpdateCommunityShareRequest,
} from "@prompthub/shared/types";
import { createBufferedSubscription } from "../app-command-subscription";

const shareDeepLinkSubscription =
  createBufferedSubscription<CommunityShareDeepLinkEvent>();

ipcRenderer.on(
  IPC_CHANNELS.COMMUNITY_SHARE_DEEP_LINK,
  (_event, payload: CommunityShareDeepLinkEvent) => {
    shareDeepLinkSubscription.publish(payload);
  },
);

/**
 * 渲染进程访问社区分享双轨能力的强类型 Preload API（挂载于 `window.api.communityShare`）。
 * 严格包含 9 项调用方法与 `onShareDeepLink` 深链订阅，且绝不向渲染层暴露任何明文管理 Token。
 */
export const communityShareApi = {
  /**
   * 读取本机 `0600` 社区分享记录（严格剥离明文管理 Token）。
   *
   * @returns 本地已分享记录列表
   * @throws {Error} 当 IPC 调用失败时抛出异常
   */
  listLocalRecords: (): Promise<CommunityShareLocalRecord[]> => {
    return ipcRenderer.invoke(IPC_CHANNELS.COMMUNITY_SHARE_LIST_LOCAL_RECORDS);
  },

  /**
   * 执行轨道 B 出站脱敏与安全扫描，返回阻断项、脱敏对照与精确预览。
   *
   * @param request - 资产类型、ID 与可选发布元信息
   * @returns 脱敏预览与扫描结果
   * @throws {Error} 当资产不存在或参数非法时抛出异常
   */
  prepareShare: (
    request: PrepareCommunityShareRequest,
  ): Promise<PreparedCommunitySharePreview> => {
    return ipcRenderer.invoke(IPC_CHANNELS.COMMUNITY_SHARE_PREPARE, request);
  },

  /**
   * 上传发布轨道 B 资产，并返回短链、深链与版本信息（管理 Token 仅留存主进程）。
   *
   * @param request - 发布请求参数
   * @returns 发布成功结果
   * @throws {Error} 当安全预检阻断或边缘服务拒绝时抛出异常
   */
  publishShare: (
    request: PublishCommunityShareRequest,
  ): Promise<CommunitySharePublishResult> => {
    return ipcRenderer.invoke(IPC_CHANNELS.COMMUNITY_SHARE_PUBLISH, request);
  },

  /**
   * 二次脱敏扫描后通过主进程持有的 Token 执行 `PUT` 版本更新。
   *
   * @param request - 更新请求参数
   * @returns 更新成功结果
   * @throws {Error} 当本地无管理 Token、安全预检阻断或远端拒绝时抛出异常
   */
  updateShare: (
    request: UpdateCommunityShareRequest,
  ): Promise<CommunitySharePublishResult> => {
    return ipcRenderer.invoke(IPC_CHANNELS.COMMUNITY_SHARE_UPDATE, request);
  },

  /**
   * 发布 Skill 或 Plugin 到 PromptHub 社区商店（GitHub 公开源登记或安检 ZIP 直传 R2）。
   *
   * @param request - 包发布请求参数
   * @returns 发布成功结果
   * @throws {Error} 当安全预检阻断或边缘服务拒绝时抛出异常
   */
  publishPackageShare: (
    request: PublishCommunityPackageShareRequest,
  ): Promise<CommunitySharePublishResult> => {
    return ipcRenderer.invoke(
      IPC_CHANNELS.COMMUNITY_SHARE_PUBLISH_PACKAGE,
      request,
    );
  },

  /**
   * 更新已发布的 Skill 或 Plugin 社区商店条目。
   *
   * @param request - 包更新请求参数
   * @returns 更新成功结果
   * @throws {Error} 当本地无管理 Token、安全预检阻断或远端拒绝时抛出异常
   */
  updatePackageShare: (
    request: UpdateCommunityPackageShareRequest,
  ): Promise<CommunitySharePublishResult> => {
    return ipcRenderer.invoke(
      IPC_CHANNELS.COMMUNITY_SHARE_UPDATE_PACKAGE,
      request,
    );
  },

  /**
   * 使用主进程持有的管理 Token 执行 `DELETE` 下架并清理本地记录。
   *
   * @param shareId - 12 位社区分享短 ID
   * @returns 完成 Promise
   * @throws {Error} 当短 ID 非法或远端下架失败时抛出异常
   */
  unpublishShare: (shareId: string): Promise<void> => {
    return ipcRenderer.invoke(IPC_CHANNELS.COMMUNITY_SHARE_UNPUBLISH, shareId);
  },

  /**
   * 执行轨道 A（Skill / Plugin）静态规范与安全预检，并识别 GitHub 仓库与生成投稿模板。
   *
   * @param request - `{ kind: "skill" | "plugin", assetId }`
   * @returns 预检结果与投稿信息
   * @throws {Error} 当目标 Skill/Plugin 不存在或目录缺失时抛出异常
   */
  inspectPackageForShare: (request: {
    kind: CommunityPackageShareKind;
    assetId: string;
  }): Promise<PackageShareInspectionResult> => {
    return ipcRenderer.invoke(
      IPC_CHANNELS.COMMUNITY_SHARE_INSPECT_PACKAGE,
      request,
    );
  },

  /**
   * 导出轨道 A 标准化社区投稿包（`.zip`），预检存在阻断项时拒绝导出。
   *
   * @param request - `{ kind: "skill" | "plugin", assetId }`
   * @returns 生成的 `.zip` 路径与打包文件数
   * @throws {Error} 当预检阻断或压缩写入失败时抛出异常
   */
  exportSubmissionBundle: (request: {
    kind: CommunityPackageShareKind;
    assetId: string;
  }): Promise<ExportSubmissionBundleResult> => {
    return ipcRenderer.invoke(
      IPC_CHANNELS.COMMUNITY_SHARE_EXPORT_SUBMISSION_BUNDLE,
      request,
    );
  },

  /**
   * 拉取远端社区分享快照并执行本地安全复验（用于深链导入预览弹窗，绝不静默写库）。
   *
   * @param kind - 资产类型（`prompt` / `rule` / `mcp`）
   * @param shareId - 12 位短 ID
   * @returns 远端脱敏预览、本地安全告警与已有导入状态
   * @throws {Error} 当链接失效、已下架或网络不可用时抛出异常
   */
  fetchSharePreview: (
    kind: CommunityShareKind,
    shareId: string,
  ): Promise<CommunityShareRemotePreview> => {
    return ipcRenderer.invoke(
      IPC_CHANNELS.COMMUNITY_SHARE_FETCH_PREVIEW,
      kind,
      shareId,
    );
  },

  /**
   * 拉取社区 Skill 或 Plugin 完整详情（含来源模式、SHA-256 与既有安装绑定状态）。
   *
   * @param kind - `skill` 或 `plugin`
   * @param shareId - 12 位短 ID
   * @returns 远端包详情
   * @throws {Error} 当条目不存在或网络不可用时抛出异常
   */
  fetchPackageShareDetail: (
    kind: CommunityPackageShareKind,
    shareId: string,
  ): Promise<CommunitySharePackageRemoteDetail> => {
    return ipcRenderer.invoke(
      IPC_CHANNELS.COMMUNITY_SHARE_FETCH_PACKAGE_DETAIL,
      kind,
      shareId,
    );
  },

  /**
   * 在用户显式确认后将社区分享导入或更新到本地资产库，并记录来源版本。
   *
   * @param request - 导入模式、目标位置及 MCP 本机环境变量值
   * @returns 导入后的本地资产 ID 与版本信息
   * @throws {Error} 当安全校验未通过、缺少必填 MCP 环境变量或重复导入未指明模式时抛出异常
   */
  importShare: (
    request: ImportCommunityShareRequest,
  ): Promise<ImportCommunityShareResult> => {
    return ipcRenderer.invoke(IPC_CHANNELS.COMMUNITY_SHARE_IMPORT, request);
  },

  /**
   * 在用户显式确认风险后安装或更新社区 Skill / Plugin（支持 GitHub 源与 R2 ZIP SHA-256 校验闭环）。
   *
   * @param request - 包安装请求参数（必须 `confirmedRisk: true`）
   * @returns 安装结果摘要
   * @throws {Error} 当未确认风险、完整性校验失败、安全扫描阻断或来源不匹配时抛出异常
   */
  installCommunityPackage: (
    request: InstallCommunityPackageRequest,
  ): Promise<InstallCommunityPackageResult> => {
    return ipcRenderer.invoke(
      IPC_CHANNELS.COMMUNITY_SHARE_INSTALL_PACKAGE,
      request,
    );
  },

  /**
   * 拉取社区商店公开发布列表（支持 `prompt` / `mcp` / `rule` 与分页排序检索）。
   *
   * @param request - 类型、排序、关键词与分页参数
   * @returns 社区公开列表响应
   * @throws {Error} 当参数非法或边缘服务请求失败时抛出异常
   */
  listCommunityShares: (
    request: ListCommunitySharesRequest,
  ): Promise<CommunityShareListResponse> => {
    return ipcRenderer.invoke(
      IPC_CHANNELS.COMMUNITY_SHARE_LIST_REMOTE,
      request,
    );
  },

  /**
   * 为社区分享条目执行匿名去重点赞或取消点赞。
   *
   * @param request - 资产类型、12 位短 ID 与可选 `unlike` 标记
   * @returns 最新点赞状态与总数
   * @throws {Error} 当参数非法或边缘服务拒绝时抛出异常
   */
  likeShare: (
    request: LikeCommunityShareRequest,
  ): Promise<LikeCommunityShareResult> => {
    return ipcRenderer.invoke(IPC_CHANNELS.COMMUNITY_SHARE_LIKE, request);
  },

  /**
   * 对社区分享条目提交匿名违规举报。
   *
   * @param request - 资产类型、12 位短 ID、举报原因与可选补充说明
   * @returns 举报提交结果
   * @throws {Error} 当参数非法或边缘服务拒绝时抛出异常
   */
  reportShare: (
    request: ReportCommunityShareRequest,
  ): Promise<ReportCommunityShareResult> => {
    return ipcRenderer.invoke(IPC_CHANNELS.COMMUNITY_SHARE_REPORT, request);
  },

  /**
   * 订阅主进程推送的 `prompthub://share/<kind>/<id>` 深链事件（支持冷启动缓存回放）。
   *
   * @param listener - 事件处理回调
   * @returns 取消订阅函数
   * @throws {Error} 本函数不主动抛出异常
   */
  onShareDeepLink: (
    listener: (event: CommunityShareDeepLinkEvent) => void,
  ): (() => void) => {
    return shareDeepLinkSubscription.subscribe(listener);
  },
};
