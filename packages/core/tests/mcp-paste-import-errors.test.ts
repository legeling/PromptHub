import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { McpConfigError } from "@prompthub/shared/utils/mcp-config";
import { MCP_IMPORT_ERROR_CODES } from "@prompthub/shared/utils/mcp-import-errors";
import { CoreMcpLibraryService } from "../src/mcp-library";
import { readImportServersFromContent } from "../src/mcp-import";
import { inferMcpSource } from "../src/mcp-source";
import { configureRuntimePaths, resetRuntimePaths } from "../src/runtime-paths";
import {
  writeCanonicalStorageAuthority,
  writeRuntimeLayoutState,
} from "../src";
import { createMcpTestStorage } from "./helpers/mcp-storage";

const tempRoots: string[] = [];

/**
 * 捕获函数抛出的异常对象并返回，未抛错时直接使断言失败。
 *
 * @param action - 预期会抛出异常的同步调用
 * @returns 捕获到的异常对象
 * @throws {Error} 当回调未按预期抛出异常时抛出断言错误
 */
function captureThrownError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error("Expected action to throw an error");
}

/**
 * 读取目录内已排序文件名列表；目录尚未创建时返回空数组。
 *
 * @param dirPath - 目标目录路径
 * @returns 排序后的目录条目名称列表
 * @throws {never} 本函数不主动抛出异常
 */
function readSortedDirectoryEntries(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  return fs.readdirSync(dirPath).sort();
}

afterEach(() => {
  resetRuntimePaths();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("MCP paste import parse errors and zero dirty writes", () => {
  it("classifies malformed JSON/JSONC, malformed TOML, malformed YAML, and unrecognized text without leaking smol-toml", () => {
    const now = 1_760_000_000_000;

    const badJsonInputs = [
      "{not-json",
      '// leading comment\n{"mcpServers": {',
      "/* unclosed comment",
      '[{"command": "npx"}]',
    ];
    for (const input of badJsonInputs) {
      const thrown = captureThrownError(() =>
        readImportServersFromContent(input, now),
      );
      expect(thrown).toBeInstanceOf(McpConfigError);
      const mcpError = thrown as McpConfigError;
      expect(mcpError.code).toBe(MCP_IMPORT_ERROR_CODES.INVALID_JSON);
      expect(mcpError.message).not.toMatch(/Invalid TOML document/i);
      expect(mcpError.message).not.toContain("Goose config.yaml");
    }

    const badTomlInputs = [
      '[mcp_servers.codex]\ncommand = "npx',
      '[mcp_servers.broken\ncommand = "npx"',
      'command = "npx',
    ];
    for (const input of badTomlInputs) {
      const thrown = captureThrownError(() =>
        readImportServersFromContent(input, now),
      );
      expect(thrown).toBeInstanceOf(McpConfigError);
      const mcpError = thrown as McpConfigError;
      expect(mcpError.code).toBe(MCP_IMPORT_ERROR_CODES.INVALID_TOML);
      expect(mcpError.message).not.toMatch(/Invalid TOML document/i);
    }

    const badYamlInputs = [
      "extensions:\n  goose_srv:\n    cmd: [",
      [
        "extensions:",
        "  goose_srv:",
        "    description: |",
        "      RETRIES=3",
        "    cmd: [unclosed",
      ].join("\n"),
    ];
    for (const input of badYamlInputs) {
      const badYamlError = captureThrownError(() =>
        readImportServersFromContent(input, now),
      );
      expect(badYamlError).toBeInstanceOf(McpConfigError);
      expect((badYamlError as McpConfigError).code).toBe(
        MCP_IMPORT_ERROR_CODES.INVALID_YAML,
      );
    }

    // Security regression: swapped credential in Codex env_http_headers key/value must never echo raw secret text.
    const testSecretKey = "sk-test-secret-credential-key-999";
    const testSecretValue = "Bearer sk-test-secret-value-888";
    const swappedEnvHeaderToml = [
      "[mcp_servers.secure]",
      'url = "https://mcp.example.invalid/api"',
      `env_http_headers = { "${testSecretKey}" = "${testSecretValue}" }`,
    ].join("\n");
    const envHeaderError = captureThrownError(() =>
      readImportServersFromContent(swappedEnvHeaderToml, now),
    );
    expect(envHeaderError).toBeInstanceOf(McpConfigError);
    expect((envHeaderError as McpConfigError).code).toBe(
      "INVALID_ENV_REFERENCE",
    );
    expect((envHeaderError as Error).message).not.toContain(testSecretKey);
    expect((envHeaderError as Error).message).not.toContain(testSecretValue);

    // Security regression: inferMcpSource path/url errors must never echo raw user input or credentials.
    const fakeHeaderInput = "Authorization: Bearer fake-path-secret-token-777";
    const pathError = captureThrownError(() =>
      inferMcpSource(fakeHeaderInput, "path"),
    );
    expect(pathError).toBeInstanceOf(Error);
    expect((pathError as Error).message).toBe("MCP source path does not exist");
    expect((pathError as Error).message).not.toContain("fake-path-secret-token-777");
    expect((pathError as Error).message).not.toContain("Authorization");

    const badUrlError = captureThrownError(() =>
      inferMcpSource("not-a-url Authorization: Bearer fake-url-secret-666", "url"),
    );
    expect(badUrlError).toBeInstanceOf(Error);
    expect((badUrlError as Error).message).toBe("Invalid MCP source URL");
    expect((badUrlError as Error).message).not.toContain("fake-url-secret-666");

    const unrecognizedInputs = [
      "hello world",
      "123",
      "Note: plain prose without config",
    ];
    for (const input of unrecognizedInputs) {
      const thrown = captureThrownError(() =>
        readImportServersFromContent(input, now),
      );
      expect(thrown).toBeInstanceOf(McpConfigError);
      expect((thrown as McpConfigError).code).toBe(
        MCP_IMPORT_ERROR_CODES.UNRECOGNIZED_FORMAT,
      );
    }
  });

  it("imports valid JSON, JSONC, Codex TOML, and Goose YAML cleanly while leaving zero dirty writes on invalid paste", () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ph-mcp-paste-errors-")),
    );
    tempRoots.push(root);
    configureRuntimePaths({ userDataPath: root });

    const storage = createMcpTestStorage();
    writeRuntimeLayoutState(root);
    writeCanonicalStorageAuthority(root, {
      consistencyId: "b".repeat(64),
      operationId: "paste-import-errors",
    });
    const service = new CoreMcpLibraryService(storage.options);
    const mcpDir = path.join(root, "data", "mcp");
    const entriesBefore = readSortedDirectoryEntries(mcpDir);

    for (const invalidInput of [
      "{not-json",
      '[mcp_servers.broken]\ncommand = "npx',
      "extensions:\n  broken:\n    cmd: [",
      "totally random text",
    ]) {
      expect(() =>
        service.createFromSource({ kind: "config", input: invalidInput }),
      ).toThrow(McpConfigError);
    }

    expect(service.read().servers).toEqual([]);
    const entriesAfterErrors = readSortedDirectoryEntries(mcpDir);
    expect(entriesAfterErrors).toEqual(entriesBefore);

    const jsonResult = service.createFromSource({
      kind: "config",
      input: JSON.stringify({
        mcpServers: {
          "json-demo": {
            command: "npx",
            args: ["-y", "demo-json"],
          },
        },
      }),
    });
    expect(jsonResult.imported.map((item) => item.name)).toEqual(["json-demo"]);

    const jsoncResult = service.createFromSource({
      kind: "config",
      input: [
        "// JSONC comment",
        "{",
        '  "mcpServers": {',
        '    "jsonc-demo": {',
        '      "command": "node",',
        '      "args": ["server.mjs",],',
        "    },",
        "  },",
        "}",
      ].join("\n"),
    });
    expect(jsoncResult.imported.map((item) => item.name)).toEqual([
      "jsonc-demo",
    ]);

    const tomlResult = service.createFromSource({
      kind: "config",
      input: [
        "[mcp_servers.toml-demo]",
        'command = "npx"',
        'args = ["-y", "demo-toml"]',
      ].join("\n"),
    });
    expect(tomlResult.imported.map((item) => item.name)).toEqual(["toml-demo"]);

    const yamlResult = service.createFromSource({
      kind: "config",
      input: [
        "extensions:",
        "  goose-demo:",
        "    type: stdio",
        "    cmd: npx",
        "    args:",
        "      - -y",
        "      - demo-goose",
      ].join("\n"),
    });
    expect(yamlResult.imported.map((item) => item.name)).toEqual([
      "goose-demo",
    ]);
  });
});
