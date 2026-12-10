import assert from "node:assert/strict";
import test from "node:test";

import {
  detectLikelyMcpImportFormat,
  formatMcpImportParseErrorText,
  MCP_IMPORT_ERROR_CODES,
  parseMcpImportParseErrorCode,
} from "@prompthub/shared/utils/mcp-import-errors";

test("detects malformed JSON and JSONC inputs without misclassifying as TOML", () => {
  const jsonCases = [
    "{not-json",
    '{"mcpServers": {',
    '\uFEFF{"mcpServers": { bad }',
    '// leading comment\n{"mcpServers": [}',
    "/* block comment */ { broken",
    "/* unclosed comment",
    '[{"command": "npx"}',
    '"command": "npx"',
  ];

  for (const input of jsonCases) {
    assert.equal(detectLikelyMcpImportFormat(input), "json", input);
  }
});

test("detects malformed Codex TOML inputs accurately", () => {
  const tomlCases = [
    '[mcp_servers.memory]\ncommand = "npx',
    '[mcp_servers.broken\ncommand = "npx"',
    '# codex config\ncommand = "npx',
    '[[mcp_servers]]\nname = "bad',
    "[section.sub]\nkey = [1, 2",
  ];

  for (const input of tomlCases) {
    assert.equal(detectLikelyMcpImportFormat(input), "toml", input);
  }
});

test("detects malformed YAML MCP inputs and separates plain unrecognized text", () => {
  assert.equal(
    detectLikelyMcpImportFormat("extensions:\n  memory:\n    cmd: ["),
    "yaml",
  );
  assert.equal(
    detectLikelyMcpImportFormat(
      [
        "extensions:",
        "  demo:",
        "    description: |",
        "      RETRIES=3",
        "    cmd: [unclosed",
      ].join("\n"),
    ),
    "yaml",
  );
  assert.equal(
    detectLikelyMcpImportFormat(
      [
        "mcp_servers:",
        "  demo:",
        "    description: |",
        "      API_MODE=strict",
        "    args: [unclosed",
      ].join("\n"),
    ),
    "yaml",
  );
  assert.equal(
    detectLikelyMcpImportFormat("mcp_servers:\n  demo:\n    command: ["),
    "yaml",
  );
  assert.equal(detectLikelyMcpImportFormat(""), "unknown");
  assert.equal(detectLikelyMcpImportFormat("hello world"), "unknown");
  assert.equal(
    detectLikelyMcpImportFormat("Note: plain text with colon"),
    "unknown",
  );
});

test("formats and parses structured MCP import errors across in-process and Electron IPC formats", () => {
  const errorText = formatMcpImportParseErrorText(
    MCP_IMPORT_ERROR_CODES.INVALID_JSON,
  );
  assert.equal(
    parseMcpImportParseErrorCode({
      code: MCP_IMPORT_ERROR_CODES.INVALID_JSON,
      message: errorText,
    }),
    MCP_IMPORT_ERROR_CODES.INVALID_JSON,
  );

  const ipcWrapped = new Error(
    `Error invoking remote method 'mcp:server:createFromSource': Error: ${errorText}`,
  );
  assert.equal(
    parseMcpImportParseErrorCode(ipcWrapped),
    MCP_IMPORT_ERROR_CODES.INVALID_JSON,
  );
  assert.equal(
    parseMcpImportParseErrorCode(
      `Error: [${MCP_IMPORT_ERROR_CODES.INVALID_TOML}] Invalid TOML format.`,
    ),
    MCP_IMPORT_ERROR_CODES.INVALID_TOML,
  );
  assert.equal(
    parseMcpImportParseErrorCode(new Error("Some unrelated error")),
    null,
  );
  assert.equal(parseMcpImportParseErrorCode(null), null);
});
