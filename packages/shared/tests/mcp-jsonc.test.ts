import assert from "node:assert/strict";
import test from "node:test";

import { parseMcpJsonConfigContent } from "@prompthub/shared/utils/mcp-jsonc";

test("parses valid JSONC with line comments, block comments, trailing commas, and comment-like strings", () => {
  const parsed = parseMcpJsonConfigContent(
    [
      "/* leading block comment */",
      "{",
      "  // line comment",
      '  "url": "https://example.com/*not-a-comment",',
      '  "mcp": /* inline */ {',
      '    "demo": /** doc comment **/ {',
      '      "type": /**/"remote",',
      '      "timeout": 30000 /* trailing',
      "        multiline comment */,",
      "    },",
      "  },",
      "} /* tail */",
    ].join("\n"),
  );

  assert.deepEqual(parsed, {
    url: "https://example.com/*not-a-comment",
    mcp: {
      demo: {
        type: "remote",
        timeout: 30000,
      },
    },
  });
});

test("rejects unclosed block comments fail-closed instead of silently truncating to EOF", () => {
  const malformedCases = [
    '{"mcp": {}} /* unclosed',
    '{"mcp": {}} /*',
    '{"mcp": {}} /*/',
    '{"mcp": {}} /* *',
    '{"mcp": {"a": 1}} /* multi\nline without end',
  ];

  for (const input of malformedCases) {
    assert.throws(() => parseMcpJsonConfigContent(input), SyntaxError);
  }
});

test("replaces block comments with whitespace so adjacent tokens cannot silently fuse", () => {
  const fusedTokenCases = [
    '{"count": 1/*c*/2}',
    '{"flag": true/*c*/false}',
    '{"value": 10/**/20}',
  ];

  for (const input of fusedTokenCases) {
    assert.throws(() => parseMcpJsonConfigContent(input), SyntaxError);
  }
});
