import type { Prompt, PromptSummary, PromptVersion, UpdatePromptDTO } from '@prompthub/shared';
import { fetchWithAuthRetry } from './auth-session';

const PROMPT_LIST_VIEW_SUMMARY = 'summary';

export interface PromptData extends Prompt {}
export type PromptSummaryData = PromptSummary;

interface ApiEnvelope<T> {
  data: T;
}

interface ApiErrorPayload {
  error?: {
    message?: string;
  };
}

export interface PromptDiffField {
  field: 'systemPrompt' | 'systemPromptEn' | 'userPrompt' | 'userPromptEn' | 'variables' | 'aiResponse';
  from: string;
  to: string;
}

export interface PromptDiffResult {
  from: PromptVersion;
  to: PromptVersion;
  fields: PromptDiffField[];
}

async function extractErrorMessage(response: Response, fallbackMessage: string): Promise<string> {
  try {
    const payload = (await response.json()) as ApiErrorPayload;
    return payload.error?.message ?? fallbackMessage;
  } catch {
    return fallbackMessage;
  }
}

function getHeaders(token: string, includeJson = false): HeadersInit {
  return {
    ...(includeJson ? { 'Content-Type': 'application/json' } : {}),
    Authorization: `Bearer ${token}`,
  };
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value);
}

async function requestJson<T>(url: string, options: RequestInit, fallbackMessage: string): Promise<ApiEnvelope<T>> {
  const response = await fetchWithAuthRetry(url, options);
  if (!response.ok) {
    throw new Error(await extractErrorMessage(response, fallbackMessage));
  }
  return (await response.json()) as ApiEnvelope<T>;
}

export interface PromptListQuery {
  scope?: 'private' | 'shared' | 'all';
  keyword?: string;
  tags?: string[];
  folderId?: string;
  isFavorite?: boolean;
  sortBy?: 'title' | 'createdAt' | 'updatedAt' | 'usageCount';
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

function buildQueryString(
  query: PromptListQuery,
  view?: typeof PROMPT_LIST_VIEW_SUMMARY,
): string {
  const params = new URLSearchParams();
  if (query.scope) {
    params.set('scope', query.scope);
  }
  if (view) {
    params.set('view', view);
  }
  if (query.keyword) {
    params.set('keyword', query.keyword);
  }
  if (query.tags?.length) {
    for (const tag of query.tags) {
      params.append('tag', tag);
    }
  }
  if (query.folderId) {
    params.set('folderId', query.folderId);
  }
  if (query.isFavorite !== undefined) {
    params.set('isFavorite', String(query.isFavorite));
  }
  if (query.sortBy) {
    params.set('sortBy', query.sortBy);
  }
  if (query.sortOrder) {
    params.set('sortOrder', query.sortOrder);
  }
  if (query.limit !== undefined) {
    params.set('limit', String(query.limit));
  }
  if (query.offset !== undefined) {
    params.set('offset', String(query.offset));
  }

  const result = params.toString();
  if (result) {
    return `?${result}`;
  }

  return '';
}

export async function getPrompts(token: string, query: PromptListQuery = {}): Promise<ApiEnvelope<PromptData[]>> {
  return requestJson<PromptData[]>(
    `/api/prompts${buildQueryString(query)}`,
    { headers: getHeaders(token) },
    'Request failed',
  );
}

/**
 * 获取轻量 PromptSummary 列表投影（通过 `view=summary` 跳过大文本正文与大 JSON 字段）。
 *
 * @param token - 用户访问令牌
 * @param query - 列表筛选、排序与分页参数
 * @returns 轻量 PromptSummary 列表响应包
 * @throws {Error} 接口返回非 2xx 状态时抛出异常
 */
export async function getPromptSummaries(
  token: string,
  query: PromptListQuery = {},
): Promise<ApiEnvelope<PromptSummaryData[]>> {
  return requestJson<PromptSummaryData[]>(
    `/api/prompts${buildQueryString(query, PROMPT_LIST_VIEW_SUMMARY)}`,
    { headers: getHeaders(token) },
    'Request failed',
  );
}

/**
 * 按 ID 按需加载单条完整 Prompt 记录（含正文、变量、备注与 AI 响应）。
 *
 * @param token - 用户访问令牌
 * @param id - Prompt ID
 * @returns 完整 Prompt 响应包
 * @throws {Error} 接口返回非 2xx 状态或目标不存在时抛出异常
 */
export async function getPrompt(
  token: string,
  id: string,
): Promise<ApiEnvelope<PromptData>> {
  const promptId = encodePathSegment(id);
  return requestJson<PromptData>(
    `/api/prompts/${promptId}`,
    { headers: getHeaders(token) },
    'Request failed',
  );
}

export interface CreatePromptDto {
  title: string;
  userPrompt: string;
  visibility?: 'private' | 'shared';
  description?: string;
  systemPrompt?: string;
  tags?: string[];
  folderId?: string;
}

export async function createPrompt(token: string, data: CreatePromptDto): Promise<ApiEnvelope<PromptData>> {
  return requestJson<PromptData>(
    '/api/prompts',
    {
      method: 'POST',
      headers: getHeaders(token, true),
      body: JSON.stringify(data),
    },
    'Request failed',
  );
}

export async function updatePrompt(token: string, id: string, data: UpdatePromptDTO): Promise<ApiEnvelope<PromptData>> {
  const promptId = encodePathSegment(id);
  return requestJson<PromptData>(
    `/api/prompts/${promptId}`,
    {
      method: 'PUT',
      headers: getHeaders(token, true),
      body: JSON.stringify(data),
    },
    'Request failed',
  );
}

export async function deletePrompt(token: string, id: string): Promise<ApiEnvelope<{ ok: true }>> {
  const promptId = encodePathSegment(id);
  return requestJson<{ ok: true }>(
    `/api/prompts/${promptId}`,
    {
      method: 'DELETE',
      headers: getHeaders(token),
    },
    'Request failed',
  );
}

export async function copyPrompt(token: string, id: string): Promise<ApiEnvelope<PromptData>> {
  const promptId = encodePathSegment(id);
  return requestJson<PromptData>(
    `/api/prompts/${promptId}/copy`,
    {
      method: 'POST',
      headers: getHeaders(token),
    },
    'Request failed',
  );
}

/**
 * 仅递增指定 Prompt 的使用次数并返回最新数据，严格不修改 `updatedAt`。
 *
 * @param token - 用户访问令牌
 * @param id - Prompt ID
 * @returns 更新后的 Prompt 响应包
 * @throws {Error} 接口返回非 2xx 状态时抛出异常
 */
export async function incrementPromptUsage(
  token: string,
  id: string,
): Promise<ApiEnvelope<PromptData>> {
  const promptId = encodePathSegment(id);
  return requestJson<PromptData>(
    `/api/prompts/${promptId}/usage`,
    {
      method: 'POST',
      headers: getHeaders(token),
    },
    'Request failed',
  );
}

export async function getPromptVersions(token: string, id: string): Promise<ApiEnvelope<PromptVersion[]>> {
  const promptId = encodePathSegment(id);
  return requestJson<PromptVersion[]>(
    `/api/prompts/${promptId}/versions`,
    { headers: getHeaders(token) },
    'Request failed',
  );
}

export async function createPromptVersion(token: string, id: string, note?: string): Promise<ApiEnvelope<PromptVersion>> {
  const promptId = encodePathSegment(id);
  return requestJson<PromptVersion>(
    `/api/prompts/${promptId}/versions`,
    {
      method: 'POST',
      headers: getHeaders(token, true),
      body: JSON.stringify(note ? { note } : {}),
    },
    'Request failed',
  );
}

export async function rollbackPromptVersion(token: string, id: string, version: number): Promise<ApiEnvelope<PromptData>> {
  const promptId = encodePathSegment(id);
  return requestJson<PromptData>(
    `/api/prompts/${promptId}/versions/${version}/rollback`,
    {
      method: 'POST',
      headers: getHeaders(token),
    },
    'Request failed',
  );
}

export async function getPromptVersionDiff(
  token: string,
  id: string,
  fromVersion: number,
  toVersion: number,
): Promise<ApiEnvelope<PromptDiffResult>> {
  const promptId = encodePathSegment(id);
  return requestJson<PromptDiffResult>(
    `/api/prompts/${promptId}/versions/diff?from=${fromVersion}&to=${toVersion}`,
    { headers: getHeaders(token) },
    'Request failed',
  );
}
