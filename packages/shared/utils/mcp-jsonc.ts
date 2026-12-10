export function parseMcpJsonConfigContent(content: string): unknown {
  const trimmed = content.trim();
  if (!trimmed) {
    return {};
  }
  return JSON.parse(stripJsoncSyntax(trimmed));
}

/**
 * 校验已解析的 JSON 配置结构，返回不合规时的中文错误信息；合规时返回 `null`。
 *
 * @param existing - 已解析的 JSON 值
 * @param serversKey - 目标平台顶层服务器映射键名
 * @param nestedUnderMcp - 是否嵌套于 `mcp.servers`（如 `zcode` / `openclaw`）
 * @returns 错误消息或 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function validateMcpJsonTargetStructure(
  existing: unknown,
  serversKey: string,
  nestedUnderMcp: boolean,
): string | null {
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
    return "MCP JSON 配置文件根节点必须为 JSON 对象";
  }
  const root = existing as Record<string, unknown>;
  if (nestedUnderMcp) {
    if (root.mcp !== undefined) {
      if (
        !root.mcp ||
        typeof root.mcp !== "object" ||
        Array.isArray(root.mcp)
      ) {
        return "MCP JSON 配置文件的 mcp 字段必须为对象";
      }
      const mcpContainer = root.mcp as Record<string, unknown>;
      if (
        mcpContainer.servers !== undefined &&
        (!mcpContainer.servers ||
          typeof mcpContainer.servers !== "object" ||
          Array.isArray(mcpContainer.servers))
      ) {
        return "MCP JSON 配置文件的 mcp.servers 必须为对象映射";
      }
    }
    return null;
  }
  const entries = root[serversKey];
  if (
    entries !== undefined &&
    (!entries || typeof entries !== "object" || Array.isArray(entries))
  ) {
    return `MCP JSON 配置文件的 ${serversKey} 必须为对象映射`;
  }
  return null;
}

function stripJsoncSyntax(content: string): string {
  return stripTrailingJsonCommas(stripJsonComments(content));
}

function stripJsonComments(content: string): string {
  let output = "";
  let inString = false;
  let quote = "";
  let escaped = false;

  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];
    const next = content[index + 1];

    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        inString = false;
        quote = "";
      }
      continue;
    }

    if (char === '"' || char === "'") {
      inString = true;
      quote = char;
      output += char;
      continue;
    }

    if (char === "/" && next === "/") {
      while (index < content.length && !/[\r\n]/.test(content[index])) {
        index += 1;
      }
      output += content[index] ?? "";
      continue;
    }

    if (char === "/" && next === "*") {
      index += 2;
      let closed = false;
      while (index < content.length) {
        if (content[index] === "*" && content[index + 1] === "/") {
          closed = true;
          index += 1;
          break;
        }
        index += 1;
      }
      if (!closed) {
        throw new SyntaxError("JSONC 块注释未闭合");
      }
      output += " ";
      continue;
    }

    output += char;
  }

  return output;
}

function stripTrailingJsonCommas(content: string): string {
  let output = "";
  let inString = false;
  let quote = "";
  let escaped = false;

  for (let index = 0; index < content.length; index += 1) {
    const char = content[index];

    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        inString = false;
        quote = "";
      }
      continue;
    }

    if (char === '"' || char === "'") {
      inString = true;
      quote = char;
      output += char;
      continue;
    }

    if (char === ",") {
      let lookahead = index + 1;
      while (/\s/.test(content[lookahead] ?? "")) {
        lookahead += 1;
      }
      if (content[lookahead] === "}" || content[lookahead] === "]") {
        continue;
      }
    }

    output += char;
  }

  return output;
}
