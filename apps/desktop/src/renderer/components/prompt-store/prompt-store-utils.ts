import type {
  LocalizedText,
  MarketFetchStatus,
  MarketMirrorMode,
  PromptStoreEntrySummary,
  PromptType,
} from "@prompthub/shared/types";
import { assertSafeMarketUrl } from "@prompthub/shared/utils/market-security";

export const DEFAULT_FILTER_ALL = "all" as const;
export const SEARCH_DEBOUNCE_MS = 300;
export const MAX_VISIBLE_CARD_TAGS = 2;
export const STORE_VARIABLE_CACHE_PREFIX = "store:";

const SECONDS_PER_MINUTE = 60;
const TIME_PAD_LENGTH = 2;
const MIRROR_MODE_CYCLE: readonly MarketMirrorMode[] = [
  "auto",
  "mirror",
  "official",
];

export type PromptStoreTypeFilter = typeof DEFAULT_FILTER_ALL | PromptType;
export type PromptStoreTrustFilter = typeof DEFAULT_FILTER_ALL | "curated";
export type PromptStoreCollectStatus =
  | "idle"
  | "collecting"
  | "collected"
  | "already_installed"
  | "integrity_error"
  | "error";

export interface CopyDescriptor {
  key: string;
  fallback: string;
}

/**
 * 校验商店媒体或外部链接 URL，拒绝危险协议与不可信代理域名。
 *
 * @param {string | undefined} rawUrl 待校验的 URL
 * @param {boolean} allowDataImage 是否允许 `data:image/*` 内联图
 * @returns {string | null} 安全 URL；非法时返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveSafeStoreUrl(
  rawUrl: string | undefined,
  allowDataImage: boolean,
): string | null {
  if (!rawUrl || rawUrl.trim().length === 0) {
    return null;
  }

  try {
    return assertSafeMarketUrl(rawUrl, {
      allowDataImage,
    });
  } catch {
    return null;
  }
}

/**
 * 按当前界面语言提取商店双语文案，缺失时自动回退到另一语言。
 *
 * @param {LocalizedText} text 双语文案对象
 * @param {string} language 当前 i18n 语言代码
 * @returns {string} 可展示的标题或描述文本
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveLocalizedStoreText(
  text: LocalizedText,
  language: string,
): string {
  const isChinese = language.toLowerCase().startsWith("zh");
  if (isChinese) {
    if (text.zh.trim().length > 0) {
      return text.zh;
    }

    return text.en;
  }

  if (text.en.trim().length > 0) {
    return text.en;
  }

  return text.zh;
}

/**
 * 解析当前界面语言对应的默认双语内容页签。
 *
 * @param {string} language 当前界面语言代码
 * @returns {"zh" | "en"} 默认内容语言
 * @throws {Error} 本函数不主动抛出异常
 */
export function resolveDefaultContentLang(language: string): "zh" | "en" {
  if (language.toLowerCase().startsWith("zh")) {
    return "zh";
  }

  return "en";
}

/**
 * 将视频时长秒数格式化为 `m:ss` 角标文案。
 *
 * @param {number | undefined} durationSec 时长（秒）
 * @returns {string | null} 格式化后的时长文本；无效时返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
export function formatVideoDuration(
  durationSec: number | undefined,
): string | null {
  if (
    typeof durationSec !== "number" ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0
  ) {
    return null;
  }

  const totalSeconds = Math.round(durationSec);
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  const paddedSeconds = String(seconds).padStart(TIME_PAD_LENGTH, "0");
  return `${minutes}:${paddedSeconds}`;
}

/**
 * 拼装生图或视频卡片左下角的高对比度元信息胶囊（模型 + 比例或运镜）。
 *
 * @param {PromptStoreEntrySummary} entry 商店条目摘要
 * @returns {string | null} 胶囊文本；无附加元信息时返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
export function buildMediaOverlayLabel(
  entry: PromptStoreEntrySummary,
): string | null {
  const parts: string[] = [];
  const primaryModel = entry.recommendedModels[0];
  if (primaryModel && primaryModel.trim().length > 0) {
    parts.push(primaryModel.trim());
  }

  if (entry.promptType === "image" && entry.aspectRatio) {
    parts.push(entry.aspectRatio);
  }

  if (entry.promptType === "video" && entry.cameraMotion) {
    parts.push(entry.cameraMotion);
  }

  if (parts.length === 0) {
    return null;
  }

  return parts.join(" · ");
}

/**
 * 计算下一种镜像模式（自动 → 国内镜像 → 官方直连循环）。
 *
 * @param {MarketMirrorMode} current 当前镜像模式
 * @returns {MarketMirrorMode} 切换后的镜像模式
 * @throws {Error} 本函数不主动抛出异常
 */
export function getNextMirrorMode(
  current: MarketMirrorMode,
): MarketMirrorMode {
  const index = MIRROR_MODE_CYCLE.indexOf(current);
  if (index === -1) {
    return MIRROR_MODE_CYCLE[0];
  }

  const nextIndex = (index + 1) % MIRROR_MODE_CYCLE.length;
  return MIRROR_MODE_CYCLE[nextIndex];
}

/** 匹配明确网络/超时/DNS/代理/TLS/中止故障告警的正则。 */
const NETWORK_WARNING_PATTERN =
  /offline|network|timeout|timed out|fetch failed|aborted|abort|econn|enotfound|etimedout|eai_again|ehostunreach|enetunreach|socket|unreachable|err_internet|err_name_not_resolved|err_connection|err_proxy|err_timed_out|err_ssl|err_network|网络|离线|超时|连接失败/i;

/**
 * 判断拉取告警是否为明确的网络或超时故障（排除目录暂空或未配置的常规提示）。
 *
 * @param {string | undefined} warning 拉取状态中的告警文本
 * @returns {boolean} 是否属于网络异常
 * @throws {never} 纯函数不抛出异常
 */
export function isPromptStoreNetworkErrorWarning(
  warning: string | undefined,
): boolean {
  if (!warning || warning.trim().length === 0) {
    return false;
  }
  return NETWORK_WARNING_PATTERN.test(warning);
}

/**
 * 判断是否应当在 Prompt 商店顶栏展示离线/网络异常横幅：
 * 仅当本机真实断网（`isOnline === false`）或拉取告警明确为网络/超时故障时展示，
 * 绝不对在线用户的 `l0` 空目录兜底谎报离线。
 *
 * @param {MarketFetchStatus | null} status 最近一次拉取状态
 * @param {boolean} isOnline 当前运行环境是否联网（对应 `navigator.onLine !== false`）
 * @returns {boolean} 是否展示网络异常横幅
 * @throws {never} 纯函数不抛出异常
 */
export function shouldShowPromptStoreOfflineBanner(
  status: MarketFetchStatus | null,
  isOnline: boolean,
): boolean {
  if (!isOnline) {
    return status !== null;
  }
  if (!status) {
    return false;
  }
  return isPromptStoreNetworkErrorWarning(status.warning);
}

/**
 * 将离线或远端网络拉取异常映射为多语言人话横幅文案描述符，
 * 严禁将底层英文 `status.warning`（如 `All market sources failed`、`fetch failed`）直接暴露给用户。
 *
 * @param {MarketFetchStatus | null} status 最近一次拉取状态
 * @param {boolean} isOnline 当前运行环境是否联网（对应 `navigator.onLine !== false`）
 * @param {number} totalCount 当前可见条目数量
 * @returns {CopyDescriptor} 翻译键与英文兜底文案
 * @throws {never} 纯函数不抛出异常
 */
export function getPromptStoreBannerCopy(
  status: MarketFetchStatus | null,
  isOnline: boolean,
  totalCount: number,
): CopyDescriptor {
  if (!isOnline) {
    if (totalCount === 0) {
      return {
        key: "promptStore.offlineEmptyBanner",
        fallback:
          "You are offline. Refresh once connected to load curated prompts.",
      };
    }

    return {
      key: "promptStore.offlineBanner",
      fallback:
        "Showing offline curated picks. Online examples and community prompts are temporarily unavailable.",
    };
  }

  if (totalCount === 0) {
    return {
      key: "promptStore.networkErrorEmptyBanner",
      fallback:
        "Could not reach the store service right now. Check your network or proxy settings, then click Refresh to try again.",
    };
  }

  if (status?.sourceLayer === "cache" || status?.sourceLayer === "l0") {
    return {
      key: "promptStore.networkErrorCachedBanner",
      fallback:
        "Could not reach the online store. Showing cached items for now. Check your network or proxy settings, then click Refresh.",
    };
  }

  return {
    key: "promptStore.networkErrorCachedBanner",
    fallback:
      "Could not reach the online store. Showing cached items for now. Check your network or proxy settings, then click Refresh.",
  };
}

export interface EmptyCatalogCopyDescriptor {
  title: CopyDescriptor;
  hint: CopyDescriptor;
}

/**
 * 计算无筛选条件下空目录区域的标题与提示文案，与顶部离线/网络故障横幅保持一致，
 * 避免离线或网络拉取失败时下方仍自相矛盾地提示“社区精选还在同步中”。
 *
 * @param {MarketFetchStatus | null} status 最近一次拉取状态
 * @param {boolean} isOnline 当前运行环境是否联网（对应 `navigator.onLine !== false`）
 * @returns {EmptyCatalogCopyDescriptor} 空态标题与提示的翻译键与英文兜底文案
 * @throws {never} 纯函数不抛出异常
 */
export function getPromptStoreEmptyCatalogCopy(
  status: MarketFetchStatus | null,
  isOnline: boolean,
): EmptyCatalogCopyDescriptor {
  if (shouldShowPromptStoreOfflineBanner(status, isOnline)) {
    if (!isOnline) {
      return {
        title: {
          key: "promptStore.offlineEmptyTitle",
          fallback: "You are offline",
        },
        hint: {
          key: "promptStore.offlineEmptyHint",
          fallback:
            "No cached prompts are available yet. Reconnect and click Refresh to load the store, or share your own prompt.",
        },
      };
    }

    return {
      title: {
        key: "promptStore.networkErrorEmptyTitle",
        fallback: "Unable to reach the Prompt Store",
      },
      hint: {
        key: "promptStore.networkErrorEmptyHint",
        fallback:
          "Check your network or proxy settings and click Refresh to try again, or share your own prompt.",
      },
    };
  }

  return {
    title: {
      key: "promptStore.emptyCatalogTitle",
      fallback: "Community picks are syncing",
    },
    hint: {
      key: "promptStore.emptyCatalogHint",
      fallback:
        "Refresh to check for updates, or share your own prompt with the community.",
    },
  };
}

/**
 * 解析线路模式按钮的人话标签键。
 *
 * @param {MarketMirrorMode} mode 当前线路模式
 * @returns {CopyDescriptor} 翻译键与英文兜底
 * @throws {Error} 本函数不主动抛出异常
 */
export function getMirrorModeCopy(mode: MarketMirrorMode): CopyDescriptor {
  if (mode === "mirror") {
    return {
      key: "promptStore.mirrorMirror",
      fallback: "China mirror",
    };
  }

  if (mode === "official") {
    return {
      key: "promptStore.mirrorOfficial",
      fallback: "Official route",
    };
  }

  return {
    key: "promptStore.mirrorAuto",
    fallback: "Default route",
  };
}

/**
 * 根据实际命中的来源层级解析状态说明，诚实区分官方源、镜像加速、缓存与离线快照。
 *
 * @param {MarketFetchStatus | null} status 最近一次拉取状态
 * @returns {CopyDescriptor | null} 翻译键与兜底文案
 * @throws {Error} 本函数不主动抛出异常
 */
export function getSourceLayerCopy(
  status: MarketFetchStatus | null,
): CopyDescriptor | null {
  if (!status) {
    return null;
  }

  if (status.sourceLayer === "l0") {
    return {
      key: "promptStore.sourceOffline",
      fallback: "Offline snapshot",
    };
  }

  if (status.sourceLayer === "mirror" || status.mirrorUsed) {
    return {
      key: "promptStore.sourceMirror",
      fallback: "Mirror",
    };
  }

  if (status.sourceLayer === "cache") {
    return {
      key: "promptStore.sourceCache",
      fallback: "Cached",
    };
  }

  return {
    key: "promptStore.sourceOfficial",
    fallback: "Official",
  };
}
