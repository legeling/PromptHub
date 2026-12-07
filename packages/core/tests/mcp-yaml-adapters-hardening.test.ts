/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerConfig } from "@prompthub/shared/types/mcp";
import {
  buildDshMcpPreview,
  buildHermesMcpPreview,
  discoverDshMcpConfigPath,
  getMcpTargetPresets,
  listMcpServerNamesInDshYaml,
  listMcpServerNamesInHermesYaml,
  mergeDshMcpYaml,
  mergeHermesMcpYaml,
  readAllHermesMcpEntries,
  readHermesMcpEntryObject,
  redactDshMcpYamlContent,
  redactHermesMcpYamlContent,
  removeDshMcpYamlServers,
  removeHermesMcpYamlServers,
} from "../src";

const tempRoots: string[] = [];

/**
 * 创建隔离临时目录并在测试结束后统一清理。
 *
 * @param prefix - 临时目录前缀
 * @returns 临时目录绝对路径
 * @throws {Error} 当临时目录创建失败时抛出异常
 */
function createTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/**
 * 构造测试用标准 MCP 服务配置对象。
 *
 * @param overrides - 覆盖字段
 * @returns 完整 `McpServerConfig`
 * @throws {never} 本函数不主动抛出异常
 */
function makeServer(overrides: Partial<McpServerConfig>): McpServerConfig {
  return {
    id: "srv-hardening",
    name: "context7",
    displayName: "Context7",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    enabled: true,
    source: { type: "manual" },
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("P1-1: DeepSeek Harness exact block boundary preservation", () => {
  it("preserves user comments before the next block when removing or updating an exclusive managed block", () => {
    const content = [
      "- insert: # prompthub",
      "    - id: prompthub-mcp-alpha",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:",
      '        serverName: "alpha"',
      '        transport: "stdio"',
      '        command: "npx"',
      "# important user note for next plugin",
      "- insert:",
      "    - id: user-theme",
      '      name: "@user/theme"',
      "",
    ].join("\n");

    const updated = mergeDshMcpYaml(content, [
      makeServer({ name: "alpha", command: "uvx", args: ["alpha-mcp"] }),
    ]);
    expect(updated).toContain("# important user note for next plugin");
    expect(updated).toContain('command: "uvx"');
    expect(updated).toContain('name: "@user/theme"');

    const removed = removeDshMcpYamlServers(updated, ["alpha"]);
    expect(removed).toContain("# important user note for next plugin");
    expect(removed).toContain('name: "@user/theme"');
    expect(listMcpServerNamesInDshYaml(removed)).toEqual([]);
  });

  it("preserves sibling patch fields and trailing !!js expressions when removing last or sole MCP row", () => {
    const sharedWithSiblingKey = [
      "- insert:",
      "    - id: custom-ui",
      '      name: "@user/custom-ui"',
      "    # comment before trailing mcp",
      "    - id: mcp-tail",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:",
      '        serverName: "tail_srv"',
      '        transport: "stdio"',
      '        command: "node"',
      "  guard: !!js/function 'function() { return true; }'",
      "# comment after patch item",
      "",
    ].join("\n");

    const afterTailRemove = removeDshMcpYamlServers(sharedWithSiblingKey, [
      "tail_srv",
    ]);
    expect(afterTailRemove).toContain('name: "@user/custom-ui"');
    expect(afterTailRemove).toContain(
      "  guard: !!js/function 'function() { return true; }'",
    );
    expect(afterTailRemove).toContain("# comment after patch item");
    expect(listMcpServerNamesInDshYaml(afterTailRemove)).toEqual([]);

    const soleRowWithSiblingKey = [
      "- insert:",
      "    - id: sole-mcp",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:",
      '        serverName: "sole_srv"',
      '        transport: "stdio"',
      '        command: "node"',
      "  guard: !!js/function 'function() { return 42; }'",
      "",
    ].join("\n");

    const afterSoleRemove = removeDshMcpYamlServers(soleRowWithSiblingKey, [
      "sole_srv",
    ]);
    expect(afterSoleRemove).toContain(
      "- guard: !!js/function 'function() { return 42; }'",
    );
    expect(listMcpServerNamesInDshYaml(afterSoleRemove)).toEqual([]);
  });
});

describe("P1-3: Hermes and DSH strict redaction for sibling credentials and mixed env refs", () => {
  it("redacts sibling credential keys across Hermes YAML while preserving non-secret fields and pure env refs", () => {
    const hermesDoc = [
      "model: anthropic/claude-sonnet-4",
      "provider:",
      "  base_url: https://api.example.com",
      "  api_key: sk-live-hermes-secret",
      "  apiKey: ak-camel-secret",
      "  access_token: tok-plain-access",
      "  refreshToken: ${REFRESH_TOKEN}",
      "  client_secret: cs-secret",
      "  password: db-password-123",
      "  authorization: Bearer raw-auth-header",
      "  private_key: -----BEGIN-KEY-----",
      "  max_tokens: 4096",
      "mcp_servers:",
      "  mixed_srv:",
      "    url: https://mcp.example.com",
      "    headers:",
      '      Authorization: "Bearer ${TOKEN}:raw-secret"',
      '      X-Mixed: "prefix-${KEY}"',
      '      X-Pure: "${PURE_KEY}"',
      "",
    ].join("\n");

    const redacted = redactHermesMcpYamlContent(hermesDoc);
    expect(redacted).toContain("model: anthropic/claude-sonnet-4");
    expect(redacted).toContain("base_url: https://api.example.com");
    expect(redacted).toContain("max_tokens: 4096");
    expect(redacted).toContain("${REFRESH_TOKEN}");
    expect(redacted).toContain("${PURE_KEY}");
    expect(redacted).not.toContain("sk-live-hermes-secret");
    expect(redacted).not.toContain("ak-camel-secret");
    expect(redacted).not.toContain("tok-plain-access");
    expect(redacted).not.toContain("cs-secret");
    expect(redacted).not.toContain("db-password-123");
    expect(redacted).not.toContain("raw-auth-header");
    expect(redacted).not.toContain("-----BEGIN-KEY-----");
    expect(redacted).not.toContain("raw-secret");
    expect(redacted).not.toContain("prefix-${KEY}");
  });

  it("redacts mixed reference+literal values in both DSH and Hermes previews and YAML redactors", () => {
    const mixedHttp = makeServer({
      name: "mixed_http",
      transport: "streamable-http",
      command: undefined,
      args: undefined,
      url: "https://mcp.example.com/rpc",
      headers: {
        Authorization: "Bearer ${TOKEN}:raw-secret",
        "X-Prefix": "prefix-${KEY}",
      },
      headerRefs: {
        "X-Pure": "${PURE_TOKEN}",
        "X-RefMixed": "Bearer ${ALT_TOKEN}",
      },
    });

    const dshPreview = buildDshMcpPreview([mixedHttp]);
    expect(dshPreview).toContain("${PURE_TOKEN}");
    expect(dshPreview).not.toContain("raw-secret");
    expect(dshPreview).not.toContain("prefix-${KEY}");
    expect(dshPreview).not.toContain("Bearer ${ALT_TOKEN}");

    const hermesPreview = buildHermesMcpPreview([mixedHttp]);
    expect(hermesPreview).toContain("${PURE_TOKEN}");
    expect(hermesPreview).not.toContain("raw-secret");
    expect(hermesPreview).not.toContain("prefix-${KEY}");
    expect(hermesPreview).not.toContain("Bearer ${ALT_TOKEN}");

    const dshDocWithSiblingKey = [
      "- insert:",
      "    - id: external",
      '      name: "@user/provider"',
      "      config:",
      '        api_key: "dsh-sibling-secret"',
      '        token: "${SAFE_DSH_TOKEN}"',
      "",
    ].join("\n");
    const dshRedacted = redactDshMcpYamlContent(dshDocWithSiblingKey);
    expect(dshRedacted).not.toContain("dsh-sibling-secret");
    expect(dshRedacted).toContain("${SAFE_DSH_TOKEN}");
  });
});

describe("P1-4: DSH multi-profile preset discovery wired into getMcpTargetPresets", () => {
  it("resolves profiles/desktop, legacy config.yaml, and default web fallback accurately", () => {
    const desktopOnlyRoot = createTempRoot("prompthub-dsh-desktop-");
    const desktopPatch = path.join(
      desktopOnlyRoot,
      "profiles",
      "desktop",
      "cordis.patch.yml",
    );
    fs.mkdirSync(path.dirname(desktopPatch), { recursive: true });
    fs.writeFileSync(desktopPatch, "[]\n", "utf8");

    expect(discoverDshMcpConfigPath(desktopOnlyRoot)).toBe(desktopPatch);
    const desktopPresets = getMcpTargetPresets("/home/tester", "darwin", {
      DSH_HOME: desktopOnlyRoot,
    });
    expect(
      desktopPresets.find((preset) => preset.id === "deepseek-harness")?.path,
    ).toBe(desktopPatch);

    const legacyOnlyRoot = createTempRoot("prompthub-dsh-legacy-preset-");
    const legacyConfig = path.join(legacyOnlyRoot, "config.yaml");
    fs.writeFileSync(legacyConfig, "[]\n", "utf8");

    const legacyPresets = getMcpTargetPresets("/home/tester", "darwin", {
      DSH_HOME: legacyOnlyRoot,
    });
    expect(
      legacyPresets.find((preset) => preset.id === "deepseek-harness")?.path,
    ).toBe(legacyConfig);

    const emptyRoot = createTempRoot("prompthub-dsh-empty-");
    const fallbackPresets = getMcpTargetPresets("/home/tester", "darwin", {
      DSH_HOME: emptyRoot,
    });
    expect(
      fallbackPresets.find((preset) => preset.id === "deepseek-harness")?.path,
    ).toBe(path.join(emptyRoot, "profiles", "web", "cordis.patch.yml"));
  });
});

describe("P2-1: Hermes non-map mcp_servers fail-closed across read, merge, and remove", () => {
  it("throws INVALID_TARGET_CONFIG consistently when mcp_servers is a sequence or scalar", () => {
    const badSamples = ["mcp_servers:\n  - item1\n", "mcp_servers: invalid\n"];
    for (const sample of badSamples) {
      expect(() => listMcpServerNamesInHermesYaml(sample)).toThrow(/对象映射/);
      expect(() => readAllHermesMcpEntries(sample)).toThrow(/对象映射/);
      expect(() => readHermesMcpEntryObject(sample, "context7")).toThrow(
        /对象映射/,
      );
      expect(() => mergeHermesMcpYaml(sample, [makeServer({})])).toThrow(
        /对象映射/,
      );
      expect(() => removeHermesMcpYamlServers(sample, ["context7"])).toThrow(
        /对象映射/,
      );
    }
  });
});
