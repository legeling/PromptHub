export const MANAGED_BLOCK_START = "# >>> PromptHub MCP managed block >>>";
export const MANAGED_BLOCK_END = "# <<< PromptHub MCP managed block <<<";

export interface ParsedCodexMcpTomlSection {
  serverName: string;
  isServerRoot: boolean;
}

type TomlMultilineDelimiter = '"""' | "'''" | null;

/**
 * 解析 TOML 点分键中的单个键段（支持裸键、双引号基础字符串与单引号字面量字符串）。
 *
 * @param value - 从当前键段起点开始的切片文本
 * @returns 解析出的键名与消费结束下标；非法时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function parseTomlDottedKeySegment(
  value: string,
): { value: string; endIndex: number } | null {
  if (value.startsWith('"')) {
    let escaped = false;
    for (let index = 1; index < value.length; index += 1) {
      const char = value[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char !== '"') {
        continue;
      }

      const rawSegment = value.slice(0, index + 1);
      try {
        const parsed = JSON.parse(rawSegment) as unknown;
        if (typeof parsed === "string") {
          return { value: parsed, endIndex: index + 1 };
        }
        return null;
      } catch {
        return null;
      }
    }
    return null;
  }

  if (value.startsWith("'")) {
    const closeIndex = value.indexOf("'", 1);
    if (closeIndex === -1) {
      return null;
    }
    return {
      value: value.slice(1, closeIndex),
      endIndex: closeIndex + 1,
    };
  }

  const bareMatch = value.match(/^[A-Za-z0-9_-]+/);
  if (!bareMatch) {
    return null;
  }
  return { value: bareMatch[0], endIndex: bareMatch[0].length };
}

/**
 * 提取单行 TOML 表头（`[...]` 或 `[[...]]`）中括号内部的键路径，允许 `]` 后跟空白与 `# ...` 行尾注释。
 *
 * @param line - 单行 TOML 文本
 * @returns 括号内部路径与是否为表数组；非表头行返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
function parseTomlTableHeaderLine(
  line: string,
): { inner: string; isArrayTable: boolean } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) {
    return null;
  }
  const isArrayTable = trimmed.startsWith("[[");
  let startIndex = 1;
  if (isArrayTable) {
    startIndex = 2;
  }

  let quoteChar: '"' | "'" | null = null;
  let escaped = false;
  let closeIndex = -1;
  for (let index = startIndex; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (quoteChar === '"') {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        quoteChar = null;
      }
      continue;
    }
    if (quoteChar === "'") {
      if (char === "'") {
        quoteChar = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quoteChar = char;
      continue;
    }
    if (char === "#") {
      return null;
    }
    if (char === "]") {
      if (isArrayTable) {
        if (trimmed[index + 1] !== "]") {
          return null;
        }
        closeIndex = index;
        break;
      }
      closeIndex = index;
      break;
    }
  }

  if (closeIndex === -1) {
    return null;
  }

  let trailingStart = closeIndex + 1;
  if (isArrayTable) {
    trailingStart = closeIndex + 2;
  }
  const trailing = trimmed.slice(trailingStart).trim();
  if (trailing.length > 0 && !trailing.startsWith("#")) {
    return null;
  }

  const inner = trimmed.slice(startIndex, closeIndex).trim();
  if (inner.length === 0) {
    return null;
  }
  return { inner, isArrayTable };
}

/**
 * 解析 `[mcp_servers.<name>]` 及子表表头，兼容双引号/单引号服务名及 `]` 后的 `# ...` 行尾注释。
 *
 * @param line - 单行 TOML 文本
 * @returns 解析出的服务名与是否为根表；非 `mcp_servers` 表头返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function parseCodexMcpTomlSection(
  line: string,
): ParsedCodexMcpTomlSection | null {
  const header = parseTomlTableHeaderLine(line);
  if (!header || header.isArrayTable) {
    return null;
  }

  const rootSegment = parseTomlDottedKeySegment(header.inner);
  if (!rootSegment || rootSegment.value !== "mcp_servers") {
    return null;
  }

  const afterRoot = header.inner.slice(rootSegment.endIndex).trimStart();
  if (!afterRoot.startsWith(".")) {
    return null;
  }

  const afterDot = afterRoot.slice(1).trimStart();
  const serverKey = parseTomlDottedKeySegment(afterDot);
  if (!serverKey) {
    return null;
  }

  const remainingPath = afterDot.slice(serverKey.endIndex).trim();
  if (remainingPath.length > 0 && !remainingPath.startsWith(".")) {
    return null;
  }

  return {
    serverName: serverKey.value,
    isServerRoot: remainingPath.length === 0,
  };
}

/**
 * 在扫描多行 TOML 文本时更新多行字符串（`"""` / `'''`）边界状态，
 * 避免将多行字符串内部文本误判为 TOML 表头或注释。
 *
 * @param line - 当前行文本
 * @param currentDelimiter - 进入本行前的多行字符串分隔符状态
 * @returns 离开本行后的多行字符串分隔符状态
 * @throws {never} 本函数不主动抛出异常
 */
export function advanceTomlMultilineState(
  line: string,
  currentDelimiter: TomlMultilineDelimiter,
): TomlMultilineDelimiter {
  let delimiter = currentDelimiter;
  let index = 0;

  while (index < line.length) {
    if (delimiter === '"""') {
      if (line[index] === "\\") {
        index += 2;
        continue;
      }
      if (line.startsWith('"""', index)) {
        let quoteRun = 3;
        while (quoteRun < 5 && line[index + quoteRun] === '"') {
          quoteRun += 1;
        }
        delimiter = null;
        index += quoteRun;
        continue;
      }
      index += 1;
      continue;
    }

    if (delimiter === "'''") {
      if (line.startsWith("'''", index)) {
        let quoteRun = 3;
        while (quoteRun < 5 && line[index + quoteRun] === "'") {
          quoteRun += 1;
        }
        delimiter = null;
        index += quoteRun;
        continue;
      }
      index += 1;
      continue;
    }

    const char = line[index];
    if (char === "#") {
      break;
    }
    if (line.startsWith('"""', index)) {
      delimiter = '"""';
      index += 3;
      continue;
    }
    if (line.startsWith("'''", index)) {
      delimiter = "'''";
      index += 3;
      continue;
    }
    if (char === '"') {
      index += 1;
      while (index < line.length) {
        if (line[index] === "\\") {
          index += 2;
          continue;
        }
        if (line[index] === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }
    if (char === "'") {
      const closeIndex = line.indexOf("'", index + 1);
      if (closeIndex === -1) {
        break;
      }
      index = closeIndex + 1;
      continue;
    }
    index += 1;
  }

  return delimiter;
}

/**
 * 列出 Codex / Grok 风格 TOML 配置中已存在的 MCP 服务名称，忽略多行字符串内容并兼容表头行尾注释。
 *
 * @param content - TOML 配置文本
 * @returns 服务名称列表
 * @throws {never} 本函数不主动抛出异常
 */
export function listMcpServerNamesInToml(content: string): string[] {
  const names: string[] = [];
  let multilineDelimiter: TomlMultilineDelimiter = null;

  for (const rawLine of content.split(/\r?\n/)) {
    if (multilineDelimiter !== null) {
      multilineDelimiter = advanceTomlMultilineState(
        rawLine,
        multilineDelimiter,
      );
      continue;
    }
    const section = parseCodexMcpTomlSection(rawLine);
    if (section?.isServerRoot) {
      names.push(section.serverName);
    }
    multilineDelimiter = advanceTomlMultilineState(rawLine, null);
  }
  return names;
}

/**
 * 仅在空托管块被移除的局部边界处修剪多余空行，绝不全局压缩整份 TOML 的连续换行，
 * 确保旁项多行字符串（如 `app_models = """..."""`）逐字节无损。
 *
 * @param lines - 经服务段剔除后的行数组
 * @returns 移除空托管块后的行数组
 * @throws {never} 本函数不主动抛出异常
 */
function stripEmptyManagedBlocks(lines: string[]): string[] {
  const result: string[] = [];
  let index = 0;

  while (index < lines.length) {
    if (lines[index] === MANAGED_BLOCK_START) {
      let endIndex = index + 1;
      let hasContent = false;
      while (endIndex < lines.length && lines[endIndex] !== MANAGED_BLOCK_END) {
        if (lines[endIndex].trim().length > 0) {
          hasContent = true;
        }
        endIndex += 1;
      }
      if (endIndex < lines.length && lines[endIndex] === MANAGED_BLOCK_END && !hasContent) {
        let nextIndex = endIndex + 1;
        let hasRemainingNonBlank = false;
        for (let probe = nextIndex; probe < lines.length; probe += 1) {
          if (lines[probe].trim().length > 0) {
            hasRemainingNonBlank = true;
            break;
          }
        }
        if (!hasRemainingNonBlank) {
          while (
            result.length > 0 &&
            result[result.length - 1].trim().length === 0
          ) {
            result.pop();
          }
          if (lines[lines.length - 1] === "") {
            result.push("");
          }
          break;
        }
        if (result.length === 0) {
          while (
            nextIndex < lines.length &&
            lines[nextIndex].trim().length === 0
          ) {
            nextIndex += 1;
          }
        } else {
          const prevBlank = result[result.length - 1].trim().length === 0;
          if (prevBlank) {
            while (
              nextIndex < lines.length &&
              lines[nextIndex].trim().length === 0
            ) {
              nextIndex += 1;
            }
          }
        }
        index = nextIndex;
        continue;
      }
    }
    result.push(lines[index]);
    index += 1;
  }

  return result;
}

/**
 * 从 Codex / Grok 风格 TOML 配置中移除指定服务段及其子表，
 * 仅在被移除段的局部边界修剪多余空行，完整保留其余表、注释与多行字符串逐字节不变。
 *
 * @param existingContent - 现有 TOML 配置文本
 * @param serverNames - 待移除服务名称数组
 * @returns 移除指定服务段后的 TOML 文本
 * @throws {never} 本函数不主动抛出异常
 */
export function removeCodexMcpTomlServers(
  existingContent: string,
  serverNames: string[],
): string {
  const names = new Set(serverNames);
  const lines = existingContent.split(/\r?\n/);
  const kept: string[] = [];
  let skipping = false;
  let removedAtBoundary = false;
  let multilineDelimiter: TomlMultilineDelimiter = null;

  for (const line of lines) {
    if (multilineDelimiter !== null) {
      if (!skipping) {
        kept.push(line);
      }
      multilineDelimiter = advanceTomlMultilineState(line, multilineDelimiter);
      continue;
    }

    if (line === MANAGED_BLOCK_START || line === MANAGED_BLOCK_END) {
      if (line === MANAGED_BLOCK_END) {
        if (removedAtBoundary) {
          while (
            kept.length > 0 &&
            kept[kept.length - 1].trim().length === 0 &&
            kept[kept.length - 1] !== MANAGED_BLOCK_START
          ) {
            kept.pop();
          }
          removedAtBoundary = false;
        }
        skipping = false;
      }
      kept.push(line);
      continue;
    }

    const section = parseCodexMcpTomlSection(line);
    if (section) {
      skipping = names.has(section.serverName);
      if (skipping) {
        removedAtBoundary = true;
        continue;
      }
    } else if (skipping && parseTomlTableHeaderLine(line) !== null) {
      skipping = false;
    }

    if (!skipping || /^\s*#/.test(line)) {
      if (removedAtBoundary && line.trim().length === 0) {
        let previousLine: string | undefined;
        if (kept.length > 0) {
          previousLine = kept[kept.length - 1];
        }
        if (
          previousLine === undefined ||
          previousLine.trim().length === 0 ||
          previousLine === MANAGED_BLOCK_START
        ) {
          continue;
        }
      }
      if (line.trim().length > 0) {
        removedAtBoundary = false;
      }
      kept.push(line);
      multilineDelimiter = advanceTomlMultilineState(line, null);
    } else {
      multilineDelimiter = advanceTomlMultilineState(line, null);
    }
  }

  if (removedAtBoundary) {
    while (
      kept.length > 1 &&
      kept[kept.length - 1].trim().length === 0 &&
      kept[kept.length - 2].trim().length === 0
    ) {
      kept.pop();
    }
  }

  return stripEmptyManagedBlocks(kept).join("\n");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 将已渲染的 MCP TOML 片段合并到现有 TOML 配置文件中：
 * - 保留托管块内未被本次覆盖的其他受管服务；
 * - 若托管块外存在与本次服务同名的 `[mcp_servers.<name>]`（含带行尾注释表头），同步移除避免重复表；
 * - 其余旁项配置与多行字符串保持逐字节无损。
 *
 * @param existingContent - 现有 TOML 配置文本
 * @param serverNames - 本次待写入服务名称列表
 * @param renderedSnippet - 本次渲染出的 MCP TOML 片段
 * @returns 合并后的 TOML 配置文本
 * @throws {never} 本函数不主动抛出异常
 */
export function mergeMcpTomlSectionBlock(
  existingContent: string,
  serverNames: string[],
  renderedSnippet: string,
): string {
  const retained: string[] = [];
  let withoutManaged = existingContent
    .replace(
      new RegExp(
        `\\n?${escapeRegExp(MANAGED_BLOCK_START)}[\\s\\S]*?${escapeRegExp(MANAGED_BLOCK_END)}\\n?`,
        "g",
      ),
      (managed: string) => {
        const lines = managed.split(/\r?\n/);
        const firstServer = lines.findIndex(
          (line) => parseCodexMcpTomlSection(line) !== null,
        );
        if (firstServer >= 0) {
          const remaining = removeCodexMcpTomlServers(
            lines
              .slice(firstServer)
              .filter((line) => line !== MANAGED_BLOCK_END)
              .join("\n"),
            serverNames,
          ).trim();
          if (listMcpServerNamesInToml(remaining).length > 0) {
            retained.push(remaining);
          }
        }
        return "\n";
      },
    )
    .trimEnd();

  if (serverNames.length > 0) {
    const existingOutside = new Set(listMcpServerNamesInToml(withoutManaged));
    const overlapping = serverNames.filter((name) => existingOutside.has(name));
    if (overlapping.length > 0) {
      withoutManaged = removeCodexMcpTomlServers(
        withoutManaged,
        overlapping,
      ).trimEnd();
    }
  }

  const block = [
    MANAGED_BLOCK_START,
    ...retained,
    renderedSnippet.trim(),
    MANAGED_BLOCK_END,
  ]
    .filter(Boolean)
    .join("\n");

  if (withoutManaged.length > 0) {
    return `${withoutManaged}\n\n${block}\n`;
  }
  return `${block}\n`;
}
