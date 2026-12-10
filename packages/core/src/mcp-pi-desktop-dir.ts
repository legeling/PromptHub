import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import {
  isStrictMcpEnvReference,
  MCP_REDACTED_VALUE,
  McpConfigError,
} from "@prompthub/shared/utils/mcp-config";
import { redactMcpJsonValue } from "@prompthub/shared/utils/mcp-config-redaction";

import {
  assertMcpTargetPathNotSymlink,
  readMcpTargetFileStrictUtf8,
  splitLeadingUtf8Bom,
} from "./mcp-target-projection";
import {
  redactSensitiveTraeArgs,
  redactSensitiveTraeUrl,
} from "./mcp-trae-redact";

const PI_DESKTOP_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_ABSOLUTE_PATTERN = /^\\\\[^\\/]+[\\/][^\\/]+/;
const PI_DESKTOP_OWNED_KEYS = [
  "id",
  "transport",
  "url",
  "headers",
  "command",
  "args",
  "env",
] as const;
const PI_DESKTOP_OWNED_KEY_SET: ReadonlySet<string> = new Set(
  PI_DESKTOP_OWNED_KEYS,
);
const PI_DESKTOP_PAUSED_BOM_KEY = "__prompthub_pi_desktop_has_bom__";

/** PI-Desktop 目录扫描得到的单个服务文件记录。 */
export interface PiDesktopScannedServerFile {
  id: string;
  filePath: string;
  bom: string;
  rawContent: string;
  entry: Record<string, unknown>;
}

/** PI-Desktop `servers/` 目录扫描结果。 */
export interface PiDesktopDirectoryScanResult {
  exists: boolean;
  byId: Map<string, PiDesktopScannedServerFile>;
  duplicateIds: Map<string, string[]>;
  filesByLowerName: Map<string, { filePath: string; id: string | null }>;
}

/** PI-Desktop 目录应用结果。 */
export interface PiDesktopDirectoryApplyResult {
  appliedServerNames: string[];
  overwrittenServerNames: string[];
  redactedContent: string;
}

/** PI-Desktop 目录移除结果。 */
export interface PiDesktopDirectoryRemoveResult {
  removedServerNames: string[];
  redactedContent: string;
}

/**
 * 判断目标类型是否为 PI-Desktop（`<agentsDir>/servers/<id>.json` 目录型 MCP）。
 *
 * @param target - MCP 分发目标类型
 * @returns 为 `"pi-desktop"` 时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isPiDesktopMcpTarget(
  target: McpTargetKind,
): target is Extract<McpTargetKind, "pi-desktop"> {
  return target === "pi-desktop";
}

/**
 * 判断值是否为非空普通对象映射。
 *
 * @param value - 待检测值
 * @returns 是否为普通对象
 * @throws {never} 本函数不主动抛出异常
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 校验 PI-Desktop MCP 服务 ID（对齐 Magpie `piDesktopIDRe`）：
 * 必须以 ASCII 字母开头，仅含字母、数字、`-`、`_`，最长 64 字符，严防路径分隔符与 `..` 目录穿越。
 *
 * @param id - 服务标识名
 * @returns 合法时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isValidPiDesktopServerId(id: string): boolean {
  return PI_DESKTOP_ID_PATTERN.test(id);
}

/**
 * 校验 PI-Desktop `stdio` 命令是否合法（对齐 Magpie `piDesktopCommandOK`）：
 * 允许不含路径分隔符的命令名（从 PATH 解析），或不含 `..` 穿越段的绝对路径。
 *
 * @param command - 命令字符串
 * @returns 合法时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isValidPiDesktopCommand(command: string): boolean {
  if (!command || command.includes("\0")) {
    return false;
  }
  if (!command.includes("/") && !command.includes("\\")) {
    return true;
  }
  const segments = command.split(/[\\/]/);
  for (const segment of segments) {
    if (segment === "..") {
      return false;
    }
  }
  return (
    path.posix.isAbsolute(command) ||
    WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(command) ||
    WINDOWS_UNC_ABSOLUTE_PATTERN.test(command)
  );
}

/**
 * 校验对象是否符合 PI-Desktop `McpConfig` 磁盘结构（对齐 Magpie `piDesktopParses`）。
 *
 * @param value - 已解析 JSON 对象
 * @returns 满足 PI-Desktop `McpConfig` 类型要求时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
export function isValidPiDesktopMcpSchemaObject(
  value: unknown,
): value is Record<string, unknown> {
  if (!isPlainObject(value)) {
    return false;
  }
  if (
    typeof value.id !== "string" ||
    typeof value.label !== "string" ||
    typeof value.transport !== "string"
  ) {
    return false;
  }
  if (value.transport === "stdio") {
    if (typeof value.command !== "string" || value.command.trim().length === 0) {
      return false;
    }
  } else if (value.transport === "http") {
    if (typeof value.url !== "string" || value.url.trim().length === 0) {
      return false;
    }
  } else {
    return false;
  }
  for (const key of ["description", "command", "url"] as const) {
    const field = value[key];
    if (field !== undefined && field !== null && typeof field !== "string") {
      return false;
    }
  }
  if (value.args !== undefined) {
    if (!Array.isArray(value.args)) {
      return false;
    }
    for (const item of value.args) {
      if (typeof item !== "string") {
        return false;
      }
    }
  }
  for (const mapKey of ["env", "headers"] as const) {
    const mapValue = value[mapKey];
    if (mapValue !== undefined) {
      if (!isPlainObject(mapValue)) {
        return false;
      }
      for (const entryVal of Object.values(mapValue)) {
        if (typeof entryVal !== "string") {
          return false;
        }
      }
    }
  }
  if (value.timeoutSeconds !== undefined && value.timeoutSeconds !== null) {
    if (
      typeof value.timeoutSeconds !== "number" ||
      !Number.isInteger(value.timeoutSeconds) ||
      value.timeoutSeconds < 0
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 对字符串键值映射执行严格引用脱敏：仅保留纯环境变量引用，其余标量一律打码。
 *
 * @param rawMap - 原始键值映射
 * @returns 脱敏后的键值映射
 * @throws {never} 本函数不主动抛出异常
 */
function redactStrictReferenceRecord(
  rawMap: Record<string, unknown>,
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawMap)) {
    if (typeof value === "string" && isStrictMcpEnvReference(value)) {
      redacted[key] = value;
    } else {
      redacted[key] = MCP_REDACTED_VALUE;
    }
  }
  return redacted;
}

function projectPiDesktopValueMap(
  literal: Record<string, string> | undefined,
  references: Record<string, string> | undefined,
  redactValues: boolean,
): Record<string, string> | undefined {
  const merged: Record<string, string> = {};
  if (literal) {
    for (const [key, value] of Object.entries(literal)) {
      if (redactValues) {
        if (isStrictMcpEnvReference(value)) {
          merged[key] = value;
        } else {
          merged[key] = MCP_REDACTED_VALUE;
        }
      } else {
        merged[key] = value;
      }
    }
  }
  if (references) {
    for (const [key, value] of Object.entries(references)) {
      if (redactValues && !isStrictMcpEnvReference(value)) {
        merged[key] = MCP_REDACTED_VALUE;
      } else {
        merged[key] = value;
      }
    }
  }
  if (Object.keys(merged).length === 0) {
    return undefined;
  }
  return merged;
}

/**
 * 校验并投影单个 PromptHub MCP 服务为 PI-Desktop 受管字段对象（用于摘要比对、预览与落盘）：
 * - 服务名严格校验 `^[A-Za-z][A-Za-z0-9_-]{0,63}$`；
 * - 严格拒绝 `sse`（PI-Desktop 原生仅支持 `stdio` 与 `streamable-http` → `"http"`）；
 * - 校验 `stdio` 命令名或不含 `..` 的绝对路径，以及 `streamable-http` 的非空 `url`。
 *
 * @param server - PromptHub MCP 服务配置
 * @param redactValues - 是否开启脱敏模式
 * @returns PI-Desktop 受管字段投影对象
 * @throws {McpConfigError} 服务名非法、传输不受支持或必填字段缺失时抛出异常
 */
export function toPiDesktopMcpEntryObject(
  server: McpServerConfig,
  redactValues: boolean,
): Record<string, unknown> {
  if (!isValidPiDesktopServerId(server.name)) {
    throw new McpConfigError(
      "INVALID_SERVER_CONFIG",
      `PI-Desktop MCP 服务名非法（必须以字母开头且仅含字母/数字/-/_，最长 64 字符）: ${server.name}`,
    );
  }
  if (server.transport === "sse") {
    throw new McpConfigError(
      "UNSUPPORTED_TRANSPORT",
      `PI-Desktop 不支持 SSE 传输方式（仅支持 stdio 与 streamable-http）: ${server.name}`,
    );
  }

  if (server.transport === "stdio") {
    const command = server.command?.trim();
    if (!command || !isValidPiDesktopCommand(command)) {
      throw new McpConfigError(
        "INVALID_SERVER_CONFIG",
        `PI-Desktop MCP 服务 "${server.name}" 缺少合法的 stdio command（仅允许命令名或不含 .. 的绝对路径）`,
      );
    }
    const entry: Record<string, unknown> = {
      id: server.name,
      transport: "stdio",
      command,
    };
    const rawArgs = (server.args ?? []).filter(
      (item): item is string => typeof item === "string",
    );
    if (rawArgs.length > 0) {
      if (redactValues) {
        entry.args = redactSensitiveTraeArgs(rawArgs) ?? rawArgs;
      } else {
        entry.args = [...rawArgs];
      }
    }
    const projectedEnv = projectPiDesktopValueMap(
      server.env,
      server.envRefs,
      redactValues,
    );
    if (projectedEnv) {
      entry.env = projectedEnv;
    }
    return entry;
  }

  const url = server.url?.trim();
  if (!url) {
    throw new McpConfigError(
      "INVALID_SERVER_CONFIG",
      `PI-Desktop MCP 服务 "${server.name}" 缺少有效的远端 url`,
    );
  }
  const entry: Record<string, unknown> = {
    id: server.name,
    transport: "http",
    url,
  };
  if (redactValues) {
    entry.url = redactSensitiveTraeUrl(url) ?? url;
  }
  const projectedHeaders = projectPiDesktopValueMap(
    server.headers,
    server.headerRefs,
    redactValues,
  );
  if (projectedHeaders) {
    entry.headers = projectedHeaders;
  }
  return entry;
}

/**
 * 对单个 PI-Desktop 服务条目对象执行全量凭据脱敏，确保 IPC/CLI/预览零明文泄露。
 *
 * @param rawEntry - 原始服务条目对象
 * @returns 脱敏后的服务条目对象
 * @throws {never} 本函数不主动抛出异常
 */
export function redactPiDesktopMcpEntryObject(
  rawEntry: Record<string, unknown>,
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawEntry)) {
    if ((key === "env" || key === "headers") && isPlainObject(value)) {
      redacted[key] = redactStrictReferenceRecord(value);
    } else if (key === "args" && Array.isArray(value)) {
      const stringArgs = value.filter(
        (item): item is string => typeof item === "string",
      );
      redacted[key] = redactSensitiveTraeArgs(stringArgs) ?? stringArgs;
    } else if (key === "url" && typeof value === "string") {
      redacted[key] = redactSensitiveTraeUrl(value) ?? value;
    } else {
      const wrapped = redactMcpJsonValue(
        { [key]: value },
        MCP_REDACTED_VALUE,
        isStrictMcpEnvReference,
      ) as Record<string, unknown>;
      redacted[key] = wrapped[key];
    }
  }
  return redacted;
}

function resolvePiDesktopTimeoutSeconds(
  server: McpServerConfig,
): number | undefined {
  if (
    typeof server.toolTimeoutSec === "number" &&
    Number.isFinite(server.toolTimeoutSec) &&
    server.toolTimeoutSec >= 0
  ) {
    return Math.round(server.toolTimeoutSec);
  }
  if (
    typeof server.startupTimeoutSec === "number" &&
    Number.isFinite(server.startupTimeoutSec) &&
    server.startupTimeoutSec >= 0
  ) {
    return Math.round(server.startupTimeoutSec);
  }
  return undefined;
}

function assertNoDuplicatePiDesktopServerId(
  scan: PiDesktopDirectoryScanResult,
  serverName: string,
): void {
  const duplicateFiles = scan.duplicateIds.get(serverName);
  if (duplicateFiles && duplicateFiles.length > 1) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      `PI-Desktop servers 目录存在多个声明同一服务 ID "${serverName}" 的配置文件（${duplicateFiles.join(", ")}），已拒绝修改以避免覆写备份文件`,
    );
  }
}

/**
 * 构建 PI-Desktop 目录型 MCP 的脱敏预览文本（零明文泄露）。
 *
 * @param servers - 待预览服务列表
 * @returns 脱敏预览 JSON 文本
 * @throws {McpConfigError} 存在非法服务名、SSE 传输或缺失字段时抛出异常
 */
export function buildPiDesktopMcpPreview(servers: McpServerConfig[]): string {
  const files: Record<string, Record<string, unknown>> = {};
  for (const server of servers) {
    const owned = toPiDesktopMcpEntryObject(server, true);
    const label = server.displayName?.trim() || server.name;
    const previewEntry: Record<string, unknown> = {
      id: server.name,
      label,
      ...owned,
    };
    const trimmedDescription = server.description?.trim();
    if (trimmedDescription) {
      previewEntry.description = trimmedDescription;
    }
    const mappedTimeout = resolvePiDesktopTimeoutSeconds(server);
    if (mappedTimeout !== undefined) {
      previewEntry.timeoutSeconds = mappedTimeout;
    }
    files[`${server.name}.json`] = previewEntry;
  }
  return `${JSON.stringify({ servers: files }, null, 2)}\n`;
}

/**
 * 校验并严格扫描 PI-Desktop `<agentsDir>/servers` 目录：
 * - 拒绝目录自身或祖先软链、非目录普通文件；
 * - 按文件名顺序扫描全部 `.json` 文件，仅允许标准严格 JSON（拒绝尾逗号与注释），遇到软链 `.json`、非法 UTF-8 或损坏 JSON 一律 fail-closed 抛错且不回显原文；
 * - 记录全部重复声明同一内嵌 `id` 的文件名冲突，并对同 `id` 优先以权威 `<id>.json` 为准，防止改写旁侧备份文件。
 *
 * @param dirPath - `<agentsDir>/servers` 目录绝对路径
 * @returns 扫描结果
 * @throws {McpConfigError} 目录或 `.json` 文件命中软链、非目录、非法 UTF-8 或坏 JSON 时抛出 `INVALID_TARGET_CONFIG`
 */
export function scanPiDesktopMcpDirectory(
  dirPath: string,
): PiDesktopDirectoryScanResult {
  assertMcpTargetPathNotSymlink(dirPath);
  const resolvedDir = path.resolve(dirPath);
  const dirStat = fs.lstatSync(resolvedDir, { throwIfNoEntry: false });
  if (dirStat === undefined) {
    return {
      exists: false,
      byId: new Map(),
      duplicateIds: new Map(),
      filesByLowerName: new Map(),
    };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      "PI-Desktop servers 目标不是有效目录，已拒绝读写以保护原路径",
    );
  }

  const names = fs.readdirSync(resolvedDir).sort((left, right) =>
    left.localeCompare(right),
  );
  const byId = new Map<string, PiDesktopScannedServerFile>();
  const recordsById = new Map<string, PiDesktopScannedServerFile[]>();
  const duplicateIds = new Map<string, string[]>();
  const filesByLowerName = new Map<
    string,
    { filePath: string; id: string | null }
  >();

  for (const name of names) {
    if (path.extname(name).toLowerCase() !== ".json") {
      continue;
    }
    const filePath = path.join(resolvedDir, name);
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new McpConfigError(
        "INVALID_TARGET_CONFIG",
        `PI-Desktop servers 目录包含符号链接配置文件，已拒绝读写: ${name}`,
      );
    }
    if (!stat.isFile()) {
      continue;
    }

    const rawContent = readMcpTargetFileStrictUtf8(filePath);
    const { bom, body } = splitLeadingUtf8Bom(rawContent);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new McpConfigError(
        "INVALID_TARGET_CONFIG",
        `PI-Desktop servers 配置文件 JSON 语法损坏，已拒绝读写以保护原文件: ${name}`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new McpConfigError(
        "INVALID_TARGET_CONFIG",
        `PI-Desktop servers 配置文件根节点必须为 JSON 对象: ${name}`,
      );
    }

    let validId: string | null = null;
    if (
      isValidPiDesktopMcpSchemaObject(parsed) &&
      isValidPiDesktopServerId(parsed.id as string)
    ) {
      validId = parsed.id as string;
      const scannedRecord: PiDesktopScannedServerFile = {
        id: validId,
        filePath,
        bom,
        rawContent,
        entry: parsed,
      };
      const existingList = recordsById.get(validId);
      if (existingList) {
        existingList.push(scannedRecord);
      } else {
        recordsById.set(validId, [scannedRecord]);
      }
    }
    filesByLowerName.set(name.toLowerCase(), { filePath, id: validId });
  }

  for (const [id, records] of recordsById.entries()) {
    if (records.length > 1) {
      duplicateIds.set(
        id,
        records.map((record) => path.basename(record.filePath)),
      );
    }
    const exactFileName = `${id}.json`;
    const lowerFileName = exactFileName.toLowerCase();
    let canonicalRecord = records[0];
    for (const candidate of records) {
      const baseName = path.basename(candidate.filePath);
      if (baseName === exactFileName) {
        canonicalRecord = candidate;
        break;
      }
      if (baseName.toLowerCase() === lowerFileName) {
        canonicalRecord = candidate;
      }
    }
    byId.set(id, canonicalRecord);
  }

  return {
    exists: true,
    byId,
    duplicateIds,
    filesByLowerName,
  };
}

/**
 * 读取 PI-Desktop `servers/` 目录下全部合法 MCP 条目映射，供导入器与状态检测消费。
 *
 * @param dirPath - `<agentsDir>/servers` 目录路径
 * @returns `serverId -> entry` 映射
 * @throws {McpConfigError} 目录或 `.json` 损坏/软链/非法 UTF-8 时抛出异常
 */
export function readAllPiDesktopMcpEntriesFromDir(
  dirPath: string,
): Record<string, Record<string, unknown>> {
  const scan = scanPiDesktopMcpDirectory(dirPath);
  const result: Record<string, Record<string, unknown>> = {};
  for (const [id, record] of scan.byId.entries()) {
    result[id] = structuredClone(record.entry);
  }
  return result;
}

/**
 * 读取 PI-Desktop `servers/` 目录中指定服务的受管字段投影（与 `toPiDesktopMcpEntryObject` 对称），
 * 供 `sync-check` 精确区分 `synced` 与 `external-modified`。
 *
 * @param dirPath - `<agentsDir>/servers` 目录路径
 * @param serverName - 服务名
 * @returns 受管字段投影对象或 `null`
 * @throws {McpConfigError} 目录或 `.json` 损坏/软链/非法 UTF-8 时抛出异常
 */
export function readPiDesktopMcpEntryObjectFromDir(
  dirPath: string,
  serverName: string,
): Record<string, unknown> | null {
  const scan = scanPiDesktopMcpDirectory(dirPath);
  assertNoDuplicatePiDesktopServerId(scan, serverName);
  const record = scan.byId.get(serverName);
  if (!record) {
    return null;
  }
  const projected: Record<string, unknown> = {};
  for (const key of PI_DESKTOP_OWNED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record.entry, key)) {
      projected[key] = structuredClone(record.entry[key]);
    }
  }
  return projected;
}

/**
 * 从扫描记录中提取指定服务除受管键外的全部非受管扩展字段（如 `label`/`description`/`timeoutSeconds`/自定义字段），
 * 供全局暂停时加密存入 `mcp_secrets` 并在恢复时无损合回。
 *
 * @param scan - 已扫描目录结果
 * @param serverName - 服务名
 * @returns 非受管扩展字段映射或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function readPiDesktopMcpEntryExtraFieldsFromScan(
  scan: PiDesktopDirectoryScanResult,
  serverName: string,
): Record<string, unknown> | null {
  const record = scan.byId.get(serverName);
  if (!record) {
    return null;
  }
  const extras: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(record.entry)) {
    if (PI_DESKTOP_OWNED_KEY_SET.has(key) || key === PI_DESKTOP_PAUSED_BOM_KEY) {
      continue;
    }
    extras[key] = structuredClone(value);
    count += 1;
  }
  if (record.bom.length > 0) {
    extras[PI_DESKTOP_PAUSED_BOM_KEY] = true;
    count += 1;
  }
  if (count === 0) {
    return null;
  }
  return extras;
}

/**
 * 校验文件或目录在 POSIX 下是否具备写权限（只读 `0444`/`0555` 时 fail-closed 拒绝修改）。
 *
 * @param targetPath - 待写入文件或目录路径
 * @returns 无返回值
 * @throws {McpConfigError} 不可写时抛出 `TARGET_WRITE_FAILED`
 */
function assertPathWritable(targetPath: string): void {
  try {
    fs.accessSync(targetPath, fs.constants.W_OK);
  } catch {
    throw new McpConfigError(
      "TARGET_WRITE_FAILED",
      `目标路径只读不可写，已拒绝修改以保护原文件: ${path.basename(targetPath)}`,
    );
  }
}

/**
 * 原子写入单个 PI-Desktop 服务 JSON 文件：
 * 临时文件写入 → 校验落盘内容一致 → 原子替换；新建文件设置 `0o600` 权限保护凭据。
 *
 * @param filePath - 目标 `.json` 文件路径
 * @param content - 待写入 UTF-8 内容
 * @param existedBefore - 写入前是否已存在
 * @returns 无返回值
 * @throws {Error} 写入或权限设置失败时抛出异常
 */
function writePiDesktopServerFileAtomic(
  filePath: string,
  content: string,
  existedBefore: boolean,
): void {
  const dir = path.dirname(filePath);
  const tempPath = path.join(dir, `.prompthub-pi-desktop-${randomUUID()}.tmp`);
  try {
    let mode = 0o600;
    if (existedBefore) {
      const existingStat = fs.lstatSync(filePath);
      if (existingStat.isSymbolicLink()) {
        throw new McpConfigError(
          "INVALID_TARGET_CONFIG",
          "目标文件为符号链接，已拒绝覆盖",
        );
      }
      mode = existingStat.mode & 0o777;
    }
    const fd = fs.openSync(tempPath, "wx", mode);
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
    if (!existedBefore && process.platform !== "win32") {
      fs.chmodSync(filePath, 0o600);
    }
    const verified = readMcpTargetFileStrictUtf8(filePath);
    if (verified !== content) {
      throw new McpConfigError(
        "TARGET_VERIFY_FAILED",
        "PI-Desktop 服务配置文件写入校验不一致",
      );
    }
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

/**
 * 回滚已变更或新创建的 PI-Desktop 服务文件至操作前快照。
 *
 * @param snapshots - 文件路径 → 原始文本（`null` 表示原不存在）
 * @returns 无返回值
 * @throws {never} 回滚尽最大努力执行，不覆盖原始异常
 */
function rollbackPiDesktopSnapshots(
  snapshots: Map<string, { content: string | null; mode: number | null }>,
): void {
  for (const [filePath, snap] of snapshots.entries()) {
    try {
      if (snap.content === null) {
        fs.rmSync(filePath, { force: true });
      } else {
        fs.writeFileSync(filePath, snap.content, "utf8");
        if (snap.mode !== null && process.platform !== "win32") {
          fs.chmodSync(filePath, snap.mode);
        }
      }
    } catch {
      // Best-effort rollback; preserve original error.
    }
  }
}

/**
 * 构建单个 PI-Desktop 服务的合并 JSON 文本，保留前导 BOM、用户自定义 `label`/`description`/`timeoutSeconds`
 * 与其他非受管扩展字段，并在暂停恢复时无损合回加密存储的扩展字段。
 *
 * @param server - 待写入 MCP 服务
 * @param existing - 现有磁盘记录（可空）
 * @param restoredExtras - 暂停恢复的扩展字段映射（可空）
 * @returns 序列化后的 JSON 文本与对象
 * @throws {McpConfigError} 服务配置不合法时抛出异常
 */
function buildMergedPiDesktopServerContent(
  server: McpServerConfig,
  existing: PiDesktopScannedServerFile | undefined,
  restoredExtras: Record<string, unknown> | undefined,
): { content: string; entry: Record<string, unknown> } {
  const desired = toPiDesktopMcpEntryObject(server, false);
  const nextEntry: Record<string, unknown> = {
    id: server.name,
  };

  let resolvedLabel = server.name;
  if (
    existing &&
    typeof existing.entry.label === "string" &&
    existing.entry.label.trim().length > 0
  ) {
    resolvedLabel = existing.entry.label;
  } else if (
    restoredExtras &&
    typeof restoredExtras.label === "string" &&
    restoredExtras.label.trim().length > 0
  ) {
    resolvedLabel = restoredExtras.label;
  }
  nextEntry.label = resolvedLabel;

  for (const [key, value] of Object.entries(desired)) {
    if (key === "id") {
      continue;
    }
    nextEntry[key] = value;
  }

  const trimmedDescription = server.description?.trim();
  if (trimmedDescription) {
    nextEntry.description = trimmedDescription;
  }
  const mappedTimeout = resolvePiDesktopTimeoutSeconds(server);
  if (mappedTimeout !== undefined) {
    nextEntry.timeoutSeconds = mappedTimeout;
  }

  if (existing) {
    for (const [key, value] of Object.entries(existing.entry)) {
      if (
        PI_DESKTOP_OWNED_KEY_SET.has(key) ||
        key === "label" ||
        key === PI_DESKTOP_PAUSED_BOM_KEY ||
        Object.prototype.hasOwnProperty.call(nextEntry, key)
      ) {
        continue;
      }
      nextEntry[key] = structuredClone(value);
    }
  }

  if (restoredExtras) {
    for (const [key, value] of Object.entries(restoredExtras)) {
      if (
        PI_DESKTOP_OWNED_KEY_SET.has(key) ||
        key === "label" ||
        key === PI_DESKTOP_PAUSED_BOM_KEY ||
        Object.prototype.hasOwnProperty.call(nextEntry, key)
      ) {
        continue;
      }
      nextEntry[key] = structuredClone(value);
    }
  }

  let bom = "";
  if (existing) {
    bom = existing.bom;
  } else if (
    restoredExtras &&
    restoredExtras[PI_DESKTOP_PAUSED_BOM_KEY] === true
  ) {
    bom = "\uFEFF";
  }
  return {
    content: `${bom}${JSON.stringify(nextEntry, null, 2)}\n`,
    entry: nextEntry,
  };
}

/**
 * 将已选 MCP 服务批量原子分发至 PI-Desktop `<agentsDir>/servers/` 目录，
 * 校验冲突、只读权限、软链与坏 JSON，并在失败时原子回滚全部变更文件。
 *
 * @param params - 分发参数与持久化回调
 * @returns 分发结果与零明文脱敏摘要文本
 * @throws {McpConfigError} 冲突、配置非法、只读、软链或校验失败时抛出异常
 */
export function applyPiDesktopMcpServersToDir(params: {
  dirPath: string;
  servers: McpServerConfig[];
  force?: boolean;
  managedServerIds: ReadonlySet<string>;
  restoredExtraFieldsByServerName?: ReadonlyMap<string, Record<string, unknown>>;
  persist: () => void;
}): PiDesktopDirectoryApplyResult {
  const {
    dirPath,
    servers,
    force,
    managedServerIds,
    restoredExtraFieldsByServerName,
    persist,
  } = params;

  for (const server of servers) {
    toPiDesktopMcpEntryObject(server, false);
  }

  const scan = scanPiDesktopMcpDirectory(dirPath);
  const resolvedDir = path.resolve(dirPath);
  if (scan.exists) {
    assertPathWritable(resolvedDir);
  }

  const externalConflicts: string[] = [];
  const overwrittenServerNames: string[] = [];
  for (const server of servers) {
    assertNoDuplicatePiDesktopServerId(scan, server.name);
    if (scan.byId.has(server.name)) {
      overwrittenServerNames.push(server.name);
      if (!managedServerIds.has(server.id)) {
        externalConflicts.push(server.name);
      }
    }
  }
  if (externalConflicts.length > 0 && !force) {
    throw new McpConfigError(
      "TARGET_CONFLICT",
      `目标配置已存在同名 MCP 服务: ${externalConflicts.join(", ")}。确认覆盖后请使用 force。`,
    );
  }

  const plans: Array<{
    serverName: string;
    filePath: string;
    existedBefore: boolean;
    content: string;
    previousContent: string | null;
    previousMode: number | null;
  }> = [];

  for (const server of servers) {
    const existing = scan.byId.get(server.name);
    let targetFilePath = path.join(resolvedDir, `${server.name}.json`);
    let existedBefore = false;
    let previousContent: string | null = null;
    let previousMode: number | null = null;

    if (existing) {
      targetFilePath = existing.filePath;
      existedBefore = true;
      previousContent = existing.rawContent;
      const existingStat = fs.lstatSync(targetFilePath);
      previousMode = existingStat.mode & 0o777;
      assertPathWritable(targetFilePath);
    } else {
      const collision = scan.filesByLowerName.get(
        `${server.name}.json`.toLowerCase(),
      );
      if (collision) {
        throw new McpConfigError(
          "INVALID_TARGET_CONFIG",
          `PI-Desktop servers 目录中已存在非同名服务占用的 ${server.name}.json，已拒绝覆盖`,
        );
      }
      const rawStat = fs.lstatSync(targetFilePath, { throwIfNoEntry: false });
      if (rawStat !== undefined) {
        throw new McpConfigError(
          "INVALID_TARGET_CONFIG",
          `PI-Desktop servers 目标路径冲突且非当前服务文件，已拒绝覆盖: ${server.name}.json`,
        );
      }
    }

    const merged = buildMergedPiDesktopServerContent(
      server,
      existing,
      restoredExtraFieldsByServerName?.get(server.name),
    );
    plans.push({
      serverName: server.name,
      filePath: targetFilePath,
      existedBefore,
      content: merged.content,
      previousContent,
      previousMode,
    });
  }

  const createdDir = !scan.exists;
  if (createdDir) {
    fs.mkdirSync(resolvedDir, { recursive: true });
  }

  const snapshots = new Map<
    string,
    { content: string | null; mode: number | null }
  >();
  try {
    for (const plan of plans) {
      snapshots.set(plan.filePath, {
        content: plan.previousContent,
        mode: plan.previousMode,
      });
      writePiDesktopServerFileAtomic(
        plan.filePath,
        plan.content,
        plan.existedBefore,
      );
    }

    const verifiedScan = scanPiDesktopMcpDirectory(resolvedDir);
    for (const plan of plans) {
      if (!verifiedScan.byId.has(plan.serverName)) {
        throw new McpConfigError(
          "TARGET_VERIFY_FAILED",
          `PI-Desktop 服务写入校验失败，目录中缺失 ${plan.serverName}`,
        );
      }
    }

    persist();

    const redactedMap: Record<string, Record<string, unknown>> = {};
    for (const [id, record] of verifiedScan.byId.entries()) {
      redactedMap[`${id}.json`] = redactPiDesktopMcpEntryObject(record.entry);
    }
    return {
      appliedServerNames: servers.map((server) => server.name),
      overwrittenServerNames,
      redactedContent: `${JSON.stringify({ servers: redactedMap }, null, 2)}\n`,
    };
  } catch (error) {
    rollbackPiDesktopSnapshots(snapshots);
    if (createdDir) {
      try {
        if (fs.readdirSync(resolvedDir).length === 0) {
          fs.rmdirSync(resolvedDir);
        }
      } catch {
        // Ignore cleanup failure when preserving original error.
      }
    }
    throw error;
  }
}

/**
 * 从 PI-Desktop `<agentsDir>/servers/` 目录移除指定服务文件，
 * 无损保留其他用户非托管服务文件，失败时原子恢复已删文件。
 *
 * @param params - 移除参数与持久化回调
 * @returns 移除结果与零明文脱敏摘要文本
 * @throws {McpConfigError} 目录缺失、只读、软链或损坏时抛出异常
 */
export function removePiDesktopMcpServersFromDir(params: {
  dirPath: string;
  serverNames: string[];
  persist: () => void;
}): PiDesktopDirectoryRemoveResult {
  const { dirPath, serverNames, persist } = params;
  const scan = scanPiDesktopMcpDirectory(dirPath);
  if (!scan.exists) {
    throw new McpConfigError(
      "TARGET_NOT_FOUND",
      `目标配置目录不存在: ${dirPath}`,
    );
  }
  const resolvedDir = path.resolve(dirPath);
  assertPathWritable(resolvedDir);

  const snapshots = new Map<
    string,
    { content: string | null; mode: number | null }
  >();
  const targetsToRemove: PiDesktopScannedServerFile[] = [];
  for (const name of serverNames) {
    assertNoDuplicatePiDesktopServerId(scan, name);
    const found = scan.byId.get(name);
    if (!found) {
      continue;
    }
    assertPathWritable(found.filePath);
    const stat = fs.lstatSync(found.filePath);
    if (stat.isSymbolicLink()) {
      throw new McpConfigError(
        "INVALID_TARGET_CONFIG",
        `目标服务文件为符号链接，已拒绝删除: ${name}`,
      );
    }
    snapshots.set(found.filePath, {
      content: found.rawContent,
      mode: stat.mode & 0o777,
    });
    targetsToRemove.push(found);
  }

  try {
    for (const target of targetsToRemove) {
      fs.unlinkSync(target.filePath);
    }
    const verifiedScan = scanPiDesktopMcpDirectory(resolvedDir);
    for (const name of serverNames) {
      if (verifiedScan.byId.has(name)) {
        throw new McpConfigError(
          "TARGET_VERIFY_FAILED",
          `PI-Desktop 服务移除校验失败，目录中仍残留 ${name}`,
        );
      }
    }
    persist();

    const redactedMap: Record<string, Record<string, unknown>> = {};
    for (const [id, record] of verifiedScan.byId.entries()) {
      redactedMap[`${id}.json`] = redactPiDesktopMcpEntryObject(record.entry);
    }
    return {
      removedServerNames: [...serverNames],
      redactedContent: `${JSON.stringify({ servers: redactedMap }, null, 2)}\n`,
    };
  } catch (error) {
    rollbackPiDesktopSnapshots(snapshots);
    throw error;
  }
}

/**
 * 识别单个 PI-Desktop 服务 JSON 对象（供桌面粘贴与单文件 CLI 导入与目录扫描保持统一语义）。
 *
 * @param parsed - 已解析的 JSON 根对象
 * @returns 命中时返回 `{ id, entry }`，否则返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function matchSinglePiDesktopServerJson(
  parsed: unknown,
): { id: string; entry: Record<string, unknown> } | null {
  if (!isPlainObject(parsed)) {
    return null;
  }
  if (
    Object.prototype.hasOwnProperty.call(parsed, "mcpServers") ||
    Object.prototype.hasOwnProperty.call(parsed, "mcp") ||
    Object.prototype.hasOwnProperty.call(parsed, "servers") ||
    Object.prototype.hasOwnProperty.call(parsed, "context_servers")
  ) {
    return null;
  }
  if (
    !isValidPiDesktopMcpSchemaObject(parsed) ||
    !isValidPiDesktopServerId(parsed.id as string)
  ) {
    return null;
  }
  const transport = parsed.transport as string;
  if (transport !== "stdio" && transport !== "http") {
    return null;
  }
  return {
    id: parsed.id as string,
    entry: structuredClone(parsed),
  };
}
