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
  buildDevinMcpPreview,
  configureRuntimePaths,
  CoreMcpLibraryService,
  coreRulesWorkspaceService,
  getDatabasePath,
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  listMcpServerNamesInDevinJson,
  redactDevinMcpJsonContent,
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

describe("Wave 4 Devin CLI independent built-in platform", () => {
  it("resolves cross-platform roots (macOS ~/.config/devin, win32 %APPDATA%\\devin, Linux XDG_CONFIG_HOME/devin with symlink fallback) and registers MCP preset & devin-global rule", () => {
    const sandbox = createTempDir("devin-roots-");
    const fakeHome = path.join(sandbox, "home");
    const xdgDir = path.join(sandbox, "xdg-config");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(xdgDir, { recursive: true });

    const devin = getPlatformById("devin");
    expect(devin).toBeDefined();

    expect(
      getDefaultPlatformRootDir(
        devin!,
        "darwin",
        { XDG_CONFIG_HOME: xdgDir },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".config", "devin"));

    expect(
      getDefaultPlatformRootDir(
        devin!,
        "win32",
        { APPDATA: "C:\\Users\\demo\\AppData\\Roaming", XDG_CONFIG_HOME: xdgDir },
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\AppData\\Roaming\\devin");

    expect(getDefaultPlatformRootDir(devin!, "linux", {}, fakeHome)).toBe(
      path.join(fakeHome, ".config", "devin"),
    );

    expect(
      getDefaultPlatformRootDir(
        devin!,
        "linux",
        { XDG_CONFIG_HOME: xdgDir },
        fakeHome,
      ),
    ).toBe(path.join(xdgDir, "devin"));

    if (process.platform !== "win32") {
      const linkedXdg = path.join(sandbox, "linked-xdg");
      fs.symlinkSync(xdgDir, linkedXdg);
      expect(
        getDefaultPlatformRootDir(
          devin!,
          "linux",
          { XDG_CONFIG_HOME: linkedXdg },
          fakeHome,
        ),
      ).toBe(path.join(fakeHome, ".config", "devin"));
    }

    const presets = getMcpTargetPresets(fakeHome, "darwin", {});
    const devinPreset = presets.find((item) => item.id === "devin");
    expect(devinPreset).toEqual({
      id: "devin",
      target: "devin",
      scope: "global",
      label: "Devin CLI",
      path: path.join(fakeHome, ".config", "devin", "mcp_config.json"),
      platformId: "devin",
    });

    const overriddenPresets = getMcpTargetPresets(fakeHome, "darwin", {}, {
      devin: { rootPath: path.join(sandbox, "override-devin") },
    });
    expect(
      overriddenPresets.find((item) => item.id === "devin")?.path,
    ).toBe(path.join(sandbox, "override-devin", "mcp_config.json"));

    expect(RULE_PLATFORM_ORDER).toContain("devin");
    expect(KNOWN_RULE_FILE_TEMPLATES["devin-global"]).toMatchObject({
      id: "devin-global",
      platformId: "devin",
      platformName: "Devin CLI",
      name: "AGENTS.md",
    });
  });

  it("supports lossless Devin mcp_config.json CRUD across stdio/http/sse, preserves top-level keys & entry extras, encrypts pause extras, redacts secrets, and enforces all safety guards", () => {
    const sandbox = createTempDir("devin-mcp-");
    const dataDir = path.join(sandbox, "data");
    const devinRoot = path.join(sandbox, "devin-home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(devinRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const masterKeyStore = createInMemoryMasterKeyStore();
    let database = initDatabase(dbPath);
    let service = new CoreMcpLibraryService({ database, masterKeyStore });

    const configPath = path.join(devinRoot, "mcp_config.json");
    const initialJson = `${JSON.stringify(
      {
        version: 2,
        profile: "team-devin",
        api_key: "sk-devin-top-secret-001",
        numeric_token: 99887766,
        pure_api_key: "${SAFE_DEVIN_REF}",
        mcpServers: {
          user_manual_server: {
            command: "python3",
            args: ["server.py"],
            transport: "stdio",
          },
          existing_stdio: {
            command: "uvx",
            args: ["mcp-server-fetch"],
            transport: "stdio",
            timeout: 120,
            enabled: true,
            tools: ["fetch"],
            oauth: {
              client_id: "devin-client-id",
              client_secret: "DEVIN_PAUSE_SECRET_SENTINEL_999",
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

    expect(listMcpServerNamesInDevinJson(initialJson).sort()).toEqual([
      "existing_stdio",
      "user_manual_server",
    ]);

    const stdioServer = service.createServer({
      name: "existing_stdio",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/devin-mcp"],
      env: {
        PLAIN_SECRET: "devin-stdio-secret-003",
        MIXED_SECRET: "${PREFIX}_devin_mixed_004",
      },
      envRefs: {
        PASS_KEY: "${PASS_KEY}",
      },
      enabled: true,
    });
    const httpServer = service.createServer({
      name: "devin-http",
      transport: "streamable-http",
      url: "https://mcp.example.test/devin-http",
      headers: {
        Authorization: "Bearer devin-http-secret-005",
        "X-Mixed": "Bearer ${TOKEN}:raw_mixed_006",
      },
      headerRefs: {
        "X-Api-Key": "${DEVIN_REMOTE_KEY}",
      },
      enabled: true,
    });
    const sseServer = service.createServer({
      name: "devin-sse",
      transport: "sse",
      url: "https://sse.example.test/devin-events",
      headers: {
        Authorization: "Bearer devin-sse-secret-007",
      },
      enabled: true,
    });

    // 1. 预览严格对齐 devin mcp add --scope user 格式并脱敏明文、混拼字面量与敏感 CLI 参数
    const preview = buildDevinMcpPreview([
      {
        ...stdioServer,
        args: ["-y", "@acme/devin-mcp", "--token=cli-flag-secret-002"],
      },
      httpServer,
      sseServer,
    ]);
    const parsedPreview = JSON.parse(preview) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsedPreview.mcpServers.existing_stdio).toMatchObject({
      command: "npx",
      transport: "stdio",
      env: {
        PLAIN_SECRET: "[REDACTED]",
        MIXED_SECRET: "[REDACTED]",
        PASS_KEY: "${PASS_KEY}",
      },
    });
    expect(parsedPreview.mcpServers["devin-http"]).toEqual({
      url: "https://mcp.example.test/devin-http",
      transport: "http",
      headers: {
        Authorization: "[REDACTED]",
        "X-Mixed": "[REDACTED]",
        "X-Api-Key": "${DEVIN_REMOTE_KEY}",
      },
    });
    expect(parsedPreview.mcpServers["devin-sse"]).toEqual({
      url: "https://sse.example.test/devin-events",
      transport: "sse",
      headers: {
        Authorization: "[REDACTED]",
      },
    });
    expect(preview).not.toContain("cli-flag-secret-002");
    expect(preview).not.toContain("devin-stdio-secret-003");
    expect(preview).not.toContain("_devin_mixed_004");
    expect(preview).not.toContain("devin-http-secret-005");
    expect(preview).not.toContain("raw_mixed_006");
    expect(preview).not.toContain("devin-sse-secret-007");

    // 2. apply 回执脱敏顶层旁项（含数字敏感键）、条目扩展 oauth.client_secret 及所有明文/混拼凭据
    const applyReceipt = service.apply({
      target: "devin",
      scope: "global",
      path: configPath,
      serverIds: [stdioServer.id, httpServer.id, sseServer.id],
      force: true,
    });
    expect(applyReceipt.content).not.toContain("sk-devin-top-secret-001");
    expect(applyReceipt.content).not.toContain("99887766");
    expect(applyReceipt.content).not.toContain("cli-flag-secret-002");
    expect(applyReceipt.content).not.toContain("devin-stdio-secret-003");
    expect(applyReceipt.content).not.toContain("_devin_mixed_004");
    expect(applyReceipt.content).not.toContain("devin-http-secret-005");
    expect(applyReceipt.content).not.toContain("raw_mixed_006");
    expect(applyReceipt.content).not.toContain("devin-sse-secret-007");
    expect(applyReceipt.content).not.toContain("DEVIN_PAUSE_SECRET_SENTINEL_999");
    expect(applyReceipt.content).toContain("${SAFE_DEVIN_REF}");
    expect(applyReceipt.content).toContain("${PASS_KEY}");
    expect(applyReceipt.content).toContain("${DEVIN_REMOTE_KEY}");

    // 3. 磁盘无损保留顶层旁项、同级用户服务、以及单条目非传输扩展字段
    const parsedDisk = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      version: number;
      profile: string;
      api_key: string;
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsedDisk.version).toBe(2);
    expect(parsedDisk.profile).toBe("team-devin");
    expect(parsedDisk.api_key).toBe("sk-devin-top-secret-001");
    expect(parsedDisk.mcpServers.user_manual_server).toEqual({
      command: "python3",
      args: ["server.py"],
      transport: "stdio",
    });
    expect(parsedDisk.mcpServers.existing_stdio).toMatchObject({
      command: "npx",
      args: ["-y", "@acme/devin-mcp"],
      transport: "stdio",
      timeout: 120,
      enabled: true,
      tools: ["fetch"],
      oauth: {
        client_id: "devin-client-id",
        client_secret: "DEVIN_PAUSE_SECRET_SENTINEL_999",
      },
    });
    expect(parsedDisk.mcpServers["devin-http"]).toMatchObject({
      url: "https://mcp.example.test/devin-http",
      transport: "http",
    });
    expect(parsedDisk.mcpServers["devin-sse"]).toMatchObject({
      url: "https://sse.example.test/devin-events",
      transport: "sse",
    });

    // 4. apply 后立即执行 sync-check，带扩展字段的条目全部返回 synced
    for (const serverId of [stdioServer.id, httpServer.id, sseServer.id]) {
      const checks = service.checkServerTargetSync(serverId);
      expect(checks).toHaveLength(1);
      expect(checks[0]?.status).toBe("synced");
    }

    // 5. 通用 CLI mcp import 与定向导入均准确识别三传输（stdio / http -> streamable-http / sse）
    const genericImported = readMcpImportServers(configPath, Date.now());
    expect(
      genericImported.find((item) => item.name === "existing_stdio")?.transport,
    ).toBe("stdio");
    expect(
      genericImported.find((item) => item.name === "devin-http")?.transport,
    ).toBe("streamable-http");
    expect(
      genericImported.find((item) => item.name === "devin-sse")?.transport,
    ).toBe("sse");

    const targetedImported = readMcpTargetServers(configPath, "devin", Date.now());
    expect(targetedImported.map((item) => item.name).sort()).toEqual([
      "devin-http",
      "devin-sse",
      "existing_stdio",
      "user_manual_server",
    ]);
    expect(
      targetedImported.find((item) => item.name === "devin-sse")?.transport,
    ).toBe("sse");

    // 6. pause -> 重开 SQLite -> resume -> 第二轮 pause -> resume：
    // 扩展字段加密存 mcp_secrets，SQLite 绑定与脱敏传输零明文泄露，两轮恢复无损保留
    const paused = service.setServerPaused(stdioServer.id, true);
    expect(paused.affectedTargets[0]?.action).toBe("withdrawn");
    expect(
      listMcpServerNamesInDevinJson(fs.readFileSync(configPath, "utf8")).sort(),
    ).toEqual(["devin-http", "devin-sse", "user_manual_server"]);
    expect(JSON.stringify(service.readForTransport())).not.toContain(
      "DEVIN_PAUSE_SECRET_SENTINEL_999",
    );
    const bindingRows = database
      .prepare("SELECT entry_digest_json FROM mcp_binding_servers")
      .all() as Array<{ entry_digest_json: string | null }>;
    for (const row of bindingRows) {
      expect(row.entry_digest_json ?? "").not.toContain(
        "DEVIN_PAUSE_SECRET_SENTINEL_999",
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
      transport: "stdio",
      timeout: 120,
      enabled: true,
      tools: ["fetch"],
      oauth: {
        client_id: "devin-client-id",
        client_secret: "DEVIN_PAUSE_SECRET_SENTINEL_999",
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

    // 7. removeFromTarget 仅移除指定服务，保留同级用户服务与顶层键
    service.removeFromTarget({
      target: "devin",
      scope: "global",
      path: configPath,
      serverIds: [sseServer.id],
    });
    const afterRemove = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      profile: string;
      mcpServers: Record<string, unknown>;
    };
    expect(afterRemove.profile).toBe("team-devin");
    expect(Object.keys(afterRemove.mcpServers).sort()).toEqual([
      "devin-http",
      "existing_stdio",
      "user_manual_server",
    ]);

    // 8. 损坏 JSON fail-closed 拒写且不回显原密钥
    const brokenJsonPath = path.join(devinRoot, "broken.json");
    const brokenBytes = Buffer.from(
      '{ "api_key": "sk-broken-devin-secret-999", "mcpServers": [ ',
      "utf8",
    );
    fs.writeFileSync(brokenJsonPath, brokenBytes);
    let brokenErr = "";
    try {
      service.apply({
        target: "devin",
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
    expect(brokenErr).not.toContain("sk-broken-devin-secret-999");
    expect(fs.readFileSync(brokenJsonPath).equals(brokenBytes)).toBe(true);
    expect(redactDevinMcpJsonContent(brokenBytes.toString("utf8"))).toBe(
      "[MCP content redacted]",
    );

    // 9. 0444 只读拒写、非法 UTF-8 拒写、末级与祖先软链拒写
    if (process.platform !== "win32") {
      const roSnapshot = fs.readFileSync(configPath);
      fs.chmodSync(configPath, 0o444);
      try {
        expect(() =>
          service.apply({
            target: "devin",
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
      const linkedJson = path.join(devinRoot, "linked-mcp.json");
      fs.symlinkSync(outsideJson, linkedJson);
      expect(() =>
        service.apply({
          target: "devin",
          scope: "global",
          path: linkedJson,
          serverIds: [httpServer.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.readFileSync(outsideJson, "utf8")).toBe('{"mcpServers":{}}\n');

      const remoteDir = path.join(sandbox, "remote-devin-dir");
      fs.mkdirSync(remoteDir, { recursive: true });
      const linkedAncestor = path.join(sandbox, "linked-devin-ancestor");
      fs.symlinkSync(remoteDir, linkedAncestor);
      expect(() =>
        service.apply({
          target: "devin",
          scope: "global",
          path: path.join(linkedAncestor, "mcp_config.json"),
          serverIds: [httpServer.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.existsSync(path.join(remoteDir, "mcp_config.json"))).toBe(false);
    }

    const badUtf8Path = path.join(devinRoot, "bad-utf8.json");
    const badUtf8Bytes = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]);
    fs.writeFileSync(badUtf8Path, badUtf8Bytes);
    expect(() =>
      service.apply({
        target: "devin",
        scope: "global",
        path: badUtf8Path,
        serverIds: [httpServer.id],
      }),
    ).toThrow(/UTF-8/);
    expect(fs.readFileSync(badUtf8Path).equals(badUtf8Bytes)).toBe(true);
  });

  it("supports devin-global Rules (AGENTS.md default + smooth non-symlink AGENT.md fallback, strict UTF-8, symlink protection, cross-directory restore) and <rootDir>/skills distribution", async () => {
    const sandbox = createTempDir("devin-rules-skills-");
    const dataDir = path.join(sandbox, "data");
    const devinRoot = path.join(sandbox, "devin-home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(devinRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = initDatabase(dbPath);
    const repo = new AgentSettingsRepository(db);
    repo.setBuiltinOverride(
      "devin",
      { rootPath: devinRoot },
      new Set(["devin"]),
    );

    const devin = getPlatformById("devin")!;

    // 1. 当目录无 AGENTS.md 但存在非软链 AGENT.md 时，平滑兼容读取/写回 AGENT.md
    const singularRulePath = path.join(devinRoot, "AGENT.md");
    const pluralRulePath = path.join(devinRoot, "AGENTS.md");
    fs.writeFileSync(singularRulePath, "# Existing Singular AGENT.md\n", "utf8");
    expect(
      getDefaultPlatformGlobalRulePath(
        devin,
        process.platform,
        process.env,
        os.homedir(),
        devinRoot,
      ),
    ).toBe(singularRulePath);

    const singularScan = await coreRulesWorkspaceService.scanRuleDescriptors();
    const singularRule = singularScan.find((item) => item.id === "devin-global");
    expect(singularRule?.path).toBe(singularRulePath);
    const singularDetail =
      await coreRulesWorkspaceService.readRuleContent("devin-global");
    expect(singularDetail.content).toBe("# Existing Singular AGENT.md\n");

    // 2. 当 AGENT.md 为软链且无 AGENTS.md 时，绝不回退到软链 AGENT.md，默认指向 AGENTS.md
    fs.rmSync(singularRulePath);
    if (process.platform !== "win32") {
      const outsideRule = path.join(sandbox, "outside-agent.md");
      fs.writeFileSync(outsideRule, "# Outside\n", "utf8");
      fs.symlinkSync(outsideRule, singularRulePath);
      expect(
        getDefaultPlatformGlobalRulePath(
          devin,
          process.platform,
          process.env,
          os.homedir(),
          devinRoot,
        ),
      ).toBe(pluralRulePath);
      fs.rmSync(singularRulePath);
    }

    // 3. 仅有 config.json 时首次新建默认写入 AGENTS.md
    fs.writeFileSync(
      path.join(devinRoot, "config.json"),
      '{"agent":{"model":"swe-2"}}\n',
      "utf8",
    );
    const initialScan = await coreRulesWorkspaceService.scanRuleDescriptors();
    const initialRule = initialScan.find((item) => item.id === "devin-global");
    expect(initialRule?.path).toBe(pluralRulePath);

    await coreRulesWorkspaceService.saveRuleContent(
      "devin-global",
      "# Devin Global AGENTS.md\n",
    );
    expect(fs.readFileSync(pluralRulePath, "utf8")).toBe(
      "# Devin Global AGENTS.md\n",
    );
    const detail =
      await coreRulesWorkspaceService.readRuleContent("devin-global");
    expect(detail.content).toBe("# Devin Global AGENTS.md\n");
    expect(detail.versions.length).toBeGreaterThanOrEqual(1);

    const backupRecords =
      await coreRulesWorkspaceService.exportRuleBackupRecords();
    expect(backupRecords.some((item) => item.id === "devin-global")).toBe(true);

    // 4. 非法 UTF-8 与软链 AGENTS.md fail-closed 拒写
    const badRuleBytes = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);
    fs.writeFileSync(pluralRulePath, badRuleBytes);
    const badSave = await coreRulesWorkspaceService.saveRuleContent(
      "devin-global",
      "# Must Not Overwrite\n",
    );
    expect(badSave.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(pluralRulePath).equals(badRuleBytes)).toBe(true);

    if (process.platform !== "win32") {
      const outsideHint = path.join(sandbox, "outside-devin-agents.md");
      fs.writeFileSync(outsideHint, "# Outside\n", "utf8");
      fs.rmSync(pluralRulePath);
      fs.symlinkSync(outsideHint, pluralRulePath);
      const symlinkSave = await coreRulesWorkspaceService.saveRuleContent(
        "devin-global",
        "# Blocked Symlink Write\n",
      );
      expect(symlinkSave.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(outsideHint, "utf8")).toBe("# Outside\n");
      fs.rmSync(pluralRulePath);
    } else {
      fs.rmSync(pluralRulePath);
    }

    // 5. 跨目录恢复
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
      "devin",
      { rootPath: devinRoot },
      new Set(["devin"]),
    );
    await coreRulesWorkspaceService.importRuleBackupRecords(backupRecords);
    const restoredDetail =
      await coreRulesWorkspaceService.readRuleContent("devin-global");
    expect(restoredDetail.content).toBe("# Devin Global AGENTS.md\n");

    // 6. Skills 独立分发、卸载及软链父目录按名卸载拦截
    const managedRepoRoot = path.join(sandbox, "managed-skills");
    const skillSource = path.join(managedRepoRoot, "devin-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    const skillMd =
      "---\nname: devin-skill\ndescription: Devin Skill\n---\n# Hi\n";
    fs.writeFileSync(path.join(skillSource, "SKILL.md"), skillMd, "utf8");

    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [devin],
      getPlatformRootDir: () => devinRoot,
      getPlatformSkillsDir: (platform) =>
        path.join(devinRoot, platform.skillsRelativePath),
      saveContentToLocalRepo: async () => skillSource,
      getSkillsDirAccessor: () => managedRepoRoot,
      initSkillsDir: async () => undefined,
    });

    await skillService.installSkillMd(
      "devin-skill",
      skillMd,
      "devin",
      skillSource,
    );
    expect(
      fs.existsSync(path.join(devinRoot, "skills", "devin-skill", "SKILL.md")),
    ).toBe(true);
    expect(await skillService.getSkillMdInstallStatus("devin-skill")).toEqual({
      devin: true,
    });

    await skillService.uninstallSkillMd("devin-skill", "devin");
    expect(
      fs.existsSync(path.join(devinRoot, "skills", "devin-skill")),
    ).toBe(false);

    if (process.platform !== "win32") {
      const sharedSkillsDir = path.join(sandbox, "shared-skills");
      const sharedSkillDir = path.join(sharedSkillsDir, "protected-skill");
      fs.mkdirSync(sharedSkillDir, { recursive: true });
      const protectedFile = path.join(sharedSkillDir, "SKILL.md");
      fs.writeFileSync(protectedFile, "# Protected\n", "utf8");

      const symlinkRoot = path.join(sandbox, "devin-symlink-skills-root");
      fs.mkdirSync(symlinkRoot, { recursive: true });
      fs.symlinkSync(sharedSkillsDir, path.join(symlinkRoot, "skills"));
      const symlinkService = createSkillPlatformService({
        getSupportedPlatforms: () => [devin],
        getPlatformRootDir: () => symlinkRoot,
        getPlatformSkillsDir: (platform) =>
          path.join(symlinkRoot, platform.skillsRelativePath),
        saveContentToLocalRepo: async () => skillSource,
        getSkillsDirAccessor: () => managedRepoRoot,
        initSkillsDir: async () => undefined,
      });
      await expect(
        symlinkService.uninstallSkillMd("protected-skill", "devin"),
      ).rejects.toThrow(/symlink/i);
      expect(fs.existsSync(protectedFile)).toBe(true);
    }
  });
});
