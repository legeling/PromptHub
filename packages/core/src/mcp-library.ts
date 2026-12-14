import { normalizeStoredMcpDraft } from "@prompthub/shared/utils/mcp-stored-draft";
import fs from "fs";
import { McpVersionHistoryService } from "./mcp-version-history";
import type {
  McpVersionPage,
  McpVersionDetail,
  McpVersionComparison,
  McpVersionListOptions,
} from "@prompthub/shared/types/mcp";
import path from "path";

import {
  BUILTIN_MCP_MARKET_SOURCES,
  BUILTIN_MCP_MARKET_TEMPLATES,
} from "@prompthub/shared/constants/mcp-market";
import { type McpServerConfig } from "@prompthub/shared/types/mcp";
import { MCP_REDACTED_VALUE } from "@prompthub/shared/utils/mcp-config";
import {
  type McpEnvImportResult,
  type McpCreateFromSourceRequest,
  type McpCreateFromSourceResult,
  type McpHandshakeProbeResult,
  type McpHealthCheckResult,
  type McpApplyResult,
  type McpApplyTarget,
  type McpImportResult,
  type McpInstallResolvedRequest,
  type McpInstallResolvedResult,
  type McpLibraryFile,
  type McpMarketTemplate,
  type McpMarketSource,
  type McpMarketUpdateCheck,
  type McpMarketUpdateResult,
  type McpRemoveResult,
  type McpRemoveTargetNames,
  type McpServerDraft,
  type McpSetPausedOptions,
  type McpSetPausedResult,
  type McpTargetBinding,
  type McpTargetEntryDigest,
  type McpTargetKind,
  type McpTargetSyncApplyResult,
  type McpTargetSyncCheck,
  type McpTargetSyncOptions,
  type McpTargetSyncStatus,
  type McpTargetStatusEntry,
} from "@prompthub/shared/types/mcp";
import {
  assertValidMcpJsonTargetConfig,
  computeMcpTargetEntryDigest,
  getMcpJsonServerEntries,
  installMcpTemplate,
  McpConfigError,
  normalizeMcpServerDraft,
  parseCodexMcpTomlSection,
  parseMcpJsonConfigContent,
  redactMcpServerConfig,
} from "@prompthub/shared/utils/mcp-config";
import {
  assertValidTomlMcpConfig,
  buildTargetMcpPreview,
  getTargetMcpEntryObject,
  hasTargetMcpServerKey,
  isTomlMcpTarget,
  listTargetMcpServerNames,
  mergeTargetMcpContent,
  readYamlTargetMcpEntryObject,
  redactTargetMcpContent,
  removeTargetMcpServers,
} from "./mcp-target-format";

import { getConfigDir, getDataDir, getUserDataPath } from "./runtime-paths";
import {
  readMcpSqliteLibrary,
  writeMcpSqliteLibrary,
  hydrateMcpStoredServer,
  mcpRecords,
  appendMcpVersion,
  commitMcpHistory,
  type McpStorageOptions,
} from "./mcp-storage";
import { initializeMcpStorage } from "./mcp-storage-migration";
import { getDatabase, McpDB } from "@prompthub/db";
import { assertStorageMaintenanceAvailable } from "./storage-maintenance-intent";
import { inferMcpSource } from "./mcp-source";
import { buildMcpEnvImportResult } from "./mcp-env-import";
import {
  applyMcpMarketTemplate,
  prepareMcpMarketTemplateUpdate,
  reconcileMcpMarketTemplate,
} from "./mcp-market-reconciliation";
import {
  getMcpTargetPresets,
  type McpTargetPreset,
} from "./mcp-target-presets";
import {
  canRewriteTomlManagedSibling,
  collectManagedServerIdsForTargetFile,
  getMcpTargetSyncReason,
  pruneServersFromSharedTargetBindings,
  shouldSkipDisabledMcpPlatform,
  syncSiblingBindingEntryDigests,
} from "./mcp-target-sync-policy";
import {
  assertMcpTargetPathNotSymlink,
  commitMcpTargetProjection,
  readMcpTargetFileStrictUtf8,
} from "./mcp-target-projection";
import { isPiDesktopMcpTarget, readPiDesktopMcpEntryObjectFromDir } from "./mcp-pi-desktop-dir";
import { runPiDesktopLibraryApply, runPiDesktopLibraryRemove, runPiDesktopLibraryRemoveNames } from "./mcp-pi-desktop-ops";
import { createMcpHealthResult } from "./mcp-health";
import {
  probeMcpHandshake,
  type ProbeMcpHandshakeOptions,
} from "./mcp-handshake";
import {
  consumeEncryptedPausedTargetExtras,
  type DiskMcpEntryInspection,
  executeInstallResolvedMcp,
  executeSetServerPaused,
  hasPendingEncryptedPausedTargetExtras,
  loadEncryptedPausedTargetExtras,
  persistEncryptedPausedTargetExtras,
} from "./mcp-pause";
import {
  mergeMcpImportedServers,
  parseTomlInlineTable,
  parseTomlString,
  parseTomlStringArray,
  readImportServersFromContent,
  readMcpImportServers,
  readMcpTargetImportDraft,
  readMcpTargetServers,
} from "./mcp-import";

export { getMcpTargetPresets } from "./mcp-target-presets";
export type { McpTargetPreset } from "./mcp-target-presets";
export { readMcpLibraryRecoverySource } from "./mcp-library-persistence";

const MCP_LIBRARY_DIR_NAME = "mcp";
const MCP_LIBRARY_FILE_NAME = "library.json";
const LEGACY_MCP_LIBRARY_FILE_NAME = "mcp-library.json";
const INVALID_TARGET_CONFIG_ERROR_CODE = "INVALID_TARGET_CONFIG";

/**
 * 校验外部目标 MCP 配置文件路径及全部已存在祖先目录均无符号链接，
 * 并在命中软链时统一抛出 `CoreMcpError("INVALID_TARGET_CONFIG", ...)`。
 *
 * @param filePath - 目标配置文件路径
 * @returns 无返回值
 * @throws {CoreMcpError} 目标路径或祖先目录为符号链接时抛出 `INVALID_TARGET_CONFIG`
 */
function assertTargetConfigPathSafe(filePath: string): void {
  try {
    assertMcpTargetPathNotSymlink(filePath);
  } catch (error: unknown) {
    if (error instanceof McpConfigError) {
      throw new CoreMcpError(INVALID_TARGET_CONFIG_ERROR_CODE, error.message);
    }
    throw error;
  }
}

/**
 * 严格按 UTF-8 解码读取外部目标 MCP 配置文件，防止非法字节被静默替换为替换字符后写回破坏原文件。
 *
 * @param filePath - 目标配置文件绝对路径
 * @returns 合法 UTF-8 文本内容
 * @throws {CoreMcpError} 当文件含非法 UTF-8 字节时抛出 `INVALID_TARGET_CONFIG`
 */
function readTargetConfigStrictUtf8(filePath: string): string {
  try {
    return readMcpTargetFileStrictUtf8(filePath);
  } catch (error: unknown) {
    if (error instanceof McpConfigError) {
      throw new CoreMcpError(INVALID_TARGET_CONFIG_ERROR_CODE, error.message);
    }

    throw error;
  }
}

export class CoreMcpError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CoreMcpError";
    this.code = code;
  }
}

export function getMcpLibraryFilePath(): string {
  return path.join(getDataDir(), MCP_LIBRARY_DIR_NAME, MCP_LIBRARY_FILE_NAME);
}

export function getLegacyMcpLibraryFilePath(): string {
  return path.join(getConfigDir(), LEGACY_MCP_LIBRARY_FILE_NAME);
}

function nowIso(): string {
  return new Date().toISOString();
}

function nowMs(): number {
  return Date.now();
}

function assertUniqueName(
  servers: McpServerConfig[],
  name: string,
  exceptId?: string,
): void {
  const duplicate = servers.find(
    (server) => server.name === name && server.id !== exceptId,
  );
  if (duplicate) {
    throw new CoreMcpError("DUPLICATE_NAME", `MCP 服务名已存在: ${name}`);
  }
}

function restoreRedactedDraftValues(
  local: Record<string, string> | undefined,
  incoming: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (incoming === undefined) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(incoming).map(([key, value]) => [
      key,
      value === MCP_REDACTED_VALUE ? (local?.[key] ?? "") : value,
    ]),
  );
}

function selectServers(
  library: McpLibraryFile,
  serverIds: string[],
): McpServerConfig[] {
  const ids = new Set(serverIds);
  const servers = library.servers.filter((server) => ids.has(server.id));
  if (servers.length !== ids.size) {
    throw new CoreMcpError("NOT_FOUND", "部分 MCP 服务不存在");
  }
  return servers;
}

function createBindingId(target: McpApplyTarget): string {
  return `${target.target}:${target.scope}:${target.path}`;
}

function listExistingTargetServerNames(
  target: McpApplyTarget,
  existingContent: string,
): string[] {
  return listTargetMcpServerNames(target.target, existingContent);
}

function findExternalTargetConflicts(
  library: McpLibraryFile,
  target: McpApplyTarget,
  servers: McpServerConfig[],
  existingContent: string,
): string[] {
  const existingNames = new Set(
    listExistingTargetServerNames(target, existingContent),
  );
  if (existingNames.size === 0) {
    return [];
  }

  const managedIds = collectManagedServerIdsForTargetFile(
    library.bindings,
    target.path,
  );

  return servers
    .filter((server) => server.enabled)
    .filter((server) => existingNames.has(server.name))
    .filter((server) => !managedIds.has(server.id))
    .map((server) => server.name);
}

function findOverwrittenTargetNames(
  target: McpApplyTarget,
  servers: McpServerConfig[],
  existingContent: string,
): string[] {
  const existingNames = new Set(
    listExistingTargetServerNames(target, existingContent),
  );
  return servers
    .filter((server) => server.enabled && existingNames.has(server.name))
    .map((server) => server.name);
}

function verifyMcpTargetProjection(
  filePath: string,
  target: McpTargetKind,
  expectedContent: string,
  presentNames: string[],
  absentNames: string[],
): void {
  try {
    const writtenContent = readTargetConfigStrictUtf8(filePath);
    if (writtenContent !== expectedContent) {
      throw new Error("written bytes do not match the projected content");
    }
    const names = new Set(
      listExistingTargetServerNames(
        {
          target,
          scope: "custom",
          path: filePath,
          serverIds: [],
        },
        writtenContent,
      ),
    );
    const missing = presentNames.filter((name) => !names.has(name));
    const retained = absentNames.filter((name) => names.has(name));
    if (missing.length > 0 || retained.length > 0) {
      throw new Error(
        `entry verification failed (missing: ${missing.join(", ") || "none"}; retained: ${retained.join(", ") || "none"})`,
      );
    }
  } catch (error) {
    throw new CoreMcpError(
      "TARGET_VERIFY_FAILED",
      `MCP 目标配置写入校验失败: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function buildEntryDigest(
  target: McpTargetKind,
  server: McpServerConfig,
  recordedAt = nowMs(),
): McpTargetEntryDigest {
  return computeMcpTargetEntryDigest(
    target,
    getTargetMcpEntryObject(target, server),
    recordedAt,
    server.name,
  );
}

function inspectTargetEntryDigest(filePath: string, target: McpTargetKind, serverName: string): DiskMcpEntryInspection {
  if (isPiDesktopMcpTarget(target)) {
    const entry = readPiDesktopMcpEntryObjectFromDir(filePath, serverName);
    return entry ? { state: "comparable", digest: computeMcpTargetEntryDigest(target, entry, nowMs(), serverName).digest } : { state: "absent" };
  }
  const content = readTargetConfigStrictUtf8(filePath);
  const entry = readTargetEntryObjectFromContent(content, target, serverName);
  if (entry) return { state: "comparable", digest: computeMcpTargetEntryDigest(target, entry, nowMs(), serverName).digest };
  return hasTargetMcpServerKey(target, content, serverName) ? { state: "non-comparable" } : { state: "absent" };
}

function readTargetEntryDigest(filePath: string, target: McpTargetKind, serverName: string): string | undefined {
  const inspected = inspectTargetEntryDigest(filePath, target, serverName);
  return inspected.state === "comparable" ? inspected.digest : undefined;
}

function readTargetEntryObjectFromContent(content: string, target: McpTargetKind, serverName: string): Record<string, unknown> | null {
  const yamlEntry = readYamlTargetMcpEntryObject(target, content, serverName);
  if (yamlEntry !== undefined) return yamlEntry;
  if (isTomlMcpTarget(target)) {
    assertValidTomlMcpConfig(content);
    return readCodexTomlEntryObject(content, serverName);
  }
  const targetEntries = getMcpJsonServerEntries(assertValidMcpJsonTargetConfig(parseMcpJsonConfigContent(content), target), target);
  const entry = targetEntries?.[serverName];
  return entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : null;
}

function readCodexTomlEntryObject(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const entry: Record<string, unknown> = {};
  let found = false;
  let inServerRoot = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    const section = parseCodexMcpTomlSection(line);
    if (section) {
      if (section.serverName === serverName && section.isServerRoot) {
        found = true;
        inServerRoot = true;
        continue;
      }
      if (section.serverName === serverName) {
        found = true;
        inServerRoot = false;
        entry.__tomlChildSections = true;
        continue;
      }
      inServerRoot = false;
      continue;
    }
    if (!inServerRoot || !line || line.startsWith("#")) {
      continue;
    }
    const separatorIndex = line.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }
    entry[line.slice(0, separatorIndex).trim()] = parseTomlDigestValue(
      line.slice(separatorIndex + 1).trim(),
    );
  }

  if (found) {
    return entry;
  }
  return null;
}

function parseTomlDigestValue(value: string): unknown {
  if (value.startsWith("[")) {
    return parseTomlStringArray(value) ?? value;
  }
  if (value.startsWith("{")) {
    return parseTomlInlineTable(value) ?? value;
  }
  const stringValue = parseTomlString(value);
  if (stringValue !== undefined) {
    return stringValue;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : value;
}

function buildEntryDigests(
  target: McpTargetKind,
  servers: McpServerConfig[],
  recordedAt = nowMs(),
): Record<string, McpTargetEntryDigest> {
  return Object.fromEntries(
    servers
      .filter((server) => server.enabled)
      .map((server) => [
        server.id,
        buildEntryDigest(target, server, recordedAt),
      ]),
  );
}

function resolveServer(
  library: McpLibraryFile,
  identifier: string,
): McpServerConfig {
  const server = library.servers.find(
    (item) => item.id === identifier || item.name === identifier,
  );
  if (!server) {
    throw new CoreMcpError("NOT_FOUND", `MCP 服务不存在: ${identifier}`);
  }
  return server;
}

function toSyncCheck(
  binding: McpTargetBinding,
  server: McpServerConfig,
  status: McpTargetSyncStatus,
  values: Partial<McpTargetSyncCheck> = {},
): McpTargetSyncCheck {
  return {
    bindingId: binding.id,
    target: binding.target,
    scope: binding.scope,
    path: binding.path,
    serverId: server.id,
    serverName: server.name,
    status,
    safeToReapply: status === "needs-sync",
    reason: getMcpTargetSyncReason(status),
    ...values,
  };
}

function classifySyncStatus(
  baselineDigest: string | undefined,
  currentDigest: string,
  targetDigest: string | undefined,
): McpTargetSyncStatus {
  if (!targetDigest) {
    return "missing-entry";
  }
  if (!baselineDigest) {
    return currentDigest === targetDigest ? "synced" : "legacy-needs-review";
  }
  if (baselineDigest === currentDigest && baselineDigest === targetDigest) {
    return "synced";
  }
  if (baselineDigest === targetDigest && currentDigest !== baselineDigest) {
    return "needs-sync";
  }
  if (baselineDigest === currentDigest && targetDigest !== baselineDigest) {
    return "external-modified";
  }
  if (currentDigest === targetDigest) {
    return "synced";
  }
  return "conflict";
}

export interface CoreMcpLibraryServiceOptions extends McpStorageOptions {
  /** 可选默认目标预设解析器（如桌面端注入持久化内置 Agent 覆盖项后的预设列表）。 */
  getDefaultTargetPresets?: () => McpTargetPreset[];
}

export class CoreMcpLibraryService {
  constructor(
    private readonly canonicalOptions: CoreMcpLibraryServiceOptions = {},
  ) {
    if (
      !new McpDB(canonicalOptions.database ?? getDatabase()).state()?.adoptedAt
    )
      initializeMcpStorage(canonicalOptions);
  }

  private hydrateSelected(server: McpServerConfig): McpServerConfig {
    const row = mcpRecords(this.canonicalOptions).server(server.id);
    if (!row) throw new Error("MCP selected server was not found");
    return hydrateMcpStoredServer(row, this.canonicalOptions);
  }

  private history(): McpVersionHistoryService {
    return new McpVersionHistoryService(this.canonicalOptions);
  }
  listVersions(id: string, options?: McpVersionListOptions): McpVersionPage {
    return this.history().list(id, options);
  }
  getVersion(id: string, version: number): McpVersionDetail {
    return this.history().get(id, version);
  }
  compareVersions(id: string, from: number, to: number): McpVersionComparison {
    return this.history().compare(id, from, to);
  }
  createVersion(id: string, note?: string): McpVersionDetail {
    return this.history().create(id, note);
  }
  restoreVersion(id: string, version: number): McpVersionDetail {
    return this.history().restore(id, version);
  }
  updateVersionNote(
    id: string,
    version: number,
    note: string,
  ): McpVersionDetail {
    return this.history().updateNote(id, version, note);
  }
  deleteVersion(id: string, version: number): void {
    this.history().delete(id, version);
  }

  read(): McpLibraryFile {
    return readMcpSqliteLibrary(this.canonicalOptions);
  }

  readForTransport(): McpLibraryFile {
    return readMcpSqliteLibrary(this.canonicalOptions, true);
  }
  getServer(identifier: string): McpServerConfig | null {
    const row = mcpRecords(this.canonicalOptions).server(identifier);
    return row
      ? hydrateMcpStoredServer(row, this.canonicalOptions, true)
      : null;
  }

  write(library: McpLibraryFile): McpLibraryFile {
    const next: McpLibraryFile = {
      ...library,
      updatedAt: nowIso(),
    };
    writeMcpSqliteLibrary(next, this.canonicalOptions);
    return next;
  }

  getMarketTemplates(): McpMarketTemplate[] {
    return BUILTIN_MCP_MARKET_TEMPLATES;
  }

  getMarketSources(): McpMarketSource[] {
    return BUILTIN_MCP_MARKET_SOURCES;
  }

  checkServer(identifier: string): McpHealthCheckResult {
    return createMcpHealthResult(
      resolveServer(this.readForTransport(), identifier),
    );
  }

  checkAllServers(): McpHealthCheckResult[] {
    return this.readForTransport().servers.map((server) =>
      createMcpHealthResult(server),
    );
  }

  createServer(draft: McpServerDraft): McpServerConfig {
    return this.writeSelectedServer((records) => {
      if (draft.id && records.server(draft.id)?.server.id === draft.id)
        throw new Error("MCP server id already exists");
      return normalizeMcpServerDraft(draft);
    });
  }

  private selectedServer(records: McpDB, identifier: string): McpServerConfig {
    const row = records.server(identifier);
    if (!row)
      throw new CoreMcpError(
        "NOT_FOUND",
        `MCP server not found: ${identifier}`,
      );
    return hydrateMcpStoredServer(row, this.canonicalOptions, true);
  }

  private writeSelectedServer(
    build: (records: McpDB) => McpServerConfig,
  ): McpServerConfig {
    const records = mcpRecords(this.canonicalOptions);
    return commitMcpHistory(records, this.canonicalOptions, (mutations) => {
      const server = build(records);
      if (records.nameExists(server.name, server.id))
        throw new CoreMcpError(
          "DUPLICATE_NAME",
          `MCP server name already exists: ${server.name}`,
        );
      appendMcpVersion(records, server, this.canonicalOptions, mutations);
      return server;
    });
  }

  updateServer(id: string, draft: McpServerDraft): McpServerConfig {
    return this.writeSelectedServer((records) => {
      const current = this.selectedServer(records, id);
      return normalizeStoredMcpDraft(
        {
          ...current,
          ...draft,
          ...(draft.env !== undefined && {
            env: restoreRedactedDraftValues(current.env, draft.env),
          }),
          ...(draft.headers !== undefined && {
            headers: restoreRedactedDraftValues(current.headers, draft.headers),
          }),
          ...(draft.oauth && {
            oauth: {
              ...draft.oauth,
              ...(draft.oauth.clientSecret === MCP_REDACTED_VALUE && {
                clientSecret: current.oauth?.clientSecret ?? "",
              }),
            },
          }),
          id: current.id,
          createdAt: current.createdAt,
          updatedAt: nowMs(),
        },
        current,
      );
    });
  }

  setServerEnabled(identifier: string, enabled: boolean): McpServerConfig {
    return this.writeSelectedServer((records) => {
      const current = this.selectedServer(records, identifier);
      return normalizeStoredMcpDraft(
        {
          ...current,
          enabled,
          id: current.id,
          createdAt: current.createdAt,
          updatedAt: nowMs(),
        },
        current,
      );
    });
  }

  deleteServer(id: string): McpLibraryFile {
    const library = this.readForTransport();
    const servers = library.servers.filter((server) => server.id !== id);
    if (servers.length === library.servers.length) {
      throw new CoreMcpError("NOT_FOUND", `MCP 服务不存在: ${id}`);
    }
    return this.write({
      ...library,
      servers,
      bindings: library.bindings
        .map((binding) => ({
          ...binding,
          serverIds: binding.serverIds.filter((serverId) => serverId !== id),
          entryDigests: binding.entryDigests
            ? Object.fromEntries(
                Object.entries(binding.entryDigests).filter(
                  ([serverId]) => serverId !== id,
                ),
              )
            : undefined,
        }))
        .filter((binding) => binding.serverIds.length > 0),
    });
  }

  installTemplate(templateId: string): McpServerConfig {
    const template = BUILTIN_MCP_MARKET_TEMPLATES.find(
      (item) => item.id === templateId,
    );
    if (!template) {
      throw new CoreMcpError("NOT_FOUND", `MCP 模板不存在: ${templateId}`);
    }
    const library = this.readForTransport();
    const installed = installMcpTemplate(template);
    const server = applyMcpMarketTemplate(
      installed,
      template,
      installed.updatedAt,
    );
    assertUniqueName(library.servers, server.name);
    this.write({
      ...library,
      servers: [server, ...library.servers],
    });
    return server;
  }

  installMarketTemplate(template: McpMarketTemplate): McpServerConfig {
    const library = this.readForTransport();
    const installed = installMcpTemplate(template);
    const server = applyMcpMarketTemplate(
      installed,
      template,
      installed.updatedAt,
    );
    assertUniqueName(library.servers, server.name);
    this.write({
      ...library,
      servers: [server, ...library.servers],
    });
    return server;
  }

  checkMarketTemplateUpdate(
    identifier: string,
    template: McpMarketTemplate,
  ): McpMarketUpdateCheck {
    return reconcileMcpMarketTemplate(
      resolveServer(this.readForTransport(), identifier),
      template,
    );
  }

  updateFromMarketTemplate(
    identifier: string,
    template: McpMarketTemplate,
    force = false,
  ): McpMarketUpdateResult {
    const records = mcpRecords(this.canonicalOptions);
    return commitMcpHistory(records, this.canonicalOptions, (mutations) => {
      const current = this.selectedServer(records, identifier);
      const prepared = prepareMcpMarketTemplateUpdate(current, template, force);
      if ("errorCode" in prepared) {
        throw new CoreMcpError(prepared.errorCode, prepared.reason);
      }
      if (prepared.shouldPersist) {
        if (records.nameExists(prepared.result.server.name, current.id))
          throw new CoreMcpError(
            "DUPLICATE_NAME",
            `MCP server name already exists: ${prepared.result.server.name}`,
          );
        appendMcpVersion(
          records,
          prepared.result.server,
          this.canonicalOptions,
          mutations,
        );
      }
      return prepared.result;
    });
  }

  preview(target: McpTargetKind, serverIds: string[]): string {
    const library = this.readForTransport();
    return buildTargetMcpPreview(target, selectServers(library, serverIds));
  }

  apply(target: McpApplyTarget): McpApplyResult {
    const library = this.readForTransport();
    const servers = selectServers(library, target.serverIds)
      .map((server) => this.hydrateSelected(server))
      .filter((server) => server.enabled && server.paused !== true);
    if (servers.length === 0) {
      throw new CoreMcpError(
        "NO_ENABLED_SERVERS",
        "没有已启用且未暂停的 MCP 服务可分发",
      );
    }
    assertTargetConfigPathSafe(target.path);
    if (isPiDesktopMcpTarget(target.target)) {
      const now = nowMs();
      return runPiDesktopLibraryApply({ library, target, servers, canonicalOptions: this.canonicalOptions, bindingId: createBindingId(target), appliedEntryDigests: buildEntryDigests(target.target, servers, now), now, writeLibrary: (next) => this.write(next), createError: (code, msg) => new CoreMcpError(code, msg) });
    }
    const targetExisted = fs.existsSync(target.path);
    let existingContent = "";
    if (targetExisted) {
      existingContent = readTargetConfigStrictUtf8(target.path);
    }
    const externalConflicts = findExternalTargetConflicts(
      library,
      target,
      servers,
      existingContent,
    );
    if (externalConflicts.length > 0 && !target.force) {
      throw new CoreMcpError(
        "TARGET_CONFLICT",
        `目标配置已存在同名 MCP 服务: ${externalConflicts.join(
          ", ",
        )}。确认覆盖后请使用 force。`,
      );
    }
    const overwrittenServerNames = findOverwrittenTargetNames(
      target,
      servers,
      existingContent,
    );
    let forceOverwriteNames: string[] = [];
    if (target.force) {
      forceOverwriteNames = externalConflicts;
    }
    const bindingId = createBindingId(target);
    const existingBinding = library.bindings.find(
      (item) => item.id === bindingId,
    );
    const pausedExtras = loadEncryptedPausedTargetExtras(
      this.canonicalOptions, target.target, bindingId, servers,
    );
    const content = mergeTargetMcpContent(
      target.target, existingContent, servers, forceOverwriteNames,
      pausedExtras.extraFieldsByServerName,
    );

    const now = nowMs();
    const appliedEntryDigests = buildEntryDigests(target.target, servers, now);
    const nextEntryDigests = {
      ...(existingBinding?.entryDigests ?? {}),
      ...appliedEntryDigests,
    };
    const binding: McpTargetBinding = {
      id: bindingId,
      target: target.target,
      scope: target.scope,
      path: target.path,
      // Merge with previously applied servers so re-applying one server does
      // not erase the distributed status of others on the same target.
      // 与之前已应用的 server 合并，避免重复应用单个 server 时
      // 丢失同一目标上其他 server 的分发状态。
      serverIds: Array.from(
        new Set([
          ...(existingBinding?.serverIds ?? []),
          ...servers.map((server) => server.id),
        ]),
      ),
      enabled: true,
      entryDigests: nextEntryDigests,
      lastAppliedAt: now,
      createdAt: existingBinding?.createdAt ?? now,
      updatedAt: now,
    };
    const nextLibrary = {
      ...library,
      bindings: [
        binding,
        ...syncSiblingBindingEntryDigests(
          library.bindings,
          binding.id,
          target.path,
          appliedEntryDigests,
          now,
        ),
      ],
    };
    commitMcpTargetProjection({
      filePath: target.path,
      previousContent: targetExisted ? existingContent : undefined,
      nextContent: content,
      verify: () =>
        verifyMcpTargetProjection(
          target.path,
          target.target,
          content,
          servers.map((server) => server.name),
          [],
        ),
      persist: () => {
        this.write(nextLibrary);
        consumeEncryptedPausedTargetExtras(this.canonicalOptions, pausedExtras.consumedRefs);
      },
    });

    return {
      path: target.path,
      backupPath: undefined,
      target: target.target,
      appliedServerNames: servers.map((server) => server.name),
      overwrittenServerNames,
      // The file on disk contains the explicitly selected literal values;
      // callers only receive a redacted view.
      content: redactTargetMcpContent(target.target, content),
    };
  }

  /**
   * Remove selected servers from an agent target config file. Unrelated
   * config content is preserved. The matching binding is updated and dropped
   * when it becomes empty.
   */
  removeFromTarget(target: McpApplyTarget): McpRemoveResult {
    const library = this.readForTransport();
    const servers = selectServers(library, target.serverIds);
    assertTargetConfigPathSafe(target.path);
    if (isPiDesktopMcpTarget(target.target)) return runPiDesktopLibraryRemove({ library, target, servers, now: nowMs(), writeLibrary: (next) => this.write(next), createError: (code, msg) => new CoreMcpError(code, msg) });
    if (!fs.existsSync(target.path)) {
      throw new CoreMcpError(
        "TARGET_NOT_FOUND",
        `目标配置文件不存在: ${target.path}`,
      );
    }
    const existingContent = readTargetConfigStrictUtf8(target.path);
    const serverNames = servers.map((server) => server.name);
    const content = removeTargetMcpServers(
      target.target,
      existingContent,
      serverNames,
    );

    const now = nowMs();
    const removedIds = new Set(target.serverIds);
    const nextLibrary = {
      ...library,
      bindings: pruneServersFromSharedTargetBindings(
        library.bindings,
        target.path,
        removedIds,
        now,
      ),
    };
    commitMcpTargetProjection({
      filePath: target.path,
      previousContent: existingContent,
      nextContent: content,
      verify: () =>
        verifyMcpTargetProjection(
          target.path,
          target.target,
          content,
          [],
          serverNames,
        ),
      persist: () => {
        this.write(nextLibrary);
      },
    });

    return {
      path: target.path,
      backupPath: undefined,
      target: target.target,
      removedServerNames: serverNames,
      content: redactTargetMcpContent(target.target, content),
    };
  }

  /**
   * Remove named MCP server entries from an agent target config file. This is
   * used for external Agent MCP entries that do not exist in PromptHub's local
   * library and therefore cannot be addressed by server id.
   */
  removeNamesFromTarget(target: McpRemoveTargetNames): McpRemoveResult {
    if (target.serverNames.length === 0) {
      throw new CoreMcpError("NO_SERVER_NAMES", "没有可移除的 MCP 服务名称");
    }
    assertTargetConfigPathSafe(target.path);
    if (isPiDesktopMcpTarget(target.target)) return runPiDesktopLibraryRemoveNames({ library: this.readForTransport(), target, now: nowMs(), writeLibrary: (next) => this.write(next), createError: (code, msg) => new CoreMcpError(code, msg) });
    if (!fs.existsSync(target.path)) {
      throw new CoreMcpError(
        "TARGET_NOT_FOUND",
        `目标配置文件不存在: ${target.path}`,
      );
    }

    const library = this.readForTransport();
    const existingContent = readTargetConfigStrictUtf8(target.path);
    const content = removeTargetMcpServers(
      target.target,
      existingContent,
      target.serverNames,
    );

    const removedNames = new Set(target.serverNames);
    const removedLibraryIds = new Set(
      library.servers
        .filter((server) => removedNames.has(server.name))
        .map((server) => server.id),
    );
    const now = nowMs();
    const nextLibrary = {
      ...library,
      bindings: pruneServersFromSharedTargetBindings(
        library.bindings,
        target.path,
        removedLibraryIds,
        now,
      ),
    };
    commitMcpTargetProjection({
      filePath: target.path,
      previousContent: existingContent,
      nextContent: content,
      verify: () =>
        verifyMcpTargetProjection(
          target.path,
          target.target,
          content,
          [],
          target.serverNames,
        ),
      persist: () => {
        this.write(nextLibrary);
      },
    });

    return {
      path: target.path,
      backupPath: undefined,
      target: target.target,
      removedServerNames: target.serverNames,
      content: redactTargetMcpContent(target.target, content),
    };
  }

  checkServerTargetSync(
    identifier: string,
    options?: McpTargetSyncOptions,
  ): McpTargetSyncCheck[] {
    const library = this.readForTransport();
    const server = resolveServer(library, identifier);
    const bindings = library.bindings.filter((binding) =>
      binding.serverIds.includes(server.id),
    );
    const checks: McpTargetSyncCheck[] = [];
    let nextBindings = library.bindings;
    let shouldWrite = false;

    for (const binding of bindings) {
      if (shouldSkipDisabledMcpPlatform(binding, options)) {
        checks.push(toSyncCheck(binding, server, "skipped-disabled-platform"));
        continue;
      }
      if (!server.enabled || server.paused === true) {
        checks.push(toSyncCheck(binding, server, "skipped-server-disabled"));
        continue;
      }
      const current = buildEntryDigest(
        binding.target,
        this.hydrateSelected(server),
      );
      const baseline = binding.entryDigests?.[server.id];
      if (!fs.existsSync(binding.path)) {
        checks.push(
          toSyncCheck(binding, server, "missing-target", {
            baselineDigest: baseline?.digest,
            currentDigest: current.digest,
          }),
        );
        continue;
      }

      let targetDigest: string | undefined;
      try {
        targetDigest = readTargetEntryDigest(
          binding.path,
          binding.target,
          server.name,
        );
      } catch {
        checks.push(
          toSyncCheck(binding, server, "parse-error", {
            baselineDigest: baseline?.digest,
            currentDigest: current.digest,
          }),
        );
        continue;
      }

      const status = classifySyncStatus(
        baseline?.digest,
        current.digest,
        targetDigest,
      );
      const check = toSyncCheck(binding, server, status, {
        baselineDigest: baseline?.digest,
        currentDigest: current.digest,
        targetDigest,
        safeToReapply: status === "needs-sync",
      });
      checks.push(check);

      if (status === "synced" && baseline?.digest !== current.digest) {
        nextBindings = nextBindings.map((item) =>
          item.id === binding.id
            ? {
                ...item,
                entryDigests: {
                  ...(item.entryDigests ?? {}),
                  [server.id]: current,
                },
                updatedAt: nowMs(),
              }
            : item,
        );
        shouldWrite = true;
      }
    }

    if (shouldWrite) {
      this.write({ ...library, bindings: nextBindings });
    }
    return checks;
  }

  syncServerToBoundTargets(
    identifier: string,
    options?: McpTargetSyncOptions,
  ): McpTargetSyncApplyResult {
    const library = this.readForTransport();
    const server = resolveServer(library, identifier);
    const checks = this.checkServerTargetSync(identifier, options).filter(
      (check) =>
        !options?.targetBindingIds?.length ||
        options.targetBindingIds.includes(check.bindingId),
    );
    const result: McpTargetSyncApplyResult = {
      updated: [],
      skipped: [],
      blocked: [],
      failed: [],
    };

    for (const check of checks) {
      if (check.status === "synced") {
        result.skipped.push(check);
        continue;
      }
      if (check.status === "skipped-disabled-platform") {
        result.skipped.push(check);
        continue;
      }
      if (check.status === "skipped-server-disabled") {
        result.skipped.push(check);
        continue;
      }
      if (
        (check.status === "missing-target" ||
          check.status === "missing-entry") &&
        !options?.recreateMissing
      ) {
        result.blocked.push(check);
        continue;
      }
      if (
        (check.status === "conflict" ||
          check.status === "external-modified" ||
          check.status === "legacy-needs-review" ||
          check.status === "parse-error") &&
        !options?.forceConflicts
      ) {
        result.blocked.push(check);
        continue;
      }

      const binding = library.bindings.find(
        (item) => item.id === check.bindingId,
      );
      if (!binding) {
        result.failed.push({ ...check, error: "Binding not found" });
        continue;
      }

      let applyServerIds: string[] = [server.id];
      let blockingSibling: McpTargetSyncCheck | undefined;
      if (isTomlMcpTarget(binding.target)) {
        applyServerIds = binding.serverIds
          .map((serverId) =>
            library.servers.find((item) => item.id === serverId),
          )
          .filter(
            (item): item is McpServerConfig =>
              Boolean(item?.enabled) && item?.paused !== true,
          )
          .map((item) => item.id);
        blockingSibling = applyServerIds
          .filter((serverId) => serverId !== server.id)
          .flatMap((serverId) =>
            this.checkServerTargetSync(serverId, options).filter(
              (item) => item.bindingId === check.bindingId,
            ),
          )
          .find((item) => !canRewriteTomlManagedSibling(item, options));
      }

      if (blockingSibling) {
        result.blocked.push({
          ...blockingSibling,
          reason: `TOML target also contains unsafe managed sibling "${blockingSibling.serverName}": ${blockingSibling.reason}`,
        });
        continue;
      }

      try {
        const applyResult = this.apply({
          target: binding.target,
          scope: binding.scope,
          path: binding.path,
          serverIds: applyServerIds,
          force: options?.forceConflicts,
        });
        result.updated.push({
          backupPath: applyResult.backupPath,
          bindingId: check.bindingId,
          path: check.path,
          scope: check.scope,
          serverName: check.serverName,
          status: check.status,
          target: check.target,
        });
      } catch (error) {
        result.failed.push({
          ...check,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return result;
  }

  /**
   * Inspect every target preset config file and report which MCP server
   * names are currently present. The actual files are the source of truth
   * for distribution status, not the recorded bindings.
   * 扫描所有目标平台配置文件，报告其中实际存在的 MCP 服务名。
   * 分发状态以真实文件为准，而非记录的 binding。
   */
  getTargetStatus(presets?: McpTargetPreset[]): McpTargetStatusEntry[] {
    let resolvedPresets: McpTargetPreset[];
    if (presets !== undefined) {
      resolvedPresets = presets;
    } else if (this.canonicalOptions.getDefaultTargetPresets) {
      resolvedPresets = this.canonicalOptions.getDefaultTargetPresets();
    } else {
      resolvedPresets = getMcpTargetPresets();
    }
    return resolvedPresets.map((preset) => {
      try {
        assertTargetConfigPathSafe(preset.path);
        try {
          fs.lstatSync(preset.path);
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            error.code === "ENOENT"
          )
            return {
              presetId: preset.id,
              path: preset.path,
              exists: false,
              serverNames: [],
            };
          throw error;
        }
        const servers = readMcpTargetServers(
          preset.path,
          preset.target,
          nowMs(),
        );
        return {
          presetId: preset.id,
          path: preset.path,
          exists: true,
          serverNames: servers.map((server) => server.name),
          servers: servers.map((server) => ({
            ...redactMcpServerConfig(server),
            source: {
              type: "import" as const,
              id: preset.id,
              label: preset.label,
            },
          })),
        };
      } catch {
        // Parser messages may contain credentials from the configuration.
        return {
          presetId: preset.id,
          path: preset.path,
          exists: true,
          serverNames: [],
          error: `MCP target configuration could not be read: ${preset.id}`,
        };
      }
    });
  }

  importFromFile(filePath: string, target?: McpTargetKind): McpImportResult {
    const library = this.readForTransport();
    const now = nowMs();
    const sourceServers = readMcpImportServers(filePath, now, target);
    const result = mergeMcpImportedServers(library, sourceServers);
    if (result.imported.length > 0) {
      this.write(result.library);
    }

    return { imported: result.imported, skipped: result.skipped };
  }

  createFromSource(
    request: McpCreateFromSourceRequest,
  ): McpCreateFromSourceResult {
    if (request.kind === "target") {
      const server = this.createServer(
        readMcpTargetImportDraft(request, nowMs()),
      );
      return {
        imported: [server],
        skipped: [],
        detectedKind: "config-file",
        warnings: [],
      };
    }
    if (request.kind === "config") {
      const library = this.readForTransport();
      const now = nowMs();
      const sourceServers = readImportServersFromContent(request.input, now);
      const result = mergeMcpImportedServers(library, sourceServers);
      if (result.imported.length > 0) {
        this.write(result.library);
      }

      return {
        imported: result.imported,
        skipped: result.skipped,
        detectedKind: "config-content",
        warnings: [],
      };
    }

    const inference = inferMcpSource(request.input, request.kind);
    if (inference.detectedKind === "config-file") {
      const result = this.importFromFile(path.resolve(request.input));
      return {
        ...result,
        detectedKind: inference.detectedKind,
        warnings: inference.warnings,
      };
    }

    const library = this.readForTransport();
    const now = nowMs();
    const existingNames = new Set(library.servers.map((server) => server.name));
    const imported: McpServerConfig[] = [];
    const skipped: string[] = [];

    for (const draft of inference.drafts) {
      const server = normalizeMcpServerDraft(draft, now);
      if (existingNames.has(server.name)) {
        skipped.push(server.name);
        continue;
      }
      imported.push(server);
      existingNames.add(server.name);
    }

    if (imported.length > 0) {
      this.write({
        ...library,
        servers: [...imported, ...library.servers],
      });
    }

    return {
      imported,
      skipped,
      detectedKind: inference.detectedKind,
      warnings: inference.warnings,
    };
  }

  importEnvForServer(
    identifier: string,
    envFilePath: string,
    selectedKeys?: string[],
  ): McpEnvImportResult {
    const library = this.readForTransport();
    const server = this.hydrateSelected(resolveServer(library, identifier));
    const result = buildMcpEnvImportResult(
      server,
      fs.readFileSync(envFilePath, "utf8"),
      selectedKeys,
      nowMs(),
    );

    this.write({
      ...library,
      servers: library.servers.map((item) =>
        item.id === server.id ? result.server : item,
      ),
    });
    return result;
  }

  async probeHandshake(
    identifier: string,
    options?: ProbeMcpHandshakeOptions,
  ): Promise<McpHandshakeProbeResult> {
    const hydrated = this.hydrateSelected(
      resolveServer(this.readForTransport(), identifier),
    );
    return probeMcpHandshake(hydrated, options);
  }

  async installResolved(
    request: McpInstallResolvedRequest,
    options?: {
      probeOptions?: ProbeMcpHandshakeOptions;
      probeFn?: typeof probeMcpHandshake;
    },
  ): Promise<McpInstallResolvedResult> {
    return executeInstallResolvedMcp(
      request,
      (draft) => this.createServer(draft),
      (server) => this.hydrateSelected(server),
      options,
    );
  }

  setServerPaused(
    identifier: string,
    paused: boolean,
    options?: McpSetPausedOptions,
  ): McpSetPausedResult {
    const library = this.readForTransport();
    const current = resolveServer(library, identifier);
    const updatedAt = nowMs();
    return executeSetServerPaused({
      current,
      boundTargets: library.bindings.filter((b) => b.serverIds.includes(current.id)),
      paused,
      updatedAt,
      options,
      inspectDiskEntry: inspectTargetEntryDigest,
      buildExpectedEntryDigest: (t, s) => buildEntryDigest(t, s).digest,
      hydrateServer: (s) => this.hydrateSelected(s),
      applyTarget: (t) => { this.apply(t); },
      hasPendingPausedExtras: (b) => hasPendingEncryptedPausedTargetExtras(this.canonicalOptions, b.target, b.id, current.id),
      convergeBindingDigest: (b, s, ts) => {
        const latest = this.readForTransport();
        const currentBinding = latest.bindings.find((item) => item.id === b.id) ?? b;
        const applied = { [current.id]: buildEntryDigest(b.target, s, ts) };
        const updatedPrimary = { ...currentBinding, entryDigests: { ...(currentBinding.entryDigests ?? {}), ...applied }, updatedAt: ts };
        this.write({ ...latest, bindings: [updatedPrimary, ...syncSiblingBindingEntryDigests(latest.bindings, b.id, b.path, applied, ts)] });
      },
      setPausedFlag: (id, flag, ts) => { mcpRecords(this.canonicalOptions).setServerPausedFlag(id, flag, ts); },
      getLatestServer: (id) => this.getServer(id),
      onPersistPausedExtraFields: (b, extras) => { persistEncryptedPausedTargetExtras(this.canonicalOptions, b.id, current.id, extras); },
    });
  }
}
