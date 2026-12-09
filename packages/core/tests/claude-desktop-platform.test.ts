import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  configureRuntimePaths,
  CoreMcpLibraryService,
  getMcpTargetPresets,
  resetRuntimePaths,
} from "../src";
import { createSkillPlatformService } from "../src/skills/platform-service";
import {
  discoverClaudeDesktopAccountRoots,
  discoverClaudeDesktopSkillScanRoots,
  uninstallClaudeDesktopPlatformSkill,
} from "../src/skills/claude-desktop-skill-platform";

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

describe("Wave 4 Claude Desktop independent built-in platform (MCP & Cowork multi-account Skills)", () => {
  it("migrates claude-desktop MCP preset ownership, preserves non-mcpServers fields, isolates Claude Code, and fails closed on symlinks", () => {
    const sandbox = createTempDir("claude-desktop-mcp-");
    const homeDir = path.join(sandbox, "home");
    const dataDir = path.join(sandbox, "data");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const darwinPresets = getMcpTargetPresets(homeDir, "darwin", {
      HOME: homeDir,
    });
    const desktopPreset = darwinPresets.find((p) => p.id === "claude-desktop");
    const claudeCodePreset = darwinPresets.find((p) => p.id === "claude");

    expect(desktopPreset).toEqual({
      id: "claude-desktop",
      target: "claude-desktop",
      scope: "global",
      label: "Claude Desktop",
      path: path.join(
        homeDir,
        "Library",
        "Application Support",
        "Claude",
        "claude_desktop_config.json",
      ),
      platformId: "claude-desktop",
    });
    expect(claudeCodePreset?.platformId).toBe("claude");
    expect(claudeCodePreset?.path).toBe(path.join(homeDir, ".claude.json"));

    const winPresets = getMcpTargetPresets("C:\\Users\\test", "win32", {
      APPDATA: "C:\\Users\\test\\AppData\\Roaming",
    });
    expect(
      winPresets.find((p) => p.id === "claude-desktop")?.path.replace(/\\/g, "/"),
    ).toBe("C:/Users/test/AppData/Roaming/Claude/claude_desktop_config.json");

    const linuxPresets = getMcpTargetPresets("/home/alice", "linux", {
      HOME: "/home/alice",
    });
    expect(linuxPresets.find((p) => p.id === "claude-desktop")?.path).toBe(
      "/home/alice/.config/Claude/claude_desktop_config.json",
    );

    // 自定义根覆盖仅影响 claude-desktop，不移动 claude
    const customDesktopRoot = path.join(sandbox, "custom-claude-desktop");
    const overriddenPresets = getMcpTargetPresets(
      homeDir,
      "darwin",
      { HOME: homeDir },
      { "claude-desktop": { rootPath: customDesktopRoot } },
    );
    const customDesktopPreset = overriddenPresets.find(
      (p) => p.id === "claude-desktop",
    );
    expect(customDesktopPreset?.path).toBe(
      path.join(customDesktopRoot, "claude_desktop_config.json"),
    );
    expect(overriddenPresets.find((p) => p.id === "claude")?.path).toBe(
      path.join(homeDir, ".claude.json"),
    );

    // 真实读写：无损保留 preferences 与既有未托管 mcpServers，且与 Claude Code 隔离
    configureRuntimePaths({ userDataPath: dataDir });
    initDatabase(path.join(dataDir, "prompthub.db"));
    const mcpService = new CoreMcpLibraryService();
    const server = mcpService.createServer({
      name: "docs-mcp",
      transport: "stdio",
      command: "node",
      args: ["docs.js"],
      enabled: true,
    });

    const desktopConfigPath = customDesktopPreset!.path;
    fs.mkdirSync(path.dirname(desktopConfigPath), { recursive: true });
    fs.writeFileSync(
      desktopConfigPath,
      `${JSON.stringify(
        {
          preferences: { menuBarEnabled: true, quickEntryShortcut: "double-opt" },
          mcpServers: {
            "user-existing": { command: "python3", args: ["keep.py"] },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const claudeCodeConfigPath = claudeCodePreset!.path;
    fs.writeFileSync(
      claudeCodeConfigPath,
      JSON.stringify({ mcpServers: { "code-only": { command: "uvx" } } }),
      "utf8",
    );

    mcpService.apply({
      target: "claude-desktop",
      scope: "global",
      path: desktopConfigPath,
      serverIds: [server.id],
    });
    const writtenDesktop = JSON.parse(
      fs.readFileSync(desktopConfigPath, "utf8"),
    ) as {
      preferences?: { menuBarEnabled?: boolean; quickEntryShortcut?: string };
      mcpServers?: Record<string, unknown>;
    };
    expect(writtenDesktop.preferences).toEqual({
      menuBarEnabled: true,
      quickEntryShortcut: "double-opt",
    });
    expect(Object.keys(writtenDesktop.mcpServers ?? {}).sort()).toEqual([
      "docs-mcp",
      "user-existing",
    ]);
    // Claude Code 配置未受任何影响
    expect(fs.readFileSync(claudeCodeConfigPath, "utf8")).toContain("code-only");
    expect(fs.readFileSync(claudeCodeConfigPath, "utf8")).not.toContain(
      "docs-mcp",
    );

    // 暂停与恢复对 claude-desktop 正常工作且保留 preferences 与用户条目
    mcpService.setServerPaused(server.id, true);
    const afterPause = JSON.parse(
      fs.readFileSync(desktopConfigPath, "utf8"),
    ) as {
      preferences?: Record<string, unknown>;
      mcpServers?: Record<string, unknown>;
    };
    expect(afterPause.preferences).toEqual({
      menuBarEnabled: true,
      quickEntryShortcut: "double-opt",
    });
    expect(Object.keys(afterPause.mcpServers ?? {})).toEqual(["user-existing"]);

    mcpService.setServerPaused(server.id, false);
    const afterResume = JSON.parse(
      fs.readFileSync(desktopConfigPath, "utf8"),
    ) as { mcpServers?: Record<string, unknown> };
    expect(Object.keys(afterResume.mcpServers ?? {}).sort()).toEqual([
      "docs-mcp",
      "user-existing",
    ]);

    // 软链目标与祖先目录软链均严格 fail-closed 拒写
    if (process.platform !== "win32") {
      const outsideTarget = path.join(sandbox, "outside-secret.json");
      fs.writeFileSync(outsideTarget, "{\"untouched\":true}\n", "utf8");
      const linkedConfig = path.join(sandbox, "linked_claude_desktop.json");
      fs.symlinkSync(outsideTarget, linkedConfig);
      expect(() =>
        mcpService.apply({
          target: "claude-desktop",
          scope: "global",
          path: linkedConfig,
          serverIds: [server.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.readFileSync(outsideTarget, "utf8")).toBe(
        "{\"untouched\":true}\n",
      );

      const remoteDir = path.join(sandbox, "remote-dir");
      fs.mkdirSync(remoteDir, { recursive: true });
      const linkedAncestor = path.join(sandbox, "linked-ancestor");
      fs.symlinkSync(remoteDir, linkedAncestor);
      const nestedUnderLinked = path.join(
        linkedAncestor,
        "sub",
        "claude_desktop_config.json",
      );
      expect(() =>
        mcpService.apply({
          target: "claude-desktop",
          scope: "global",
          path: nestedUnderLinked,
          serverIds: [server.id],
        }),
      ).toThrow(/符号链接/);
      expect(fs.existsSync(path.join(remoteDir, "sub"))).toBe(false);
    }
  });

  it("supports Cowork multi-account copy-only Skills discovery, manifest maintenance, conflict protection, uninstall, and symlink rejection", async () => {
    const sandbox = createTempDir("claude-desktop-skills-");
    const userDataDir = path.join(sandbox, "user-data");
    fs.mkdirSync(userDataDir, { recursive: true });
    configureRuntimePaths({ userDataPath: userDataDir });
    const desktopRoot = path.join(sandbox, "Claude");
    const managedRepoRoot = path.join(sandbox, "managed-skills");
    const sourceSkillDir = path.join(managedRepoRoot, "daily-brief");
    const skillContent =
      "---\nname: daily-brief\ndescription: Summarize daily notes\n---\n# Daily Brief\n";
    fs.mkdirSync(path.join(sourceSkillDir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(sourceSkillDir, "SKILL.md"), skillContent, "utf8");
    fs.writeFileSync(
      path.join(sourceSkillDir, "scripts", "helper.txt"),
      "companion-asset\n",
      "utf8",
    );
    fs.mkdirSync(desktopRoot, { recursive: true });

    const platform = getPlatformById("claude-desktop");
    expect(platform).toBeDefined();

    const platformService = createSkillPlatformService({
      getSupportedPlatforms: () => [platform!],
      getPlatformRootDir: () => desktopRoot,
      getPlatformSkillsDir: () =>
        path.join(desktopRoot, platform!.skillsRelativePath),
      saveContentToLocalRepo: async () => sourceSkillDir,
      getSkillsDirAccessor: () => managedRepoRoot,
      initSkillsDir: async () => undefined,
    });

    // 1. 尚无已初始化 Cowork 账号目录时：优雅报错且绝不创建伪造目录结构
    const pluginBase = path.join(
      desktopRoot,
      "local-agent-mode-sessions",
      "skills-plugin",
    );
    await expect(
      platformService.installSkillMd(
        "daily-brief",
        skillContent,
        "claude-desktop",
        sourceSkillDir,
      ),
    ).rejects.toThrow(/未检测到已初始化的 Claude Desktop Cowork 账号目录/);
    expect(fs.existsSync(pluginBase)).toBe(false);

    // 2. 构建多账号结构：
    //    - 账号 A：含 manifest.json（数字 lastUpdated + 1 个用户原有未托管条目 + 1 条旧数字 updatedAt）
    //    - 账号 B：仅含 .claude-plugin/plugin.json（尚未生成 manifest.json）
    //    - 未初始化空账号目录：不含 manifest.json 或 plugin.json，必须忽略
    //    - 软链伪造账号目录：必须忽略
    const accountA = path.join(pluginBase, "org-alpha", "acct-1");
    const accountB = path.join(pluginBase, "org-beta", "acct-2");
    const uninitializedAccount = path.join(pluginBase, "org-alpha", "empty-acct");
    fs.mkdirSync(path.join(accountA, "skills", "user-own"), { recursive: true });
    fs.writeFileSync(
      path.join(accountA, "skills", "user-own", "SKILL.md"),
      "---\nname: user-own\n---\n# User Own\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(accountA, "manifest.json"),
      `${JSON.stringify(
        {
          lastUpdated: 1700000000000,
          customTopLevelKey: "preserve-me",
          skills: [
            {
              skillId: "user-own",
              name: "user-own",
              description: "Handcrafted",
              creatorType: "user",
              syncManaged: true,
              updatedAt: 1700000000000,
              enabled: true,
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.mkdirSync(path.join(accountB, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(accountB, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "anthropic-skills" }),
      "utf8",
    );
    fs.mkdirSync(uninitializedAccount, { recursive: true });

    if (process.platform !== "win32") {
      const outsideFakeAccount = path.join(sandbox, "outside-account");
      fs.mkdirSync(outsideFakeAccount, { recursive: true });
      fs.writeFileSync(
        path.join(outsideFakeAccount, "manifest.json"),
        JSON.stringify({ lastUpdated: "2026-01-01T00:00:00.000Z", skills: [] }),
        "utf8",
      );
      fs.symlinkSync(
        outsideFakeAccount,
        path.join(pluginBase, "org-alpha", "linked-acct"),
      );
    }

    const discoveredAccounts = await discoverClaudeDesktopAccountRoots(desktopRoot);
    expect(discoveredAccounts).toEqual([accountA, accountB]);

    // 3. 调用 symlink 安装自动回退 copy 模式并同步写入两个账号
    const symlinkResult = await platformService.installSkillMdSymlink(
      "daily-brief",
      skillContent,
      "claude-desktop",
      sourceSkillDir,
    );
    expect(symlinkResult).toEqual({
      requestedMode: "symlink",
      effectiveMode: "copy",
      fallbackReason: "platform-requires-copy",
    });

    for (const accountRoot of [accountA, accountB]) {
      const targetDir = path.join(accountRoot, "skills", "daily-brief");
      expect(fs.lstatSync(targetDir).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(path.join(targetDir, "SKILL.md"), "utf8")).toBe(
        skillContent,
      );
      expect(
        fs.readFileSync(path.join(targetDir, "scripts", "helper.txt"), "utf8"),
      ).toBe("companion-asset\n");
    }
    expect(fs.existsSync(path.join(uninitializedAccount, "skills"))).toBe(false);

    // 验证账号 A manifest 无损维护：保留顶层自定义字段、用户条目、数字 lastUpdated、ISO updatedAt
    const manifestA = JSON.parse(
      fs.readFileSync(path.join(accountA, "manifest.json"), "utf8"),
    ) as {
      lastUpdated: unknown;
      customTopLevelKey?: string;
      skills: Array<Record<string, unknown>>;
    };
    expect(typeof manifestA.lastUpdated).toBe("number");
    expect(manifestA.customTopLevelKey).toBe("preserve-me");
    expect(manifestA.skills.map((entry) => entry.skillId)).toEqual([
      "user-own",
      "daily-brief",
    ]);
    const userOwnEntry = manifestA.skills.find(
      (entry) => entry.skillId === "user-own",
    );
    const briefEntryA = manifestA.skills.find(
      (entry) => entry.skillId === "daily-brief",
    );
    expect(typeof userOwnEntry?.updatedAt).toBe("string");
    expect(briefEntryA).toMatchObject({
      skillId: "daily-brief",
      name: "daily-brief",
      description: "Summarize daily notes",
      creatorType: "user",
      syncManaged: false,
      enabled: true,
    });
    expect(typeof briefEntryA?.updatedAt).toBe("string");

    // 账号 B 自动创建规范 manifest.json（ISO lastUpdated）
    const manifestB = JSON.parse(
      fs.readFileSync(path.join(accountB, "manifest.json"), "utf8"),
    ) as {
      lastUpdated: unknown;
      skills: Array<Record<string, unknown>>;
    };
    expect(typeof manifestB.lastUpdated).toBe("string");
    expect(manifestB.skills.map((entry) => entry.skillId)).toEqual([
      "daily-brief",
    ]);

    // 4. 重复分发保留用户在 Claude Desktop 中切换后的 enabled: false 状态
    manifestA.skills = manifestA.skills.map((entry) => {
      if (entry.skillId === "daily-brief") {
        return { ...entry, enabled: false, customFlag: "kept" };
      }
      return entry;
    });
    fs.writeFileSync(
      path.join(accountA, "manifest.json"),
      JSON.stringify(manifestA, null, 2),
      "utf8",
    );
    await platformService.installSkillMd(
      "daily-brief",
      skillContent,
      "claude-desktop",
      sourceSkillDir,
    );
    const updatedManifestA = JSON.parse(
      fs.readFileSync(path.join(accountA, "manifest.json"), "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    const refreshedBrief = updatedManifestA.skills.find(
      (entry) => entry.skillId === "daily-brief",
    );
    expect(refreshedBrief?.enabled).toBe(false);
    expect(refreshedBrief?.customFlag).toBe("kept");

    // 5. 状态查询与扫描根发现
    const statusMap = await platformService.getSkillMdInstallStatus("daily-brief");
    expect(statusMap["claude-desktop"]).toBe(true);
    const scanRoots = await discoverClaudeDesktopSkillScanRoots(desktopRoot);
    expect(scanRoots).toEqual([
      path.join(accountA, "skills"),
      path.join(accountB, "skills"),
    ]);

    // 6. 同名未托管用户条目冲突保护：绝不覆盖用户自己的 user-own
    const conflictSource = path.join(managedRepoRoot, "user-own");
    fs.mkdirSync(conflictSource, { recursive: true });
    fs.writeFileSync(
      path.join(conflictSource, "SKILL.md"),
      "---\nname: user-own\n---\n# Library Version\n",
      "utf8",
    );
    await expect(
      platformService.installSkillMd(
        "user-own",
        "---\nname: user-own\n---\n# Library Version\n",
        "claude-desktop",
        conflictSource,
      ),
    ).rejects.toThrow(/同名未托管/);
    expect(
      fs.readFileSync(
        path.join(accountA, "skills", "user-own", "SKILL.md"),
        "utf8",
      ),
    ).toContain("User Own");

    // 7. 卸载未托管同名条目不会误删用户原件；卸载托管条目会从两账号清理目录与 manifest
    await platformService.uninstallSkillMd("user-own", "claude-desktop");
    expect(
      fs.existsSync(path.join(accountA, "skills", "user-own", "SKILL.md")),
    ).toBe(true);

    await platformService.uninstallSkillMd("daily-brief", "claude-desktop");
    expect(
      fs.existsSync(path.join(accountA, "skills", "daily-brief")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(accountB, "skills", "daily-brief")),
    ).toBe(false);
    const manifestAAfterUninstall = JSON.parse(
      fs.readFileSync(path.join(accountA, "manifest.json"), "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(manifestAAfterUninstall.skills.map((e) => e.skillId)).toEqual([
      "user-own",
    ]);

    // 8. 平台按路径单卸载校验越界与正常清理
    await expect(
      uninstallClaudeDesktopPlatformSkill(
        platform!,
        path.join(sandbox, "outside"),
        { overrides: { "claude-desktop": desktopRoot } },
      ),
    ).rejects.toThrow(/outside initialized Claude Desktop accounts/i);

    await uninstallClaudeDesktopPlatformSkill(
      platform!,
      path.join(accountA, "skills", "user-own"),
      { overrides: { "claude-desktop": desktopRoot } },
    );
    expect(fs.existsSync(path.join(accountA, "skills", "user-own"))).toBe(false);
    const manifestAAfterDirectRemove = JSON.parse(
      await fsp.readFile(path.join(accountA, "manifest.json"), "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(manifestAAfterDirectRemove.skills).toEqual([]);
  });
});
