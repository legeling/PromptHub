import fs from "fs";

import { DatabaseAdapter, FolderDB, PromptDB } from "@prompthub/db";
import type { Folder, Prompt, PromptType } from "@prompthub/shared/types";
import {
  collectFolderSubtreeIds,
  collectHiddenInAllFolderIds,
  collectPrivateFolderIds,
} from "@prompthub/shared/utils/folder-visibility";
import {
  CLIPBOARD_SYSTEM_VARIABLE,
  renderPromptTemplate,
  resolvePromptVariableDefinitions,
  validateRequiredPromptVariables,
  type ResolvedPromptVariable,
} from "@prompthub/shared/utils/prompt-variables";

import {
  getDatabasePath,
  getUserDataPath,
  refreshRuntimeStorageContext,
} from "../runtime-paths";
import { assertStorageMaintenanceAvailable } from "../storage-maintenance-intent";
import {
  MCP_DEFAULT_SEARCH_LIMIT,
  MCP_MAX_PROMPTS_LIST_LIMIT,
  MCP_MAX_SEARCH_LIMIT,
  MCP_MESSAGE_ROLE_USER,
  MCP_CONTENT_TYPE_TEXT,
  type McpPromptArgumentDefinition,
  type McpPromptGetResult,
  type McpPromptListEntry,
  type McpPromptMessage,
} from "./serve-mcp-protocol";

const SQLITE_READ_BUSY_TIMEOUT_MS = 5_000;
const DEFAULT_PROMPT_TYPE: PromptType = "text";
const PROMPT_TEMPLATE_JOINER = "\n";
const UNRESOLVED_BEHAVIOR_PLACEHOLDER = "placeholder" as const;
const SEARCH_SORT_BY_UPDATED_AT = "updatedAt" as const;
const SEARCH_SORT_ORDER_DESC = "desc" as const;
const CLIPBOARD_ARGUMENT_DESCRIPTION =
  "Optional clipboard text injected into {{CLIPBOARD}}";

const VALID_PROMPT_TYPES = new Set<string>([
  "text",
  "image",
  "video",
]);

const LOOKUP_STATUS_FOUND = "found" as const;
const LOOKUP_STATUS_NOT_FOUND = "not_found" as const;
const LOOKUP_STATUS_AMBIGUOUS = "ambiguous" as const;
const RENDER_STATUS_MISSING_REQUIRED = "missing_required_variables" as const;

/** Prompt 检索定位结果状态常量导出。 */
export const MCP_LOOKUP_STATUS_FOUND = LOOKUP_STATUS_FOUND;
export const MCP_LOOKUP_STATUS_NOT_FOUND = LOOKUP_STATUS_NOT_FOUND;
export const MCP_LOOKUP_STATUS_AMBIGUOUS = LOOKUP_STATUS_AMBIGUOUS;

/** 缺必填变量状态常量导出。 */
export const MCP_RENDER_STATUS_MISSING_REQUIRED =
  RENDER_STATUS_MISSING_REQUIRED;

/** `search_prompts` 请求参数。 */
export interface McpSearchPromptsInput {
  query?: string;
  tags?: string[];
  folder?: string;
  type?: PromptType;
  limit?: number;
}

/** `search_prompts` 单条脱敏摘要。 */
export interface McpPromptSummaryItem {
  id: string;
  title: string;
  description: string | null;
  tags: string[];
  promptType: PromptType;
  folderName: string | null;
  variableNames: string[];
  updatedAt: string;
}

/** `search_prompts` 返回载荷。 */
export interface McpSearchPromptsResult {
  total: number;
  limit: number;
  items: McpPromptSummaryItem[];
}

/** `get_prompt` 返回的脱敏完整 Prompt 详情（绝不包含本机绝对文件路径）。 */
export interface McpPromptDetailResult {
  id: string;
  title: string;
  systemPrompt: string | null;
  userPrompt: string;
  description: string | null;
  notes: string | null;
  tags: string[];
  promptType: PromptType;
  folderName: string | null;
  variables: McpPromptVariableSummary[];
  updatedAt: string;
}

/** 渲染或详情输出中的单个变量描述。 */
export interface McpPromptVariableSummary {
  name: string;
  label?: string;
  type: string;
  required: boolean;
  defaultValue?: string;
  options?: string[];
  isSystem: boolean;
  provided?: boolean;
}

/** `render_prompt` 成功输出载荷。 */
export interface McpRenderPromptSuccessResult {
  id: string;
  title: string;
  systemPrompt: string | null;
  userPrompt: string;
  variables: McpPromptVariableSummary[];
}

/** `list_folders` 单个公开目录项。 */
export interface McpFolderSummaryItem {
  id: string;
  name: string;
  icon: string | null;
  parentId: string | null;
  promptCount: number;
}

/** `list_folders` 返回载荷。 */
export interface McpListFoldersResult {
  folders: McpFolderSummaryItem[];
}

/** 按 ID 或标题定位公开 Prompt 的判别结果。 */
export type McpPromptLookupResult =
  | {
      status: typeof LOOKUP_STATUS_FOUND;
      prompt: Prompt;
      folderName: string | null;
    }
  | {
      status: typeof LOOKUP_STATUS_NOT_FOUND;
    }
  | {
      status: typeof LOOKUP_STATUS_AMBIGUOUS;
      candidates: Array<{
        id: string;
        title: string;
        folderName: string | null;
      }>;
    };

/** `render_prompt` 执行结果（含未找到、歧义、缺必填变量与成功四种态）。 */
export type McpRenderPromptOutcome =
  | {
      status: typeof LOOKUP_STATUS_FOUND;
      result: McpRenderPromptSuccessResult;
    }
  | {
      status: typeof LOOKUP_STATUS_NOT_FOUND;
    }
  | {
      status: typeof LOOKUP_STATUS_AMBIGUOUS;
      candidates: Array<{
        id: string;
        title: string;
        folderName: string | null;
      }>;
    }
  | {
      status: typeof RENDER_STATUS_MISSING_REQUIRED;
      promptId: string;
      promptTitle: string;
      missingVariables: string[];
      variables: McpPromptVariableSummary[];
    };

/** 只读数据库访问回调接收的只读上下文。 */
interface ReadOnlyDatabaseContext {
  promptDb: PromptDB;
  folderDb: FolderDB;
}

/** MCP 只读数据提供器抽象（默认走短生命周期只读 SQLite，测试可注入内存桩或隔离目录）。 */
export interface McpReadOnlyStore {
  searchPrompts(input: McpSearchPromptsInput): McpSearchPromptsResult;
  getPrompt(idOrTitle: string): McpPromptLookupResult & {
    detail?: McpPromptDetailResult;
  };
  renderPrompt(
    idOrTitle: string,
    variables: Record<string, string>,
    clipboardText: string,
  ): McpRenderPromptOutcome;
  listFolders(): McpListFoldersResult;
  listMcpPrompts(): McpPromptListEntry[];
  getMcpPrompt(
    name: string,
    args: Record<string, string>,
  ):
    | {
        status: typeof LOOKUP_STATUS_FOUND;
        result: McpPromptGetResult;
      }
    | {
        status: typeof LOOKUP_STATUS_NOT_FOUND;
      }
    | {
        status: typeof LOOKUP_STATUS_AMBIGUOUS;
        candidates: Array<{
          id: string;
          title: string;
          folderName: string | null;
        }>;
      }
    | {
        status: typeof MCP_RENDER_STATUS_MISSING_REQUIRED;
        missingVariables: string[];
      };
}

/**
 * 校验字符串是否为受支持的 Prompt 类型枚举值。
 *
 * @param value - 原始类型值
 * @returns 属于 `text` / `image` / `video` 返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isValidPromptTypeFilter(value: string): value is PromptType {
  return VALID_PROMPT_TYPES.has(value);
}

/**
 * 按单次请求生命周期打开只读 SQLite 连接，并在回调结束后立即关闭，
 * 避免长驻 stdio 进程持有数据库写锁或 `.clients` 租约而阻塞桌面端保存、迁移与备份。
 * 若目标数据目录下尚无数据库文件，则不创建文件或锁目录，直接返回空结果。
 *
 * @param operation - 在只读 SQLite 连接上执行的查询回调
 * @param emptyFallback - 数据库文件尚未初始化时返回的默认空结果
 * @returns 查询结果
 * @throws {Error} 维护锁冲突或底层 SQLite 读取异常时向上抛出
 */
function withPerRequestReadOnlyDatabase<T>(
  operation: (ctx: ReadOnlyDatabaseContext) => T,
  emptyFallback: () => T,
): T {
  refreshRuntimeStorageContext();

  const userDataPath = getUserDataPath();
  if (fs.existsSync(userDataPath)) {
    assertStorageMaintenanceAvailable(userDataPath);
  }

  const databasePath = getDatabasePath();
  if (!fs.existsSync(databasePath)) {
    return emptyFallback();
  }

  const dbStats = fs.lstatSync(databasePath);
  if (!dbStats.isFile() || dbStats.isSymbolicLink()) {
    throw new Error("PromptHub database path is not a regular readable file");
  }

  const database = new DatabaseAdapter(databasePath, {
    readOnly: true,
  });

  try {
    database.pragma(`busy_timeout = ${SQLITE_READ_BUSY_TIMEOUT_MS}`);
    return operation({
      promptDb: new PromptDB(database),
      folderDb: new FolderDB(database),
    });
  } finally {
    database.close();
  }
}

/**
 * 判断单条 Prompt 是否归属于任一私密目录或其嵌套子目录。
 *
 * @param prompt - 待检测 Prompt
 * @param privateFolderIds - 全量私密目录及后代子目录 ID 集合
 * @returns 归属私密作用域返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isPromptInPrivateScope(
  prompt: Prompt,
  privateFolderIds: ReadonlySet<string>,
): boolean {
  const folderId = prompt.folderId;
  if (!folderId || folderId.length === 0) {
    return false;
  }

  return privateFolderIds.has(folderId);
}

/**
 * 判断单条 Prompt 是否归属于任一在「全部」视图中隐藏的目录或其子目录。
 *
 * @param prompt - 待检测 Prompt
 * @param hiddenFolderIds - 全量 `hideInAll` 目录及后代子目录 ID 集合
 * @returns 归属隐藏作用域返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isPromptInHiddenScope(
  prompt: Prompt,
  hiddenFolderIds: ReadonlySet<string>,
): boolean {
  const folderId = prompt.folderId;
  if (!folderId || folderId.length === 0) {
    return false;
  }

  return hiddenFolderIds.has(folderId);
}

/**
 * 合并单条 Prompt 的 `systemPrompt` 与 `userPrompt` 模板，调用共享变量引擎解析全部变量定义。
 *
 * @param prompt - 目标 Prompt 记录
 * @returns 按首次出现与持久化定义合并后的变量清单
 * @throws {never} 本函数不主动抛出异常
 */
function resolveAllPromptVariables(prompt: Prompt): ResolvedPromptVariable[] {
  const sections: string[] = [];
  if (typeof prompt.systemPrompt === "string" && prompt.systemPrompt.length > 0) {
    sections.push(prompt.systemPrompt);
  }

  if (typeof prompt.userPrompt === "string" && prompt.userPrompt.length > 0) {
    sections.push(prompt.userPrompt);
  }

  const combinedTemplate = sections.join(PROMPT_TEMPLATE_JOINER);
  return resolvePromptVariableDefinitions(combinedTemplate, prompt.variables);
}

/**
 * 将解析后的变量定义转换为对外输出的变量摘要结构。
 *
 * @param resolved - 共享变量引擎产出的变量列表
 * @param providedValues - 可选已传入的变量值映射（仅 `render_prompt` 提供）
 * @returns 标准化变量摘要数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildVariableSummaries(
  resolved: readonly ResolvedPromptVariable[],
  providedValues?: Record<string, string>,
): McpPromptVariableSummary[] {
  const summaries: McpPromptVariableSummary[] = [];

  for (const item of resolved) {
    const summary: McpPromptVariableSummary = {
      name: item.name,
      type: item.type,
      required: item.required,
      isSystem: item.isSystem,
    };

    if (item.label !== undefined) {
      summary.label = item.label;
    }

    if (item.defaultValue !== undefined) {
      summary.defaultValue = item.defaultValue;
    }

    if (item.options !== undefined && item.options.length > 0) {
      summary.options = [...item.options];
    }

    if (providedValues !== undefined) {
      summary.provided = Object.prototype.hasOwnProperty.call(
        providedValues,
        item.name,
      );
    }

    summaries.push(summary);
  }

  return summaries;
}

/**
 * 提取非系统变量名称列表，供 `search_prompts` 摘要快速展示可填槽变量。
 *
 * @param prompt - 目标 Prompt
 * @returns 非系统变量名称数组
 * @throws {never} 本函数不主动抛出异常
 */
function extractUserVariableNames(prompt: Prompt): string[] {
  const resolved = resolveAllPromptVariables(prompt);
  const names: string[] = [];

  for (const variable of resolved) {
    if (!variable.isSystem) {
      names.push(variable.name);
    }
  }

  return names;
}

/**
 * 构建 MCP `prompts/list` 所需的变量参数声明列表（包含非系统变量与显式引用的 `CLIPBOARD`）。
 *
 * @param prompt - 目标 Prompt
 * @returns MCP 标准参数声明数组
 * @throws {never} 本函数不主动抛出异常
 */
function buildMcpPromptArguments(
  prompt: Prompt,
): McpPromptArgumentDefinition[] {
  const resolved = resolveAllPromptVariables(prompt);
  const args: McpPromptArgumentDefinition[] = [];

  for (const variable of resolved) {
    if (variable.isSystem) {
      if (variable.name === CLIPBOARD_SYSTEM_VARIABLE) {
        args.push({
          name: CLIPBOARD_SYSTEM_VARIABLE,
          description: CLIPBOARD_ARGUMENT_DESCRIPTION,
          required: false,
        });
      }
      continue;
    }

    const descriptionParts: string[] = [];
    if (variable.label && variable.label.trim().length > 0) {
      descriptionParts.push(variable.label.trim());
    } else {
      descriptionParts.push(variable.name);
    }

    if (variable.options && variable.options.length > 0) {
      descriptionParts.push(`options: ${variable.options.join(" | ")}`);
    } else if (variable.defaultValue !== undefined && variable.defaultValue.length > 0) {
      descriptionParts.push(`default: ${variable.defaultValue}`);
    }

    args.push({
      name: variable.name,
      description: descriptionParts.join(" — "),
      required: variable.required,
    });
  }

  return args;
}

/**
 * 安全构建非私密目录 ID 到名称的映射表，确保私密目录名称永不进入任何返回值。
 *
 * @param folders - 全量目录列表
 * @param privateFolderIds - 私密目录及后代 ID 集合
 * @returns 公开目录名称映射表
 * @throws {never} 本函数不主动抛出异常
 */
function buildPublicFolderNameMap(
  folders: readonly Folder[],
  privateFolderIds: ReadonlySet<string>,
): Map<string, string> {
  const map = new Map<string, string>();

  for (const folder of folders) {
    if (privateFolderIds.has(folder.id)) {
      continue;
    }

    map.set(folder.id, folder.name);
  }

  return map;
}

/**
 * 解析 `folder` 筛选参数为合法的非私密目标目录 ID 集合（含其非私密后代子目录）。
 * 当目标命中私密目录或不存在时返回空集合，绝不泄露私密目录存在性。
 *
 * @param folders - 全量目录列表
 * @param privateFolderIds - 私密目录及后代 ID 集合
 * @param folderQuery - 用户传入的目录 ID 或目录名称
 * @returns 匹配的非私密目录 ID 集合
 * @throws {never} 本函数不主动抛出异常
 */
function resolveAccessibleFolderFilterIds(
  folders: readonly Folder[],
  privateFolderIds: ReadonlySet<string>,
  folderQuery: string,
): Set<string> {
  const trimmed = folderQuery.trim();
  if (trimmed.length === 0) {
    return new Set<string>();
  }

  const normalizedLower = trimmed.toLowerCase();
  const matchedRootIds: string[] = [];

  for (const folder of folders) {
    if (privateFolderIds.has(folder.id)) {
      continue;
    }

    if (folder.id === trimmed) {
      matchedRootIds.push(folder.id);
      continue;
    }

    if (folder.name.trim().toLowerCase() === normalizedLower) {
      matchedRootIds.push(folder.id);
    }
  }

  if (matchedRootIds.length === 0) {
    return new Set<string>();
  }

  const subtree = collectFolderSubtreeIds(folders, matchedRootIds);
  const accessibleSubtree = new Set<string>();

  for (const id of subtree) {
    if (!privateFolderIds.has(id)) {
      accessibleSubtree.add(id);
    }
  }

  return accessibleSubtree;
}

/**
 * 判断单条 Prompt 是否包含全部目标标签（大小写不敏感精确匹配）。
 *
 * @param prompt - 目标 Prompt
 * @param requiredTags - 要求命中的标签列表
 * @returns 全部命中返回 `true`，否则返回 `false`
 * @throws {never} 本函数不主动抛出异常
 */
function promptMatchesAllTags(
  prompt: Prompt,
  requiredTags: readonly string[],
): boolean {
  if (requiredTags.length === 0) {
    return true;
  }

  const promptTagSet = new Set<string>();
  for (const tag of prompt.tags) {
    promptTagSet.add(tag.trim().toLowerCase());
  }

  for (const requiredTag of requiredTags) {
    const normalized = requiredTag.trim().toLowerCase();
    if (normalized.length === 0) {
      continue;
    }

    if (!promptTagSet.has(normalized)) {
      return false;
    }
  }

  return true;
}

/**
 * 仅在非私密 Prompt 范围内按精确 ID 或精确标题定位单条记录。
 * 任何归属私密目录或其子目录的记录在过滤前即被剔除，查询私密 ID/标题与不存在完全等价。
 *
 * @param prompts - 全量 Prompt 记录
 * @param folders - 全量目录记录
 * @param identifier - Prompt ID 或标题
 * @returns 唯一命中、未找到或标题歧义结果
 * @throws {never} 本函数不主动抛出异常
 */
function lookupAccessiblePrompt(
  prompts: readonly Prompt[],
  folders: readonly Folder[],
  identifier: string,
): McpPromptLookupResult {
  const trimmed = identifier.trim();
  if (trimmed.length === 0) {
    return {
      status: LOOKUP_STATUS_NOT_FOUND,
    };
  }

  const privateFolderIds = collectPrivateFolderIds(folders);
  const publicFolderNames = buildPublicFolderNameMap(folders, privateFolderIds);
  const accessiblePrompts: Prompt[] = [];

  for (const prompt of prompts) {
    if (!isPromptInPrivateScope(prompt, privateFolderIds)) {
      accessiblePrompts.push(prompt);
    }
  }

  for (const prompt of accessiblePrompts) {
    if (prompt.id === trimmed) {
      let folderName: string | null = null;
      if (prompt.folderId) {
        folderName = publicFolderNames.get(prompt.folderId) ?? null;
      }

      return {
        status: LOOKUP_STATUS_FOUND,
        prompt,
        folderName,
      };
    }
  }

  const exactCaseMatches: Prompt[] = [];
  const lowerMatches: Prompt[] = [];
  const normalizedLower = trimmed.toLowerCase();

  for (const prompt of accessiblePrompts) {
    const promptTitle = prompt.title.trim();
    if (promptTitle === trimmed) {
      exactCaseMatches.push(prompt);
    }

    if (promptTitle.toLowerCase() === normalizedLower) {
      lowerMatches.push(prompt);
    }
  }

  let matchedList = exactCaseMatches;
  if (matchedList.length === 0) {
    matchedList = lowerMatches;
  }

  if (matchedList.length === 0) {
    return {
      status: LOOKUP_STATUS_NOT_FOUND,
    };
  }

  if (matchedList.length > 1) {
    const candidates = matchedList.map((item) => {
      let folderName: string | null = null;
      if (item.folderId) {
        folderName = publicFolderNames.get(item.folderId) ?? null;
      }

      return {
        id: item.id,
        title: item.title,
        folderName,
      };
    });

    return {
      status: LOOKUP_STATUS_AMBIGUOUS,
      candidates,
    };
  }

  const matchedPrompt = matchedList[0];
  let folderName: string | null = null;
  if (matchedPrompt.folderId) {
    folderName = publicFolderNames.get(matchedPrompt.folderId) ?? null;
  }

  return {
    status: LOOKUP_STATUS_FOUND,
    prompt: matchedPrompt,
    folderName,
  };
}

/**
 * 将公开 Prompt 记录投影为不含本机文件路径的完整详情对象。
 *
 * @param prompt - 已通过私密隔离校验的 Prompt
 * @param folderName - 所属公开目录名称或 `null`
 * @returns 脱敏后的 `get_prompt` 详情载荷
 * @throws {never} 本函数不主动抛出异常
 */
function toPromptDetailResult(
  prompt: Prompt,
  folderName: string | null,
): McpPromptDetailResult {
  const resolvedVariables = resolveAllPromptVariables(prompt);
  let promptType: PromptType = DEFAULT_PROMPT_TYPE;
  if (prompt.promptType !== undefined) {
    promptType = prompt.promptType;
  }

  return {
    id: prompt.id,
    title: prompt.title,
    systemPrompt: prompt.systemPrompt ?? null,
    userPrompt: prompt.userPrompt,
    description: prompt.description ?? null,
    notes: prompt.notes ?? null,
    tags: [...prompt.tags],
    promptType,
    folderName,
    variables: buildVariableSummaries(resolvedVariables),
    updatedAt: prompt.updatedAt,
  };
}

/**
 * 执行统一的只读 Prompt 变量校验与渲染（供 `render_prompt` 与 `prompts/get` 共用）。
 *
 * @param prompt - 目标公开 Prompt
 * @param variables - 调用方提供的变量键值映射
 * @param clipboardText - 可选剪贴板注入文本
 * @returns 渲染成功结果或缺少必填变量清单
 * @throws {never} 本函数为纯计算，不主动抛出异常
 */
function renderAccessiblePrompt(
  prompt: Prompt,
  variables: Record<string, string>,
  clipboardText: string,
):
  | {
      ok: true;
      renderedSystemPrompt: string | null;
      renderedUserPrompt: string;
      variableSummaries: McpPromptVariableSummary[];
    }
  | {
      ok: false;
      missingVariables: string[];
      variableSummaries: McpPromptVariableSummary[];
    } {
  const resolvedVariables = resolveAllPromptVariables(prompt);
  const variableSummaries = buildVariableSummaries(
    resolvedVariables,
    variables,
  );
  const missingVariables = validateRequiredPromptVariables(
    resolvedVariables,
    variables,
    true,
  );

  if (missingVariables.length > 0) {
    return {
      ok: false,
      missingVariables,
      variableSummaries,
    };
  }

  const renderTimestamp = new Date();
  const renderOptions = {
    values: variables,
    definitions: resolvedVariables,
    systemContext: {
      now: renderTimestamp,
      clipboardText,
    },
    includeSystemVariables: true,
    unresolvedBehavior: UNRESOLVED_BEHAVIOR_PLACEHOLDER,
    treatEmptyValueAsUnset: false,
  };

  let renderedSystemPrompt: string | null = null;
  if (
    typeof prompt.systemPrompt === "string" &&
    prompt.systemPrompt.length > 0
  ) {
    renderedSystemPrompt = renderPromptTemplate(
      prompt.systemPrompt,
      renderOptions,
    );
  }

  const renderedUserPrompt = renderPromptTemplate(
    prompt.userPrompt,
    renderOptions,
  );

  return {
    ok: true,
    renderedSystemPrompt,
    renderedUserPrompt,
    variableSummaries,
  };
}

/**
 * 创建面向本地 SQLite 的短生命周期只读 MCP 数据访问器。
 * 每次方法调用按需打开只读连接并在返回前立刻关闭，绝不长持写锁或客户端租约。
 *
 * @returns 严格只读的 `McpReadOnlyStore` 实现
 * @throws {never} 创建实例本身不访问磁盘，不抛出异常
 */
export function createReadOnlyMcpStore(): McpReadOnlyStore {
  return {
    searchPrompts(input: McpSearchPromptsInput): McpSearchPromptsResult {
      let effectiveLimit = MCP_DEFAULT_SEARCH_LIMIT;
      if (input.limit !== undefined) {
        effectiveLimit = Math.min(input.limit, MCP_MAX_SEARCH_LIMIT);
      }

      return withPerRequestReadOnlyDatabase(
        ({ promptDb, folderDb }) => {
          const folders = folderDb.getAll();
          const privateFolderIds = collectPrivateFolderIds(folders);
          const hiddenFolderIds = collectHiddenInAllFolderIds(folders);
          const publicFolderNames = buildPublicFolderNameMap(
            folders,
            privateFolderIds,
          );

          let allowedFolderIds: Set<string> | null = null;
          if (input.folder !== undefined && input.folder.trim().length > 0) {
            allowedFolderIds = resolveAccessibleFolderFilterIds(
              folders,
              privateFolderIds,
              input.folder,
            );
            if (allowedFolderIds.size === 0) {
              return {
                total: 0,
                limit: effectiveLimit,
                items: [],
              };
            }
          }

          let candidates: Prompt[];
          if (input.query !== undefined && input.query.trim().length > 0) {
            candidates = promptDb.search({
              keyword: input.query,
              sortBy: SEARCH_SORT_BY_UPDATED_AT,
              sortOrder: SEARCH_SORT_ORDER_DESC,
            });
          } else {
            candidates = promptDb.getAll();
          }

          const filtered: Prompt[] = [];
          for (const prompt of candidates) {
            if (isPromptInPrivateScope(prompt, privateFolderIds)) {
              continue;
            }

            if (allowedFolderIds !== null) {
              if (!prompt.folderId || !allowedFolderIds.has(prompt.folderId)) {
                continue;
              }
            } else if (isPromptInHiddenScope(prompt, hiddenFolderIds)) {
              continue;
            }

            if (input.type !== undefined) {
              let effectiveType: PromptType = DEFAULT_PROMPT_TYPE;
              if (prompt.promptType !== undefined) {
                effectiveType = prompt.promptType;
              }

              if (effectiveType !== input.type) {
                continue;
              }
            }

            if (input.tags !== undefined && input.tags.length > 0) {
              if (!promptMatchesAllTags(prompt, input.tags)) {
                continue;
              }
            }

            filtered.push(prompt);
          }

          const sliced = filtered.slice(0, effectiveLimit);
          const items: McpPromptSummaryItem[] = [];

          for (const prompt of sliced) {
            let promptType: PromptType = DEFAULT_PROMPT_TYPE;
            if (prompt.promptType !== undefined) {
              promptType = prompt.promptType;
            }

            let folderName: string | null = null;
            if (prompt.folderId) {
              folderName = publicFolderNames.get(prompt.folderId) ?? null;
            }

            items.push({
              id: prompt.id,
              title: prompt.title,
              description: prompt.description ?? null,
              tags: [...prompt.tags],
              promptType,
              folderName,
              variableNames: extractUserVariableNames(prompt),
              updatedAt: prompt.updatedAt,
            });
          }

          return {
            total: filtered.length,
            limit: effectiveLimit,
            items,
          };
        },
        () => ({
          total: 0,
          limit: effectiveLimit,
          items: [],
        }),
      );
    },

    getPrompt(idOrTitle: string) {
      return withPerRequestReadOnlyDatabase(
        ({ promptDb, folderDb }) => {
          const folders = folderDb.getAll();
          const prompts = promptDb.getAll();
          const lookup = lookupAccessiblePrompt(prompts, folders, idOrTitle);

          if (lookup.status !== LOOKUP_STATUS_FOUND) {
            return lookup;
          }

          return {
            ...lookup,
            detail: toPromptDetailResult(lookup.prompt, lookup.folderName),
          };
        },
        () => ({
          status: LOOKUP_STATUS_NOT_FOUND,
        }),
      );
    },

    renderPrompt(
      idOrTitle: string,
      variables: Record<string, string>,
      clipboardText: string,
    ): McpRenderPromptOutcome {
      return withPerRequestReadOnlyDatabase(
        ({ promptDb, folderDb }) => {
          const folders = folderDb.getAll();
          const prompts = promptDb.getAll();
          const lookup = lookupAccessiblePrompt(prompts, folders, idOrTitle);

          if (lookup.status === LOOKUP_STATUS_NOT_FOUND) {
            return lookup;
          }

          if (lookup.status === LOOKUP_STATUS_AMBIGUOUS) {
            return lookup;
          }

          const rendered = renderAccessiblePrompt(
            lookup.prompt,
            variables,
            clipboardText,
          );
          if (rendered.ok === false) {
            return {
              status: MCP_RENDER_STATUS_MISSING_REQUIRED,
              promptId: lookup.prompt.id,
              promptTitle: lookup.prompt.title,
              missingVariables: rendered.missingVariables,
              variables: rendered.variableSummaries,
            };
          }

          return {
            status: LOOKUP_STATUS_FOUND,
            result: {
              id: lookup.prompt.id,
              title: lookup.prompt.title,
              systemPrompt: rendered.renderedSystemPrompt,
              userPrompt: rendered.renderedUserPrompt,
              variables: rendered.variableSummaries,
            },
          };
        },
        () => ({
          status: LOOKUP_STATUS_NOT_FOUND,
        }),
      );
    },

    listFolders(): McpListFoldersResult {
      return withPerRequestReadOnlyDatabase(
        ({ promptDb, folderDb }) => {
          const folders = folderDb.getAll();
          const prompts = promptDb.getAll();
          const privateFolderIds = collectPrivateFolderIds(folders);
          const hiddenFolderIds = collectHiddenInAllFolderIds(folders);
          const countByFolderId = new Map<string, number>();

          for (const prompt of prompts) {
            if (!prompt.folderId) {
              continue;
            }

            if (privateFolderIds.has(prompt.folderId)) {
              continue;
            }

            if (hiddenFolderIds.has(prompt.folderId)) {
              continue;
            }

            const previousCount = countByFolderId.get(prompt.folderId) ?? 0;
            countByFolderId.set(prompt.folderId, previousCount + 1);
          }

          const visibleFolders: McpFolderSummaryItem[] = [];
          for (const folder of folders) {
            if (privateFolderIds.has(folder.id)) {
              continue;
            }

            if (hiddenFolderIds.has(folder.id)) {
              continue;
            }

            let safeParentId: string | null = null;
            if (
              folder.parentId &&
              !privateFolderIds.has(folder.parentId) &&
              !hiddenFolderIds.has(folder.parentId)
            ) {
              safeParentId = folder.parentId;
            }

            visibleFolders.push({
              id: folder.id,
              name: folder.name,
              icon: folder.icon ?? null,
              parentId: safeParentId,
              promptCount: countByFolderId.get(folder.id) ?? 0,
            });
          }

          return {
            folders: visibleFolders,
          };
        },
        () => ({
          folders: [],
        }),
      );
    },

    listMcpPrompts(): McpPromptListEntry[] {
      return withPerRequestReadOnlyDatabase(
        ({ promptDb, folderDb }) => {
          const folders = folderDb.getAll();
          const prompts = promptDb.getAll();
          const privateFolderIds = collectPrivateFolderIds(folders);
          const hiddenFolderIds = collectHiddenInAllFolderIds(folders);
          const entries: McpPromptListEntry[] = [];

          for (const prompt of prompts) {
            if (isPromptInPrivateScope(prompt, privateFolderIds)) {
              continue;
            }

            if (isPromptInHiddenScope(prompt, hiddenFolderIds)) {
              continue;
            }

            let description = prompt.title;
            if (
              typeof prompt.description === "string" &&
              prompt.description.trim().length > 0
            ) {
              description = prompt.description.trim();
            }

            entries.push({
              name: prompt.id,
              title: prompt.title,
              description,
              arguments: buildMcpPromptArguments(prompt),
            });

            if (entries.length >= MCP_MAX_PROMPTS_LIST_LIMIT) {
              break;
            }
          }

          return entries;
        },
        () => [],
      );
    },

    getMcpPrompt(name: string, args: Record<string, string>) {
      return withPerRequestReadOnlyDatabase(
        ({ promptDb, folderDb }) => {
          const folders = folderDb.getAll();
          const prompts = promptDb.getAll();
          const lookup = lookupAccessiblePrompt(prompts, folders, name);

          if (lookup.status === LOOKUP_STATUS_NOT_FOUND) {
            return lookup;
          }

          if (lookup.status === LOOKUP_STATUS_AMBIGUOUS) {
            return lookup;
          }

          let clipboardText = "";
          if (
            Object.prototype.hasOwnProperty.call(
              args,
              CLIPBOARD_SYSTEM_VARIABLE,
            )
          ) {
            clipboardText = args[CLIPBOARD_SYSTEM_VARIABLE];
          }

          const rendered = renderAccessiblePrompt(
            lookup.prompt,
            args,
            clipboardText,
          );
          if (rendered.ok === false) {
            return {
              status: MCP_RENDER_STATUS_MISSING_REQUIRED,
              missingVariables: rendered.missingVariables,
            };
          }

          const messages: McpPromptMessage[] = [];
          if (
            rendered.renderedSystemPrompt !== null &&
            rendered.renderedSystemPrompt.length > 0
          ) {
            messages.push({
              role: MCP_MESSAGE_ROLE_USER,
              content: {
                type: MCP_CONTENT_TYPE_TEXT,
                text: rendered.renderedSystemPrompt,
              },
            });
          }

          if (rendered.renderedUserPrompt.length > 0 || messages.length === 0) {
            messages.push({
              role: MCP_MESSAGE_ROLE_USER,
              content: {
                type: MCP_CONTENT_TYPE_TEXT,
                text: rendered.renderedUserPrompt,
              },
            });
          }

          let description = lookup.prompt.title;
          if (
            typeof lookup.prompt.description === "string" &&
            lookup.prompt.description.trim().length > 0
          ) {
            description = lookup.prompt.description.trim();
          }

          return {
            status: LOOKUP_STATUS_FOUND,
            result: {
              description,
              messages,
            },
          };
        },
        () => ({
          status: LOOKUP_STATUS_NOT_FOUND,
        }),
      );
    },
  };
}
