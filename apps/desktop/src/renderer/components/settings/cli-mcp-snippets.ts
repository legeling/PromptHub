/**
 * 本地只读 MCP（prompthub serve-mcp）客户端接入配置生成模块。
 *
 * 所有命令与 JSON 片段仅依赖 PATH 中的 `prompthub` 可执行名，
 * 严禁拼入本机绝对路径、用户名或任何密钥/环境变量。
 */

export const CLI_MCP_SERVER_NAME = "prompthub";
export const CLI_MCP_COMMAND = "prompthub";
export const CLI_MCP_SUBCOMMAND = "serve-mcp";

export const CLI_MCP_CLIENT_CLAUDE_CODE = "claude-code";
export const CLI_MCP_CLIENT_CODEX = "codex";
export const CLI_MCP_CLIENT_CURSOR = "cursor";
export const CLI_MCP_CLIENT_CLAUDE_DESKTOP = "claude-desktop";

export const CLI_MCP_SNIPPET_FORMAT_COMMAND = "command";
export const CLI_MCP_SNIPPET_FORMAT_JSON = "json";

const CLI_MCP_JSON_INDENT_SPACES = 2;
const KEY_ARROW_RIGHT = "ArrowRight";
const KEY_ARROW_LEFT = "ArrowLeft";
const KEY_HOME = "Home";
const KEY_END = "End";

const LABEL_CLAUDE_CODE = "Claude Code";
const LABEL_CODEX = "Codex";
const LABEL_CURSOR = "Cursor";
const LABEL_CLAUDE_DESKTOP = "Claude Desktop";

const HINT_KEY_TERMINAL = "settings.cliMcpHintTerminal";
const HINT_KEY_CURSOR = "settings.cliMcpHintCursor";
const HINT_KEY_CLAUDE_DESKTOP = "settings.cliMcpHintClaudeDesktop";

export const CLI_MCP_CLIENT_IDS = [
  CLI_MCP_CLIENT_CLAUDE_CODE,
  CLI_MCP_CLIENT_CODEX,
  CLI_MCP_CLIENT_CURSOR,
  CLI_MCP_CLIENT_CLAUDE_DESKTOP,
] as const;

export type CliMcpClientId = (typeof CLI_MCP_CLIENT_IDS)[number];

export type CliMcpSnippetFormat =
  | typeof CLI_MCP_SNIPPET_FORMAT_COMMAND
  | typeof CLI_MCP_SNIPPET_FORMAT_JSON;

export interface CliMcpClientSnippet {
  id: CliMcpClientId;
  label: string;
  format: CliMcpSnippetFormat;
  hintKey: string;
  content: string;
}

/**
 * 生成标准 `mcpServers` JSON 配置文本（供 Cursor 与 Claude Desktop 复用）。
 *
 * 仅声明 `command: "prompthub"` 与 `args: ["serve-mcp"]`，确保零本机绝对路径与零凭据泄露。
 *
 * @returns 格式化后的双空格缩进 JSON 字符串
 * @throws {never} 输入均为静态常量，序列化不会抛出异常
 */
export function buildCliMcpServerJsonConfig(): string {
  const payload = {
    mcpServers: {
      [CLI_MCP_SERVER_NAME]: {
        command: CLI_MCP_COMMAND,
        args: [CLI_MCP_SUBCOMMAND],
      },
    },
  };

  return JSON.stringify(payload, null, CLI_MCP_JSON_INDENT_SPACES);
}

/**
 * 构建 4 个主流 AI 客户端的本地只读 MCP 接入配置列表。
 *
 * 顺序固定为 Claude Code、Codex、Cursor、Claude Desktop，便于 Tab 栏与键盘导航保持稳定。
 *
 * @returns 不可变客户端接入片段列表
 * @throws {never} 所有配置均由确定性常量构造，不会抛出异常
 */
export function buildCliMcpClientSnippets(): readonly CliMcpClientSnippet[] {
  const mcpServerJson = buildCliMcpServerJsonConfig();

  return [
    {
      id: CLI_MCP_CLIENT_CLAUDE_CODE,
      label: LABEL_CLAUDE_CODE,
      format: CLI_MCP_SNIPPET_FORMAT_COMMAND,
      hintKey: HINT_KEY_TERMINAL,
      content: `claude mcp add ${CLI_MCP_SERVER_NAME} -- ${CLI_MCP_COMMAND} ${CLI_MCP_SUBCOMMAND}`,
    },
    {
      id: CLI_MCP_CLIENT_CODEX,
      label: LABEL_CODEX,
      format: CLI_MCP_SNIPPET_FORMAT_COMMAND,
      hintKey: HINT_KEY_TERMINAL,
      content: `codex mcp add ${CLI_MCP_SERVER_NAME} -- ${CLI_MCP_COMMAND} ${CLI_MCP_SUBCOMMAND}`,
    },
    {
      id: CLI_MCP_CLIENT_CURSOR,
      label: LABEL_CURSOR,
      format: CLI_MCP_SNIPPET_FORMAT_JSON,
      hintKey: HINT_KEY_CURSOR,
      content: mcpServerJson,
    },
    {
      id: CLI_MCP_CLIENT_CLAUDE_DESKTOP,
      label: LABEL_CLAUDE_DESKTOP,
      format: CLI_MCP_SNIPPET_FORMAT_JSON,
      hintKey: HINT_KEY_CLAUDE_DESKTOP,
      content: mcpServerJson,
    },
  ];
}

const CLI_MCP_CLIENT_SNIPPETS: readonly CliMcpClientSnippet[] =
  buildCliMcpClientSnippets();

/**
 * 根据客户端 ID 获取对应的本地只读 MCP 接入配置。
 *
 * @param clientId 目标客户端标识
 * @returns 匹配的接入配置片段；若未命中则返回默认首项
 * @throws {never} 列表非空，调用方不会收到异常
 */
export function getCliMcpClientSnippet(
  clientId: CliMcpClientId,
): CliMcpClientSnippet {
  for (const snippet of CLI_MCP_CLIENT_SNIPPETS) {
    if (snippet.id === clientId) {
      return snippet;
    }
  }

  return CLI_MCP_CLIENT_SNIPPETS[0];
}

/**
 * 根据 WAI-ARIA Tab 键盘导航按键计算下一个焦点客户端 ID。
 *
 * 支持 `ArrowRight`、`ArrowLeft`、`Home`、`End` 循环跳转；其他按键返回 `null` 由浏览器默认处理。
 *
 * @param currentId 当前已选中的客户端 ID
 * @param key 键盘事件 `event.key`
 * @returns 下一个目标客户端 ID；若无需拦截按键则返回 `null`
 * @throws {never} 仅做数组索引计算，不会抛出异常
 */
export function getNextCliMcpClientId(
  currentId: CliMcpClientId,
  key: string,
): CliMcpClientId | null {
  const totalCount = CLI_MCP_CLIENT_IDS.length;
  const currentIndex = CLI_MCP_CLIENT_IDS.indexOf(currentId);
  if (currentIndex < 0) {
    return null;
  }

  if (key === KEY_ARROW_RIGHT) {
    const nextIndex = (currentIndex + 1) % totalCount;
    return CLI_MCP_CLIENT_IDS[nextIndex];
  }

  if (key === KEY_ARROW_LEFT) {
    const prevIndex = (currentIndex - 1 + totalCount) % totalCount;
    return CLI_MCP_CLIENT_IDS[prevIndex];
  }

  if (key === KEY_HOME) {
    return CLI_MCP_CLIENT_IDS[0];
  }

  if (key === KEY_END) {
    return CLI_MCP_CLIENT_IDS[totalCount - 1];
  }

  return null;
}
