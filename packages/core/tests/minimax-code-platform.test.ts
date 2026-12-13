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
  buildCliManagedAgentInventory,
  buildManagedAgents,
  configureRuntimePaths,
  CoreMcpLibraryService,
  coreRulesWorkspaceService,
  extractMiniMaxDesktopDataParentDir,
  getDatabasePath,
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  redactMiniMaxMcpJsonContent,
  resetRuntimePaths,
  resolveMiniMaxCodeDataDir,
  resolveMiniMaxCodeDataDirWithGuard,
} from "../src";
import {
  isMiniMaxMcpConfigFilePath,
  readMcpImportServers,
  readMcpTargetServers,
} from "../src/mcp-import";
import { createSkillPlatformService } from "../src/skills/platform-service";

function createInMemoryMasterKeyStore() {
  const keys = new Map<string, Buffer>();
  return {
    read: (id: string) => keys.get(id) ?? null,
    write: (id: string, key: Buffer) => {
      keys.set(id, Buffer.from(key));
    },
  };
}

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

describe("Wave 5 MiniMax Code independent built-in platform", () => {
  it("resolves $MINIMAX_DATA_DIR > $MAVIS_DATA_DIR > Desktop moved data folder > ~/.minimax with strict relative/NUL/symlink guards", () => {
    const minimax = getPlatformById("minimax-code");
    expect(minimax).toBeDefined();

    const sandbox = createTempDir("minimax-root-");
    const fakeHome = path.join(sandbox, "home");
    const envDir = path.join(sandbox, "minimax-env");
    const mavisDir = path.join(sandbox, "mavis-env");
    const movedCnParent = path.join(sandbox, "moved-cn");
    const movedGlobalParent = path.join(sandbox, "moved-global");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(envDir, { recursive: true });
    fs.mkdirSync(mavisDir, { recursive: true });
    fs.mkdirSync(movedCnParent, { recursive: true });
    fs.mkdirSync(movedGlobalParent, { recursive: true });

    // 1. 默认目录：macOS/Linux ~/.minimax，Windows %USERPROFILE%\.minimax
    expect(getDefaultPlatformRootDir(minimax!, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".minimax"),
    );
    expect(getDefaultPlatformRootDir(minimax!, "linux", {}, fakeHome)).toBe(
      path.join(fakeHome, ".minimax"),
    );
    expect(
      getDefaultPlatformRootDir(minimax!, "win32", {}, "C:\\Users\\demo"),
    ).toBe("C:\\Users\\demo\\.minimax");

    // 2. 相对路径与含 NUL 的 $MINIMAX_DATA_DIR / $MAVIS_DATA_DIR 一律忽略回退
    expect(
      getDefaultPlatformRootDir(
        minimax!,
        "darwin",
        { MINIMAX_DATA_DIR: "relative/minimax", MAVIS_DATA_DIR: "./mavis" },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".minimax"));
    expect(
      getDefaultPlatformRootDir(
        minimax!,
        "darwin",
        { MINIMAX_DATA_DIR: `${envDir}\0bad` },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".minimax"));

    // 3. macOS Desktop 迁移目录：Global 生效，CN 与 Global 并存时 CN 优先，损坏 JSON 或相对路径回退
    const globalStorePath = path.join(
      fakeHome,
      "Library",
      "Application Support",
      "MiniMax Agent",
      "minimax-agent-config.json",
    );
    const cnStorePath = path.join(
      fakeHome,
      "Library",
      "Application Support",
      "MiniMax",
      "minimax-agent-cn-config.json",
    );
    fs.mkdirSync(path.dirname(globalStorePath), { recursive: true });
    fs.mkdirSync(path.dirname(cnStorePath), { recursive: true });

    // 损坏 JSON 与相对路径均安全回退默认 ~/.minimax
    fs.writeFileSync(globalStorePath, "{not valid json", "utf8");
    expect(getDefaultPlatformRootDir(minimax!, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".minimax"),
    );
    fs.writeFileSync(
      globalStorePath,
      JSON.stringify({ config: { localRuntimeDataParentDir: "relative/parent" } }),
      "utf8",
    );
    expect(getDefaultPlatformRootDir(minimax!, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".minimax"),
    );

    // 合法绝对路径 Global 迁移目录生效
    fs.writeFileSync(
      globalStorePath,
      JSON.stringify({ config: { localRuntimeDataParentDir: movedGlobalParent } }),
      "utf8",
    );
    expect(getDefaultPlatformRootDir(minimax!, "darwin", {}, fakeHome)).toBe(
      path.join(movedGlobalParent, ".minimax"),
    );

    // CN 配置同时存在时 CN 优先于 Global
    fs.writeFileSync(
      cnStorePath,
      JSON.stringify({ config: { localRuntimeDataParentDir: movedCnParent } }),
      "utf8",
    );
    expect(getDefaultPlatformRootDir(minimax!, "darwin", {}, fakeHome)).toBe(
      path.join(movedCnParent, ".minimax"),
    );

    // 4. $MAVIS_DATA_DIR 优先于桌面迁移目录，$MINIMAX_DATA_DIR 优先于 $MAVIS_DATA_DIR
    expect(
      getDefaultPlatformRootDir(
        minimax!,
        "darwin",
        { MAVIS_DATA_DIR: mavisDir },
        fakeHome,
      ),
    ).toBe(mavisDir);
    expect(
      getDefaultPlatformRootDir(
        minimax!,
        "darwin",
        { MINIMAX_DATA_DIR: envDir, MAVIS_DATA_DIR: mavisDir },
        fakeHome,
      ),
    ).toBe(envDir);
    expect(
      getDefaultPlatformGlobalRulePath(
        minimax!,
        "darwin",
        { MINIMAX_DATA_DIR: envDir },
        fakeHome,
      ),
    ).toBe(path.join(envDir, "AGENTS.md"));

    // 5. 软链防护：软链 $MINIMAX_DATA_DIR、软链 store 文件、软链迁移目录均 fail-closed 回退
    if (process.platform !== "win32") {
      const outside = path.join(sandbox, "outside");
      fs.mkdirSync(outside, { recursive: true });
      const linkedEnv = path.join(sandbox, "linked-minimax-env");
      fs.symlinkSync(outside, linkedEnv);
      expect(
        resolveMiniMaxCodeDataDir({
          targetPlatform: "darwin",
          environment: { MINIMAX_DATA_DIR: linkedEnv },
          homeDir: fakeHome,
        }),
      ).toBe(path.join(movedCnParent, ".minimax"));

      // CN store 为软链时跳过，回退 Global store
      const outsideStore = path.join(sandbox, "outside-store.json");
      fs.writeFileSync(
        outsideStore,
        JSON.stringify({ config: { localRuntimeDataParentDir: outside } }),
        "utf8",
      );
      fs.rmSync(cnStorePath);
      fs.symlinkSync(outsideStore, cnStorePath);
      expect(
        resolveMiniMaxCodeDataDir({
          targetPlatform: "darwin",
          environment: {},
          homeDir: fakeHome,
        }),
      ).toBe(path.join(movedGlobalParent, ".minimax"));
    }

    // 6. Windows Desktop 迁移目录提取与路径拼接（跨平台纯解析验证）
    expect(
      extractMiniMaxDesktopDataParentDir(
        JSON.stringify({ config: { localRuntimeDataParentDir: "D:\\MiniMaxData" } }),
        "win32",
      ),
    ).toBe("D:\\MiniMaxData");
    expect(
      resolveMiniMaxCodeDataDirWithGuard({
        targetPlatform: "win32",
        environment: { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" },
        homeDir: "C:\\Users\\demo",
        readDesktopStoreFile: (storePath) => {
          if (
            storePath ===
            "C:\\Users\\demo\\AppData\\Roaming\\MiniMax\\minimax-agent-cn-config.json"
          ) {
            return JSON.stringify({
              config: { localRuntimeDataParentDir: "D:\\MovedMiniMax" },
            });
          }
          return null;
        },
      }),
    ).toBe("D:\\MovedMiniMax\\.minimax");

    // 7. 注册 minimax-code 全局 MCP 预设并遵循数据目录优先级（$MINIMAX_DATA_DIR > $MAVIS_DATA_DIR > Desktop 迁移目录 > ~/.minimax）
    const movedPresets = getMcpTargetPresets(fakeHome, "darwin", {});
    expect(movedPresets.find((item) => item.id === "minimax-code")).toMatchObject({
      id: "minimax-code",
      target: "minimax-code",
      scope: "global",
      label: "MiniMax Code",
      platformId: "minimax-code",
      path: path.join(movedGlobalParent, ".minimax", "mcp.json"),
    });
    const envPresets = getMcpTargetPresets(fakeHome, "darwin", {
      MINIMAX_DATA_DIR: envDir,
      MAVIS_DATA_DIR: mavisDir,
    });
    expect(envPresets.find((item) => item.id === "minimax-code")?.path).toBe(
      path.join(envDir, "mcp.json"),
    );
    const mavisPresets = getMcpTargetPresets(fakeHome, "darwin", {
      MAVIS_DATA_DIR: mavisDir,
    });
    expect(mavisPresets.find((item) => item.id === "minimax-code")?.path).toBe(
      path.join(mavisDir, "mcp.json"),
    );
    const defaultHomeSandbox = createTempDir("minimax-default-home-");
    const defaultPresets = getMcpTargetPresets(
      defaultHomeSandbox,
      "darwin",
      {},
    );
    expect(defaultPresets.find((item) => item.id === "minimax-code")?.path).toBe(
      path.join(defaultHomeSandbox, ".minimax", "mcp.json"),
    );

    expect(RULE_PLATFORM_ORDER).toContain("minimax-code");
    expect(KNOWN_RULE_FILE_TEMPLATES["minimax-code-global"]).toMatchObject({
      id: "minimax-code-global",
      platformId: "minimax-code",
      name: "AGENTS.md",
    });
  });

  it("supports minimax-code-global (AGENTS.md) Rules with symlink/read-only protection and isolated <dataDir>/skills distribution", async () => {
    const sandbox = createTempDir("minimax-rules-skills-");
    const dataDir = path.join(sandbox, "user-data");
    const minimaxRoot = path.join(sandbox, "home", ".minimax");
    const minimaxSkillsDir = path.join(minimaxRoot, "skills");
    const claudeSkillsDir = path.join(sandbox, "home", ".claude", "skills");
    const localRepoRoot = path.join(sandbox, "managed-skills");
    const sourceSkillDir = path.join(localRepoRoot, "minimax-skill");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(minimaxSkillsDir, { recursive: true });
    fs.mkdirSync(path.join(claudeSkillsDir, "keep-claude"), {
      recursive: true,
    });
    fs.mkdirSync(sourceSkillDir, { recursive: true });

    const rulePath = path.join(minimaxRoot, "AGENTS.md");
    fs.writeFileSync(rulePath, "# Initial MiniMax Rules\n", "utf8");
    fs.writeFileSync(
      path.join(claudeSkillsDir, "keep-claude", "SKILL.md"),
      "# Claude Skill\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sourceSkillDir, "SKILL.md"),
      "---\nname: minimax-skill\ndescription: MiniMax Skill\n---\n# MiniMax\n",
      "utf8",
    );

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const settingsRepo = new AgentSettingsRepository(database);
    settingsRepo.setBuiltinOverride(
      "minimax-code",
      { rootPath: minimaxRoot },
      new Set(["minimax-code"]),
    );

    const descriptors = await coreRulesWorkspaceService.scanRuleDescriptors();
    const minimaxDesc = descriptors.find(
      (item) => item.id === "minimax-code-global",
    );
    expect(minimaxDesc).toMatchObject({
      id: "minimax-code-global",
      platformId: "minimax-code",
      name: "AGENTS.md",
      path: rulePath,
      exists: true,
      syncStatus: "synced",
    });

    const saved = await coreRulesWorkspaceService.saveRuleContent(
      "minimax-code-global",
      "# Updated MiniMax Code Rules\nPrefer small atomic diffs.\n",
    );
    expect(saved.syncStatus).toBe("synced");
    expect(fs.readFileSync(rulePath, "utf8")).toBe(
      "# Updated MiniMax Code Rules\nPrefer small atomic diffs.\n",
    );

    if (process.platform !== "win32") {
      fs.chmodSync(rulePath, 0o444);
      const readonlyResult = await coreRulesWorkspaceService.saveRuleContent(
        "minimax-code-global",
        "# Blocked overwrite\n",
      );
      expect(readonlyResult.syncStatus).toBe("sync-error");
      fs.chmodSync(rulePath, 0o644);

      const outsideRule = path.join(sandbox, "outside-minimax.md");
      fs.writeFileSync(outsideRule, "# Outside\n", "utf8");
      fs.rmSync(rulePath);
      fs.symlinkSync(outsideRule, rulePath);
      await expect(
        coreRulesWorkspaceService.deployRuleContent("minimax-code-global"),
      ).rejects.toThrow();
      expect(fs.readFileSync(outsideRule, "utf8")).toBe("# Outside\n");
    }

    const minimax = getPlatformById("minimax-code")!;
    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [minimax],
      getPlatformRootDir: () => minimaxRoot,
      getPlatformSkillsDir: () => minimaxSkillsDir,
      saveContentToLocalRepo: async () => sourceSkillDir,
      getSkillsDirAccessor: () => localRepoRoot,
      initSkillsDir: async () => undefined,
    });

    await skillService.installSkillMd(
      "minimax-skill",
      "---\nname: minimax-skill\ndescription: MiniMax Skill\n---\n# MiniMax\n",
      "minimax-code",
    );
    expect(
      fs.existsSync(path.join(minimaxSkillsDir, "minimax-skill", "SKILL.md")),
    ).toBe(true);

    await skillService.uninstallSkillMd("minimax-skill", "minimax-code");
    expect(fs.existsSync(path.join(minimaxSkillsDir, "minimax-skill"))).toBe(
      false,
    );
    expect(
      fs.existsSync(path.join(claudeSkillsDir, "keep-claude", "SKILL.md")),
    ).toBe(true);
  });

  it("exposes aligned paths (including <dataDir>/mcp.json and mcpRelativePath override) across agent inventory and agent query", async () => {
    const minimax = getPlatformById("minimax-code")!;
    const sandbox = createTempDir("minimax-inventory-");
    const envDir = path.join(sandbox, "custom-minimax");
    fs.mkdirSync(envDir, { recursive: true });

    const baseSettings = {
      customAgents: [],
      builtinAgentOverrides: {},
      disabledPlatformIds: [],
      pinnedPlatformIds: [],
      agentIdentityPreferences: {
        codex: { name: "codex" as const, icon: "codex" as const },
      },
    };

    const inventory = await buildCliManagedAgentInventory(
      [minimax],
      baseSettings,
      {
        platform: "darwin",
        environment: { MINIMAX_DATA_DIR: envDir, HOME: path.join(sandbox, "home") },
        pathExists: async (candidate) => candidate === envDir,
      },
    );
    expect(inventory).toHaveLength(1);
    expect(inventory[0]?.paths.root).toBe(envDir);
    expect(inventory[0]?.paths.skills).toBe(path.join(envDir, "skills"));
    expect(inventory[0]?.paths.mcp).toBe(path.join(envDir, "mcp.json"));
    expect(inventory[0]?.paths.rules).toBe(path.join(envDir, "AGENTS.md"));
    expect(inventory[0]?.paths.configFiles).toEqual([
      path.join(envDir, "config.yaml"),
      path.join(envDir, "mcp.json"),
      path.join(envDir, "AGENTS.md"),
    ]);

    const directSummary = buildManagedAgents({
      platforms: [minimax],
      detectedPlatformIds: ["minimax-code"],
      pinnedPlatformIds: [],
      builtinOverrides: {},
      osKey: "win32",
    });
    expect(directSummary[0]?.paths.root).toBe("%USERPROFILE%\\.minimax");
    expect(directSummary[0]?.paths.mcp).toBe(
      "%USERPROFILE%\\.minimax\\mcp.json",
    );
    expect(directSummary[0]?.paths.rules).toBe(
      "%USERPROFILE%\\.minimax\\AGENTS.md",
    );

    const summaryWithCustomMcp = buildManagedAgents({
      platforms: [minimax],
      detectedPlatformIds: ["minimax-code"],
      pinnedPlatformIds: [],
      builtinOverrides: {
        "minimax-code": { mcpRelativePath: "custom.json" },
      },
      osKey: "darwin",
    });
    expect(summaryWithCustomMcp[0]?.paths.mcp).toBe("~/.minimax/custom.json");

    const inventoryWithCustomMcp = await buildCliManagedAgentInventory(
      [minimax],
      {
        ...baseSettings,
        builtinAgentOverrides: {
          "minimax-code": { mcpRelativePath: "custom.json" },
        },
      },
      {
        platform: "darwin",
        environment: { MINIMAX_DATA_DIR: envDir, HOME: path.join(sandbox, "home") },
        pathExists: async (candidate) => candidate === envDir,
      },
    );
    expect(inventoryWithCustomMcp[0]?.paths.mcp).toBe(
      path.join(envDir, "custom.json"),
    );

    // Repository 层允许为 minimax-code 写入合法的 mcpRelativePath 覆盖
    const dataDir = path.join(sandbox, "repo-data");
    fs.mkdirSync(dataDir, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const settingsRepo = new AgentSettingsRepository(database);
    const updated = settingsRepo.setBuiltinOverride(
      "minimax-code",
      { mcpRelativePath: "custom.json" },
      new Set(["minimax-code"]),
    );
    expect(updated.builtinAgentOverrides["minimax-code"]?.mcpRelativePath).toBe(
      "custom.json",
    );
  });

  it("rejects POSIX ~\\ backslash-tilde prefix and existing regular-file env candidates with fallback to MAVIS_DATA_DIR or default", () => {
    const minimax = getPlatformById("minimax-code")!;
    const sandbox = createTempDir("minimax-guards-");
    const fakeHome = path.join(sandbox, "home");
    const validMavisDir = path.join(sandbox, "valid-mavis");
    const blockingFile = path.join(sandbox, "not-a-directory");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(validMavisDir, { recursive: true });
    fs.writeFileSync(blockingFile, "plain file\n", "utf8");

    // 1. POSIX 下 ~\relative 绝不被当作 ~ 展开，安全回退到 MAVIS_DATA_DIR 或默认 ~/.minimax
    expect(
      getDefaultPlatformRootDir(
        minimax,
        "darwin",
        { MINIMAX_DATA_DIR: "~\\relative", MAVIS_DATA_DIR: validMavisDir },
        fakeHome,
      ),
    ).toBe(validMavisDir);
    expect(
      getDefaultPlatformRootDir(
        minimax,
        "linux",
        { MINIMAX_DATA_DIR: "~\\relative" },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".minimax"));

    // POSIX 下 ~/sub 仍合法展开，win32 下 ~\sub 也合法展开
    expect(
      getDefaultPlatformRootDir(
        minimax,
        "darwin",
        { MINIMAX_DATA_DIR: "~/custom-minimax" },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, "custom-minimax"));
    expect(
      getDefaultPlatformRootDir(
        minimax,
        "win32",
        { MINIMAX_DATA_DIR: "~\\custom-minimax" },
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\custom-minimax");

    // 2. MINIMAX_DATA_DIR 指向已存在普通文件时拒绝并回退至 MAVIS_DATA_DIR；均指向文件则回退默认目录
    expect(
      getDefaultPlatformRootDir(
        minimax,
        "darwin",
        { MINIMAX_DATA_DIR: blockingFile, MAVIS_DATA_DIR: validMavisDir },
        fakeHome,
      ),
    ).toBe(validMavisDir);
    expect(
      getDefaultPlatformRootDir(
        minimax,
        "darwin",
        { MINIMAX_DATA_DIR: blockingFile, MAVIS_DATA_DIR: blockingFile },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".minimax"));

    // 3. 注入 isNonDirectoryPath 可纯单测拦截非目录候选（含 Windows 跨平台与桌面迁移目录）
    expect(
      resolveMiniMaxCodeDataDirWithGuard({
        targetPlatform: "win32",
        environment: {
          MINIMAX_DATA_DIR: "D:\\file-not-dir",
          MAVIS_DATA_DIR: "D:\\real-mavis-dir",
        },
        homeDir: "C:\\Users\\demo",
        isNonDirectoryPath: (candidate) => candidate === "D:\\file-not-dir",
      }),
    ).toBe("D:\\real-mavis-dir");
    expect(
      resolveMiniMaxCodeDataDirWithGuard({
        targetPlatform: "win32",
        environment: { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" },
        homeDir: "C:\\Users\\demo",
        isNonDirectoryPath: (candidate) =>
          candidate === "D:\\BlockedParent\\.minimax",
        readDesktopStoreFile: () =>
          JSON.stringify({
            config: { localRuntimeDataParentDir: "D:\\BlockedParent" },
          }),
      }),
    ).toBe("C:\\Users\\demo\\.minimax");
  });

  it("supports MiniMax Code mcp.json (stdio/http/sse, ms timeout), losslessly preserves Desktop enabled/configured/builtin and user entries across apply/sync/pause/resume/remove, and rejects ${NAME} refs and symlinks fail-closed", () => {
    const sandbox = createTempDir("minimax-mcp-full-");
    const dataDir = path.join(sandbox, "user-data");
    const minimaxRoot = path.join(sandbox, "home", ".minimax");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(minimaxRoot, { recursive: true });

    const mcpPath = path.join(minimaxRoot, "mcp.json");
    const envSecret = "sk-minimax-env-secret-111";
    const headerSecret = "Bearer sk-minimax-header-secret-222";
    const argSecret = "sk-minimax-arg-secret-333";
    const topSecret = "sk-minimax-top-secret-444";

    const initialContent = `\uFEFF${JSON.stringify(
      {
        version: 1,
        desktopMeta: { apiKey: topSecret, theme: "dark" },
        mcpServers: {
          mine: {
            type: "stdio",
            enabled: false,
            configured: true,
            builtin: false,
            timeout: 30000,
            command: "uvx",
            args: ["mine"],
          },
        },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(mcpPath, initialContent, "utf8");

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const masterKeyStore = createInMemoryMasterKeyStore();
    const service = new CoreMcpLibraryService({
      database,
      masterKeyStore,
    });

    const stdioServer = service.createServer({
      name: "fs_local",
      displayName: "FS Local",
      transport: "stdio",
      command: "npx",
      args: ["-y", "mcp-fs", "--token", argSecret],
      env: { MINIMAX_TOOL_KEY: envSecret },
      toolTimeoutSec: 45,
      enabled: true,
    });
    const httpServer = service.createServer({
      name: "web_http",
      displayName: "Web HTTP",
      transport: "streamable-http",
      url: "https://mcp.minimax.example/v1",
      headers: { Authorization: headerSecret },
      toolTimeoutSec: 15,
      enabled: true,
    });
    const sseServer = service.createServer({
      name: "events_sse",
      displayName: "Events SSE",
      transport: "sse",
      url: "https://mcp.minimax.example/sse",
      enabled: true,
    });

    // 1. 预览零明文泄露
    const preview = service.preview("minimax-code", [
      stdioServer.id,
      httpServer.id,
      sseServer.id,
    ]);
    expect(preview).not.toContain(envSecret);
    expect(preview).not.toContain(headerSecret);
    expect(preview).not.toContain(argSecret);
    expect(JSON.parse(preview)).toMatchObject({
      mcpServers: {
        fs_local: {
          type: "stdio",
          command: "npx",
          timeout: 45000,
          env: { MINIMAX_TOOL_KEY: "[REDACTED]" },
        },
        web_http: {
          type: "http",
          timeout: 15000,
          headers: { Authorization: "[REDACTED]" },
        },
        events_sse: {
          type: "sse",
          url: "https://mcp.minimax.example/sse",
        },
      },
    });

    // 2. 分发落盘：保留 BOM、顶层字段与用户自有条目
    const applied = service.apply({
      target: "minimax-code",
      scope: "global",
      path: mcpPath,
      serverIds: [stdioServer.id, httpServer.id, sseServer.id],
    });
    expect(applied.appliedServerNames.sort()).toEqual([
      "events_sse",
      "fs_local",
      "web_http",
    ]);
    expect(applied.content).not.toContain(envSecret);
    expect(applied.content).not.toContain(headerSecret);
    expect(applied.content).not.toContain(topSecret);

    const rawOnDisk = fs.readFileSync(mcpPath, "utf8");
    expect(rawOnDisk.startsWith("\uFEFF")).toBe(true);
    const parsedOnDisk = JSON.parse(rawOnDisk.slice(1)) as {
      version: number;
      desktopMeta: { apiKey: string; theme: string };
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(parsedOnDisk.version).toBe(1);
    expect(parsedOnDisk.desktopMeta).toEqual({
      apiKey: topSecret,
      theme: "dark",
    });
    expect(parsedOnDisk.mcpServers.mine).toEqual({
      type: "stdio",
      enabled: false,
      configured: true,
      builtin: false,
      timeout: 30000,
      command: "uvx",
      args: ["mine"],
    });
    expect(parsedOnDisk.mcpServers.fs_local).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "mcp-fs", "--token", argSecret],
      env: { MINIMAX_TOOL_KEY: envSecret },
      timeout: 45000,
    });
    expect(parsedOnDisk.mcpServers.web_http).toEqual({
      type: "http",
      url: "https://mcp.minimax.example/v1",
      headers: { Authorization: headerSecret },
      timeout: 15000,
    });
    expect(parsedOnDisk.mcpServers.events_sse).toEqual({
      type: "sse",
      url: "https://mcp.minimax.example/sse",
    });

    // 3. 模拟 MiniMax Code Desktop 改写所有条目并关闭 fs_local（写入 enabled/configured/builtin）
    parsedOnDisk.mcpServers.fs_local = {
      ...parsedOnDisk.mcpServers.fs_local,
      enabled: false,
      configured: true,
      builtin: false,
    };
    parsedOnDisk.mcpServers.web_http = {
      ...parsedOnDisk.mcpServers.web_http,
      enabled: true,
      configured: true,
      builtin: false,
    };
    fs.writeFileSync(
      mcpPath,
      `\uFEFF${JSON.stringify(parsedOnDisk, null, 2)}\n`,
      "utf8",
    );

    // 同步检查仍为 synced（不因桌面端自写开关误报冲突）
    const checksAfterDesktopToggle = service.checkServerTargetSync(
      stdioServer.id,
    );
    const fsCheck = checksAfterDesktopToggle.find(
      (item) => item.serverName === "fs_local",
    );
    expect(fsCheck?.status).toBe("synced");

    // 更新 fs_local 参数后再次同步，桌面端关闭的 enabled: false / configured / builtin 无损保留
    service.updateServer(stdioServer.id, {
      args: ["-y", "mcp-fs@2", "--token", argSecret],
    });
    const syncApply = service.syncServerToBoundTargets(stdioServer.id);
    expect(syncApply.failed).toHaveLength(0);
    const afterUpdate = JSON.parse(fs.readFileSync(mcpPath, "utf8").slice(1)) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(afterUpdate.mcpServers.fs_local).toEqual({
      enabled: false,
      configured: true,
      builtin: false,
      type: "stdio",
      command: "npx",
      args: ["-y", "mcp-fs@2", "--token", argSecret],
      env: { MINIMAX_TOOL_KEY: envSecret },
      timeout: 45000,
    });

    // 4. 两轮全局暂停/恢复：暂停撤回时加密留存 enabled/configured/builtin，恢复后完整还原
    for (let round = 0; round < 2; round += 1) {
      const paused = service.setServerPaused(stdioServer.id, true);
      expect(paused.affectedTargets[0]?.action).toBe("withdrawn");
      const duringPause = JSON.parse(
        fs.readFileSync(mcpPath, "utf8").slice(1),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      expect(duringPause.mcpServers.fs_local).toBeUndefined();
      expect(duringPause.mcpServers.mine).toBeDefined();

      const resumed = service.setServerPaused(stdioServer.id, false);
      expect(resumed.affectedTargets[0]?.action).toBe("restored");
      const afterResume = JSON.parse(
        fs.readFileSync(mcpPath, "utf8").slice(1),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      expect(afterResume.mcpServers.fs_local).toMatchObject({
        enabled: false,
        configured: true,
        builtin: false,
        type: "stdio",
        command: "npx",
        timeout: 45000,
      });
    }

    // 5. 导入器一致性：定向 target 与基于 `.minimax/mcp.json` 自动识别均正确还原 timeout(ms)->toolTimeoutSec 与 enabled
    const importedByTarget = readMcpTargetServers(
      mcpPath,
      "minimax-code",
      Date.now(),
    );
    expect(importedByTarget.find((s) => s.name === "mine")).toMatchObject({
      name: "mine",
      transport: "stdio",
      command: "uvx",
      args: ["mine"],
      enabled: false,
      toolTimeoutSec: 30,
    });
    expect(importedByTarget.find((s) => s.name === "web_http")).toMatchObject({
      name: "web_http",
      transport: "streamable-http",
      toolTimeoutSec: 15,
    });
    const importedByAutoPath = readMcpImportServers(mcpPath, Date.now());
    expect(importedByAutoPath.find((s) => s.name === "mine")?.toolTimeoutSec).toBe(
      30,
    );

    // 6. 脱敏器零明文泄露（含 URL 凭据与顶层旁项密钥）
    const redactedContent = redactMiniMaxMcpJsonContent(
      fs.readFileSync(mcpPath, "utf8"),
    );
    expect(redactedContent.startsWith("\uFEFF")).toBe(true);
    expect(redactedContent).not.toContain(envSecret);
    expect(redactedContent).not.toContain(headerSecret);
    expect(redactedContent).not.toContain(argSecret);
    expect(redactedContent).not.toContain(topSecret);
    const redactedWithUrlSecret = redactMiniMaxMcpJsonContent(
      JSON.stringify({
        mcpServers: {
          remote: {
            type: "http",
            url: "https://mcp.minimax.example/v1?token=query-secret-555",
          },
        },
      }),
    );
    expect(redactedWithUrlSecret).not.toContain("query-secret-555");

    // 7. 移除托管项仅移除 PromptHub 托管条目，保留用户条目 mine
    service.removeFromTarget({
      target: "minimax-code",
      scope: "global",
      path: mcpPath,
      serverIds: [stdioServer.id, httpServer.id, sseServer.id],
    });
    const afterRemove = JSON.parse(
      fs.readFileSync(mcpPath, "utf8").slice(1),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(Object.keys(afterRemove.mcpServers)).toEqual(["mine"]);
    expect(afterRemove.mcpServers.mine).toEqual({
      type: "stdio",
      enabled: false,
      configured: true,
      builtin: false,
      timeout: 30000,
      command: "uvx",
      args: ["mine"],
    });

    // 8. @minimax-ai/code 0.8.8 不展开 ${NAME}：含环境变量引用的服务 fail-closed 拒写且不泄露值
    const headerRefServer = service.createServer({
      name: "docs_header_ref",
      displayName: "Docs Header Ref",
      transport: "streamable-http",
      url: "https://docs.example.com/mcp",
      headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
      enabled: true,
    });
    const envRefServer = service.createServer({
      name: "tool_env_ref",
      displayName: "Tool Env Ref",
      transport: "stdio",
      command: "npx",
      args: ["tool"],
      envRefs: { API_TOKEN: "${MY_API_TOKEN}" },
      enabled: true,
    });
    const argRefServer = service.createServer({
      name: "arg_home_ref",
      displayName: "Arg Home Ref",
      transport: "stdio",
      command: "npx",
      args: ["${HOME}/workspace"],
      enabled: true,
    });
    for (const refServer of [headerRefServer, envRefServer, argRefServer]) {
      expect(() =>
        service.apply({
          target: "minimax-code",
          scope: "global",
          path: mcpPath,
          serverIds: [refServer.id],
        }),
      ).toThrow(/环境变量引用/);
      expect(fs.readFileSync(mcpPath, "utf8")).not.toContain(refServer.name);
    }

    // 9. 损坏 JSON 拒绝覆写保护原文件；软链路径 fail-closed 拒写
    const corruptPath = path.join(minimaxRoot, "corrupt-mcp.json");
    fs.writeFileSync(corruptPath, "{broken json", "utf8");
    expect(() =>
      service.apply({
        target: "minimax-code",
        scope: "global",
        path: corruptPath,
        serverIds: [sseServer.id],
      }),
    ).toThrow(/JSON 语法损坏/);
    expect(fs.readFileSync(corruptPath, "utf8")).toBe("{broken json");

    if (process.platform !== "win32") {
      const outsideMcp = path.join(sandbox, "outside-mcp.json");
      fs.writeFileSync(outsideMcp, '{"mcpServers":{}}\n', "utf8");
      const symlinkMcp = path.join(minimaxRoot, "linked-mcp.json");
      fs.symlinkSync(outsideMcp, symlinkMcp);
      expect(() =>
        service.apply({
          target: "minimax-code",
          scope: "global",
          path: symlinkMcp,
          serverIds: [sseServer.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.readFileSync(outsideMcp, "utf8")).toBe('{"mcpServers":{}}\n');
    }
  });

  it("recognizes MiniMax mcp.json under custom $MINIMAX_DATA_DIR and $MAVIS_DATA_DIR during path-based import and preserves ms timeout across re-apply", () => {
    const sandbox = createTempDir("minimax-custom-env-import-");
    const fakeHome = path.join(sandbox, "home");
    const customMiniMaxDir = path.join(sandbox, "custom-minimax-runtime");
    const customMavisDir = path.join(sandbox, "custom-mavis-runtime");
    const unrelatedDir = path.join(sandbox, "other-agent-dir");
    const dataDir = path.join(sandbox, "user-data");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(customMiniMaxDir, { recursive: true });
    fs.mkdirSync(customMavisDir, { recursive: true });
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const customMiniMaxMcp = path.join(customMiniMaxDir, "mcp.json");
    const customMavisMcp = path.join(customMavisDir, "mcp.json");
    const unrelatedMcp = path.join(unrelatedDir, "mcp.json");

    // 1. 纯路径识别矩阵：自定义环境变量目录、优先级、.minimax 兜底、跨平台大小写及非法路径边界
    expect(
      isMiniMaxMcpConfigFilePath(customMiniMaxMcp, {
        homeDir: fakeHome,
        targetPlatform: "darwin",
        environment: { MINIMAX_DATA_DIR: customMiniMaxDir },
      }),
    ).toBe(true);
    expect(
      isMiniMaxMcpConfigFilePath(path.join(customMiniMaxDir, ".", "MCP.JSON"), {
        homeDir: fakeHome,
        targetPlatform: "darwin",
        environment: { MINIMAX_DATA_DIR: `${customMiniMaxDir}/` },
      }),
    ).toBe(true);
    expect(
      isMiniMaxMcpConfigFilePath(customMavisMcp, {
        homeDir: fakeHome,
        targetPlatform: "darwin",
        environment: { MAVIS_DATA_DIR: customMavisDir },
      }),
    ).toBe(true);
    // MINIMAX_DATA_DIR 生效时优先于 MAVIS_DATA_DIR，未匹配的 MAVIS_DATA_DIR 不被误认
    expect(
      isMiniMaxMcpConfigFilePath(customMavisMcp, {
        homeDir: fakeHome,
        targetPlatform: "darwin",
        environment: {
          MINIMAX_DATA_DIR: customMiniMaxDir,
          MAVIS_DATA_DIR: customMavisDir,
        },
      }),
    ).toBe(false);
    // 兜底保留 .minimax/mcp.json 识别（即便当前环境变量指向其他目录）
    expect(
      isMiniMaxMcpConfigFilePath(path.join(fakeHome, ".minimax", "mcp.json"), {
        homeDir: fakeHome,
        targetPlatform: "darwin",
        environment: { MINIMAX_DATA_DIR: customMiniMaxDir },
      }),
    ).toBe(true);
    // 未配置环境变量或无关目录 mcp.json 绝不误认
    expect(
      isMiniMaxMcpConfigFilePath(unrelatedMcp, {
        homeDir: fakeHome,
        targetPlatform: "darwin",
        environment: {},
      }),
    ).toBe(false);
    // 非法路径与非法环境变量安全返回 false 且不抛错
    expect(
      isMiniMaxMcpConfigFilePath("", {
        homeDir: fakeHome,
        targetPlatform: "darwin",
        environment: { MINIMAX_DATA_DIR: customMiniMaxDir },
      }),
    ).toBe(false);
    expect(
      isMiniMaxMcpConfigFilePath(`${customMiniMaxMcp}\0bad`, {
        homeDir: fakeHome,
        targetPlatform: "darwin",
        environment: { MINIMAX_DATA_DIR: customMiniMaxDir },
      }),
    ).toBe(false);
    expect(
      isMiniMaxMcpConfigFilePath(path.resolve("relative-dir/mcp.json"), {
        homeDir: fakeHome,
        targetPlatform: "darwin",
        environment: { MINIMAX_DATA_DIR: "relative-dir" },
      }),
    ).toBe(false);

    // 跨平台大小写：Windows 大小写不敏感，Linux 大小写敏感
    expect(
      isMiniMaxMcpConfigFilePath("D:\\CustomMiniMax\\MCP.JSON", {
        homeDir: "C:\\Users\\demo",
        targetPlatform: "win32",
        environment: { MINIMAX_DATA_DIR: "d:\\customminimax" },
      }),
    ).toBe(true);
    expect(
      isMiniMaxMcpConfigFilePath("/opt/CustomMiniMax/mcp.json", {
        homeDir: "/home/demo",
        targetPlatform: "linux",
        environment: { MINIMAX_DATA_DIR: "/opt/CustomMiniMax" },
      }),
    ).toBe(true);
    expect(
      isMiniMaxMcpConfigFilePath("/opt/customminimax/mcp.json", {
        homeDir: "/home/demo",
        targetPlatform: "linux",
        environment: { MINIMAX_DATA_DIR: "/opt/CustomMiniMax" },
      }),
    ).toBe(false);

    // 2. 端到端桌面路径导入（service.importFromFile 不传 target）验证 $MINIMAX_DATA_DIR 与 $MAVIS_DATA_DIR 均保留毫秒 timeout
    fs.writeFileSync(
      customMiniMaxMcp,
      `${JSON.stringify(
        {
          mcpServers: {
            mm_env_srv: {
              type: "stdio",
              command: "npx",
              args: ["-y", "mcp-mm"],
              timeout: 12345,
              enabled: false,
              configured: true,
              builtin: false,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.writeFileSync(
      customMavisMcp,
      `${JSON.stringify(
        {
          mcpServers: {
            mavis_env_srv: {
              type: "http",
              url: "https://mcp.mavis.example/v1",
              timeout: 12345,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.writeFileSync(
      unrelatedMcp,
      `${JSON.stringify(
        {
          mcpServers: {
            generic_srv: {
              command: "npx",
              args: ["-y", "mcp-generic"],
              timeout: 12345,
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const service = new CoreMcpLibraryService({
      database,
      masterKeyStore: createInMemoryMasterKeyStore(),
    });

    const prevMiniMaxEnv = process.env.MINIMAX_DATA_DIR;
    const prevMavisEnv = process.env.MAVIS_DATA_DIR;
    try {
      // Case A: $MINIMAX_DATA_DIR 指向非 .minimax 目录
      process.env.MINIMAX_DATA_DIR = customMiniMaxDir;
      delete process.env.MAVIS_DATA_DIR;

      const miniMaxImported = service.importFromFile(customMiniMaxMcp);
      expect(miniMaxImported.imported).toHaveLength(1);
      expect(miniMaxImported.imported[0]).toMatchObject({
        name: "mm_env_srv",
        transport: "stdio",
        enabled: false,
        toolTimeoutSec: 12.345,
      });

      // 在库内启用该服务并确认覆盖写回后，文件仍完整保留 timeout: 12345 与桌面端原 enabled: false/configured/builtin 字段
      service.setServerEnabled(miniMaxImported.imported[0]!.id, true);
      service.apply({
        target: "minimax-code",
        scope: "global",
        path: customMiniMaxMcp,
        serverIds: [miniMaxImported.imported[0]!.id],
        force: true,
      });
      const writtenMiniMax = JSON.parse(
        fs.readFileSync(customMiniMaxMcp, "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      expect(writtenMiniMax.mcpServers.mm_env_srv).toMatchObject({
        type: "stdio",
        command: "npx",
        timeout: 12345,
        enabled: false,
        configured: true,
        builtin: false,
      });

      // Case B: $MAVIS_DATA_DIR 指向非 .minimax 目录（MINIMAX_DATA_DIR 未设置）
      delete process.env.MINIMAX_DATA_DIR;
      process.env.MAVIS_DATA_DIR = customMavisDir;

      const mavisImported = service.importFromFile(customMavisMcp);
      expect(mavisImported.imported).toHaveLength(1);
      expect(mavisImported.imported[0]).toMatchObject({
        name: "mavis_env_srv",
        transport: "streamable-http",
        url: "https://mcp.mavis.example/v1",
        toolTimeoutSec: 12.345,
      });

      service.apply({
        target: "minimax-code",
        scope: "global",
        path: customMavisMcp,
        serverIds: [mavisImported.imported[0]!.id],
        force: true,
      });
      const writtenMavis = JSON.parse(
        fs.readFileSync(customMavisMcp, "utf8"),
      ) as { mcpServers: Record<string, Record<string, unknown>> };
      expect(writtenMavis.mcpServers.mavis_env_srv).toMatchObject({
        type: "http",
        url: "https://mcp.mavis.example/v1",
        timeout: 12345,
      });

      // Case C: 无关目录 mcp.json 不应触发 MiniMax 毫秒 timeout 换算
      const genericImported = service.importFromFile(unrelatedMcp);
      expect(genericImported.imported).toHaveLength(1);
      expect(genericImported.imported[0]?.toolTimeoutSec).toBeUndefined();
    } finally {
      if (prevMiniMaxEnv === undefined) {
        delete process.env.MINIMAX_DATA_DIR;
      } else {
        process.env.MINIMAX_DATA_DIR = prevMiniMaxEnv;
      }
      if (prevMavisEnv === undefined) {
        delete process.env.MAVIS_DATA_DIR;
      } else {
        process.env.MAVIS_DATA_DIR = prevMavisEnv;
      }
    }
  });
});
