import { PromptDB } from "../database";
import { assertPromptContent } from "@prompthub/shared/utils/prompt-content";
import {
  renderPromptTemplate,
  resolvePromptVariableDefinitions,
  validateRequiredPromptVariables,
} from "@prompthub/shared/utils/prompt-variables";
import type {
  CreatePromptDTO,
  Prompt,
  PromptVersion,
  SearchQuery,
  UpdatePromptDTO,
  Variable,
} from "@prompthub/shared/types";
import { CliError, EXIT_CODES, type CliContext } from "./types";
import {
  ensureNoUnknownOptions,
  parseCsv,
  parseNumberOption,
  parseOptionalStringArrayValue,
  parseOptionalStringValue,
  parsePositiveNumberOption,
  parsePromptScopeOption,
  parsePromptVariablesMap,
  parsePromptVisibilityOption,
  parseVariableType,
  parseVariablesOption,
  readJsonOption,
  readTextOption,
  splitArgsAtTerminator,
  takeFlag,
  takeOption,
  type PromptDiffField,
  type PromptDiffResult,
} from "./args";

const CLI_FLAG_RAW = "--raw";
const CLI_OPTION_CLIPBOARD = "--clipboard";
const STDIN_VARIABLE_SENTINEL = "-";

export interface PromptCopyCliArgs {
  identifier?: string;
  variables: Record<string, string>;
  stdinVariableName?: string;
  clipboardText?: string;
  raw: boolean;
}

export interface RenderPromptCopyOptions {
  clipboardText?: string;
  now?: Date;
}

export function resolvePromptCreateArgs(args: string[]): CreatePromptDTO {
  const title = takeOption(args, "--title");
  const visibility = parsePromptVisibilityOption(
    takeOption(args, "--visibility"),
    "--visibility",
  );
  const description = takeOption(args, "--description");
  const promptType = takeOption(args, "--prompt-type") as
    | "text"
    | "image"
    | "video"
    | undefined;
  const folderId = takeOption(args, "--folder-id");
  const parentId = takeOption(args, "--parent-id");
  const source = takeOption(args, "--source");
  const notes = takeOption(args, "--notes");
  const tags = parseCsv(takeOption(args, "--tags"));
  const images = parseCsv(takeOption(args, "--images"));
  const videos = parseCsv(takeOption(args, "--videos"));
  const variables = parseVariablesOption(args);
  const systemPrompt = readTextOption(
    args,
    "--system-prompt",
    "--system-prompt-file",
  );
  const systemPromptEn = readTextOption(
    args,
    "--system-prompt-en",
    "--system-prompt-en-file",
  );
  const userPrompt = readTextOption(
    args,
    "--user-prompt",
    "--user-prompt-file",
  );
  const userPromptEn = readTextOption(
    args,
    "--user-prompt-en",
    "--user-prompt-en-file",
  );

  ensureNoUnknownOptions(args);

  if (!title?.trim()) {
    throw new CliError(
      "USAGE_ERROR",
      "prompt create 需要 --title",
      EXIT_CODES.USAGE,
    );
  }
  assertPromptContent({ systemPrompt, userPrompt });

  return {
    visibility,
    title: title.trim(),
    description,
    promptType,
    folderId,
    ...(parentId !== undefined && { parentId: parentId || null }),
    source,
    notes,
    tags,
    images,
    videos,
    variables,
    systemPrompt,
    systemPromptEn,
    userPrompt: userPrompt ?? "",
    userPromptEn,
  };
}

/**
 * 解析允许显式清空的逗号分隔列表参数（如 `prompt update --images ""`）。
 *
 * 未传选项时返回 `undefined` 表示保持原字段不变；显式传入空字符串或仅空白时返回空数组以解绑原有媒体。
 *
 * @param value - `takeOption` 提取的原始参数值
 * @returns 未传入返回 `undefined`；传入空串返回 `[]`；否则返回去空后的列表
 * @throws {never} 本函数仅做字符串切分，不抛出异常
 */
function parseClearableCsv(value: string | undefined): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }

  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function resolvePromptUpdateArgs(args: string[]): UpdatePromptDTO {
  const title = takeOption(args, "--title");
  const visibility = parsePromptVisibilityOption(
    takeOption(args, "--visibility"),
    "--visibility",
  );
  const description = takeOption(args, "--description");
  const promptType = takeOption(args, "--prompt-type") as
    | "text"
    | "image"
    | "video"
    | undefined;
  const folderId = takeOption(args, "--folder-id");
  const parentId = takeOption(args, "--parent-id");
  const source = takeOption(args, "--source");
  const notes = takeOption(args, "--notes");
  const tags = parseCsv(takeOption(args, "--tags"));
  const images = parseClearableCsv(takeOption(args, "--images"));
  const videos = parseClearableCsv(takeOption(args, "--videos"));
  const variables = parseVariablesOption(args);
  const systemPrompt = readTextOption(
    args,
    "--system-prompt",
    "--system-prompt-file",
  );
  const systemPromptEn = readTextOption(
    args,
    "--system-prompt-en",
    "--system-prompt-en-file",
  );
  const userPrompt = readTextOption(
    args,
    "--user-prompt",
    "--user-prompt-file",
  );
  const userPromptEn = readTextOption(
    args,
    "--user-prompt-en",
    "--user-prompt-en-file",
  );
  const usageCount = parseNumberOption(
    takeOption(args, "--usage-count"),
    "--usage-count",
  );
  const lastAiResponse = readTextOption(
    args,
    "--last-ai-response",
    "--last-ai-response-file",
  );
  const favorite = takeFlag(args, "--favorite")
    ? true
    : takeFlag(args, "--unfavorite")
      ? false
      : undefined;
  const pinned = takeFlag(args, "--pinned")
    ? true
    : takeFlag(args, "--unpinned")
      ? false
      : undefined;

  ensureNoUnknownOptions(args);

  const data: UpdatePromptDTO = {
    ...(visibility !== undefined && { visibility }),
    ...(title !== undefined && { title }),
    ...(description !== undefined && { description }),
    ...(promptType !== undefined && { promptType }),
    ...(folderId !== undefined && { folderId }),
    ...(parentId !== undefined && { parentId: parentId || null }),
    ...(source !== undefined && { source }),
    ...(notes !== undefined && { notes }),
    ...(tags !== undefined && { tags }),
    ...(images !== undefined && { images }),
    ...(videos !== undefined && { videos }),
    ...(variables !== undefined && { variables }),
    ...(systemPrompt !== undefined && { systemPrompt }),
    ...(systemPromptEn !== undefined && { systemPromptEn }),
    ...(userPrompt !== undefined && { userPrompt }),
    ...(userPromptEn !== undefined && { userPromptEn }),
    ...(favorite !== undefined && { isFavorite: favorite }),
    ...(pinned !== undefined && { isPinned: pinned }),
    ...(usageCount !== undefined && { usageCount }),
    ...(lastAiResponse !== undefined && { lastAiResponse }),
  };

  if (Object.keys(data).length === 0) {
    throw new CliError(
      "USAGE_ERROR",
      "prompt update 至少需要一个更新字段",
      EXIT_CODES.USAGE,
    );
  }

  return data;
}

/**
 * 解析 `prompt search` 命令行参数。
 *
 * 先按首个 `--` 切分选项段与字面量段：前半段解析所有结构化过滤选项并拒绝未知 `--xxx` 选项，
 * 再将前半段剩余普通位置参数与 `--` 之后的全部字面量按空格合并为多词 `AND` 关键词，
 * 避免 `-- --full` / `-- --ar 16:9` 或不加引号的多词检索被静默截断或误判为选项。
 *
 * @param args - `prompt search` 之后的原始参数数组
 * @returns 标准化后的 `SearchQuery`
 * @throws {CliError} 存在未知选项或非法枚举/数值参数时抛出 `USAGE_ERROR`
 */
export function resolvePromptSearchArgs(args: string[]): SearchQuery {
  const { optionArgs, literalArgs } = splitArgsAtTerminator(args);
  const scope = parsePromptScopeOption(takeOption(optionArgs, "--scope"));
  const folderId = takeOption(optionArgs, "--folder-id");
  const tags = parseCsv(takeOption(optionArgs, "--tags"));
  const sortBy = takeOption(optionArgs, "--sort-by") as SearchQuery["sortBy"];
  const sortOrder = takeOption(
    optionArgs,
    "--sort-order",
  ) as SearchQuery["sortOrder"];
  const limit = parseNumberOption(takeOption(optionArgs, "--limit"), "--limit");
  const offset = parseNumberOption(
    takeOption(optionArgs, "--offset"),
    "--offset",
  );
  const isFavorite = takeFlag(optionArgs, "--favorite")
    ? true
    : takeFlag(optionArgs, "--unfavorite")
      ? false
      : undefined;

  ensureNoUnknownOptions(optionArgs);

  const keywordParts = [...optionArgs, ...literalArgs];
  const keyword =
    keywordParts.length > 0 ? keywordParts.join(" ") : undefined;

  return {
    scope,
    keyword,
    folderId,
    tags,
    sortBy,
    sortOrder,
    limit,
    offset,
    isFavorite,
  };
}

export function promptTableRows(
  prompts: Prompt[],
): Array<Record<string, unknown>> {
  return prompts.map((prompt) => ({
    id: prompt.id,
    title: prompt.title,
    type: prompt.promptType || "text",
    favorite: prompt.isFavorite,
    pinned: prompt.isPinned,
    tags: prompt.tags,
    updatedAt: prompt.updatedAt,
  }));
}

export function promptVersionTableRows(
  versions: PromptVersion[],
): Array<Record<string, unknown>> {
  return versions.map((version) => ({
    id: version.id,
    version: version.version,
    note: version.note,
    createdAt: version.createdAt,
  }));
}

export function promptTagTableRows(
  tags: string[],
): Array<Record<string, unknown>> {
  return tags.map((tag) => ({ tag }));
}

export function promptDiffTableRows(
  diff: PromptDiffResult,
): Array<Record<string, unknown>> {
  return diff.fields.map((field) => ({
    field: field.field,
    from: field.from,
    to: field.to,
  }));
}

export function pushPromptDiff(
  fields: PromptDiffResult["fields"],
  field: PromptDiffField,
  from: string | null | undefined,
  to: string | null | undefined,
): void {
  const fromValue = from ?? "";
  const toValue = to ?? "";
  if (fromValue !== toValue) {
    fields.push({ field, from: fromValue, to: toValue });
  }
}

export function diffPromptVersions(
  from: PromptVersion,
  to: PromptVersion,
): PromptDiffResult {
  const fields: PromptDiffResult["fields"] = [];
  pushPromptDiff(fields, "systemPrompt", from.systemPrompt, to.systemPrompt);
  pushPromptDiff(
    fields,
    "systemPromptEn",
    from.systemPromptEn,
    to.systemPromptEn,
  );
  pushPromptDiff(fields, "userPrompt", from.userPrompt, to.userPrompt);
  pushPromptDiff(fields, "userPromptEn", from.userPromptEn, to.userPromptEn);
  pushPromptDiff(
    fields,
    "variables",
    JSON.stringify(from.variables),
    JSON.stringify(to.variables),
  );
  pushPromptDiff(fields, "aiResponse", from.aiResponse, to.aiResponse);
  return { from, to, fields };
}

export function resolvePromptVersionDiffArgs(args: string[]): {
  from: number;
  to: number;
} {
  const from = parsePositiveNumberOption(takeOption(args, "--from"), "--from");
  const to = parsePositiveNumberOption(takeOption(args, "--to"), "--to");
  ensureNoUnknownOptions(args);

  if (from === undefined || to === undefined) {
    throw new CliError(
      "USAGE_ERROR",
      "prompt diff 需要 --from 和 --to",
      EXIT_CODES.USAGE,
    );
  }

  return { from, to };
}

export function duplicatePrompt(promptDb: PromptDB, id: string): Prompt {
  const existing = requirePrompt(promptDb, id);
  return promptDb.create({
    visibility: existing.visibility,
    title: `${existing.title} (Duplicate)`,
    description: existing.description ?? undefined,
    promptType: existing.promptType,
    systemPrompt: existing.systemPrompt ?? undefined,
    systemPromptEn: existing.systemPromptEn ?? undefined,
    userPrompt: existing.userPrompt,
    userPromptEn: existing.userPromptEn ?? undefined,
    variables: existing.variables,
    tags: existing.tags,
    folderId: existing.folderId ?? undefined,
    images: existing.images,
    videos: existing.videos,
    source: existing.source ?? undefined,
    notes: existing.notes ?? undefined,
  });
}

/**
 * 解析 `prompt copy` 命令行参数，支持任意顺序传入 Prompt 标识、`--var`、`--clipboard` 与 `--raw`。
 *
 * 当多个变量同时通过 `--var key=-` 指向标准输入时立即拒绝，避免 stdin 归属歧义。
 *
 * @param args - `prompt copy` 之后的原始参数数组
 * @returns 结构化的复制命令参数
 * @throws {CliError} 存在未知选项、多余位置参数或多个变量同时指定 `-` 时抛出 `USAGE_ERROR`
 */
export function resolvePromptCopyArgs(args: string[]): PromptCopyCliArgs {
  const workingArgs = [...args];
  const raw = takeFlag(workingArgs, CLI_FLAG_RAW);
  const clipboardText = takeOption(workingArgs, CLI_OPTION_CLIPBOARD);
  const variables = parsePromptVariablesMap(workingArgs);

  ensureNoUnknownOptions(workingArgs);

  if (workingArgs.length > 1) {
    throw new CliError(
      "USAGE_ERROR",
      `prompt copy 仅接受一个 prompt 标识参数，发现多余参数: ${workingArgs.slice(1).join(", ")}`,
      EXIT_CODES.USAGE,
    );
  }

  let identifier: string | undefined;
  const firstPositional = workingArgs[0]?.trim();
  if (firstPositional && firstPositional.length > 0) {
    if (firstPositional.startsWith("-")) {
      throw new CliError(
        "USAGE_ERROR",
        `未知参数: ${firstPositional}`,
        EXIT_CODES.USAGE,
      );
    }
    identifier = firstPositional;
  }

  const stdinVariableNames: string[] = [];
  for (const [name, value] of Object.entries(variables)) {
    if (value === STDIN_VARIABLE_SENTINEL) {
      stdinVariableNames.push(name);
    }
  }

  if (stdinVariableNames.length > 1) {
    throw new CliError(
      "USAGE_ERROR",
      `只能有一个 --var 参数使用 "-" 从 stdin 读取，冲突变量: ${stdinVariableNames.join(", ")}`,
      EXIT_CODES.USAGE,
    );
  }

  return {
    identifier,
    variables,
    stdinVariableName: stdinVariableNames[0],
    clipboardText,
    raw,
  };
}

/**
 * 校验 CLI `prompt copy` 渲染前是否满足 Prompt 定义中 `required: true` 的必填变量要求。
 *
 * @param prompt - 目标 Prompt 记录
 * @param variables - 已解析（含 stdin 注入）的变量键值映射
 * @throws {CliError} 当必填变量未传入且无默认值时抛出 `USAGE_ERROR`
 */
export function validatePromptCopyRequiredVariables(
  prompt: Prompt,
  variables: Record<string, string>,
): void {
  const resolvedDefinitions = resolvePromptVariableDefinitions(
    prompt.userPrompt,
    prompt.variables,
  );
  const missingNames = validateRequiredPromptVariables(
    resolvedDefinitions,
    variables,
    true,
  );
  if (missingNames.length > 0) {
    throw new CliError(
      "USAGE_ERROR",
      `缺少必填变量: ${missingNames.join(", ")}`,
      EXIT_CODES.USAGE,
    );
  }
}

/**
 * 使用共享变量引擎渲染 CLI `prompt copy` 最终正文。
 *
 * 与桌面端共享同一解析和渲染口径：支持 `{{name}}`、`{{name:default}}`、内联选项
 * `{{tone|a|b}}`、`prompt.variables` 默认值以及 8 个系统变量（含 `--clipboard` 注入的 `{{CLIPBOARD}}`）。
 *
 * @param prompt - 目标 Prompt 记录
 * @param variables - 用户通过 `--var` 传入的变量值映射
 * @param options - 可选系统上下文（`clipboardText` 与 `now`）
 * @returns 渲染完成的正文字符串
 * @throws {never} 本函数为纯计算，不抛出异常
 */
export function renderPromptCopy(
  prompt: Prompt,
  variables: Record<string, string>,
  options: RenderPromptCopyOptions = {},
): string {
  return renderPromptTemplate(prompt.userPrompt, {
    values: variables,
    definitions: prompt.variables,
    systemContext: {
      now: options.now,
      clipboardText: options.clipboardText ?? "",
    },
    includeSystemVariables: true,
    unresolvedBehavior: "placeholder",
    treatEmptyValueAsUnset: false,
  });
}

export function requirePrompt(promptDb: PromptDB, id: string): Prompt {
  const prompt = promptDb.getById(id);
  if (!prompt) {
    throw new CliError(
      "NOT_FOUND",
      `Prompt 不存在: ${id}`,
      EXIT_CODES.NOT_FOUND,
    );
  }

  return prompt;
}
