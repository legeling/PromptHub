import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  closeDatabase,
  FolderDB,
  initDatabase,
  MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX,
  PromptDB,
} from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import { redactMcpLibraryForTransport } from "@prompthub/shared/utils/mcp-config";
import {
  buildZedMcpPreview,
  cleanupSkillDangling,
  configureRuntimePaths,
  CoreMcpLibraryService,
  getDatabasePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  inspectSkillDanglingStatus,
  inspectSkillSameNameConflict,
  mergeZedMcpJsonc,
  readAllZedMcpEntries,
  redactZedMcpJsoncContent,
  removeZedMcpJsoncServers,
  resetRuntimePaths,
  resolveSkillSameNameConflict,
  SkillDB,
} from "../src";
import { createCliWorkspaceBundle } from "../src/cli/workspace-sync";
import {
  readImportServersFromContent,
  readMcpTargetServers,
} from "../src/mcp-import";
import { createSkillPlatformService } from "../src/skills/platform-service";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  closeDatabase();
  resetRuntimePaths();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Wave 4 Zed independent built-in platform (JSONC context_servers MCP & no-skills safety)", () => {
  it("resolves cross-platform roots with Linux-only XDG_CONFIG_HOME and symlink fallback, and exposes native zed MCP preset", () => {
    const sandbox = createTempDir("zed-roots-");
    const homeDir = path.join(sandbox, "home");
    const xdgDir = path.join(sandbox, "xdg-config");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(xdgDir, { recursive: true });

    const zed = getPlatformById("zed");
    expect(zed).toBeDefined();

    // macOS 固定 ~/.config/zed，即使设置了 XDG_CONFIG_HOME 也不偏移
    expect(
      getDefaultPlatformRootDir(
        zed!,
        "darwin",
        { HOME: homeDir, XDG_CONFIG_HOME: xdgDir },
        homeDir,
      ),
    ).toBe(path.join(homeDir, ".config", "zed"));

    // Windows 固定 %APPDATA%\Zed，忽略 XDG_CONFIG_HOME
    expect(
      getDefaultPlatformRootDir(
        zed!,
        "win32",
        {
          APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
          XDG_CONFIG_HOME: "/tmp/should-ignore",
        },
        "C:\\Users\\alice",
      ).replace(/\\/g, "/"),
    ).toBe("C:/Users/alice/AppData/Roaming/Zed");

    // Linux 优先安全非软链的 $XDG_CONFIG_HOME/zed
    expect(
      getDefaultPlatformRootDir(
        zed!,
        "linux",
        { HOME: homeDir, XDG_CONFIG_HOME: xdgDir },
        homeDir,
      ),
    ).toBe(path.join(xdgDir, "zed"));

    // Linux 下 $XDG_CONFIG_HOME 为软链时安全回退 ~/.config/zed
    if (process.platform !== "win32") {
      const outside = path.join(sandbox, "outside-xdg");
      fs.mkdirSync(outside, { recursive: true });
      const linkedXdg = path.join(sandbox, "linked-xdg");
      fs.symlinkSync(outside, linkedXdg);
      expect(
        getDefaultPlatformRootDir(
          zed!,
          "linux",
          { HOME: homeDir, XDG_CONFIG_HOME: linkedXdg },
          homeDir,
        ),
      ).toBe(path.join(homeDir, ".config", "zed"));
    }

    // MCP target preset 绑定到 zed 平台与 settings.json，支持自定义根覆盖
    const presets = getMcpTargetPresets(homeDir, "darwin", { HOME: homeDir });
    const zedPreset = presets.find((item) => item.id === "zed");
    expect(zedPreset).toEqual({
      id: "zed",
      target: "zed",
      scope: "global",
      label: "Zed",
      path: path.join(homeDir, ".config", "zed", "settings.json"),
      platformId: "zed",
    });

    const customZedRoot = path.join(sandbox, "custom-zed");
    const overridden = getMcpTargetPresets(
      homeDir,
      "darwin",
      { HOME: homeDir },
      { zed: { rootPath: customZedRoot } },
    );
    expect(overridden.find((item) => item.id === "zed")?.path).toBe(
      path.join(customZedRoot, "settings.json"),
    );
  });

  it("performs lossless JSONC context_servers apply, sync-check, preview/redact, pause/resume, remove, and cross-dir restore while preserving comments and extra fields", () => {
    const sandbox = createTempDir("zed-mcp-roundtrip-");
    const dataDir = path.join(sandbox, "data");
    const zedRoot = path.join(sandbox, "zed-config");
    const settingsPath = path.join(zedRoot, "settings.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(zedRoot, { recursive: true });

    // 含 UTF-8 BOM、行注释、块注释、尾逗号、编辑器配置、已有用户服务以及待更新条目的扩展字段
    const initialJsonc =
      "\uFEFF{\n" +
      "  // Editor theme settings\n" +
      '  "theme": "One Dark",\n' +
      "  /* Keep font size untouched */\n" +
      '  "buffer_font_size": 14,\n' +
      '  "context_servers": {\n' +
      "    // User existing extension server\n" +
      '    "user-ext": {\n' +
      '      "command": "uvx",\n' +
      '      "args": ["mcp-user"],\n' +
      '      "settings": { "workspace": "demo" },\n' +
      "    },\n" +
      "    // Managed server with user extra fields\n" +
      '    "docs-stdio": {\n' +
      '      "command": "old-cmd",\n' +
      '      "enabled": false,\n' +
      '      "timeout": 90,\n' +
      '      "oauth": { "client_id": "keep-client" },\n' +
      '      "settings": { "mode": "strict" },\n' +
      "    },\n" +
      "  },\n" +
      "}\n";
    fs.writeFileSync(settingsPath, initialJsonc, "utf8");

    configureRuntimePaths({ userDataPath: dataDir });
    initDatabase(path.join(dataDir, "prompthub.db"));
    const service = new CoreMcpLibraryService();

    const stdioServer = service.createServer({
      name: "docs-stdio",
      transport: "stdio",
      command: "node",
      args: ["server.js", "--port=8080"],
      cwd: "/should-not-leak-to-zed",
      env: { API_TOKEN: "plain-secret-123" },
      envRefs: { WORKSPACE_KEY: "${ZED_WORKSPACE_KEY}" },
      enabled: true,
    });
    const httpServer = service.createServer({
      name: "remote-http",
      transport: "streamable-http",
      url: "https://mcp.example.com/v1",
      headers: { Authorization: "Bearer secret-header" },
      headerRefs: { "X-Team": "${TEAM_ID}" },
      enabled: true,
    });
    const sseServer = service.createServer({
      name: "legacy-sse",
      transport: "sse",
      url: "https://sse.example.com/events",
      enabled: true,
    });

    // SSE 传输在 Zed 上必须 fail-closed 拒绝
    expect(() =>
      service.apply({
        target: "zed",
        scope: "global",
        path: settingsPath,
        serverIds: [sseServer.id],
      }),
    ).toThrow(/不支持 sse/);

    // 预览与脱敏保留 ${VAR} 引用并掩码明文凭据（含直接检验 args flag 与 URL query 凭据脱敏）
    const preview = service.preview("zed", [stdioServer.id, httpServer.id]);
    expect(preview).toContain('"context_servers"');
    expect(preview).toContain("${ZED_WORKSPACE_KEY}");
    expect(preview).toContain("${TEAM_ID}");
    expect(preview).not.toContain("plain-secret-123");
    expect(preview).not.toContain("secret-header");
    const directPreview = buildZedMcpPreview([
      {
        ...stdioServer,
        args: ["server.js", "--api-key=super-secret-value"],
      },
      {
        ...httpServer,
        url: "https://mcp.example.com/v1?token=raw-query-token",
      },
    ]);
    expect(directPreview).not.toContain("super-secret-value");
    expect(directPreview).not.toContain("raw-query-token");

    // 首次 apply（docs-stdio 已存在需 force: true）
    const applyResult = service.apply({
      target: "zed",
      scope: "global",
      path: settingsPath,
      serverIds: [stdioServer.id, httpServer.id],
      force: true,
    });
    expect(applyResult.appliedServerNames.sort()).toEqual([
      "docs-stdio",
      "remote-http",
    ]);
    // 返回脱敏内容保留注释且不泄露明文密钥
    expect(applyResult.content).toContain("// Editor theme settings");
    expect(applyResult.content).not.toContain("plain-secret-123");
    expect(applyResult.content).not.toContain("secret-header");

    // 核对落盘真实 JSONC：保留 BOM、注释、编辑器配置、user-ext 及 docs-stdio 的扩展字段
    const onDisk = fs.readFileSync(settingsPath, "utf8");
    expect(onDisk.startsWith("\uFEFF")).toBe(true);
    expect(onDisk).toContain("// Editor theme settings");
    expect(onDisk).toContain("/* Keep font size untouched */");
    expect(onDisk).toContain("// User existing extension server");
    expect(onDisk).toContain('"theme": "One Dark"');
    expect(onDisk).toContain('"buffer_font_size": 14');

    const entries = readAllZedMcpEntries(onDisk);
    expect(entries["user-ext"]).toEqual({
      command: "uvx",
      args: ["mcp-user"],
      settings: { workspace: "demo" },
    });
    expect(entries["docs-stdio"]).toEqual({
      command: "node",
      args: ["server.js", "--port=8080"],
      env: {
        API_TOKEN: "plain-secret-123",
        WORKSPACE_KEY: "${ZED_WORKSPACE_KEY}",
      },
      enabled: false,
      timeout: 90,
      oauth: { client_id: "keep-client" },
      settings: { mode: "strict" },
    });
    // 不得输出 type / source / cwd
    expect(entries["docs-stdio"]?.type).toBeUndefined();
    expect(entries["docs-stdio"]?.cwd).toBeUndefined();
    expect(entries["remote-http"]).toEqual({
      url: "https://mcp.example.com/v1",
      headers: {
        Authorization: "Bearer secret-header",
        "X-Team": "${TEAM_ID}",
      },
    });
    expect(entries["remote-http"]?.type).toBeUndefined();

    // 同步检测即使存在用户扩展字段仍精确识别为 synced
    const stdioSyncChecks = service.checkServerTargetSync(stdioServer.id);
    const httpSyncChecks = service.checkServerTargetSync(httpServer.id);
    expect(stdioSyncChecks).toHaveLength(1);
    expect(stdioSyncChecks[0]?.status).toBe("synced");
    expect(httpSyncChecks).toHaveLength(1);
    expect(httpSyncChecks[0]?.status).toBe("synced");

    // 状态查询列出 3 个服务（含 user-ext）
    const statuses = service.getTargetStatus([
      {
        id: "zed",
        target: "zed",
        scope: "global",
        label: "Zed",
        path: settingsPath,
        platformId: "zed",
      },
    ]);
    expect(statuses[0]?.exists).toBe(true);
    expect(statuses[0]?.serverNames.sort()).toEqual([
      "docs-stdio",
      "remote-http",
      "user-ext",
    ]);

    // 全局暂停撤回 remote-http，恢复后重新落盘，始终保留注释与 user-ext
    service.setServerPaused(httpServer.id, true);
    const pausedContent = fs.readFileSync(settingsPath, "utf8");
    expect(pausedContent).toContain("// Editor theme settings");
    expect(Object.keys(readAllZedMcpEntries(pausedContent)).sort()).toEqual([
      "docs-stdio",
      "user-ext",
    ]);

    service.setServerPaused(httpServer.id, false);
    const resumedContent = fs.readFileSync(settingsPath, "utf8");
    expect(Object.keys(readAllZedMcpEntries(resumedContent)).sort()).toEqual([
      "docs-stdio",
      "remote-http",
      "user-ext",
    ]);

    // 移除单个服务并验证原注释与其余条目无损保留
    service.removeFromTarget({
      target: "zed",
      scope: "global",
      path: settingsPath,
      serverIds: [httpServer.id],
    });
    const afterRemove = fs.readFileSync(settingsPath, "utf8");
    expect(afterRemove).toContain("// Editor theme settings");
    expect(afterRemove).toContain("/* Keep font size untouched */");
    expect(Object.keys(readAllZedMcpEntries(afterRemove)).sort()).toEqual([
      "docs-stdio",
      "user-ext",
    ]);

    // 导出 JSON 快照并在新目录恢复，验证 zed 绑定与跨目录配置导入均完整保留
    const exportedJson = JSON.stringify(service.read());
    closeDatabase();
    resetRuntimePaths();
    const restoredDataDir = path.join(sandbox, "restored-data");
    fs.mkdirSync(restoredDataDir, { recursive: true });
    configureRuntimePaths({ userDataPath: restoredDataDir });
    initDatabase(path.join(restoredDataDir, "prompthub.db"));
    const restoredService = new CoreMcpLibraryService();
    restoredService.read();
    restoredService.write(JSON.parse(exportedJson));
    const restoredBindings = restoredService.read().bindings;
    expect(restoredBindings.some((binding) => binding.target === "zed")).toBe(
      true,
    );
    const restoredImported = restoredService.importFromFile(settingsPath);
    expect(restoredImported.imported.map((item) => item.name)).toContain(
      "user-ext",
    );
  });

  it("imports modern and legacy Zed context_servers shapes, fails closed on corrupt JSONC / invalid UTF-8 / symlinks, and refuses local Skill writes", async () => {
    const sandbox = createTempDir("zed-security-");
    const dataDir = path.join(sandbox, "data");
    const zedRoot = path.join(sandbox, "zed-root");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(zedRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    initDatabase(path.join(dataDir, "prompthub.db"));
    const service = new CoreMcpLibraryService();
    const server = service.createServer({
      name: "guard-test",
      transport: "stdio",
      command: "node",
      args: ["app.js"],
      enabled: true,
    });

    // 兼容导入现代扁平与旧式嵌套 command.path 写法
    const legacyZedFile = path.join(zedRoot, "legacy-settings.json");
    const legacyContent =
      "{\n" +
      '  "context_servers": {\n' +
      '    "legacy-nested": {\n' +
      '      "source": "custom",\n' +
      '      "command": { "path": "npx", "args": ["-y", "demo"], "env": { "A": "1" } }\n' +
      "    },\n" +
      '    "modern-http": { "url": "https://api.example.com/mcp" }\n' +
      "  }\n" +
      "}\n";
    fs.writeFileSync(legacyZedFile, legacyContent, "utf8");
    const importedFromTarget = readMcpTargetServers(
      legacyZedFile,
      "zed",
      Date.now(),
    );
    expect(importedFromTarget.map((s) => s.name).sort()).toEqual([
      "legacy-nested",
      "modern-http",
    ]);
    expect(
      importedFromTarget.find((s) => s.name === "legacy-nested")?.command,
    ).toBe("npx");
    expect(
      readImportServersFromContent(legacyContent, Date.now(), "json").map(
        (s) => s.name,
      ).sort(),
    ).toEqual(["legacy-nested", "modern-http"]);
    const genericImported = service.importFromFile(legacyZedFile);
    expect(genericImported.imported.map((s) => s.name).sort()).toEqual([
      "legacy-nested",
      "modern-http",
    ]);
    const importedLegacy = genericImported.imported.find(
      (s) => s.name === "legacy-nested",
    );
    expect(importedLegacy?.command).toBe("npx");
    expect(importedLegacy?.args).toEqual(["-y", "demo"]);
    expect(importedLegacy?.env).toEqual({ A: "1" });

    // 损坏 JSONC 与非对象 context_servers 均 fail-closed 拒写且原文件不变
    const corruptPath = path.join(zedRoot, "corrupt.json");
    const corruptRaw = '{ "context_servers": { "broken": ';
    fs.writeFileSync(corruptPath, corruptRaw, "utf8");
    expect(() =>
      service.apply({
        target: "zed",
        scope: "global",
        path: corruptPath,
        serverIds: [server.id],
      }),
    ).toThrow(/JSONC 语法损坏/);
    expect(fs.readFileSync(corruptPath, "utf8")).toBe(corruptRaw);

    expect(() =>
      mergeZedMcpJsonc('{ "context_servers": null }', [server]),
    ).toThrow(/context_servers 必须为对象映射/);
    expect(() =>
      removeZedMcpJsoncServers('{ "context_servers": [] }', ["guard-test"]),
    ).toThrow(/context_servers 必须为对象映射/);
    expect(redactZedMcpJsoncContent("{bad")).toBe("[MCP content redacted]");
    expect(buildZedMcpPreview([server])).toContain('"context_servers"');

    // 非法 UTF-8 字节（0xFF）fail-closed 拒写且原字节不变
    const badUtf8Path = path.join(zedRoot, "bad-utf8.json");
    const badUtf8Bytes = Buffer.concat([
      Buffer.from('{"theme":"'),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    fs.writeFileSync(badUtf8Path, badUtf8Bytes);
    expect(() =>
      service.apply({
        target: "zed",
        scope: "global",
        path: badUtf8Path,
        serverIds: [server.id],
      }),
    ).toThrow(/UTF-8/);
    expect(fs.readFileSync(badUtf8Path).equals(badUtf8Bytes)).toBe(true);

    // 末级软链与祖先软链均 fail-closed 拒写
    if (process.platform !== "win32") {
      const outside = path.join(sandbox, "outside.json");
      fs.writeFileSync(outside, '{"keep":true}\n', "utf8");
      const linkedFile = path.join(zedRoot, "linked-settings.json");
      fs.symlinkSync(outside, linkedFile);
      expect(() =>
        service.apply({
          target: "zed",
          scope: "global",
          path: linkedFile,
          serverIds: [server.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.readFileSync(outside, "utf8")).toBe('{"keep":true}\n');

      const remoteDir = path.join(sandbox, "remote-zed");
      fs.mkdirSync(remoteDir, { recursive: true });
      const linkedAncestor = path.join(sandbox, "linked-zed-ancestor");
      fs.symlinkSync(remoteDir, linkedAncestor);
      expect(() =>
        service.apply({
          target: "zed",
          scope: "global",
          path: path.join(linkedAncestor, "settings.json"),
          serverIds: [server.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.existsSync(path.join(remoteDir, "settings.json"))).toBe(false);
    }

    // 无本地 Skills 目录安全护栏：拒绝分发、安全空卸载、状态恒为 false，绝不污染 zedRoot
    const zed = getPlatformById("zed")!;
    const managedRepoRoot = path.join(sandbox, "managed-skills");
    const skillSrc = path.join(managedRepoRoot, "demo-skill");
    fs.mkdirSync(skillSrc, { recursive: true });
    const skillContent = "---\nname: demo-skill\n---\n# Demo\n";
    fs.writeFileSync(path.join(skillSrc, "SKILL.md"), skillContent, "utf8");
    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [zed],
      getPlatformRootDir: () => zedRoot,
      getPlatformSkillsDir: () => zedRoot,
      saveContentToLocalRepo: async () => skillSrc,
      getSkillsDirAccessor: () => managedRepoRoot,
      initSkillsDir: async () => undefined,
    });
    await expect(
      skillService.installSkillMd("demo-skill", skillContent, "zed", skillSrc),
    ).rejects.toThrow(/不支持本地 Skills/);
    await expect(
      skillService.installSkillMdSymlink(
        "demo-skill",
        skillContent,
        "zed",
        skillSrc,
      ),
    ).rejects.toThrow(/不支持本地 Skills/);
    await expect(
      skillService.uninstallSkillMd("demo-skill", "zed"),
    ).resolves.toBeUndefined();
    expect(await skillService.getSkillMdInstallStatus("demo-skill")).toEqual({
      zed: false,
    });
    expect(fs.existsSync(path.join(zedRoot, "demo-skill"))).toBe(false);
  });

  it("respects 0444 read-only MCP targets, encrypts Zed pause extra fields without leaking secrets across reopen/redaction/export, keeps unchanged AST block comments, and blocks self-heal on skillsSupported=false", async () => {
    const sandbox = createTempDir("zed-closure-");
    const dataDir = path.join(sandbox, "data");
    const zedRoot = path.join(sandbox, "zed-root");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(zedRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const deviceKeys = new Map<string, Buffer>();
    const masterKeyStore = {
      read: (id: string) => deviceKeys.get(id) ?? null,
      write: (id: string, key: Buffer) => {
        deviceKeys.set(id, Buffer.from(key));
      },
    };
    let database = initDatabase(dbPath);
    let service = new CoreMcpLibraryService({ database, masterKeyStore });

    // 1. P2-1: 值未变时跳过 AST 改写，保留数组/对象内块注释
    const oauthSecretSentinel = "SENTINEL_ZED_OAUTH_SECRET_9911";
    const server = service.createServer({
      name: "comment-guard",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/mcp"],
      env: { MODE: "v1" },
      enabled: true,
    });
    const settingsPath = path.join(zedRoot, "settings.json");
    const initialJsonc =
      "{\n" +
      '  "context_servers": {\n' +
      '    "comment-guard": {\n' +
      '      "command": "npx",\n' +
      '      "args": [/* keep-inline-arg-comment */ "-y", "@acme/mcp"],\n' +
      '      "env": { "MODE": "v0" },\n' +
      '      "enabled": false,\n' +
      '      "timeout": 45,\n' +
      `      "oauth": { "client_id": "zed-oauth", "client_secret": "${oauthSecretSentinel}" },\n` +
      '      "settings": { "max_results": 20 },\n' +
      "    },\n" +
      "  },\n" +
      "}\n";
    fs.writeFileSync(settingsPath, initialJsonc, {
      encoding: "utf8",
      mode: 0o644,
    });
    if (process.platform !== "win32") {
      fs.chmodSync(settingsPath, 0o644);
    }

    service.apply({
      target: "zed",
      scope: "global",
      path: settingsPath,
      serverIds: [server.id],
      force: true,
    });
    const afterApply = fs.readFileSync(settingsPath, "utf8");
    expect(afterApply).toContain("/* keep-inline-arg-comment */");
    if (process.platform !== "win32") {
      expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o644);
    }

    // 2. 安全 P1 + P1-2: 两轮跨 SQLite 重开 pause -> resume，
    //    暂停期间 SQLite 绑定表、脱敏返回体、CLI 工作区导出零 client_secret 明文，
    //    仅密文落于 mcp_secrets，恢复后完整还原 4 项扩展字段并清理凭据条目
    for (let round = 1; round <= 2; round += 1) {
      const pausedResult = service.setServerPaused(server.id, true);
      expect(pausedResult.affectedTargets[0]?.action).toBe("withdrawn");
      const afterPause = readAllZedMcpEntries(
        fs.readFileSync(settingsPath, "utf8"),
      );
      expect(afterPause["comment-guard"]).toBeUndefined();

      const redactedPayload = JSON.stringify(
        redactMcpLibraryForTransport(service.readForTransport()),
      );
      expect(redactedPayload).not.toContain(oauthSecretSentinel);
      expect(redactedPayload).not.toContain("pausedExtraFields");
      expect(redactedPayload).not.toContain("pausedTargetExtras");

      const bindingRowsJson = JSON.stringify(
        database.all("SELECT * FROM mcp_binding_servers"),
      );
      expect(bindingRowsJson).not.toContain(oauthSecretSentinel);
      expect(bindingRowsJson).not.toContain("pausedExtraFields");

      const pausedSecretRows = database.all(
        "SELECT ref, availability, ciphertext FROM mcp_secrets WHERE ref LIKE ?",
        `${MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX}%`,
      ) as Array<{ ref: string; availability: string; ciphertext: string | null }>;
      expect(pausedSecretRows).toHaveLength(1);
      expect(pausedSecretRows[0]?.availability).toBe("available");
      expect(JSON.stringify(pausedSecretRows)).not.toContain(
        oauthSecretSentinel,
      );

      const cliBundle = await createCliWorkspaceBundle(
        new PromptDB(database),
        new FolderDB(database),
        new SkillDB(database),
        undefined,
        database,
      );
      const cliBundleJson = JSON.stringify(cliBundle);
      expect(cliBundleJson).not.toContain(oauthSecretSentinel);
      expect(cliBundleJson).not.toContain("pausedExtraFields");
      expect(cliBundleJson).not.toContain("pausedTargetExtras");

      // 关闭并重开 SQLite 数据库，模拟进程重启后再执行 resume
      closeDatabase();
      database = initDatabase(dbPath);
      service = new CoreMcpLibraryService({ database, masterKeyStore });

      const resumedResult = service.setServerPaused(server.id, false);
      expect(resumedResult.affectedTargets[0]?.action).toBe("restored");
      const afterResume = readAllZedMcpEntries(
        fs.readFileSync(settingsPath, "utf8"),
      );
      expect(afterResume["comment-guard"]).toMatchObject({
        command: "npx",
        args: ["-y", "@acme/mcp"],
        env: { MODE: "v1" },
        enabled: false,
        timeout: 45,
        oauth: {
          client_id: "zed-oauth",
          client_secret: oauthSecretSentinel,
        },
        settings: { max_results: 20 },
      });

      const remainingPausedSecrets = database.all(
        "SELECT ref FROM mcp_secrets WHERE ref LIKE ?",
        `${MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX}%`,
      );
      expect(remainingPausedSecrets).toHaveLength(0);
    }

    // 2b. 暂停后删除服务应级联清理 mcp_secrets 中的暂停快照凭据
    const disposable = service.createServer({
      name: "disposable-zed",
      transport: "stdio",
      command: "node",
      args: ["tmp.js"],
      enabled: true,
    });
    const disposablePath = path.join(zedRoot, "disposable-settings.json");
    fs.writeFileSync(
      disposablePath,
      JSON.stringify(
        {
          context_servers: {
            "disposable-zed": {
              command: "node",
              args: ["tmp.js"],
              oauth: { client_secret: oauthSecretSentinel },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
    service.apply({
      target: "zed",
      scope: "global",
      path: disposablePath,
      serverIds: [disposable.id],
      force: true,
    });
    service.setServerPaused(disposable.id, true);
    expect(
      database.all(
        "SELECT ref FROM mcp_secrets WHERE ref LIKE ?",
        `${MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX}%`,
      ),
    ).toHaveLength(1);
    service.deleteServer(disposable.id);
    expect(
      database.all(
        "SELECT ref FROM mcp_secrets WHERE ref LIKE ?",
        `${MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX}%`,
      ),
    ).toHaveLength(0);

    // 3. P1-1: 0444 只读 MCP 目标拒写，原文件逐字节不变
    if (process.platform !== "win32") {
      const readOnlyBefore = fs.readFileSync(settingsPath);
      fs.chmodSync(settingsPath, 0o444);
      try {
        const updatedServer = service.updateServer(server.id, {
          args: ["-y", "@acme/mcp@2"],
        });
        expect(() =>
          service.apply({
            target: "zed",
            scope: "global",
            path: settingsPath,
            serverIds: [updatedServer.id],
            force: true,
          }),
        ).toThrow(/EACCES|permission/i);
        expect(fs.readFileSync(settingsPath).equals(readOnlyBefore)).toBe(true);
      } finally {
        fs.chmodSync(settingsPath, 0o644);
      }
    }

    // 4. P1-4: Core 同名冲突检测/裁决与断链自愈前置拒绝/跳过 zed，绝不触碰 zedRoot
    const zed = getPlatformById("zed")!;
    const strayDir = path.join(zedRoot, "demo-skill");
    fs.mkdirSync(strayDir, { recursive: true });
    fs.writeFileSync(path.join(strayDir, "settings-note.txt"), "keep", "utf8");
    const skillIdentity = {
      id: "skill-zed-guard",
      name: "demo-skill",
      local_repo_path: path.join(sandbox, "missing-repo"),
    };
    const conflict = await inspectSkillSameNameConflict({
      skill: skillIdentity,
      platform: zed,
      platformSkillsDir: zedRoot,
    });
    expect(conflict).toBeNull();
    let installCalled = false;
    await expect(
      resolveSkillSameNameConflict({
        skill: skillIdentity,
        platform: zed,
        platformSkillsDir: zedRoot,
        backupsDir: path.join(sandbox, "backups"),
        decision: "use_library",
        installLibrarySkill: async () => {
          installCalled = true;
        },
      }),
    ).rejects.toThrow(/does not support local Skills/i);
    expect(installCalled).toBe(false);
    expect(fs.existsSync(path.join(strayDir, "settings-note.txt"))).toBe(true);
    expect(fs.existsSync(path.join(sandbox, "backups"))).toBe(false);

    let skillsDirRequested = false;
    const danglingStatus = await inspectSkillDanglingStatus({
      skill: skillIdentity,
      platforms: [zed],
      getPlatformSkillsDir: () => {
        skillsDirRequested = true;
        return zedRoot;
      },
    });
    expect(skillsDirRequested).toBe(false);
    expect(danglingStatus.danglingTargets).toEqual([]);

    const cleanupResult = await cleanupSkillDangling({
      skill: skillIdentity,
      platforms: [zed],
      getPlatformSkillsDir: () => {
        skillsDirRequested = true;
        return zedRoot;
      },
    });
    expect(skillsDirRequested).toBe(false);
    expect(cleanupResult.cleanedPlatformIds).toEqual([]);
    expect(fs.existsSync(path.join(strayDir, "settings-note.txt"))).toBe(true);
  });
});
