import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { closeDatabase, initDatabase } from "@prompthub/db";
import {
  getPlatformById,
  resolvePlatformSkillDistributionMode,
} from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  RULE_PLATFORM_ORDER,
} from "@prompthub/shared/constants/rules";
import {
  AgentSettingsRepository,
  buildCliManagedAgentInventory,
  buildCrushMcpPreview,
  buildManagedAgents,
  configureRuntimePaths,
  CoreMcpLibraryService,
  coreRulesWorkspaceService,
  getDatabasePath,
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  listMcpServerNamesInCrushJson,
  redactCrushMcpJsonContent,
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
    delete: (id: string) => {
      keys.delete(id);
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

describe("Wave 5 Charmbracelet Crush independent built-in platform", () => {
  it("resolves XDG POSIX roots, Windows %LOCALAPPDATA%\\crush root with split %USERPROFILE%\\.config\\crush\\CRUSH.md, and win32 copy-only skills", () => {
    const crush = getPlatformById("crush");
    expect(crush).toBeDefined();
    const sandbox = createTempDir("crush-root-");
    const customXdg = path.join(sandbox, "xdg-config");
    fs.mkdirSync(customXdg, { recursive: true });

    // macOS / Linux 默认 ~/.config/crush，配置安全 XDG_CONFIG_HOME 时指向 $XDG_CONFIG_HOME/crush
    expect(getDefaultPlatformRootDir(crush!, "darwin", {}, "/Users/demo")).toBe(
      "/Users/demo/.config/crush",
    );
    expect(getDefaultPlatformRootDir(crush!, "linux", {}, "/home/demo")).toBe(
      "/home/demo/.config/crush",
    );
    expect(
      getDefaultPlatformRootDir(
        crush!,
        "darwin",
        { XDG_CONFIG_HOME: customXdg },
        "/Users/demo",
      ),
    ).toBe(path.join(customXdg, "crush"));
    expect(
      getDefaultPlatformGlobalRulePath(
        crush!,
        "linux",
        { XDG_CONFIG_HOME: customXdg },
        "/home/demo",
      ),
    ).toBe(path.join(customXdg, "crush", "CRUSH.md"));

    // 若 XDG_CONFIG_HOME 命中软链则安全回退 ~/.config/crush
    if (process.platform !== "win32") {
      const outsideDir = path.join(sandbox, "outside");
      fs.mkdirSync(outsideDir, { recursive: true });
      const linkedXdg = path.join(sandbox, "xdg-link");
      fs.symlinkSync(outsideDir, linkedXdg);
      expect(
        getDefaultPlatformRootDir(
          crush!,
          process.platform,
          { XDG_CONFIG_HOME: linkedXdg },
          "/Users/demo",
        ),
      ).toBe("/Users/demo/.config/crush");
    }

    // Windows: rootDir / crush.json / skills 位于 %LOCALAPPDATA%\crush，但 CRUSH.md 位于 %USERPROFILE%\.config\crush\CRUSH.md 或 $XDG_CONFIG_HOME\crush\CRUSH.md
    expect(
      getDefaultPlatformRootDir(
        crush!,
        "win32",
        {
          LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
          XDG_CONFIG_HOME: "D:\\xdg",
        },
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\AppData\\Local\\crush");
    expect(
      getDefaultPlatformGlobalRulePath(
        crush!,
        "win32",
        { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\.config\\crush\\CRUSH.md");
    expect(
      getDefaultPlatformGlobalRulePath(
        crush!,
        "win32",
        {
          LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
          XDG_CONFIG_HOME: "D:\\custom-xdg",
        },
        "C:\\Users\\demo",
      ),
    ).toBe("D:\\custom-xdg\\crush\\CRUSH.md");

    // Windows junction-blind -> win32 强制 copy-only，POSIX 维持 default
    expect(resolvePlatformSkillDistributionMode(crush!, "win32")).toBe(
      "copy-only",
    );
    expect(resolvePlatformSkillDistributionMode(crush!, "darwin")).toBe(
      "default",
    );
    expect(resolvePlatformSkillDistributionMode(crush!, "linux")).toBe(
      "default",
    );

    const presets = getMcpTargetPresets("/Users/demo", "darwin", {});
    const crushPreset = presets.find((item) => item.id === "crush");
    expect(crushPreset).toMatchObject({
      id: "crush",
      target: "crush",
      platformId: "crush",
      path: "/Users/demo/.config/crush/crush.json",
    });

    expect(RULE_PLATFORM_ORDER).toContain("crush");
    expect(KNOWN_RULE_FILE_TEMPLATES["crush-global"]).toMatchObject({
      id: "crush-global",
      platformId: "crush",
      name: "CRUSH.md",
    });
  });

  it("writes fmtCrush crush.json under top-level mcp across stdio/http/sse, preserves providers/options/extras across two encrypted pause/resume rounds, and redacts secrets strictly", () => {
    const sandbox = createTempDir("crush-mcp-");
    const dataDir = path.join(sandbox, "user-data");
    const crushRoot = path.join(sandbox, "home", ".config", "crush");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(crushRoot, { recursive: true });

    const mcpPath = path.join(crushRoot, "crush.json");
    const providerKey = "sk-crush-provider-secret-901";
    const extraSecret = "sk-crush-extra-token-902";
    const siblingSecret = "sk-crush-sibling-token-903";
    const initialCrushJson =
      "\uFEFF" +
      `${JSON.stringify(
        {
          $schema: "https://charm.land/crush.json",
          providers: {
            openai: {
              api_key: providerKey,
            },
          },
          models: {
            large: { model: "gpt-5", provider: "openai" },
          },
          options: {
            debug: false,
            api_token_flag: true,
          },
          mcp: {
            user_kept: {
              type: "stdio",
              command: "uvx",
              args: ["my-tool"],
              env: { SIBLING_SECRET: siblingSecret },
            },
            crush_stdio: {
              type: "sse",
              url: "https://stale.example.test/sse",
              customNote: "preserve-me",
              customSecretToken: extraSecret,
            },
          },
        },
        null,
        2,
      )}\n`;
    fs.writeFileSync(mcpPath, initialCrushJson, "utf8");

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    let database = initDatabase(dbPath);
    const masterKeyStore = createInMemoryMasterKeyStore();
    let service = new CoreMcpLibraryService({ database, masterKeyStore });

    const stdioServer = service.createServer({
      name: "crush_stdio",
      displayName: "Crush Stdio",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@mcp/filesystem"],
      env: { MODE: "dev", RAW_KEY: "plain_crush_secret_123" },
      envRefs: { REF_KEY: "${CRUSH_REF_TOKEN}" },
      startupTimeoutSec: 45,
      disabledTools: ["delete_file"],
      enabled: true,
    });
    const httpServer = service.createServer({
      name: "crush_http",
      displayName: "Crush HTTP",
      transport: "streamable-http",
      url: "https://api.crush.test/mcp",
      headers: { Authorization: "Bearer raw_http_secret_456" },
      headerRefs: { "X-Ref": "${CRUSH_HEADER_REF}" },
      enabled: true,
    });
    const sseServer = service.createServer({
      name: "crush_sse",
      displayName: "Crush SSE",
      transport: "sse",
      url: "https://api.crush.test/sse",
      enabled: true,
    });

    // 脱敏预览严格校验（含 disabled: true 映射）
    const preview = buildCrushMcpPreview([
      {
        ...stdioServer,
        args: ["-y", "@mcp/filesystem", "--token=cli-arg-secret"],
      },
      {
        ...httpServer,
        url: "https://api.crush.test/mcp?token=url-query-secret",
      },
      {
        ...sseServer,
        enabled: false,
      },
    ]);
    expect(preview).toContain('"mcp"');
    expect(preview).toContain('"disabled": true');
    expect(preview).toContain("${CRUSH_REF_TOKEN}");
    expect(preview).toContain("${CRUSH_HEADER_REF}");
    expect(preview).not.toContain("plain_crush_secret_123");
    expect(preview).not.toContain("raw_http_secret_456");
    expect(preview).not.toContain("cli-arg-secret");
    expect(preview).not.toContain("url-query-secret");

    const applyResult = service.apply({
      target: "crush",
      scope: "global",
      path: mcpPath,
      serverIds: [stdioServer.id, httpServer.id, sseServer.id],
      force: true,
    });
    expect(applyResult.appliedServerNames).toHaveLength(3);
    expect(applyResult.content).not.toContain(providerKey);
    expect(applyResult.content).not.toContain(extraSecret);
    expect(applyResult.content).not.toContain(siblingSecret);
    expect(applyResult.content).not.toContain("plain_crush_secret_123");
    expect(applyResult.content).not.toContain("raw_http_secret_456");

    const writtenRaw = fs.readFileSync(mcpPath, "utf8");
    expect(writtenRaw.startsWith("\uFEFF")).toBe(true);
    const writtenDoc = JSON.parse(writtenRaw.slice(1)) as {
      $schema: string;
      providers: { openai: { api_key: string } };
      models: { large: { model: string } };
      options: { debug: boolean };
      mcp: Record<string, Record<string, unknown>>;
    };
    expect(writtenDoc.$schema).toBe("https://charm.land/crush.json");
    expect(writtenDoc.providers.openai.api_key).toBe(providerKey);
    expect(writtenDoc.models.large.model).toBe("gpt-5");
    expect(writtenDoc.options.debug).toBe(false);
    expect(writtenDoc.mcp.user_kept).toMatchObject({
      type: "stdio",
      command: "uvx",
      args: ["my-tool"],
      env: { SIBLING_SECRET: siblingSecret },
    });

    // fmtCrush: stdio/http/sse 映射 + timeout + disabled_tools + disabled + 清理旧 url + 保留扩展字段
    expect(writtenDoc.mcp.crush_stdio).toEqual({
      customNote: "preserve-me",
      customSecretToken: extraSecret,
      type: "stdio",
      command: "npx",
      args: ["-y", "@mcp/filesystem"],
      env: {
        MODE: "dev",
        RAW_KEY: "plain_crush_secret_123",
        REF_KEY: "${CRUSH_REF_TOKEN}",
      },
      timeout: 45,
      disabled_tools: ["delete_file"],
    });
    expect(writtenDoc.mcp.crush_http).toEqual({
      type: "http",
      url: "https://api.crush.test/mcp",
      headers: {
        Authorization: "Bearer raw_http_secret_456",
        "X-Ref": "${CRUSH_HEADER_REF}",
      },
    });
    expect(writtenDoc.mcp.crush_sse).toEqual({
      type: "sse",
      url: "https://api.crush.test/sse",
    });

    for (const serverId of [stdioServer.id, httpServer.id, sseServer.id]) {
      const checks = service.checkServerTargetSync(serverId);
      expect(checks).toHaveLength(1);
      expect(checks[0]?.status).toBe("synced");
    }

    const preset = {
      id: "crush",
      target: "crush" as const,
      scope: "global" as const,
      label: "Crush",
      path: mcpPath,
      platformId: "crush",
    };
    const statusList = service.getTargetStatus([preset]);
    expect(statusList).toHaveLength(1);
    expect(statusList[0]?.exists).toBe(true);
    expect([...(statusList[0]?.serverNames ?? [])].sort()).toEqual([
      "crush_http",
      "crush_sse",
      "crush_stdio",
      "user_kept",
    ]);

    // 两轮跨重开 SQLite pause -> resume，扩展字段加密存入 mcp_secrets，SQLite/IPC 零明文
    for (let round = 0; round < 2; round += 1) {
      const pauseResult = service.setServerPaused(stdioServer.id, true);
      expect(pauseResult.affectedTargets[0]?.action).toBe("withdrawn");
      expect(
        listMcpServerNamesInCrushJson(fs.readFileSync(mcpPath, "utf8")),
      ).not.toContain("crush_stdio");

      expect(JSON.stringify(service.readForTransport())).not.toContain(
        extraSecret,
      );
      const dbBytes = fs.readFileSync(dbPath);
      expect(dbBytes.includes(Buffer.from(extraSecret, "utf8"))).toBe(false);

      closeDatabase();
      database = initDatabase(dbPath);
      service = new CoreMcpLibraryService({ database, masterKeyStore });

      const resumeResult = service.setServerPaused(stdioServer.id, false);
      expect(resumeResult.affectedTargets[0]?.action).toBe("restored");

      const afterResume = JSON.parse(
        fs.readFileSync(mcpPath, "utf8").slice(1),
      ) as { mcp: Record<string, Record<string, unknown>> };
      expect(afterResume.mcp.crush_stdio).toMatchObject({
        type: "stdio",
        command: "npx",
        timeout: 45,
        disabled_tools: ["delete_file"],
        customNote: "preserve-me",
        customSecretToken: extraSecret,
      });
    }

    // 整文件脱敏覆盖 providers/mcp/URL/args 全部明文密钥，同时保留纯环境变量引用
    const redacted = redactCrushMcpJsonContent(fs.readFileSync(mcpPath, "utf8"));
    expect(redacted).not.toContain(providerKey);
    expect(redacted).not.toContain(extraSecret);
    expect(redacted).not.toContain(siblingSecret);
    expect(redacted).not.toContain("plain_crush_secret_123");
    expect(redacted).not.toContain("raw_http_secret_456");
    expect(redacted).toContain("${CRUSH_REF_TOKEN}");
    expect(redacted).toContain("${CRUSH_HEADER_REF}");
  });

  it("keeps generic crush.json import, target read, and service.importFromFile aligned on url precedence and native fields", () => {
    const sandbox = createTempDir("crush-import-parity-");
    const dataDir = path.join(sandbox, "user-data");
    const crushRoot = path.join(sandbox, ".config", "crush");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(crushRoot, { recursive: true });

    const crushPath = path.join(crushRoot, "crush.json");
    fs.writeFileSync(
      crushPath,
      `${JSON.stringify(
        {
          mcp: {
            dual_http: {
              type: "http",
              url: "https://dual.crush.test/mcp",
              command: "npx",
              args: ["-y", "@legacy/unused"],
              timeout: 30,
              disabled_tools: ["danger_op"],
              oauth: false,
            },
            dual_sse: {
              type: "sse",
              url: "https://dual.crush.test/sse",
              command: "node",
              disabled: true,
            },
            local_stdio: {
              type: "stdio",
              command: "uvx",
              args: ["mcp-server-git"],
              timeout: 15,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const genericImported = readMcpImportServers(crushPath, Date.now());
    const targetImported = readMcpTargetServers(crushPath, "crush", Date.now());

    for (const importedList of [genericImported, targetImported]) {
      const dualHttp = importedList.find((item) => item.name === "dual_http");
      expect(dualHttp).toMatchObject({
        transport: "streamable-http",
        url: "https://dual.crush.test/mcp",
        startupTimeoutSec: 30,
        disabledTools: ["danger_op"],
        enabled: true,
      });
      expect(dualHttp?.command).toBeUndefined();

      const dualSse = importedList.find((item) => item.name === "dual_sse");
      expect(dualSse).toMatchObject({
        transport: "sse",
        url: "https://dual.crush.test/sse",
        enabled: false,
      });
      expect(dualSse?.command).toBeUndefined();

      const localStdio = importedList.find(
        (item) => item.name === "local_stdio",
      );
      expect(localStdio).toMatchObject({
        transport: "stdio",
        command: "uvx",
        args: ["mcp-server-git"],
        startupTimeoutSec: 15,
        enabled: true,
      });
    }

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const service = new CoreMcpLibraryService({
      database,
      masterKeyStore: createInMemoryMasterKeyStore(),
    });
    const result = service.importFromFile(crushPath);
    expect(result.imported).toHaveLength(3);
    expect(
      result.imported.find((item) => item.name === "dual_http")?.transport,
    ).toBe("streamable-http");
  });

  it("enforces fail-closed protection for broken crush.json, invalid UTF-8, read-only 0444 files, and symlink targets", () => {
    const sandbox = createTempDir("crush-hardening-");
    const dataDir = path.join(sandbox, "user-data");
    const crushRoot = path.join(sandbox, ".config", "crush");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(crushRoot, { recursive: true });

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const service = new CoreMcpLibraryService({
      database,
      masterKeyStore: createInMemoryMasterKeyStore(),
    });
    const sampleServer = service.createServer({
      name: "guard_test",
      displayName: "Guard Test",
      transport: "stdio",
      command: "node",
      args: ["server.js"],
      enabled: true,
    });

    // 1. 损坏 JSON 绝不覆写，且报错信息不回显原文件明文密钥
    const brokenPath = path.join(crushRoot, "crush.json");
    const brokenSecret = "sk-crush-broken-secret-777";
    const brokenPayload = `{"mcp": {"a": {"env": {"KEY": "${brokenSecret}"}`;
    fs.writeFileSync(brokenPath, brokenPayload, "utf8");
    let caughtError: unknown;
    try {
      service.apply({
        target: "crush",
        scope: "global",
        path: brokenPath,
        serverIds: [sampleServer.id],
        force: true,
      });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(Error);
    expect(String(caughtError)).not.toContain(brokenSecret);
    expect(fs.readFileSync(brokenPath, "utf8")).toBe(brokenPayload);

    // 2. 非法 UTF-8 字节 fail-closed
    const invalidBytes = Buffer.from([0xff, 0xfe, 0x7b, 0x7d]);
    fs.writeFileSync(brokenPath, invalidBytes);
    expect(() =>
      service.apply({
        target: "crush",
        scope: "global",
        path: brokenPath,
        serverIds: [sampleServer.id],
        force: true,
      }),
    ).toThrow();
    expect(fs.readFileSync(brokenPath).equals(invalidBytes)).toBe(true);

    // 3. 0444 只读文件与软链拒写
    if (process.platform !== "win32") {
      fs.writeFileSync(brokenPath, '{"mcp":{}}\n', "utf8");
      fs.chmodSync(brokenPath, 0o444);
      expect(() =>
        service.apply({
          target: "crush",
          scope: "global",
          path: brokenPath,
          serverIds: [sampleServer.id],
          force: true,
        }),
      ).toThrow();
      expect(fs.readFileSync(brokenPath, "utf8")).toBe('{"mcp":{}}\n');
      fs.chmodSync(brokenPath, 0o644);

      const outsideTarget = path.join(sandbox, "outside-crush.json");
      fs.writeFileSync(outsideTarget, '{"mcp":{}}\n', "utf8");
      fs.rmSync(brokenPath);
      fs.symlinkSync(outsideTarget, brokenPath);
      expect(() =>
        service.apply({
          target: "crush",
          scope: "global",
          path: brokenPath,
          serverIds: [sampleServer.id],
          force: true,
        }),
      ).toThrow();
      expect(fs.readFileSync(outsideTarget, "utf8")).toBe('{"mcp":{}}\n');
    }
  });

  it("supports crush-global (CRUSH.md) Rules with symlink/read-only protection and isolated <rootDir>/skills distribution", async () => {
    const sandbox = createTempDir("crush-rules-skills-");
    const dataDir = path.join(sandbox, "user-data");
    const crushRoot = path.join(sandbox, "home", ".config", "crush");
    const crushSkillsDir = path.join(crushRoot, "skills");
    const claudeSkillsDir = path.join(sandbox, "home", ".claude", "skills");
    const localRepoRoot = path.join(sandbox, "managed-skills");
    const sourceSkillDir = path.join(localRepoRoot, "crush-skill");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(crushSkillsDir, { recursive: true });
    fs.mkdirSync(path.join(claudeSkillsDir, "keep-claude"), {
      recursive: true,
    });
    fs.mkdirSync(sourceSkillDir, { recursive: true });

    const rulePath = path.join(crushRoot, "CRUSH.md");
    fs.writeFileSync(rulePath, "# Initial Crush Rules\n", "utf8");
    fs.writeFileSync(
      path.join(claudeSkillsDir, "keep-claude", "SKILL.md"),
      "# Claude Skill\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sourceSkillDir, "SKILL.md"),
      "---\nname: crush-skill\ndescription: Crush Skill\n---\n# Crush\n",
      "utf8",
    );

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const settingsRepo = new AgentSettingsRepository(database);
    settingsRepo.setBuiltinOverride(
      "crush",
      { rootPath: crushRoot },
      new Set(["crush"]),
    );

    const descriptors = await coreRulesWorkspaceService.scanRuleDescriptors();
    const crushDesc = descriptors.find((item) => item.id === "crush-global");
    expect(crushDesc).toMatchObject({
      id: "crush-global",
      platformId: "crush",
      name: "CRUSH.md",
      path: rulePath,
      exists: true,
      syncStatus: "synced",
    });

    const saved = await coreRulesWorkspaceService.saveRuleContent(
      "crush-global",
      "# Updated Crush Rules\nUse concise diffs.\n",
    );
    expect(saved.syncStatus).toBe("synced");
    expect(fs.readFileSync(rulePath, "utf8")).toBe(
      "# Updated Crush Rules\nUse concise diffs.\n",
    );

    if (process.platform !== "win32") {
      fs.chmodSync(rulePath, 0o444);
      const readonlyResult = await coreRulesWorkspaceService.saveRuleContent(
        "crush-global",
        "# Blocked overwrite\n",
      );
      expect(readonlyResult.syncStatus).toBe("sync-error");
      fs.chmodSync(rulePath, 0o644);

      const outsideRule = path.join(sandbox, "outside-crush.md");
      fs.writeFileSync(outsideRule, "# Outside\n", "utf8");
      fs.rmSync(rulePath);
      fs.symlinkSync(outsideRule, rulePath);
      await expect(
        coreRulesWorkspaceService.deployRuleContent("crush-global"),
      ).rejects.toThrow();
      expect(fs.readFileSync(outsideRule, "utf8")).toBe("# Outside\n");
    }

    const crush = getPlatformById("crush")!;
    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [crush],
      getPlatformRootDir: () => crushRoot,
      getPlatformSkillsDir: () => crushSkillsDir,
      saveContentToLocalRepo: async () => sourceSkillDir,
      getSkillsDirAccessor: () => localRepoRoot,
      initSkillsDir: async () => undefined,
    });

    await skillService.installSkillMd(
      "crush-skill",
      "---\nname: crush-skill\ndescription: Crush Skill\n---\n# Crush\n",
      "crush",
    );
    expect(
      fs.existsSync(path.join(crushSkillsDir, "crush-skill", "SKILL.md")),
    ).toBe(true);

    await skillService.uninstallSkillMd("crush-skill", "crush");
    expect(fs.existsSync(path.join(crushSkillsDir, "crush-skill"))).toBe(false);
    expect(
      fs.existsSync(path.join(claudeSkillsDir, "keep-claude", "SKILL.md")),
    ).toBe(true);
  });

  it("unifies pathless pasted JSON import with CLI file import for Crush without breaking OpenCode top-level mcp", () => {
    const sandbox = createTempDir("crush-paste-import-");
    const dataDir = path.join(sandbox, "user-data");
    const deployPath = path.join(sandbox, "empty-target", "crush.json");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.dirname(deployPath), { recursive: true });

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const service = new CoreMcpLibraryService({
      database,
      masterKeyStore: createInMemoryMasterKeyStore(),
    });

    // 1. 带 Crush $schema 且同时含 url 与 command 的无路径粘贴配置
    const schemaCrushPaste = JSON.stringify(
      {
        $schema: "https://charm.land/crush.json",
        mcp: {
          crush_dual_schema: {
            type: "http",
            url: "https://schema.crush.test/mcp",
            command: "npx",
            args: ["-y", "@legacy/should-drop"],
            headers: { "X-Api": "${CRUSH_API_KEY}" },
            timeout: 30,
            disabled_tools: ["drop_table", "delete_file"],
          },
          crush_sse_enabled: {
            type: "sse",
            url: "https://schema.crush.test/sse-live",
            command: "node",
          },
          crush_sse_disabled: {
            type: "sse",
            url: "https://schema.crush.test/sse",
            command: "node",
            disabled: true,
          },
        },
      },
      null,
      2,
    );
    const schemaResult = service.createFromSource({
      kind: "config",
      input: schemaCrushPaste,
    });
    expect(schemaResult.detectedKind).toBe("config-content");
    expect(schemaResult.imported.map((item) => item.name).sort()).toEqual([
      "crush_dual_schema",
      "crush_sse_disabled",
      "crush_sse_enabled",
    ]);

    const dualSchemaServer = schemaResult.imported.find(
      (item) => item.name === "crush_dual_schema",
    );
    expect(dualSchemaServer).toMatchObject({
      transport: "streamable-http",
      url: "https://schema.crush.test/mcp",
      startupTimeoutSec: 30,
      disabledTools: ["drop_table", "delete_file"],
      enabled: true,
    });
    expect(dualSchemaServer?.command).toBeUndefined();
    expect(dualSchemaServer?.args).toBeUndefined();

    const sseEnabledServer = schemaResult.imported.find(
      (item) => item.name === "crush_sse_enabled",
    );
    expect(sseEnabledServer).toMatchObject({
      transport: "sse",
      url: "https://schema.crush.test/sse-live",
      enabled: true,
    });
    expect(sseEnabledServer?.command).toBeUndefined();

    const sseDisabledServer = schemaResult.imported.find(
      (item) => item.name === "crush_sse_disabled",
    );
    expect(sseDisabledServer).toMatchObject({
      transport: "sse",
      url: "https://schema.crush.test/sse",
      enabled: false,
    });
    expect(sseDisabledServer?.command).toBeUndefined();

    // 部署到空 Crush 目标文件验证往返不丢失 url / timeout / disabled_tools 且不泄漏旧 command/args
    service.apply({
      target: "crush",
      scope: "global",
      path: deployPath,
      serverIds: [
        dualSchemaServer!.id,
        sseEnabledServer!.id,
        sseDisabledServer!.id,
      ],
      force: true,
    });
    const deployed = JSON.parse(fs.readFileSync(deployPath, "utf8")) as {
      mcp: Record<string, Record<string, unknown>>;
    };
    expect(deployed.mcp.crush_dual_schema).toEqual({
      type: "http",
      url: "https://schema.crush.test/mcp",
      headers: { "X-Api": "${CRUSH_API_KEY}" },
      timeout: 30,
      disabled_tools: ["drop_table", "delete_file"],
    });
    expect(deployed.mcp.crush_sse_enabled).toEqual({
      type: "sse",
      url: "https://schema.crush.test/sse-live",
    });
    expect(deployed.mcp.crush_sse_disabled).toBeUndefined();

    // 2. 无 $schema 但具备 Crush 原生 type: "http" / timeout / disabled_tools 信号的粘贴配置
    const schemalessCrushPaste = JSON.stringify({
      mcp: {
        crush_dual_no_schema: {
          type: "http",
          url: "https://noschema.crush.test/mcp",
          command: "npx",
          args: ["-y", "@legacy/ignored"],
          timeout: 45,
          disabled_tools: ["rm_rf"],
        },
      },
    });
    const schemalessResult = service.createFromSource({
      kind: "config",
      input: schemalessCrushPaste,
    });
    expect(schemalessResult.imported).toHaveLength(1);
    expect(schemalessResult.imported[0]).toMatchObject({
      name: "crush_dual_no_schema",
      transport: "streamable-http",
      url: "https://noschema.crush.test/mcp",
      startupTimeoutSec: 45,
      disabledTools: ["rm_rf"],
    });
    expect(schemalessResult.imported[0]?.command).toBeUndefined();
    expect(schemalessResult.imported[0]?.args).toBeUndefined();

    // 3. OpenCode 顶层 mcp 粘贴导入（local 数组 command + environment / remote）不受 Crush 识别影响
    const openCodePaste = JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      mcp: {
        opencode_local: {
          type: "local",
          command: ["npx", "-y", "@mcp/opencode-local"],
          environment: { OPENCODE_ENV: "ok" },
          enabled: true,
        },
        opencode_remote: {
          type: "remote",
          url: "https://opencode.test/mcp",
          headers: { Authorization: "Bearer oc_token" },
          enabled: true,
        },
      },
    });
    const openCodeResult = service.createFromSource({
      kind: "config",
      input: openCodePaste,
    });
    const openCodeLocal = openCodeResult.imported.find(
      (item) => item.name === "opencode_local",
    );
    expect(openCodeLocal).toMatchObject({
      transport: "stdio",
      command: "npx",
      args: ["-y", "@mcp/opencode-local"],
      env: { OPENCODE_ENV: "ok" },
      enabled: true,
    });
    const openCodeRemote = openCodeResult.imported.find(
      (item) => item.name === "opencode_remote",
    );
    expect(openCodeRemote).toMatchObject({
      transport: "streamable-http",
      url: "https://opencode.test/mcp",
      enabled: true,
    });
  });

  it("aligns CLI agent inventory and agent query rules/configFiles with split Windows CRUSH.md root with and without XDG_CONFIG_HOME", async () => {
    const crush = getPlatformById("crush")!;
    const baseSettings = {
      customAgents: [],
      builtinAgentOverrides: {},
      disabledPlatformIds: [],
      pinnedPlatformIds: [],
      agentIdentityPreferences: { codex: { name: "codex" as const, icon: "codex" as const } },
    };

    // 1. win32 无 XDG_CONFIG_HOME：root 在 %LOCALAPPDATA%\crush，rules 与 configFiles 均指向 %USERPROFILE%\.config\crush\CRUSH.md
    const winDefaultEnv: NodeJS.ProcessEnv = {
      USERPROFILE: "C:\\Users\\demo",
      LOCALAPPDATA: "C:\\Local",
    };
    const expectedDefaultRule = getDefaultPlatformGlobalRulePath(
      crush,
      "win32",
      winDefaultEnv,
      "C:\\Users\\demo",
    );
    expect(expectedDefaultRule).toBe("C:\\Users\\demo\\.config\\crush\\CRUSH.md");

    const winDefaultInventory = await buildCliManagedAgentInventory(
      [crush],
      baseSettings,
      {
        platform: "win32",
        environment: winDefaultEnv,
        pathExists: async () => false,
      },
    );
    expect(winDefaultInventory).toHaveLength(1);
    expect(winDefaultInventory[0]?.paths.root).toBe("C:\\Local\\crush");
    expect(winDefaultInventory[0]?.paths.mcp).toBe("C:\\Local\\crush\\crush.json");
    expect(winDefaultInventory[0]?.paths.rules).toBe(expectedDefaultRule);
    expect(winDefaultInventory[0]?.paths.configFiles).toEqual([
      "C:\\Local\\crush\\crush.json",
      expectedDefaultRule,
    ]);

    // 2. win32 设置 XDG_CONFIG_HOME：rules 与 configFiles 均指向 D:\xdg\crush\CRUSH.md
    const winXdgEnv: NodeJS.ProcessEnv = {
      USERPROFILE: "C:\\Users\\demo",
      LOCALAPPDATA: "C:\\Local",
      XDG_CONFIG_HOME: "D:\\xdg",
    };
    const expectedXdgRule = getDefaultPlatformGlobalRulePath(
      crush,
      "win32",
      winXdgEnv,
      "C:\\Users\\demo",
    );
    expect(expectedXdgRule).toBe("D:\\xdg\\crush\\CRUSH.md");

    const winXdgInventory = await buildCliManagedAgentInventory(
      [crush],
      baseSettings,
      {
        platform: "win32",
        environment: winXdgEnv,
        pathExists: async () => false,
      },
    );
    expect(winXdgInventory[0]?.paths.root).toBe("C:\\Local\\crush");
    expect(winXdgInventory[0]?.paths.rules).toBe(expectedXdgRule);
    expect(winXdgInventory[0]?.paths.configFiles).toEqual([
      "C:\\Local\\crush\\crush.json",
      expectedXdgRule,
    ]);

    // 3. 显式配置自定义 rootPath 时，rules 与 configFiles 跟随自定义根目录
    const customRootInventory = await buildCliManagedAgentInventory(
      [crush],
      {
        ...baseSettings,
        builtinAgentOverrides: {
          crush: { rootPath: "E:\\custom-crush" },
        },
      },
      {
        platform: "win32",
        environment: winXdgEnv,
        pathExists: async () => false,
      },
    );
    expect(customRootInventory[0]?.paths.root).toBe("E:\\custom-crush");
    expect(customRootInventory[0]?.paths.rules).toBe("E:\\custom-crush\\CRUSH.md");
    expect(customRootInventory[0]?.paths.configFiles).toEqual([
      "E:\\custom-crush\\crush.json",
      "E:\\custom-crush\\CRUSH.md",
    ]);

    // 4. 直接调用 buildManagedAgents（无预填 resolvedGlobalRulePath）在 win32 下也尊重 globalRuleRootDirByOs
    const directWinAgents = buildManagedAgents({
      platforms: [crush],
      detectedPlatformIds: [],
      pinnedPlatformIds: [],
      builtinOverrides: {},
      osKey: "win32",
    });
    expect(directWinAgents[0]?.paths.rules).toBe(
      "%USERPROFILE%\\.config\\crush\\CRUSH.md",
    );
    expect(directWinAgents[0]?.paths.configFiles).toEqual([
      "%LOCALAPPDATA%\\crush\\crush.json",
      "%USERPROFILE%\\.config\\crush\\CRUSH.md",
    ]);
  });
});
