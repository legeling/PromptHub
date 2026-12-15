/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "@prompthub/db";
import {
  getPlatformById,
  SKILL_PLATFORMS,
} from "@prompthub/shared/constants/platforms";
import type { McpServerConfig } from "@prompthub/shared/types/mcp";
import {
  CoreMcpLibraryService,
  buildTraeMcpPreview,
  configureRuntimePaths,
  discoverCodebuddyMcpConfigPath,
  getDatabasePath,
  getMcpTargetPresets,
  listMcpServerNamesInTraeJsonc,
  mergeTraeMcpJsonc,
  readAllTraeMcpEntries,
  readTraeMcpEntryObject,
  redactTraeMcpJsoncContent,
  removeTraeMcpJsoncServers,
  resetRuntimePaths,
  resolveTraeMcpConfigPath,
} from "../src";
import { createSkillPlatformService } from "../src/skills/platform-service";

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
    id: "srv-trae-1",
    name: "context7",
    displayName: "Context7",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    env: { API_TOKEN: "plain-trae-secret" },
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

describe("TRAE IDE & TRAE IDE CN JSONC MCP adapter", () => {
  it("merges and removes servers while preserving comments, trailing commas, non-MCP keys, and sibling gallery fields", () => {
    const existing = [
      "{",
      "  // user gallery settings",
      '  "theme": "dark",',
      '  "mcpServers": {',
      "    /* existing gallery entry */",
      '    "mine": {',
      '      "command": "uvx",',
      '      "args": ["mine-mcp"],',
      '      "cwd": "/work",',
      '      "disabled": true,',
      '      "fromGalleryId": "g-1",',
      "    },",
      "  },",
      "}",
      "",
    ].join("\n");

    const stdio = makeServer({ name: "fs_local" });
    const http = makeServer({
      id: "srv-trae-2",
      name: "remote_docs",
      transport: "streamable-http",
      command: undefined,
      args: undefined,
      env: undefined,
      envRefs: undefined,
      url: "https://mcp.example.com/v1",
      headers: {
        Authorization: "Bearer ${TOKEN}:raw-secret",
        "X-Plain": "raw-header-value",
      },
      headerRefs: {
        "X-Pure": "${PURE_HEADER}",
      },
    });

    const merged = mergeTraeMcpJsonc(existing, [stdio, http]);
    expect(merged).toContain("// user gallery settings");
    expect(merged).toContain("/* existing gallery entry */");
    expect(merged).toContain('"theme": "dark"');
    expect(merged).toContain('"fromGalleryId": "g-1"');
    expect(merged).toContain('"cwd": "/work"');
    expect(listMcpServerNamesInTraeJsonc(merged)).toEqual([
      "mine",
      "fs_local",
      "remote_docs",
    ]);

    const fsEntry = readTraeMcpEntryObject(merged, "fs_local");
    expect(fsEntry).toEqual({
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      env: {
        API_TOKEN: "plain-trae-secret",
        WORKSPACE_KEY: "${WORKSPACE_KEY}",
      },
    });
    expect(fsEntry).not.toHaveProperty("type");
    expect(fsEntry).not.toHaveProperty("transport");

    const httpEntry = readTraeMcpEntryObject(merged, "remote_docs");
    expect(httpEntry).toEqual({
      url: "https://mcp.example.com/v1",
      headers: {
        Authorization: "Bearer ${TOKEN}:raw-secret",
        "X-Plain": "raw-header-value",
        "X-Pure": "${PURE_HEADER}",
      },
    });
    expect(httpEntry).not.toHaveProperty("type");
    expect(httpEntry).not.toHaveProperty("transport");

    const redacted = redactTraeMcpJsoncContent(merged);
    expect(redacted).toContain("// user gallery settings");
    expect(redacted).toContain("${WORKSPACE_KEY}");
    expect(redacted).toContain("${PURE_HEADER}");
    expect(redacted).not.toContain("plain-trae-secret");
    expect(redacted).not.toContain("raw-secret");
    expect(redacted).not.toContain("raw-header-value");

    const preview = buildTraeMcpPreview([stdio, http]);
    expect(preview).toContain("${WORKSPACE_KEY}");
    expect(preview).toContain("${PURE_HEADER}");
    expect(preview).not.toContain("plain-trae-secret");
    expect(preview).not.toContain("raw-secret");
    expect(preview).not.toContain("raw-header-value");

    const removed = removeTraeMcpJsoncServers(merged, [
      "fs_local",
      "remote_docs",
    ]);
    expect(listMcpServerNamesInTraeJsonc(removed)).toEqual(["mine"]);
    expect(removed).toContain("// user gallery settings");
    expect(removed).toContain('"theme": "dark"');
    expect(removed).toContain('"fromGalleryId": "g-1"');
  });

  it("fails closed on sse transport, corrupted JSONC, non-object roots, and non-map mcpServers", () => {
    const sseServer = makeServer({
      name: "legacy_sse",
      transport: "sse",
      command: undefined,
      url: "https://mcp.example.com/sse",
    });
    expect(() => mergeTraeMcpJsonc("{}", [sseServer])).toThrow(/sse/);
    expect(() => buildTraeMcpPreview([sseServer])).toThrow(/sse/);

    const badJsonc = '{ "mcpServers": { "broken": [1, 2 ';
    expect(() => listMcpServerNamesInTraeJsonc(badJsonc)).toThrow(/语法损坏/);
    expect(() => readAllTraeMcpEntries(badJsonc)).toThrow(/语法损坏/);
    expect(() => mergeTraeMcpJsonc(badJsonc, [makeServer({})])).toThrow(
      /语法损坏/,
    );
    expect(() => removeTraeMcpJsoncServers(badJsonc, ["context7"])).toThrow(
      /语法损坏/,
    );
    expect(redactTraeMcpJsoncContent(badJsonc)).toBe("[MCP content redacted]");

    for (const invalidShape of ["[]", '{"mcpServers": []}', '{"mcpServers": "bad"}']) {
      expect(() => listMcpServerNamesInTraeJsonc(invalidShape)).toThrow();
      expect(() => mergeTraeMcpJsonc(invalidShape, [makeServer({})])).toThrow();
      expect(() =>
        removeTraeMcpJsoncServers(invalidShape, ["context7"]),
      ).toThrow();
    }
  });

  it("redacts sibling credential keys inside non-MCP fields in TRAE JSONC", () => {
    const withSiblingSecret = [
      "{",
      "  // keep comment",
      '  "api_key": "sk-top-level-secret",',
      '  "provider": { "access_token": "tok-nested", "safeRef": "${SAFE_REF}" },',
      '  "mcpServers": {}',
      "}",
    ].join("\n");

    const redacted = redactTraeMcpJsoncContent(withSiblingSecret);
    expect(redacted).toContain("// keep comment");
    expect(redacted).toContain("${SAFE_REF}");
    expect(redacted).not.toContain("sk-top-level-secret");
    expect(redacted).not.toContain("tok-nested");
  });

  it("runs CoreMcpLibraryService apply, sync-check, status, and remove round-trip for trae and trae-cn", () => {
    const tempRoot = createTempRoot("prompthub-trae-e2e-");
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
      env: { API_KEY: "trae-live-secret" },
      enabled: true,
    });

    const traeCnPath = path.join(tempRoot, "Trae CN", "User", "mcp.json");
    fs.mkdirSync(path.dirname(traeCnPath), { recursive: true });
    fs.writeFileSync(
      traeCnPath,
      '{\n  // existing comment\n  "mcpServers": {}\n}\n',
      "utf8",
    );

    const applied = service.apply({
      target: "trae-cn",
      scope: "global",
      path: traeCnPath,
      serverIds: [created.id],
    });
    expect(applied.appliedServerNames).toEqual(["context7"]);
    expect(applied.content).not.toContain("trae-live-secret");
    expect(fs.readFileSync(traeCnPath, "utf8")).toContain("// existing comment");

    const checks = service.checkServerTargetSync(created.id);
    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe("synced");

    const status = service.getTargetStatus([
      {
        id: "trae-cn",
        target: "trae-cn",
        scope: "global",
        label: "TRAE IDE CN",
        path: traeCnPath,
        platformId: "trae-cn",
      },
    ]);
    expect(status[0].serverNames).toEqual(["context7"]);

    service.removeFromTarget({
      target: "trae-cn",
      scope: "global",
      path: traeCnPath,
      serverIds: [created.id],
    });
    expect(
      listMcpServerNamesInTraeJsonc(fs.readFileSync(traeCnPath, "utf8")),
    ).toEqual([]);
    expect(fs.readFileSync(traeCnPath, "utf8")).toContain("// existing comment");
  });

  it("resolves cross-OS TRAE and TRAE CN userData MCP paths accurately", () => {
    expect(resolveTraeMcpConfigPath("trae-cn", "/Users/alice", "darwin", {})).toBe(
      "/Users/alice/Library/Application Support/Trae CN/User/mcp.json",
    );
    expect(resolveTraeMcpConfigPath("trae", "/Users/alice", "darwin", {})).toBe(
      "/Users/alice/Library/Application Support/Trae/User/mcp.json",
    );
    expect(
      resolveTraeMcpConfigPath("trae-cn", "/home/alice", "linux", {
        XDG_CONFIG_HOME: "/home/alice/.xdg",
      }),
    ).toBe("/home/alice/.xdg/Trae CN/User/mcp.json");
    expect(
      resolveTraeMcpConfigPath("trae", "C:\\Users\\alice", "win32", {
        APPDATA: "D:\\Roaming",
      }),
    ).toBe(path.win32.join("D:\\Roaming", "Trae", "User", "mcp.json"));

    const macPresets = getMcpTargetPresets("/Users/alice", "darwin", {});
    expect(macPresets.find((preset) => preset.id === "trae-cn")?.path).toBe(
      "/Users/alice/Library/Application Support/Trae CN/User/mcp.json",
    );
    expect(macPresets.find((preset) => preset.id === "trae")?.path).toBe(
      "/Users/alice/Library/Application Support/Trae/User/mcp.json",
    );
  });
});

describe("TRAE copy-only Skills distribution policy", () => {
  it("declares copy-only mode and falls back to real directory copy even when symlink install is requested", async () => {
    expect(getPlatformById("trae")?.skillDistributionMode).toBe("copy-only");
    expect(getPlatformById("trae-cn")?.skillDistributionMode).toBe("copy-only");

    const tempRoot = createTempRoot("prompthub-trae-skills-");
    const profileDir = path.join(tempRoot, "profile");
    fs.mkdirSync(profileDir, { recursive: true });
    configureRuntimePaths({ userDataPath: profileDir });
    const repoDir = path.join(tempRoot, "managed", "pdf-reader");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "SKILL.md"),
      "---\nname: pdf-reader\n---\n# PDF Reader\n",
      "utf8",
    );

    const platformService = createSkillPlatformService({
      getSupportedPlatforms: () => SKILL_PLATFORMS,
      getPlatformRootDir: (platform) => path.join(tempRoot, "roots", platform.id),
      getPlatformSkillsDir: (platform) =>
        path.join(tempRoot, "roots", platform.id, platform.skillsRelativePath),
      saveContentToLocalRepo: async () => repoDir,
      getSkillsDirAccessor: () => path.join(tempRoot, "managed"),
      initSkillsDir: async () => undefined,
    });

    for (const targetId of ["trae", "trae-cn"]) {
      const result = await platformService.installSkillMdSymlink(
        "pdf-reader",
        "---\nname: pdf-reader\n---\n# PDF Reader\n",
        targetId,
        repoDir,
      );
      expect(result).toEqual({
        requestedMode: "symlink",
        effectiveMode: "copy",
        fallbackReason: "platform-requires-copy",
      });
      const installedDir = path.join(
        tempRoot,
        "roots",
        targetId,
        "skills",
        "pdf-reader",
      );
      expect(fs.lstatSync(installedDir).isSymbolicLink()).toBe(false);
      expect(fs.lstatSync(installedDir).isDirectory()).toBe(true);
      expect(fs.existsSync(path.join(installedDir, "SKILL.md"))).toBe(true);
    }
  });
});

describe("CodeBuddy multi-path MCP discovery and CODEBUDDY_CONFIG_DIR", () => {
  it("resolves .mcp.json -> mcp.json -> .codebuddy.json in priority order without losing legacy files", () => {
    const homeDir = createTempRoot("prompthub-codebuddy-home-");
    const cbRoot = path.join(homeDir, ".codebuddy");
    fs.mkdirSync(cbRoot, { recursive: true });

    // 1. None exist -> default .mcp.json
    expect(discoverCodebuddyMcpConfigPath(cbRoot, homeDir, {})).toBe(
      path.join(cbRoot, ".mcp.json"),
    );

    // 2. Only ~/.codebuddy.json exists -> hits ~/.codebuddy.json
    const homeSidecar = path.join(homeDir, ".codebuddy.json");
    fs.writeFileSync(homeSidecar, '{"mcpServers":{}}\n', "utf8");
    expect(discoverCodebuddyMcpConfigPath(cbRoot, homeDir, {})).toBe(homeSidecar);
    expect(
      getMcpTargetPresets(homeDir, "darwin", {}).find(
        (preset) => preset.id === "codebuddy",
      )?.path,
    ).toBe(homeSidecar);

    // 3. mcp.json added inside root -> wins over ~/.codebuddy.json
    const rootMcpJson = path.join(cbRoot, "mcp.json");
    fs.writeFileSync(rootMcpJson, '{"mcpServers":{}}\n', "utf8");
    expect(discoverCodebuddyMcpConfigPath(cbRoot, homeDir, {})).toBe(rootMcpJson);

    // 4. .mcp.json added inside root -> wins over mcp.json
    const rootDotMcp = path.join(cbRoot, ".mcp.json");
    fs.writeFileSync(rootDotMcp, '{"mcpServers":{}}\n', "utf8");
    expect(discoverCodebuddyMcpConfigPath(cbRoot, homeDir, {})).toBe(rootDotMcp);

    // 5. CODEBUDDY_CONFIG_DIR redirects both root and sidecar lookup
    const envDir = createTempRoot("prompthub-codebuddy-env-");
    const envSidecar = path.join(envDir, ".codebuddy.json");
    fs.writeFileSync(envSidecar, '{"mcpServers":{}}\n', "utf8");
    expect(
      getMcpTargetPresets(homeDir, "darwin", {
        CODEBUDDY_CONFIG_DIR: envDir,
      }).find((preset) => preset.id === "codebuddy")?.path,
    ).toBe(envSidecar);
  });
});
