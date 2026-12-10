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
  getDatabasePath,
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  isPlatformRootConfigured,
  resetRuntimePaths,
  resolveVibeHomeDir,
  resolveVibeHomeDirWithGuard,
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

describe("Wave 5 Mistral Vibe independent built-in platform", () => {
  it("resolves $VIBE_HOME > ~/.vibe across darwin/linux/win32 with strict POSIX backslash-tilde, relative, NUL, regular-file, and symlink guards", () => {
    const vibe = getPlatformById("vibe");
    expect(vibe).toBeDefined();

    const sandbox = createTempDir("vibe-root-");
    const fakeHome = path.join(sandbox, "home");
    const envDir = path.join(sandbox, "vibe-env");
    const regularFile = path.join(sandbox, "not-a-dir");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(envDir, { recursive: true });
    fs.writeFileSync(regularFile, "plain-file\n", "utf8");

    // 1. 默认目录：macOS/Linux ~/.vibe，Windows %USERPROFILE%\.vibe
    expect(getDefaultPlatformRootDir(vibe!, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".vibe"),
    );
    expect(getDefaultPlatformRootDir(vibe!, "linux", {}, fakeHome)).toBe(
      path.join(fakeHome, ".vibe"),
    );
    expect(
      getDefaultPlatformRootDir(vibe!, "win32", {}, "C:\\Users\\demo"),
    ).toBe("C:\\Users\\demo\\.vibe");

    // 2. 合法 $VIBE_HOME：POSIX 允许绝对路径与 ~/...，Windows 允许盘符路径、~\... 与 %USERPROFILE%
    expect(
      getDefaultPlatformRootDir(
        vibe!,
        "darwin",
        { VIBE_HOME: envDir },
        fakeHome,
      ),
    ).toBe(envDir);
    expect(
      getDefaultPlatformRootDir(
        vibe!,
        "linux",
        { VIBE_HOME: "~/custom-vibe" },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, "custom-vibe"));
    expect(
      getDefaultPlatformRootDir(
        vibe!,
        "win32",
        { VIBE_HOME: "~\\custom-vibe" },
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\custom-vibe");
    expect(
      getDefaultPlatformRootDir(
        vibe!,
        "win32",
        { VIBE_HOME: "%USERPROFILE%\\vibe-alt" },
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\vibe-alt");

    // 3. POSIX 严禁展开 ~\relative，必须回退 ~/.vibe 且不得误判为已配置
    expect(
      getDefaultPlatformRootDir(
        vibe!,
        "darwin",
        { VIBE_HOME: "~\\relative-vibe" },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".vibe"));
    expect(
      getDefaultPlatformRootDir(
        vibe!,
        "linux",
        { VIBE_HOME: "~\\relative-vibe" },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".vibe"));
    expect(
      isPlatformRootConfigured(vibe!, path.join(fakeHome, ".vibe"), {
        environment: { VIBE_HOME: "~\\relative-vibe" },
        homeDir: fakeHome,
        targetPlatform: "darwin",
      }),
    ).toBe(false);

    // 4. 相对路径、NUL 字符、~other 前缀与普通文件均回退默认目录
    expect(
      getDefaultPlatformRootDir(
        vibe!,
        "darwin",
        { VIBE_HOME: "relative/vibe" },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".vibe"));
    expect(
      getDefaultPlatformRootDir(
        vibe!,
        "darwin",
        { VIBE_HOME: `${envDir}\0bad` },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".vibe"));
    expect(
      getDefaultPlatformRootDir(
        vibe!,
        "darwin",
        { VIBE_HOME: "~other/vibe" },
        fakeHome,
      ),
    ).toBe(path.join(fakeHome, ".vibe"));
    expect(
      resolveVibeHomeDir({
        targetPlatform: "darwin",
        environment: { VIBE_HOME: regularFile },
        homeDir: fakeHome,
      }),
    ).toBe(path.join(fakeHome, ".vibe"));
    expect(
      isPlatformRootConfigured(vibe!, path.join(fakeHome, ".vibe"), {
        environment: { VIBE_HOME: regularFile },
        homeDir: fakeHome,
        targetPlatform: "darwin",
      }),
    ).toBe(false);

    // 5. 注入式 isNonDirectoryPath 在跨平台（win32 模拟）上同样拒绝普通文件候选
    expect(
      resolveVibeHomeDirWithGuard({
        targetPlatform: "win32",
        environment: { VIBE_HOME: "D:\\vibe-file.txt" },
        homeDir: "C:\\Users\\demo",
        isNonDirectoryPath: (candidate) => candidate === "D:\\vibe-file.txt",
      }),
    ).toBe("C:\\Users\\demo\\.vibe");

    // 6. 软链 $VIBE_HOME 一律拒绝并回退 ~/.vibe
    if (process.platform !== "win32") {
      const symlinkRoot = path.join(sandbox, "vibe-symlink");
      fs.symlinkSync(envDir, symlinkRoot);
      expect(
        resolveVibeHomeDir({
          targetPlatform: process.platform,
          environment: { VIBE_HOME: symlinkRoot },
          homeDir: fakeHome,
        }),
      ).toBe(path.join(fakeHome, ".vibe"));
    }

    // 7. 全局规则路径与根解析保持单一真相来源
    expect(
      getDefaultPlatformGlobalRulePath(
        vibe!,
        "darwin",
        { VIBE_HOME: envDir },
        fakeHome,
      ),
    ).toBe(path.join(envDir, "AGENTS.md"));
    expect(
      getDefaultPlatformGlobalRulePath(
        vibe!,
        "win32",
        { VIBE_HOME: "D:\\vibe-home" },
        "C:\\Users\\demo",
      ),
    ).toBe("D:\\vibe-home\\AGENTS.md");
  });

  it("preserves literal $&/$1 characters during tilde and Windows env expansion and rejects Windows drive-relative \\path", () => {
    const vibe = getPlatformById("vibe");
    expect(vibe).toBeDefined();

    // 1. POSIX HOME 含 $& / $1 时，展开 ~/runtime 必须原样保留字面量，不得将 $& 解析为 ~
    expect(
      resolveVibeHomeDirWithGuard({
        targetPlatform: "darwin",
        environment: { VIBE_HOME: "~/runtime" },
        homeDir: "/tmp/user$&-$1",
        isNonDirectoryPath: () => false,
      }),
    ).toBe("/tmp/user$&-$1/runtime");

    // 2. Windows USERPROFILE / LOCALAPPDATA / APPDATA 含 $& 时同样原样保留
    expect(
      resolveVibeHomeDirWithGuard({
        targetPlatform: "win32",
        environment: {
          VIBE_HOME: "%LOCALAPPDATA%\\vibe-runtime",
          LOCALAPPDATA: "C:\\Users\\a$&b\\AppData\\Local",
        },
        homeDir: "C:\\Users\\a$&b",
        isNonDirectoryPath: () => false,
      }),
    ).toBe("C:\\Users\\a$&b\\AppData\\Local\\vibe-runtime");
    expect(
      resolveVibeHomeDirWithGuard({
        targetPlatform: "win32",
        environment: { VIBE_HOME: "~\\runtime" },
        homeDir: "C:\\Users\\a$&b",
        isNonDirectoryPath: () => false,
      }),
    ).toBe("C:\\Users\\a$&b\\runtime");

    // 3. Windows 拒绝无盘符驱动器相对路径（如 \currentdrive 或 /foo），允许带盘符绝对路径与 UNC 路径
    for (const driveRelative of ["\\currentdrive", "/unix-style", "C:no-slash"]) {
      expect(
        getDefaultPlatformRootDir(
          vibe!,
          "win32",
          { VIBE_HOME: driveRelative },
          "C:\\Users\\demo",
        ),
      ).toBe("C:\\Users\\demo\\.vibe");
      expect(
        isPlatformRootConfigured(vibe!, "C:\\Users\\demo\\.vibe", {
          environment: { VIBE_HOME: driveRelative },
          homeDir: "C:\\Users\\demo",
          targetPlatform: "win32",
        }),
      ).toBe(false);
    }

    expect(
      resolveVibeHomeDirWithGuard({
        targetPlatform: "win32",
        environment: { VIBE_HOME: "\\\\fileserver\\share\\vibe" },
        homeDir: "C:\\Users\\demo",
        isNonDirectoryPath: () => false,
      }),
    ).toBe("\\\\fileserver\\share\\vibe");
  });

  it("keeps vibe honestly excluded from MCP presets/targets and blocks mcpRelativePath overrides", async () => {
    const vibe = getPlatformById("vibe");
    expect(vibe).toBeDefined();

    expect(
      getMcpTargetPresets().find((preset) => preset.id === "vibe"),
    ).toBeUndefined();
    expect(RULE_PLATFORM_ORDER).toContain("vibe");
    expect(KNOWN_RULE_FILE_TEMPLATES["vibe-global"]).toMatchObject({
      id: "vibe-global",
      platformId: "vibe",
      name: "AGENTS.md",
      group: "assistant",
    });

    const sandbox = createTempDir("vibe-no-mcp-");
    const dataDir = path.join(sandbox, "data");
    const fakeHome = path.join(sandbox, "home");
    const envDir = path.join(sandbox, "vibe-env");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(envDir, { recursive: true });

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = initDatabase(dbPath);
    const repo = new AgentSettingsRepository(db);

    expect(() =>
      repo.setBuiltinOverride(
        "vibe",
        { mcpRelativePath: "custom-mcp.json" },
        new Set(["vibe"]),
      ),
    ).toThrow(/mcpRelativePath/);

    const inventory = await buildCliManagedAgentInventory(
      [vibe!],
      {
        customAgents: [],
        disabledPlatformIds: [],
        builtinAgentOverrides: {
          vibe: { mcpRelativePath: "stale-legacy-mcp.json" },
        },
        agentIdentityPreferences: undefined,
      },
      {
        platform: "darwin",
        environment: { HOME: fakeHome, VIBE_HOME: envDir },
        pathExists: async () => true,
      },
    );
    expect(inventory).toHaveLength(1);
    expect(inventory[0].paths.root).toBe(envDir);
    expect(inventory[0].paths.skills).toBe(path.join(envDir, "skills"));
    expect(inventory[0].paths.rules).toBe(path.join(envDir, "AGENTS.md"));
    expect(inventory[0].paths.mcp).toBeUndefined();
    expect(inventory[0].paths.configFiles).toEqual([
      path.join(envDir, "config.toml"),
      path.join(envDir, "AGENTS.md"),
    ]);

    const directSummary = buildManagedAgents({
      platforms: [vibe!],
      detectedPlatformIds: ["vibe"],
      pinnedPlatformIds: [],
      builtinOverrides: {
        vibe: { mcpRelativePath: "forced-mcp.json" },
      },
      osKey: "darwin",
    })[0];
    expect(directSummary.paths.mcp).toBeUndefined();
  });

  it("supports vibe-global (AGENTS.md) Rules with symlink/read-only/invalid-UTF-8 protection and isolated <vibeHome>/skills distribution", async () => {
    const sandbox = createTempDir("vibe-rules-skills-");
    const dataDir = path.join(sandbox, "user-data");
    const fakeHome = path.join(sandbox, "home");
    const vibeRoot = path.join(sandbox, "vibe-home");
    const vibeSkillsDir = path.join(vibeRoot, "skills");
    const sharedAgentsSkills = path.join(fakeHome, ".agents", "skills");
    const localRepoRoot = path.join(sandbox, "managed-skills");
    const sourceSkillDir = path.join(localRepoRoot, "vibe-helper");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(vibeSkillsDir, { recursive: true });
    fs.mkdirSync(sharedAgentsSkills, { recursive: true });
    fs.mkdirSync(sourceSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(sharedAgentsSkills, "keep-me.txt"),
      "shared-untouched\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(sourceSkillDir, "SKILL.md"),
      "---\nname: vibe-helper\ndescription: Vibe Skill\n---\n# Vibe\n",
      "utf8",
    );

    const originalHome = process.env.HOME;
    const originalVibeHome = process.env.VIBE_HOME;
    process.env.HOME = fakeHome;
    process.env.VIBE_HOME = vibeRoot;

    try {
      configureRuntimePaths({ userDataPath: dataDir });
      const dbPath = getDatabasePath();
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      initDatabase(dbPath);

      const rulePath = path.join(vibeRoot, "AGENTS.md");
      fs.writeFileSync(rulePath, "# Initial Vibe Rules\n", "utf8");

      const descriptors = await coreRulesWorkspaceService.scanRuleDescriptors();
      const vibeDesc = descriptors.find((item) => item.id === "vibe-global");
      expect(vibeDesc).toMatchObject({
        id: "vibe-global",
        platformId: "vibe",
        name: "AGENTS.md",
        path: rulePath,
        exists: true,
        syncStatus: "synced",
      });

      const saved = await coreRulesWorkspaceService.saveRuleContent(
        "vibe-global",
        "# Updated Vibe Rules\n- Keep diffs small.\n",
      );
      expect(saved.syncStatus).toBe("synced");
      expect(fs.readFileSync(rulePath, "utf8")).toBe(
        "# Updated Vibe Rules\n- Keep diffs small.\n",
      );

      // 只读 0444 文件 fail-closed 拒写且不损原文
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        fs.chmodSync(rulePath, 0o444);
        try {
          const readonlyResult = await coreRulesWorkspaceService.saveRuleContent(
            "vibe-global",
            "# Should Fail\n",
          );
          expect(readonlyResult.syncStatus).toBe("sync-error");
          expect(fs.readFileSync(rulePath, "utf8")).toBe(
            "# Updated Vibe Rules\n- Keep diffs small.\n",
          );
        } finally {
          fs.chmodSync(rulePath, 0o644);
        }
      }

      // 非法 UTF-8 字节 fail-closed：不读取损坏外部正文，标记为 sync-error
      fs.writeFileSync(rulePath, Buffer.from([0xff, 0xfe, 0x00, 0x80]));
      const invalidUtf8Read =
        await coreRulesWorkspaceService.readRuleContent("vibe-global");
      expect(invalidUtf8Read.syncStatus).toBe("sync-error");
      expect(invalidUtf8Read.targetContent).toBeUndefined();

      // 软链 AGENTS.md fail-closed 拒部署且不改写外部目标
      if (process.platform !== "win32") {
        const outsideFile = path.join(sandbox, "outside-rule.md");
        fs.writeFileSync(outsideFile, "DO NOT TOUCH\n", "utf8");
        fs.unlinkSync(rulePath);
        fs.symlinkSync(outsideFile, rulePath);
        await expect(
          coreRulesWorkspaceService.deployRuleContent("vibe-global"),
        ).rejects.toThrow();
        expect(fs.readFileSync(outsideFile, "utf8")).toBe("DO NOT TOUCH\n");
        fs.unlinkSync(rulePath);
      }

      // Skills 分发与卸载隔离于 <vibeHome>/skills，不触碰 ~/.agents/skills
      const vibe = getPlatformById("vibe")!;
      const skillService = createSkillPlatformService({
        getSupportedPlatforms: () => [vibe],
        getPlatformRootDir: () => vibeRoot,
        getPlatformSkillsDir: () => vibeSkillsDir,
        saveContentToLocalRepo: async () => sourceSkillDir,
        getSkillsDirAccessor: () => localRepoRoot,
        initSkillsDir: async () => undefined,
      });

      await skillService.installSkillMd(
        "vibe-helper",
        "---\nname: vibe-helper\ndescription: Vibe Skill\n---\n# Vibe\n",
        "vibe",
      );
      expect(
        fs.existsSync(path.join(vibeSkillsDir, "vibe-helper", "SKILL.md")),
      ).toBe(true);

      await skillService.uninstallSkillMd("vibe-helper", "vibe");
      expect(fs.existsSync(path.join(vibeSkillsDir, "vibe-helper"))).toBe(
        false,
      );
      expect(
        fs.readFileSync(path.join(sharedAgentsSkills, "keep-me.txt"), "utf8"),
      ).toBe("shared-untouched\n");
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
      if (originalVibeHome === undefined) {
        delete process.env.VIBE_HOME;
      } else {
        process.env.VIBE_HOME = originalVibeHome;
      }
    }
  });
});
