import crypto from "node:crypto";

import type { Prompt, PromptVersion, Variable } from "@prompthub/shared/types";

export const PROMPT_RESOURCE_KIND = "prompthub-prompt-resource";
export const PROMPT_VERSION_RESOURCE_KIND = "prompthub-prompt-version-resource";
export const PROMPT_RESOURCE_SCHEMA_VERSION = 1;

export interface CanonicalTagReference {
  id: string;
  label: string;
}

export interface PromptMediaReferences {
  images: string[];
  videos: string[];
}

export interface PromptMediaObjectReference {
  kind: "image" | "video";
  reference: string;
  sha256: string;
  byteSize: number;
}

export interface PromptResourceDocument {
  kind: typeof PROMPT_RESOURCE_KIND;
  schemaVersion: typeof PROMPT_RESOURCE_SCHEMA_VERSION;
  prompt: Prompt;
  tagReferences: CanonicalTagReference[];
  mediaReferences: PromptMediaReferences;
  mediaObjects?: PromptMediaObjectReference[];
  missingMediaReferences?: PromptMediaReferences;
  [key: string]: unknown;
}

export interface PromptVersionResourceDocument {
  kind: typeof PROMPT_VERSION_RESOURCE_KIND;
  schemaVersion: typeof PROMPT_RESOURCE_SCHEMA_VERSION;
  version: PromptVersion;
  [key: string]: unknown;
}

export interface PromptVersionDocumentEntry {
  path: string;
  document: PromptVersionResourceDocument;
}

export interface PromptResourceDocuments {
  promptDocument: PromptResourceDocument;
  versionDocuments: PromptVersionDocumentEntry[];
}

export interface SerializedPromptVersionDocument {
  path: string;
  text: string;
}

export interface ParsedPromptResourceDocuments extends PromptResourceDocuments {
  prompt: Prompt;
  versions: PromptVersion[];
}

const PROMPT_TYPES = new Set(["text", "image", "video"]);
const VISIBILITIES = new Set(["private", "shared"]);
const VARIABLE_TYPES = new Set(["text", "textarea", "number", "select"]);
const VERSION_PATH_PATTERN = /^versions\/(\d{6})\.json$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") {
    throw new Error(`Prompt resource ${label} must be a string`);
  }
}

function assertId(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > 256 ||
    /[\u0000-\u001f\u007f/\\]/u.test(value)
  ) {
    throw new Error(`Prompt resource ${label} is invalid`);
  }
}

function assertOptionalString(
  value: unknown,
  label: string,
): asserts value is string | null | undefined {
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw new Error(`Prompt resource ${label} must be a string or null`);
  }
}

function assertCanonicalTimestamp(
  value: unknown,
  label: string,
): asserts value is string {
  if (
    typeof value !== "string" ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw new Error(
      `Prompt resource ${label} must be a canonical ISO timestamp`,
    );
  }
}

function assertPositiveVersion(value: unknown, label: string): number {
  if (
    !Number.isSafeInteger(value) ||
    Number(value) < 1 ||
    Number(value) > 999_999
  ) {
    throw new Error(
      `Prompt resource ${label} must be a supported positive version`,
    );
  }
  return Number(value);
}

function assertStringArray(value: unknown, label: string): string[] {
  if (
    !Array.isArray(value) ||
    value.some((entry) => typeof entry !== "string")
  ) {
    throw new Error(`Prompt resource ${label} must be a string array`);
  }
  return value;
}

function validateVariable(value: unknown, index: number): Variable {
  if (!isRecord(value)) {
    throw new Error(`Prompt resource variable ${index} must be an object`);
  }
  if (typeof value.name !== "string" || value.name.trim().length === 0) {
    throw new Error(`Prompt resource variable name ${index} is invalid`);
  }
  if (typeof value.type !== "string" || !VARIABLE_TYPES.has(value.type)) {
    throw new Error(`Prompt resource variable type ${index} is invalid`);
  }
  if (typeof value.required !== "boolean") {
    throw new Error(`Prompt resource variable required ${index} is invalid`);
  }
  assertOptionalString(value.label, `variable label ${index}`);
  assertOptionalString(value.defaultValue, `variable defaultValue ${index}`);
  if (value.options !== undefined) {
    assertStringArray(value.options, `variable options ${index}`);
  }
  return value as unknown as Variable;
}

function validateVariables(value: unknown): Variable[] {
  if (!Array.isArray(value)) {
    throw new Error("Prompt resource variables must be an array");
  }
  return value.map(validateVariable);
}

function validateLogicalMediaReference(value: string, label: string): void {
  const segments = value.split("/");
  if (
    value.length === 0 ||
    /[\u0000-\u001f\u007f\\]/u.test(value) ||
    value.startsWith("/") ||
    /^[a-zA-Z]:/u.test(value) ||
    segments.includes(".") ||
    segments.includes("..") ||
    segments.includes("")
  ) {
    throw new Error(
      `Prompt resource ${label} contains an unsafe media reference`,
    );
  }
}

export function validatePromptMediaReferences(
  value: unknown,
  label: string,
): string[] {
  const references = assertStringArray(value, label);
  for (const reference of references) {
    validateLogicalMediaReference(reference, label);
  }
  return references;
}

function validatePromptOptionalFields(value: Record<string, unknown>): void {
  for (const field of [
    "ownerUserId",
    "description",
    "systemPrompt",
    "systemPromptEn",
    "userPromptEn",
    "source",
    "notes",
    "lastAiResponse",
  ]) {
    assertOptionalString(value[field], field);
  }
  if (
    value.visibility !== undefined &&
    !VISIBILITIES.has(String(value.visibility))
  ) {
    throw new Error("Prompt resource visibility is invalid");
  }
  if (
    value.promptType !== undefined &&
    !PROMPT_TYPES.has(String(value.promptType))
  ) {
    throw new Error("Prompt resource promptType is invalid");
  }
}

function validatePromptRelations(value: Record<string, unknown>): void {
  if (value.folderId !== undefined && value.folderId !== null) {
    assertId(value.folderId, "folderId");
  }
  if (value.parentId !== undefined && value.parentId !== null) {
    assertId(value.parentId, "parentId");
  }
  if (value.order !== undefined && !Number.isSafeInteger(value.order)) {
    throw new Error("Prompt resource order must be a safe integer");
  }
}

function validatePromptCounters(value: Record<string, unknown>): void {
  if (
    typeof value.isFavorite !== "boolean" ||
    typeof value.isPinned !== "boolean"
  ) {
    throw new Error(
      "Prompt resource favorite and pinned flags must be boolean",
    );
  }
  const version = assertPositiveVersion(value.version, "version");
  const currentVersion = assertPositiveVersion(
    value.currentVersion,
    "currentVersion",
  );
  if (version !== currentVersion) {
    throw new Error("Prompt resource version must equal currentVersion");
  }
  if (!Number.isSafeInteger(value.usageCount) || Number(value.usageCount) < 0) {
    throw new Error(
      "Prompt resource usageCount must be a non-negative integer",
    );
  }
}

function validatePrompt(value: unknown): Prompt {
  if (!isRecord(value))
    throw new Error("Prompt resource prompt must be an object");
  assertId(value.id, "id");
  assertString(value.title, "title");
  assertString(value.userPrompt, "userPrompt");
  validatePromptOptionalFields(value);
  validatePromptRelations(value);
  value.variables = validateVariables(value.variables);
  const tags = assertStringArray(value.tags, "tags");
  for (const tag of tags) normalizeTagLabel(tag);
  value.tags = tags;
  value.images = validatePromptMediaReferences(value.images ?? [], "images");
  value.videos = validatePromptMediaReferences(value.videos ?? [], "videos");
  validatePromptCounters(value);
  assertCanonicalTimestamp(value.createdAt, "createdAt");
  assertCanonicalTimestamp(value.updatedAt, "updatedAt");
  return value as unknown as Prompt;
}

function validateVersion(value: unknown): PromptVersion {
  if (!isRecord(value))
    throw new Error("Prompt version resource must be an object");
  assertId(value.id, "version id");
  assertId(value.promptId, "version promptId");
  value.version = assertPositiveVersion(value.version, "version number");
  assertOptionalString(value.systemPrompt, "version systemPrompt");
  assertOptionalString(value.systemPromptEn, "version systemPromptEn");
  assertString(value.userPrompt, "version userPrompt");
  assertOptionalString(value.userPromptEn, "version userPromptEn");
  value.variables = validateVariables(value.variables);
  assertOptionalString(value.note, "version note");
  assertOptionalString(value.aiResponse, "version aiResponse");
  assertCanonicalTimestamp(value.createdAt, "version createdAt");
  return value as unknown as PromptVersion;
}

function normalizeTagLabel(label: string): string {
  const normalized = label.trim().normalize("NFC");
  if (!normalized || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw new Error("Prompt resource tag label is invalid");
  }
  return normalized;
}

export function deriveCanonicalTagId(label: string): string {
  const normalized = normalizeTagLabel(label);
  return crypto
    .createHash("sha256")
    .update(`prompthub-tag-v1\0${normalized}`, "utf8")
    .digest("hex");
}

function createTagReferences(tags: readonly string[]): CanonicalTagReference[] {
  const references = new Map<string, CanonicalTagReference>();
  for (const rawLabel of tags) {
    const label = normalizeTagLabel(rawLabel);
    const id = deriveCanonicalTagId(label);
    references.set(id, { id, label });
  }
  return [...references.values()].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
}

function versionPath(version: number): string {
  return `versions/${String(version).padStart(6, "0")}.json`;
}

function validateVersionSet(prompt: Prompt, versions: PromptVersion[]): void {
  const ids = new Set<string>();
  const numbers = new Set<number>();
  for (const version of versions) {
    if (version.promptId !== prompt.id) {
      throw new Error("Prompt version does not belong to the owning Prompt");
    }
    if (ids.has(version.id) || numbers.has(version.version)) {
      throw new Error("Prompt resource contains a duplicate version");
    }
    ids.add(version.id);
    numbers.add(version.version);
  }
  if (!numbers.has(prompt.currentVersion)) {
    throw new Error("Prompt resource current version is missing");
  }
  if (Math.max(...numbers) !== prompt.currentVersion) {
    throw new Error(
      "Prompt resource contains a version newer than currentVersion",
    );
  }
}

const MEDIA_KIND_IMAGE = "image" as const;
const MEDIA_KIND_VIDEO = "video" as const;
const MEDIA_KEY_SEPARATOR = "\0";

/**
 * 校验并规范化单条 Prompt 中声明为磁盘确认缺失（`ENOENT`）的媒体引用清单。
 * 要求缺失清单中的每项引用均属于该 Prompt 自身声明的 `images`/`videos` 且不重复；
 * 若列表为空则返回 `undefined`，保证无缺失媒体的文档与历史格式逐字节兼容。
 *
 * @param prompt - 所属 Prompt 对象
 * @param value - 原始缺失媒体引用结构
 * @returns 校验且规范化排序后的缺失引用结构，或无缺失时返回 `undefined`
 * @throws {Error} 缺失清单结构非法、重复或引用不属于该 Prompt 时抛出
 */
function validateMissingMediaReferences(
  prompt: Prompt,
  value: unknown,
): PromptMediaReferences | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    throw new Error("Prompt resource missingMediaReferences must be an object");
  }

  const images = validatePromptMediaReferences(
    value.images ?? [],
    "missingMediaReferences.images",
  );
  const videos = validatePromptMediaReferences(
    value.videos ?? [],
    "missingMediaReferences.videos",
  );

  if (images.length === 0 && videos.length === 0) {
    return undefined;
  }

  const promptImages = new Set(prompt.images ?? []);
  const promptVideos = new Set(prompt.videos ?? []);
  const seenImages = new Set<string>();
  const seenVideos = new Set<string>();

  for (const reference of images) {
    if (!promptImages.has(reference) || seenImages.has(reference)) {
      throw new Error(
        "Prompt resource missing media references do not match the Prompt",
      );
    }

    seenImages.add(reference);
  }

  for (const reference of videos) {
    if (!promptVideos.has(reference) || seenVideos.has(reference)) {
      throw new Error(
        "Prompt resource missing media references do not match the Prompt",
      );
    }

    seenVideos.add(reference);
  }

  return {
    images: [...seenImages].sort((left, right) => left.localeCompare(right)),
    videos: [...seenVideos].sort((left, right) => left.localeCompare(right)),
  };
}

/**
 * 构建单条 Prompt 及其全部版本的规范化 canonical 资源文档。
 * 当调用方传入 `mediaObjects` 和/或 `missingMediaReferences` 时，严格校验两者互斥且并集精确覆盖全部媒体引用。
 *
 * @param promptInput - Prompt 记录
 * @param versionInputs - 全部历史版本列表
 * @param mediaObjects - 已写入内容寻址仓库的媒体对象清单
 * @param missingMediaReferences - 确认磁盘缺失（`ENOENT`）的媒体引用清单
 * @returns 校验通过的 Prompt 与版本文档集合
 * @throws {Error} 字段非法、版本链断裂或媒体清单不完整时抛出
 */
export function createPromptResourceDocuments(
  promptInput: Prompt,
  versionInputs: readonly PromptVersion[],
  mediaObjects: readonly PromptMediaObjectReference[] = [],
  missingMediaReferences?: PromptMediaReferences,
): PromptResourceDocuments {
  const prompt = validatePrompt(structuredClone(promptInput));
  const versions = versionInputs.map((version) =>
    validateVersion(structuredClone(version)),
  );
  validateVersionSet(prompt, versions);
  const validatedMissingMedia = validateMissingMediaReferences(
    prompt,
    missingMediaReferences,
  );
  const promptDocument: PromptResourceDocument = {
    kind: PROMPT_RESOURCE_KIND,
    schemaVersion: PROMPT_RESOURCE_SCHEMA_VERSION,
    prompt,
    tagReferences: createTagReferences(prompt.tags),
    mediaReferences: {
      images: [...prompt.images!],
      videos: [...prompt.videos!],
    },
  };

  if (mediaObjects.length > 0) {
    promptDocument.mediaObjects = validateMediaObjects(
      prompt,
      mediaObjects,
      validatedMissingMedia,
    );
  } else if (validatedMissingMedia !== undefined) {
    assertMissingMediaCoversAllReferences(prompt, validatedMissingMedia);
  }

  if (validatedMissingMedia !== undefined) {
    promptDocument.missingMediaReferences = validatedMissingMedia;
  }

  const versionDocuments = versions
    .sort((left, right) => left.version - right.version)
    .map((version) => ({
      path: versionPath(version.version),
      document: {
        kind: PROMPT_VERSION_RESOURCE_KIND,
        schemaVersion: PROMPT_RESOURCE_SCHEMA_VERSION,
        version,
      } as PromptVersionResourceDocument,
    }));
  return {
    promptDocument,
    versionDocuments,
  };
}

/**
 * 构建缺失媒体引用键集合（`${kind}\0${reference}`），供完整性校验复用。
 *
 * @param missingMediaReferences - 已校验的缺失媒体清单
 * @returns 缺失键集合
 * @throws {never} 本函数不主动抛出异常
 */
function buildMissingMediaKeySet(
  missingMediaReferences?: PromptMediaReferences,
): Set<string> {
  const missingKeys = new Set<string>();
  if (missingMediaReferences === undefined) {
    return missingKeys;
  }

  for (const reference of missingMediaReferences.images) {
    missingKeys.add(`${MEDIA_KIND_IMAGE}${MEDIA_KEY_SEPARATOR}${reference}`);
  }

  for (const reference of missingMediaReferences.videos) {
    missingKeys.add(`${MEDIA_KIND_VIDEO}${MEDIA_KEY_SEPARATOR}${reference}`);
  }

  return missingKeys;
}

/**
 * 当 `mediaObjects` 省略但存在 `missingMediaReferences` 时，校验全部媒体引用均已登记为确认缺失，防止隐性遗漏。
 *
 * @param prompt - 所属 Prompt
 * @param missingMediaReferences - 已校验的缺失媒体清单
 * @throws {Error} 存在未登记为缺失且未写入对象的媒体引用时抛出
 */
function assertMissingMediaCoversAllReferences(
  prompt: Prompt,
  missingMediaReferences: PromptMediaReferences,
): void {
  const expected = new Set([
    ...prompt.images!.map(
      (reference) => `${MEDIA_KIND_IMAGE}${MEDIA_KEY_SEPARATOR}${reference}`,
    ),
    ...prompt.videos!.map(
      (reference) => `${MEDIA_KIND_VIDEO}${MEDIA_KEY_SEPARATOR}${reference}`,
    ),
  ]);
  const missingKeys = buildMissingMediaKeySet(missingMediaReferences);
  if (missingKeys.size !== expected.size) {
    throw new Error("Prompt resource media objects are incomplete");
  }
}

/**
 * 校验 `mediaObjects` 与可选 `missingMediaReferences` 互斥且并集精确覆盖 Prompt 声明的全部本地媒体引用。
 *
 * @param prompt - 所属 Prompt
 * @param value - 原始 `mediaObjects` 数组
 * @param missingMediaReferences - 可选已校验的缺失媒体清单
 * @returns 按类型与引用名规范排序后的媒体对象数组
 * @throws {Error} 结构非法、哈希非法、重复、冲突或遗漏任意引用时抛出
 */
function validateMediaObjects(
  prompt: Prompt,
  value: unknown,
  missingMediaReferences?: PromptMediaReferences,
): PromptMediaObjectReference[] {
  if (!Array.isArray(value)) {
    throw new Error("Prompt resource mediaObjects must be an array");
  }
  const expected = new Set([
    ...prompt.images!.map(
      (reference) => `${MEDIA_KIND_IMAGE}${MEDIA_KEY_SEPARATOR}${reference}`,
    ),
    ...prompt.videos!.map(
      (reference) => `${MEDIA_KIND_VIDEO}${MEDIA_KEY_SEPARATOR}${reference}`,
    ),
  ]);
  const missingKeys = buildMissingMediaKeySet(missingMediaReferences);
  const seen = new Set<string>();
  const objects = value.map((entry) => {
    if (
      !isRecord(entry) ||
      (entry.kind !== MEDIA_KIND_IMAGE && entry.kind !== MEDIA_KIND_VIDEO)
    ) {
      throw new Error("Prompt resource media object is invalid");
    }
    assertString(entry.reference, "media object reference");
    validateLogicalMediaReference(entry.reference, "media object reference");
    const key = `${entry.kind}${MEDIA_KEY_SEPARATOR}${entry.reference}`;
    if (!expected.has(key) || seen.has(key) || missingKeys.has(key)) {
      throw new Error(
        "Prompt resource media object does not match media references",
      );
    }
    if (
      typeof entry.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(entry.sha256) ||
      !Number.isSafeInteger(entry.byteSize) ||
      Number(entry.byteSize) < 0
    ) {
      throw new Error("Prompt resource media object identity is invalid");
    }
    seen.add(key);
    return entry as unknown as PromptMediaObjectReference;
  });
  if (seen.size + missingKeys.size !== expected.size) {
    throw new Error("Prompt resource media objects are incomplete");
  }
  return objects.sort(
    (left, right) =>
      left.kind.localeCompare(right.kind) ||
      left.reference.localeCompare(right.reference),
  );
}

function parseJsonRecord(text: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Prompt resource ${label} contains invalid JSON`, {
      cause: error,
    });
  }
  if (!isRecord(parsed)) {
    throw new Error(`Prompt resource ${label} must be an object`);
  }
  return parsed;
}

function assertDocumentHeader(
  document: Record<string, unknown>,
  kind: string,
  label: string,
): void {
  if (document.kind !== kind) {
    throw new Error(`Prompt resource ${label} kind is unsupported`);
  }
  if (document.schemaVersion !== PROMPT_RESOURCE_SCHEMA_VERSION) {
    throw new Error(`Prompt resource ${label} schema version is unsupported`);
  }
}

function validatePromptDocument(
  value: Record<string, unknown>,
): PromptResourceDocument {
  assertDocumentHeader(value, PROMPT_RESOURCE_KIND, "prompt document");
  const prompt = validatePrompt(value.prompt);
  const expectedTags = createTagReferences(prompt.tags);
  if (JSON.stringify(value.tagReferences) !== JSON.stringify(expectedTags)) {
    throw new Error("Prompt resource tag references do not match the Prompt");
  }
  const expectedMedia = {
    images: [...prompt.images!],
    videos: [...prompt.videos!],
  };
  if (JSON.stringify(value.mediaReferences) !== JSON.stringify(expectedMedia)) {
    throw new Error("Prompt resource media references do not match the Prompt");
  }
  const validatedMissingMedia = validateMissingMediaReferences(
    prompt,
    value.missingMediaReferences,
  );
  let mediaObjects: PromptMediaObjectReference[] | undefined;
  if (value.mediaObjects !== undefined) {
    mediaObjects = validateMediaObjects(
      prompt,
      value.mediaObjects,
      validatedMissingMedia,
    );
  } else if (validatedMissingMedia !== undefined) {
    assertMissingMediaCoversAllReferences(prompt, validatedMissingMedia);
  }

  const document: PromptResourceDocument = {
    ...value,
    kind: PROMPT_RESOURCE_KIND,
    schemaVersion: PROMPT_RESOURCE_SCHEMA_VERSION,
    prompt,
    tagReferences: expectedTags,
    mediaReferences: expectedMedia,
  };
  if (mediaObjects !== undefined) {
    document.mediaObjects = mediaObjects;
  } else {
    delete document.mediaObjects;
  }

  if (validatedMissingMedia !== undefined) {
    document.missingMediaReferences = validatedMissingMedia;
  } else {
    delete document.missingMediaReferences;
  }

  return document;
}

function parseVersionDocument(
  entry: SerializedPromptVersionDocument,
): PromptVersionDocumentEntry {
  const raw = parseJsonRecord(entry.text, entry.path);
  assertDocumentHeader(raw, PROMPT_VERSION_RESOURCE_KIND, entry.path);
  const version = validateVersion(raw.version);
  if (entry.path !== versionPath(version.version)) {
    throw new Error(
      `Prompt resource version path does not match version ${version.version}`,
    );
  }
  return {
    path: entry.path,
    document: {
      ...raw,
      kind: PROMPT_VERSION_RESOURCE_KIND,
      schemaVersion: 1,
      version,
    } as PromptVersionResourceDocument,
  };
}

export function parsePromptResourceDocuments(
  promptText: string,
  versionFiles: readonly SerializedPromptVersionDocument[],
): ParsedPromptResourceDocuments {
  const promptDocument = validatePromptDocument(
    parseJsonRecord(promptText, "prompt document"),
  );
  const versionDocuments = versionFiles
    .map(parseVersionDocument)
    .sort(
      (left, right) =>
        left.document.version.version - right.document.version.version,
    );
  const versions = versionDocuments.map((entry) => entry.document.version);
  validateVersionSet(promptDocument.prompt, versions);
  return {
    promptDocument,
    versionDocuments,
    prompt: promptDocument.prompt,
    versions,
  };
}
