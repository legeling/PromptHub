import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it } from "vitest";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  RULE_PLATFORM_ORDER,
} from "@prompthub/shared/constants/rules";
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
import {
  buildGooseMcpPreview,
  listMcpServerNamesInGooseYaml,
  redactGooseMcpYamlContent,
} from "../src/mcp-goose-yaml";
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

describe("Wave 4 Block Goose independent built-in platform", () => {
  it("resolves cross-platform roots (Linux XDG_CONFIG_HOME with symlink fallback, macOS fixed ~/.config/goose, win32 Block\\goose\\config) and registers MCP preset & goose-global rule", () => {
    const sandbox = createTempDir("goose-roots-");
    const fakeHome = path.join(sandbox, "home");
    const xdgDir = path.join(sandbox, "xdg-config");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(xdgDir, { recursive: true });

    const goose = getPlatformById("goose");
    expect(goose).toBeDefined();

    expect(
      getDefaultPlatformRootDir(
        goose!,
        "darwin",
        { XDG_CONFIG_HOME: xdgDir },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".config", "goose"));

    expect(
      getDefaultPlatformRootDir(
        goose!,
        "win32",
        { APPDATA: "C:\\Users\\demo\\AppData\\Roaming", XDG_CONFIG_HOME: xdgDir },
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\AppData\\Roaming\\Block\\goose\\config");

    expect(
      getDefaultPlatformRootDir(goose!, "linux", {}, fakeHome),
    ).toBe(path.join(fakeHome, ".config", "goose"));

    expect(
      getDefaultPlatformRootDir(
        goose!,
        "linux",
        { XDG_CONFIG_HOME: xdgDir },
        fakeHome,
      ),
    ).toBe(path.join(xdgDir, "goose"));

    if (process.platform !== "win32") {
      const linkedXdg = path.join(sandbox, "linked-xdg");
      fs.symlinkSync(xdgDir, linkedXdg);
      expect(
        getDefaultPlatformRootDir(
          goose!,
          "linux",
          { XDG_CONFIG_HOME: linkedXdg },
          fakeHome,
        ),
      ).toBe(path.join(fakeHome, ".config", "goose"));
    }

    const presets = getMcpTargetPresets(fakeHome, "darwin", {});
    const goosePreset = presets.find((item) => item.id === "goose");
    expect(goosePreset).toEqual({
      id: "goose",
      target: "goose",
      scope: "global",
      label: "Goose",
      path: path.join(fakeHome, ".config", "goose", "config.yaml"),
      platformId: "goose",
    });

    const overriddenPresets = getMcpTargetPresets(fakeHome, "darwin", {}, {
      goose: { rootPath: path.join(sandbox, "override-goose") },
    });
    expect(
      overriddenPresets.find((item) => item.id === "goose")?.path,
    ).toBe(path.join(sandbox, "override-goose", "config.yaml"));

    expect(RULE_PLATFORM_ORDER).toContain("goose");
    expect(KNOWN_RULE_FILE_TEMPLATES["goose-global"]).toMatchObject({
      id: "goose-global",
      platformId: "goose",
      platformName: "Goose",
      name: ".goosehints",
    });
  });

  it("supports lossless YAML extensions CRUD, preserves builtin extensions & comments, encrypts pause extras, redacts sibling secrets, and enforces all safety guards", () => {
    const sandbox = createTempDir("goose-mcp-");
    const dataDir = path.join(sandbox, "data");
    const gooseRoot = path.join(sandbox, "goose-home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(gooseRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const masterKeyStore = createInMemoryMasterKeyStore();
    let database = initDatabase(dbPath);
    let service = new CoreMcpLibraryService({ database, masterKeyStore });

    const configPath = path.join(gooseRoot, "config.yaml");
    const initialYaml = [
      "# Goose user top comment",
      "GOOSE_PROVIDER: anthropic",
      "GOOSE_MODEL: claude-sonnet-4",
      "providers:",
      "  custom_llm:",
      "    api_key: sk-goose-provider-secret-001",
      '    mixed_api_key: "${PREFIX}_goose_secret_002"',
      '    pure_api_key: "${SAFE_GOOSE_REF}"',
      "    access_token: 987654321",
      "    numeric_secret: 123456",
      "    flag_secret: true",
      "    port: 8080",
      "    model: gpt-5",
      "extensions:",
      "  # Keep builtin developer extension untouched",
      "  developer:",
      "    enabled: true",
      "    name: developer",
      "    type: builtin",
      "    display_name: Developer",
      "    timeout: 300",
      "  memory:",
      "    enabled: true",
      "    name: memory",
      "    type: builtin",
      "  existing_mcp:",
      "    enabled: true",
      "    name: existing_mcp",
      "    type: stdio",
      "    cmd: uvx",
      "    args:",
      "      - mcp-server-fetch",
      "    envs:",
      "      NUMERIC_ENV_PIN: 555666",
      "      BOOL_ENV_SECRET: true",
      "    env_keys:",
      "      - USER_MANUAL_ENV_KEY",
      "    timeout: 600",
      '    description: "User custom note"',
      "    oauth:",
      "      client_id: goose-client-id",
      "      client_secret: GOOSE_PAUSE_SECRET_SENTINEL_777",
      "  user_only_envkeys_mcp:",
      "    enabled: true",
      "    name: user_only_envkeys_mcp",
      "    type: stdio",
      "    cmd: node",
      "    args:",
      "      - server.js",
      "    env_keys:",
      "      - ONLY_USER_KEY_A",
      "      - ONLY_USER_KEY_B",
      "    timeout: 450",
      "  legacy_sse_import:",
      "    enabled: true",
      "    name: legacy_sse_import",
      "    type: sse",
      "    uri: https://legacy-sse.example.test/events",
      "    headers:",
      "      X-Numeric-Pin: 444333",
      "",
    ].join("\n");
    fs.writeFileSync(configPath, initialYaml, { encoding: "utf8", mode: 0o644 });
    if (process.platform !== "win32") {
      fs.chmodSync(configPath, 0o644);
    }

    // 1. 仅识别 MCP 扩展，自动跳过 developer / memory 等 builtin 扩展（导入兼容旧式 sse）
    expect(listMcpServerNamesInGooseYaml(initialYaml).sort()).toEqual([
      "existing_mcp",
      "legacy_sse_import",
      "user_only_envkeys_mcp",
    ]);

    // 1b. YAML 未加引号数字/布尔敏感值脱敏（providers 旁项 + envs + headers），同时保留普通 port / timeout 与纯引用
    const redactedInitial = redactGooseMcpYamlContent(initialYaml);
    expect(redactedInitial).not.toContain("987654321");
    expect(redactedInitial).not.toContain("123456");
    expect(redactedInitial).not.toContain("flag_secret: true");
    expect(redactedInitial).not.toContain("555666");
    expect(redactedInitial).not.toContain("BOOL_ENV_SECRET: true");
    expect(redactedInitial).not.toContain("444333");
    expect(redactedInitial).toContain("port: 8080");
    expect(redactedInitial).toContain("timeout: 600");
    expect(redactedInitial).toContain("${SAFE_GOOSE_REF}");

    // 2. 通用 .yaml 文件导入与定向导入均跳过 builtin 扩展，且兼容读取旧式 sse 条目
    const autoImported = readMcpImportServers(configPath, Date.now());
    expect(autoImported.map((item) => item.name).sort()).toEqual([
      "existing_mcp",
      "legacy_sse_import",
      "user_only_envkeys_mcp",
    ]);
    expect(
      autoImported.find((item) => item.name === "legacy_sse_import")?.transport,
    ).toBe("sse");

    const stdioServer = service.createServer({
      name: "existing_mcp",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/goose-mcp"],
      env: {
        PLAIN_SECRET: "goose-stdio-secret-003",
        MIXED_SECRET: "${PREFIX}_stdio_mixed_004",
      },
      envRefs: {
        PASS_KEY: "${PASS_KEY}",
        MIXED_REF_DIRECT: "${PREFIX}_direct_ref_secret_006",
      },
      enabled: true,
    });
    const userOnlyEnvKeysServer = service.createServer({
      name: "user_only_envkeys_mcp",
      transport: "stdio",
      command: "node",
      args: ["server.js"],
      enabled: true,
    });
    const httpServer = service.createServer({
      name: "goose-remote",
      transport: "streamable-http",
      url: "https://mcp.example.test/goose",
      headers: {
        Authorization: "Bearer goose-http-secret-005",
        "X-Mixed-Auth": "Bearer ${TOKEN}:raw_header_secret_007",
      },
      headerRefs: {
        "X-Api-Key": "${REMOTE_API_KEY}",
        "X-Mixed-Ref": "Bearer ${ALT_TOKEN}:raw_ref_header_008",
      },
      enabled: true,
    });
    const sseServer = service.createServer({
      name: "goose-sse",
      transport: "sse",
      url: "https://sse.example.test/events",
      enabled: true,
    });

    // 2b. P1 ②：混拼凭据（无论传入 env/headers 还是 envRefs/headerRefs）必须拆密进 mcp_secrets，mcp_servers 表零明文
    const serverRows = database
      .prepare("SELECT config_json, source_json, notes FROM mcp_servers")
      .all() as Array<{
      config_json: string;
      source_json: string;
      notes: string | null;
    }>;
    const allStoredServerJson = serverRows
      .map((row) => `${row.config_json}\n${row.source_json}\n${row.notes ?? ""}`)
      .join("\n");
    expect(allStoredServerJson).not.toContain("_stdio_mixed_004");
    expect(allStoredServerJson).not.toContain("_direct_ref_secret_006");
    expect(allStoredServerJson).not.toContain("raw_header_secret_007");
    expect(allStoredServerJson).not.toContain("raw_ref_header_008");
    expect(allStoredServerJson).toContain("${PASS_KEY}");
    expect(allStoredServerJson).toContain("${REMOTE_API_KEY}");
    const decryptedStdio = service
      .read()
      .servers.find((item) => item.id === stdioServer.id);
    expect(decryptedStdio?.env?.MIXED_SECRET).toBe("${PREFIX}_stdio_mixed_004");
    expect(decryptedStdio?.env?.MIXED_REF_DIRECT).toBe(
      "${PREFIX}_direct_ref_secret_006",
    );
    const decryptedHttp = service
      .read()
      .servers.find((item) => item.id === httpServer.id);
    expect(decryptedHttp?.headers?.["X-Mixed-Auth"]).toBe(
      "Bearer ${TOKEN}:raw_header_secret_007",
    );
    expect(decryptedHttp?.headers?.["X-Mixed-Ref"]).toBe(
      "Bearer ${ALT_TOKEN}:raw_ref_header_008",
    );

    // 3. 预览严格对齐 Goose schema 且脱敏明文与混拼字面量；旧式 sse 直接拒绝
    const preview = buildGooseMcpPreview([stdioServer, httpServer]);
    expect(preview).toContain("extensions:");
    expect(preview).toContain("type: stdio");
    expect(preview).toContain("cmd: npx");
    expect(preview).toContain("type: streamable_http");
    expect(preview).toContain("uri: https://mcp.example.test/goose");
    expect(preview).toContain("REMOTE_API_KEY");
    expect(preview).not.toContain("goose-stdio-secret-003");
    expect(preview).not.toContain("_stdio_mixed_004");
    expect(preview).not.toContain("_direct_ref_secret_006");
    expect(preview).not.toContain("goose-http-secret-005");
    expect(preview).not.toContain("raw_header_secret_007");
    expect(preview).not.toContain("raw_ref_header_008");

    // 3b. P1 ④：对齐上游 Block Goose v1.35.0，预览与应用均明确拒绝旧式 sse 传输，原文件逐字节不变
    expect(() => buildGooseMcpPreview([sseServer])).toThrow(/不支持 sse/);
    const snapshotBeforeSse = fs.readFileSync(configPath);
    expect(() =>
      service.apply({
        target: "goose",
        scope: "global",
        path: configPath,
        serverIds: [sseServer.id],
        force: true,
      }),
    ).toThrow(/不支持 sse/);
    expect(fs.readFileSync(configPath).equals(snapshotBeforeSse)).toBe(true);

    // 4. 禁止覆盖内置非 MCP 扩展（如 developer）
    const conflictingBuiltin = service.createServer({
      name: "developer",
      transport: "stdio",
      command: "node",
      enabled: true,
    });
    expect(() =>
      service.apply({
        target: "goose",
        scope: "global",
        path: configPath,
        serverIds: [conflictingBuiltin.id],
        force: true,
      }),
    ).toThrow(/内置扩展/);

    // 5. apply 回执脱敏旁项 providers.api_key / mixed_key / 数字布尔密钥 / oauth.client_secret，同时保留纯引用与磁盘原值
    const applyReceipt = service.apply({
      target: "goose",
      scope: "global",
      path: configPath,
      serverIds: [stdioServer.id, userOnlyEnvKeysServer.id, httpServer.id],
      force: true,
    });
    expect(applyReceipt.content).not.toContain("sk-goose-provider-secret-001");
    expect(applyReceipt.content).not.toContain("_goose_secret_002");
    expect(applyReceipt.content).not.toContain("987654321");
    expect(applyReceipt.content).not.toContain("123456");
    expect(applyReceipt.content).not.toContain("flag_secret: true");
    expect(applyReceipt.content).not.toContain("444333");
    expect(applyReceipt.content).not.toContain("goose-stdio-secret-003");
    expect(applyReceipt.content).not.toContain("_stdio_mixed_004");
    expect(applyReceipt.content).not.toContain("goose-http-secret-005");
    expect(applyReceipt.content).not.toContain("GOOSE_PAUSE_SECRET_SENTINEL_777");
    expect(applyReceipt.content).toContain("${SAFE_GOOSE_REF}");

    const diskAfterApply = fs.readFileSync(configPath, "utf8");
    expect(diskAfterApply).toContain("# Goose user top comment");
    expect(diskAfterApply).toContain("# Keep builtin developer extension untouched");
    expect(diskAfterApply).toContain("GOOSE_PROVIDER: anthropic");
    expect(diskAfterApply).toContain("GOOSE_MODEL: claude-sonnet-4");
    expect(diskAfterApply).toContain("sk-goose-provider-secret-001");

    const parsedAfterApply = parseYaml(diskAfterApply) as {
      extensions: Record<string, Record<string, unknown>>;
    };
    // builtin 扩展完好无损
    expect(parsedAfterApply.extensions.developer).toMatchObject({
      enabled: true,
      type: "builtin",
      display_name: "Developer",
    });
    expect(parsedAfterApply.extensions.memory).toMatchObject({
      enabled: true,
      type: "builtin",
    });
    // 既有 MCP 条目上的用户字段（用户 env_keys、timeout: 600、description、oauth）无损保留并与托管 env_keys 合并
    expect(parsedAfterApply.extensions.existing_mcp).toMatchObject({
      enabled: true,
      name: "existing_mcp",
      type: "stdio",
      cmd: "npx",
      args: ["-y", "@acme/goose-mcp"],
      env_keys: ["USER_MANUAL_ENV_KEY", "PASS_KEY"],
      timeout: 600,
      description: "User custom note",
      oauth: {
        client_id: "goose-client-id",
        client_secret: "GOOSE_PAUSE_SECRET_SENTINEL_777",
      },
    });
    expect(parsedAfterApply.extensions.user_only_envkeys_mcp).toMatchObject({
      enabled: true,
      name: "user_only_envkeys_mcp",
      type: "stdio",
      cmd: "node",
      args: ["server.js"],
      env_keys: ["ONLY_USER_KEY_A", "ONLY_USER_KEY_B"],
      timeout: 450,
    });
    expect(parsedAfterApply.extensions["goose-remote"]).toMatchObject({
      type: "streamable_http",
      uri: "https://mcp.example.test/goose",
      env_keys: ["ALT_TOKEN", "REMOTE_API_KEY", "TOKEN"],
      timeout: 300,
    });

    // 5b. P1 ③：apply 后立即执行 sync-check，带已有用户 env_keys 的条目必须全部为 synced（绝不误报 external-modified）
    for (const serverId of [
      stdioServer.id,
      userOnlyEnvKeysServer.id,
      httpServer.id,
    ]) {
      const checks = service.checkServerTargetSync(serverId);
      expect(checks).toHaveLength(1);
      expect(checks[0]?.status).toBe("synced");
    }

    // 6. 精确导入回读（含 env_keys -> envRefs 还原，且跳过 builtin）
    const readBack = readMcpTargetServers(configPath, "goose", Date.now());
    expect(readBack.map((entry) => entry.name).sort()).toEqual([
      "existing_mcp",
      "goose-remote",
      "legacy_sse_import",
      "user_only_envkeys_mcp",
    ]);
    const existingReadBack = readBack.find((entry) => entry.name === "existing_mcp");
    expect(existingReadBack?.envRefs).toMatchObject({
      USER_MANUAL_ENV_KEY: "${USER_MANUAL_ENV_KEY}",
      PASS_KEY: "${PASS_KEY}",
    });

    // 7. pause -> 重开 SQLite -> resume -> 第二轮 pause -> resume：
    // 加密保存 oauth.client_secret / timeout / description / 用户 env_keys，SQLite 绑定与脱敏传输零明文泄露
    const paused = service.setServerPaused(stdioServer.id, true);
    expect(paused.affectedTargets[0]?.action).toBe("withdrawn");
    const pausedUserOnly = service.setServerPaused(userOnlyEnvKeysServer.id, true);
    expect(pausedUserOnly.affectedTargets[0]?.action).toBe("withdrawn");
    expect(
      listMcpServerNamesInGooseYaml(fs.readFileSync(configPath, "utf8")).sort(),
    ).toEqual(["goose-remote", "legacy_sse_import"]);
    // 暂停期间 SQLite 绑定与脱敏传输载荷均零明文 client_secret
    const transportDuringPause = JSON.stringify(service.readForTransport());
    expect(transportDuringPause).not.toContain("GOOSE_PAUSE_SECRET_SENTINEL_777");
    const bindingRows = database
      .prepare("SELECT entry_digest_json FROM mcp_binding_servers")
      .all() as Array<{ entry_digest_json: string | null }>;
    for (const row of bindingRows) {
      expect(row.entry_digest_json ?? "").not.toContain(
        "GOOSE_PAUSE_SECRET_SENTINEL_777",
      );
    }

    // 跨 SQLite 重开恢复（第 1 轮）
    closeDatabase();
    database = initDatabase(dbPath);
    service = new CoreMcpLibraryService({ database, masterKeyStore });
    const resumed = service.setServerPaused(stdioServer.id, false);
    expect(resumed.affectedTargets[0]?.action).toBe("restored");
    const resumedUserOnly = service.setServerPaused(
      userOnlyEnvKeysServer.id,
      false,
    );
    expect(resumedUserOnly.affectedTargets[0]?.action).toBe("restored");
    const parsedAfterResume1 = parseYaml(fs.readFileSync(configPath, "utf8")) as {
      extensions: Record<string, Record<string, unknown>>;
    };
    expect(parsedAfterResume1.extensions.existing_mcp).toMatchObject({
      env_keys: ["USER_MANUAL_ENV_KEY", "PASS_KEY"],
      timeout: 600,
      description: "User custom note",
      oauth: {
        client_id: "goose-client-id",
        client_secret: "GOOSE_PAUSE_SECRET_SENTINEL_777",
      },
    });
    expect(parsedAfterResume1.extensions.user_only_envkeys_mcp).toMatchObject({
      env_keys: ["ONLY_USER_KEY_A", "ONLY_USER_KEY_B"],
      timeout: 450,
    });

    // 第 2 轮 pause -> resume，再次验证 env_keys 与其他非传输扩展字段 100% 无损保留且 sync-check 仍为 synced
    expect(
      service.setServerPaused(userOnlyEnvKeysServer.id, true).affectedTargets[0]
        ?.action,
    ).toBe("withdrawn");
    expect(
      service.setServerPaused(userOnlyEnvKeysServer.id, false)
        .affectedTargets[0]?.action,
    ).toBe("restored");
    const parsedAfterResume2 = parseYaml(fs.readFileSync(configPath, "utf8")) as {
      extensions: Record<string, Record<string, unknown>>;
    };
    expect(parsedAfterResume2.extensions.user_only_envkeys_mcp).toMatchObject({
      env_keys: ["ONLY_USER_KEY_A", "ONLY_USER_KEY_B"],
      timeout: 450,
    });
    for (const serverId of [
      stdioServer.id,
      userOnlyEnvKeysServer.id,
      httpServer.id,
    ]) {
      const checks = service.checkServerTargetSync(serverId);
      expect(checks).toHaveLength(1);
      expect(checks[0]?.status).toBe("synced");
    }

    // 恢复后加密凭据已消费清理
    const remainingPausedSecrets = database
      .prepare("SELECT ref FROM mcp_secrets WHERE ref LIKE 'mcp.paused-target-extras.%'")
      .all();
    expect(remainingPausedSecrets).toHaveLength(0);

    // 8. removeFromTarget 仅移除指定 MCP，不误删 builtin developer
    service.removeFromTarget({
      target: "goose",
      scope: "global",
      path: configPath,
      serverIds: [userOnlyEnvKeysServer.id],
    });
    const afterRemoveYaml = fs.readFileSync(configPath, "utf8");
    expect(listMcpServerNamesInGooseYaml(afterRemoveYaml).sort()).toEqual([
      "existing_mcp",
      "goose-remote",
      "legacy_sse_import",
    ]);
    expect(afterRemoveYaml).toContain("display_name: Developer");

    // 9. 坏 YAML fail-closed 拒写（原文件逐字节不变，报错不回显原密钥）
    const brokenYamlPath = path.join(gooseRoot, "broken.yaml");
    const brokenBytes = Buffer.from(
      "providers:\n  api_key: sk-broken-yaml-secret-999\nextensions: [\n",
      "utf8",
    );
    fs.writeFileSync(brokenYamlPath, brokenBytes);
    let brokenErr = "";
    try {
      service.apply({
        target: "goose",
        scope: "global",
        path: brokenYamlPath,
        serverIds: [httpServer.id],
        force: true,
      });
    } catch (error) {
      if (error instanceof Error) {
        brokenErr = error.message;
      }
    }
    expect(brokenErr).toMatch(/YAML|语法损坏/);
    expect(brokenErr).not.toContain("sk-broken-yaml-secret-999");
    expect(fs.readFileSync(brokenYamlPath).equals(brokenBytes)).toBe(true);
    expect(redactGooseMcpYamlContent(brokenBytes.toString("utf8"))).toBe(
      "[MCP content redacted]",
    );

    // 10. 0444 只读拒写、非法 UTF-8 拒写、末级与祖先软链拒写
    if (process.platform !== "win32") {
      const roSnapshot = fs.readFileSync(configPath);
      fs.chmodSync(configPath, 0o444);
      try {
        expect(() =>
          service.apply({
            target: "goose",
            scope: "global",
            path: configPath,
            serverIds: [userOnlyEnvKeysServer.id],
            force: true,
          }),
        ).toThrow(/EACCES|permission/i);
        expect(fs.readFileSync(configPath).equals(roSnapshot)).toBe(true);
      } finally {
        fs.chmodSync(configPath, 0o644);
      }

      const outsideYaml = path.join(sandbox, "outside.yaml");
      fs.writeFileSync(outsideYaml, "GOOSE_PROVIDER: openai\n", "utf8");
      const linkedYaml = path.join(gooseRoot, "linked-config.yaml");
      fs.symlinkSync(outsideYaml, linkedYaml);
      expect(() =>
        service.apply({
          target: "goose",
          scope: "global",
          path: linkedYaml,
          serverIds: [httpServer.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.readFileSync(outsideYaml, "utf8")).toBe(
        "GOOSE_PROVIDER: openai\n",
      );

      const remoteDir = path.join(sandbox, "remote-dir");
      fs.mkdirSync(remoteDir, { recursive: true });
      const linkedAncestor = path.join(sandbox, "linked-ancestor");
      fs.symlinkSync(remoteDir, linkedAncestor);
      expect(() =>
        service.apply({
          target: "goose",
          scope: "global",
          path: path.join(linkedAncestor, "config.yaml"),
          serverIds: [httpServer.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.existsSync(path.join(remoteDir, "config.yaml"))).toBe(false);
    }

    const badUtf8Path = path.join(gooseRoot, "bad-utf8.yaml");
    const badUtf8Bytes = Buffer.from([0x6b, 0x3a, 0x20, 0xff, 0x0a]);
    fs.writeFileSync(badUtf8Path, badUtf8Bytes);
    expect(() =>
      service.apply({
        target: "goose",
        scope: "global",
        path: badUtf8Path,
        serverIds: [httpServer.id],
      }),
    ).toThrow(/UTF-8/);
    expect(fs.readFileSync(badUtf8Path).equals(badUtf8Bytes)).toBe(true);
  });

  it("supports goose-global (.goosehints) Rules with strict UTF-8, symlink protection, cross-directory restore, and isolated <rootDir>/skills distribution", async () => {
    const sandbox = createTempDir("goose-rules-skills-");
    const dataDir = path.join(sandbox, "data");
    const gooseRoot = path.join(sandbox, "goose-home");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(gooseRoot, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = initDatabase(dbPath);
    const repo = new AgentSettingsRepository(db);
    repo.setBuiltinOverride(
      "goose",
      { rootPath: gooseRoot },
      new Set(["goose"]),
    );

    // 首次新建：目录非空（仅 config.yaml）且缺 .goosehints 时返回 goose-global 占位描述符，保存即写入 .goosehints
    fs.writeFileSync(
      path.join(gooseRoot, "config.yaml"),
      "GOOSE_PROVIDER: anthropic\n",
      "utf8",
    );
    const gooseHintsPath = path.join(gooseRoot, ".goosehints");
    const initialScan = await coreRulesWorkspaceService.scanRuleDescriptors();
    const initialRule = initialScan.find((item) => item.id === "goose-global");
    expect(initialRule?.path).toBe(gooseHintsPath);
    expect(initialRule?.syncStatus).toBe("target-missing");

    await coreRulesWorkspaceService.saveRuleContent(
      "goose-global",
      "# Block Goose Global Hints\n",
    );
    expect(fs.readFileSync(gooseHintsPath, "utf8")).toBe(
      "# Block Goose Global Hints\n",
    );

    const detail =
      await coreRulesWorkspaceService.readRuleContent("goose-global");
    expect(detail.content).toBe("# Block Goose Global Hints\n");
    expect(detail.versions.length).toBeGreaterThanOrEqual(1);

    const backupRecords =
      await coreRulesWorkspaceService.exportRuleBackupRecords();
    expect(backupRecords.some((item) => item.id === "goose-global")).toBe(true);

    // 非法 UTF-8 .goosehints fail-closed 拒写，原字节不变
    const badRuleBytes = Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]);
    fs.writeFileSync(gooseHintsPath, badRuleBytes);
    const badSave = await coreRulesWorkspaceService.saveRuleContent(
      "goose-global",
      "# Must Not Overwrite\n",
    );
    expect(badSave.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(gooseHintsPath).equals(badRuleBytes)).toBe(true);
    await expect(
      coreRulesWorkspaceService.deployRuleContent("goose-global"),
    ).rejects.toThrow(/UTF-8/i);

    // 软链 .goosehints 拒写
    if (process.platform !== "win32") {
      const outsideHint = path.join(sandbox, "outside-hints.md");
      fs.writeFileSync(outsideHint, "# Outside\n", "utf8");
      fs.rmSync(gooseHintsPath);
      fs.symlinkSync(outsideHint, gooseHintsPath);
      const symlinkSave = await coreRulesWorkspaceService.saveRuleContent(
        "goose-global",
        "# Blocked Symlink Write\n",
      );
      expect(symlinkSave.syncStatus).toBe("sync-error");
      expect(fs.readFileSync(outsideHint, "utf8")).toBe("# Outside\n");
      fs.rmSync(gooseHintsPath);
    } else {
      fs.rmSync(gooseHintsPath);
    }

    // 跨目录恢复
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
      "goose",
      { rootPath: gooseRoot },
      new Set(["goose"]),
    );
    await coreRulesWorkspaceService.importRuleBackupRecords(backupRecords);
    const restoredDetail =
      await coreRulesWorkspaceService.readRuleContent("goose-global");
    expect(restoredDetail.content).toBe("# Block Goose Global Hints\n");

    // Skills 独立分发与卸载（<rootDir>/skills，不触碰外部 ~/.agents/skills）
    const goose = getPlatformById("goose")!;
    const managedRepoRoot = path.join(sandbox, "managed-skills");
    const skillSource = path.join(managedRepoRoot, "goose-skill");
    fs.mkdirSync(skillSource, { recursive: true });
    const skillMd = "---\nname: goose-skill\ndescription: Goose Skill\n---\n# Hi\n";
    fs.writeFileSync(path.join(skillSource, "SKILL.md"), skillMd, "utf8");

    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [goose],
      getPlatformRootDir: () => gooseRoot,
      getPlatformSkillsDir: (platform) =>
        path.join(gooseRoot, platform.skillsRelativePath),
      saveContentToLocalRepo: async () => skillSource,
      getSkillsDirAccessor: () => managedRepoRoot,
      initSkillsDir: async () => undefined,
    });

    await skillService.installSkillMd(
      "goose-skill",
      skillMd,
      "goose",
      skillSource,
    );
    expect(
      fs.existsSync(path.join(gooseRoot, "skills", "goose-skill", "SKILL.md")),
    ).toBe(true);
    expect(await skillService.getSkillMdInstallStatus("goose-skill")).toEqual({
      goose: true,
    });

    await skillService.uninstallSkillMd("goose-skill", "goose");
    expect(
      fs.existsSync(path.join(gooseRoot, "skills", "goose-skill")),
    ).toBe(false);

    // P1 ⑤：skills/ 父目录或祖先为符号链接时，按名卸载必须拦截，严防越界删掉共享 ~/.agents/skills
    if (process.platform !== "win32") {
      const sharedAgentsSkillsDir = path.join(sandbox, "shared-agents-skills");
      const sharedSkillDir = path.join(sharedAgentsSkillsDir, "shared-skill");
      fs.mkdirSync(sharedSkillDir, { recursive: true });
      const sharedSkillMdPath = path.join(sharedSkillDir, "SKILL.md");
      fs.writeFileSync(sharedSkillMdPath, "# Shared Skill\n", "utf8");

      const symlinkSkillsRoot = path.join(sandbox, "goose-symlink-skills-root");
      fs.mkdirSync(symlinkSkillsRoot, { recursive: true });
      fs.symlinkSync(
        sharedAgentsSkillsDir,
        path.join(symlinkSkillsRoot, "skills"),
      );
      const symlinkSkillsService = createSkillPlatformService({
        getSupportedPlatforms: () => [goose],
        getPlatformRootDir: () => symlinkSkillsRoot,
        getPlatformSkillsDir: (platform) =>
          path.join(symlinkSkillsRoot, platform.skillsRelativePath),
        saveContentToLocalRepo: async () => skillSource,
        getSkillsDirAccessor: () => managedRepoRoot,
        initSkillsDir: async () => undefined,
      });
      await expect(
        symlinkSkillsService.uninstallSkillMd("shared-skill", "goose"),
      ).rejects.toThrow(/symlink/i);
      expect(fs.existsSync(sharedSkillMdPath)).toBe(true);

      const realAncestorTarget = path.join(sandbox, "real-goose-ancestor");
      const ancestorTargetSkillDir = path.join(
        realAncestorTarget,
        "skills",
        "ancestor-skill",
      );
      fs.mkdirSync(ancestorTargetSkillDir, { recursive: true });
      const ancestorSkillMdPath = path.join(ancestorTargetSkillDir, "SKILL.md");
      fs.writeFileSync(ancestorSkillMdPath, "# Ancestor Skill\n", "utf8");
      const linkedAncestorRoot = path.join(sandbox, "linked-goose-ancestor");
      fs.symlinkSync(realAncestorTarget, linkedAncestorRoot);
      const linkedAncestorService = createSkillPlatformService({
        getSupportedPlatforms: () => [goose],
        getPlatformRootDir: () => linkedAncestorRoot,
        getPlatformSkillsDir: (platform) =>
          path.join(linkedAncestorRoot, platform.skillsRelativePath),
        saveContentToLocalRepo: async () => skillSource,
        getSkillsDirAccessor: () => managedRepoRoot,
        initSkillsDir: async () => undefined,
      });
      await expect(
        linkedAncestorService.uninstallSkillMd("ancestor-skill", "goose"),
      ).rejects.toThrow(/symlink/i);
      expect(fs.existsSync(ancestorSkillMdPath)).toBe(true);
    }
  });
});
