import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getAgentPlatformCapabilityInventory } from "@prompthub/shared/constants/agent-platform-capabilities";
import {
  getPlatformById,
  getPlatformGlobalRuleTemplate,
  getPlatformSkillsTemplate,
  SKILL_PLATFORMS,
} from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  RULE_PLATFORM_ORDER,
} from "@prompthub/shared/constants/rules";
import { findAgentGlobalRule } from "@prompthub/shared/utils/agent-rule-target";
import { afterEach, describe, expect, it } from "vitest";

import { buildManagedAgents } from "../src/agent-management/agent-query";
import { RuleDB } from "../src/database";
import { CoreMcpLibraryService } from "../src/mcp-library";
import { getMcpTargetPresets } from "../src/mcp-target-presets";
import { getDefaultPlatformGlobalRulePath } from "../src/platform-paths";
import { createRulesWorkspaceService } from "../src/rules-workspace";
import {
  configureRuntimePaths,
  getRulesDir,
  resetRuntimePaths,
} from "../src/runtime-paths";
import { createSkillPlatformService } from "../src/skills/platform-service";
import { createMcpTestStorage } from "./helpers/mcp-storage";

describe("Antigravity & Antigravity CLI shared ~/.gemini/config alignment (BACKLOG-14 Wave 3A-2)", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    for (const dir of tempRoots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("aligns skills, mcp, plugins, and GEMINI.md to ~/.gemini/config across darwin, win32, and linux while preserving CLI rootDir and isolating Gemini CLI", () => {
    const desktop = getPlatformById("antigravity");
    const cli = getPlatformById("antigravity-cli");
    const gemini = getPlatformById("gemini");
    expect(desktop).toBeDefined();
    expect(cli).toBeDefined();
    expect(gemini).toBeDefined();

    // Antigravity CLI 保留专属 rootDir / settings.json / providerModel / sessions 能力
    expect(cli?.rootDir).toEqual({
      darwin: "~/.gemini/antigravity-cli",
      win32: "%USERPROFILE%\\.gemini\\antigravity-cli",
      linux: "~/.gemini/antigravity-cli",
    });
    expect(cli?.configFiles).toEqual(["settings.json"]);
    const cliInventory = getAgentPlatformCapabilityInventory(cli!);
    expect(cliInventory.providerModel.status).toBe("partial");
    expect(cliInventory.sessions.status).toBe("partial");

    // 跨平台模板解析：antigravity 与 antigravity-cli 全部收敛到 ~/.gemini/config/...，而 gemini 留在 ~/.gemini/...
    for (const osKey of ["darwin", "linux"] as const) {
      expect(getPlatformSkillsTemplate(desktop!, osKey)).toBe(
        "~/.gemini/config/skills",
      );
      expect(getPlatformSkillsTemplate(cli!, osKey)).toBe(
        "~/.gemini/config/skills",
      );
      expect(getPlatformGlobalRuleTemplate(desktop!, osKey)).toBe(
        "~/.gemini/config/GEMINI.md",
      );
      expect(getPlatformGlobalRuleTemplate(cli!, osKey)).toBe(
        "~/.gemini/config/GEMINI.md",
      );
      expect(getPlatformGlobalRuleTemplate(gemini!, osKey)).toBe(
        "~/.gemini/GEMINI.md",
      );
    }

    expect(getPlatformSkillsTemplate(desktop!, "win32")).toBe(
      "%USERPROFILE%\\.gemini\\config\\skills",
    );
    expect(getPlatformSkillsTemplate(cli!, "win32")).toBe(
      "%USERPROFILE%\\.gemini\\config\\skills",
    );
    expect(getPlatformGlobalRuleTemplate(desktop!, "win32")).toBe(
      "%USERPROFILE%\\.gemini\\config\\GEMINI.md",
    );
    expect(getPlatformGlobalRuleTemplate(cli!, "win32")).toBe(
      "%USERPROFILE%\\.gemini\\config\\GEMINI.md",
    );
    expect(getPlatformGlobalRuleTemplate(gemini!, "win32")).toBe(
      "%USERPROFILE%\\.gemini\\GEMINI.md",
    );

    expect(getDefaultPlatformGlobalRulePath(desktop!, "darwin")).toBe(
      path.join(os.homedir(), ".gemini", "config", "GEMINI.md"),
    );
    expect(getDefaultPlatformGlobalRulePath(cli!, "darwin")).toBe(
      path.join(os.homedir(), ".gemini", "config", "GEMINI.md"),
    );
    expect(getDefaultPlatformGlobalRulePath(gemini!, "darwin")).toBe(
      path.join(os.homedir(), ".gemini", "GEMINI.md"),
    );
    expect(getDefaultPlatformGlobalRulePath(cli!, "win32")).toBe(
      `${os.homedir()}\\.gemini\\config\\GEMINI.md`,
    );

    // Rules 注册表单一共享记录 antigravity-global，且位于 RULE_PLATFORM_ORDER
    expect(RULE_PLATFORM_ORDER).toContain("antigravity");
    expect(KNOWN_RULE_FILE_TEMPLATES["antigravity-global"]).toMatchObject({
      id: "antigravity-global",
      platformId: "antigravity",
      name: "GEMINI.md",
      group: "assistant",
    });

    // ManagedAgentSummary 路径对齐且保留 CLI 专属配置
    const agents = buildManagedAgents({
      platforms: [desktop!, cli!, gemini!],
      detectedPlatformIds: ["antigravity", "antigravity-cli", "gemini"],
      pinnedPlatformIds: [],
      builtinOverrides: {},
      osKey: "darwin",
    });
    const desktopAgent = agents.find((entry) => entry.id === "antigravity")!;
    const cliAgent = agents.find((entry) => entry.id === "antigravity-cli")!;
    const geminiAgent = agents.find((entry) => entry.id === "gemini")!;

    expect(desktopAgent.paths).toMatchObject({
      root: "~/.gemini/config",
      skills: "~/.gemini/config/skills",
      mcp: "~/.gemini/config/mcp_config.json",
      plugins: "~/.gemini/config/plugins",
      rules: "~/.gemini/config/GEMINI.md",
    });
    expect(cliAgent.paths).toMatchObject({
      root: "~/.gemini/antigravity-cli",
      skills: "~/.gemini/config/skills",
      mcp: "~/.gemini/config/mcp_config.json",
      plugins: "~/.gemini/config/plugins",
      rules: "~/.gemini/config/GEMINI.md",
      configFiles: ["~/.gemini/antigravity-cli/settings.json"],
    });
    expect(geminiAgent.paths.rules).toBe("~/.gemini/GEMINI.md");
  });

  it("shares a single antigravity-global Rules record cleanly, isolates gemini-global, and fails closed on symlinks", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-agy-rules-"));
    tempRoots.push(tempDir);

    const fakeHome = path.join(tempDir, "home");
    const sharedConfigDir = path.join(fakeHome, ".gemini", "config");
    const sharedRulePath = path.join(sharedConfigDir, "GEMINI.md");
    const geminiRulePath = path.join(fakeHome, ".gemini", "GEMINI.md");
    fs.mkdirSync(sharedConfigDir, { recursive: true });
    fs.writeFileSync(geminiRulePath, "# Gemini CLI only\n", "utf8");

    const dbPath = path.join(tempDir, "data", "prompthub.db");
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    configureRuntimePaths({ userDataPath: tempDir });
    const db = initDatabase(dbPath);

    const resolveRoot = (platformId: string) => {
      if (platformId === "antigravity") {
        return sharedConfigDir;
      }
      if (platformId === "antigravity-cli") {
        return path.join(fakeHome, ".gemini", "antigravity-cli");
      }
      if (platformId === "gemini") {
        return path.join(fakeHome, ".gemini");
      }
      return path.join(fakeHome, `.${platformId}`);
    };

    const service = createRulesWorkspaceService({
      getRulesDir,
      createRuleDb: () => new RuleDB(db),
      getPlatformRootDir: (platform) => resolveRoot(platform.id),
      getPlatformGlobalRulePath: (platform) => {
        if (!platform.globalRuleFile) {
          return null;
        }
        return path.join(resolveRoot(platform.id), platform.globalRuleFile);
      },
    });

    // 保存 antigravity-global 只写 ~/.gemini/config/GEMINI.md，绝不改写 ~/.gemini/GEMINI.md
    const saved = await service.saveRuleContent(
      "antigravity-global",
      "# Antigravity shared instructions\n",
    );
    expect(saved.syncStatus).toBe("synced");
    expect(fs.readFileSync(sharedRulePath, "utf8")).toBe(
      "# Antigravity shared instructions\n",
    );
    expect(fs.readFileSync(geminiRulePath, "utf8")).toBe("# Gemini CLI only\n");

    // 扫描结果仅含一条 antigravity-global 记录与一条 gemini-global 记录，无重复 ID
    const descriptors = await service.scanRuleDescriptors();
    const antigravityEntries = descriptors.filter(
      (entry) => entry.targetPath === sharedRulePath,
    );
    expect(antigravityEntries).toHaveLength(1);
    expect(antigravityEntries[0].id).toBe("antigravity-global");

    // antigravity 与 antigravity-cli 两者通过 findAgentGlobalRule 均命中唯一 antigravity-global，而 gemini 命中 gemini-global
    const desktop = getPlatformById("antigravity")!;
    const cli = getPlatformById("antigravity-cli")!;
    const gemini = getPlatformById("gemini")!;
    const agents = buildManagedAgents({
      platforms: [desktop, cli, gemini],
      detectedPlatformIds: ["antigravity", "antigravity-cli", "gemini"],
      pinnedPlatformIds: [],
      builtinOverrides: {
        antigravity: { rootPath: sharedConfigDir },
        "antigravity-cli": {
          rootPath: path.join(fakeHome, ".gemini", "antigravity-cli"),
        },
        gemini: { rootPath: path.join(fakeHome, ".gemini") },
      },
      osKey: "darwin",
    });

    const desktopRule = findAgentGlobalRule(
      agents.find((entry) => entry.id === "antigravity")!,
      descriptors,
    );
    const cliRule = findAgentGlobalRule(
      agents.find((entry) => entry.id === "antigravity-cli")!,
      descriptors,
    );
    const geminiRule = findAgentGlobalRule(
      agents.find((entry) => entry.id === "gemini")!,
      descriptors,
    );
    expect(desktopRule?.id).toBe("antigravity-global");
    expect(cliRule?.id).toBe("antigravity-global");
    expect(geminiRule?.id).toBe("gemini-global");

    // 软链 fail-closed 防护：目标文件为软链时拒绝读写、部署与「采用外部版本」，不触碰外部文件也不写入历史
    const outsideDecoy = path.join(tempDir, "outside-gemini.txt");
    fs.writeFileSync(outsideDecoy, "OUTSIDE_SECRET", "utf8");
    fs.rmSync(sharedRulePath);
    fs.symlinkSync(outsideDecoy, sharedRulePath);

    const beforeAdopt = await service.readRuleContent("antigravity-global");
    await expect(
      service.resolveRuleConflict("antigravity-global", "use-target"),
    ).rejects.toThrow(/symbolic link/i);
    const afterBlockedAdopt =
      await service.readRuleContent("antigravity-global");
    expect(afterBlockedAdopt.content).toBe("# Antigravity shared instructions\n");
    expect(afterBlockedAdopt.versions).toHaveLength(beforeAdopt.versions.length);

    const blockedSave = await service.saveRuleContent(
      "antigravity-global",
      "# Must not write through symlink\n",
    );
    expect(blockedSave.syncStatus).toBe("sync-error");
    expect(fs.readFileSync(outsideDecoy, "utf8")).toBe("OUTSIDE_SECRET");
    await expect(
      service.deployRuleContent("antigravity-global"),
    ).rejects.toThrow(/symbolic link/i);

    // ~/.gemini/config 目录本身是软链时，deploy 与采用外部版本均 fail-closed 拦截，绝不在远端写入或读入外部内容
    const outsideConfigDir = path.join(tempDir, "outside-config");
    fs.mkdirSync(outsideConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideConfigDir, "GEMINI.md"),
      "OUTSIDE_DIR_SECRET",
      "utf8",
    );
    fs.rmSync(sharedConfigDir, { recursive: true, force: true });
    fs.symlinkSync(outsideConfigDir, sharedConfigDir);

    const beforeDirAdopt = await service.readRuleContent("antigravity-global");
    await expect(
      service.resolveRuleConflict("antigravity-global", "use-target"),
    ).rejects.toThrow(/symbolic link/i);
    const afterDirAdopt = await service.readRuleContent("antigravity-global");
    expect(afterDirAdopt.content).toBe(beforeDirAdopt.content);
    expect(afterDirAdopt.content).not.toContain("OUTSIDE_DIR_SECRET");
    expect(afterDirAdopt.versions).toHaveLength(beforeDirAdopt.versions.length);

    fs.rmSync(path.join(outsideConfigDir, "GEMINI.md"));
    const blockedDirSave = await service.saveRuleContent(
      "antigravity-global",
      "# Must not write into symlinked config dir\n",
    );
    expect(blockedDirSave.syncStatus).toBe("sync-error");
    expect(fs.existsSync(path.join(outsideConfigDir, "GEMINI.md"))).toBe(false);
    await expect(
      service.deployRuleContent("antigravity-global"),
    ).rejects.toThrow(/symbolic link/i);
  });

  it("serializes concurrent shared Skill operations and keeps MCP shared target isolated from Gemini CLI", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-agy-shared-"));
    tempRoots.push(tempDir);
    configureRuntimePaths({ userDataPath: path.join(tempDir, "userdata") });

    const fakeHome = path.join(tempDir, "home");
    const sharedSkillsDir = path.join(fakeHome, ".gemini", "config", "skills");
    const managedRepoRoot = path.join(tempDir, "managed-skills");
    const skillSourceDir = path.join(managedRepoRoot, "shared-helper");
    fs.mkdirSync(skillSourceDir, { recursive: true });
    const skillContent =
      "---\nname: shared-helper\ndescription: Shared helper skill\n---\nHelp.\n";
    fs.writeFileSync(
      path.join(skillSourceDir, "SKILL.md"),
      skillContent,
      "utf8",
    );

    const antigravity = getPlatformById("antigravity")!;
    const antigravityCli = getPlatformById("antigravity-cli")!;

    const resolveRoot = (platformId: string) => {
      if (platformId === "antigravity") {
        return path.join(fakeHome, ".gemini", "config");
      }
      if (platformId === "antigravity-cli") {
        return path.join(fakeHome, ".gemini", "antigravity-cli");
      }
      return path.join(fakeHome, `.${platformId}`);
    };

    const skillService = createSkillPlatformService({
      getSupportedPlatforms: () => [antigravity, antigravityCli],
      getPlatformRootDir: (platform) => resolveRoot(platform.id),
      getPlatformSkillsDir: (platform) =>
        path.join(
          resolveRoot(platform.id),
          ...platform.skillsRelativePath.split(/[\\/]+/).filter(Boolean),
        ),
      saveContentToLocalRepo: async () => skillSourceDir,
      getSkillsDirAccessor: () => managedRepoRoot,
      initSkillsDir: async () => undefined,
    });

    const skillIdentity = {
      id: "skill-shared-1",
      name: "shared-helper",
      local_repo_path: skillSourceDir,
    };

    // 并发向 antigravity 与 antigravity-cli 安装同一 Skill：经共享目录锁串行化，不冲突、不双写踩踏
    await Promise.all([
      skillService.installSkillMdForSkill(
        skillIdentity,
        skillContent,
        "antigravity",
        skillSourceDir,
      ),
      skillService.installSkillMdForSkill(
        skillIdentity,
        skillContent,
        "antigravity-cli",
        skillSourceDir,
      ),
    ]);

    expect(
      fs.readFileSync(
        path.join(sharedSkillsDir, "shared-helper", "SKILL.md"),
        "utf8",
      ),
    ).toBe(skillContent);
    const installedDetails =
      await skillService.getSkillMdInstallStatusDetailsForSkill(skillIdentity);
    expect(installedDetails.antigravity).toMatchObject({
      installed: true,
      mode: "copy",
    });
    expect(installedDetails["antigravity-cli"]).toMatchObject({
      installed: true,
      mode: "copy",
    });

    await skillService.uninstallSkillMdForSkill(
      skillIdentity,
      "antigravity-cli",
    );
    expect(fs.existsSync(path.join(sharedSkillsDir, "shared-helper"))).toBe(
      false,
    );
    const afterUninstall =
      await skillService.getSkillMdInstallStatusDetailsForSkill(skillIdentity);
    expect(afterUninstall.antigravity.installed).toBe(false);
    expect(afterUninstall["antigravity-cli"].installed).toBe(false);

    // MCP 目标预设对齐：antigravity 与 antigravity-cli 共享 ~/.gemini/config/mcp_config.json，与 gemini settings.json 隔离
    const storage = createMcpTestStorage();
    try {
      const presets = getMcpTargetPresets(fakeHome, "darwin", {});
      const agyDesktopPreset = presets.find(
        (preset) => preset.id === "antigravity",
      )!;
      const agyCliPreset = presets.find(
        (preset) => preset.id === "antigravity-cli",
      )!;
      const geminiPreset = presets.find((preset) => preset.id === "gemini")!;

      const expectedSharedMcp = path.join(
        fakeHome,
        ".gemini",
        "config",
        "mcp_config.json",
      );
      expect(agyDesktopPreset.path).toBe(expectedSharedMcp);
      expect(agyCliPreset.path).toBe(expectedSharedMcp);
      expect(geminiPreset.path).toBe(
        path.join(fakeHome, ".gemini", "settings.json"),
      );

      const mcpService = new CoreMcpLibraryService(storage.options);
      const server = mcpService.createServer({
        name: "shared-docs",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
      });

      mcpService.apply({
        target: agyCliPreset.target,
        scope: agyCliPreset.scope,
        path: agyCliPreset.path,
        serverIds: [server.id],
      });
      // 兄弟平台 antigravity 对同一共享 mcp_config.json 应用同一受管服务（不带 force）绝不误报 TARGET_CONFLICT
      expect(() =>
        mcpService.apply({
          target: agyDesktopPreset.target,
          scope: agyDesktopPreset.scope,
          path: agyDesktopPreset.path,
          serverIds: [server.id],
        }),
      ).not.toThrow();

      // 修改服务配置后由一端重新应用，另一端兄弟绑定摘要同步刷新，不误判外部冲突
      mcpService.updateServer(server.id, {
        args: ["server.js", "--mode=shared"],
      });
      mcpService.apply({
        target: agyDesktopPreset.target,
        scope: agyDesktopPreset.scope,
        path: agyDesktopPreset.path,
        serverIds: [server.id],
      });
      const syncChecksAfterUpdate = mcpService.checkServerTargetSync(server.id);
      expect(
        syncChecksAfterUpdate.every((entry) => entry.status === "synced"),
      ).toBe(true);

      // 外部手工写入的同名服务仍应严格报 TARGET_CONFLICT
      const externalConflictServer = mcpService.createServer({
        name: "external-only-mcp",
        transport: "stdio",
        command: "node",
        args: ["ext.js"],
      });
      const rawSharedMcp = JSON.parse(
        fs.readFileSync(expectedSharedMcp, "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      rawSharedMcp.mcpServers["external-only-mcp"] = {
        command: "python3",
        args: ["manual.py"],
      };
      fs.writeFileSync(
        expectedSharedMcp,
        JSON.stringify(rawSharedMcp, null, 2),
        "utf8",
      );
      expect(() =>
        mcpService.apply({
          target: agyCliPreset.target,
          scope: agyCliPreset.scope,
          path: agyCliPreset.path,
          serverIds: [externalConflictServer.id],
        }),
      ).toThrow(/目标配置已存在同名 MCP 服务/);

      const statuses = mcpService.getTargetStatus([
        agyDesktopPreset,
        agyCliPreset,
        geminiPreset,
      ]);
      expect(statuses[0].serverNames).toContain("shared-docs");
      expect(statuses[1].serverNames).toContain("shared-docs");
      expect(statuses[2].exists).toBe(false);
      expect(fs.existsSync(geminiPreset.path)).toBe(false);

      // 从 antigravity 一端移除后，同步清理指向同一共享文件的 antigravity-cli 过期绑定，补同步绝不把已删服务写回来
      mcpService.removeFromTarget({
        target: agyDesktopPreset.target,
        scope: agyDesktopPreset.scope,
        path: agyDesktopPreset.path,
        serverIds: [server.id],
      });
      const afterRemove = mcpService.getTargetStatus([
        agyDesktopPreset,
        agyCliPreset,
      ]);
      expect(afterRemove[0].serverNames).not.toContain("shared-docs");
      expect(afterRemove[1].serverNames).not.toContain("shared-docs");
      expect(mcpService.checkServerTargetSync(server.id)).toEqual([]);
      const resyncAfterRemove = mcpService.syncServerToBoundTargets(server.id, {
        recreateMissing: true,
      });
      expect(resyncAfterRemove.updated).toEqual([]);
      const rereadAfterResync = mcpService.getTargetStatus([agyDesktopPreset]);
      expect(rereadAfterResync[0].serverNames).not.toContain("shared-docs");

      // 按名称移除外部/托管条目时同样清理两端的共享路径绑定
      const secondServer = mcpService.createServer({
        name: "shared-remove-by-name",
        transport: "stdio",
        command: "node",
        args: ["second.js"],
      });
      mcpService.apply({
        target: agyDesktopPreset.target,
        scope: agyDesktopPreset.scope,
        path: agyDesktopPreset.path,
        serverIds: [secondServer.id],
      });
      mcpService.apply({
        target: agyCliPreset.target,
        scope: agyCliPreset.scope,
        path: agyCliPreset.path,
        serverIds: [secondServer.id],
      });
      mcpService.removeNamesFromTarget({
        target: agyCliPreset.target,
        scope: agyCliPreset.scope,
        path: agyCliPreset.path,
        serverNames: ["shared-remove-by-name"],
      });
      expect(mcpService.checkServerTargetSync(secondServer.id)).toEqual([]);
    } finally {
      storage.dispose();
    }
  });
});
