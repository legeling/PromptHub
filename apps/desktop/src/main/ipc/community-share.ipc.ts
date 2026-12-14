import { ipcMain } from "electron";

import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  CommunityPackageShareKind,
  CommunityPackageSourceMode,
  CommunityShareKind,
  CommunityShareLicense,
  CommunityShareSort,
  CommunityShareVisibility,
  ImportCommunityShareMode,
  ImportCommunityShareRequest,
  InstallCommunityPackageRequest,
  LikeCommunityShareRequest,
  ListCommunitySharesRequest,
  PrepareCommunityShareRequest,
  PublishCommunityPackageShareRequest,
  PublishCommunityShareRequest,
  ReportCommunityShareRequest,
  UpdateCommunityPackageShareRequest,
  UpdateCommunityShareRequest,
} from "@prompthub/shared/types";
import {
  isCommunityPackageShareKind,
  isCommunityShareCatalogKind,
  isCommunityShareKind,
  isValidCommunityShareId,
} from "@prompthub/shared/utils/community-share-deep-link";
import { isValidCommunityShareLicense } from "@prompthub/shared/utils/community-share-sanitizer";
import type { PromptDB } from "../database/prompt";
import type { SkillDB } from "../database/skill";
import {
  createCommunityShareDesktopService,
  type CommunityShareDesktopService,
} from "../services/community-share-service";

const VALID_VISIBILITIES = new Set<string>(["public", "unlisted"]);
const VALID_PACKAGE_SOURCE_MODES = new Set<string>(["github", "zip"]);
const VALID_IMPORT_MODES = new Set<string>(["create", "update", "save-as-new"]);
const VALID_SORTS = new Set<string>(["top", "hot", "liked", "new"]);
const MAX_REPORT_REASON_LENGTH = 200;
const MAX_REPORT_DETAILS_LENGTH = 1000;

/**
 * 断言入参为非空字符串。
 *
 * @param value - 原始入参
 * @param field - 字段名
 * @returns 去除首尾空白的非空字符串
 * @throws {Error} 当值非字符串或为空白时抛出错误
 */
function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * 断言入参为普通对象记录。
 *
 * @param value - 原始入参
 * @param label - 接口名称
 * @returns 键值记录对象
 * @throws {Error} 当入参不是非空对象时抛出错误
 */
function assertRecordObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * 校验可选字符串数组。
 *
 * @param value - 原始字段
 * @param field - 字段名
 * @returns 规范化字符串数组或 `undefined`
 * @throws {Error} 当非数组或元素非字符串时抛出错误
 */
function parseOptionalStringArray(
  value: unknown,
  field: string,
): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be an array of strings`);
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new Error(`${field} must contain only strings`);
    }
    result.push(item);
  }
  return result;
}

/**
 * 校验可选键值映射（用于导入 MCP 的 env/headers 输入值）。
 *
 * @param value - 原始字段
 * @param field - 字段名
 * @returns 字符串键值映射或 `undefined`
 * @throws {Error} 当非对象或值非字符串时抛出错误
 */
function parseOptionalStringMap(
  value: unknown,
  field: string,
): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const record = assertRecordObject(value, field);
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== "string") {
      throw new Error(`${field}.${key} must be a string`);
    }
    result[key] = entry;
  }
  return result;
}

/**
 * 校验 `prepareShare` 入参。
 *
 * @param raw - 原始 IPC 入参
 * @returns 强类型 `PrepareCommunityShareRequest`
 * @throws {Error} 当必填或可选字段非法时抛出错误
 */
function parsePrepareRequest(raw: unknown): PrepareCommunityShareRequest {
  const input = assertRecordObject(raw, "prepareShare request");
  if (!isCommunityShareKind(input.kind)) {
    throw new Error(`Invalid community share kind: ${String(input.kind)}`);
  }
  const assetId = assertNonEmptyString(input.assetId, "assetId");
  const request: PrepareCommunityShareRequest = {
    kind: input.kind,
    assetId,
  };
  if (input.title !== undefined) {
    if (typeof input.title !== "string") {
      throw new Error("title must be a string");
    }
    request.title = input.title;
  }
  if (input.description !== undefined) {
    if (typeof input.description !== "string") {
      throw new Error("description must be a string");
    }
    request.description = input.description;
  }
  if (input.author !== undefined) {
    if (typeof input.author !== "string") {
      throw new Error("author must be a string");
    }
    request.author = input.author;
  }
  if (input.license !== undefined) {
    if (!isValidCommunityShareLicense(input.license)) {
      throw new Error(`Invalid license: ${String(input.license)}`);
    }
    request.license = input.license;
  }
  if (input.visibility !== undefined) {
    if (
      typeof input.visibility !== "string" ||
      !VALID_VISIBILITIES.has(input.visibility)
    ) {
      throw new Error(`Invalid visibility: ${String(input.visibility)}`);
    }
    request.visibility = input.visibility as CommunityShareVisibility;
  }
  request.tags = parseOptionalStringArray(input.tags, "tags");
  if (input.includeMedia !== undefined) {
    if (typeof input.includeMedia !== "boolean") {
      throw new Error("includeMedia must be a boolean");
    }
    request.includeMedia = input.includeMedia;
  }
  return request;
}

/**
 * 校验 `publishShare` 入参。
 *
 * @param raw - 原始 IPC 入参
 * @returns 强类型 `PublishCommunityShareRequest`
 * @throws {Error} 当必填协议或可见性缺失时抛出错误
 */
function parsePublishRequest(raw: unknown): PublishCommunityShareRequest {
  const base = parsePrepareRequest(raw);
  if (base.license === undefined) {
    throw new Error("publishShare requires license");
  }
  if (base.visibility === undefined) {
    throw new Error("publishShare requires visibility");
  }
  return {
    ...base,
    license: base.license as CommunityShareLicense,
    visibility: base.visibility as CommunityShareVisibility,
  };
}

/**
 * 校验 `updateShare` 入参。
 *
 * @param raw - 原始 IPC 入参
 * @returns 强类型 `UpdateCommunityShareRequest`
 * @throws {Error} 当 `shareId` 或可选字段非法时抛出错误
 */
function parseUpdateRequest(raw: unknown): UpdateCommunityShareRequest {
  const input = assertRecordObject(raw, "updateShare request");
  const shareId = assertNonEmptyString(input.shareId, "shareId");
  if (!isValidCommunityShareId(shareId)) {
    throw new Error(`Invalid shareId: ${shareId}`);
  }
  const request: UpdateCommunityShareRequest = { shareId };
  if (input.title !== undefined) {
    if (typeof input.title !== "string") {
      throw new Error("title must be a string");
    }
    request.title = input.title;
  }
  if (input.description !== undefined) {
    if (typeof input.description !== "string") {
      throw new Error("description must be a string");
    }
    request.description = input.description;
  }
  if (input.author !== undefined) {
    if (typeof input.author !== "string") {
      throw new Error("author must be a string");
    }
    request.author = input.author;
  }
  if (input.license !== undefined) {
    if (!isValidCommunityShareLicense(input.license)) {
      throw new Error(`Invalid license: ${String(input.license)}`);
    }
    request.license = input.license;
  }
  if (input.visibility !== undefined) {
    if (
      typeof input.visibility !== "string" ||
      !VALID_VISIBILITIES.has(input.visibility)
    ) {
      throw new Error(`Invalid visibility: ${String(input.visibility)}`);
    }
    request.visibility = input.visibility as CommunityShareVisibility;
  }
  request.tags = parseOptionalStringArray(input.tags, "tags");
  if (input.includeMedia !== undefined) {
    if (typeof input.includeMedia !== "boolean") {
      throw new Error("includeMedia must be a boolean");
    }
    request.includeMedia = input.includeMedia;
  }
  return request;
}

/**
 * 校验轨道 A 包级分享入参（`skill` 或 `plugin`）。
 *
 * @param raw - 原始 IPC 入参
 * @returns `{ kind, assetId }`
 * @throws {Error} 当 `kind` 或 `assetId` 非法时抛出错误
 */
function parsePackageShareRequest(raw: unknown): {
  kind: CommunityPackageShareKind;
  assetId: string;
} {
  const input = assertRecordObject(raw, "package share request");
  if (!isCommunityPackageShareKind(input.kind)) {
    throw new Error(`Invalid package share kind: ${String(input.kind)}`);
  }
  return {
    kind: input.kind,
    assetId: assertNonEmptyString(input.assetId, "assetId"),
  };
}

function parsePublishPackageRequest(
  raw: unknown,
): PublishCommunityPackageShareRequest {
  const input = assertRecordObject(raw, "publishPackageShare request");
  if (!isCommunityPackageShareKind(input.kind)) {
    throw new Error(`Invalid package share kind: ${String(input.kind)}`);
  }
  const assetId = assertNonEmptyString(input.assetId, "assetId");
  if (!isValidCommunityShareLicense(input.license)) {
    throw new Error(`Invalid license: ${String(input.license)}`);
  }
  if (
    typeof input.visibility !== "string" ||
    !VALID_VISIBILITIES.has(input.visibility)
  ) {
    throw new Error(`Invalid visibility: ${String(input.visibility)}`);
  }
  const request: PublishCommunityPackageShareRequest = {
    kind: input.kind,
    assetId,
    license: input.license,
    visibility: input.visibility as CommunityShareVisibility,
  };
  if (input.sourceMode !== undefined) {
    if (
      typeof input.sourceMode !== "string" ||
      !VALID_PACKAGE_SOURCE_MODES.has(input.sourceMode)
    ) {
      throw new Error(`Invalid package sourceMode: ${String(input.sourceMode)}`);
    }
    request.sourceMode = input.sourceMode as CommunityPackageSourceMode;
  }
  if (input.title !== undefined) {
    if (typeof input.title !== "string") throw new Error("title must be a string");
    request.title = input.title;
  }
  if (input.description !== undefined) {
    if (typeof input.description !== "string") {
      throw new Error("description must be a string");
    }
    request.description = input.description;
  }
  if (input.author !== undefined) {
    if (typeof input.author !== "string") throw new Error("author must be a string");
    request.author = input.author;
  }
  request.tags = parseOptionalStringArray(input.tags, "tags");
  return request;
}

function parseUpdatePackageRequest(
  raw: unknown,
): UpdateCommunityPackageShareRequest {
  const input = assertRecordObject(raw, "updatePackageShare request");
  const shareId = assertNonEmptyString(input.shareId, "shareId");
  if (!isValidCommunityShareId(shareId)) {
    throw new Error(`Invalid shareId: ${shareId}`);
  }
  const request: UpdateCommunityPackageShareRequest = { shareId };
  if (input.sourceMode !== undefined) {
    if (
      typeof input.sourceMode !== "string" ||
      !VALID_PACKAGE_SOURCE_MODES.has(input.sourceMode)
    ) {
      throw new Error(`Invalid package sourceMode: ${String(input.sourceMode)}`);
    }
    request.sourceMode = input.sourceMode as CommunityPackageSourceMode;
  }
  if (input.title !== undefined) {
    if (typeof input.title !== "string") throw new Error("title must be a string");
    request.title = input.title;
  }
  if (input.description !== undefined) {
    if (typeof input.description !== "string") {
      throw new Error("description must be a string");
    }
    request.description = input.description;
  }
  if (input.author !== undefined) {
    if (typeof input.author !== "string") throw new Error("author must be a string");
    request.author = input.author;
  }
  if (input.license !== undefined) {
    if (!isValidCommunityShareLicense(input.license)) {
      throw new Error(`Invalid license: ${String(input.license)}`);
    }
    request.license = input.license;
  }
  if (input.visibility !== undefined) {
    if (
      typeof input.visibility !== "string" ||
      !VALID_VISIBILITIES.has(input.visibility)
    ) {
      throw new Error(`Invalid visibility: ${String(input.visibility)}`);
    }
    request.visibility = input.visibility as CommunityShareVisibility;
  }
  request.tags = parseOptionalStringArray(input.tags, "tags");
  return request;
}

function parseInstallPackageRequest(
  raw: unknown,
): InstallCommunityPackageRequest {
  const input = assertRecordObject(raw, "installCommunityPackage request");
  if (!isCommunityPackageShareKind(input.kind)) {
    throw new Error(`Invalid package share kind: ${String(input.kind)}`);
  }
  const shareId = assertNonEmptyString(input.shareId, "shareId");
  if (!isValidCommunityShareId(shareId)) {
    throw new Error(`Invalid shareId: ${shareId}`);
  }
  if (typeof input.confirmedRisk !== "boolean") {
    throw new Error("confirmedRisk must be a boolean");
  }
  const request: InstallCommunityPackageRequest = {
    kind: input.kind,
    shareId,
    confirmedRisk: input.confirmedRisk,
  };
  if (input.mode !== undefined) {
    if (input.mode !== "create" && input.mode !== "update") {
      throw new Error(`Invalid install mode: ${String(input.mode)}`);
    }
    request.mode = input.mode;
  }
  if (input.targetAssetId !== undefined) {
    request.targetAssetId = assertNonEmptyString(
      input.targetAssetId,
      "targetAssetId",
    );
  }
  return request;
}

/**
 * 校验 `importShare` 入参。
 *
 * @param raw - 原始 IPC 入参
 * @returns 强类型 `ImportCommunityShareRequest`
 * @throws {Error} 当字段类型或枚举非法时抛出错误
 */
function parseImportRequest(raw: unknown): ImportCommunityShareRequest {
  const input = assertRecordObject(raw, "importShare request");
  if (!isCommunityShareKind(input.kind)) {
    throw new Error(`Invalid community share kind: ${String(input.kind)}`);
  }
  const shareId = assertNonEmptyString(input.shareId, "shareId");
  if (!isValidCommunityShareId(shareId)) {
    throw new Error(`Invalid shareId: ${shareId}`);
  }
  const request: ImportCommunityShareRequest = {
    kind: input.kind,
    shareId,
  };
  if (input.mode !== undefined) {
    if (typeof input.mode !== "string" || !VALID_IMPORT_MODES.has(input.mode)) {
      throw new Error(`Invalid import mode: ${String(input.mode)}`);
    }
    request.mode = input.mode as ImportCommunityShareMode;
  }
  if (input.targetAssetId !== undefined) {
    request.targetAssetId = assertNonEmptyString(
      input.targetAssetId,
      "targetAssetId",
    );
  }
  if (input.folderId !== undefined) {
    if (input.folderId === null) {
      request.folderId = null;
    } else if (typeof input.folderId === "string") {
      request.folderId = input.folderId;
    } else {
      throw new Error("folderId must be a string or null");
    }
  }
  if (input.ruleTargetId !== undefined) {
    request.ruleTargetId = assertNonEmptyString(
      input.ruleTargetId,
      "ruleTargetId",
    );
  }
  if (input.confirmRuleOverwrite !== undefined) {
    if (typeof input.confirmRuleOverwrite !== "boolean") {
      throw new Error("confirmRuleOverwrite must be a boolean");
    }
    request.confirmRuleOverwrite = input.confirmRuleOverwrite;
  }
  request.mcpEnvValues = parseOptionalStringMap(
    input.mcpEnvValues,
    "mcpEnvValues",
  );
  request.mcpHeaderValues = parseOptionalStringMap(
    input.mcpHeaderValues,
    "mcpHeaderValues",
  );
  return request;
}

/**
 * 校验 `listCommunityShares` 入参。
 *
 * @param raw - 原始 IPC 入参
 * @returns 强类型 `ListCommunitySharesRequest`
 * @throws {Error} 当 `kind`、排序、页码或分页大小非法时抛出错误
 */
function parseListRemoteRequest(raw: unknown): ListCommunitySharesRequest {
  const input = assertRecordObject(raw, "listCommunityShares request");
  if (!isCommunityShareCatalogKind(input.kind)) {
    throw new Error(`Invalid community share kind: ${String(input.kind)}`);
  }
  const request: ListCommunitySharesRequest = {
    kind: input.kind,
  };
  if (input.sort !== undefined) {
    if (typeof input.sort !== "string" || !VALID_SORTS.has(input.sort)) {
      throw new Error(`Invalid community share sort: ${String(input.sort)}`);
    }
    request.sort = input.sort as CommunityShareSort;
  }
  if (input.query !== undefined) {
    if (typeof input.query !== "string") {
      throw new Error("query must be a string");
    }
    request.query = input.query;
  }
  if (input.page !== undefined) {
    if (
      typeof input.page !== "number" ||
      !Number.isInteger(input.page) ||
      input.page < 1
    ) {
      throw new Error("page must be a positive integer");
    }
    request.page = input.page;
  }
  if (input.pageSize !== undefined) {
    if (
      typeof input.pageSize !== "number" ||
      !Number.isInteger(input.pageSize) ||
      input.pageSize < 1 ||
      input.pageSize > 50
    ) {
      throw new Error("pageSize must be an integer between 1 and 50");
    }
    request.pageSize = input.pageSize;
  }
  return request;
}

/**
 * 校验 `likeShare` 入参。
 *
 * @param raw - 原始 IPC 入参
 * @returns 强类型 `LikeCommunityShareRequest`
 * @throws {Error} 当 `kind`、`shareId` 或 `unlike` 非法时抛出错误
 */
function parseLikeRequest(raw: unknown): LikeCommunityShareRequest {
  const input = assertRecordObject(raw, "likeShare request");
  if (!isCommunityShareCatalogKind(input.kind)) {
    throw new Error(`Invalid community share kind: ${String(input.kind)}`);
  }
  const shareId = assertNonEmptyString(input.shareId, "shareId");
  if (!isValidCommunityShareId(shareId)) {
    throw new Error(`Invalid shareId: ${shareId}`);
  }
  const request: LikeCommunityShareRequest = {
    kind: input.kind,
    shareId,
  };
  if (input.unlike !== undefined) {
    if (typeof input.unlike !== "boolean") {
      throw new Error("unlike must be a boolean");
    }
    request.unlike = input.unlike;
  }
  return request;
}

/**
 * 校验 `reportShare` 入参。
 *
 * @param raw - 原始 IPC 入参
 * @returns 强类型 `ReportCommunityShareRequest`
 * @throws {Error} 当 `kind`、`shareId`、`reason` 或 `details` 非法时抛出错误
 */
function parseReportRequest(raw: unknown): ReportCommunityShareRequest {
  const input = assertRecordObject(raw, "reportShare request");
  if (!isCommunityShareCatalogKind(input.kind)) {
    throw new Error(`Invalid community share kind: ${String(input.kind)}`);
  }
  const shareId = assertNonEmptyString(input.shareId, "shareId");
  if (!isValidCommunityShareId(shareId)) {
    throw new Error(`Invalid shareId: ${shareId}`);
  }
  const reason = assertNonEmptyString(input.reason, "reason");
  if (reason.length > MAX_REPORT_REASON_LENGTH) {
    throw new Error(
      `reason must be at most ${MAX_REPORT_REASON_LENGTH} characters`,
    );
  }
  const request: ReportCommunityShareRequest = {
    kind: input.kind,
    shareId,
    reason,
  };
  if (input.details !== undefined) {
    if (typeof input.details !== "string") {
      throw new Error("details must be a string");
    }
    const trimmedDetails = input.details.trim();
    if (trimmedDetails.length > MAX_REPORT_DETAILS_LENGTH) {
      throw new Error(
        `details must be at most ${MAX_REPORT_DETAILS_LENGTH} characters`,
      );
    }
    if (trimmedDetails.length > 0) {
      request.details = trimmedDetails;
    }
  }
  return request;
}

/**
 * 注册社区分享双轨全部 9 个主进程 IPC 处理器。
 *
 * @param promptDB - Prompt 数据库实例
 * @param skillDB - Skill 数据库实例
 * @param serviceOverride - 可选注入服务（供单测使用）
 * @throws {Error} 当 IPC 处理器重复注册时透传 Electron 异常
 */
export function registerCommunityShareIPC(
  promptDB: PromptDB,
  skillDB: SkillDB,
  serviceOverride?: CommunityShareDesktopService,
): void {
  const service =
    serviceOverride ??
    createCommunityShareDesktopService({
      promptDB,
      skillDB,
    });

  ipcMain.handle(IPC_CHANNELS.COMMUNITY_SHARE_LIST_LOCAL_RECORDS, async () => {
    return service.listLocalRecords();
  });

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_PREPARE,
    async (_event, rawRequest: unknown) => {
      return service.prepareShare(parsePrepareRequest(rawRequest));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_PUBLISH,
    async (_event, rawRequest: unknown) => {
      return service.publishShare(parsePublishRequest(rawRequest));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_UPDATE,
    async (_event, rawRequest: unknown) => {
      return service.updateShare(parseUpdateRequest(rawRequest));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_PUBLISH_PACKAGE,
    async (_event, rawRequest: unknown) => {
      return service.publishPackageShare(
        parsePublishPackageRequest(rawRequest),
      );
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_UPDATE_PACKAGE,
    async (_event, rawRequest: unknown) => {
      return service.updatePackageShare(parseUpdatePackageRequest(rawRequest));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_UNPUBLISH,
    async (_event, rawShareId: unknown) => {
      const shareId = assertNonEmptyString(rawShareId, "shareId");
      if (!isValidCommunityShareId(shareId)) {
        throw new Error(`Invalid shareId: ${shareId}`);
      }
      await service.unpublishShare(shareId);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_INSPECT_PACKAGE,
    async (_event, rawRequest: unknown) => {
      return service.inspectPackageForShare(parsePackageShareRequest(rawRequest));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_EXPORT_SUBMISSION_BUNDLE,
    async (_event, rawRequest: unknown) => {
      return service.exportSubmissionBundle(parsePackageShareRequest(rawRequest));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_FETCH_PREVIEW,
    async (_event, rawKind: unknown, rawShareId: unknown) => {
      if (!isCommunityShareKind(rawKind)) {
        throw new Error(`Invalid community share kind: ${String(rawKind)}`);
      }
      const shareId = assertNonEmptyString(rawShareId, "shareId");
      if (!isValidCommunityShareId(shareId)) {
        throw new Error(`Invalid shareId: ${shareId}`);
      }
      return service.fetchSharePreview(rawKind as CommunityShareKind, shareId);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_FETCH_PACKAGE_DETAIL,
    async (_event, rawKind: unknown, rawShareId: unknown) => {
      if (!isCommunityPackageShareKind(rawKind)) {
        throw new Error(`Invalid package share kind: ${String(rawKind)}`);
      }
      const shareId = assertNonEmptyString(rawShareId, "shareId");
      if (!isValidCommunityShareId(shareId)) {
        throw new Error(`Invalid shareId: ${shareId}`);
      }
      return service.fetchPackageShareDetail(rawKind, shareId);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_IMPORT,
    async (_event, rawRequest: unknown) => {
      return service.importShare(parseImportRequest(rawRequest));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_INSTALL_PACKAGE,
    async (_event, rawRequest: unknown) => {
      return service.installCommunityPackage(
        parseInstallPackageRequest(rawRequest),
      );
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_LIST_REMOTE,
    async (_event, rawRequest: unknown) => {
      return service.listCommunityShares(parseListRemoteRequest(rawRequest));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_LIKE,
    async (_event, rawRequest: unknown) => {
      return service.likeShare(parseLikeRequest(rawRequest));
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.COMMUNITY_SHARE_REPORT,
    async (_event, rawRequest: unknown) => {
      return service.reportShare(parseReportRequest(rawRequest));
    },
  );
}
