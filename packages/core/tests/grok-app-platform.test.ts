import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  RULE_PLATFORM_ORDER,
} from "@prompthub/shared/constants/rules";
import {
  buildMcpConfigPreview,
  listMcpServerNamesInToml,
  redactMcpConfigContent,
} from "@prompthub/shared/utils/mcp-config";
import {
  AgentSettingsRepository,
  configureRuntimePaths,
  CoreMcpLibraryService,
  coreRulesWorkspaceService,
  getDatabasePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  resetRuntimePaths,
} from "../src";
import { readMcpTargetServers } from "../src/mcp-import";
import { createSkillPlatformService } from "../src/skills/platform-service";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createInMemoryMasterKeyStore() {
  const keys = new Map<string, Buffer>();
  return {
    read: (id: string) => keys.get(id) ?? null,
    write: (id: string, key: Buffer) => {
      keys.set(id, Buffer.from(key));
    },
  };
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

describe("Wave 4 Grok App independent built-in platform (isolated from Grok Build)", () => {
  it("resolves cross-platform agent-home roots, honors $GROK_APP_HOME with symlink fallback, and registers independent MCP preset and rule template", () => {
    const sandbox = createTempDir("grok-app-roots-");
    const fakeHome = path.join(sandbox, "home");
    const customGrokAppHome = path.join(sandbox, "custom-grok-app");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(customGrokAppHome, { recursive: true });

    const grokApp = getPlatformById("grok-app");
    const grok = getPlatformById("grok");
    expect(grokApp).toBeDefined();
    expect(grok).toBeDefined();

    // 默认三平台根均指向独立模式 agent-home
    expect(
      getDefaultPlatformRootDir(grokApp!, "darwin", {}, fakeHome),
    ).toBe(
      path.join(
        fakeHome,
        "Library",
        "Application Support",
        "com.grokapp.grok-app",
        "agent-home",
      ),
    );
    expect(
      getDefaultPlatformRootDir(
        grokApp!,
        "win32",
        { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" },
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\AppData\\Roaming\\grokapp\\grok-app\\data\\agent-home");
    expect(
      getDefaultPlatformRootDir(grokApp!, "linux", {}, fakeHome),
    ).toBe(path.join(fakeHome, ".local", "share", "grok-app", "agent-home"));

    // 有效 $GROK_APP_HOME 自动拼接 agent-home
    expect(
      getDefaultPlatformRootDir(
        grokApp!,
        "darwin",
        { GROK_APP_HOME: customGrokAppHome },
        fakeHome,
      ),
    ).toBe(path.join(customGrokAppHome, "agent-home"));

    // 软链 $GROK_APP_HOME 或软链 agent-home 子目录均安全回退默认根
    if (process.platform !== "win32") {
      const linkedEnvRoot = path.join(sandbox, "linked-grok-app-home");
      fs.symlinkSync(customGrokAppHome, linkedEnvRoot);
      expect(
        getDefaultPlatformRootDir(
          grokApp!,
          "darwin",
          { GROK_APP_HOME: linkedEnvRoot },
          fakeHome,
        ),
      ).toBe(
        path.join(
          fakeHome,
          "Library",
          "Application Support",
          "com.grokapp.grok-app",
          "agent-home",
        ),
      );

      const envWithLinkedAgentHome = path.join(sandbox, "env-linked-sub");
      const realSub = path.join(sandbox, "real-sub");
      fs.mkdirSync(envWithLinkedAgentHome, { recursive: true });
      fs.mkdirSync(realSub, { recursive: true });
      fs.symlinkSync(realSub, path.join(envWithLinkedAgentHome, "agent-home"));
      expect(
        getDefaultPlatformRootDir(
          grokApp!,
          "linux",
          { GROK_APP_HOME: envWithLinkedAgentHome },
          fakeHome,
        ),
      ).toBe(path.join(fakeHome, ".local", "share", "grok-app", "agent-home"));
    }

    // 独立 MCP 预设与 grok 彻底分离，且支持自定义根覆盖
    const presets = getMcpTargetPresets(fakeHome, "darwin", {});
    const grokAppPreset = presets.find((item) => item.id === "grok-app");
    const grokPreset = presets.find((item) => item.id === "grok");
    expect(grokAppPreset).toEqual({
      id: "grok-app",
      target: "grok-app",
      scope: "global",
      label: "Grok App",
      path: path.join(
        fakeHome,
        "Library",
        "Application Support",
        "com.grokapp.grok-app",
        "agent-home",
        "config.toml",
      ),
      platformId: "grok-app",
    });
    expect(grokPreset?.path).toBe(path.join(fakeHome, ".grok", "config.toml"));
    expect(grokAppPreset?.path).not.toBe(grokPreset?.path);

    const overriddenPresets = getMcpTargetPresets(fakeHome, "darwin", {}, {
      "grok-app": { rootPath: path.join(sandbox, "override-agent-home") },
    });
    expect(
      overriddenPresets.find((item) => item.id === "grok-app")?.path,
    ).toBe(path.join(sandbox, "override-agent-home", "config.toml"));

    // 独立 Rules 模板注册
    expect(RULE_PLATFORM_ORDER).toContain("grok-app");
    expect(KNOWN_RULE_FILE_TEMPLATES["grok-app-global"]).toMatchObject({
      id: "grok-app-global",
      platformId: "grok-app",
      platformName: "Grok App",
      name: "AGENTS.md",
    });
  });

  it("isolates TOML MCP apply/pause/resume/remove/guards on grok-app config.toml without touching grok ~/.grok/config.toml", () => {
    const sandbox = createTempDir("grok-app-mcp-");
    const dataDir = path.join(sandbox, "data");
    const grokRoot = path.join(sandbox, "grok-build");
    const grokAppRoot = path.join(sandbox, "grok-app-home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(grokRoot, { recursive: true });
    fs.mkdirSync(grokAppRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const masterKeyStore = createInMemoryMasterKeyStore();
    const database = initDatabase(dbPath);
    const service = new CoreMcpLibraryService({ database, masterKeyStore });

    // 保留 Grok App 既有 [models] 与自定义渠道 [model.custom] 配置；同时在 Grok Build 放置独立配置
    const grokConfigPath = path.join(grokRoot, "config.toml");
    const grokOriginal =
      '[models]\ndefault = "grok"\n\n[mcp_servers.build-only]\ncommand = "echo"\nargs = ["build"]\n';
    fs.writeFileSync(grokConfigPath, grokOriginal, "utf8");

    const grokAppConfigPath = path.join(grokAppRoot, "config.toml");
    const grokAppOriginal =
      '[models]\ndefault = "grok"\n\n[model.my_channel]\nbase_url = "https://example.test/v1"\napp_models = "[]"\n';
    fs.writeFileSync(grokAppConfigPath, grokAppOriginal, {
      encoding: "utf8",
      mode: 0o644,
    });
    if (process.platform !== "win32") {
      fs.chmodSync(grokAppConfigPath, 0o644);
    }

    const stdioServer = service.createServer({
      name: "app-stdio",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/grok-app-mcp"],
      env: { API_TOKEN: "secret-stdio-token" },
      enabled: true,
    });
    const httpServer = service.createServer({
      name: "app-remote",
      transport: "streamable-http",
      url: "https://mcp.example.test/grok-app",
      headers: { Authorization: "Bearer secret-http-token" },
      enabled: true,
    });

    // 预览与脱敏校验：输出 headers（而非 Codex 的 http_headers）且打码明文凭据
    const preview = buildMcpConfigPreview("grok-app", [stdioServer, httpServer]);
    expect(preview).toContain("[mcp_servers.app-stdio]");
    expect(preview).toContain("[mcp_servers.app-remote]");
    expect(preview).toContain("headers =");
    expect(preview).not.toContain("http_headers =");
    expect(preview).not.toContain("secret-stdio-token");
    expect(preview).not.toContain("secret-http-token");

    service.apply({
      target: "grok-app",
      scope: "global",
      path: grokAppConfigPath,
      serverIds: [stdioServer.id, httpServer.id],
      force: true,
    });

    const appliedToml = fs.readFileSync(grokAppConfigPath, "utf8");
    expect(appliedToml).toContain('[models]\ndefault = "grok"');
    expect(appliedToml).toContain('[model.my_channel]');
    expect(appliedToml).toContain("headers =");
    expect(listMcpServerNamesInToml(appliedToml).sort()).toEqual([
      "app-remote",
      "app-stdio",
    ]);
    expect(redactMcpConfigContent("grok-app", appliedToml)).not.toContain(
      "secret-http-token",
    );
    // Grok Build 配置丝毫不受影响
    expect(fs.readFileSync(grokConfigPath, "utf8")).toBe(grokOriginal);

    // 精确导入回读
    const readBack = readMcpTargetServers(
      grokAppConfigPath,
      "grok-app",
      Date.now(),
    );
    expect(readBack.map((entry) => entry.name).sort()).toEqual([
      "app-remote",
      "app-stdio",
    ]);

    // 暂停 -> 恢复 -> 移除全周期
    const paused = service.setServerPaused(httpServer.id, true);
    expect(paused.affectedTargets[0]?.action).toBe("withdrawn");
    expect(
      listMcpServerNamesInToml(fs.readFileSync(grokAppConfigPath, "utf8")),
    ).toEqual(["app-stdio"]);

    const resumed = service.setServerPaused(httpServer.id, false);
    expect(resumed.affectedTargets[0]?.action).toBe("restored");
    expect(
      listMcpServerNamesInToml(fs.readFileSync(grokAppConfigPath, "utf8")).sort(),
    ).toEqual(["app-remote", "app-stdio"]);

    service.removeFromTarget({
      target: "grok-app",
      scope: "global",
      path: grokAppConfigPath,
      serverIds: [httpServer.id],
    });
    expect(
      listMcpServerNamesInToml(fs.readFileSync(grokAppConfigPath, "utf8")),
    ).toEqual(["app-stdio"]);

    // 0444 只读拒写、非法 UTF-8 拒写、末级与祖先软链拒写
    if (process.platform !== "win32") {
      const roSnapshot = fs.readFileSync(grokAppConfigPath);
      fs.chmodSync(grokAppConfigPath, 0o444);
      try {
        expect(() =>
          service.apply({
            target: "grok-app",
            scope: "global",
            path: grokAppConfigPath,
            serverIds: [httpServer.id],
            force: true,
          }),
        ).toThrow(/EACCES|permission/i);
        expect(fs.readFileSync(grokAppConfigPath).equals(roSnapshot)).toBe(true);
      } finally {
        fs.chmodSync(grokAppConfigPath, 0o644);
      }

      const outsideFile = path.join(sandbox, "outside.toml");
      fs.writeFileSync(outsideFile, 'keep = "yes"\n', "utf8");
      const linkedFile = path.join(grokAppRoot, "linked-config.toml");
      fs.symlinkSync(outsideFile, linkedFile);
      expect(() =>
        service.apply({
          target: "grok-app",
          scope: "global",
          path: linkedFile,
          serverIds: [stdioServer.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.readFileSync(outsideFile, "utf8")).toBe('keep = "yes"\n');

      const remoteDir = path.join(sandbox, "remote-dir");
      fs.mkdirSync(remoteDir, { recursive: true });
      const linkedAncestor = path.join(sandbox, "linked-ancestor");
      fs.symlinkSync(remoteDir, linkedAncestor);
      expect(() =>
        service.apply({
          target: "grok-app",
          scope: "global",
          path: path.join(linkedAncestor, "config.toml"),
          serverIds: [stdioServer.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.existsSync(path.join(remoteDir, "config.toml"))).toBe(false);
    }

    const badUtf8Path = path.join(grokAppRoot, "bad-utf8.toml");
    const badBytes = Buffer.concat([
      Buffer.from('model = "', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('"\n', "utf8"),
    ]);
    fs.writeFileSync(badUtf8Path, badBytes);
    expect(() =>
      service.apply({
        target: "grok-app",
        scope: "global",
        path: badUtf8Path,
        serverIds: [stdioServer.id],
      }),
    ).toThrow(/UTF-8/);
    expect(fs.readFileSync(badUtf8Path).equals(badBytes)).toBe(true);
  });

  it("hardens grok-app TOML redaction, header trailing comments, fail-closed parse validation, and byte-exact multiline app_models preservation", () => {
    const sandbox = createTempDir("grok-app-hardening-");
    const dataDir = path.join(sandbox, "data");
    const grokAppRoot = path.join(sandbox, "grok-app-home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(grokAppRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const masterKeyStore = createInMemoryMasterKeyStore();
    const database = initDatabase(dbPath);
    const service = new CoreMcpLibraryService({ database, masterKeyStore });

    const grokAppConfigPath = path.join(grokAppRoot, "config.toml");
    const appModelsBlock = [
      'app_models = """',
      "[",
      '  {"id": "grok-fast"}',
      "",
      "",
      "",
      '  ,{"id": "grok-code"}',
      "]",
      '"""',
    ].join("\n");
    const initialToml = [
      "[models]",
      'default = "grok"',
      "",
      "[model.custom]",
      'base_url = "https://custom.example.test/v1"',
      'api_key = "sk-live-custom-model-secret-001"',
      "access_token = 'tok-live-literal-002'",
      'refresh_token = "rtok-live-003"',
      'client_secret = "csec-live-004"',
      'password = "pw-live-005"',
      'ref_api_key = "${GROK_CUSTOM_API_KEY}"',
      'mixed_prefix_api_key = "${PREFIX}_sk_secret_123"',
      'mixed_suffix_token = "sk_live_${ENV_SUFFIX}"',
      "max_tokens = 4096",
      appModelsBlock,
      "",
      "[mcp_servers.commented-srv] # user trailing header comment",
      'command = "old-bin"',
      'args = ["--old"]',
      "",
      '[mcp_servers."quoted.srv"] # note with ] inside',
      'command = "keep-quoted"',
      "",
    ].join("\n");
    fs.writeFileSync(grokAppConfigPath, initialToml, "utf8");
    const initialParsed = parseToml(initialToml) as {
      model: { custom: { app_models: string } };
    };
    const originalAppModelsValue = initialParsed.model.custom.app_models;

    // P1 ②: 带行尾注释的表头均被准确识别，非 force apply 拦截冲突
    expect(listMcpServerNamesInToml(initialToml)).toEqual([
      "commented-srv",
      "quoted.srv",
    ]);

    const commentedServer = service.createServer({
      name: "commented-srv",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/commented-mcp"],
      env: { SERVICE_TOKEN: "svc-secret-006" },
      enabled: true,
    });

    expect(() =>
      service.apply({
        target: "grok-app",
        scope: "global",
        path: grokAppConfigPath,
        serverIds: [commentedServer.id],
      }),
    ).toThrow(/同名 MCP 服务/);

    // P1 ① + P1 ②: force 覆盖带行尾注释表头不产生重复表，且 apply 回执零泄露 [model.custom] 全部密钥
    const applyResult = service.apply({
      target: "grok-app",
      scope: "global",
      path: grokAppConfigPath,
      serverIds: [commentedServer.id],
      force: true,
    });
    expect(applyResult.content).not.toContain("sk-live-custom-model-secret-001");
    expect(applyResult.content).not.toContain("tok-live-literal-002");
    expect(applyResult.content).not.toContain("rtok-live-003");
    expect(applyResult.content).not.toContain("csec-live-004");
    expect(applyResult.content).not.toContain("pw-live-005");
    expect(applyResult.content).not.toContain("svc-secret-006");
    expect(applyResult.content).not.toContain("_sk_secret_123");
    expect(applyResult.content).not.toContain("sk_live_");
    expect(applyResult.content).toContain('api_key = "[REDACTED]"');
    expect(applyResult.content).toContain('mixed_prefix_api_key = "[REDACTED]"');
    expect(applyResult.content).toContain('mixed_suffix_token = "[REDACTED]"');
    expect(applyResult.content).toContain('ref_api_key = "${GROK_CUSTOM_API_KEY}"');
    expect(applyResult.content).toContain("max_tokens = 4096");

    const afterApplyDisk = fs.readFileSync(grokAppConfigPath, "utf8");
    expect(afterApplyDisk).toContain('api_key = "sk-live-custom-model-secret-001"');
    expect(afterApplyDisk.match(/\[mcp_servers\.commented-srv\]/g)).toHaveLength(1);
    const parsedAfterApply = parseToml(afterApplyDisk) as {
      model: { custom: { app_models: string } };
      mcp_servers: Record<string, unknown>;
    };
    expect(parsedAfterApply.model.custom.app_models).toBe(originalAppModelsValue);
    expect(Object.keys(parsedAfterApply.mcp_servers).sort()).toEqual([
      "commented-srv",
      "quoted.srv",
    ]);

    // P1 ② + P2 ①: 人工给表头加行尾注释后执行 pause，应正常撤回（非 skipped）且多行 app_models 100% 字节无损
    const withTrailingHeaderComment = afterApplyDisk.replace(
      "[mcp_servers.commented-srv]",
      "[mcp_servers.commented-srv] # pause target note",
    );
    fs.writeFileSync(grokAppConfigPath, withTrailingHeaderComment, "utf8");

    const pauseResult = service.setServerPaused(commentedServer.id, true);
    expect(pauseResult.affectedTargets).toHaveLength(1);
    expect(pauseResult.affectedTargets[0]?.action).toBe("withdrawn");

    const afterPauseDisk = fs.readFileSync(grokAppConfigPath, "utf8");
    expect(afterPauseDisk).not.toContain("[mcp_servers.commented-srv]");
    expect(afterPauseDisk).toContain(appModelsBlock);
    const parsedAfterPause = parseToml(afterPauseDisk) as {
      model: { custom: { app_models: string } };
    };
    expect(parsedAfterPause.model.custom.app_models).toBe(originalAppModelsValue);
    expect(listMcpServerNamesInToml(afterPauseDisk)).toEqual(["quoted.srv"]);

    // P1 ③: 语法损坏 TOML 严格 fail-closed 拒写且原文件逐字节不变、报错不回显原密钥
    const activeForBrokenCheck = service.createServer({
      name: "broken-check-srv",
      transport: "stdio",
      command: "node",
      args: ["index.js"],
      enabled: true,
    });
    const brokenTomlPath = path.join(grokAppRoot, "broken-config.toml");
    const brokenTomlBytes = Buffer.from(
      '[model.custom\napi_key = "sk-broken-never-leak-999"\n',
      "utf8",
    );
    fs.writeFileSync(brokenTomlPath, brokenTomlBytes);
    let caughtMessage = "";
    try {
      service.apply({
        target: "grok-app",
        scope: "global",
        path: brokenTomlPath,
        serverIds: [activeForBrokenCheck.id],
        force: true,
      });
    } catch (error) {
      if (error instanceof Error) {
        caughtMessage = error.message;
      }
    }
    expect(caughtMessage).toMatch(/TOML|语法损坏/);
    expect(caughtMessage).not.toContain("sk-broken-never-leak-999");
    expect(fs.readFileSync(brokenTomlPath).equals(brokenTomlBytes)).toBe(true);
  });

  it("rejects invalid UTF-8 bytes in AGENTS.md fail-closed without overwriting original bytes", async () => {
    const sandbox = createTempDir("grok-app-rules-utf8-");
    const dataDir = path.join(sandbox, "data");
    const grokAppRoot = path.join(sandbox, "grok-app-home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(grokAppRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = initDatabase(dbPath);
    const repo = new AgentSettingsRepository(db);
    repo.setBuiltinOverride(
      "grok-app",
      { rootPath: grokAppRoot },
      new Set(["grok-app"]),
    );

    const grokAppRulePath = path.join(grokAppRoot, "AGENTS.md");
    const badUtf8Bytes = Buffer.from([
      0x23, 0x20, 0x47, 0x72, 0x6f, 0x6b, 0x20, 0xff, 0xfe, 0x0a,
    ]);
    fs.writeFileSync(grokAppRulePath, badUtf8Bytes);

    const scanned = await coreRulesWorkspaceService.scanRuleDescriptors();
    const grokAppRule = scanned.find((entry) => entry.id === "grok-app-global");
    expect(grokAppRule?.syncStatus).toBe("sync-error");

    const saved = await coreRulesWorkspaceService.saveRuleContent(
      "grok-app-global",
      "# Must Not Overwrite Invalid UTF-8\n",
    );
    expect(saved.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(grokAppRulePath).equals(badUtf8Bytes)).toBe(true);

    await expect(
      coreRulesWorkspaceService.deployRuleContent("grok-app-global"),
    ).rejects.toThrow(/UTF-8/i);
    expect(fs.readFileSync(grokAppRulePath).equals(badUtf8Bytes)).toBe(true);

    await expect(
      coreRulesWorkspaceService.resolveRuleConflict(
        "grok-app-global",
        "use-target",
      ),
    ).rejects.toThrow(/UTF-8/i);
    expect(fs.readFileSync(grokAppRulePath).equals(badUtf8Bytes)).toBe(true);

    const resolvedManaged = await coreRulesWorkspaceService.resolveRuleConflict(
      "grok-app-global",
      "use-managed",
    );
    expect(resolvedManaged.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(grokAppRulePath).equals(badUtf8Bytes)).toBe(true);
  });

  it("isolates grok-app-global Rules and agent-home/skills from grok (~/.grok) with symlink protection and cross-directory restore", async () => {
    const sandbox = createTempDir("grok-app-rules-skills-");
    const dataDir = path.join(sandbox, "data");
    const grokRoot = path.join(sandbox, "grok-build");
    const grokAppRoot = path.join(sandbox, "grok-app-home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(grokRoot, { recursive: true });
    fs.mkdirSync(grokAppRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = initDatabase(dbPath);
    const repo = new AgentSettingsRepository(db);
    repo.setBuiltinOverride("grok", { rootPath: grokRoot }, new Set(["grok"]));
    repo.setBuiltinOverride(
      "grok-app",
      { rootPath: grokAppRoot },
      new Set(["grok-app"]),
    );

    const grokRulePath = path.join(grokRoot, "AGENTS.md");
    const grokAppRulePath = path.join(grokAppRoot, "AGENTS.md");
    fs.writeFileSync(grokRulePath, "# Grok Build Global Rules\n", "utf8");
    fs.writeFileSync(grokAppRulePath, "# Grok App Independent Rules\n", "utf8");

    const platformRoots: Record<string, string> = {
      grok: grokRoot,
      "grok-app": grokAppRoot,
    };

    const scanned = await coreRulesWorkspaceService.scanRuleDescriptors();
    const grokRule = scanned.find((entry) => entry.id === "grok-global");
    const grokAppRule = scanned.find((entry) => entry.id === "grok-app-global");
    expect(grokRule?.path).toBe(grokRulePath);
    expect(grokAppRule?.path).toBe(grokAppRulePath);

    await coreRulesWorkspaceService.saveRuleContent(
      "grok-app-global",
      "# Updated Grok App Rules\n",
    );
    expect(fs.readFileSync(grokAppRulePath, "utf8")).toBe(
      "# Updated Grok App Rules\n",
    );
    // Grok Build 的 AGENTS.md 保持不变
    expect(fs.readFileSync(grokRulePath, "utf8")).toBe(
      "# Grok Build Global Rules\n",
    );

    const readDetail =
      await coreRulesWorkspaceService.readRuleContent("grok-app-global");
    expect(readDetail.content).toBe("# Updated Grok App Rules\n");
    expect(readDetail.versions.length).toBeGreaterThanOrEqual(1);

    // 导出备份并在新目录恢复，验证跨目录保留 grok-app-global 托管副本
    const backupRecords =
      await coreRulesWorkspaceService.exportRuleBackupRecords();
    expect(backupRecords.some((item) => item.id === "grok-app-global")).toBe(
      true,
    );

    // 软链目标 AGENTS.md：saveRuleContent 返回 sync-error 不写外部目标，deployRuleContent 直接 reject
    if (process.platform !== "win32") {
      const outsideRule = path.join(sandbox, "outside-rule.md");
      fs.writeFileSync(outsideRule, "# Outside\n", "utf8");
      fs.rmSync(grokAppRulePath);
      fs.symlinkSync(outsideRule, grokAppRulePath);
      const symlinkSave = await coreRulesWorkspaceService.saveRuleContent(
        "grok-app-global",
        "# Must Not Leak To Symlink\n",
      );
      expect(symlinkSave.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(outsideRule, "utf8")).toBe("# Outside\n");
      await expect(
        coreRulesWorkspaceService.deployRuleContent("grok-app-global"),
      ).rejects.toThrow(/symbolic link|symlink|符号链接/i);
      expect(fs.readFileSync(outsideRule, "utf8")).toBe("# Outside\n");
      fs.rmSync(grokAppRulePath);
      fs.writeFileSync(grokAppRulePath, "# Updated Grok App Rules\n", "utf8");
      await coreRulesWorkspaceService.saveRuleContent(
        "grok-app-global",
        "# Updated Grok App Rules\n",
      );
    }

    // 跨目录恢复到新数据库
    closeDatabase();
    resetRuntimePaths();
    const restoredDataDir = path.join(sandbox, "restored-data");
    fs.mkdirSync(restoredDataDir, { recursive: true });
    configureRuntimePaths({ userDataPath: restoredDataDir });
    const restoredDbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(restoredDbPath), { recursive: true });
    const restoredDb = initDatabase(restoredDbPath);
    const restoredRepo = new AgentSettingsRepository(restoredDb);
    restoredRepo.setBuiltinOverride(
      "grok-app",
      { rootPath: grokAppRoot },
      new Set(["grok-app"]),
    );
    await coreRulesWorkspaceService.importRuleBackupRecords(backupRecords);
    const restoredDetail =
      await coreRulesWorkspaceService.readRuleContent("grok-app-global");
    expect(restoredDetail.content).toBe("# Updated Grok App Rules\n");

    // Skills 隔离分发、状态查询与卸载
    const grok = getPlatformById("grok")!;
    const grokApp = getPlatformById("grok-app")!;
    const managedRepoRoot = path.join(sandbox, "managed-skills");
    const skillSource = path.join(managedRepoRoot, "grok-app-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    const skillMd = "---\nname: grok-app-skill\ndescription: Isolated\n---\n# Hi\n";
    fs.writeFileSync(path.join(skillSource, "SKILL.md"), skillMd, "utf8");

    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [grok, grokApp],
      getPlatformRootDir: (platform) => platformRoots[platform.id] ?? sandbox,
      getPlatformSkillsDir: (platform) =>
        path.join(platformRoots[platform.id] ?? sandbox, platform.skillsRelativePath),
      saveContentToLocalRepo: async () => skillSource,
      getSkillsDirAccessor: () => managedRepoRoot,
      initSkillsDir: async () => undefined,
    });

    await skillService.installSkillMd(
      "grok-app-skill",
      skillMd,
      "grok-app",
      skillSource,
    );
    expect(
      fs.existsSync(
        path.join(grokAppRoot, "skills", "grok-app-skill", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(grokRoot, "skills", "grok-app-skill")),
    ).toBe(false);
    expect(await skillService.getSkillMdInstallStatus("grok-app-skill")).toEqual({
      grok: false,
      "grok-app": true,
    });

    await skillService.uninstallSkillMd("grok-app-skill", "grok-app");
    expect(
      fs.existsSync(path.join(grokAppRoot, "skills", "grok-app-skill")),
    ).toBe(false);
    expect(await skillService.getSkillMdInstallStatus("grok-app-skill")).toEqual({
      grok: false,
      "grok-app": false,
    });
  });
});
