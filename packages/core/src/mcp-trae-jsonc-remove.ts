import {
  applyEdits,
  createScanner,
  parseTree,
  type Edit,
  type Node as JsonNode,
  type ParseError,
} from "jsonc-parser";

const TRAE_MCP_ROOT_KEY = "mcpServers";
const JSONC_SYNTAX_COMMA = 5;
const JSONC_SYNTAX_LINE_BREAK_TRIVIA = 14;
const JSONC_SYNTAX_TRIVIA = 15;

/**
 * 在指定偏移后扫描紧邻逗号（可选择是否跳过注释），用于精准定位属性分隔逗号或尾逗号。
 *
 * @param text - JSONC 文本
 * @param startOffset - 起始扫描偏移
 * @param skipComments - 是否跳过中间注释
 * @returns 逗号起止偏移或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function findTrailingCommaToken(
  text: string,
  startOffset: number,
  skipComments: boolean,
): { offset: number; endOffset: number } | null {
  const scanner = createScanner(text, skipComments);
  scanner.setPosition(startOffset);
  let token = scanner.scan();
  while (
    !skipComments &&
    (token === JSONC_SYNTAX_TRIVIA || token === JSONC_SYNTAX_LINE_BREAK_TRIVIA)
  ) {
    token = scanner.scan();
  }
  if (token === JSONC_SYNTAX_COMMA) {
    const offset = scanner.getTokenOffset();
    return { offset, endOffset: offset + scanner.getTokenLength() };
  }
  return null;
}

/**
 * 将属性节点的删除区间按整行边界对齐（仅当该行前置仅为空白且尾部为空白+单个换行时扩展），
 * 绝不吞掉下一兄弟项前的行注释或同行其他语法符号。
 *
 * @param text - JSONC 文本
 * @param startOffset - 属性起始偏移
 * @param endOffset - 属性（含直接尾逗号）结束偏移
 * @returns 精准的删除起止偏移
 * @throws {never} 本函数不主动抛出异常
 */
function alignPropertyDeletionBounds(
  text: string,
  startOffset: number,
  endOffset: number,
): { start: number; end: number } {
  const previousNewline = text.lastIndexOf("\n", startOffset - 1);
  const lineStart = previousNewline + 1;
  const leadingPrefix = text.slice(lineStart, startOffset);
  const trailingRemainder = text.slice(endOffset);
  const trailingLineBreakMatch = /^[ \t]*\r?\n/.exec(trailingRemainder);
  if (/^[ \t]*$/.test(leadingPrefix) && trailingLineBreakMatch) {
    return {
      start: lineStart,
      end: endOffset + trailingLineBreakMatch[0].length,
    };
  }
  if (/^[ \t]*$/.test(leadingPrefix) && endOffset === text.length) {
    return { start: lineStart, end: endOffset };
  }
  return { start: startOffset, end: endOffset };
}

/**
 * 基于 JSONC AST 精准移除指定顶层映射键（如 `mcpServers` 或 `context_servers`）下的单个服务属性：
 * - 唯一项且带尾逗号时同时删除尾逗号，避免残留孤立逗号；
 * - 删除首项或中间项时止于该项行尾，保留下一兄弟项前方的全部注释；
 * - 删除末尾无尾逗号项时同步摘除前一项后的分隔逗号并保留两项间注释。
 *
 * @param text - JSONC 文本
 * @param rootKey - 顶层服务映射键名
 * @param serverName - 待移除服务名
 * @returns 移除后的 JSONC 文本
 * @throws {never} 本函数不主动抛出异常
 */
export function removeSingleJsoncServerProperty(
  text: string,
  rootKey: string,
  serverName: string,
): string {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0 || !tree || tree.type !== "object") {
    return text;
  }
  let serversObject: JsonNode | null = null;
  for (const child of tree.children ?? []) {
    if (
      child.type === "property" &&
      child.children &&
      child.children.length === 2 &&
      child.children[0].value === rootKey &&
      child.children[1].type === "object"
    ) {
      serversObject = child.children[1];
      break;
    }
  }
  if (!serversObject) {
    return text;
  }
  const properties = (serversObject.children ?? []).filter(
    (item) =>
      item.type === "property" && item.children && item.children.length === 2,
  );
  const propIndex = properties.findIndex(
    (item) => item.children?.[0]?.value === serverName,
  );
  if (propIndex < 0) {
    return text;
  }
  const propNode = properties[propIndex];
  const propEnd = propNode.offset + propNode.length;
  const directComma = findTrailingCommaToken(text, propEnd, false);
  if (directComma) {
    const bounds = alignPropertyDeletionBounds(
      text,
      propNode.offset,
      directComma.endOffset,
    );
    return applyEdits(text, [
      { offset: bounds.start, length: bounds.end - bounds.start, content: "" },
    ]);
  }
  const edits: Edit[] = [];
  const skippedCommentComma = findTrailingCommaToken(text, propEnd, true);
  if (skippedCommentComma) {
    const bounds = alignPropertyDeletionBounds(text, propNode.offset, propEnd);
    edits.push({
      offset: bounds.start,
      length: bounds.end - bounds.start,
      content: "",
    });
    edits.push({
      offset: skippedCommentComma.offset,
      length: skippedCommentComma.endOffset - skippedCommentComma.offset,
      content: "",
    });
    return applyEdits(text, edits);
  }
  if (propIndex > 0) {
    const prevProp = properties[propIndex - 1];
    const prevComma = findTrailingCommaToken(
      text,
      prevProp.offset + prevProp.length,
      true,
    );
    if (prevComma) {
      edits.push({
        offset: prevComma.offset,
        length: prevComma.endOffset - prevComma.offset,
        content: "",
      });
    }
  }
  const bounds = alignPropertyDeletionBounds(text, propNode.offset, propEnd);
  edits.push({
    offset: bounds.start,
    length: bounds.end - bounds.start,
    content: "",
  });
  return applyEdits(text, edits);
}

/**
 * 基于 JSONC AST 精准移除 TRAE `mcpServers` 下单个服务属性。
 *
 * @param text - JSONC 文本
 * @param serverName - 待移除服务名
 * @returns 移除后的 JSONC 文本
 * @throws {never} 本函数不主动抛出异常
 */
export function removeSingleTraeServerFromJsonc(
  text: string,
  serverName: string,
): string {
  return removeSingleJsoncServerProperty(text, TRAE_MCP_ROOT_KEY, serverName);
}
