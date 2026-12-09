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

import { getPlatformById } from "@prompthub/shared/constants/platforms";
import { SkillInstaller } from "../../../src/main/services/skill-installer";
import { detectInstalledPlatformStates } from "../../../src/main/services/skill-installer-platform";
import {
  getPlatformSkillsDir,
  invalidateCustomPathsCache,
} from "../../../src/main/services/skill-installer-utils";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Wave 4 Desktop zed anti-false-positive detection and no-skills safety", () => {
  const originalHome = process.env.HOME;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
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
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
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

  it("detects Zed via macOS bundle, CLI (cli-only), or non-symlink settings.json while rejecting empty dirs and symlinks", async () => {
    const sandbox = await makeTempDir("zed-detect-");
    const fakeHome = path.join(sandbox, "home");
    const zedConfigDir = path.join(fakeHome, ".config", "zed");
    await fs.mkdir(zedConfigDir, { recursive: true });
    process.env.HOME = fakeHome;
    delete process.env.XDG_CONFIG_HOME;

    // 1. macOS 仅空 ~/.config/zed、无 .app、无 CLI -> not-installed
    const emptyMac = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(emptyMac.zed?.installState).toBe("not-installed");

    // 2. macOS 仅存在 zed CLI、未初始化 settings.json 且无 .app -> cli-only
    const cliOnlyMac = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async (candidate) => {
        if (candidate === "zed") {
          return "/usr/local/bin/zed";
        }
        return null;
      },
    });
    expect(cliOnlyMac.zed?.installState).toBe("cli-only");

    // 3. macOS 存在匹配 dev.zed.Zed 的 .app -> installed
    const appBundleMac = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: async (candidate) =>
        candidate === "/Applications/Zed.app" ||
        candidate === "/Applications/Zed.app/Contents/Info.plist",
      readFile: async () =>
        "<plist><dict><key>CFBundleIdentifier</key><string>dev.zed.Zed</string></dict></plist>",
      resolveExecutable: async () => null,
    });
    expect(appBundleMac.zed?.installState).toBe("installed");

    // 4. 非软链 settings.json -> installed
    const settingsPath = path.join(zedConfigDir, "settings.json");
    await fs.writeFile(settingsPath, '{\n  "theme": "One Dark"\n}\n', "utf8");
    const settingsOnlyMac = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(settingsOnlyMac.zed?.installState).toBe("installed");

    // 5. 软链 settings.json 不得误报 installed
    if (process.platform !== "win32") {
      const outsideSettings = path.join(sandbox, "outside-settings.json");
      await fs.writeFile(outsideSettings, "{}\n", "utf8");
      await fs.rm(settingsPath);
      await fs.symlink(outsideSettings, settingsPath);
      const symlinkSettingsMac = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(symlinkSettingsMac.zed?.installState).toBe("not-installed");
    }

    // 6. Linux 支持安全 $XDG_CONFIG_HOME/zed/settings.json，软链 $XDG_CONFIG_HOME 安全回退不误报
    const xdgDir = path.join(sandbox, "xdg");
    const xdgZedDir = path.join(xdgDir, "zed");
    await fs.mkdir(xdgZedDir, { recursive: true });
    await fs.writeFile(
      path.join(xdgZedDir, "settings.json"),
      '{"context_servers":{}}\n',
      "utf8",
    );
    process.env.XDG_CONFIG_HOME = xdgDir;
    const linuxXdg = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(linuxXdg.zed?.installState).toBe("installed");

    if (process.platform !== "win32") {
      const linkedXdg = path.join(sandbox, "linked-xdg");
      await fs.symlink(xdgDir, linkedXdg);
      process.env.XDG_CONFIG_HOME = linkedXdg;
      const linuxLinkedXdg = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(linuxLinkedXdg.zed?.installState).toBe("not-installed");
    }
  });

  it("handles Zed gracefully across Desktop Skills discovery and uninstall without scanning or mutating ~/.config/zed", async () => {
    const sandbox = await makeTempDir("zed-no-skills-");
    const fakeHome = path.join(sandbox, "home");
    const zedConfigDir = path.join(fakeHome, ".config", "zed");
    // 即使 ~/.config/zed 内偶然存在 SKILL.md，也不得被当作 Zed Skills 扫描或卸载
    await fs.mkdir(path.join(zedConfigDir, "stray-folder"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(zedConfigDir, "stray-folder", "SKILL.md"),
      "---\nname: stray-zed-skill\n---\n# Stray\n",
      "utf8",
    );
    process.env.HOME = fakeHome;

    const platformScan = await SkillInstaller.scanPlatformSkills("zed", {
      homeDir: fakeHome,
    });
    expect(platformScan.skillsDir).toBe("");
    expect(platformScan.scannedSkills).toEqual([]);

    const generalScan = await SkillInstaller.scanLocalPreview();
    expect(
      generalScan.filter((item) => item.platforms.includes("Zed")),
    ).toEqual([]);

    await expect(
      SkillInstaller.uninstallPlatformSkill(
        "zed",
        path.join(zedConfigDir, "stray-folder"),
      ),
    ).rejects.toThrow(/does not support local skills/i);
    expect(
      await fs
        .stat(path.join(zedConfigDir, "stray-folder", "SKILL.md"))
        .then(() => true)
        .catch(() => false),
    ).toBe(true);

    // P1-4: getPlatformSkillsDir 必须前置拒绝 skillsSupported === false 平台，绝不解析到配置根
    const zed = getPlatformById("zed");
    expect(zed).toBeDefined();
    expect(() => getPlatformSkillsDir(zed!)).toThrow(
      /does not support local Skills/i,
    );
  });
});
