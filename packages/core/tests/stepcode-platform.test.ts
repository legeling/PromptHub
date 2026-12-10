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
  configureRuntimePaths,
  coreRulesWorkspaceService,
  getDatabasePath,
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  isPlatformRootConfigured,
  resetRuntimePaths,
  resolveStepCodeAgentDir,
  resolveStepCodeConfigDir,
  resolveStepCodePaths,
  resolveStepCodePathsWithGuard,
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

describe("Wave 5 StepCode independent built-in platform", () => {
  it("resolves $STEP_CODING_AGENT_DIR > $STEPCODE_CONFIG_DIR (abs or safe relative) > ~/.stepcode with strict security guards", () => {
    const stepcode = getPlatformById("stepcode");
    expect(stepcode).toBeDefined();

    const sandbox = createTempDir("stepcode-root-");
    const fakeHome = path.join(sandbox, "home");
    const customParent = path.join(sandbox, "custom-parent");
    const customAgentDir = path.join(customParent, "my-step-agent");
    const customConfigDir = path.join(sandbox, "custom-stepcode-config");
    const regularFile = path.join(sandbox, "not-a-dir");
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(customAgentDir, { recursive: true });
    fs.mkdirSync(customConfigDir, { recursive: true });
    fs.writeFileSync(regularFile, "plain-file\n", "utf8");

    // 1. 默认目录：macOS/Linux ~/.stepcode (+ agent/)，Windows %USERPROFILE%\.stepcode (+ agent\)
    expect(getDefaultPlatformRootDir(stepcode!, "darwin", {}, fakeHome)).toBe(
      path.join(fakeHome, ".stepcode"),
    );
    expect(getDefaultPlatformRootDir(stepcode!, "linux", {}, fakeHome)).toBe(
      path.join(fakeHome, ".stepcode"),
    );
    expect(
      getDefaultPlatformRootDir(stepcode!, "win32", {}, "C:\\Users\\demo"),
    ).toBe("C:\\Users\\demo\\.stepcode");
    expect(
      getDefaultPlatformGlobalRulePath(stepcode!, "darwin", {}, fakeHome),
    ).toBe(path.join(fakeHome, ".stepcode", "agent", "AGENTS.md"));
    expect(
      getDefaultPlatformGlobalRulePath(
        stepcode!,
        "win32",
        {},
        "C:\\Users\\demo",
      ),
    ).toBe("C:\\Users\\demo\\.stepcode\\agent\\AGENTS.md");

    // 2. 优先级：$STEP_CODING_AGENT_DIR > $STEPCODE_CONFIG_DIR > 默认
    const fromAgentEnv = resolveStepCodePaths({
      targetPlatform: "darwin",
      environment: {
        STEP_CODING_AGENT_DIR: customAgentDir,
        STEPCODE_CONFIG_DIR: customConfigDir,
      },
      homeDir: fakeHome,
    });
    expect(fromAgentEnv).toEqual({
      configDir: customParent,
      agentDir: customAgentDir,
      source: "step-coding-agent-dir",
    });
    expect(
      getDefaultPlatformRootDir(
        stepcode!,
        "darwin",
        {
          STEP_CODING_AGENT_DIR: customAgentDir,
          STEPCODE_CONFIG_DIR: customConfigDir,
        },
        fakeHome,
      ),
    ).toBe(customParent);
    expect(
      getDefaultPlatformGlobalRulePath(
        stepcode!,
        "darwin",
        {
          STEP_CODING_AGENT_DIR: customAgentDir,
          STEPCODE_CONFIG_DIR: customConfigDir,
        },
        fakeHome,
      ),
    ).toBe(path.join(customAgentDir, "AGENTS.md"));

    // 3. $STEPCODE_CONFIG_DIR 同时支持严格绝对路径与安全相对名（拼于 home 下）
    expect(
      resolveStepCodePaths({
        targetPlatform: "darwin",
        environment: { STEPCODE_CONFIG_DIR: customConfigDir },
        homeDir: fakeHome,
      }),
    ).toEqual({
      configDir: customConfigDir,
      agentDir: path.join(customConfigDir, "agent"),
      source: "stepcode-config-dir",
    });
    expect(
      resolveStepCodePaths({
        targetPlatform: "darwin",
        environment: { STEPCODE_CONFIG_DIR: ".my-stepcode" },
        homeDir: fakeHome,
      }),
    ).toEqual({
      configDir: path.join(fakeHome, ".my-stepcode"),
      agentDir: path.join(fakeHome, ".my-stepcode", "agent"),
      source: "stepcode-config-dir",
    });
    expect(
      resolveStepCodePaths({
        targetPlatform: "win32",
        environment: { STEPCODE_CONFIG_DIR: ".my-stepcode" },
        homeDir: "C:\\Users\\demo",
      }),
    ).toEqual({
      configDir: "C:\\Users\\demo\\.my-stepcode",
      agentDir: "C:\\Users\\demo\\.my-stepcode\\agent",
      source: "stepcode-config-dir",
    });

    // 4. $& / $1 字符不被 String.replace 误解析
    const dollarHome = "/tmp/user$&-step-$1";
    expect(
      resolveStepCodePathsWithGuard({
        targetPlatform: "darwin",
        environment: { STEP_CODING_AGENT_DIR: "~/step-runtime/agent-x" },
        homeDir: dollarHome,
      }),
    ).toEqual({
      configDir: `${dollarHome}/step-runtime`,
      agentDir: `${dollarHome}/step-runtime/agent-x`,
      source: "step-coding-agent-dir",
    });
    expect(
      resolveStepCodePathsWithGuard({
        targetPlatform: "win32",
        environment: {
          STEP_CODING_AGENT_DIR: "%USERPROFILE%\\step-custom\\agent",
        },
        homeDir: "C:\\Users\\demo$&1",
      }),
    ).toEqual({
      configDir: "C:\\Users\\demo$&1\\step-custom",
      agentDir: "C:\\Users\\demo$&1\\step-custom\\agent",
      source: "step-coding-agent-dir",
    });

    // 5. 非法 $STEP_CODING_AGENT_DIR（相对路径、~/../ 穿越、POSIX ~\、普通文件、NUL）安全跳过回退至 $STEPCODE_CONFIG_DIR
    for (const invalidAgentDir of [
      "relative/agent",
      "~/../sibling",
      "~/a/../../sibling",
      "~\\relative\\agent",
      regularFile,
      `${customAgentDir}\0bad`,
    ]) {
      expect(
        resolveStepCodeConfigDir({
          targetPlatform: "darwin",
          environment: {
            STEP_CODING_AGENT_DIR: invalidAgentDir,
            STEPCODE_CONFIG_DIR: ".fallback-stepcode",
          },
          homeDir: fakeHome,
        }),
      ).toBe(path.join(fakeHome, ".fallback-stepcode"));
    }

    // 5b. $STEP_CODING_AGENT_DIR 为 ~/../sibling 时单独校验回退默认且 isPlatformRootConfigured 为 false
    for (const tildeEscape of ["~/../sibling", "~/nested/../../sibling"]) {
      const env = { STEP_CODING_AGENT_DIR: tildeEscape };
      const resolvedRoot = resolveStepCodeConfigDir({
        targetPlatform: "darwin",
        environment: env,
        homeDir: fakeHome,
      });
      expect(resolvedRoot).toBe(path.join(fakeHome, ".stepcode"));
      expect(
        isPlatformRootConfigured(stepcode!, resolvedRoot, {
          targetPlatform: "darwin",
          environment: env,
          homeDir: fakeHome,
        }),
      ).toBe(false);
    }

    // 6. 非法 $STEPCODE_CONFIG_DIR（.. 穿越、~/../ 穿越、.、POSIX ~\、普通文件、NUL）安全回退默认且不误标 configured
    for (const invalidConfigDir of [
      "../escape",
      "nested/../../escape",
      "~/../sibling",
      "~/a/../../sibling",
      ".",
      "~\\relative-stepcode",
      regularFile,
      `${customConfigDir}\0bad`,
    ]) {
      const env = { STEPCODE_CONFIG_DIR: invalidConfigDir };
      const resolvedRoot = resolveStepCodeConfigDir({
        targetPlatform: "darwin",
        environment: env,
        homeDir: fakeHome,
      });
      expect(resolvedRoot).toBe(path.join(fakeHome, ".stepcode"));
      expect(
        isPlatformRootConfigured(stepcode!, resolvedRoot, {
          targetPlatform: "darwin",
          environment: env,
          homeDir: fakeHome,
        }),
      ).toBe(false);
    }

    // 7. Windows 拒绝无盘符驱动器相对路径（\foo、/foo、C:foo）与 ~\..\sibling 波浪号穿越
    for (const badWinPath of [
      "\\currentdrive",
      "/posix-on-win",
      "C:relative",
      "~\\..\\sibling",
    ]) {
      const env = {
        STEP_CODING_AGENT_DIR: badWinPath,
        STEPCODE_CONFIG_DIR: badWinPath,
      };
      const winRoot = resolveStepCodeConfigDir({
        targetPlatform: "win32",
        environment: env,
        homeDir: "C:\\Users\\demo",
      });
      expect(winRoot).toBe("C:\\Users\\demo\\.stepcode");
      expect(
        isPlatformRootConfigured(stepcode!, winRoot, {
          targetPlatform: "win32",
          environment: env,
          homeDir: "C:\\Users\\demo",
        }),
      ).toBe(false);
    }
    expect(
      resolveStepCodePathsWithGuard({
        targetPlatform: "win32",
        environment: {
          STEP_CODING_AGENT_DIR: "\\\\fileserver\\share\\step\\agent",
        },
        homeDir: "C:\\Users\\demo",
      }),
    ).toEqual({
      configDir: "\\\\fileserver\\share\\step",
      agentDir: "\\\\fileserver\\share\\step\\agent",
      source: "step-coding-agent-dir",
    });

    // 8. 符号链接拒绝回退默认
    if (process.platform !== "win32") {
      const symlinkDir = path.join(sandbox, "symlink-agent");
      fs.symlinkSync(customAgentDir, symlinkDir);
      expect(
        resolveStepCodeAgentDir({
          targetPlatform: "darwin",
          environment: { STEP_CODING_AGENT_DIR: symlinkDir },
          homeDir: fakeHome,
        }),
      ).toBe(path.join(fakeHome, ".stepcode", "agent"));
    }

    // 9. 显式 rootOverride 下规则路径为 <rootOverride>/agent/AGENTS.md
    const explicitOverride = path.join(sandbox, "explicit-override");
    expect(
      getDefaultPlatformGlobalRulePath(
        stepcode!,
        "darwin",
        { STEP_CODING_AGENT_DIR: customAgentDir },
        fakeHome,
        explicitOverride,
      ),
    ).toBe(path.join(explicitOverride, "agent", "AGENTS.md"));
  });

  it("enforces honest skillsSupported=false and mcpSupported=false contracts across presets, repository, inventory, and skill service", async () => {
    const stepcode = getPlatformById("stepcode");
    expect(stepcode).toBeDefined();
    expect(RULE_PLATFORM_ORDER).toContain("stepcode");
    expect(KNOWN_RULE_FILE_TEMPLATES["stepcode-global"]).toMatchObject({
      id: "stepcode-global",
      platformId: "stepcode",
      name: "AGENTS.md",
      group: "assistant",
    });

    const sandbox = createTempDir("stepcode-contract-");
    const dataDir = path.join(sandbox, "user-data");
    const fakeHome = path.join(sandbox, "home");
    const customParent = path.join(sandbox, "step-home");
    const customAgentDir = path.join(customParent, "custom-agent");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(customAgentDir, { recursive: true });

    // 1. MCP 预设中严禁出现 stepcode
    const presets = getMcpTargetPresets(fakeHome, "darwin", {
      STEP_CODING_AGENT_DIR: customAgentDir,
    });
    expect(presets.some((preset) => preset.id === "stepcode")).toBe(false);

    // 2. Repository 层直接拒绝为 stepcode 写入 mcpRelativePath 或 skillsRelativePath
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = getDatabasePath();
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = initDatabase(dbPath);
    const repo = new AgentSettingsRepository(db);
    const builtinIds = new Set(["stepcode"]);
    expect(() =>
      repo.setBuiltinOverride(
        "stepcode",
        { mcpRelativePath: "mcp.json" },
        builtinIds,
      ),
    ).toThrow(/MCP/);
    expect(() =>
      repo.setBuiltinOverride(
        "stepcode",
        { skillsRelativePath: "skills" },
        builtinIds,
      ),
    ).toThrow(/Skills/);

    // 3. Inventory 正确回传 customAgentDir 下的 AGENTS.md 与 configFiles，且 skills="" / mcp=undefined
    const inventory = await buildCliManagedAgentInventory(
      [stepcode!],
      repo.read(),
      {
        platform: "darwin",
        environment: {
          HOME: fakeHome,
          STEP_CODING_AGENT_DIR: customAgentDir,
        },
        pathExists: async (candidate) => candidate === customParent,
      },
    );
    expect(inventory).toHaveLength(1);
    const entry = inventory[0];
    expect(entry.paths.root).toBe(customParent);
    expect(entry.paths.skills).toBe("");
    expect(entry.paths.mcp).toBeUndefined();
    expect(entry.paths.rules).toBe(path.join(customAgentDir, "AGENTS.md"));
    expect(entry.paths.configFiles).toEqual([
      path.join(customParent, "config.toml"),
      path.join(customParent, "models.json"),
      path.join(customAgentDir, "AGENTS.md"),
    ]);

    // 4. Skill 平台服务对 skillsSupported=false 平台 fail-closed 拒写
    const localRepoRoot = path.join(sandbox, "managed-skills");
    const sourceSkillDir = path.join(localRepoRoot, "demo-skill");
    fs.mkdirSync(sourceSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(sourceSkillDir, "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo\n---\n# Demo\n",
      "utf8",
    );
    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [stepcode!],
      getPlatformRootDir: () => customParent,
      getPlatformSkillsDir: () => {
        throw new Error("StepCode does not support local Skills");
      },
      saveContentToLocalRepo: async () => sourceSkillDir,
      getSkillsDirAccessor: () => localRepoRoot,
      initSkillsDir: async () => undefined,
    });
    await expect(
      skillService.installSkillMd(
        "demo-skill",
        "---\nname: demo-skill\ndescription: Demo\n---\n# Demo\n",
        "stepcode",
      ),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(customParent, "demo-skill"))).toBe(false);
  });

  it("supports stepcode-global Rules (<agentDir>/AGENTS.md) with AGENTS.override.md hint and read-only/UTF-8/symlink guards", async () => {
    const sandbox = createTempDir("stepcode-rules-");
    const dataDir = path.join(sandbox, "user-data");
    const fakeHome = path.join(sandbox, "home");
    const stepParent = path.join(sandbox, "step-root");
    const stepAgentDir = path.join(stepParent, "custom-agent");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(stepAgentDir, { recursive: true });

    const originalHome = process.env.HOME;
    const originalStepAgentDir = process.env.STEP_CODING_AGENT_DIR;
    const originalStepConfigDir = process.env.STEPCODE_CONFIG_DIR;
    process.env.HOME = fakeHome;
    process.env.STEP_CODING_AGENT_DIR = stepAgentDir;
    delete process.env.STEPCODE_CONFIG_DIR;

    try {
      configureRuntimePaths({ userDataPath: dataDir });
      const dbPath = getDatabasePath();
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      initDatabase(dbPath);

      const rulePath = path.join(stepAgentDir, "AGENTS.md");
      const overridePath = path.join(stepAgentDir, "AGENTS.override.md");
      fs.writeFileSync(rulePath, "# Initial StepCode Rules\n", "utf8");

      // 无 AGENTS.override.md 时不填充覆盖提醒
      const beforeDescriptors =
        await coreRulesWorkspaceService.scanRuleDescriptors();
      const beforeStep = beforeDescriptors.find(
        (item) => item.id === "stepcode-global",
      );
      expect(beforeStep).toMatchObject({
        id: "stepcode-global",
        platformId: "stepcode",
        name: "AGENTS.md",
        path: rulePath,
        exists: true,
        syncStatus: "synced",
      });
      expect(beforeStep?.overrideRulePath).toBeUndefined();
      expect(beforeStep?.overriddenByFileName).toBeUndefined();

      // 存在非软链 AGENTS.override.md 时自动填充覆盖提醒
      fs.writeFileSync(overridePath, "# Override StepCode Rules\n", "utf8");
      const withOverrideDescriptors =
        await coreRulesWorkspaceService.scanRuleDescriptors();
      const withOverride = withOverrideDescriptors.find(
        (item) => item.id === "stepcode-global",
      );
      expect(withOverride?.overrideRulePath).toBe(overridePath);
      expect(withOverride?.overriddenByFileName).toBe("AGENTS.override.md");

      const detail =
        await coreRulesWorkspaceService.readRuleContent("stepcode-global");
      expect(detail.overrideRulePath).toBe(overridePath);
      expect(detail.overriddenByFileName).toBe("AGENTS.override.md");

      // 软链 AGENTS.override.md 必须忽略
      if (process.platform !== "win32") {
        const outsideOverride = path.join(sandbox, "outside-override.md");
        fs.writeFileSync(outsideOverride, "# Outside\n", "utf8");
        fs.unlinkSync(overridePath);
        fs.symlinkSync(outsideOverride, overridePath);
        const symlinkOverrideDetail =
          await coreRulesWorkspaceService.readRuleContent("stepcode-global");
        expect(symlinkOverrideDetail.overrideRulePath).toBeUndefined();
        expect(symlinkOverrideDetail.overriddenByFileName).toBeUndefined();
        fs.unlinkSync(overridePath);
      } else {
        fs.unlinkSync(overridePath);
      }

      // 正常保存
      const saved = await coreRulesWorkspaceService.saveRuleContent(
        "stepcode-global",
        "# Updated StepCode Rules\n",
      );
      expect(saved.syncStatus).toBe("synced");
      expect(fs.readFileSync(rulePath, "utf8")).toBe(
        "# Updated StepCode Rules\n",
      );

      // 只读 0444 拒写
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        fs.chmodSync(rulePath, 0o444);
        try {
          const readonlyResult =
            await coreRulesWorkspaceService.saveRuleContent(
              "stepcode-global",
              "# Blocked\n",
            );
          expect(readonlyResult.syncStatus).toBe("sync-error");
          expect(fs.readFileSync(rulePath, "utf8")).toBe(
            "# Updated StepCode Rules\n",
          );
        } finally {
          fs.chmodSync(rulePath, 0o644);
        }
      }

      // 非法 UTF-8 拒读
      fs.writeFileSync(rulePath, Buffer.from([0xff, 0xfe, 0x00, 0x80]));
      const invalidRead =
        await coreRulesWorkspaceService.readRuleContent("stepcode-global");
      expect(invalidRead.syncStatus).toBe("sync-error");
      expect(invalidRead.targetContent).toBeUndefined();

      // 软链目标拒写且不损外部文件
      if (process.platform !== "win32") {
        const outsideFile = path.join(sandbox, "outside-stepcode-rule.md");
        fs.writeFileSync(outsideFile, "OUTSIDE\n", "utf8");
        fs.unlinkSync(rulePath);
        fs.symlinkSync(outsideFile, rulePath);
        await expect(
          coreRulesWorkspaceService.deployRuleContent("stepcode-global"),
        ).rejects.toThrow();
        expect(fs.readFileSync(outsideFile, "utf8")).toBe("OUTSIDE\n");
        fs.unlinkSync(rulePath);
      }
    } finally {
      if (originalHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = originalHome;
      }
      if (originalStepAgentDir === undefined) {
        delete process.env.STEP_CODING_AGENT_DIR;
      } else {
        process.env.STEP_CODING_AGENT_DIR = originalStepAgentDir;
      }
      if (originalStepConfigDir === undefined) {
        delete process.env.STEPCODE_CONFIG_DIR;
      } else {
        process.env.STEPCODE_CONFIG_DIR = originalStepConfigDir;
      }
    }
  });
});
