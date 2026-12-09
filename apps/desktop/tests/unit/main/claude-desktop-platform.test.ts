import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getDatabaseMock } = vi.hoisted(() => ({
  getDatabaseMock: vi.fn(),
}));

vi.mock("../../../src/main/database", () => ({
  getDatabase: getDatabaseMock,
}));

import { SkillInstaller } from "../../../src/main/services/skill-installer";
import { detectInstalledPlatformStates } from "../../../src/main/services/skill-installer-platform";
import { invalidateCustomPathsCache } from "../../../src/main/services/skill-installer-utils";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Wave 4 Desktop claude-desktop detection and Cowork multi-account scan", () => {
  const originalHome = process.env.HOME;
  const originalAppData = process.env.APPDATA;
  const originalLocalAppData = process.env.LOCALAPPDATA;

  beforeEach(() => {
    invalidateCustomPathsCache();
    getDatabaseMock.mockReturnValue({
      prepare: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue(undefined),
        all: vi.fn().mockReturnValue([]),
      }),
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalAppData === undefined) {
      delete process.env.APPDATA;
    } else {
      process.env.APPDATA = originalAppData;
    }
    if (originalLocalAppData === undefined) {
      delete process.env.LOCALAPPDATA;
    } else {
      process.env.LOCALAPPDATA = originalLocalAppData;
    }
    invalidateCustomPathsCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("prevents false positives on empty dirs, Electron cache leftovers, and symlinks while accurately detecting macOS bundle and non-macOS substantive installs", async () => {
    const sandbox = await makeTempDir("claude-desktop-detect-");
    const fakeHome = path.join(sandbox, "home");
    const linuxRoot = path.join(fakeHome, ".config", "Claude");
    const darwinRoot = path.join(
      fakeHome,
      "Library",
      "Application Support",
      "Claude",
    );
    await fs.mkdir(linuxRoot, { recursive: true });
    await fs.mkdir(darwinRoot, { recursive: true });
    process.env.HOME = fakeHome;

    // 1. macOS 仅存在空/残留数据目录但无匹配 .app Bundle ID -> not-installed
    await fs.writeFile(
      path.join(darwinRoot, "claude_desktop_config.json"),
      "{}\n",
      "utf8",
    );
    const darwinMissingApp = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: async (candidate) =>
        candidate === darwinRoot ||
        candidate === path.join(darwinRoot, "claude_desktop_config.json"),
      resolveExecutable: async () => null,
    });
    expect(darwinMissingApp["claude-desktop"]?.installState).toBe(
      "not-installed",
    );

    // 2. macOS 存在匹配 com.anthropic.claudefordesktop 的 .app -> installed
    const darwinWithBundle = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: async (candidate) =>
        candidate === "/Applications/Claude.app" ||
        candidate === "/Applications/Claude.app/Contents/Info.plist",
      readFile: async () =>
        "<plist><dict><key>CFBundleIdentifier</key><string>com.anthropic.claudefordesktop</string></dict></plist>",
      resolveExecutable: async () => null,
    });
    expect(darwinWithBundle["claude-desktop"]?.installState).toBe("installed");

    // 3. Linux/Windows 仅存在 Electron 缓存残留目录（Cache / GPUCache / Local Storage）-> not-installed
    await fs.mkdir(path.join(linuxRoot, "Cache"), { recursive: true });
    await fs.mkdir(path.join(linuxRoot, "GPUCache"), { recursive: true });
    await fs.writeFile(
      path.join(linuxRoot, "Cache", "data_0"),
      "cache-leftover",
      "utf8",
    );
    const linuxLeftoverOnly = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(linuxLeftoverOnly["claude-desktop"]?.installState).toBe(
      "not-installed",
    );

    // 4. 仅存在真实非软链 claude_desktop_config.json -> installed
    const linuxConfigPath = path.join(linuxRoot, "claude_desktop_config.json");
    await fs.writeFile(linuxConfigPath, JSON.stringify({ mcpServers: {} }), "utf8");
    const linuxWithConfig = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(linuxWithConfig["claude-desktop"]?.installState).toBe("installed");

    // 5. 软链配置文件不得误报 installed
    if (process.platform !== "win32") {
      const outside = path.join(sandbox, "outside.json");
      await fs.writeFile(outside, "{}", "utf8");
      await fs.rm(linuxConfigPath);
      await fs.symlink(outside, linuxConfigPath);
      const linuxSymlinkConfig = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(linuxSymlinkConfig["claude-desktop"]?.installState).toBe(
        "not-installed",
      );
    }
  });

  it("discovers real multi-account Cowork skills via scanPlatformSkills while strictly blocking symlinks and uninitialized accounts", async () => {
    const sandbox = await makeTempDir("claude-desktop-scan-");
    const fakeHome = path.join(sandbox, "home");
    let desktopRoot = path.join(fakeHome, ".config", "Claude");
    if (process.platform === "darwin") {
      desktopRoot = path.join(
        fakeHome,
        "Library",
        "Application Support",
        "Claude",
      );
    } else if (process.platform === "win32") {
      desktopRoot = path.join(fakeHome, "AppData", "Roaming", "Claude");
      process.env.APPDATA = path.join(fakeHome, "AppData", "Roaming");
    }
    process.env.HOME = fakeHome;

    const pluginBase = path.join(
      desktopRoot,
      "local-agent-mode-sessions",
      "skills-plugin",
    );
    const accountA = path.join(pluginBase, "org-1", "acct-a");
    const accountB = path.join(pluginBase, "org-1", "acct-b");
    const uninitialized = path.join(pluginBase, "org-1", "uninit");

    await fs.mkdir(path.join(accountA, "skills", "alpha-skill"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(accountA, "manifest.json"),
      JSON.stringify({
        lastUpdated: "2026-01-01T00:00:00.000Z",
        skills: [{ skillId: "alpha-skill", name: "alpha-skill" }],
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(accountA, "skills", "alpha-skill", "SKILL.md"),
      "---\nname: alpha-skill\ndescription: Alpha\n---\n# Alpha\n",
      "utf8",
    );

    await fs.mkdir(path.join(accountB, ".claude-plugin"), { recursive: true });
    await fs.writeFile(
      path.join(accountB, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "anthropic-skills" }),
      "utf8",
    );
    await fs.mkdir(path.join(accountB, "skills", "beta-skill"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(accountB, "skills", "beta-skill", "SKILL.md"),
      "---\nname: beta-skill\ndescription: Beta\n---\n# Beta\n",
      "utf8",
    );

    // 未初始化账号中的同名目录不得被扫描发现
    await fs.mkdir(path.join(uninitialized, "skills", "ghost-skill"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(uninitialized, "skills", "ghost-skill", "SKILL.md"),
      "---\nname: ghost-skill\n---\n# Ghost\n",
      "utf8",
    );

    if (process.platform !== "win32") {
      const outside = path.join(sandbox, "outside");
      await fs.mkdir(path.join(outside, "escaped-skill"), { recursive: true });
      await fs.writeFile(
        path.join(outside, "escaped-skill", "SKILL.md"),
        "---\nname: escaped-skill\n---\n# Escaped\n",
        "utf8",
      );
      await fs.symlink(
        path.join(outside, "escaped-skill"),
        path.join(accountA, "skills", "linked-subdir"),
      );

      await fs.mkdir(path.join(accountA, "skills", "symlink-md"), {
        recursive: true,
      });
      await fs.symlink(
        path.join(outside, "escaped-skill", "SKILL.md"),
        path.join(accountA, "skills", "symlink-md", "SKILL.md"),
      );
    }

    const scanned = await SkillInstaller.scanPlatformSkills("claude-desktop", {
      homeDir: fakeHome,
    });
    expect(scanned.scannedSkills.map((item) => item.name).sort()).toEqual([
      "alpha-skill",
      "beta-skill",
    ]);

    // 桌面通用扫描（无 customPaths）与 Agent 专页发现 100% 同口径：仅返回 2 个合法包，绝不混入未初始化账号或软链包
    const generalScanned = await SkillInstaller.scanLocalPreview();
    const generalClaudeDesktopNames = generalScanned
      .filter((item) => item.platforms.includes("Claude Desktop"))
      .map((item) => item.name)
      .sort();
    expect(generalClaudeDesktopNames).toEqual(["alpha-skill", "beta-skill"]);

    // 按路径卸载严格守住托管标记：未托管用户目录 alpha-skill 必须拒删且保留目录与 manifest
    await expect(
      SkillInstaller.uninstallPlatformSkill(
        "claude-desktop",
        path.join(accountA, "skills", "alpha-skill"),
      ),
    ).rejects.toThrow(/并非由 PromptHub 托管/);
    const manifestAfterRefused = JSON.parse(
      await fs.readFile(path.join(accountA, "manifest.json"), "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(manifestAfterRefused.skills.map((entry) => entry.skillId)).toEqual([
      "alpha-skill",
    ]);

    // PromptHub 托管副本可通过桌面按路径卸载正常清理，同时保留未托管 alpha-skill
    const managedSource = path.join(sandbox, "managed-source");
    await fs.mkdir(managedSource, { recursive: true });
    const managedContent =
      "---\nname: managed-skill\ndescription: Managed Copy\n---\n# Managed\n";
    await fs.writeFile(
      path.join(managedSource, "SKILL.md"),
      managedContent,
      "utf8",
    );
    await SkillInstaller.installSkillMd(
      "managed-skill",
      managedContent,
      "claude-desktop",
      managedSource,
    );
    await SkillInstaller.uninstallPlatformSkill(
      "claude-desktop",
      path.join(accountA, "skills", "managed-skill"),
    );
    const afterManifestA = JSON.parse(
      await fs.readFile(path.join(accountA, "manifest.json"), "utf8"),
    ) as { skills: Array<Record<string, unknown>> };
    expect(afterManifestA.skills.map((entry) => entry.skillId)).toEqual([
      "alpha-skill",
    ]);
  });
});
