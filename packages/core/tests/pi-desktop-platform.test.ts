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
  applyPiDesktopMcpServersToDir,
  buildCliManagedAgentInventory,
  configureRuntimePaths,
  CoreMcpLibraryService,
  coreRulesWorkspaceService,
  getDatabasePath,
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  isPlatformRootConfigured,
  resetRuntimePaths,
  resolvePiDesktopAgentsDir,
  resolvePiDesktopAgentsDirWithGuard,
  resolvePiDesktopDataDir,
} from "../src";
import {
  readMcpImportServers,
  readMcpTargetServers,
} from "../src/mcp-import";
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

describe("Wave 5 PI-Desktop independent built-in platform", () => {
  it("resolves $PI_DESKTOP_AGENTS_DIR > ~/.agents, fixed ~/.pi/agent/AGENTS.md, and $PI_DESKTOP_DATA_DIR > storage-location.json > ~/.pi-desktop with strict guards", async () => {
    const piDesktop = getPlatformById("pi-desktop");
    expect(piDesktop).toBeDefined();
    expect(RULE_PLATFORM_ORDER).toContain("pi-desktop");
    expect(KNOWN_RULE_FILE_TEMPLATES["pi-desktop-global"]).toMatchObject({
      id: "pi-desktop-global",
      platformId: "pi-desktop",
      name: "AGENTS.md",
      group: "assistant",
    });

    const sandbox = createTempDir("pi-desktop-paths-");
    const fakeHome = path.join(sandbox, "home");
    const customAgentsDir = path.join(sandbox, "custom-agents");
    const customDataDir = path.join(sandbox, "custom-data");
    const regularFile = path.join(sandbox, "not-a-dir");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(customAgentsDir, { recursive: true });
    fs.mkdirSync(customDataDir, { recursive: true });
    fs.writeFileSync(regularFile, "plain\n", "utf8");

    // 1. 默认目录与共享 Rules 路径（忽略 PI_CODING_AGENT_DIR）
    expect(getDefaultPlatformRootDir(piDesktop!, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".agents"),
    );
    expect(
      getDefaultPlatformRootDir(piDesktop!, "win32", {}, "C:\\Users\\demo"),
    ).toBe("C:\\Users\\demo\\.agents");
    expect(
      getDefaultPlatformGlobalRulePath(
        piDesktop!,
        "darwin",
        { PI_CODING_AGENT_DIR: path.join(sandbox, "other-pi") },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".pi", "agent", "AGENTS.md"));
    expect(
      getDefaultPlatformGlobalRulePath(
        piDesktop!,
        "win32",
        {},
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\.pi\\agent\\AGENTS.md");

    // 2. 合法 $PI_DESKTOP_AGENTS_DIR 与 $&/$1 安全替换
    expect(
      getDefaultPlatformRootDir(
        piDesktop!,
        "darwin",
        { PI_DESKTOP_AGENTS_DIR: customAgentsDir },
        fakeHome,
      ),
    ).toBe(customAgentsDir);
    const dollarHome = "/tmp/user$&-pi-$1";
    expect(
      resolvePiDesktopAgentsDirWithGuard({
        targetPlatform: "darwin",
        environment: { PI_DESKTOP_AGENTS_DIR: "~/pi-agents" },
        homeDir: dollarHome,
      }),
    ).toBe(`${dollarHome}/pi-agents`);
    expect(
      resolvePiDesktopAgentsDirWithGuard({
        targetPlatform: "win32",
        environment: { PI_DESKTOP_AGENTS_DIR: "%USERPROFILE%\\pi-agents" },
        homeDir: "C:\\Users\\demo$&1",
      }),
    ).toBe("C:\\Users\\demo$&1\\pi-agents");

    // 3. 拒绝相对路径、~/../ 穿越、POSIX ~\、Win \foo、NUL、普通文件与软链
    for (const badEnv of [
      "relative/agents",
      "~/../sibling",
      "~/a/../../sibling",
      "~\\relative-agents",
      regularFile,
      `${customAgentsDir}\0bad`,
    ]) {
      const env = { PI_DESKTOP_AGENTS_DIR: badEnv };
      const resolved = resolvePiDesktopAgentsDir({
        targetPlatform: "darwin",
        environment: env,
        homeDir: fakeHome,
      });
      expect(resolved).toBe(path.join(fakeHome, ".agents"));
      expect(
        isPlatformRootConfigured(piDesktop!, resolved, {
          targetPlatform: "darwin",
          environment: env,
          homeDir: fakeHome,
        }),
      ).toBe(false);
    }
    for (const badWin of ["\\currentdrive", "/posix-on-win", "~\\..\\sibling"]) {
      const resolved = resolvePiDesktopAgentsDirWithGuard({
        targetPlatform: "win32",
        environment: { PI_DESKTOP_AGENTS_DIR: badWin },
        homeDir: "C:\\Users\\demo",
      });
      expect(resolved).toBe("C:\\Users\\demo\\.agents");
    }
    expect(
      resolvePiDesktopAgentsDirWithGuard({
        targetPlatform: "win32",
        environment: { PI_DESKTOP_AGENTS_DIR: "\\\\fileserver\\share\\agents" },
        homeDir: "C:\\Users\\demo",
      }),
    ).toBe("\\\\fileserver\\share\\agents");

    if (process.platform !== "win32") {
      const symlinkAgents = path.join(sandbox, "symlink-agents");
      fs.symlinkSync(customAgentsDir, symlinkAgents);
      expect(
        resolvePiDesktopAgentsDir({
          targetPlatform: "darwin",
          environment: { PI_DESKTOP_AGENTS_DIR: symlinkAgents },
          homeDir: fakeHome,
        }),
      ).toBe(path.join(fakeHome, ".agents"));
    }

    // 4. 专属数据目录：$PI_DESKTOP_DATA_DIR > storage-location.json > ~/.pi-desktop
    expect(
      resolvePiDesktopDataDir({
        targetPlatform: "darwin",
        environment: {},
        homeDir: fakeHome,
      }),
    ).toBe(path.join(fakeHome, ".pi-desktop"));
    const appSupportDir = path.join(
      fakeHome,
      "Library",
      "Application Support",
      "PI-Desktop",
    );
    fs.mkdirSync(appSupportDir, { recursive: true });
    const storageLocPath = path.join(appSupportDir, "storage-location.json");
    fs.writeFileSync(
      storageLocPath,
      JSON.stringify({ version: 1, roots: { data: customDataDir } }),
      "utf8",
    );
    expect(
      resolvePiDesktopDataDir({
        targetPlatform: "darwin",
        environment: {},
        homeDir: fakeHome,
      }),
    ).toBe(customDataDir);
    expect(
      resolvePiDesktopDataDir({
        targetPlatform: "darwin",
        environment: { PI_DESKTOP_DATA_DIR: "relative/data" },
        homeDir: fakeHome,
      }),
    ).toBeNull();
    fs.writeFileSync(storageLocPath, '{"version": 2, "roots": {"data": "/x"}}', "utf8");
    expect(
      resolvePiDesktopDataDir({
        targetPlatform: "darwin",
        environment: {},
        homeDir: fakeHome,
      }),
    ).toBeNull();

    // 5. Preset 与 CLI Inventory 一致性
    const presets = getMcpTargetPresets(fakeHome, "darwin", {
      PI_DESKTOP_AGENTS_DIR: customAgentsDir,
    });
    const piDesktopPreset = presets.find((item) => item.id === "pi-desktop");
    expect(piDesktopPreset).toMatchObject({
      id: "pi-desktop",
      target: "pi-desktop",
      path: path.join(customAgentsDir, "servers"),
    });

    const inventory = await buildCliManagedAgentInventory(
      [piDesktop!],
      {
        disabledPlatformIds: [],
        builtinAgentOverrides: {},
        customAgents: [],
        agentIdentityPreferences: {},
      },
      {
        platform: "darwin",
        environment: {
          HOME: fakeHome,
          PI_DESKTOP_AGENTS_DIR: customAgentsDir,
        },
        pathExists: async (candidate) => candidate === customAgentsDir,
      },
    );
    expect(inventory[0].paths.root).toBe(customAgentsDir);
    expect(inventory[0].paths.skills).toBe(path.join(customAgentsDir, "skills"));
    expect(inventory[0].paths.mcp).toBe(path.join(customAgentsDir, "servers"));
    expect(inventory[0].paths.rules).toBe(
      path.join(fakeHome, ".pi", "agent", "AGENTS.md"),
    );
    expect(inventory[0].paths.configFiles).toEqual([
      path.join(fakeHome, ".pi", "agent", "AGENTS.md"),
    ]);
  });

  it("supports directory-based servers/<id>.json MCP (stdio + streamable-http), rejects SSE & traversal names, preserves sibling files/extras, and runs two encrypted pause/resume rounds across reopen with zero plaintext", () => {
    const sandbox = createTempDir("pi-desktop-mcp-");
    const dataDir = path.join(sandbox, "user-data");
    const serversDir = path.join(sandbox, "agents", "servers");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(serversDir, { recursive: true });

    const envSecret = "sk-pidesktop-env-secret-111";
    const headerSecret = "Bearer pd-header-secret-222";
    const extraSecret = "sk-pidesktop-extra-secret-333";

    // 预置用户自定义服务文件（含 UTF-8 BOM、label、description、timeoutSeconds、自定义扩展字段）及旁侧非受管文件
    const managedFilePath = path.join(serversDir, "fs_server.json");
    const siblingFilePath = path.join(serversDir, "user_unmanaged.json");
    fs.writeFileSync(
      managedFilePath,
      `\uFEFF${JSON.stringify(
        {
          id: "fs_server",
          label: "My Custom FS Label",
          description: "Local workspace tools",
          transport: "stdio",
          command: "old-cmd",
          timeoutSeconds: 180,
          customMeta: {
            token: extraSecret,
            note: "preserve-across-pause",
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const siblingOriginal = `${JSON.stringify(
      {
        id: "user_unmanaged",
        label: "User Unmanaged",
        transport: "stdio",
        command: "node",
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(siblingFilePath, siblingOriginal, "utf8");

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    let database = initDatabase(dbPath);
    const masterKeyStore = createInMemoryMasterKeyStore();
    let service = new CoreMcpLibraryService({ database, masterKeyStore });

    const stdioServer = service.createServer({
      name: "fs_server",
      displayName: "FS Server",
      description: "Local workspace tools",
      toolTimeoutSec: 180,
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
      env: {
        API_KEY: envSecret,
        KEEP_REF: "${EXISTING_REF}",
      },
      enabled: true,
    });
    const httpServer = service.createServer({
      name: "docs-http",
      displayName: "Docs HTTP",
      transport: "streamable-http",
      url: "https://mcp.pidesktop.example/v1",
      headers: {
        Authorization: headerSecret,
        "X-Trace": "${TRACE_ID}",
      },
      enabled: true,
    });
    const sseServer = service.createServer({
      name: "legacy-sse",
      displayName: "Legacy SSE",
      transport: "sse",
      url: "https://mcp.pidesktop.example/sse",
      enabled: true,
    });
    const dotdotServer = service.createServer({
      name: "..",
      displayName: "DotDot Name",
      transport: "stdio",
      command: "node",
      enabled: true,
      source: {
        type: "import",
        label: "external.json",
      },
    });
    const dotNameServer = service.createServer({
      name: "bad.name",
      displayName: "Dot Name",
      transport: "stdio",
      command: "node",
      enabled: true,
      source: {
        type: "import",
        label: "external.json",
      },
    });
    const digitStartServer = service.createServer({
      name: "123_server",
      displayName: "Digit Start Name",
      transport: "stdio",
      command: "node",
      enabled: true,
    });

    // 1. 拒绝 SSE 与非法目录穿越/非法格式服务名，绝不落盘
    expect(() =>
      service.apply({
        target: "pi-desktop",
        scope: "global",
        path: serversDir,
        serverIds: [sseServer.id],
        force: true,
      }),
    ).toThrow(/SSE/);
    for (const invalidServer of [
      dotdotServer,
      dotNameServer,
      digitStartServer,
    ]) {
      expect(() =>
        service.apply({
          target: "pi-desktop",
          scope: "global",
          path: serversDir,
          serverIds: [invalidServer.id],
          force: true,
        }),
      ).toThrow();
    }
    for (const badName of ["../escape", "nested/server", "bad\u0000name"]) {
      expect(() =>
        applyPiDesktopMcpServersToDir({
          dirPath: serversDir,
          servers: [
            {
              ...stdioServer,
              id: `bad-${badName}`,
              name: badName,
            },
          ],
          force: true,
          managedServerIds: new Set<string>(),
          persist: () => {},
        }),
      ).toThrow();
    }
    expect(fs.existsSync(path.join(sandbox, "agents", "escape.json"))).toBe(
      false,
    );

    // 2. 预览零明文泄露
    const preview = service.preview("pi-desktop", [
      stdioServer.id,
      httpServer.id,
    ]);
    expect(preview).not.toContain(envSecret);
    expect(preview).not.toContain(headerSecret);
    expect(preview).toContain("${EXISTING_REF}");
    expect(preview).toContain("${TRACE_ID}");

    // 3. Apply 写入每服务独立 <id>.json，保留 BOM、label/description/timeoutSeconds/扩展字段与旁侧文件
    const applyResult = service.apply({
      target: "pi-desktop",
      scope: "global",
      path: serversDir,
      serverIds: [stdioServer.id, httpServer.id],
      force: true,
    });
    expect(applyResult.content).not.toContain(envSecret);
    expect(applyResult.content).not.toContain(headerSecret);
    expect(applyResult.content).not.toContain(extraSecret);

    const fsRaw = fs.readFileSync(managedFilePath, "utf8");
    expect(fsRaw.startsWith("\uFEFF")).toBe(true);
    expect(JSON.parse(fsRaw.slice(1))).toEqual({
      id: "fs_server",
      label: "My Custom FS Label",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem"],
      env: {
        API_KEY: envSecret,
        KEEP_REF: "${EXISTING_REF}",
      },
      description: "Local workspace tools",
      timeoutSeconds: 180,
      customMeta: {
        token: extraSecret,
        note: "preserve-across-pause",
      },
    });
    const httpFilePath = path.join(serversDir, "docs-http.json");
    expect(JSON.parse(fs.readFileSync(httpFilePath, "utf8"))).toEqual({
      id: "docs-http",
      label: "docs-http",
      transport: "http",
      url: "https://mcp.pidesktop.example/v1",
      headers: {
        Authorization: headerSecret,
        "X-Trace": "${TRACE_ID}",
      },
    });
    expect(fs.readFileSync(siblingFilePath, "utf8")).toBe(siblingOriginal);

    // 4. sync-check 准确区分 synced 与 external-modified（含外部单改 timeoutSeconds 或 description）
    expect(
      service.checkServerTargetSync(stdioServer.id)[0]?.status,
    ).toBe("synced");
    const syncedFsObj = JSON.parse(
      fs.readFileSync(managedFilePath, "utf8").slice(1),
    ) as Record<string, unknown>;
    fs.writeFileSync(
      managedFilePath,
      `\uFEFF${JSON.stringify({ ...syncedFsObj, timeoutSeconds: 240 }, null, 2)}\n`,
      "utf8",
    );
    expect(
      service.checkServerTargetSync(stdioServer.id)[0]?.status,
    ).toBe("external-modified");
    fs.writeFileSync(
      managedFilePath,
      `\uFEFF${JSON.stringify({ ...syncedFsObj, description: "Externally edited description" }, null, 2)}\n`,
      "utf8",
    );
    expect(
      service.checkServerTargetSync(stdioServer.id)[0]?.status,
    ).toBe("external-modified");
    service.apply({
      target: "pi-desktop",
      scope: "global",
      path: serversDir,
      serverIds: [stdioServer.id],
      force: true,
    });
    expect(
      service.checkServerTargetSync(stdioServer.id)[0]?.status,
    ).toBe("synced");

    fs.writeFileSync(
      httpFilePath,
      JSON.stringify({
        id: "docs-http",
        label: "docs-http",
        transport: "http",
        url: "https://tampered.pidesktop.example/v1",
      }),
      "utf8",
    );
    expect(
      service.checkServerTargetSync(httpServer.id)[0]?.status,
    ).toBe("external-modified");
    service.apply({
      target: "pi-desktop",
      scope: "global",
      path: serversDir,
      serverIds: [httpServer.id],
      force: true,
    });
    expect(
      service.checkServerTargetSync(httpServer.id)[0]?.status,
    ).toBe("synced");

    // 5. 两轮跨重开 SQLite pause -> resume：删除单文件、扩展字段加密存 mcp_secrets、零明文泄露、恢复后无损合回
    for (let round = 1; round <= 2; round += 1) {
      const paused = service.setServerPaused(stdioServer.id, true);
      expect(paused.affectedTargets[0]?.action).toBe("withdrawn");
      expect(fs.existsSync(managedFilePath)).toBe(false);
      expect(fs.existsSync(httpFilePath)).toBe(true);
      expect(fs.readFileSync(siblingFilePath, "utf8")).toBe(siblingOriginal);

      expect(JSON.stringify(service.readForTransport())).not.toContain(
        extraSecret,
      );
      expect(JSON.stringify(service.readForTransport())).not.toContain(
        envSecret,
      );
      const dbBytes = fs.readFileSync(dbPath);
      expect(dbBytes.includes(Buffer.from(extraSecret, "utf8"))).toBe(false);
      expect(dbBytes.includes(Buffer.from(envSecret, "utf8"))).toBe(false);

      const secretRows = database
        .prepare("SELECT * FROM mcp_secrets WHERE ref LIKE '%paused-target-extras%'")
        .all();
      expect(secretRows.length).toBeGreaterThan(0);

      // 模拟跨重开 SQLite
      closeDatabase();
      database = initDatabase(dbPath);
      service = new CoreMcpLibraryService({ database, masterKeyStore });

      const resumed = service.setServerPaused(stdioServer.id, false);
      expect(resumed.affectedTargets[0]?.action).toBe("restored");
      const restoredRaw = fs.readFileSync(managedFilePath, "utf8");
      const restoredBytes = fs.readFileSync(managedFilePath);
      expect(restoredRaw.startsWith("\uFEFF")).toBe(true);
      expect(restoredBytes[0]).toBe(0xef);
      expect(restoredBytes[1]).toBe(0xbb);
      expect(restoredBytes[2]).toBe(0xbf);
      expect(restoredRaw).not.toContain("__prompthub_pi_desktop_has_bom__");
      const restoredJson = JSON.parse(
        restoredRaw.slice(1),
      ) as Record<string, unknown>;
      expect(restoredJson).toMatchObject({
        id: "fs_server",
        label: "My Custom FS Label",
        description: "Local workspace tools",
        timeoutSeconds: 180,
        customMeta: {
          token: extraSecret,
          note: "preserve-across-pause",
        },
      });
    }

    // 6. removeFromTarget 仅移除目标服务文件，保留其他受管与非受管文件
    service.removeFromTarget({
      target: "pi-desktop",
      scope: "global",
      path: serversDir,
      serverIds: [httpServer.id],
    });
    expect(fs.existsSync(httpFilePath)).toBe(false);
    expect(fs.existsSync(managedFilePath)).toBe(true);
    expect(fs.readFileSync(siblingFilePath, "utf8")).toBe(siblingOriginal);
  });

  it("unifies desktop single-file paste, CLI directory/file import, and enforces fail-closed guards on corrupt JSON, invalid UTF-8, 0444 read-only, and symlinks", () => {
    const sandbox = createTempDir("pi-desktop-guards-");
    const dataDir = path.join(sandbox, "user-data");
    const serversDir = path.join(sandbox, "agents", "servers");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(serversDir, { recursive: true });

    const singleServerPayload = JSON.stringify(
      {
        id: "alpha_http",
        label: "Alpha HTTP",
        description: "Alpha docs server",
        transport: "http",
        url: "https://alpha.pidesktop.example/mcp",
        headers: { "X-Key": "${ALPHA_KEY}" },
        timeoutSeconds: 90,
      },
      null,
      2,
    );
    const singleFilePath = path.join(serversDir, "alpha_http.json");
    fs.writeFileSync(singleFilePath, singleServerPayload, "utf8");

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const service = new CoreMcpLibraryService({
      database,
      masterKeyStore: createInMemoryMasterKeyStore(),
    });

    // 1. 桌面单文件粘贴、CLI 目录导入、CLI 单文件导入与 readMcpTargetServers 语义一致
    const fromDir = readMcpImportServers(serversDir, Date.now(), "pi-desktop");
    const fromSingleFile = readMcpImportServers(singleFilePath, Date.now());
    const fromTarget = readMcpTargetServers(
      serversDir,
      "pi-desktop",
      Date.now(),
    );
    const fromPaste = service.createFromSource({
      kind: "config",
      input: singleServerPayload,
    });
    for (const list of [fromDir, fromSingleFile, fromTarget, fromPaste.imported]) {
      const alpha = list.find((item) => item.name === "alpha_http");
      expect(alpha).toMatchObject({
        name: "alpha_http",
        description: "Alpha docs server",
        toolTimeoutSec: 90,
        transport: "streamable-http",
        url: "https://alpha.pidesktop.example/mcp",
      });
    }

    // 1b. 空目标往返部署完整保留 timeoutSeconds 与 description
    const pastedAlpha = fromPaste.imported.find(
      (item) => item.name === "alpha_http",
    );
    expect(pastedAlpha).toBeDefined();
    const emptyTargetDir = path.join(sandbox, "empty-servers");
    const previewRoundtrip = service.preview("pi-desktop", [pastedAlpha!.id]);
    expect(previewRoundtrip).toContain('"description": "Alpha docs server"');
    expect(previewRoundtrip).toContain('"timeoutSeconds": 90');
    service.apply({
      target: "pi-desktop",
      scope: "global",
      path: emptyTargetDir,
      serverIds: [pastedAlpha!.id],
      force: true,
    });
    expect(
      JSON.parse(
        fs.readFileSync(path.join(emptyTargetDir, "alpha_http.json"), "utf8"),
      ),
    ).toMatchObject({
      id: "alpha_http",
      description: "Alpha docs server",
      timeoutSeconds: 90,
      transport: "http",
      url: "https://alpha.pidesktop.example/mcp",
    });

    const status = service.getTargetStatus([
      {
        id: "pi-desktop",
        target: "pi-desktop",
        scope: "global",
        label: "PI-Desktop",
        path: serversDir,
        platformId: "pi-desktop",
      },
    ]);
    expect(status[0]).toMatchObject({
      presetId: "pi-desktop",
      exists: true,
      serverNames: ["alpha_http"],
    });

    const sampleServer = fromPaste.imported[0];

    // 2. 坏 JSON fail-closed 且报错不回显原文件密钥
    const brokenSecret = "sk-pidesktop-broken-secret-777";
    const brokenPath = path.join(serversDir, "broken.json");
    const brokenBody = `{"id": "broken", "env": {"TOKEN": "${brokenSecret}"}`;
    fs.writeFileSync(brokenPath, brokenBody, "utf8");
    let caught: unknown;
    try {
      service.apply({
        target: "pi-desktop",
        scope: "global",
        path: serversDir,
        serverIds: [sampleServer.id],
        force: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).not.toContain(brokenSecret);
    expect(fs.readFileSync(brokenPath, "utf8")).toBe(brokenBody);
    fs.unlinkSync(brokenPath);

    // 3. 非法 UTF-8 fail-closed
    const invalidBytes = Buffer.from([0xff, 0xfe, 0x7b, 0x7d]);
    fs.writeFileSync(brokenPath, invalidBytes);
    expect(() =>
      service.apply({
        target: "pi-desktop",
        scope: "global",
        path: serversDir,
        serverIds: [sampleServer.id],
        force: true,
      }),
    ).toThrow();
    expect(fs.readFileSync(brokenPath).equals(invalidBytes)).toBe(true);
    fs.unlinkSync(brokenPath);

    // 4. 0444 只读文件、0555 只读目录与软链文件 fail-closed
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      fs.chmodSync(singleFilePath, 0o444);
      try {
        expect(() =>
          service.apply({
            target: "pi-desktop",
            scope: "global",
            path: serversDir,
            serverIds: [sampleServer.id],
            force: true,
          }),
        ).toThrow();
        expect(fs.readFileSync(singleFilePath, "utf8")).toBe(
          singleServerPayload,
        );
        expect(fs.statSync(singleFilePath).mode & 0o777).toBe(0o444);
      } finally {
        fs.chmodSync(singleFilePath, 0o644);
      }

      const outsideFile = path.join(sandbox, "outside.json");
      fs.writeFileSync(outsideFile, '{"id":"outside","label":"o","transport":"stdio","command":"node"}\n', "utf8");
      const linkedJson = path.join(serversDir, "linked.json");
      fs.symlinkSync(outsideFile, linkedJson);
      expect(() =>
        service.apply({
          target: "pi-desktop",
          scope: "global",
          path: serversDir,
          serverIds: [sampleServer.id],
          force: true,
        }),
      ).toThrow();
      fs.unlinkSync(linkedJson);

      fs.chmodSync(serversDir, 0o555);
      try {
        expect(() =>
          service.apply({
            target: "pi-desktop",
            scope: "global",
            path: serversDir,
            serverIds: [sampleServer.id],
            force: true,
          }),
        ).toThrow();
      } finally {
        fs.chmodSync(serversDir, 0o755);
      }
    }
  });

  it("supports pi-desktop-global Rules (~/.pi/agent/AGENTS.md coexisting with pi-global) and <agentsDir>/skills distribution", async () => {
    const sandbox = createTempDir("pi-desktop-rules-skills-");
    const dataDir = path.join(sandbox, "user-data");
    const fakeHome = path.join(sandbox, "home");
    const piAgentDir = path.join(fakeHome, ".pi", "agent");
    const customAgentsDir = path.join(sandbox, "pi-agents");
    const skillsDir = path.join(customAgentsDir, "skills");
    const localRepoRoot = path.join(sandbox, "managed-skills");
    const sourceSkillDir = path.join(localRepoRoot, "pi-desktop-helper");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(piAgentDir, { recursive: true });
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.mkdirSync(sourceSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(sourceSkillDir, "SKILL.md"),
      "---\nname: pi-desktop-helper\ndescription: PI-Desktop Skill\n---\n# PI-Desktop\n",
      "utf8",
    );

    const originalHome = process.env.HOME;
    const originalPiDesktopAgentsDir = process.env.PI_DESKTOP_AGENTS_DIR;
    process.env.HOME = fakeHome;
    process.env.PI_DESKTOP_AGENTS_DIR = customAgentsDir;

    try {
      configureRuntimePaths({ userDataPath: dataDir });
      const dbPath = getDatabasePath();
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      initDatabase(dbPath);

      const sharedRulePath = path.join(piAgentDir, "AGENTS.md");
      fs.writeFileSync(sharedRulePath, "# Shared Pi & PI-Desktop Rules\n", "utf8");

      const descriptors = await coreRulesWorkspaceService.scanRuleDescriptors();
      const piDesktopDesc = descriptors.find(
        (item) => item.id === "pi-desktop-global",
      );
      const piDesc = descriptors.find((item) => item.id === "pi-global");
      expect(piDesktopDesc).toMatchObject({
        id: "pi-desktop-global",
        platformId: "pi-desktop",
        path: sharedRulePath,
        exists: true,
        syncStatus: "synced",
      });
      expect(piDesc?.path).toBe(sharedRulePath);

      const saved = await coreRulesWorkspaceService.saveRuleContent(
        "pi-desktop-global",
        "# Updated Shared Rules\n",
      );
      expect(saved.syncStatus).toBe("synced");
      expect(fs.readFileSync(sharedRulePath, "utf8")).toBe(
        "# Updated Shared Rules\n",
      );

      const piDesktop = getPlatformById("pi-desktop")!;
      const skillService = createSkillPlatformService({
        getSupportedPlatforms: () => [piDesktop],
        getPlatformRootDir: () => customAgentsDir,
        getPlatformSkillsDir: () => skillsDir,
        saveContentToLocalRepo: async () => sourceSkillDir,
        getSkillsDirAccessor: () => localRepoRoot,
        initSkillsDir: async () => undefined,
      });
      await skillService.installSkillMd(
        "pi-desktop-helper",
        "---\nname: pi-desktop-helper\ndescription: PI-Desktop Skill\n---\n# PI-Desktop\n",
        "pi-desktop",
      );
      expect(
        fs.existsSync(path.join(skillsDir, "pi-desktop-helper", "SKILL.md")),
      ).toBe(true);
      await skillService.uninstallSkillMd("pi-desktop-helper", "pi-desktop");
      expect(fs.existsSync(path.join(skillsDir, "pi-desktop-helper"))).toBe(
        false,
      );
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
      if (originalPiDesktopAgentsDir === undefined) {
        delete process.env.PI_DESKTOP_AGENTS_DIR;
      } else {
        process.env.PI_DESKTOP_AGENTS_DIR = originalPiDesktopAgentsDir;
      }
    }
  });

  it("preserves literal $& in HOME, keeps shared ~/.pi/agent/AGENTS.md on root-only override, fails closed on duplicate embedded IDs and trailing-comma JSON", async () => {
    const sandbox = createTempDir("pi-desktop-audit-");
    const piDesktop = getPlatformById("pi-desktop")!;

    // P1 ①: HOME 含 $& 时不误展开为 ~
    const dollarHome = path.join(sandbox, "home$&");
    expect(
      getDefaultPlatformGlobalRulePath(
        piDesktop,
        "darwin",
        { HOME: dollarHome },
        dollarHome,
      ),
    ).toBe(path.join(dollarHome, ".pi", "agent", "AGENTS.md"));
    expect(
      getDefaultPlatformGlobalRulePath(
        piDesktop,
        "win32",
        { USERPROFILE: "C:\\Users\\dev$&" },
        "C:\\Users\\dev$&",
      ),
    ).toBe("C:\\Users\\dev$&\\.pi\\agent\\AGENTS.md");

    // P1 ②: 仅覆盖 rootPath（未设置 rulesRelativePath）时仍保持共享 ~/.pi/agent/AGENTS.md
    const customRoot = path.join(sandbox, "custom-root");
    expect(
      getDefaultPlatformGlobalRulePath(
        piDesktop,
        "darwin",
        { HOME: dollarHome },
        dollarHome,
        customRoot,
      ),
    ).toBe(path.join(dollarHome, ".pi", "agent", "AGENTS.md"));
    expect(
      getDefaultPlatformGlobalRulePath(
        piDesktop,
        "darwin",
        { HOME: dollarHome },
        dollarHome,
        customRoot,
        "CUSTOM_RULES.md",
      ),
    ).toBe(path.join(customRoot, "CUSTOM_RULES.md"));

    const inventory = await buildCliManagedAgentInventory(
      [piDesktop],
      {
        disabledPlatformIds: [],
        builtinAgentOverrides: {
          "pi-desktop": {
            rootPath: customRoot,
          },
        },
        customAgents: [],
        agentIdentityPreferences: {},
      },
      {
        platform: "darwin",
        environment: { HOME: dollarHome },
        pathExists: async () => false,
      },
    );
    expect(inventory[0]?.paths.root).toBe(customRoot);
    expect(inventory[0]?.paths.rules).toBe(
      path.join(dollarHome, ".pi", "agent", "AGENTS.md"),
    );

    // P1 ③: servers/ 同时存在 a-backup.json 与 zeta.json 声明同一 id "zeta" 时严格 fail-closed 保护两文件
    const dataDir = path.join(sandbox, "user-data");
    const serversDir = path.join(sandbox, "servers");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(serversDir, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const service = new CoreMcpLibraryService({
      database,
      masterKeyStore: createInMemoryMasterKeyStore(),
    });
    const zeta = service.createServer({
      name: "zeta",
      displayName: "Zeta",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@mcp/zeta"],
      enabled: true,
    });
    service.apply({
      target: "pi-desktop",
      scope: "global",
      path: serversDir,
      serverIds: [zeta.id],
      force: true,
    });
    const zetaPath = path.join(serversDir, "zeta.json");
    const backupPath = path.join(serversDir, "a-backup.json");
    const backupOriginal = `${JSON.stringify(
      {
        id: "zeta",
        label: "User Backup Zeta",
        transport: "stdio",
        command: "node",
        args: ["backup.js"],
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(backupPath, backupOriginal, "utf8");
    const zetaOriginal = fs.readFileSync(zetaPath, "utf8");

    expect(() =>
      service.apply({
        target: "pi-desktop",
        scope: "global",
        path: serversDir,
        serverIds: [zeta.id],
        force: true,
      }),
    ).toThrow(/a-backup\.json.*zeta\.json|多个声明同一服务 ID/);
    expect(fs.readFileSync(backupPath, "utf8")).toBe(backupOriginal);
    expect(fs.readFileSync(zetaPath, "utf8")).toBe(zetaOriginal);

    expect(service.checkServerTargetSync(zeta.id)[0]?.status).toBe(
      "parse-error",
    );
    expect(() =>
      service.removeFromTarget({
        target: "pi-desktop",
        scope: "global",
        path: serversDir,
        serverIds: [zeta.id],
      }),
    ).toThrow(/a-backup\.json.*zeta\.json|多个声明同一服务 ID/);
    expect(fs.readFileSync(backupPath, "utf8")).toBe(backupOriginal);
    expect(fs.readFileSync(zetaPath, "utf8")).toBe(zetaOriginal);

    const pausedConflict = service.setServerPaused(zeta.id, true);
    expect(pausedConflict.affectedTargets[0]?.action).toBe("failed");
    expect(fs.readFileSync(backupPath, "utf8")).toBe(backupOriginal);
    expect(fs.readFileSync(zetaPath, "utf8")).toBe(zetaOriginal);
    service.setServerPaused(zeta.id, false);
    fs.rmSync(backupPath, { force: true });

    // P1 ④: 含尾逗号的严格坏 JSON 必须 fail-closed 拒写且原文件字节零改动
    const trailingPath = path.join(serversDir, "trailing.json");
    const trailingBytes =
      '{\n  "id": "trailing",\n  "label": "Trailing",\n  "transport": "stdio",\n  "command": "npx",\n}\n';
    fs.writeFileSync(trailingPath, trailingBytes, "utf8");
    expect(() =>
      service.apply({
        target: "pi-desktop",
        scope: "global",
        path: serversDir,
        serverIds: [zeta.id],
        force: true,
      }),
    ).toThrow(/JSON 语法损坏/);
    expect(fs.readFileSync(trailingPath, "utf8")).toBe(trailingBytes);
  });
});
