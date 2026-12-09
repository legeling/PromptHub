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
  installClaudeDesktopSkill,
  uninstallClaudeDesktopPlatformSkill,
  uninstallClaudeDesktopSkill,
} from "../src/skills/claude-desktop-skill-platform";
import { readAccountManifestObject } from "../src/skills/claude-desktop-skill-manifest";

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

    // 验证账号 A manifest 无损维护：保留顶层自定义字段、用户条目原始字段（含数字 updatedAt）、数字 lastUpdated；仅托管条目写 ISO updatedAt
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
    expect(userOwnEntry).toEqual({
      skillId: "user-own",
      name: "user-own",
      description: "Handcrafted",
      creatorType: "user",
      syncManaged: true,
      updatedAt: 1700000000000,
      enabled: true,
    });
    expect(briefEntryA).toMatchObject({
      skillId: "daily-brief",
      name: "daily-brief",
      description: "Summarize daily notes",
      creatorType: "user",
      syncManaged: false,
      enabled: true,
      managedBy: "prompthub",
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

    // 8. 平台按路径单卸载校验越界、严拒未托管用户目录、仅允许卸载托管副本
    await expect(
      uninstallClaudeDesktopPlatformSkill(
        platform!,
        path.join(sandbox, "outside"),
        { overrides: { "claude-desktop": desktopRoot } },
      ),
    ).rejects.toThrow(/outside initialized Claude Desktop accounts/i);

    await expect(
      uninstallClaudeDesktopPlatformSkill(
        platform!,
        path.join(accountA, "skills", "user-own"),
        { overrides: { "claude-desktop": desktopRoot } },
      ),
    ).rejects.toThrow(/并非由 PromptHub 托管/);
    expect(fs.existsSync(path.join(accountA, "skills", "user-own", "SKILL.md"))).toBe(
      true,
    );
    const manifestAAfterRefusedRemove = JSON.parse(
      await fsp.readFile(path.join(accountA, "manifest.json"), "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(
      manifestAAfterRefusedRemove.skills.map((entry) => entry.skillId),
    ).toEqual(["user-own"]);
    expect(manifestAAfterRefusedRemove.skills[0]?.updatedAt).toBe(1700000000000);

    // 重新分发托管副本后，按路径单卸载仅移除账号 A 的托管副本与清单项，不伤及未托管 user-own 与账号 B
    await platformService.installSkillMd(
      "daily-brief",
      skillContent,
      "claude-desktop",
      sourceSkillDir,
    );
    await uninstallClaudeDesktopPlatformSkill(
      platform!,
      path.join(accountA, "skills", "daily-brief"),
      { overrides: { "claude-desktop": desktopRoot } },
    );
    expect(fs.existsSync(path.join(accountA, "skills", "daily-brief"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(accountB, "skills", "daily-brief"))).toBe(
      true,
    );
    const manifestAAfterManagedRemove = JSON.parse(
      await fsp.readFile(path.join(accountA, "manifest.json"), "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(
      manifestAAfterManagedRemove.skills.map((entry) => entry.skillId),
    ).toEqual(["user-own"]);
  });

  it("enforces source SKILL.md validation, rejects corrupt credentials, blocks symlinked skills dirs on uninstall, rolls back partial multi-account failures, and cleans stale managed manifest entries on retry", async () => {
    const sandbox = createTempDir("claude-desktop-hardening-");
    const userDataDir = path.join(sandbox, "user-data");
    fs.mkdirSync(userDataDir, { recursive: true });
    configureRuntimePaths({ userDataPath: userDataDir });
    const desktopRoot = path.join(sandbox, "Claude");
    const pluginBase = path.join(
      desktopRoot,
      "local-agent-mode-sessions",
      "skills-plugin",
    );
    const platform = getPlatformById("claude-desktop")!;
    const options = { overrides: { "claude-desktop": desktopRoot } };

    const accountA = path.join(pluginBase, "org-1", "acct-a");
    const accountB = path.join(pluginBase, "org-1", "acct-b");
    const badPluginAcct = path.join(pluginBase, "org-1", "bad-plugin");
    const arrayPluginAcct = path.join(pluginBase, "org-1", "array-plugin");
    const badManifestAcct = path.join(pluginBase, "org-1", "bad-manifest");

    fs.mkdirSync(accountA, { recursive: true });
    const initialManifestA = `${JSON.stringify(
      {
        lastUpdated: 1700000000000,
        skills: [
          {
            skillId: "keep-unmanaged",
            name: "keep-unmanaged",
            updatedAt: 1700000123456,
            syncManaged: true,
          },
        ],
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(path.join(accountA, "manifest.json"), initialManifestA, "utf8");

    fs.mkdirSync(path.join(accountB, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(accountB, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "anthropic-skills" }),
      "utf8",
    );

    // 损坏 JSON 与非对象 plugin.json / manifest.json 均不得被识别为已初始化账号
    fs.mkdirSync(path.join(badPluginAcct, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(badPluginAcct, ".claude-plugin", "plugin.json"),
      "{not-valid-json",
      "utf8",
    );
    fs.mkdirSync(path.join(arrayPluginAcct, ".claude-plugin"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(arrayPluginAcct, ".claude-plugin", "plugin.json"),
      "[]",
      "utf8",
    );
    fs.mkdirSync(path.join(badManifestAcct, ".claude-plugin"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(badManifestAcct, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "valid-plugin-behind-corrupt-manifest" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(badManifestAcct, "manifest.json"),
      "{broken-manifest",
      "utf8",
    );

    const discovered = await discoverClaudeDesktopAccountRoots(desktopRoot);
    expect(discovered).toEqual([accountA, accountB]);

    // 源包缺少 SKILL.md 严拒分发
    const missingEntrySource = path.join(sandbox, "src-missing-entry");
    fs.mkdirSync(missingEntrySource, { recursive: true });
    fs.writeFileSync(
      path.join(missingEntrySource, "README.md"),
      "no entry\n",
      "utf8",
    );
    await expect(
      installClaudeDesktopSkill(platform, "broken-pkg", missingEntrySource, options),
    ).rejects.toThrow(/缺少合法 SKILL\.md/);
    expect(fs.existsSync(path.join(accountA, "skills", "broken-pkg"))).toBe(
      false,
    );
    expect(fs.readFileSync(path.join(accountA, "manifest.json"), "utf8")).toBe(
      initialManifestA,
    );

    // 源包 SKILL.md 为符号链接严拒分发
    if (process.platform !== "win32") {
      const externalMd = path.join(sandbox, "external-skill.md");
      fs.writeFileSync(
        externalMd,
        "---\nname: linked-entry\ndescription: Outside\n---\n# Outside\n",
        "utf8",
      );
      const symlinkEntrySource = path.join(sandbox, "src-symlink-entry");
      fs.mkdirSync(symlinkEntrySource, { recursive: true });
      fs.symlinkSync(externalMd, path.join(symlinkEntrySource, "SKILL.md"));
      await expect(
        installClaudeDesktopSkill(
          platform,
          "linked-entry",
          symlinkEntrySource,
          options,
        ),
      ).rejects.toThrow(/符号链接/);
      expect(fs.existsSync(path.join(accountA, "skills", "linked-entry"))).toBe(
        false,
      );
      expect(fs.existsSync(path.join(accountB, "manifest.json"))).toBe(false);
    }

    // 准备合法源包 v1 与 v2
    const validSourceV1 = path.join(sandbox, "src-atomic-v1");
    fs.mkdirSync(validSourceV1, { recursive: true });
    fs.writeFileSync(
      path.join(validSourceV1, "SKILL.md"),
      "---\nname: atomic-skill\ndescription: Version 1\n---\n# V1\n",
      "utf8",
    );
    const validSourceV2 = path.join(sandbox, "src-atomic-v2");
    fs.mkdirSync(validSourceV2, { recursive: true });
    fs.writeFileSync(
      path.join(validSourceV2, "SKILL.md"),
      "---\nname: atomic-skill\ndescription: Version 2\n---\n# V2\n",
      "utf8",
    );

    // 多账号分发原子回滚：账号 B 根目录只读导致写 manifest.json 失败时，回滚账号 A 副本与清单及账号 B 半写副本
    if (process.platform !== "win32") {
      fs.mkdirSync(path.join(accountB, "skills"), { recursive: true });
      fs.chmodSync(accountB, 0o555);
      try {
        await expect(
          installClaudeDesktopSkill(
            platform,
            "atomic-skill",
            validSourceV1,
            options,
          ),
        ).rejects.toThrow();
      } finally {
        fs.chmodSync(accountB, 0o755);
      }
      expect(fs.existsSync(path.join(accountA, "skills", "atomic-skill"))).toBe(
        false,
      );
      expect(fs.existsSync(path.join(accountB, "skills", "atomic-skill"))).toBe(
        false,
      );
      expect(fs.readFileSync(path.join(accountA, "manifest.json"), "utf8")).toBe(
        initialManifestA,
      );
      expect(fs.existsSync(path.join(accountB, "manifest.json"))).toBe(false);
    }

    // 正常分发 v1 至两账号，再模拟更新 v2 时账号 B skills 目录不可写 -> 账号 A 回滚至 v1
    await installClaudeDesktopSkill(
      platform,
      "atomic-skill",
      validSourceV1,
      options,
    );
    const manifestAAfterV1 = fs.readFileSync(
      path.join(accountA, "manifest.json"),
      "utf8",
    );
    if (process.platform !== "win32") {
      fs.chmodSync(path.join(accountB, "skills"), 0o555);
      try {
        await expect(
          installClaudeDesktopSkill(
            platform,
            "atomic-skill",
            validSourceV2,
            options,
          ),
        ).rejects.toThrow();
      } finally {
        fs.chmodSync(path.join(accountB, "skills"), 0o755);
      }
      expect(
        fs.readFileSync(
          path.join(accountA, "skills", "atomic-skill", "SKILL.md"),
          "utf8",
        ),
      ).toContain("# V1");
      expect(fs.readFileSync(path.join(accountA, "manifest.json"), "utf8")).toBe(
        manifestAAfterV1,
      );
    }

    // 卸载重试清理失效托管清单项：模拟账号 A 目录已被删但 manifest.json 仍残留托管项（同时含未托管旁项）
    fs.rmSync(path.join(accountA, "skills", "atomic-skill"), {
      recursive: true,
      force: true,
    });
    await uninstallClaudeDesktopSkill(platform, "atomic-skill", options);
    expect(fs.existsSync(path.join(accountB, "skills", "atomic-skill"))).toBe(
      false,
    );
    const manifestAAfterRetry = JSON.parse(
      fs.readFileSync(path.join(accountA, "manifest.json"), "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(manifestAAfterRetry.skills).toEqual([
      {
        skillId: "keep-unmanaged",
        name: "keep-unmanaged",
        updatedAt: 1700000123456,
        syncManaged: true,
      },
    ]);
    const manifestBAfterRetry = JSON.parse(
      fs.readFileSync(path.join(accountB, "manifest.json"), "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(manifestBAfterRetry.skills).toEqual([]);

    // 按路径卸载也支持清理目录已缺失的失效托管清单项
    await installClaudeDesktopSkill(
      platform,
      "atomic-skill",
      validSourceV1,
      options,
    );
    fs.rmSync(path.join(accountA, "skills", "atomic-skill"), {
      recursive: true,
      force: true,
    });
    await uninstallClaudeDesktopPlatformSkill(
      platform,
      path.join(accountA, "skills", "atomic-skill"),
      options,
    );
    const manifestAAfterPathRetry = JSON.parse(
      fs.readFileSync(path.join(accountA, "manifest.json"), "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(
      manifestAAfterPathRetry.skills.map((entry) => entry.skillId),
    ).toEqual(["keep-unmanaged"]);

    // 多账号卸载原子回滚：账号 B 根目录只读导致写 manifest.json 失败时，账号 A 被删目录与清单必须完整回滚
    if (process.platform !== "win32") {
      await installClaudeDesktopSkill(
        platform,
        "atomic-skill",
        validSourceV1,
        options,
      );
      const manifestABeforeFailedUninstall = fs.readFileSync(
        path.join(accountA, "manifest.json"),
        "utf8",
      );
      fs.chmodSync(accountB, 0o555);
      try {
        await expect(
          uninstallClaudeDesktopSkill(platform, "atomic-skill", options),
        ).rejects.toThrow();
      } finally {
        fs.chmodSync(accountB, 0o755);
      }
      expect(
        fs.existsSync(
          path.join(accountA, "skills", "atomic-skill", "SKILL.md"),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(accountB, "skills", "atomic-skill", "SKILL.md"),
        ),
      ).toBe(true);
      expect(
        fs.readFileSync(path.join(accountA, "manifest.json"), "utf8"),
      ).toBe(manifestABeforeFailedUninstall);
    }

    // 两条卸载路径对符号链接 skills/ 父目录严格 fail-closed 拦截，绝不越界删除外部目录
    if (process.platform !== "win32") {
      const outsideSkillsDir = path.join(sandbox, "outside-skills-victim");
      const outsideManagedCopy = path.join(outsideSkillsDir, "atomic-skill");
      fs.mkdirSync(outsideManagedCopy, { recursive: true });
      fs.writeFileSync(
        path.join(outsideManagedCopy, ".prompthub-managed.json"),
        JSON.stringify({
          managedBy: "prompthub",
          skillName: "atomic-skill",
          updatedAt: new Date().toISOString(),
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(outsideManagedCopy, "SKILL.md"),
        "---\nname: atomic-skill\n---\n# Victim\n",
        "utf8",
      );
      const acctBSkillsDir = path.join(accountB, "skills");
      fs.rmSync(acctBSkillsDir, { recursive: true, force: true });
      fs.symlinkSync(outsideSkillsDir, acctBSkillsDir);

      await expect(
        uninstallClaudeDesktopSkill(platform, "atomic-skill", options),
      ).rejects.toThrow(/symlinked/i);
      await expect(
        uninstallClaudeDesktopPlatformSkill(
          platform,
          path.join(acctBSkillsDir, "atomic-skill"),
          options,
        ),
      ).rejects.toThrow(/symlinked/i);
      expect(fs.existsSync(path.join(outsideManagedCopy, "SKILL.md"))).toBe(
        true,
      );
    }
  });

  it("respects read-only 0444 manifests and preserves file modes, restores relative symlinks via same-dir rename without backup leftovers, removes only managed entries on same-ID duplicates, and rejects invalid UTF-8 bytes", async () => {
    const sandbox = createTempDir("claude-desktop-final-p1-");
    const userDataDir = path.join(sandbox, "user-data");
    fs.mkdirSync(userDataDir, { recursive: true });
    configureRuntimePaths({ userDataPath: userDataDir });
    const desktopRoot = path.join(sandbox, "Claude");
    const pluginBase = path.join(
      desktopRoot,
      "local-agent-mode-sessions",
      "skills-plugin",
    );
    const platform = getPlatformById("claude-desktop")!;
    const options = { overrides: { "claude-desktop": desktopRoot } };

    const accountA = path.join(pluginBase, "org-1", "acct-a");
    const accountB = path.join(pluginBase, "org-1", "acct-b");
    const badUtf8ManifestAcct = path.join(pluginBase, "org-1", "bad-utf8-m");
    const badUtf8PluginAcct = path.join(pluginBase, "org-1", "bad-utf8-p");

    fs.mkdirSync(accountA, { recursive: true });
    fs.mkdirSync(accountB, { recursive: true });
    const initialManifestA = `${JSON.stringify({ lastUpdated: 1700000000000, skills: [] }, null, 2)}\n`;
    const initialManifestB = `${JSON.stringify({ lastUpdated: 1700000000000, skills: [] }, null, 2)}\n`;
    const manifestAPath = path.join(accountA, "manifest.json");
    const manifestBPath = path.join(accountB, "manifest.json");
    fs.writeFileSync(manifestAPath, initialManifestA, "utf8");
    fs.writeFileSync(manifestBPath, initialManifestB, "utf8");

    // P1 ④: 非法 UTF-8 字节（0xFF）的 manifest.json 与 plugin.json 必须拒认且原字节不变
    fs.mkdirSync(badUtf8ManifestAcct, { recursive: true });
    const badManifestBytes = Buffer.concat([
      Buffer.from('{"lastUpdated":1,"skills":[{"skillId":"x","description":"'),
      Buffer.from([0xff]),
      Buffer.from('"}]}'),
    ]);
    const badManifestPath = path.join(badUtf8ManifestAcct, "manifest.json");
    fs.writeFileSync(badManifestPath, badManifestBytes);

    fs.mkdirSync(path.join(badUtf8PluginAcct, ".claude-plugin"), {
      recursive: true,
    });
    const badPluginBytes = Buffer.concat([
      Buffer.from('{"name":"bad-'),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    const badPluginPath = path.join(
      badUtf8PluginAcct,
      ".claude-plugin",
      "plugin.json",
    );
    fs.writeFileSync(badPluginPath, badPluginBytes);

    const validAccounts = await discoverClaudeDesktopAccountRoots(desktopRoot);
    expect(validAccounts).toEqual([accountA, accountB]);
    await expect(
      readAccountManifestObject(badUtf8ManifestAcct),
    ).rejects.toThrow(/Invalid UTF-8/i);
    expect(fs.readFileSync(badManifestPath).equals(badManifestBytes)).toBe(true);
    expect(fs.readFileSync(badPluginPath).equals(badPluginBytes)).toBe(true);

    // 准备合法源包 v1 与 v2
    const srcV1 = path.join(sandbox, "src-v1");
    const srcV2 = path.join(sandbox, "src-v2");
    fs.mkdirSync(srcV1, { recursive: true });
    fs.mkdirSync(srcV2, { recursive: true });
    fs.writeFileSync(
      path.join(srcV1, "SKILL.md"),
      "---\nname: rel-link-skill\ndescription: V1\n---\n# V1\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(srcV2, "SKILL.md"),
      "---\nname: rel-link-skill\ndescription: V2\n---\n# V2\n",
      "utf8",
    );

    // P1 ①: 0444 只读 manifest.json 拒覆盖并触发多账号回滚；可写文件保留 0644 原权限位
    if (process.platform !== "win32") {
      fs.chmodSync(manifestAPath, 0o644);
      fs.chmodSync(manifestBPath, 0o444);
      try {
        await expect(
          installClaudeDesktopSkill(platform, "rel-link-skill", srcV1, options),
        ).rejects.toThrow();
      } finally {
        expect(fs.statSync(manifestBPath).mode & 0o777).toBe(0o444);
        expect(fs.readFileSync(manifestBPath, "utf8")).toBe(initialManifestB);
        fs.chmodSync(manifestBPath, 0o644);
      }
      expect(
        fs.existsSync(path.join(accountA, "skills", "rel-link-skill")),
      ).toBe(false);
      expect(
        fs.existsSync(path.join(accountB, "skills", "rel-link-skill")),
      ).toBe(false);
      expect(fs.readFileSync(manifestAPath, "utf8")).toBe(initialManifestA);
      expect(fs.statSync(manifestAPath).mode & 0o777).toBe(0o644);

      // 恢复可写后安装成功，且保留 0644 权限位不被收窄为 0600
      await installClaudeDesktopSkill(
        platform,
        "rel-link-skill",
        srcV1,
        options,
      );
      expect(fs.statSync(manifestAPath).mode & 0o777).toBe(0o644);
      expect(fs.statSync(manifestBPath).mode & 0o777).toBe(0o644);

      // P1 ②: 在账号 A 已安装副本内植入相对软链与只读子目录，更新/卸载在第 2 账号失败时同目录 rename 原样换回且零 .backup-* 残留
      const acctASkillDir = path.join(accountA, "skills", "rel-link-skill");
      const relativeLinkPath = path.join(acctASkillDir, "alias.md");
      fs.symlinkSync("./SKILL.md", relativeLinkPath);
      const nestedReadOnlyDir = path.join(acctASkillDir, "nested-ro");
      fs.mkdirSync(nestedReadOnlyDir, { recursive: true });
      fs.writeFileSync(path.join(nestedReadOnlyDir, "note.txt"), "keep", "utf8");
      fs.chmodSync(nestedReadOnlyDir, 0o555);

      const manifestABeforeUpdate = fs.readFileSync(manifestAPath, "utf8");
      fs.chmodSync(manifestBPath, 0o444);
      try {
        await expect(
          installClaudeDesktopSkill(platform, "rel-link-skill", srcV2, options),
        ).rejects.toThrow();
      } finally {
        fs.chmodSync(manifestBPath, 0o644);
      }
      expect(fs.readFileSync(path.join(acctASkillDir, "SKILL.md"), "utf8")).toContain(
        "# V1",
      );
      expect(fs.lstatSync(relativeLinkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(relativeLinkPath)).toBe("./SKILL.md");
      expect(fs.readFileSync(manifestAPath, "utf8")).toBe(manifestABeforeUpdate);
      expect(
        fs
          .readdirSync(path.join(accountA, "skills"))
          .filter((name) => name.includes(".backup-") || name.includes(".staging-")),
      ).toEqual([]);
      expect(
        fs
          .readdirSync(path.join(accountB, "skills"))
          .filter((name) => name.includes(".backup-") || name.includes(".staging-")),
      ).toEqual([]);

      // 卸载在第 2 账号 0444 清单处失败时，同样同目录 rename 原样换回并保留相对软链与零 .backup-*
      fs.chmodSync(manifestBPath, 0o444);
      try {
        await expect(
          uninstallClaudeDesktopSkill(platform, "rel-link-skill", options),
        ).rejects.toThrow();
      } finally {
        fs.chmodSync(manifestBPath, 0o644);
      }
      expect(fs.lstatSync(relativeLinkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(relativeLinkPath)).toBe("./SKILL.md");
      expect(
        fs
          .readdirSync(path.join(accountA, "skills"))
          .filter((name) => name.includes(".backup-")),
      ).toEqual([]);

      // 两账号均可写时更新到 v2 成功，即便旧备份含只读子目录也会在提交阶段彻底清理，无 .backup-* 残留
      await installClaudeDesktopSkill(
        platform,
        "rel-link-skill",
        srcV2,
        options,
      );
      expect(fs.readFileSync(path.join(acctASkillDir, "SKILL.md"), "utf8")).toContain(
        "# V2",
      );
      expect(
        fs
          .readdirSync(path.join(accountA, "skills"))
          .filter((name) => name.includes(".backup-") || name.includes(".staging-")),
      ).toEqual([]);
      expect(
        fs
          .readdirSync(path.join(accountB, "skills"))
          .filter((name) => name.includes(".backup-") || name.includes(".staging-")),
      ).toEqual([]);
    } else {
      await installClaudeDesktopSkill(
        platform,
        "rel-link-skill",
        srcV2,
        options,
      );
    }

    // P1 ③: 同 ID 托管 + 未托管双记录，按路径卸载与缺目录重试卸载严格仅删托管项，保留未托管项
    const dualUnmanagedEntry = {
      skillId: "rel-link-skill",
      name: "rel-link-skill",
      description: "User unmanaged duplicate",
      creatorType: "user",
      syncManaged: true,
      updatedAt: 1700000000999,
      enabled: true,
    };
    const currentManifestA = JSON.parse(
      fs.readFileSync(manifestAPath, "utf8"),
    ) as { lastUpdated: unknown; skills: Array<Record<string, unknown>> };
    const managedEntryA = currentManifestA.skills.find(
      (item) =>
        item.skillId === "rel-link-skill" && item.managedBy === "prompthub",
    );
    expect(managedEntryA).toBeDefined();
    currentManifestA.skills = [dualUnmanagedEntry, managedEntryA!];
    fs.writeFileSync(
      manifestAPath,
      `${JSON.stringify(currentManifestA, null, 2)}\n`,
      "utf8",
    );

    await uninstallClaudeDesktopPlatformSkill(
      platform,
      path.join(accountA, "skills", "rel-link-skill"),
      options,
    );
    const manifestAAfterDualPathRemove = JSON.parse(
      fs.readFileSync(manifestAPath, "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(manifestAAfterDualPathRemove.skills).toEqual([dualUnmanagedEntry]);

    // 账号 B 目录已缺失且存在同 ID 未托管 + 托管双记录时，重试卸载严格仅清理托管项
    const currentManifestB = JSON.parse(
      fs.readFileSync(manifestBPath, "utf8"),
    ) as { lastUpdated: unknown; skills: Array<Record<string, unknown>> };
    const managedEntryB = currentManifestB.skills.find(
      (item) =>
        item.skillId === "rel-link-skill" && item.managedBy === "prompthub",
    );
    expect(managedEntryB).toBeDefined();
    currentManifestB.skills = [dualUnmanagedEntry, managedEntryB!];
    fs.writeFileSync(
      manifestBPath,
      `${JSON.stringify(currentManifestB, null, 2)}\n`,
      "utf8",
    );
    fs.rmSync(path.join(accountB, "skills", "rel-link-skill"), {
      recursive: true,
      force: true,
    });

    await uninstallClaudeDesktopSkill(platform, "rel-link-skill", options);
    const manifestBAfterDualRetry = JSON.parse(
      fs.readFileSync(manifestBPath, "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(manifestBAfterDualRetry.skills).toEqual([dualUnmanagedEntry]);
  });
});
