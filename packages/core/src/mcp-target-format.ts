import { parse as parseToml } from "smol-toml";
import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import {
  assertValidMcpJsonTargetConfig,
  buildMcpConfigPreview,
  getMcpJsonServerEntries,
  getMcpTargetEntryObject,
  listMcpServerNamesInJson,
  listMcpServerNamesInToml,
  McpConfigError,
  mergeMcpServersJson,
  mergeMcpToml,
  parseMcpJsonConfigContent,
  redactMcpConfigContent,
  removeCodexMcpTomlServers,
  removeMcpServersFromJson,
} from "@prompthub/shared/utils/mcp-config";
import {
  buildAlmaMcpPreview,
  isAlmaMcpTarget,
  listMcpServerNamesInAlmaJson,
  mergeAlmaMcpJson,
  readAlmaMcpEntryObject,
  redactAlmaMcpJsonContent,
  removeAlmaMcpJsonServers,
  toAlmaMcpEntryObject,
} from "./mcp-alma-json";
import {
  buildCrushMcpPreview,
  isCrushMcpTarget,
  listMcpServerNamesInCrushJson,
  mergeCrushMcpJson,
  readCrushMcpEntryObject,
  redactCrushMcpJsonContent,
  removeCrushMcpJsonServers,
  toCrushMcpEntryObject,
} from "./mcp-crush-json";
import {
  buildMiniMaxMcpPreview,
  isMiniMaxCodeMcpTarget,
  listMcpServerNamesInMiniMaxJson,
  mergeMiniMaxMcpJson,
  readMiniMaxMcpEntryObject,
  redactMiniMaxMcpJsonContent,
  removeMiniMaxMcpJsonServers,
  toMiniMaxMcpEntryObject,
} from "./mcp-minimax-json";
import {
  buildPiDesktopMcpPreview,
  isPiDesktopMcpTarget,
  toPiDesktopMcpEntryObject,
} from "./mcp-pi-desktop-dir";
import {
  buildDevecoMcpPreview,
  isDevecoMcpTarget,
  listMcpServerNamesInDevecoJson,
  mergeDevecoMcpJson,
  readDevecoMcpEntryObject,
  redactDevecoMcpJsonContent,
  removeDevecoMcpJsonServers,
  toDevecoMcpEntryObject,
} from "./mcp-deveco-json";
import {
  buildDevinMcpPreview,
  isDevinMcpTarget,
  listMcpServerNamesInDevinJson,
  mergeDevinMcpJson,
  readDevinMcpEntryObject,
  redactDevinMcpJsonContent,
  removeDevinMcpJsonServers,
  toDevinMcpEntryObject,
} from "./mcp-devin-json";
import {
  buildDroidMcpPreview,
  isDroidMcpTarget,
  listMcpServerNamesInDroidJson,
  mergeDroidMcpJson,
  readDroidMcpEntryObject,
  redactDroidMcpJsonContent,
  removeDroidMcpJsonServers,
  toDroidMcpEntryObject,
} from "./mcp-droid-json";
import {
  buildDshMcpPreview,
  isDshMcpTarget,
  listMcpServerNamesInDshYaml,
  mergeDshMcpYaml,
  readDshMcpEntryObject,
  redactDshMcpYamlContent,
  removeDshMcpYamlServers,
  toDshMcpEntryObject,
} from "./mcp-dsh-yaml";
import {
  buildGooseMcpPreview,
  hasGooseMcpServerKey,
  isGooseMcpTarget,
  listMcpServerNamesInGooseYaml,
  mergeGooseMcpYaml,
  readGooseMcpEntryObject,
  redactGooseMcpYamlContent,
  removeGooseMcpYamlServers,
  toGooseMcpEntryObject,
} from "./mcp-goose-yaml";
import {
  buildHermesMcpPreview,
  isHermesMcpTarget,
  listMcpServerNamesInHermesYaml,
  mergeHermesMcpYaml,
  readHermesMcpEntryObject,
  redactHermesMcpYamlContent,
  removeHermesMcpYamlServers,
  toHermesMcpEntryObject,
} from "./mcp-hermes-yaml";
import {
  buildTraeMcpPreview,
  isTraeMcpTarget,
  listMcpServerNamesInTraeJsonc,
  mergeTraeMcpJsonc,
  readTraeMcpEntryObject,
  redactTraeMcpJsoncContent,
  removeTraeMcpJsoncServers,
  toTraeMcpEntryObject,
} from "./mcp-trae-jsonc";
import {
  buildZedMcpPreview,
  isZedMcpTarget,
  listMcpServerNamesInZedJsonc,
  mergeZedMcpJsonc,
  readZedMcpEntryObject,
  redactZedMcpJsoncContent,
  removeZedMcpJsoncServers,
  toZedMcpEntryObject,
} from "./mcp-zed-jsonc";
import { splitLeadingUtf8Bom } from "./mcp-target-projection";

/**
 * 判断目标是否使用 TOML 格式（`codex` / `custom-toml` / `grok`）。
 *
 * @param target - MCP 分发目标类型
 * @returns 是否为 TOML 目标
 * @throws {never} 本函数不主动抛出异常
 */
export function isTomlMcpTarget(
  target: McpTargetKind,
): target is Extract<
  McpTargetKind,
  "codex" | "custom-toml" | "grok" | "grok-app"
> {
  return (
    target === "codex" ||
    target === "custom-toml" ||
    target === "grok" ||
    target === "grok-app"
  );
}

/**
 * 写前/读前使用标准 `smol-toml` 解析器校验已有非空 TOML 配置文件语法，
 * 损坏 TOML 或非法 `mcp_servers` 结构一律 fail-closed 抛错拒写，且不回显可能含密钥的原文件片段。
 *
 * @param existingContent - 现有 TOML 配置文本
 * @returns 无返回值
 * @throws {McpConfigError} 当 TOML 语法损坏或 `mcp_servers` 非表映射时抛出 `INVALID_TARGET_CONFIG`
 */
export function assertValidTomlMcpConfig(existingContent: string): void {
  const { body } = splitLeadingUtf8Bom(existingContent);
  if (body.trim().length === 0) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = parseToml(body);
  } catch (error) {
    let firstLine = "TOML parse error";
    if (error instanceof Error) {
      const candidate = error.message.split(/\r?\n/)[0]?.trim();
      if (candidate) {
        firstLine = candidate;
      }
    }
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      `目标 TOML 配置文件语法损坏，已拒绝读写以保护原文件: ${firstLine}`,
    );
  }
  if (
    parsed !== null &&
    typeof parsed === "object" &&
    "mcp_servers" in parsed
  ) {
    const servers = (parsed as Record<string, unknown>).mcp_servers;
    if (
      servers !== undefined &&
      (typeof servers !== "object" || servers === null || Array.isArray(servers))
    ) {
      throw new McpConfigError(
        "INVALID_TARGET_CONFIG",
        "目标 TOML 配置文件的 mcp_servers 必须为对象表",
      );
    }
  }
}

/**
 * 列出目标配置文件中已存在的 MCP 服务名称（统一分派 JSON / TOML / DSH YAML / Hermes YAML）。
 *
 * @param target - MCP 分发目标类型
 * @param existingContent - 现有配置文件文本
 * @returns 服务名列表
 * @throws {Error} 当目标文件格式损坏时抛出异常
 */
/**
 * 判断目标配置文本中是否存在指定服务名的原始键（包含值为数组、字符串、布尔、null 等非对象条目），
 * 用于暂停/恢复防冲突保护区分「键缺失」与「同名键存在但不可比较」。
 *
 * @param target - MCP 分发目标类型
 * @param content - 目标配置文件文本
 * @param serverName - 服务名
 * @returns 是否存在同名键
 * @throws {McpConfigError} 当目标文件语法或根容器结构非法时抛出异常
 */
export function hasTargetMcpServerKey(
  target: McpTargetKind,
  content: string,
  serverName: string,
): boolean {
  if (isDshMcpTarget(target)) {
    return listMcpServerNamesInDshYaml(content).includes(serverName);
  }
  if (isHermesMcpTarget(target)) {
    return listMcpServerNamesInHermesYaml(content).includes(serverName);
  }
  if (isGooseMcpTarget(target)) {
    return hasGooseMcpServerKey(content, serverName);
  }
  if (isTomlMcpTarget(target)) {
    assertValidTomlMcpConfig(content);
    const { body } = splitLeadingUtf8Bom(content);
    if (body.trim().length === 0) {
      return false;
    }
    const parsed = parseToml(body) as Record<string, unknown>;
    const servers = parsed.mcp_servers;
    return (
      Boolean(servers) &&
      typeof servers === "object" &&
      !Array.isArray(servers) &&
      Object.prototype.hasOwnProperty.call(servers, serverName)
    );
  }
  const { body } = splitLeadingUtf8Bom(content);
  if (body.trim().length === 0) {
    return false;
  }
  const parsed = parseMcpJsonConfigContent(body);
  if (isCrushMcpTarget(target)) {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const servers = (parsed as Record<string, unknown>).mcp;
    return (
      Boolean(servers) &&
      typeof servers === "object" &&
      !Array.isArray(servers) &&
      Object.prototype.hasOwnProperty.call(servers, serverName)
    );
  }
  const root = assertValidMcpJsonTargetConfig(parsed, target);
  const entries = getMcpJsonServerEntries(root, target);
  return (
    entries !== undefined &&
    Object.prototype.hasOwnProperty.call(entries, serverName)
  );
}

export function listTargetMcpServerNames(
  target: McpTargetKind,
  existingContent: string,
): string[] {
  if (existingContent.trim().length === 0) {
    return [];
  }
  if (isDshMcpTarget(target)) {
    return listMcpServerNamesInDshYaml(existingContent);
  }
  if (isHermesMcpTarget(target)) {
    return listMcpServerNamesInHermesYaml(existingContent);
  }
  if (isGooseMcpTarget(target)) {
    return listMcpServerNamesInGooseYaml(existingContent);
  }
  if (isDevinMcpTarget(target)) {
    return listMcpServerNamesInDevinJson(existingContent);
  }
  if (isDroidMcpTarget(target)) {
    return listMcpServerNamesInDroidJson(existingContent);
  }
  if (isAlmaMcpTarget(target)) {
    return listMcpServerNamesInAlmaJson(existingContent);
  }
  if (isCrushMcpTarget(target)) {
    return listMcpServerNamesInCrushJson(existingContent);
  }
  if (isMiniMaxCodeMcpTarget(target)) {
    return listMcpServerNamesInMiniMaxJson(existingContent);
  }
  if (isDevecoMcpTarget(target)) {
    return listMcpServerNamesInDevecoJson(existingContent);
  }
  if (isTraeMcpTarget(target)) {
    return listMcpServerNamesInTraeJsonc(existingContent);
  }
  if (isZedMcpTarget(target)) {
    return listMcpServerNamesInZedJsonc(existingContent);
  }
  if (isTomlMcpTarget(target)) {
    assertValidTomlMcpConfig(existingContent);
    const { body } = splitLeadingUtf8Bom(existingContent);
    return listMcpServerNamesInToml(body);
  }
  const parsed = assertValidMcpJsonTargetConfig(
    parseMcpJsonConfigContent(existingContent),
    target,
  );
  return listMcpServerNamesInJson(parsed, target);
}

/**
 * 获取目标平台与落盘格式完全一致的 MCP 条目对象，用于计算同步基线摘要。
 *
 * @param target - MCP 分发目标类型
 * @param server - MCP 服务配置
 * @returns 与目标落盘格式一致的条目对象
 * @throws {Error} 当 DSH 等目标配置校验失败时抛出异常
 */
export function getTargetMcpEntryObject(
  target: McpTargetKind,
  server: McpServerConfig,
): Record<string, unknown> {
  if (isDshMcpTarget(target)) {
    return toDshMcpEntryObject(server, false);
  }
  if (isHermesMcpTarget(target)) {
    return toHermesMcpEntryObject(server, false);
  }
  if (isGooseMcpTarget(target)) {
    return toGooseMcpEntryObject(server, false, false);
  }
  if (isDevinMcpTarget(target)) {
    return toDevinMcpEntryObject(server, false);
  }
  if (isDroidMcpTarget(target)) {
    return toDroidMcpEntryObject(server, false);
  }
  if (isAlmaMcpTarget(target)) {
    return toAlmaMcpEntryObject(server, false);
  }
  if (isCrushMcpTarget(target)) {
    return toCrushMcpEntryObject(server, false);
  }
  if (isMiniMaxCodeMcpTarget(target)) {
    return toMiniMaxMcpEntryObject(server, false);
  }
  if (isDevecoMcpTarget(target)) {
    return toDevecoMcpEntryObject(server, false);
  }
  if (isPiDesktopMcpTarget(target)) {
    return toPiDesktopMcpEntryObject(server, false);
  }
  if (isTraeMcpTarget(target)) {
    return toTraeMcpEntryObject(server, false);
  }
  if (isZedMcpTarget(target)) {
    return toZedMcpEntryObject(server, false);
  }
  return getMcpTargetEntryObject(target, server);
}

/**
 * 读取 YAML 目标中指定服务名的配置对象（非 YAML 目标返回 `undefined` 交由调用方走 TOML/JSON 路径）。
 *
 * @param target - MCP 分发目标类型
 * @param content - 目标文件文本
 * @param serverName - 服务名
 * @returns 配置对象、`null`（不存在）或 `undefined`（非 YAML 目标）
 * @throws {Error} 当 YAML 语法损坏时抛出异常
 */
export function readYamlTargetMcpEntryObject(
  target: McpTargetKind,
  content: string,
  serverName: string,
): Record<string, unknown> | null | undefined {
  if (isDshMcpTarget(target)) {
    return readDshMcpEntryObject(content, serverName);
  }
  if (isHermesMcpTarget(target)) {
    return readHermesMcpEntryObject(content, serverName);
  }
  if (isGooseMcpTarget(target)) {
    return readGooseMcpEntryObject(content, serverName);
  }
  if (isDevinMcpTarget(target)) {
    return readDevinMcpEntryObject(content, serverName);
  }
  if (isDroidMcpTarget(target)) {
    return readDroidMcpEntryObject(content, serverName);
  }
  if (isAlmaMcpTarget(target)) {
    return readAlmaMcpEntryObject(content, serverName);
  }
  if (isCrushMcpTarget(target)) {
    return readCrushMcpEntryObject(content, serverName);
  }
  if (isMiniMaxCodeMcpTarget(target)) {
    return readMiniMaxMcpEntryObject(content, serverName);
  }
  if (isDevecoMcpTarget(target)) {
    return readDevecoMcpEntryObject(content, serverName);
  }
  if (isTraeMcpTarget(target)) {
    return readTraeMcpEntryObject(content, serverName);
  }
  if (isZedMcpTarget(target)) {
    return readZedMcpEntryObject(content, serverName);
  }
  return undefined;
}

/**
 * 生成指定 MCP 目标的配置预览文本（自动对明文凭据脱敏）。
 *
 * @param target - MCP 分发目标类型
 * @param servers - 待预览服务列表
 * @returns 脱敏配置预览文本
 * @throws {Error} 当服务配置不满足目标约束时抛出异常
 */
export function buildTargetMcpPreview(
  target: McpTargetKind,
  servers: McpServerConfig[],
): string {
  if (isDshMcpTarget(target)) {
    return buildDshMcpPreview(servers);
  }
  if (isHermesMcpTarget(target)) {
    return buildHermesMcpPreview(servers);
  }
  if (isGooseMcpTarget(target)) {
    return buildGooseMcpPreview(servers);
  }
  if (isDevinMcpTarget(target)) {
    return buildDevinMcpPreview(servers);
  }
  if (isDroidMcpTarget(target)) {
    return buildDroidMcpPreview(servers);
  }
  if (isAlmaMcpTarget(target)) {
    return buildAlmaMcpPreview(servers);
  }
  if (isCrushMcpTarget(target)) {
    return buildCrushMcpPreview(servers);
  }
  if (isMiniMaxCodeMcpTarget(target)) {
    return buildMiniMaxMcpPreview(servers);
  }
  if (isDevecoMcpTarget(target)) {
    return buildDevecoMcpPreview(servers);
  }
  if (isPiDesktopMcpTarget(target)) {
    return buildPiDesktopMcpPreview(servers);
  }
  if (isTraeMcpTarget(target)) {
    return buildTraeMcpPreview(servers);
  }
  if (isZedMcpTarget(target)) {
    return buildZedMcpPreview(servers);
  }
  return buildMcpConfigPreview(target, servers);
}

/**
 * 将选中 MCP 服务合并写入目标配置文本（支持 JSON / TOML / DSH YAML / Hermes YAML）。
 *
 * @param target - MCP 分发目标类型
 * @param existingContent - 现有配置文件文本
 * @param servers - 待写入服务列表
 * @param forceOverwriteNames - 强制覆盖模式下的冲突服务名
 * @returns 合并后的目标配置文本
 * @throws {Error} 当原配置损坏或目标校验失败时抛出异常
 */
export function mergeTargetMcpContent(
  target: McpTargetKind,
  existingContent: string,
  servers: McpServerConfig[],
  forceOverwriteNames: string[],
  restoredExtraFieldsByServerName?: ReadonlyMap<string, Record<string, unknown>>,
): string {
  if (isDshMcpTarget(target)) {
    return mergeDshMcpYaml(existingContent, servers);
  }
  if (isHermesMcpTarget(target)) {
    return mergeHermesMcpYaml(existingContent, servers);
  }
  if (isGooseMcpTarget(target)) {
    return mergeGooseMcpYaml(
      existingContent,
      servers,
      restoredExtraFieldsByServerName,
    );
  }
  if (isDevinMcpTarget(target)) {
    return mergeDevinMcpJson(
      existingContent,
      servers,
      restoredExtraFieldsByServerName,
    );
  }
  if (isDroidMcpTarget(target)) {
    return mergeDroidMcpJson(
      existingContent,
      servers,
      restoredExtraFieldsByServerName,
    );
  }
  if (isAlmaMcpTarget(target)) {
    return mergeAlmaMcpJson(
      existingContent,
      servers,
      restoredExtraFieldsByServerName,
    );
  }
  if (isCrushMcpTarget(target)) {
    return mergeCrushMcpJson(
      existingContent,
      servers,
      restoredExtraFieldsByServerName,
    );
  }
  if (isMiniMaxCodeMcpTarget(target)) {
    return mergeMiniMaxMcpJson(
      existingContent,
      servers,
      restoredExtraFieldsByServerName,
    );
  }
  if (isDevecoMcpTarget(target)) {
    return mergeDevecoMcpJson(
      existingContent,
      servers,
      restoredExtraFieldsByServerName,
    );
  }
  if (isTraeMcpTarget(target)) {
    return mergeTraeMcpJsonc(existingContent, servers);
  }
  if (isZedMcpTarget(target)) {
    return mergeZedMcpJsonc(
      existingContent,
      servers,
      restoredExtraFieldsByServerName,
    );
  }
  if (isTomlMcpTarget(target)) {
    assertValidTomlMcpConfig(existingContent);
    const { bom, body } = splitLeadingUtf8Bom(existingContent);
    let base = body;
    if (forceOverwriteNames.length > 0) {
      base = removeCodexMcpTomlServers(body, forceOverwriteNames);
    }
    const merged = `${bom}${mergeMcpToml(base, target, servers)}`;
    assertValidTomlMcpConfig(merged);
    return merged;
  }

  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsed = assertValidMcpJsonTargetConfig(
    parseMcpJsonConfigContent(body),
    target,
  );
  return `${bom}${JSON.stringify(
    mergeMcpServersJson(parsed, target, servers),
    null,
    2,
  )}\n`;
}

/**
 * 从目标配置文本中移除指定 MCP 服务名称，保留无关旁项配置。
 *
 * @param target - MCP 分发目标类型
 * @param existingContent - 现有配置文件文本
 * @param serverNames - 待移除服务名数组
 * @returns 移除后的配置文本
 * @throws {Error} 当原配置损坏时抛出异常
 */
export function removeTargetMcpServers(
  target: McpTargetKind,
  existingContent: string,
  serverNames: string[],
): string {
  if (isDshMcpTarget(target)) {
    return removeDshMcpYamlServers(existingContent, serverNames);
  }
  if (isHermesMcpTarget(target)) {
    return removeHermesMcpYamlServers(existingContent, serverNames);
  }
  if (isGooseMcpTarget(target)) {
    return removeGooseMcpYamlServers(existingContent, serverNames);
  }
  if (isDevinMcpTarget(target)) {
    return removeDevinMcpJsonServers(existingContent, serverNames);
  }
  if (isDroidMcpTarget(target)) {
    return removeDroidMcpJsonServers(existingContent, serverNames);
  }
  if (isAlmaMcpTarget(target)) {
    return removeAlmaMcpJsonServers(existingContent, serverNames);
  }
  if (isCrushMcpTarget(target)) {
    return removeCrushMcpJsonServers(existingContent, serverNames);
  }
  if (isMiniMaxCodeMcpTarget(target)) {
    return removeMiniMaxMcpJsonServers(existingContent, serverNames);
  }
  if (isDevecoMcpTarget(target)) {
    return removeDevecoMcpJsonServers(existingContent, serverNames);
  }
  if (isTraeMcpTarget(target)) {
    return removeTraeMcpJsoncServers(existingContent, serverNames);
  }
  if (isZedMcpTarget(target)) {
    return removeZedMcpJsoncServers(existingContent, serverNames);
  }
  if (isTomlMcpTarget(target)) {
    assertValidTomlMcpConfig(existingContent);
    const { bom, body } = splitLeadingUtf8Bom(existingContent);
    return `${bom}${removeCodexMcpTomlServers(body, serverNames)}`;
  }

  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const parsed = assertValidMcpJsonTargetConfig(
    parseMcpJsonConfigContent(body),
    target,
  );
  return `${bom}${JSON.stringify(
    removeMcpServersFromJson(parsed, target, serverNames),
    null,
    2,
  )}\n`;
}

/**
 * 对目标配置文本执行明文凭据脱敏返回给调用方。
 *
 * @param target - MCP 分发目标类型
 * @param content - 已生成的目标配置文本
 * @returns 脱敏文本
 * @throws {never} 本函数不主动抛出异常
 */
export function redactTargetMcpContent(
  target: McpTargetKind,
  content: string,
): string {
  if (isDshMcpTarget(target)) {
    return redactDshMcpYamlContent(content);
  }
  if (isHermesMcpTarget(target)) {
    return redactHermesMcpYamlContent(content);
  }
  if (isGooseMcpTarget(target)) {
    return redactGooseMcpYamlContent(content);
  }
  if (isDevinMcpTarget(target)) {
    return redactDevinMcpJsonContent(content);
  }
  if (isDroidMcpTarget(target)) {
    return redactDroidMcpJsonContent(content);
  }
  if (isAlmaMcpTarget(target)) {
    return redactAlmaMcpJsonContent(content);
  }
  if (isCrushMcpTarget(target)) {
    return redactCrushMcpJsonContent(content);
  }
  if (isMiniMaxCodeMcpTarget(target)) {
    return redactMiniMaxMcpJsonContent(content);
  }
  if (isDevecoMcpTarget(target)) {
    return redactDevecoMcpJsonContent(content);
  }
  if (isTraeMcpTarget(target)) {
    return redactTraeMcpJsoncContent(content);
  }
  if (isZedMcpTarget(target)) {
    return redactZedMcpJsoncContent(content);
  }

  const { bom, body } = splitLeadingUtf8Bom(content);
  return `${bom}${redactMcpConfigContent(target, body)}`;
}
