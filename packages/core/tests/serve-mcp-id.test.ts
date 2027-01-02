import { describe, expect, it } from "vitest";

import { createServeMcpDispatcher } from "../src/cli/serve-mcp-command";
import {
  JSON_RPC_ERROR_INVALID_PARAMS,
  JSON_RPC_ERROR_INVALID_REQUEST,
  JSON_RPC_ERROR_METHOD_NOT_FOUND,
  JSON_RPC_ERROR_PARSE,
  parseJsonRpcRequestLine,
} from "../src/cli/serve-mcp-protocol";

const LARGE_ID = "9007199254740993";
const UINT64_MAX = "18446744073709551615";
const FINITE_INTEGER = "9".repeat(308);
const OVERFLOW_INTEGER = "9".repeat(400);
const TEN_TO_309 = "1" + "0".repeat(309);
const NESTING_DEPTH = 512;
const DEEP_NESTING = 10_000;
const dispatch = createServeMcpDispatcher();

describe("serve-mcp request ID fidelity", () => {
  it.each([
    LARGE_ID,
    "-9007199254740993",
    UINT64_MAX,
    FINITE_INTEGER,
    "9.007199254740993e15",
    "9007199254740993.00",
    "9007199254740991",
    "0",
    "-7",
    '"9007199254740993"',
  ])("echoes %s without rounding or changing its JSON type", (id) => {
    const response = dispatch(`{"jsonrpc":"2.0","id":${id},"method":"ping"}`);

    // 直接验证传输文本，避免断言时再次丢失精度。
    expect(JSON.stringify(response)).toBe(
      `{"jsonrpc":"2.0","id":${id},"result":{}}`,
    );
  });

  it.each([
    ["", JSON_RPC_ERROR_INVALID_REQUEST],
    ["missing", JSON_RPC_ERROR_METHOD_NOT_FOUND],
    ["tools/call", JSON_RPC_ERROR_INVALID_PARAMS],
  ] as const)("keeps the original ID for %s errors", (method, code) => {
    const response = dispatch(
      `{"jsonrpc":"2.0","method":"${method}","id":${UINT64_MAX}}`,
    );
    expect(response).toMatchObject({ error: { code } });
    expect(JSON.stringify(response)).toContain(`"id":${UINT64_MAX},`);
  });

  it("isolates escaped request keys from nested IDs and quoted text", () => {
    const note = '"id":18446744073709551615';
    const nested =
      "[".repeat(NESTING_DEPTH) +
      `{"id":${UINT64_MAX}}` +
      "]".repeat(NESTING_DEPTH);
    const params = `{"id":${UINT64_MAX},"text":${JSON.stringify(note)},"nested":${nested}}`;
    const parsed = parseJsonRpcRequestLine(
      `{"jsonrpc":"2.0","method":"ping","\\u0069d":${LARGE_ID},"params":${params}}`,
    );

    expect(parsed.kind).toBe("request");
    if (parsed.kind === "request") {
      expect(JSON.stringify(parsed.params)).toBe(
        JSON.stringify(JSON.parse(params)),
      );
      expect(JSON.stringify(parsed.id)).toBe(LARGE_ID);
    }
  });

  it("keeps deep params from breaking other requests or replying to notifications", () => {
    const nested =
      "[".repeat(DEEP_NESTING) +
      '{"id":-9007199254740993}' +
      "]".repeat(DEEP_NESTING);
    const notification = `{"jsonrpc":"2.0","method":"notifications/initialized","params":{"nested":${nested}}}`;
    const request = `{"jsonrpc":"2.0","method":"ping","params":{"nested":${nested}},"id":${LARGE_ID}}`;
    const pong = `{"jsonrpc":"2.0","id":${LARGE_ID},"result":{}}`;

    expect(dispatch(notification)).toBeNull();
    expect(JSON.stringify(dispatch(request))).toBe(pong);
    expect(JSON.stringify(dispatch(`[${notification},${request}]`))).toBe(
      `[${pong}]`,
    );
  });

  it("uses the last duplicate key without confusing notifications or adjacent IDs", () => {
    const response = dispatch(`[
      {"jsonrpc":"2.0","method":"ping","id":${UINT64_MAX},"id":1},
      {"jsonrpc":"2.0","method":"ping","params":{"id":${UINT64_MAX}}},
      {"jsonrpc":"2.0","method":"ping","id":9007199254740992},
      {"jsonrpc":"2.0","method":"ping","id":${LARGE_ID}}
    ]`);
    expect(JSON.stringify(response)).toBe(
      '[{"jsonrpc":"2.0","id":1,"result":{}},' +
        '{"jsonrpc":"2.0","id":9007199254740992,"result":{}},' +
        '{"jsonrpc":"2.0","id":9007199254740993,"result":{}}]',
    );
  });

  it("does not shift numeric IDs after invalid batch entries or string values", () => {
    const response = dispatch(`[
      null, [1,2], {"jsonrpc":"2.0","method":"ping","id":"id","other":9},
      {"jsonrpc":"2.0","method":"ping","id":0,"\\u0069d":${LARGE_ID},"params":{"id":7}},
      {"jsonrpc":"2.0","method":"ping","id":${LARGE_ID},"id":"last"}
    ]`);
    expect(response).toMatchObject([
      { id: null },
      { id: null },
      { id: "id" },
      { result: {} },
      { id: "last" },
    ]);
    expect(JSON.stringify(response)).toContain(`"id":${LARGE_ID},"result":{}`);
  });

  it("accepts integral decimals and exponents without expanding the exponent", () => {
    for (const id of ["1.0", "10e-1", "0.01E+2"]) {
      expect(
        dispatch(`{"jsonrpc":"2.0","id":${id},"method":"ping"}`),
      ).toMatchObject({
        id: 1,
        result: {},
      });
    }
  });

  it.each([
    "null",
    "false",
    '{"rawJSON":"1"}',
    "1.5",
    "1.00000000000000001",
    "9007199254740993.5",
    "1e9999",
    "1e-9999",
  ])("rejects invalid ID %s even if Number rounds to an integer", (id) => {
    expect(
      dispatch(`{"jsonrpc":"2.0","id":${id},"method":"ping"}`),
    ).toMatchObject({
      id: null,
      error: { code: JSON_RPC_ERROR_INVALID_REQUEST },
    });
  });

  it.each([
    OVERFLOW_INTEGER,
    "-" + OVERFLOW_INTEGER,
    OVERFLOW_INTEGER + ".0",
    TEN_TO_309,
    TEN_TO_309 + ".0",
    "1e309",
    "-1e-350",
  ])("rejects non-finite or underflowed IDs consistently (%#)", (id) => {
    expect(
      dispatch('{"jsonrpc":"2.0","id":' + id + ',"method":"ping"}'),
    ).toMatchObject({
      id: null,
      error: { code: JSON_RPC_ERROR_INVALID_REQUEST },
    });
  });

  it.each(["-0", "-0.0", "-0e0"])(
    "normalizes %s to zero before dispatch",
    (id) => {
      const frame = '{"jsonrpc":"2.0","method":"ping","id":' + id + "}";
      const parsed = parseJsonRpcRequestLine(frame);

      expect(parsed.kind).toBe("request");
      if (parsed.kind === "request") {
        expect(parsed.id).toBe(0);
      }
      expect(JSON.stringify(dispatch(frame))).toBe(
        '{"jsonrpc":"2.0","id":0,"result":{}}',
      );
    },
  );

  it("ends at trailing whitespace without reading quoted lookalikes as ID keys", () => {
    const text = JSON.stringify('\\\\",}] "id":123 /* id */');
    const request =
      '{"jsonrpc":"2.0","method":"ping","i\\u0064" \t:\n' +
      LARGE_ID +
      ', "other":"id", "text":' +
      text +
      ', "\\\\u0069d":3, "__proto__":{"id":4}}';
    const expected = '{"jsonrpc":"2.0","id":' + LARGE_ID + ',"result":{}}';

    expect(JSON.stringify(dispatch(request + " \t\r\n"))).toBe(expected);
    expect(JSON.stringify(dispatch("[" + request + "] \t\r\n"))).toBe(
      "[" + expected + "]",
    );
  });

  it("never echoes IDs from malformed JSON", () => {
    expect(dispatch(`{"jsonrpc":"2.0","id":${LARGE_ID},}`)).toMatchObject({
      id: null,
      error: { code: JSON_RPC_ERROR_PARSE },
    });
  });
});
