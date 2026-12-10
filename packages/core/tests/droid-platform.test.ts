import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  RULE_PLATFORM_ORDER,
} from "@prompthub/shared/constants/rules";
import {
  AgentSettingsRepository,
  buildDroidMcpPreview,
  configureRuntimePaths,
  CoreMcpLibraryService,
  coreRulesWorkspaceService,
  getDatabasePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  listMcpServerNamesInDroidJson,
  redactDroidMcpJsonContent,
  resetRuntimePaths,
} from "../src";
import { readMcpImportServers, readMcpTargetServers } from "../src/mcp-import";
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

describe("Wave 4 Factory Droid independent built-in platform", () => {
  it("resolves cross-platform roots (~/.factory, %USERPROFILE%\\.factory, $FACTORY_HOME_OVERRIDE/.factory with symlink fallback) and registers MCP preset & droid-global rule", () => {
    const sandbox = createTempDir("droid-roots-");
    const fakeHome = path.join(sandbox, "home");
    const overrideBase = path.join(sandbox, "factory-override");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(overrideBase, { recursive: true });

    const droid = getPlatformById("droid");
    expect(droid).toBeDefined();

    expect(getDefaultPlatformRootDir(droid!, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".factory"),
    );

    expect(
      getDefaultPlatformRootDir(
        droid!,
        "win32",
        { USERPROFILE: "C:\\Users\\demo" },
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\.factory");

    expect(getDefaultPlatformRootDir(droid!, "linux", {}, fakeHome)).toBe(
      path.join(fakeHome, ".factory"),
    );

    expect(
      getDefaultPlatformRootDir(
        droid!,
        "darwin",
        { FACTORY_HOME_OVERRIDE: overrideBase },
        fakeHome,
      ),
    ).toBe(path.join(overrideBase, ".factory"));

    expect(
      getDefaultPlatformRootDir(
        droid!,
        "win32",
        { FACTORY_HOME_OVERRIDE: "D:\\CustomFactory" },
        "C:\\Users\\demo",
      ),
    ).toBe("D:\\CustomFactory\\.factory");

    if (process.platform !== "win32") {
      const linkedOverride = path.join(sandbox, "linked-factory-override");
      fs.symlinkSync(overrideBase, linkedOverride);
      expect(
        getDefaultPlatformRootDir(
          droid!,
          "darwin",
          { FACTORY_HOME_OVERRIDE: linkedOverride },
          fakeHome,
        ),
      ).toBe(path.join(fakeHome, ".factory"));
    }

    const presets = getMcpTargetPresets(fakeHome, "darwin", {});
    const droidPreset = presets.find((item) => item.id === "droid");
    expect(droidPreset).toEqual({
      id: "droid",
      target: "droid",
      scope: "global",
      label: "Droid",
      path: path.join(fakeHome, ".factory", "mcp.json"),
      platformId: "droid",
    });

    const envPresets = getMcpTargetPresets(fakeHome, "darwin", {
      FACTORY_HOME_OVERRIDE: overrideBase,
    });
    expect(envPresets.find((item) => item.id === "droid")?.path).toBe(
      path.join(overrideBase, ".factory", "mcp.json"),
    );

    const overriddenPresets = getMcpTargetPresets(fakeHome, "darwin", {}, {
      droid: { rootPath: path.join(sandbox, "explicit-droid-root") },
    });
    expect(overriddenPresets.find((item) => item.id === "droid")?.path).toBe(
      path.join(sandbox, "explicit-droid-root", "mcp.json"),
    );

    expect(RULE_PLATFORM_ORDER).toContain("droid");
    expect(KNOWN_RULE_FILE_TEMPLATES["droid-global"]).toMatchObject({
      id: "droid-global",
      platformId: "droid",
      platformName: "Droid",
      name: "AGENTS.md",
    });
  });

  it("supports lossless Droid mcp.json CRUD across stdio/http/sse, preserves top-level keys & entry extras, encrypts pause extras across 2 rounds, redacts secrets, and enforces all safety guards", () => {
    const sandbox = createTempDir("droid-mcp-");
    const dataDir = path.join(sandbox, "data");
    const droidRoot = path.join(sandbox, "factory-home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(droidRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const masterKeyStore = createInMemoryMasterKeyStore();
    let database = initDatabase(dbPath);
    let service = new CoreMcpLibraryService({ database, masterKeyStore });

    const configPath = path.join(droidRoot, "mcp.json");
    const initialJson = `${JSON.stringify(
      {
        version: 1,
        workspaceProfile: "factory-team",
        api_key: "sk-droid-top-secret-001",
        numeric_token: 44556677,
        bool_secret: true,
        pure_api_key: "${SAFE_DROID_REF}",
        mcpServers: {
          user_manual_server: {
            type: "stdio",
            command: "python3",
            args: ["tool.py"],
          },
          existing_stdio: {
            type: "stdio",
            command: "uvx",
            args: ["mcp-server-fetch"],
            disabled: false,
            timeout: 180000,
            oauth: {
              client_id: "droid-client-id",
              client_secret: "DROID_PAUSE_SECRET_SENTINEL_888",
            },
          },
        },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(configPath, initialJson, { encoding: "utf8", mode: 0o644 });
    if (process.platform !== "win32") {
      fs.chmodSync(configPath, 0o644);
    }

    expect(listMcpServerNamesInDroidJson(initialJson).sort()).toEqual([
      "existing_stdio",
      "user_manual_server",
    ]);

    const stdioServer = service.createServer({
      name: "existing_stdio",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/droid-mcp"],
      env: {
        PLAIN_SECRET: "droid-stdio-secret-003",
        MIXED_SECRET: "${PREFIX}_droid_mixed_004",
      },
      envRefs: {
        PASS_KEY: "${PASS_KEY}",
      },
      enabled: true,
    });
    const httpServer = service.createServer({
      name: "droid-http",
      transport: "streamable-http",
      url: "https://mcp.example.test/droid-http",
      headers: {
        Authorization: "Bearer droid-http-secret-005",
        "X-Mixed": "Bearer ${TOKEN}:raw_mixed_006",
      },
      headerRefs: {
        "X-Api-Key": "${DROID_REMOTE_KEY}",
      },
      enabled: true,
    });
    const sseServer = service.createServer({
      name: "droid-sse",
      transport: "sse",
      url: "https://sse.example.test/droid-events",
      headers: {
        Authorization: "Bearer droid-sse-secret-007",
      },
      enabled: true,
    });

    // 1. 预览严格对齐 Droid type: stdio | http | sse 格式并脱敏明文、混拼字面量与敏感参数
    const preview = buildDroidMcpPreview([
      {
        ...stdioServer,
        args: ["-y", "@acme/droid-mcp", "--token=cli-flag-secret-002"],
      },
      httpServer,
      sseServer,
    ]);
    const parsedPreview = JSON.parse(preview) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsedPreview.mcpServers.existing_stdio).toMatchObject({
      type: "stdio",
      command: "npx",
      env: {
        PLAIN_SECRET: "[REDACTED]",
        MIXED_SECRET: "[REDACTED]",
        PASS_KEY: "${PASS_KEY}",
      },
    });
    expect(parsedPreview.mcpServers["droid-http"]).toEqual({
      type: "http",
      url: "https://mcp.example.test/droid-http",
      headers: {
        Authorization: "[REDACTED]",
        "X-Mixed": "[REDACTED]",
        "X-Api-Key": "${DROID_REMOTE_KEY}",
      },
    });
    expect(parsedPreview.mcpServers["droid-sse"]).toEqual({
      type: "sse",
      url: "https://sse.example.test/droid-events",
      headers: {
        Authorization: "[REDACTED]",
      },
    });
    expect(preview).not.toContain("cli-flag-secret-002");
    expect(preview).not.toContain("droid-stdio-secret-003");
    expect(preview).not.toContain("_droid_mixed_004");
    expect(preview).not.toContain("droid-http-secret-005");
    expect(preview).not.toContain("raw_mixed_006");
    expect(preview).not.toContain("droid-sse-secret-007");

    // 2. apply 回执脱敏顶层旁项（含数字/布尔敏感键）、条目扩展 oauth.client_secret 及所有明文/混拼凭据
    const applyReceipt = service.apply({
      target: "droid",
      scope: "global",
      path: configPath,
      serverIds: [stdioServer.id, httpServer.id, sseServer.id],
      force: true,
    });
    expect(applyReceipt.content).not.toContain("sk-droid-top-secret-001");
    expect(applyReceipt.content).not.toContain("44556677");
    expect(applyReceipt.content).not.toContain('"bool_secret": true');
    expect(applyReceipt.content).not.toContain("droid-stdio-secret-003");
    expect(applyReceipt.content).not.toContain("_droid_mixed_004");
    expect(applyReceipt.content).not.toContain("droid-http-secret-005");
    expect(applyReceipt.content).not.toContain("raw_mixed_006");
    expect(applyReceipt.content).not.toContain("droid-sse-secret-007");
    expect(applyReceipt.content).not.toContain("DROID_PAUSE_SECRET_SENTINEL_888");
    expect(applyReceipt.content).toContain("${SAFE_DROID_REF}");
    expect(applyReceipt.content).toContain("${PASS_KEY}");
    expect(applyReceipt.content).toContain("${DROID_REMOTE_KEY}");

    // 3. 磁盘无损保留顶层旁项、同级用户服务、以及单条目非传输扩展字段
    const parsedDisk = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      version: number;
      workspaceProfile: string;
      api_key: string;
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsedDisk.version).toBe(1);
    expect(parsedDisk.workspaceProfile).toBe("factory-team");
    expect(parsedDisk.api_key).toBe("sk-droid-top-secret-001");
    expect(parsedDisk.mcpServers.user_manual_server).toEqual({
      type: "stdio",
      command: "python3",
      args: ["tool.py"],
    });
    expect(parsedDisk.mcpServers.existing_stdio).toMatchObject({
      type: "stdio",
      command: "npx",
      args: ["-y", "@acme/droid-mcp"],
      disabled: false,
      timeout: 180000,
      oauth: {
        client_id: "droid-client-id",
        client_secret: "DROID_PAUSE_SECRET_SENTINEL_888",
      },
    });
    expect(parsedDisk.mcpServers["droid-http"]).toMatchObject({
      type: "http",
      url: "https://mcp.example.test/droid-http",
    });
    expect(parsedDisk.mcpServers["droid-sse"]).toMatchObject({
      type: "sse",
      url: "https://sse.example.test/droid-events",
    });

    // 4. apply 后立即执行 sync-check，带扩展字段的条目全部返回 synced
    for (const serverId of [stdioServer.id, httpServer.id, sseServer.id]) {
      const checks = service.checkServerTargetSync(serverId);
      expect(checks).toHaveLength(1);
      expect(checks[0]?.status).toBe("synced");
    }

    // 5. 通用 CLI mcp import 与定向导入均准确识别三传输
    const genericImported = readMcpImportServers(configPath, Date.now());
    expect(
      genericImported.find((item) => item.name === "existing_stdio")?.transport,
    ).toBe("stdio");
    expect(
      genericImported.find((item) => item.name === "droid-http")?.transport,
    ).toBe("streamable-http");
    expect(
      genericImported.find((item) => item.name === "droid-sse")?.transport,
    ).toBe("sse");

    const targetedImported = readMcpTargetServers(configPath, "droid", Date.now());
    expect(targetedImported.map((item) => item.name).sort()).toEqual([
      "droid-http",
      "droid-sse",
      "existing_stdio",
      "user_manual_server",
    ]);

    // 6. 两轮 pause -> resume（含重开 SQLite）：扩展字段加密存 mcp_secrets，SQLite 绑定与脱敏传输零明文泄露
    const paused = service.setServerPaused(stdioServer.id, true);
    expect(paused.affectedTargets[0]?.action).toBe("withdrawn");
    expect(
      listMcpServerNamesInDroidJson(fs.readFileSync(configPath, "utf8")).sort(),
    ).toEqual(["droid-http", "droid-sse", "user_manual_server"]);
    expect(JSON.stringify(service.readForTransport())).not.toContain(
      "DROID_PAUSE_SECRET_SENTINEL_888",
    );
    const bindingRows = database
      .prepare("SELECT entry_digest_json FROM mcp_binding_servers")
      .all() as Array<{ entry_digest_json: string | null }>;
    for (const row of bindingRows) {
      expect(row.entry_digest_json ?? "").not.toContain(
        "DROID_PAUSE_SECRET_SENTINEL_888",
      );
    }

    closeDatabase();
    database = initDatabase(dbPath);
    service = new CoreMcpLibraryService({ database, masterKeyStore });
    expect(
      service.setServerPaused(stdioServer.id, false).affectedTargets[0]?.action,
    ).toBe("restored");
    expect(
      service.setServerPaused(stdioServer.id, true).affectedTargets[0]?.action,
    ).toBe("withdrawn");
    expect(
      service.setServerPaused(stdioServer.id, false).affectedTargets[0]?.action,
    ).toBe("restored");

    const parsedAfterResume = JSON.parse(
      fs.readFileSync(configPath, "utf8"),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(parsedAfterResume.mcpServers.existing_stdio).toMatchObject({
      type: "stdio",
      disabled: false,
      timeout: 180000,
      oauth: {
        client_id: "droid-client-id",
        client_secret: "DROID_PAUSE_SECRET_SENTINEL_888",
      },
    });
    expect(service.checkServerTargetSync(stdioServer.id)[0]?.status).toBe(
      "synced",
    );
    const remainingPausedSecrets = database
      .prepare(
        "SELECT ref FROM mcp_secrets WHERE ref LIKE 'mcp.paused-target-extras.%'",
      )
      .all();
    expect(remainingPausedSecrets).toHaveLength(0);

    // 7. removeFromTarget 仅移除指定服务，保留顶层键与同级用户服务
    service.removeFromTarget({
      target: "droid",
      scope: "global",
      path: configPath,
      serverIds: [sseServer.id],
    });
    const afterRemove = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      workspaceProfile: string;
      mcpServers: Record<string, unknown>;
    };
    expect(afterRemove.workspaceProfile).toBe("factory-team");
    expect(Object.keys(afterRemove.mcpServers).sort()).toEqual([
      "droid-http",
      "existing_stdio",
      "user_manual_server",
    ]);

    // 8. 损坏 JSON fail-closed 拒写且不回显原密钥
    const brokenJsonPath = path.join(droidRoot, "broken.json");
    const brokenBytes = Buffer.from(
      '{ "api_key": "sk-broken-droid-secret-999", "mcpServers": [ ',
      "utf8",
    );
    fs.writeFileSync(brokenJsonPath, brokenBytes);
    let brokenErr = "";
    try {
      service.apply({
        target: "droid",
        scope: "global",
        path: brokenJsonPath,
        serverIds: [httpServer.id],
        force: true,
      });
    } catch (error) {
      if (error instanceof Error) {
        brokenErr = error.message;
      }
    }
    expect(brokenErr).toMatch(/JSON|语法损坏/);
    expect(brokenErr).not.toContain("sk-broken-droid-secret-999");
    expect(fs.readFileSync(brokenJsonPath).equals(brokenBytes)).toBe(true);
    expect(redactDroidMcpJsonContent(brokenBytes.toString("utf8"))).toBe(
      "[MCP content redacted]",
    );

    // 9. 0444 只读拒写、非法 UTF-8 拒写、末级与祖先软链拒写
    if (process.platform !== "win32") {
      const roSnapshot = fs.readFileSync(configPath);
      fs.chmodSync(configPath, 0o444);
      try {
        expect(() =>
          service.apply({
            target: "droid",
            scope: "global",
            path: configPath,
            serverIds: [sseServer.id],
            force: true,
          }),
        ).toThrow(/EACCES|permission/i);
        expect(fs.readFileSync(configPath).equals(roSnapshot)).toBe(true);
      } finally {
        fs.chmodSync(configPath, 0o644);
      }

      const outsideJson = path.join(sandbox, "outside.json");
      fs.writeFileSync(outsideJson, '{"mcpServers":{}}\n', "utf8");
      const linkedJson = path.join(droidRoot, "linked-mcp.json");
      fs.symlinkSync(outsideJson, linkedJson);
      expect(() =>
        service.apply({
          target: "droid",
          scope: "global",
          path: linkedJson,
          serverIds: [httpServer.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.readFileSync(outsideJson, "utf8")).toBe('{"mcpServers":{}}\n');

      const remoteDir = path.join(sandbox, "remote-droid-dir");
      fs.mkdirSync(remoteDir, { recursive: true });
      const linkedAncestor = path.join(sandbox, "linked-droid-ancestor");
      fs.symlinkSync(remoteDir, linkedAncestor);
      expect(() =>
        service.apply({
          target: "droid",
          scope: "global",
          path: path.join(linkedAncestor, "mcp.json"),
          serverIds: [httpServer.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.existsSync(path.join(remoteDir, "mcp.json"))).toBe(false);
    }

    const badUtf8Path = path.join(droidRoot, "bad-utf8.json");
    const badUtf8Bytes = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]);
    fs.writeFileSync(badUtf8Path, badUtf8Bytes);
    expect(() =>
      service.apply({
        target: "droid",
        scope: "global",
        path: badUtf8Path,
        serverIds: [httpServer.id],
      }),
    ).toThrow(/UTF-8/);
    expect(fs.readFileSync(badUtf8Path).equals(badUtf8Bytes)).toBe(true);
  });

  it("supports droid-global (AGENTS.md) Rules with strict UTF-8, symlink protection, cross-directory restore, and <rootDir>/skills distribution", async () => {
    const sandbox = createTempDir("droid-rules-skills-");
    const dataDir = path.join(sandbox, "data");
    const droidRoot = path.join(sandbox, "factory-home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(droidRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = initDatabase(dbPath);
    const repo = new AgentSettingsRepository(db);
    repo.setBuiltinOverride(
      "droid",
      { rootPath: droidRoot },
      new Set(["droid"]),
    );

    const droid = getPlatformById("droid")!;
    const rulePath = path.join(droidRoot, "AGENTS.md");

    // 1. 仅有 settings.json 时首次新建 AGENTS.md
    fs.writeFileSync(
      path.join(droidRoot, "settings.json"),
      '{"sessionDefaultSettings":{"model":"claude-sonnet-4-6"}}\n',
      "utf8",
    );
    const initialScan = await coreRulesWorkspaceService.scanRuleDescriptors();
    const initialRule = initialScan.find((item) => item.id === "droid-global");
    expect(initialRule?.path).toBe(rulePath);
    expect(initialRule?.syncStatus).toBe("target-missing");

    await coreRulesWorkspaceService.saveRuleContent(
      "droid-global",
      "# Factory Droid Global AGENTS.md\n",
    );
    expect(fs.readFileSync(rulePath, "utf8")).toBe(
      "# Factory Droid Global AGENTS.md\n",
    );
    const detail =
      await coreRulesWorkspaceService.readRuleContent("droid-global");
    expect(detail.content).toBe("# Factory Droid Global AGENTS.md\n");
    expect(detail.versions.length).toBeGreaterThanOrEqual(1);

    const backupRecords =
      await coreRulesWorkspaceService.exportRuleBackupRecords();
    expect(backupRecords.some((item) => item.id === "droid-global")).toBe(true);

    // 2. 非法 UTF-8 与软链 AGENTS.md fail-closed 拒写
    const badRuleBytes = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);
    fs.writeFileSync(rulePath, badRuleBytes);
    const badSave = await coreRulesWorkspaceService.saveRuleContent(
      "droid-global",
      "# Must Not Overwrite\n",
    );
    expect(badSave.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(rulePath).equals(badRuleBytes)).toBe(true);

    if (process.platform !== "win32") {
      const outsideHint = path.join(sandbox, "outside-droid-agents.md");
      fs.writeFileSync(outsideHint, "# Outside\n", "utf8");
      fs.rmSync(rulePath);
      fs.symlinkSync(outsideHint, rulePath);
      const symlinkSave = await coreRulesWorkspaceService.saveRuleContent(
        "droid-global",
        "# Blocked Symlink Write\n",
      );
      expect(symlinkSave.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(outsideHint, "utf8")).toBe("# Outside\n");
      fs.rmSync(rulePath);
    } else {
      fs.rmSync(rulePath);
    }

    // 3. 跨目录恢复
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
      "droid",
      { rootPath: droidRoot },
      new Set(["droid"]),
    );
    await coreRulesWorkspaceService.importRuleBackupRecords(backupRecords);
    const restoredDetail =
      await coreRulesWorkspaceService.readRuleContent("droid-global");
    expect(restoredDetail.content).toBe("# Factory Droid Global AGENTS.md\n");

    // 4. Skills 分发、卸载及软链父目录按名卸载拦截
    const managedRepoRoot = path.join(sandbox, "managed-skills");
    const skillSource = path.join(managedRepoRoot, "droid-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    const skillMd =
      "---\nname: droid-skill\ndescription: Droid Skill\n---\n# Hi\n";
    fs.writeFileSync(path.join(skillSource, "SKILL.md"), skillMd, "utf8");

    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [droid],
      getPlatformRootDir: () => droidRoot,
      getPlatformSkillsDir: (platform) =>
        path.join(droidRoot, platform.skillsRelativePath),
      saveContentToLocalRepo: async () => skillSource,
      getSkillsDirAccessor: () => managedRepoRoot,
      initSkillsDir: async () => undefined,
    });

    await skillService.installSkillMd(
      "droid-skill",
      skillMd,
      "droid",
      skillSource,
    );
    expect(
      fs.existsSync(path.join(droidRoot, "skills", "droid-skill", "SKILL.md")),
    ).toBe(true);
    expect(await skillService.getSkillMdInstallStatus("droid-skill")).toEqual({
      droid: true,
    });

    await skillService.uninstallSkillMd("droid-skill", "droid");
    expect(
      fs.existsSync(path.join(droidRoot, "skills", "droid-skill")),
    ).toBe(false);

    if (process.platform !== "win32") {
      const sharedSkillsDir = path.join(sandbox, "shared-skills");
      const sharedSkillDir = path.join(sharedSkillsDir, "protected-skill");
      fs.mkdirSync(sharedSkillDir, { recursive: true });
      const protectedFile = path.join(sharedSkillDir, "SKILL.md");
      fs.writeFileSync(protectedFile, "# Protected\n", "utf8");

      const symlinkRoot = path.join(sandbox, "droid-symlink-skills-root");
      fs.mkdirSync(symlinkRoot, { recursive: true });
      fs.symlinkSync(sharedSkillsDir, path.join(symlinkRoot, "skills"));
      const symlinkService = createSkillPlatformService({
        getSupportedPlatforms: () => [droid],
        getPlatformRootDir: () => symlinkRoot,
        getPlatformSkillsDir: (platform) =>
          path.join(symlinkRoot, platform.skillsRelativePath),
        saveContentToLocalRepo: async () => skillSource,
        getSkillsDirAccessor: () => managedRepoRoot,
        initSkillsDir: async () => undefined,
      });
      await expect(
        symlinkService.uninstallSkillMd("protected-skill", "droid"),
      ).rejects.toThrow(/symlink/i);
      expect(fs.existsSync(protectedFile)).toBe(true);
    }
  });
});
