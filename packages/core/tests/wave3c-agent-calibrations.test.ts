import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  buildCliManagedAgentInventory,
  configureRuntimePaths,
  createRulesWorkspaceService,
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  getMcpTargetPresets,
  getRulesDir,
  resetRuntimePaths,
  resolveEnvironmentMcpFilePath,
  RuleDB,
} from "../src";
import { collectSkillDirsStrict } from "../src/skills/directory-discovery";
import type { AgentManagementSettings } from "../src/agent-management/agent-settings-repository";

function createEmptyAgentSettings(): AgentManagementSettings {
  return {
    builtinAgentOverrides: {},
    customAgents: [],
    disabledPlatformIds: [],
    agentIdentityPreferences: {},
  };
}

const temporaryRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(dir);
  return dir;
}

afterEach(() => {
  closeDatabase();
  resetRuntimePaths();
  while (temporaryRoots.length > 0) {
    const dir = temporaryRoots.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Wave 3C-1 Core calibrations (Cline MCP env, Codex/Pi override, Hermes SOUL.md)", () => {
  it("resolves CLINE_MCP_SETTINGS_PATH across Core presets and CLI inventory with symlink/invalid fallback", async () => {
    const sandbox = createTempDir("wave3c-cline-");
    const homeDir = path.join(sandbox, "home");
    const customDir = path.join(sandbox, "custom-cline");
    const customMcpPath = path.join(customDir, "cline_mcp_settings.json");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(customDir, { recursive: true });

    const cline = getPlatformById("cline");
    expect(cline).toBeDefined();
    expect(cline?.mcpPathEnvironmentVariable).toBe("CLINE_MCP_SETTINGS_PATH");

    const defaultMcpPath = path.join(
      homeDir,
      ".cline",
      "data",
      "settings",
      "cline_mcp_settings.json",
    );

    const validEnv = {
      HOME: homeDir,
      CLINE_MCP_SETTINGS_PATH: customMcpPath,
    };
    expect(resolveEnvironmentMcpFilePath(cline!, validEnv, homeDir)).toBe(
      customMcpPath,
    );
    const validPresets = getMcpTargetPresets(
      homeDir,
      process.platform,
      validEnv,
    );
    expect(validPresets.find((entry) => entry.id === "cline")?.path).toBe(
      customMcpPath,
    );

    const cliAgents = await buildCliManagedAgentInventory(
      [cline!],
      createEmptyAgentSettings(),
      { environment: validEnv },
    );
    expect(cliAgents[0]?.paths.mcp).toBe(customMcpPath);

    // 显式保存的 mcpRelativePath 覆盖项优先于环境变量
    const overriddenPresets = getMcpTargetPresets(
      homeDir,
      process.platform,
      validEnv,
      { cline: { mcpRelativePath: "override/mcp.json" } },
    );
    expect(overriddenPresets.find((entry) => entry.id === "cline")?.path).toBe(
      path.join(homeDir, ".cline", "override", "mcp.json"),
    );

    // 空串、相对路径与目录目标均安全回退默认路径
    for (const invalidValue of [
      "",
      "   ",
      "relative/cline_mcp_settings.json",
      customDir,
    ]) {
      const invalidEnv = {
        HOME: homeDir,
        CLINE_MCP_SETTINGS_PATH: invalidValue,
      };
      expect(
        resolveEnvironmentMcpFilePath(cline!, invalidEnv, homeDir),
      ).toBeNull();
      const presets = getMcpTargetPresets(
        homeDir,
        process.platform,
        invalidEnv,
      );
      expect(presets.find((entry) => entry.id === "cline")?.path).toBe(
        defaultMcpPath,
      );
    }

    if (process.platform !== "win32") {
      // 末级悬空软链与祖先目录软链均 fail-closed 回退默认路径
      const danglingLink = path.join(customDir, "dangling-mcp.json");
      fs.symlinkSync(path.join(sandbox, "missing.json"), danglingLink);
      expect(
        resolveEnvironmentMcpFilePath(
          cline!,
          { HOME: homeDir, CLINE_MCP_SETTINGS_PATH: danglingLink },
          homeDir,
        ),
      ).toBeNull();

      const linkedAncestor = path.join(sandbox, "linked-dir");
      fs.symlinkSync(customDir, linkedAncestor);
      const throughAncestorLink = path.join(
        linkedAncestor,
        "cline_mcp_settings.json",
      );
      expect(
        resolveEnvironmentMcpFilePath(
          cline!,
          { HOME: homeDir, CLINE_MCP_SETTINGS_PATH: throughAncestorLink },
          homeDir,
        ),
      ).toBeNull();
    }
  });

  it("populates overrideRulePath and overriddenByFileName for Codex and Pi only when non-symlink AGENTS.override.md exists", async () => {
    const sandbox = createTempDir("wave3c-override-");
    const homeDir = path.join(sandbox, "home");
    const dataDir = path.join(sandbox, "data");
    const codexDir = path.join(homeDir, ".codex");
    const piDir = path.join(homeDir, ".pi", "agent");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(piDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    fs.writeFileSync(path.join(codexDir, "AGENTS.md"), "# Codex Base\n", "utf8");
    fs.writeFileSync(path.join(piDir, "AGENTS.md"), "# Pi Base\n", "utf8");

    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = path.join(dataDir, "prompthub.db");
    const db = initDatabase(dbPath);
    const service = createRulesWorkspaceService({
      getRulesDir,
      createRuleDb: () => new RuleDB(db),
      getPlatformRootDir: (platform) =>
        getDefaultPlatformRootDir(platform, process.platform, {}, homeDir),
      getPlatformGlobalRulePath: (platform) =>
        getDefaultPlatformGlobalRulePath(
          platform,
          process.platform,
          {},
          homeDir,
        ),
    });

    // 无 AGENTS.override.md 时不填充覆盖元数据
    const beforeScan = await service.scanRuleDescriptors();
    const codexBefore = beforeScan.find((item) => item.id === "codex-global");
    const piBefore = beforeScan.find((item) => item.id === "pi-global");
    expect(codexBefore?.overrideRulePath).toBeUndefined();
    expect(codexBefore?.overriddenByFileName).toBeUndefined();
    expect(piBefore?.overrideRulePath).toBeUndefined();
    expect(piBefore?.overriddenByFileName).toBeUndefined();

    // 存在真实非软链 AGENTS.override.md 时在 scan 与 detail 中均如实填充
    const codexOverride = path.join(codexDir, "AGENTS.override.md");
    const piOverride = path.join(piDir, "AGENTS.override.md");
    fs.writeFileSync(codexOverride, "# Codex Override\n", "utf8");
    fs.writeFileSync(piOverride, "# Pi Override\n", "utf8");

    const afterScan = await service.scanRuleDescriptors();
    const codexAfter = afterScan.find((item) => item.id === "codex-global");
    const piAfter = afterScan.find((item) => item.id === "pi-global");
    expect(codexAfter?.overrideRulePath).toBe(codexOverride);
    expect(codexAfter?.overriddenByFileName).toBe("AGENTS.override.md");
    expect(piAfter?.overrideRulePath).toBe(piOverride);
    expect(piAfter?.overriddenByFileName).toBe("AGENTS.override.md");

    const codexDetail = await service.readRuleContent("codex-global");
    expect(codexDetail.overrideRulePath).toBe(codexOverride);
    expect(codexDetail.overriddenByFileName).toBe("AGENTS.override.md");

    // 符号链接或目录形式的 AGENTS.override.md 必须忽略
    if (process.platform !== "win32") {
      fs.rmSync(codexOverride);
      const outside = path.join(sandbox, "outside-override.md");
      fs.writeFileSync(outside, "# Outside\n", "utf8");
      fs.symlinkSync(outside, codexOverride);

      fs.rmSync(piOverride);
      fs.mkdirSync(piOverride);

      const symlinkScan = await service.scanRuleDescriptors();
      const codexLinked = symlinkScan.find((item) => item.id === "codex-global");
      const piDirEntry = symlinkScan.find((item) => item.id === "pi-global");
      expect(codexLinked?.overrideRulePath).toBeUndefined();
      expect(codexLinked?.overriddenByFileName).toBeUndefined();
      expect(piDirEntry?.overrideRulePath).toBeUndefined();
      expect(piDirEntry?.overriddenByFileName).toBeUndefined();

      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        // AGENTS.override.md 自身 chmod 000 不可读时也必须安全忽略（目录仍可读）
        const unreadableOverride = path.join(piDir, "AGENTS.override.md");
        fs.rmSync(unreadableOverride, { recursive: true, force: true });
        fs.writeFileSync(unreadableOverride, "# Unreadable Override\n", "utf8");
        fs.chmodSync(unreadableOverride, 0o000);
        try {
          const unreadableFileScan = await service.scanRuleDescriptors();
          const piUnreadable = unreadableFileScan.find(
            (item) => item.id === "pi-global",
          );
          expect(piUnreadable?.overrideRulePath).toBeUndefined();
          expect(piUnreadable?.overriddenByFileName).toBeUndefined();
        } finally {
          fs.chmodSync(unreadableOverride, 0o644);
        }

        fs.chmodSync(codexDir, 0o000);
        try {
          const unreadableScan = await service.scanRuleDescriptors();
          const codexUnreadable = unreadableScan.find(
            (item) => item.id === "codex-global",
          );
          expect(codexUnreadable?.overrideRulePath).toBeUndefined();
          expect(codexUnreadable?.overriddenByFileName).toBeUndefined();
        } finally {
          fs.chmodSync(codexDir, 0o755);
        }
      }
    }
  });

  it("discovers missing hermes-global when HERMES_HOME has config.yaml, supports first-time SOUL.md creation, and refuses symlink writes", async () => {
    const sandbox = createTempDir("wave3c-hermes-");
    const homeDir = path.join(sandbox, "home");
    const dataDir = path.join(sandbox, "data");
    const hermesHome = path.join(sandbox, "hermes-home");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(hermesHome, { recursive: true });

    const hermes = getPlatformById("hermes");
    expect(hermes).toBeDefined();
    expect(
      getDefaultPlatformRootDir(
        hermes!,
        "win32",
        { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
        "C:\\Users\\Alice",
      ),
    ).toBe("C:\\Users\\Alice\\AppData\\Local\\hermes");

    const env = { HOME: homeDir, HERMES_HOME: hermesHome };
    configureRuntimePaths({ userDataPath: dataDir });
    const dbPath = path.join(dataDir, "prompthub.db");
    const db = initDatabase(dbPath);
    const service = createRulesWorkspaceService({
      getRulesDir,
      createRuleDb: () => new RuleDB(db),
      getPlatformRootDir: (platform) =>
        getDefaultPlatformRootDir(platform, process.platform, env, homeDir),
      getPlatformGlobalRulePath: (platform) =>
        getDefaultPlatformGlobalRulePath(
          platform,
          process.platform,
          env,
          homeDir,
        ),
    });

    // 空目录不返回占位描述符，也不物化 SOUL.md
    const emptyScan = await service.scanRuleDescriptors();
    expect(emptyScan.find((item) => item.id === "hermes-global")).toBeUndefined();
    expect(fs.existsSync(path.join(hermesHome, "SOUL.md"))).toBe(false);

    // 已有 config.yaml 但缺失 SOUL.md 时返回缺失占位描述符，支持首次一键新建且不触碰 config.yaml
    const configYamlPath = path.join(hermesHome, "config.yaml");
    const originalConfigYaml = "model:\n  default: claude-sonnet-4\n";
    fs.writeFileSync(configYamlPath, originalConfigYaml, "utf8");

    const initializedScan = await service.scanRuleDescriptors();
    const missingHermes = initializedScan.find(
      (item) => item.id === "hermes-global",
    );
    expect(missingHermes).toMatchObject({
      id: "hermes-global",
      platformId: "hermes",
      name: "SOUL.md",
      path: path.join(hermesHome, "SOUL.md"),
      exists: false,
      syncStatus: "target-missing",
    });

    const created = await service.saveRuleContent(
      "hermes-global",
      "# Hermes Persona\nStay concise.\n",
    );
    expect(created.exists).toBe(true);
    expect(created.syncStatus).toBe("synced");
    expect(fs.readFileSync(path.join(hermesHome, "SOUL.md"), "utf8")).toBe(
      "# Hermes Persona\nStay concise.\n",
    );
    expect(fs.readFileSync(configYamlPath, "utf8")).toBe(originalConfigYaml);

    // SOUL.md 为悬空软链时拒写且不替换软链
    if (process.platform !== "win32") {
      const soulPath = path.join(hermesHome, "SOUL.md");
      const missingTarget = path.join(sandbox, "missing-soul.md");
      fs.rmSync(soulPath);
      fs.symlinkSync(missingTarget, soulPath);

      const blockedSave = await service.saveRuleContent(
        "hermes-global",
        "# Should Not Write\n",
      );
      expect(blockedSave.syncStatus).toBe("sync-error");
      expect(fs.lstatSync(soulPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(soulPath)).toBe(missingTarget);
      await expect(service.deployRuleContent("hermes-global")).rejects.toThrow(
        /symbolic link/i,
      );

      // 持久化自定义根高层祖先为软链时（非直接父目录为软链），写入保存与部署同样严格拒写
      const realRemoteRoot = path.join(sandbox, "remote-hermes-target");
      const nestedInsideRemote = path.join(realRemoteRoot, "team", "hermes");
      fs.mkdirSync(nestedInsideRemote, { recursive: true });
      const linkedHighAncestor = path.join(sandbox, "linked-high-ancestor");
      fs.symlinkSync(realRemoteRoot, linkedHighAncestor);
      const customRootThroughLinkedAncestor = path.join(
        linkedHighAncestor,
        "team",
        "hermes",
      );

      const persistedRootService = createRulesWorkspaceService({
        getRulesDir,
        createRuleDb: () => new RuleDB(db),
        getPlatformRootDir: (platform) => {
          if (platform.id === "hermes") {
            return getDefaultPlatformRootDir(
              platform,
              process.platform,
              {},
              homeDir,
              customRootThroughLinkedAncestor,
            );
          }
          return getDefaultPlatformRootDir(
            platform,
            process.platform,
            {},
            homeDir,
          );
        },
        getPlatformGlobalRulePath: (platform) => {
          if (platform.id === "hermes") {
            return getDefaultPlatformGlobalRulePath(
              platform,
              process.platform,
              {},
              homeDir,
              customRootThroughLinkedAncestor,
            );
          }
          return getDefaultPlatformGlobalRulePath(
            platform,
            process.platform,
            {},
            homeDir,
          );
        },
      });

      const ancestorBlockedSave = await persistedRootService.saveRuleContent(
        "hermes-global",
        "# Blocked High Ancestor Write\n",
      );
      expect(ancestorBlockedSave.syncStatus).toBe("sync-error");
      expect(fs.existsSync(path.join(nestedInsideRemote, "SOUL.md"))).toBe(
        false,
      );
      await expect(
        persistedRootService.deployRuleContent("hermes-global"),
      ).rejects.toThrow(/symbolic link/i);
    }
  });

  it("expands Windows env placeholders only on win32 and restricts tilde expansion to exact home prefixes", () => {
    const sandbox = createTempDir("wave3c-path-expand-");
    const homeDir = path.join(sandbox, "home");
    fs.mkdirSync(homeDir, { recursive: true });
    const cline = getPlatformById("cline");
    const hermes = getPlatformById("hermes");
    expect(cline).toBeDefined();
    expect(hermes).toBeDefined();

    // win32 默认 AppData\Local 拼接不混入 POSIX 分隔符
    expect(
      getDefaultPlatformRootDir(hermes!, "win32", {}, "C:\\Users\\Alice"),
    ).toBe("C:\\Users\\Alice\\AppData\\Local\\hermes");

    // POSIX 上字面量 %LOCALAPPDATA% / %APPDATA% / %USERPROFILE% 目录名不得被改址
    const literalPercentDir = path.join(sandbox, "%LOCALAPPDATA%", "mcp.json");
    expect(
      resolveEnvironmentMcpFilePath(
        cline!,
        {
          HOME: homeDir,
          LOCALAPPDATA: path.join(sandbox, "hijacked"),
          CLINE_MCP_SETTINGS_PATH: literalPercentDir,
        },
        homeDir,
        "darwin",
      ),
    ).toBe(literalPercentDir);
    expect(
      getDefaultPlatformRootDir(
        hermes!,
        "linux",
        {
          LOCALAPPDATA: "/tmp/should-not-expand",
          HERMES_HOME: "/opt/%LOCALAPPDATA%/hermes",
        },
        "/home/alice",
      ),
    ).toBe("/opt/%LOCALAPPDATA%/hermes");

    // ~other/file 不得被误展开为 homeDir + "other/file" 绝对路径
    expect(
      resolveEnvironmentMcpFilePath(
        cline!,
        { HOME: homeDir, CLINE_MCP_SETTINGS_PATH: "~other/cline_mcp.json" },
        homeDir,
        "darwin",
      ),
    ).toBeNull();
    expect(
      resolveEnvironmentMcpFilePath(
        cline!,
        { HOME: homeDir, CLINE_MCP_SETTINGS_PATH: "~/custom/cline_mcp.json" },
        homeDir,
        "darwin",
      ),
    ).toBe(path.join(homeDir, "custom", "cline_mcp.json"));
  });

  it("strictly blocks symlinked skill subdirectories and symlinked SKILL.md inside strict scan roots", async () => {
    if (process.platform === "win32") {
      return;
    }
    const sandbox = createTempDir("wave3c-strict-skills-");
    const scanRoot = path.join(sandbox, "legacy-skills");
    const outsideRoot = path.join(sandbox, "outside");
    const validSkillDir = path.join(scanRoot, "valid-skill");
    const symlinkedFileSkillDir = path.join(scanRoot, "symlink-file-skill");
    const outsideSkillDir = path.join(outsideRoot, "escaped-skill");
    fs.mkdirSync(validSkillDir, { recursive: true });
    fs.mkdirSync(symlinkedFileSkillDir, { recursive: true });
    fs.mkdirSync(outsideSkillDir, { recursive: true });

    fs.writeFileSync(path.join(validSkillDir, "SKILL.md"), "# Valid\n", "utf8");
    const outsideSecret = path.join(outsideRoot, "secret.txt");
    fs.writeFileSync(outsideSecret, "TOP-SECRET-CONTENT\n", "utf8");
    fs.writeFileSync(
      path.join(outsideSkillDir, "SKILL.md"),
      "# Escaped Skill\n",
      "utf8",
    );
    fs.symlinkSync(outsideSkillDir, path.join(scanRoot, "linked-subdir"));
    fs.symlinkSync(outsideSecret, path.join(symlinkedFileSkillDir, "SKILL.md"));

    const discovered = await collectSkillDirsStrict(scanRoot);
    expect(discovered).toEqual([validSkillDir]);
  });
});
