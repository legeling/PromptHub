/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import type { McpServerConfig, McpTargetBinding } from "@prompthub/shared/types/mcp";
import {
  mergeMcpServersJson,
  redactMcpLibraryForTransport,
  redactMcpServerConfig,
  removeMcpServersFromJson,
} from "@prompthub/shared/utils/mcp-config";
import {
  buildCliManagedAgentInventory,
  buildTraeMcpPreview,
  discoverCodebuddyMcpConfigPath,
  getMcpTargetPresets,
  listMcpServerNamesInTraeJsonc,
  mergeTraeMcpJsonc,
  readAllTraeMcpEntries,
  redactTraeMcpJsoncContent,
  removeTraeMcpJsoncServers,
  toTraeMcpEntryObject,
} from "../src";
import { readMcpTargetServers } from "../src/mcp-import";
import {
  listTargetMcpServerNames,
  mergeTargetMcpContent,
  removeTargetMcpServers,
} from "../src/mcp-target-format";
import { withdrawPausedServerFromTarget } from "../src/mcp-pause";

const tempRoots: string[] = [];

/**
 * 创建测试隔离临时目录并在结束后自动清理。
 *
 * @param prefix - 目录前缀
 * @returns 临时目录绝对路径
 * @throws {Error} 目录创建失败时抛出异常
 */
function createTempRoot(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/**
 * 构造测试用 MCP 服务配置对象。
 *
 * @param overrides - 覆盖字段
 * @returns 完整 `McpServerConfig`
 * @throws {never} 本函数不主动抛出异常
 */
function makeServer(overrides: Partial<McpServerConfig>): McpServerConfig {
  return {
    id: "srv-hardening-1",
    name: "context7",
    displayName: "Context7",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    env: { API_TOKEN: "plain-secret" },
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

describe("P1-1: credential redaction hardening for TRAE JSONC and shared MCP serialization", () => {
  it("redacts non-string credentials, URL secrets, and sensitive CLI args in TRAE JSONC and previews", () => {
    const jsoncDoc = [
      "{",
      "  // keep top comment",
      '  "api_key": 987654321,',
      '  "secret_enabled": true,',
      '  "access_token": ["part-a", "part-b"],',
      '  "mcpServers": {',
      '    "cli_tool": {',
      '      "command": "npx",',
      '      "args": [',
      '        "-y",',
      '        "--api-key",',
      '        "sk-arg-secret",',
      '        "--token=inline-tok-secret",',
      '        "--header",',
      '        "Authorization: Bearer header-flag-secret",',
      '        "--safe-ref",',
      '        "${PURE_ARG_REF}"',
      "      ],",
      '      "env": {',
      '        "NUM_SECRET": 424242,',
      '        "BOOL_SECRET": true,',
      '        "ARR_SECRET": ["x", "y"],',
      '        "PURE_ENV": "${PURE_ENV}"',
      "      }",
      "    },",
      '    "remote_tool": {',
      '      "url": "https://alice:top-secret-pw@mcp.example.com/v1?api_key=query-secret&token=${PURE_QUERY_REF}&mode=fast"',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");

    const redacted = redactTraeMcpJsoncContent(jsoncDoc);
    expect(redacted).toContain("// keep top comment");
    expect(redacted).toContain("${PURE_ENV}");
    expect(redacted).toContain("${PURE_QUERY_REF}");
    expect(redacted).toContain("mode=fast");
    expect(redacted).not.toContain("987654321");
    expect(redacted).not.toContain("part-a");
    expect(redacted).not.toContain("424242");
    expect(redacted).not.toContain('"BOOL_SECRET": true');
    expect(redacted).not.toContain("sk-arg-secret");
    expect(redacted).not.toContain("inline-tok-secret");
    expect(redacted).not.toContain("header-flag-secret");
    expect(redacted).not.toContain("top-secret-pw");
    expect(redacted).not.toContain("query-secret");

    const stdioServer = makeServer({
      name: "cli_preview",
      args: [
        "-y",
        "--api-key",
        "cli-flag-secret",
        "--token=eq-flag-secret",
        "--password",
        "${PURE_PW_REF}",
        "https://bob:url-pw@example.com/rpc?key=arg-url-key",
      ],
    });
    const httpServer = makeServer({
      name: "http_preview",
      transport: "streamable-http",
      command: undefined,
      args: undefined,
      env: undefined,
      url: "https://user:pass123@mcp.example.com/sse?access_token=qtok-secret&region=cn",
      headerRefs: {
        Authorization: "Bearer ${TOKEN}:raw-tail",
        "X-Pure": "${PURE_HEADER}",
      },
    });

    const preview = buildTraeMcpPreview([stdioServer, httpServer]);
    expect(preview).toContain("${PURE_PW_REF}");
    expect(preview).toContain("${PURE_HEADER}");
    expect(preview).toContain("region=cn");
    expect(preview).not.toContain("cli-flag-secret");
    expect(preview).not.toContain("eq-flag-secret");
    expect(preview).not.toContain("url-pw");
    expect(preview).not.toContain("arg-url-key");
    expect(preview).not.toContain("pass123");
    expect(preview).not.toContain("qtok-secret");
    expect(preview).not.toContain("raw-tail");

    const entry = toTraeMcpEntryObject(httpServer, true);
    expect(entry.url).toBe(
      "https://[REDACTED]@mcp.example.com/sse?access_token=[REDACTED]&region=cn",
    );
  });

  it("redacts mixed and literal envRefs/headerRefs in redactMcpServerConfig while keeping pure ${VAR}", () => {
    const server = makeServer({
      envRefs: {
        PURE: "${PURE_ENV}",
        MIXED: "prefix-${TOKEN}:raw-secret",
        RAW: "plain-leak",
      },
      headerRefs: {
        "X-Pure": "${PURE_HEADER}",
        Authorization: "Bearer ${AUTH_TOKEN}:tail-secret",
      },
    });

    const redacted = redactMcpServerConfig(server);
    expect(redacted.envRefs).toEqual({
      PURE: "${PURE_ENV}",
      MIXED: "[REDACTED]",
      RAW: "[REDACTED]",
    });
    expect(redacted.headerRefs).toEqual({
      "X-Pure": "${PURE_HEADER}",
      Authorization: "[REDACTED]",
    });

    const transported = redactMcpLibraryForTransport({
      kind: "prompthub-mcp-library",
      version: 1,
      updatedAt: "2026-12-09T00:00:00.000Z",
      servers: [server],
      bindings: [],
    });
    expect(JSON.stringify(transported)).not.toContain("raw-secret");
    expect(JSON.stringify(transported)).not.toContain("plain-leak");
    expect(JSON.stringify(transported)).not.toContain("tail-secret");
    expect(JSON.stringify(transported)).toContain("${PURE_ENV}");
    expect(JSON.stringify(transported)).toContain("${PURE_HEADER}");
  });
});

describe("P1-2: JSON targets fail closed on non-object root or non-object mcpServers", () => {
  it("rejects array/scalar roots and array/scalar/null mcpServers across list, merge, remove, and import", () => {
    const invalidDocs = [
      "[]",
      '"just-a-string"',
      "123",
      "null",
      '{"mcpServers": []}',
      '{"mcpServers": "bad"}',
      '{"mcpServers": null}',
    ];
    const server = makeServer({ name: "docs" });
    const tempDir = createTempRoot("prompthub-json-failclosed-");

    for (const [index, doc] of invalidDocs.entries()) {
      expect(() => listTargetMcpServerNames("codebuddy", doc)).toThrow(
        /JSON|对象/,
      );
      expect(() =>
        mergeTargetMcpContent("codebuddy", doc, [server], []),
      ).toThrow(/JSON|对象/);
      expect(() =>
        removeTargetMcpServers("codebuddy", doc, ["docs"]),
      ).toThrow(/JSON|对象/);

      const filePath = path.join(tempDir, `bad-${index}.json`);
      fs.writeFileSync(filePath, doc, "utf8");
      expect(() =>
        readMcpTargetServers(filePath, "codebuddy", 1700000000000),
      ).toThrow(/JSON|对象/);
    }

    expect(() => mergeMcpServersJson([], "codebuddy", [server])).toThrow(
      /根节点必须为 JSON 对象/,
    );
    expect(() =>
      removeMcpServersFromJson({ mcpServers: [] }, "codebuddy", ["docs"]),
    ).toThrow(/mcpServers 必须为对象映射/);

    // Valid empty content and valid objects without mcpServers remain accepted.
    expect(listTargetMcpServerNames("codebuddy", "")).toEqual([]);
    expect(listTargetMcpServerNames("codebuddy", '{"theme":"dark"}')).toEqual(
      [],
    );
    const mergedFromEmpty = mergeTargetMcpContent("codebuddy", "", [server], []);
    expect(listTargetMcpServerNames("codebuddy", mergedFromEmpty)).toEqual([
      "docs",
    ]);
    const removedWithoutKey = removeTargetMcpServers(
      "codebuddy",
      '{"theme":"dark"}',
      ["docs"],
    );
    expect(JSON.parse(removedWithoutKey)).toEqual({ theme: "dark" });
  });
});

describe("P1-3 & P2-3: CodeBuddy custom root isolation and overview path alignment", () => {
  it("never falls back to homeDir/.codebuddy.json when a custom root override is configured", async () => {
    const homeDir = createTempRoot("prompthub-cb-custom-home-");
    const customRoot = path.join(homeDir, "isolated-codebuddy");
    fs.mkdirSync(customRoot, { recursive: true });
    const homeSidecar = path.join(homeDir, ".codebuddy.json");
    fs.writeFileSync(homeSidecar, '{"mcpServers":{"home_only":{"command":"npx"}}}\n');

    expect(
      discoverCodebuddyMcpConfigPath(customRoot, homeDir, {}, true),
    ).toBe(path.join(customRoot, ".mcp.json"));

    const presets = getMcpTargetPresets(homeDir, "darwin", {}, {
      codebuddy: { rootPath: customRoot },
    });
    expect(presets.find((preset) => preset.id === "codebuddy")?.path).toBe(
      path.join(customRoot, ".mcp.json"),
    );

    const customSidecar = path.join(customRoot, ".codebuddy.json");
    fs.writeFileSync(customSidecar, '{"mcpServers":{}}\n');
    expect(
      discoverCodebuddyMcpConfigPath(customRoot, homeDir, {}, true),
    ).toBe(customSidecar);

    const defaultAgents = await buildCliManagedAgentInventory(
      SKILL_PLATFORMS,
      {
        customAgents: [],
        builtinAgentOverrides: {},
        disabledPlatformIds: [],
        agentIdentityPreferences: {},
      },
      {
        environment: { HOME: homeDir },
        platform: "darwin",
      },
    );
    expect(
      defaultAgents.find((agent) => agent.id === "codebuddy")?.paths.mcp,
    ).toBe(homeSidecar);

    const customAgents = await buildCliManagedAgentInventory(
      SKILL_PLATFORMS,
      {
        customAgents: [],
        builtinAgentOverrides: { codebuddy: { rootPath: customRoot } },
        disabledPlatformIds: [],
        agentIdentityPreferences: {},
      },
      {
        environment: { HOME: homeDir },
        platform: "darwin",
      },
    );
    expect(
      customAgents.find((agent) => agent.id === "codebuddy")?.paths.mcp,
    ).toBe(customSidecar);
  });

  it("aligns TRAE CLI inventory MCP path with XDG_CONFIG_HOME and APPDATA overrides", async () => {
    const homeDir = createTempRoot("prompthub-trae-xdg-home-");
    const xdgDir = path.join(homeDir, "xdg-cfg");
    const linuxAgents = await buildCliManagedAgentInventory(
      SKILL_PLATFORMS,
      {
        customAgents: [],
        builtinAgentOverrides: {},
        disabledPlatformIds: [],
        agentIdentityPreferences: {},
      },
      {
        environment: { HOME: homeDir, XDG_CONFIG_HOME: xdgDir },
        platform: "linux",
      },
    );
    const traeCn = linuxAgents.find((agent) => agent.id === "trae-cn");
    expect(traeCn?.paths.mcp).toBe(
      path.join(xdgDir, "Trae CN", "User", "mcp.json"),
    );
    expect(traeCn?.paths.configFiles).toEqual([]);
  });
});

describe("P1-4, P2-1 & P2-5: TRAE JSONC trailing-comma removal, comments, pause reuse, and strict validation", () => {
  it("removes a sole TRAE entry with a trailing comma into valid JSONC and preserves sibling leading comments", () => {
    const soleTrailingComma = [
      "{",
      "  // header comment",
      '  "mcpServers": {',
      '    "only_srv": {',
      '      "command": "npx",',
      "    },",
      "  },",
      "}",
      "",
    ].join("\n");

    const afterSoleRemoval = removeTraeMcpJsoncServers(soleTrailingComma, [
      "only_srv",
    ]);
    expect(afterSoleRemoval).toContain("// header comment");
    expect(listMcpServerNamesInTraeJsonc(afterSoleRemoval)).toEqual([]);

    const withSiblingComment = [
      "{",
      '  "mcpServers": {',
      '    "first_srv": {',
      '      "command": "npx"',
      "    },",
      "    // keep this comment above second_srv",
      '    "second_srv": {',
      '      "command": "uvx"',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");

    const afterFirstRemoval = removeTraeMcpJsoncServers(withSiblingComment, [
      "first_srv",
    ]);
    expect(afterFirstRemoval).toContain(
      "// keep this comment above second_srv",
    );
    expect(listMcpServerNamesInTraeJsonc(afterFirstRemoval)).toEqual([
      "second_srv",
    ]);
  });

  it("preserves TRAE JSONC comments when withdrawing a paused server via mcp-pause", () => {
    const tempDir = createTempRoot("prompthub-trae-pause-");
    const traeFile = path.join(tempDir, "mcp.json");
    fs.writeFileSync(
      traeFile,
      [
        "{",
        "  // user managed header",
        '  "mcpServers": {',
        '    "paused_srv": {',
        '      "command": "npx",',
        "    },",
        "    // sibling comment stays",
        '    "active_srv": {',
        '      "command": "uvx",',
        "    },",
        "  },",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const binding: McpTargetBinding = {
      id: `trae-cn:global:${traeFile}`,
      target: "trae-cn",
      scope: "global",
      path: traeFile,
      serverIds: ["srv-1"],
      enabled: true,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    };
    const outcome = withdrawPausedServerFromTarget(binding, "paused_srv");
    expect(outcome.action).toBe("withdrawn");
    const updated = fs.readFileSync(traeFile, "utf8");
    expect(updated).toContain("// user managed header");
    expect(updated).toContain("// sibling comment stays");
    expect(listMcpServerNamesInTraeJsonc(updated)).toEqual(["active_srv"]);
  });

  it("fails closed on TRAE mcpServers: null, rejects empty server names, and ignores explicit sse on import", () => {
    const nullServersDoc = '{"mcpServers": null}';
    expect(() => listMcpServerNamesInTraeJsonc(nullServersDoc)).toThrow(
      /mcpServers 必须为对象映射/,
    );
    expect(() => readAllTraeMcpEntries(nullServersDoc)).toThrow(
      /mcpServers 必须为对象映射/,
    );
    expect(() =>
      mergeTraeMcpJsonc(nullServersDoc, [makeServer({ name: "ok" })]),
    ).toThrow(/mcpServers 必须为对象映射/);
    expect(() => removeTraeMcpJsoncServers(nullServersDoc, ["ok"])).toThrow(
      /mcpServers 必须为对象映射/,
    );

    expect(() =>
      mergeTraeMcpJsonc("{}", [makeServer({ name: "   " })]),
    ).toThrow(/不能为空/);
    expect(() =>
      buildTraeMcpPreview([makeServer({ name: "" })]),
    ).toThrow(/不能为空/);

    const tempDir = createTempRoot("prompthub-trae-import-sse-");
    const filePath = path.join(tempDir, "mcp.json");
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        mcpServers: {
          valid_http: { url: "https://mcp.example.com/v1" },
          legacy_type_sse: { type: "sse", url: "https://mcp.example.com/sse" },
          legacy_transport_sse: {
            transport: "sse",
            url: "https://mcp.example.com/sse2",
          },
        },
      }),
      "utf8",
    );

    const imported = readMcpTargetServers(filePath, "trae", 1700000000000);
    expect(imported.map((item) => item.name)).toEqual(["valid_http"]);
    expect(imported[0].transport).toBe("streamable-http");
  });
});
