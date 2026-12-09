import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import type { McpServerConfig, McpTargetKind } from "@prompthub/shared/types/mcp";
import { McpConfigError } from "@prompthub/shared/utils/mcp-config";

import { splitLeadingUtf8Bom } from "./mcp-target-projection";
import {
  DSH_MANAGED_INSERT_MARK,
  DSH_MCP_PLUGIN_NAME,
  discoverDshMcpConfigPath,
  discoverDshPatchFiles,
  getNodeEndLineExclusive,
  getNodeRange,
  getYamlMapEntry,
  getYamlMapPair,
  isYamlDocumentStart,
  lineNumberAtOffset,
  redactDshMcpYamlContent,
  renderDshInsertBlock,
  toDshMcpEntryObject,
} from "./mcp-dsh-yaml-render";

export {
  DSH_MANAGED_INSERT_MARK,
  DSH_MCP_PLUGIN_NAME,
  discoverDshMcpConfigPath,
  discoverDshPatchFiles,
  redactDshMcpYamlContent,
  toDshMcpEntryObject,
};

interface DshPatchBlocks {
  head: string[];
  items: string[][];
}

interface DshMcpRowLocation {
  itemIndex: number;
  fromLine: number;
  toLine: number;
  blockEndExclusive: number;
  alone: boolean;
  removeInsertKeyOnly: boolean;
  managed: boolean;
  config: Record<string, unknown>;
}

/**
 * 判断目标类型是否为 DeepSeek Harness (`cordis.patch.yml`)。
 *
 * @param target - MCP 分发目标类型
 * @returns 是否为 `deepseek-harness`
 * @throws {never} 本函数不主动抛出异常
 */
export function isDshMcpTarget(
  target: McpTargetKind,
): target is Extract<McpTargetKind, "deepseek-harness"> {
  return target === "deepseek-harness";
}

/**
 * 将 `cordis.patch.yml`（或旧版 `config.yaml`）拆分为文档头与顶层块列表条目，
 * 以便无损保留用户原注释、`---`、兄弟插件与 `!!js` 表达式。
 *
 * @param content - 原始 YAML 文本
 * @returns 文档头行数组与顶层条目行块数组
 * @throws {McpConfigError} 当 YAML 语法损坏或根节点不是补丁列表时抛出 `INVALID_TARGET_CONFIG`
 */
function splitDshPatchBlocks(content: string): DshPatchBlocks {
  const { body } = splitLeadingUtf8Bom(content);
  const normalized = body.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  const blocks: DshPatchBlocks = { head: [], items: [] };
  if (normalized.trim().length === 0) {
    return blocks;
  }

  let opened = false;
  for (const line of normalized.split("\n")) {
    const trimmed = line.trim();
    if (line.startsWith("- ") || line === "-") {
      blocks.items.push([line]);
      continue;
    }
    if (blocks.items.length === 0) {
      const marker = isYamlDocumentStart(line) && !opened;
      if (
        trimmed.length > 0 &&
        !trimmed.startsWith("#") &&
        trimmed !== "[]" &&
        !marker
      ) {
        throw new McpConfigError(
          "INVALID_TARGET_CONFIG",
          "DeepSeek Harness 补丁文件必须为 YAML 列表格式",
        );
      }
      if (trimmed.length > 0 && !trimmed.startsWith("#")) {
        opened = true;
      }
      if (trimmed !== "[]") {
        blocks.head.push(line);
      }
      continue;
    }
    if (trimmed.length > 0 && !trimmed.startsWith("#") && !line.startsWith(" ")) {
      throw new McpConfigError(
        "INVALID_TARGET_CONFIG",
        "DeepSeek Harness 补丁文件包含无法解析的顶层结构",
      );
    }
    blocks.items[blocks.items.length - 1].push(line);
  }

  for (const itemLines of blocks.items) {
    const doc = parseDocument(itemLines.join("\n"));
    if (doc.errors.length > 0) {
      throw new McpConfigError(
        "INVALID_TARGET_CONFIG",
        `DeepSeek Harness 补丁 YAML 语法损坏: ${doc.errors[0].message}`,
      );
    }
  }

  return blocks;
}

/**
 * 扫描补丁列表中全部顶层 `- insert:` 下的 `@deepseek-ai/dsh-mcp-client` 服务行，
 * 并以 AST 范围精确记录单块/单行的起止边界，保护尾部注释与同级补丁字段（含 `!!js`）。
 *
 * @param blocks - 已拆分的补丁块
 * @returns 按 `serverName` 索引的行定位与配置映射
 * @throws {never} 本函数不主动抛出异常
 */
function collectDshMcpRows(blocks: DshPatchBlocks): Map<string, DshMcpRowLocation> {
  const rows = new Map<string, DshMcpRowLocation>();
  for (let itemIndex = 0; itemIndex < blocks.items.length; itemIndex += 1) {
    const itemLines = blocks.items[itemIndex];
    const itemText = itemLines.join("\n");
    const doc = parseDocument(itemText);
    if (doc.errors.length > 0 || !isSeq(doc.contents) || doc.contents.items.length !== 1) {
      continue;
    }
    const patchNode = doc.contents.items[0];
    if (!isMap(patchNode) || getYamlMapEntry(patchNode, "id") !== undefined) {
      continue;
    }
    const insertPair = getYamlMapPair(patchNode, "insert");
    if (!insertPair || !isSeq(insertPair.value)) {
      continue;
    }
    const insertNode = insertPair.value;
    const insertKeyRange = getNodeRange(insertPair.key);
    let insertKeyLine = 0;
    if (insertKeyRange && insertKeyRange.length > 0) {
      insertKeyLine = lineNumberAtOffset(itemText, insertKeyRange[0]);
    }
    let blockEndExclusive = getNodeEndLineExclusive(itemText, patchNode.range);
    if (blockEndExclusive <= 0 || blockEndExclusive > itemLines.length) {
      blockEndExclusive = itemLines.length;
    }

    const rowCount = insertNode.items.length;
    const hasSiblingPatchKeys = patchNode.items.length > 1;
    const managed =
      !hasSiblingPatchKeys && itemLines[0].trim() === DSH_MANAGED_INSERT_MARK;

    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
      const rowNode = insertNode.items[rowIndex];
      if (!isMap(rowNode)) {
        continue;
      }
      const pluginNode = getYamlMapEntry(rowNode, "name");
      const configNode = getYamlMapEntry(rowNode, "config");
      if (
        !isScalar(pluginNode) ||
        String(pluginNode.value) !== DSH_MCP_PLUGIN_NAME ||
        !isMap(configNode)
      ) {
        continue;
      }
      const serverNameNode = getYamlMapEntry(configNode, "serverName");
      if (!isScalar(serverNameNode)) {
        continue;
      }
      const serverName = String(serverNameNode.value ?? "").trim();
      if (serverName.length === 0) {
        continue;
      }

      const alone = rowCount === 1 && !hasSiblingPatchKeys;
      const removeInsertKeyOnly = rowCount === 1 && hasSiblingPatchKeys;
      let fromLine = -1;
      let toLine = -1;

      if (alone) {
        fromLine = 0;
        toLine = blockEndExclusive;
      } else if (removeInsertKeyOnly) {
        fromLine = insertKeyLine;
        toLine = getNodeEndLineExclusive(itemText, insertNode.range);
        if (fromLine < 0 || toLine <= fromLine) {
          fromLine = -1;
          toLine = -1;
        }
      } else {
        if (Array.isArray(rowNode.range)) {
          fromLine = lineNumberAtOffset(itemText, rowNode.range[0]);
          toLine = getNodeEndLineExclusive(itemText, rowNode.range);
        }
        let sharesLineWithNeighbor = fromLine <= insertKeyLine;
        if (!sharesLineWithNeighbor && rowIndex > 0) {
          const prevRange = getNodeRange(insertNode.items[rowIndex - 1]);
          const prevEnd = getNodeEndLineExclusive(itemText, prevRange);
          if (prevEnd > fromLine) {
            sharesLineWithNeighbor = true;
          }
        }
        if (!sharesLineWithNeighbor && rowIndex + 1 < rowCount) {
          const nextRange = getNodeRange(insertNode.items[rowIndex + 1]);
          if (nextRange && nextRange.length > 0) {
            const nextStart = lineNumberAtOffset(itemText, nextRange[0]);
            if (nextStart < toLine) {
              sharesLineWithNeighbor = true;
            }
          }
        }
        if (sharesLineWithNeighbor || fromLine <= 0 || toLine <= fromLine) {
          fromLine = -1;
          toLine = -1;
        }
      }

      const rawConfig = configNode.toJSON();
      let configObj: Record<string, unknown> = {};
      if (rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig)) {
        configObj = rawConfig as Record<string, unknown>;
      }
      rows.set(serverName, {
        itemIndex,
        fromLine,
        toLine,
        blockEndExclusive,
        alone,
        removeInsertKeyOnly,
        managed,
        config: configObj,
      });
    }
  }
  return rows;
}

/**
 * 将补丁块序列化回完整 YAML 文本；若移除后无任何条目则写入 `[]\n`。
 *
 * @param blocks - 补丁块对象
 * @returns YAML 文本
 * @throws {never} 本函数不主动抛出异常
 */
function serializeDshPatchBlocks(blocks: DshPatchBlocks): string {
  const output: string[] = [...blocks.head];
  for (const itemLines of blocks.items) {
    output.push(...itemLines);
  }
  if (blocks.items.length === 0) {
    output.push("[]");
  }
  return `${output.join("\n")}\n`;
}

/**
 * 保留被移除独占块之后的尾部注释与空行，避免误删紧随其后的用户注释。
 *
 * @param blocks - 补丁块对象
 * @param itemIndex - 被移除块在 `blocks.items` 中的原索引
 * @param trailing - 尾部注释与空行数组
 * @returns 无返回值
 * @throws {never} 本函数不主动抛出异常
 */
function preserveTrailingLines(
  blocks: DshPatchBlocks,
  itemIndex: number,
  trailing: string[],
): void {
  if (trailing.length === 0) {
    return;
  }
  if (itemIndex > 0 && blocks.items[itemIndex - 1]) {
    blocks.items[itemIndex - 1].push(...trailing);
    return;
  }
  blocks.head.push(...trailing);
}

/**
 * 从补丁块中精确剔除单条 `@deepseek-ai/dsh-mcp-client` 服务行，
 * 严格保留后续用户注释、兄弟插件及同级补丁字段（含 `!!js` 表达式）。
 *
 * @param blocks - 补丁块对象
 * @param row - 定位信息
 * @param serverName - 服务名
 * @returns 无返回值
 * @throws {McpConfigError} 当该服务与其他插件挤在同一行流式写法无法无损拆分时抛出异常
 */
function takeDshRow(
  blocks: DshPatchBlocks,
  row: DshMcpRowLocation,
  serverName: string,
): void {
  if (row.alone) {
    const itemLines = blocks.items[row.itemIndex];
    const trailing = itemLines.slice(row.blockEndExclusive);
    blocks.items.splice(row.itemIndex, 1);
    preserveTrailingLines(blocks, row.itemIndex, trailing);
    return;
  }
  if (row.fromLine < 0 || row.toLine <= row.fromLine) {
    throw new McpConfigError(
      "INVALID_TARGET_CONFIG",
      `DeepSeek Harness 补丁中的服务 "${serverName}" 采用单行流式写法，请手动移除后再同步`,
    );
  }
  const itemLines = blocks.items[row.itemIndex];
  const removedLeadingDash =
    row.removeInsertKeyOnly && row.fromLine === 0 && itemLines[0].startsWith("-");
  itemLines.splice(row.fromLine, row.toLine - row.fromLine);
  if (removedLeadingDash) {
    for (let i = 0; i < itemLines.length; i += 1) {
      const trimmed = itemLines[i].trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) {
        continue;
      }
      if (itemLines[i].startsWith("  ")) {
        itemLines[i] = `- ${itemLines[i].slice(2)}`;
      }
      break;
    }
  }
}

/**
 * 列出 DeepSeek Harness 补丁文件中已存在的全部 MCP 服务名。
 *
 * @param content - 补丁文件文本
 * @returns 服务名数组
 * @throws {McpConfigError} 当补丁文件 YAML 语法损坏时抛出异常
 */
export function listMcpServerNamesInDshYaml(content: string): string[] {
  const blocks = splitDshPatchBlocks(content);
  return [...collectDshMcpRows(blocks).keys()];
}

/**
 * 读取 DeepSeek Harness 补丁文件中全部 MCP 服务的名称与配置映射。
 *
 * @param content - 补丁文件文本
 * @returns `serverName -> config` 映射对象
 * @throws {McpConfigError} 当补丁文件 YAML 语法损坏时抛出异常
 */
export function readAllDshMcpEntries(
  content: string,
): Record<string, Record<string, unknown>> {
  const blocks = splitDshPatchBlocks(content);
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, row] of collectDshMcpRows(blocks).entries()) {
    result[name] = row.config;
  }
  return result;
}

/**
 * 读取 DeepSeek Harness 补丁文件中指定 MCP 服务的 `config` 对象。
 *
 * @param content - 补丁文件文本
 * @param serverName - 服务名
 * @returns 配置对象或 `null`
 * @throws {McpConfigError} 当补丁文件 YAML 语法损坏时抛出异常
 */
export function readDshMcpEntryObject(
  content: string,
  serverName: string,
): Record<string, unknown> | null {
  const blocks = splitDshPatchBlocks(content);
  const row = collectDshMcpRows(blocks).get(serverName);
  if (!row) {
    return null;
  }
  return row.config;
}

/**
 * 将选中的 MCP 服务以块级 `- insert: # prompthub` 合并写入 DeepSeek Harness 补丁文件，
 * 严格保留用户既有 YAML 补丁条目、注释、兄弟插件及 `!!js` 表达式。
 *
 * @param existingContent - 目标文件原有内容
 * @param servers - 待写入的 MCP 服务列表
 * @returns 合并后的 YAML 文本
 * @throws {McpConfigError} 当原有 YAML 损坏或服务配置不符合 DSH 规范时抛出异常
 */
export function mergeDshMcpYaml(
  existingContent: string,
  servers: McpServerConfig[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const blocks = splitDshPatchBlocks(body);
  for (const server of servers) {
    const rendered = renderDshInsertBlock(server, false);
    const existingRow = collectDshMcpRows(blocks).get(server.name);
    if (existingRow !== undefined) {
      if (existingRow.managed && existingRow.alone) {
        const trailing = blocks.items[existingRow.itemIndex].slice(
          existingRow.blockEndExclusive,
        );
        blocks.items[existingRow.itemIndex] = [...rendered, ...trailing];
        continue;
      }
      takeDshRow(blocks, existingRow, server.name);
    }
    blocks.items.push(rendered);
  }
  return `${bom}${serializeDshPatchBlocks(blocks)}`;
}

/**
 * 从 DeepSeek Harness 补丁文件中移除指定名称的 MCP 服务，严格保留其余补丁项与用户注释。
 *
 * @param existingContent - 目标文件原有内容
 * @param serverNames - 待移除的服务名数组
 * @returns 移除后的 YAML 文本
 * @throws {McpConfigError} 当原有 YAML 损坏时抛出异常
 */
export function removeDshMcpYamlServers(
  existingContent: string,
  serverNames: string[],
): string {
  const { bom, body } = splitLeadingUtf8Bom(existingContent);
  const blocks = splitDshPatchBlocks(body);
  for (const serverName of serverNames) {
    const existingRow = collectDshMcpRows(blocks).get(serverName);
    if (existingRow !== undefined) {
      takeDshRow(blocks, existingRow, serverName);
    }
  }
  return `${bom}${serializeDshPatchBlocks(blocks)}`;
}

/**
 * 生成 DeepSeek Harness MCP 补丁预览（脱敏明文密钥）。
 *
 * @param servers - 待预览服务列表
 * @returns 脱敏 YAML 预览文本
 * @throws {McpConfigError} 当服务配置不符合 DSH 规范时抛出异常
 */
export function buildDshMcpPreview(servers: McpServerConfig[]): string {
  const blocks: DshPatchBlocks = { head: [], items: [] };
  for (const server of servers) {
    blocks.items.push(renderDshInsertBlock(server, true));
  }
  return serializeDshPatchBlocks(blocks);
}
