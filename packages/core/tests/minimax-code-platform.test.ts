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
  coreRulesWorkspaceService,
  extractMiniMaxDesktopDataParentDir,
  getDatabasePath,
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  resetRuntimePaths,
  resolveMiniMaxCodeDataDir,
  resolveMiniMaxCodeDataDirWithGuard,
} from "../src";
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

    // 7. 严禁伪造 MCP 预设，仅注册 Rules 与 Skills
    const presets = getMcpTargetPresets(fakeHome, "darwin", {});
    expect(presets.some((item) => item.id === "minimax-code")).toBe(false);
    expect(presets.some((item) => item.platformId === "minimax-code")).toBe(
      false,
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

  it("exposes aligned paths (no fake mcp path) across agent inventory and agent query", async () => {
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
    expect(inventory[0]?.paths.rules).toBe(path.join(envDir, "AGENTS.md"));
    expect(inventory[0]?.paths.mcp).toBeUndefined();
    expect(inventory[0]?.paths.configFiles).toEqual([
      path.join(envDir, "config.yaml"),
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
    expect(directSummary[0]?.paths.mcp).toBeUndefined();
    expect(directSummary[0]?.paths.rules).toBe(
      "%USERPROFILE%\\.minimax\\AGENTS.md",
    );

    // 即使 override 中强制携带 mcpRelativePath，对 mcpSupported: false 平台也绝不输出伪造 mcp 路径
    const summaryWithStaleOverride = buildManagedAgents({
      platforms: [minimax],
      detectedPlatformIds: ["minimax-code"],
      pinnedPlatformIds: [],
      builtinOverrides: {
        "minimax-code": { mcpRelativePath: "custom.json" },
      },
      osKey: "darwin",
    });
    expect(summaryWithStaleOverride[0]?.paths.mcp).toBeUndefined();

    const inventoryWithStaleOverride = await buildCliManagedAgentInventory(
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
    expect(inventoryWithStaleOverride[0]?.paths.mcp).toBeUndefined();

    // Repository 层直接拦截对 mcpSupported: false 平台写入 mcpRelativePath
    const dataDir = path.join(sandbox, "repo-data");
    fs.mkdirSync(dataDir, { recursive: true });
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const database = initDatabase(dbPath);
    const settingsRepo = new AgentSettingsRepository(database);
    expect(() =>
      settingsRepo.setBuiltinOverride(
        "minimax-code",
        { mcpRelativePath: "custom.json" },
        new Set(["minimax-code"]),
      ),
    ).toThrow(/MCP/i);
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
});
