/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import { KNOWN_RULE_FILE_TEMPLATES as RULE_TEMPLATES } from "@prompthub/shared/constants/rules";
import { isMcpTargetKind, type McpServerConfig } from "@prompthub/shared/types/mcp";
import {
  CoreMcpLibraryService,
  buildDshMcpPreview,
  buildHermesMcpPreview,
  configureRuntimePaths,
  discoverDshPatchFiles,
  getDatabasePath,
  getMcpTargetPresets,
  listMcpServerNamesInDshYaml,
  listMcpServerNamesInHermesYaml,
  mergeDshMcpYaml,
  mergeHermesMcpYaml,
  readDshMcpEntryObject,
  readHermesMcpEntryObject,
  redactDshMcpYamlContent,
  redactHermesMcpYamlContent,
  removeDshMcpYamlServers,
  removeHermesMcpYamlServers,
  resetRuntimePaths,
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
    id: "srv-1",
    name: "context7",
    displayName: "Context7",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    env: { API_TOKEN: "plain-secret-value" },
    envRefs: { WORKSPACE_KEY: "${WORKSPACE_KEY}" },
    enabled: true,
    source: { type: "manual" },
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides,
  };
}

afterEach(() => {
  closeDatabase();
  resetRuntimePaths();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("DeepSeek Harness YAML MCP adapter", () => {
  it("merges, updates, previews, redacts, and removes servers while preserving user patches, comments, and !!js expressions", () => {
    const existing = [
      "--- # user header comment",
      "# custom theme patch",
      "- insert:",
      "    - id: custom-ui",
      '      name: "@user/custom-plugin"',
      "      config:",
      "        eval: !!js/function 'function() { return 1; }'",
      "    - id: shared-mcp",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:",
      '        serverName: "legacy_tool"',
      '        transport: "stdio"',
      '        command: "node"',
      "",
    ].join("\n");

    const stdioServer = makeServer({ name: "context7" });
    const httpServer = makeServer({
      id: "srv-2",
      name: "remote_api",
      transport: "streamable-http",
      command: undefined,
      args: undefined,
      env: undefined,
      envRefs: undefined,
      url: "https://mcp.example.com/v1",
      headers: { Authorization: "Bearer live-secret-token" },
      headerRefs: { "X-Tenant": "${TENANT_ID}" },
    });

    const merged = mergeDshMcpYaml(existing, [stdioServer, httpServer]);
    expect(merged).toContain("--- # user header comment");
    expect(merged).toContain("# custom theme patch");
    expect(merged).toContain("!!js/function 'function() { return 1; }'");
    expect(merged).toContain('name: "@user/custom-plugin"');
    expect(merged).toContain("- insert: # prompthub");
    expect(listMcpServerNamesInDshYaml(merged)).toEqual([
      "legacy_tool",
      "context7",
      "remote_api",
    ]);
    expect(readDshMcpEntryObject(merged, "remote_api")).toEqual({
      serverName: "remote_api",
      transport: "http",
      url: "https://mcp.example.com/v1",
      headers: {
        Authorization: "Bearer live-secret-token",
        "X-Tenant": "${TENANT_ID}",
      },
    });

    const redacted = redactDshMcpYamlContent(merged);
    expect(redacted).not.toContain("plain-secret-value");
    expect(redacted).not.toContain("live-secret-token");
    expect(redacted).toContain("${WORKSPACE_KEY}");
    expect(redacted).toContain("${TENANT_ID}");

    const preview = buildDshMcpPreview([stdioServer]);
    expect(preview).not.toContain("plain-secret-value");
    expect(preview).toContain("${WORKSPACE_KEY}");

    const removedLegacy = removeDshMcpYamlServers(merged, ["legacy_tool"]);
    expect(listMcpServerNamesInDshYaml(removedLegacy)).toEqual([
      "context7",
      "remote_api",
    ]);
    expect(removedLegacy).toContain('name: "@user/custom-plugin"');
    expect(removedLegacy).toContain("!!js/function 'function() { return 1; }'");

    const removedAll = removeDshMcpYamlServers(
      mergeDshMcpYaml("[]\n", [stdioServer]),
      ["context7"],
    );
    expect(removedAll).toBe("[]\n");
  });

  it("rejects invalid server names, sse transport, and corrupted YAML fail-closed", () => {
    const badName = makeServer({ name: "bad name with spaces" });
    expect(() => mergeDshMcpYaml("", [badName])).toThrow(/1–32/);

    const sseServer = makeServer({
      name: "sse_srv",
      transport: "sse",
      command: undefined,
      url: "https://mcp.example.com/sse",
    });
    expect(() => mergeDshMcpYaml("", [sseServer])).toThrow(/sse/);

    expect(() =>
      mergeDshMcpYaml("not_a_list: true\n", [makeServer({})]),
    ).toThrow(/YAML 列表/);
    expect(() =>
      listMcpServerNamesInDshYaml("- insert:\n    - [unterminated\n"),
    ).toThrow(/语法损坏/);
  });

  it("discovers profiles/desktop, profiles/web, and legacy config.yaml in priority order", () => {
    const dshHome = createTempRoot("prompthub-dsh-home-");
    const webPatch = path.join(dshHome, "profiles", "web", "cordis.patch.yml");
    const desktopPatch = path.join(
      dshHome,
      "profiles",
      "desktop",
      "cordis.patch.yml",
    );
    fs.mkdirSync(path.dirname(webPatch), { recursive: true });
    fs.mkdirSync(path.dirname(desktopPatch), { recursive: true });
    fs.writeFileSync(webPatch, "[]\n");
    fs.writeFileSync(desktopPatch, "[]\n");

    expect(discoverDshPatchFiles(dshHome)).toEqual([desktopPatch, webPatch]);

    const legacyHome = createTempRoot("prompthub-dsh-legacy-");
    const legacyFile = path.join(legacyHome, "config.yaml");
    fs.writeFileSync(legacyFile, "[]\n");
    expect(discoverDshPatchFiles(legacyHome)).toEqual([legacyFile]);
  });
});

describe("Hermes Agent YAML MCP adapter", () => {
  it("merges, updates, redacts, and removes mcp_servers while preserving model, provider, and comments", () => {
    const existing = [
      "# Hermes main configuration",
      "model: anthropic/claude-sonnet-4",
      "provider:",
      "  base_url: https://api.example.com",
      "terminal:",
      "  backend: local",
      "",
    ].join("\n");

    const stdioServer = makeServer({ name: "filesystem" });
    const httpServer = makeServer({
      id: "srv-2",
      name: "docs_http",
      transport: "streamable-http",
      command: undefined,
      args: undefined,
      env: undefined,
      envRefs: undefined,
      url: "https://docs.example.com/mcp",
      headers: { Authorization: "Bearer hermes-secret" },
    });

    const merged = mergeHermesMcpYaml(existing, [stdioServer, httpServer]);
    expect(merged).toContain("# Hermes main configuration");
    expect(merged).toContain("model: anthropic/claude-sonnet-4");
    expect(merged).toContain("base_url: https://api.example.com");
    expect(merged).toContain("backend: local");
    expect(listMcpServerNamesInHermesYaml(merged)).toEqual([
      "filesystem",
      "docs_http",
    ]);
    expect(readHermesMcpEntryObject(merged, "docs_http")).toEqual({
      url: "https://docs.example.com/mcp",
      headers: { Authorization: "Bearer hermes-secret" },
    });

    const redacted = redactHermesMcpYamlContent(merged);
    expect(redacted).not.toContain("plain-secret-value");
    expect(redacted).not.toContain("hermes-secret");
    expect(redacted).toContain("${WORKSPACE_KEY}");

    const preview = buildHermesMcpPreview([stdioServer]);
    expect(preview).not.toContain("plain-secret-value");
    expect(preview).toContain("mcp_servers:");

    const afterRemove = removeHermesMcpYamlServers(merged, ["filesystem"]);
    expect(listMcpServerNamesInHermesYaml(afterRemove)).toEqual(["docs_http"]);
    expect(afterRemove).toContain("model: anthropic/claude-sonnet-4");
  });

  it("fails closed on corrupted YAML or non-map root/mcp_servers", () => {
    expect(() =>
      mergeHermesMcpYaml("- just-a-list\n", [makeServer({})]),
    ).toThrow(/对象映射/);
    expect(() =>
      mergeHermesMcpYaml("mcp_servers:\n  - invalid\n", [makeServer({})]),
    ).toThrow(/对象映射/);
    expect(() =>
      listMcpServerNamesInHermesYaml("model: [unclosed\n"),
    ).toThrow(/语法损坏/);
  });
});

describe("CoreMcpLibraryService end-to-end YAML round-trip & Reasonix/Hermes/DSH contracts", () => {
  it("applies, sync-checks, inspects status, and removes servers on DeepSeek Harness and Hermes targets", () => {
    const tempRoot = createTempRoot("prompthub-mcp-yaml-e2e-");
    const profileDir = path.join(tempRoot, "profile");
    fs.mkdirSync(profileDir, { recursive: true });
    configureRuntimePaths({ userDataPath: profileDir });
    initDatabase(getDatabasePath());

    const service = new CoreMcpLibraryService();
    const created = service.createServer({
      name: "context7",
      displayName: "Context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      env: { API_KEY: "super-secret" },
      enabled: true,
    });

    const dshPatchPath = path.join(
      tempRoot,
      ".dsh",
      "profiles",
      "web",
      "cordis.patch.yml",
    );
    const hermesConfigPath = path.join(tempRoot, ".hermes", "config.yaml");
    fs.mkdirSync(path.dirname(hermesConfigPath), { recursive: true });
    fs.writeFileSync(hermesConfigPath, "model: deepseek-chat\n", "utf8");

    const dshApply = service.apply({
      target: "deepseek-harness",
      scope: "global",
      path: dshPatchPath,
      serverIds: [created.id],
    });
    expect(dshApply.appliedServerNames).toEqual(["context7"]);
    expect(dshApply.content).not.toContain("super-secret");
    expect(fs.readFileSync(dshPatchPath, "utf8")).toContain("super-secret");

    const hermesApply = service.apply({
      target: "hermes",
      scope: "global",
      path: hermesConfigPath,
      serverIds: [created.id],
    });
    expect(hermesApply.appliedServerNames).toEqual(["context7"]);
    expect(hermesApply.content).not.toContain("super-secret");
    expect(fs.readFileSync(hermesConfigPath, "utf8")).toContain(
      "model: deepseek-chat",
    );

    const syncChecks = service.checkServerTargetSync(created.id);
    expect(syncChecks).toHaveLength(2);
    for (const check of syncChecks) {
      expect(check.status).toBe("synced");
    }

    const statuses = service.getTargetStatus([
      {
        id: "deepseek-harness",
        target: "deepseek-harness",
        scope: "global",
        label: "DeepSeek Harness",
        path: dshPatchPath,
        platformId: "deepseek-harness",
      },
      {
        id: "hermes",
        target: "hermes",
        scope: "global",
        label: "Hermes Agent",
        path: hermesConfigPath,
        platformId: "hermes",
      },
    ]);
    expect(statuses[0].serverNames).toEqual(["context7"]);
    expect(statuses[1].serverNames).toEqual(["context7"]);

    service.removeFromTarget({
      target: "deepseek-harness",
      scope: "global",
      path: dshPatchPath,
      serverIds: [created.id],
    });
    service.removeFromTarget({
      target: "hermes",
      scope: "global",
      path: hermesConfigPath,
      serverIds: [created.id],
    });
    expect(listMcpServerNamesInDshYaml(fs.readFileSync(dshPatchPath, "utf8"))).toEqual([]);
    expect(
      listMcpServerNamesInHermesYaml(fs.readFileSync(hermesConfigPath, "utf8")),
    ).toEqual([]);
    expect(fs.readFileSync(hermesConfigPath, "utf8")).toContain(
      "model: deepseek-chat",
    );
  });

  it("registers global presets for DeepSeek Harness and Hermes while keeping Reasonix workspace-scoped and rule-enabled", () => {
    const presets = getMcpTargetPresets("/home/tester", "darwin", {
      DSH_HOME: "/custom/dsh",
      HERMES_HOME: "/custom/hermes",
    });
    const byId = Object.fromEntries(presets.map((preset) => [preset.id, preset]));
    expect(byId["deepseek-harness"]).toMatchObject({
      target: "deepseek-harness",
      path: "/custom/dsh/profiles/web/cordis.patch.yml",
    });
    expect(byId.hermes).toMatchObject({
      target: "hermes",
      path: "/custom/hermes/config.yaml",
    });
    expect(byId.reasonix).toBeUndefined();
    expect(isMcpTargetKind("reasonix")).toBe(true);
    expect(getPlatformById("reasonix")?.mcpRelativePath).toBeUndefined();

    expect(getPlatformById("hermes")?.globalRuleFile).toBe("SOUL.md");
    expect(getPlatformById("deepseek-harness")?.globalRuleFile).toBe("AGENTS.md");
    expect(getPlatformById("reasonix")?.globalRuleFile).toBe("REASONIX.md");
    expect(RULE_TEMPLATES["hermes-global"]?.name).toBe("SOUL.md");
    expect(RULE_TEMPLATES["deepseek-harness-global"]?.name).toBe("AGENTS.md");
    expect(RULE_TEMPLATES["reasonix-global"]?.name).toBe("REASONIX.md");
  });
});
