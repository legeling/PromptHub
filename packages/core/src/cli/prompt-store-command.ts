import type {
  MarketTrustLevel,
  PromptStoreEntrySummary,
  PromptStoreListQuery,
  PromptType,
} from "@prompthub/shared/types";

import type { PromptDB } from "../database";
import { createCommunityShareLocalStore } from "../community-share";
import { createPromptStoreService } from "../market";
import {
  ensureNoUnknownOptions,
  optionalPositional,
  requirePositional,
  takeFlag,
  takeOption,
} from "./args";
import { emitSuccess } from "./io";
import { CliError, EXIT_CODES, type CliContext } from "./types";

export const PROMPT_STORE_HELP = [
  "Prompt Store 命令",
  "",
  "用法:",
  "  prompthub prompt store search [query] [--type all|text|image|video] [--trust all|curated] [--tag <tag>] [--refresh]",
  "  prompthub prompt store show <id>",
  "  prompthub prompt store install <id> [--locale zh|en] [--folder-id <id>]",
  "",
  "说明:",
  "  聚合线上官方精选（curated）与社区公开分享（community-<shareId>）Prompt，并支持静态回退源与本地缓存。",
  "  --trust 默认为 all（全部：官方精选 + 社区公开）；指定 curated 仅显示官方精选（兼容旧脚本值 upstream|unreviewed）。",
  "  社区公开条目未经人工审核，安装前建议先运行 `prompthub prompt store show <id>` 核验正文与安全提示。",
  "  收藏入库时会自动校验媒体 SHA-256，写入 source = prompthub-store:<id>@<version>（重复收藏幂等），",
  "  并在本地 secrets/community-shares.json 记录社区条目导入溯源与匿名设备哈希（与桌面端共享）。",
].join("\n");

const VALID_PROMPT_TYPES = new Set(["all", "text", "image", "video"]);
const PRIMARY_TRUST_LEVELS = new Set(["all", "curated"]);
const LEGACY_TRUST_LEVELS = new Set(["upstream", "unreviewed"]);

/**
 * 安全提取未知异常的可读错误消息。
 *
 * @param error - 捕获到的异常对象
 * @returns 可读文本
 */
function formatCliCause(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/**
 * 校验 CLI `--type` 参数是否为合法的 Prompt 模态过滤值。
 *
 * @param rawValue - CLI 传入的原始字符串
 * @returns 校验后的 `PromptType | "all"`
 * @throws {CliError} 当值不在合法集合内时抛出 `USAGE_ERROR`
 */
function parsePromptTypeOption(
  rawValue: string | undefined,
): "all" | PromptType | undefined {
  if (rawValue === undefined) {
    return undefined;
  }

  const normalized = rawValue.trim().toLowerCase();
  if (!VALID_PROMPT_TYPES.has(normalized)) {
    throw new CliError(
      "USAGE_ERROR",
      `--type 必须是 all|text|image|video，收到: ${rawValue}`,
      EXIT_CODES.USAGE,
    );
  }

  return normalized as "all" | PromptType;
}

/**
 * 校验 CLI `--trust` 参数是否为合法的商店来源筛选值。
 * 主口径统一为 `all|curated`，同时兼容旧脚本传入的 `upstream|unreviewed`。
 *
 * @param rawValue - CLI 传入的原始字符串
 * @returns 校验后的 `MarketTrustLevel | "all"`
 * @throws {CliError} 当值不在合法集合内时抛出 `USAGE_ERROR`
 */
function parseTrustOption(
  rawValue: string | undefined,
): "all" | MarketTrustLevel | undefined {
  if (rawValue === undefined) {
    return undefined;
  }

  const normalized = rawValue.trim().toLowerCase();
  if (
    !PRIMARY_TRUST_LEVELS.has(normalized) &&
    !LEGACY_TRUST_LEVELS.has(normalized)
  ) {
    throw new CliError(
      "USAGE_ERROR",
      `--trust 必须是 all|curated（兼容旧值 upstream|unreviewed），收到: ${rawValue}`,
      EXIT_CODES.USAGE,
    );
  }

  return normalized as "all" | MarketTrustLevel;
}

/**
 * 校验 CLI `--locale` 参数。
 *
 * @param rawValue - CLI 传入的语言代码
 * @returns `"zh" | "en" | undefined`
 * @throws {CliError} 当语言代码非法时抛出 `USAGE_ERROR`
 */
function parseLocaleOption(
  rawValue: string | undefined,
): "zh" | "en" | undefined {
  if (rawValue === undefined) {
    return undefined;
  }

  const normalized = rawValue.trim().toLowerCase();
  if (normalized !== "zh" && normalized !== "en") {
    throw new CliError(
      "USAGE_ERROR",
      `--locale 必须是 zh|en，收到: ${rawValue}`,
      EXIT_CODES.USAGE,
    );
  }

  return normalized;
}

/**
 * 解析商店条目的表格展示标题（优先中文，其次英文，最后回退到条目 ID）。
 *
 * @param item - 商店摘要条目
 * @returns 非空展示标题
 */
function resolveStoreItemTitle(item: PromptStoreEntrySummary): string {
  const zhTitle = item.title.zh.trim();
  if (zhTitle.length > 0) {
    return zhTitle;
  }

  const enTitle = item.title.en.trim();
  if (enTitle.length > 0) {
    return enTitle;
  }

  return item.id;
}

/**
 * 解析商店条目的表格来源标识，清晰区分官方精选与社区公开条目。
 *
 * @param item - 商店摘要条目
 * @returns 来源列标签（`curated` | `community` | 兼容旧值）
 */
function resolveStoreItemSource(item: PromptStoreEntrySummary): string {
  if (item.communityShareId !== undefined || item.trust === "unreviewed") {
    return "community";
  }

  if (item.trust === "curated") {
    return "curated";
  }

  return item.trust;
}

/**
 * 将商店摘要列表格式化为 `--output table` 所需的行数组。
 *
 * @param items - 商店摘要列表
 * @param installedIds - 已安装商店 ID 列表
 * @returns 表格行数组
 */
function formatStoreTableRows(
  items: PromptStoreEntrySummary[],
  installedIds: string[],
): Array<Record<string, unknown>> {
  const installedSet = new Set(installedIds);

  return items.map((item) => ({
    id: item.id,
    type: item.promptType,
    source: resolveStoreItemSource(item),
    curated: item.trust === "curated",
    trust: item.trust,
    title: resolveStoreItemTitle(item),
    tags: item.tags,
    installed: installedSet.has(item.id),
  }));
}

/**
 * 处理 `prompthub prompt store <search|show|install>` 子命令组。
 *
 * @param args - 去除 `prompt store` 后的命令行参数数组
 * @param context - CLI 运行上下文（输出格式与 IO 回调）
 * @param promptDb - 已初始化的本地 SQLite `PromptDB` 实例
 * @throws {CliError} 当参数非法、条目不存在或安全/校验失败时抛出结构化 CLI 错误
 */
export async function handlePromptStoreCommand(
  args: string[],
  context: CliContext,
  promptDb: PromptDB,
): Promise<void> {
  if (args.length === 0 || takeFlag(args, "--help") || takeFlag(args, "-h")) {
    context.io.stdout(PROMPT_STORE_HELP);
    return;
  }

  const action = requirePositional(args, 0, "prompt store 子命令");
  const communityLocalStore = createCommunityShareLocalStore();
  const service = createPromptStoreService({
    promptDb,
    resolveCommunityDeviceHash: () =>
      communityLocalStore.getOrCreateDeviceHash(),
    onCommunityPromptInstalled: ({ shareId, assetId, importedVersion }) => {
      communityLocalStore.upsertImportedSource({
        shareId,
        kind: "prompt",
        assetId,
        importedVersion,
        importedAt: new Date().toISOString(),
      });
    },
  });

  if (action === "search" || action === "list") {
    const queryPositional = optionalPositional(args, 1);
    let optionStartIndex = 1;
    if (queryPositional !== undefined) {
      optionStartIndex = 2;
    }

    const searchArgs = args.slice(optionStartIndex);
    const promptType = parsePromptTypeOption(takeOption(searchArgs, "--type"));
    const trust = parseTrustOption(takeOption(searchArgs, "--trust"));
    const tag = takeOption(searchArgs, "--tag");
    const forceRefresh = takeFlag(searchArgs, "--refresh");
    takeFlag(searchArgs, "--json");
    ensureNoUnknownOptions(searchArgs);

    const listQuery: PromptStoreListQuery = {
      forceRefresh,
    };
    if (queryPositional !== undefined) {
      listQuery.query = queryPositional;
    }
    if (promptType !== undefined) {
      listQuery.promptType = promptType;
    }
    if (trust !== undefined) {
      listQuery.trust = trust;
    }
    if (tag !== undefined) {
      listQuery.tag = tag;
    }

    const result = await service.list(listQuery);
    emitSuccess(
      context,
      result,
      formatStoreTableRows(result.items, result.installedIds),
    );
    return;
  }

  if (action === "show") {
    const entryId = requirePositional(args, 1, "prompt store id");
    const showArgs = args.slice(2);
    takeFlag(showArgs, "--json");
    ensureNoUnknownOptions(showArgs);

    let detail;
    try {
      detail = await service.getDetail(entryId);
    } catch (error) {
      throw new CliError("USAGE_ERROR", formatCliCause(error), EXIT_CODES.USAGE);
    }

    if (detail === null) {
      throw new CliError(
        "NOT_FOUND",
        `Prompt Store 条目不存在: ${entryId}`,
        EXIT_CODES.NOT_FOUND,
      );
    }

    emitSuccess(context, detail);
    return;
  }

  if (action === "install") {
    const entryId = requirePositional(args, 1, "prompt store id");
    const installArgs = args.slice(2);
    const locale = parseLocaleOption(takeOption(installArgs, "--locale"));
    const folderId = takeOption(installArgs, "--folder-id");
    takeFlag(installArgs, "--json");
    ensureNoUnknownOptions(installArgs);

    try {
      const result = await service.install({
        id: entryId,
        locale,
        folderId: folderId ?? null,
      });
      emitSuccess(context, result);
      return;
    } catch (error) {
      const message = formatCliCause(error);
      if (message.includes("not found")) {
        throw new CliError("NOT_FOUND", message, EXIT_CODES.NOT_FOUND);
      }
      throw new CliError("USAGE_ERROR", message, EXIT_CODES.USAGE);
    }
  }

  throw new CliError(
    "USAGE_ERROR",
    `不支持的 prompt store 子命令: ${action}（支持 search | show | install）`,
    EXIT_CODES.USAGE,
  );
}
