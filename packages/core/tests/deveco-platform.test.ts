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
  buildCliManagedAgentInventory,
  configureRuntimePaths,
  CoreMcpLibraryService,
  coreRulesWorkspaceService,
  getDatabasePath,
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  isPlatformRootConfigured,
  redactDevecoMcpJsonContent,
  resetRuntimePaths,
  resolveDevecoConfigDir,
  resolveDevecoConfigDirWithGuard,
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

describe("Wave 5 DevEco Code independent built-in platform", () => {
  it("resolves $DEVECO_CONFIG_DIR > $XDG_CONFIG_HOME/deveco > ~/.config/deveco with strict $&/tilde/win32-drive/NUL/file/symlink guards", async () => {
    const deveco = getPlatformById("deveco");
    expect(deveco).toBeDefined();

    const sandbox = createTempDir("deveco-root-");
    const fakeHome = path.join(sandbox, "home");
    const explicitDir = path.join(sandbox, "explicit-deveco");
    const xdgDir = path.join(sandbox, "xdg-config");
    const regularFile = path.join(sandbox, "not-a-dir");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(explicitDir, { recursive: true });
    fs.mkdirSync(xdgDir, { recursive: true });
    fs.writeFileSync(regularFile, "plain-file\n", "utf8");

    // 1. 默认目录：macOS/Linux ~/.config/deveco，Windows %USERPROFILE%\.config\deveco
    expect(getDefaultPlatformRootDir(deveco!, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".config", "deveco"),
    );
    expect(getDefaultPlatformRootDir(deveco!, "linux", {}, fakeHome)).toBe(
      path.join(fakeHome, ".config", "deveco"),
    );
    expect(
      getDefaultPlatformRootDir(deveco!, "win32", {}, "C:\\Users\\demo"),
    ).toBe("C:\\Users\\demo\\.config\\deveco");

    // 2. 优先级：$DEVECO_CONFIG_DIR > $XDG_CONFIG_HOME/deveco > 默认目录
    expect(
      getDefaultPlatformRootDir(
        deveco!,
        "darwin",
        { DEVECO_CONFIG_DIR: explicitDir, XDG_CONFIG_HOME: xdgDir },
        fakeHome,
      ),
    ).toBe(explicitDir);
    expect(
      getDefaultPlatformRootDir(
        deveco!,
        "darwin",
        { XDG_CONFIG_HOME: xdgDir },
        fakeHome,
      ),
    ).toBe(path.join(xdgDir, "deveco"));

    // 3. $DEVECO_CONFIG_DIR 非法时（相对路径/POSIX ~\/普通文件/NUL）必须回退到合法 $XDG_CONFIG_HOME/deveco
    for (const invalidExplicit of [
      "relative/deveco",
      "~\\relative-deveco",
      regularFile,
      `${explicitDir}\0bad`,
    ]) {
      expect(
        resolveDevecoConfigDir({
          targetPlatform: "darwin",
          environment: {
            DEVECO_CONFIG_DIR: invalidExplicit,
            XDG_CONFIG_HOME: xdgDir,
          },
          homeDir: fakeHome,
        }),
      ).toBe(path.join(xdgDir, "deveco"));
    }

    // 4. 两者均非法时回退默认 ~/.config/deveco，且 isPlatformRootConfigured 为 false
    expect(
      isPlatformRootConfigured(
        deveco!,
        path.join(fakeHome, ".config", "deveco"),
        {
          environment: {
            DEVECO_CONFIG_DIR: "~\\relative-deveco",
            XDG_CONFIG_HOME: regularFile,
          },
          homeDir: fakeHome,
          targetPlatform: "darwin",
        },
      ),
    ).toBe(false);

    // 5. 函数回调 replace 保护字面量 $& / $1，不发生 JS 替换转义
    expect(
      resolveDevecoConfigDirWithGuard({
        targetPlatform: "darwin",
        environment: { DEVECO_CONFIG_DIR: "~/deveco-home" },
        homeDir: "/tmp/user$&-$1",
        isNonDirectoryPath: () => false,
      }),
    ).toBe("/tmp/user$&-$1/deveco-home");
    expect(
      resolveDevecoConfigDirWithGuard({
        targetPlatform: "win32",
        environment: {
          XDG_CONFIG_HOME: "%LOCALAPPDATA%\\xdg",
          LOCALAPPDATA: "C:\\Users\\a$&b\\AppData\\Local",
        },
        homeDir: "C:\\Users\\a$&b",
        isNonDirectoryPath: () => false,
      }),
    ).toBe("C:\\Users\\a$&b\\AppData\\Local\\xdg\\deveco");

    // 6. Windows 拒绝无盘符驱动器相对路径（\currentdrive、/unix-style、C:no-slash），允许盘符与 UNC 路径
    for (const driveRelative of [
      "\\currentdrive",
      "/unix-style",
      "C:no-slash",
    ]) {
      expect(
        getDefaultPlatformRootDir(
          deveco!,
          "win32",
          { DEVECO_CONFIG_DIR: driveRelative },
          "C:\\Users\\demo",
        ),
      ).toBe("C:\\Users\\demo\\.config\\deveco");
      expect(
        isPlatformRootConfigured(deveco!, "C:\\Users\\demo\\.config\\deveco", {
          environment: { DEVECO_CONFIG_DIR: driveRelative },
          homeDir: "C:\\Users\\demo",
          targetPlatform: "win32",
        }),
      ).toBe(false);
    }
    expect(
      resolveDevecoConfigDirWithGuard({
        targetPlatform: "win32",
        environment: { DEVECO_CONFIG_DIR: "\\\\fileserver\\share\\deveco" },
        homeDir: "C:\\Users\\demo",
        isNonDirectoryPath: () => false,
      }),
    ).toBe("\\\\fileserver\\share\\deveco");

    // 7. 软链 $DEVECO_CONFIG_DIR 拒绝并回退至合法 $XDG_CONFIG_HOME/deveco
    if (process.platform !== "win32") {
      const symlinkDir = path.join(sandbox, "symlink-deveco");
      fs.symlinkSync(explicitDir, symlinkDir);
      expect(
        resolveDevecoConfigDir({
          targetPlatform: process.platform,
          environment: {
            DEVECO_CONFIG_DIR: symlinkDir,
            XDG_CONFIG_HOME: xdgDir,
          },
          homeDir: fakeHome,
        }),
      ).toBe(path.join(xdgDir, "deveco"));
    }

    // 8. MCP 预设、全局规则路径与 CLI 盘点共享单一真相来源
    const presets = getMcpTargetPresets(fakeHome, "darwin", {
      DEVECO_CONFIG_DIR: explicitDir,
    });
    const devecoPreset = presets.find((item) => item.id === "deveco");
    expect(devecoPreset).toMatchObject({
      id: "deveco",
      target: "deveco",
      platformId: "deveco",
      path: path.join(explicitDir, "deveco.json"),
    });
    expect(RULE_PLATFORM_ORDER).toContain("deveco");
    expect(KNOWN_RULE_FILE_TEMPLATES["deveco-global"]).toMatchObject({
      id: "deveco-global",
      platformId: "deveco",
      name: "AGENTS.md",
      group: "assistant",
    });
    expect(
      getDefaultPlatformGlobalRulePath(
        deveco!,
        "darwin",
        { DEVECO_CONFIG_DIR: explicitDir },
        fakeHome,
      ),
    ).toBe(path.join(explicitDir, "AGENTS.md"));

    const inventory = await buildCliManagedAgentInventory(
      [deveco!],
      {
        customAgents: [],
        disabledPlatformIds: [],
        builtinAgentOverrides: {},
        agentIdentityPreferences: undefined,
      },
      {
        platform: "darwin",
        environment: { HOME: fakeHome, DEVECO_CONFIG_DIR: explicitDir },
        pathExists: async () => true,
      },
    );
    expect(inventory[0].paths).toMatchObject({
      root: explicitDir,
      skills: path.join(explicitDir, "skills"),
      mcp: path.join(explicitDir, "deveco.json"),
      rules: path.join(explicitDir, "AGENTS.md"),
    });
  });

  it("supports OpenCode-compatible deveco.json MCP (local/remote), lossless sibling/BOM/extra preservation, and two rounds of encrypted pause/resume with zero plaintext leakage", () => {
    const sandbox = createTempDir("deveco-mcp-pause-");
    const dataDir = path.join(sandbox, "user-data");
    const devecoRoot = path.join(sandbox, ".config", "deveco");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(devecoRoot, { recursive: true });

    const devecoPath = path.join(devecoRoot, "deveco.json");
    const extraSecret = "sk-deveco-extra-oauth-secret-999";
    const envSecret = "sk-deveco-env-secret-111";
    const headerSecret = "Bearer sk-deveco-header-secret-222";
    const argSecret = "sk-deveco-arg-secret-333";

    const initialConfig = `\uFEFF${JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: "huawei/ark-coder",
        small_model: "huawei/ark-mini",
        provider: {
          huawei: {
            options: {
              apiKey: "sk-provider-top-secret-444",
            },
          },
        },
        mcp: {
          user_unmanaged: {
            type: "local",
            command: ["python3", "custom_tool.py"],
            enabled: true,
          },
          deveco_local: {
            type: "local",
            command: ["old-cmd"],
            timeout: 45000,
            oauth: {
              clientId: "deveco-client-id",
              clientSecret: extraSecret,
            },
            customTag: "keep-across-pause",
          },
        },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(devecoPath, initialConfig, "utf8");

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    let database = initDatabase(dbPath);
    const masterKeyStore = createInMemoryMasterKeyStore();
    let service = new CoreMcpLibraryService({
      database,
      masterKeyStore,
    });

    const localServer = service.createServer({
      name: "deveco_local",
      displayName: "DevEco Local",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@ohos/mcp-tools"],
      env: {
        DEVECO_API_KEY: envSecret,
        KEEP_REF: "${EXISTING_REF}",
      },
      enabled: true,
    });
    const httpServer = service.createServer({
      name: "deveco_http",
      displayName: "DevEco HTTP",
      transport: "streamable-http",
      url: "https://mcp.deveco.example/v1",
      headers: {
        Authorization: headerSecret,
        "X-Trace": "${TRACE_ID}",
      },
      enabled: true,
    });
    const sseServer = service.createServer({
      name: "deveco_sse",
      displayName: "DevEco SSE",
      transport: "sse",
      url: "https://mcp.deveco.example/sse",
      enabled: true,
    });

    // 预览与脱敏器零明文泄露，同时保留纯环境变量引用
    const preview = service.preview("deveco", [
      localServer.id,
      httpServer.id,
      sseServer.id,
    ]);
    expect(preview).not.toContain(envSecret);
    expect(preview).not.toContain(headerSecret);
    expect(preview).toContain("${EXISTING_REF}");
    expect(preview).toContain("${TRACE_ID}");

    const redactedDirect = redactDevecoMcpJsonContent(
      JSON.stringify({
        mcp: {
          arg_probe: {
            type: "local",
            command: ["npx", "-y", "@ohos/mcp-tools", `--token=${argSecret}`],
            url: "https://mcp.deveco.example/v1?api_key=url-secret-555",
          },
        },
      }),
    );
    expect(redactedDirect).not.toContain(argSecret);
    expect(redactedDirect).not.toContain("url-secret-555");

    // Apply 三传输并保留 UTF-8 BOM、顶层旁项、非托管服务与条目扩展字段
    const applyResult = service.apply({
      target: "deveco",
      scope: "global",
      path: devecoPath,
      serverIds: [localServer.id, httpServer.id, sseServer.id],
      force: true,
    });
    expect(applyResult.content).not.toContain(envSecret);
    expect(applyResult.content).not.toContain(headerSecret);
    expect(applyResult.content).not.toContain(extraSecret);
    expect(applyResult.content).not.toContain("sk-provider-top-secret-444");

    const diskAfterApply = fs.readFileSync(devecoPath, "utf8");
    expect(diskAfterApply.startsWith("\uFEFF")).toBe(true);
    const parsedDisk = JSON.parse(diskAfterApply.slice(1)) as Record<
      string,
      unknown
    >;
    expect(parsedDisk.model).toBe("huawei/ark-coder");
    expect(parsedDisk.small_model).toBe("huawei/ark-mini");
    const mcpMap = parsedDisk.mcp as Record<string, Record<string, unknown>>;
    expect(mcpMap.user_unmanaged).toBeDefined();
    expect(mcpMap.deveco_local).toMatchObject({
      type: "local",
      command: ["npx", "-y", "@ohos/mcp-tools"],
      environment: {
        DEVECO_API_KEY: envSecret,
        KEEP_REF: "${EXISTING_REF}",
      },
      enabled: true,
      timeout: 45000,
      oauth: {
        clientId: "deveco-client-id",
        clientSecret: extraSecret,
      },
      customTag: "keep-across-pause",
    });
    expect(mcpMap.deveco_http).toMatchObject({
      type: "remote",
      url: "https://mcp.deveco.example/v1",
      headers: {
        Authorization: headerSecret,
        "X-Trace": "${TRACE_ID}",
      },
      enabled: true,
    });
    expect(mcpMap.deveco_sse).toMatchObject({
      type: "remote",
      url: "https://mcp.deveco.example/sse",
      enabled: true,
    });

    // sync-check 在存在条目扩展字段时仍准确判 synced
    const syncChecks = service.checkServerTargetSync(localServer.id);
    const localSync = syncChecks.find(
      (item) => item.serverName === "deveco_local",
    );
    expect(localSync?.status).toBe("synced");

    // 两轮跨重开 SQLite pause -> resume：扩展字段加密存于 mcp_secrets，SQLite/IPC 零明文，恢复后无损合回
    for (let round = 1; round <= 2; round += 1) {
      const paused = service.setServerPaused(localServer.id, true);
      expect(paused.affectedTargets[0]?.action).toBe("withdrawn");

      const afterPauseDisk = fs.readFileSync(devecoPath, "utf8");
      expect(afterPauseDisk.startsWith("\uFEFF")).toBe(true);
      const afterPauseJson = JSON.parse(afterPauseDisk.slice(1)) as {
        mcp: Record<string, unknown>;
        model: string;
      };
      expect(afterPauseJson.mcp.deveco_local).toBeUndefined();
      expect(afterPauseJson.mcp.user_unmanaged).toBeDefined();
      expect(afterPauseJson.model).toBe("huawei/ark-coder");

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
        .prepare("SELECT * FROM mcp_secrets")
        .all();
      expect(secretRows.length).toBeGreaterThan(0);

      closeDatabase();
      database = initDatabase(dbPath);
      service = new CoreMcpLibraryService({ database, masterKeyStore });

      const resumed = service.setServerPaused(localServer.id, false);
      expect(resumed.affectedTargets[0]?.action).toBe("restored");

      const afterResumeDisk = fs.readFileSync(devecoPath, "utf8");
      expect(afterResumeDisk.startsWith("\uFEFF")).toBe(true);
      const afterResumeJson = JSON.parse(afterResumeDisk.slice(1)) as {
        mcp: Record<string, Record<string, unknown>>;
      };
      expect(afterResumeJson.mcp.deveco_local).toMatchObject({
        type: "local",
        timeout: 45000,
        oauth: {
          clientId: "deveco-client-id",
          clientSecret: extraSecret,
        },
        customTag: "keep-across-pause",
      });
    }
  });

  it("unifies desktop pasted JSON/JSONC import with CLI file import for DevEco/OpenCode and enforces fail-closed protection", () => {
    const sandbox = createTempDir("deveco-import-guard-");
    const dataDir = path.join(sandbox, "user-data");
    const devecoRoot = path.join(sandbox, ".config", "deveco");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(devecoRoot, { recursive: true });

    const jsoncPayload = `{
      // DevEco Code OpenCode-compatible JSONC config
      "model": "huawei/ark-coder",
      "mcp": {
        "remote_dual": {
          "type": "remote",
          "url": "https://remote.deveco.example/mcp",
          "command": ["stale-npx", "-y", "old-pkg"],
          "headers": {
            "Authorization": "Bearer remote-tok",
          },
          "enabled": true,
        },
        "local_arr": {
          "type": "local",
          "command": ["uvx", "mcp-server-harmony", "--strict"],
          "environment": {
            "OHOS_ENV": "prod",
          },
          "enabled": true,
        },
      },
    }\n`;
    const devecoFile = path.join(devecoRoot, "deveco.jsonc");
    fs.writeFileSync(devecoFile, jsoncPayload, "utf8");

    const fileServers = readMcpImportServers(devecoFile, Date.now(), "deveco");
    const targetServers = readMcpTargetServers(
      devecoFile,
      "deveco",
      Date.now(),
    );

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    let database = initDatabase(dbPath);
    const masterKeyStore = createInMemoryMasterKeyStore();
    let service = new CoreMcpLibraryService({
      database,
      masterKeyStore,
    });

    const pasted = service.createFromSource({
      kind: "config",
      input: jsoncPayload,
    });
    for (const list of [fileServers, targetServers, pasted.imported]) {
      const remoteDual = list.find((item) => item.name === "remote_dual");
      expect(remoteDual).toMatchObject({
        transport: "streamable-http",
        url: "https://remote.deveco.example/mcp",
      });
      expect(remoteDual?.command).toBeUndefined();
      expect(remoteDual?.args).toBeUndefined();

      const localArr = list.find((item) => item.name === "local_arr");
      expect(localArr).toMatchObject({
        transport: "stdio",
        command: "uvx",
        args: ["mcp-server-harmony", "--strict"],
      });
    }

    const sampleServer = pasted.imported[0];

    // 1. 坏 JSON fail-closed 且报错不回显原文件密钥
    const guardPath = path.join(devecoRoot, "deveco.json");
    const brokenSecret = "sk-deveco-broken-json-secret-888";
    const brokenContent = `{"mcp": {"a": {"environment": {"TOKEN": "${brokenSecret}"}`;
    fs.writeFileSync(guardPath, brokenContent, "utf8");
    let caught: unknown;
    try {
      service.apply({
        target: "deveco",
        scope: "global",
        path: guardPath,
        serverIds: [sampleServer.id],
        force: true,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).not.toContain(brokenSecret);
    expect(fs.readFileSync(guardPath, "utf8")).toBe(brokenContent);

    // 1b. 未闭合块注释与注释分隔非法 token（1/*c*/2）必须 fail-closed 拒写并保留原文
    for (const invalidJsonc of [
      '{"mcp": {"keep": {"type": "remote", "url": "https://keep.example/mcp"}}} /* unclosed',
      '{"retry": 1/*c*/2, "mcp": {}}',
    ]) {
      fs.writeFileSync(guardPath, invalidJsonc, "utf8");
      expect(() =>
        service.apply({
          target: "deveco",
          scope: "global",
          path: guardPath,
          serverIds: [sampleServer.id],
          force: true,
        }),
      ).toThrow();
      expect(fs.readFileSync(guardPath, "utf8")).toBe(invalidJsonc);
    }

    // 1c. 旧 remote 条目残留 transport: "sse" 在改为 streamable-http 后必须清除且重导保持 streamable-http
    const transitionPath = path.join(devecoRoot, "deveco-transition.json");
    fs.writeFileSync(
      transitionPath,
      `${JSON.stringify(
        {
          model: "huawei/ark-coder",
          mcp: {
            remote_upgrade: {
              type: "remote",
              transport: "sse",
              url: "https://legacy-sse.deveco.example/sse",
              timeout: 25000,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const httpTransitionServer = service.createServer({
      name: "remote_upgrade",
      displayName: "Remote Upgrade",
      transport: "streamable-http",
      url: "https://upgraded.deveco.example/mcp",
      enabled: true,
    });
    service.apply({
      target: "deveco",
      scope: "global",
      path: transitionPath,
      serverIds: [httpTransitionServer.id],
      force: true,
    });
    const afterTransition = JSON.parse(
      fs.readFileSync(transitionPath, "utf8"),
    ) as {
      model: string;
      mcp: Record<string, Record<string, unknown>>;
    };
    expect(afterTransition.model).toBe("huawei/ark-coder");
    expect(afterTransition.mcp.remote_upgrade).toMatchObject({
      type: "remote",
      url: "https://upgraded.deveco.example/mcp",
      enabled: true,
      timeout: 25000,
    });
    expect(
      Object.prototype.hasOwnProperty.call(
        afterTransition.mcp.remote_upgrade,
        "transport",
      ),
    ).toBe(false);
    const reimportedFromTarget = readMcpTargetServers(
      transitionPath,
      "deveco",
      Date.now(),
    );
    const reimportedFromFile = readMcpImportServers(transitionPath, Date.now());
    for (const list of [reimportedFromTarget, reimportedFromFile]) {
      const upgraded = list.find((item) => item.name === "remote_upgrade");
      expect(upgraded).toMatchObject({
        transport: "streamable-http",
        url: "https://upgraded.deveco.example/mcp",
      });
    }
    const transitionSync = service
      .checkServerTargetSync(httpTransitionServer.id)
      .find((item) => item.path === transitionPath);
    expect(transitionSync?.status).toBe("synced");

    // 2. 非法 UTF-8 fail-closed
    const invalidBytes = Buffer.from([0xff, 0xfe, 0x7b, 0x7d]);
    fs.writeFileSync(guardPath, invalidBytes);
    expect(() =>
      service.apply({
        target: "deveco",
        scope: "global",
        path: guardPath,
        serverIds: [sampleServer.id],
        force: true,
      }),
    ).toThrow();
    expect(fs.readFileSync(guardPath).equals(invalidBytes)).toBe(true);

    // 3. 只读 0444 文件 fail-closed 且保留权限位与原文
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const readonlyBody = '{"mcp": {}}\n';
      fs.writeFileSync(guardPath, readonlyBody, "utf8");
      fs.chmodSync(guardPath, 0o444);
      try {
        expect(() =>
          service.apply({
            target: "deveco",
            scope: "global",
            path: guardPath,
            serverIds: [sampleServer.id],
            force: true,
          }),
        ).toThrow();
        expect(fs.readFileSync(guardPath, "utf8")).toBe(readonlyBody);
        expect(fs.statSync(guardPath).mode & 0o777).toBe(0o444);
      } finally {
        fs.chmodSync(guardPath, 0o644);
      }

      // 4. 软链目标 fail-closed 且不损外部目标文件
      const outsidePath = path.join(sandbox, "outside-deveco.json");
      fs.writeFileSync(outsidePath, '{"keep": true}\n', "utf8");
      fs.unlinkSync(guardPath);
      fs.symlinkSync(outsidePath, guardPath);
      expect(() =>
        service.apply({
          target: "deveco",
          scope: "global",
          path: guardPath,
          serverIds: [sampleServer.id],
          force: true,
        }),
      ).toThrow();
      expect(fs.readFileSync(outsidePath, "utf8")).toBe('{"keep": true}\n');
    }
  });

  it("supports deveco-global (AGENTS.md) Rules with read-only/invalid-UTF-8/symlink guards and isolated <devecoDir>/skills distribution", async () => {
    const sandbox = createTempDir("deveco-rules-skills-");
    const dataDir = path.join(sandbox, "user-data");
    const fakeHome = path.join(sandbox, "home");
    const devecoRoot = path.join(sandbox, "deveco-home");
    const devecoSkillsDir = path.join(devecoRoot, "skills");
    const claudeSkillsDir = path.join(fakeHome, ".claude", "skills");
    const localRepoRoot = path.join(sandbox, "managed-skills");
    const sourceSkillDir = path.join(localRepoRoot, "deveco-helper");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(devecoSkillsDir, { recursive: true });
    fs.mkdirSync(claudeSkillsDir, { recursive: true });
    fs.mkdirSync(sourceSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeSkillsDir, "keep-claude.txt"),
      "claude-untouched\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sourceSkillDir, "SKILL.md"),
      "---\nname: deveco-helper\ndescription: DevEco Skill\n---\n# DevEco\n",
      "utf8",
    );

    const originalHome = process.env.HOME;
    const originalDevecoConfigDir = process.env.DEVECO_CONFIG_DIR;
    process.env.HOME = fakeHome;
    process.env.DEVECO_CONFIG_DIR = devecoRoot;

    try {
      configureRuntimePaths({ userDataPath: dataDir });
      const dbPath = getDatabasePath();
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      initDatabase(dbPath);

      const rulePath = path.join(devecoRoot, "AGENTS.md");
      fs.writeFileSync(rulePath, "# Initial DevEco Rules\n", "utf8");

      const descriptors = await coreRulesWorkspaceService.scanRuleDescriptors();
      const devecoDesc = descriptors.find((item) => item.id === "deveco-global");
      expect(devecoDesc).toMatchObject({
        id: "deveco-global",
        platformId: "deveco",
        name: "AGENTS.md",
        path: rulePath,
        exists: true,
        syncStatus: "synced",
      });

      const saved = await coreRulesWorkspaceService.saveRuleContent(
        "deveco-global",
        "# Updated DevEco Rules\n",
      );
      expect(saved.syncStatus).toBe("synced");
      expect(fs.readFileSync(rulePath, "utf8")).toBe("# Updated DevEco Rules\n");

      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        fs.chmodSync(rulePath, 0o444);
        try {
          const readonlyResult = await coreRulesWorkspaceService.saveRuleContent(
            "deveco-global",
            "# Blocked\n",
          );
          expect(readonlyResult.syncStatus).toBe("sync-error");
          expect(fs.readFileSync(rulePath, "utf8")).toBe(
            "# Updated DevEco Rules\n",
          );
        } finally {
          fs.chmodSync(rulePath, 0o644);
        }
      }

      fs.writeFileSync(rulePath, Buffer.from([0xff, 0xfe, 0x00, 0x80]));
      const invalidRead =
        await coreRulesWorkspaceService.readRuleContent("deveco-global");
      expect(invalidRead.syncStatus).toBe("sync-error");
      expect(invalidRead.targetContent).toBeUndefined();

      if (process.platform !== "win32") {
        const outsideFile = path.join(sandbox, "outside-deveco-rule.md");
        fs.writeFileSync(outsideFile, "OUTSIDE\n", "utf8");
        fs.unlinkSync(rulePath);
        fs.symlinkSync(outsideFile, rulePath);
        await expect(
          coreRulesWorkspaceService.deployRuleContent("deveco-global"),
        ).rejects.toThrow();
        expect(fs.readFileSync(outsideFile, "utf8")).toBe("OUTSIDE\n");
        fs.unlinkSync(rulePath);
      }

      const deveco = getPlatformById("deveco")!;
      const skillService = createSkillPlatformService({
        getSupportedPlatforms: () => [deveco],
        getPlatformRootDir: () => devecoRoot,
        getPlatformSkillsDir: () => devecoSkillsDir,
        saveContentToLocalRepo: async () => sourceSkillDir,
        getSkillsDirAccessor: () => localRepoRoot,
        initSkillsDir: async () => undefined,
      });

      await skillService.installSkillMd(
        "deveco-helper",
        "---\nname: deveco-helper\ndescription: DevEco Skill\n---\n# DevEco\n",
        "deveco",
      );
      expect(
        fs.existsSync(path.join(devecoSkillsDir, "deveco-helper", "SKILL.md")),
      ).toBe(true);

      await skillService.uninstallSkillMd("deveco-helper", "deveco");
      expect(fs.existsSync(path.join(devecoSkillsDir, "deveco-helper"))).toBe(
        false,
      );
      expect(
        fs.readFileSync(path.join(claudeSkillsDir, "keep-claude.txt"), "utf8"),
      ).toBe("claude-untouched\n");
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
      if (originalDevecoConfigDir === undefined) {
        delete process.env.DEVECO_CONFIG_DIR;
      } else {
        process.env.DEVECO_CONFIG_DIR = originalDevecoConfigDir;
      }
    }
  });
});
