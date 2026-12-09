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

import { detectInstalledPlatformStates } from "../../../src/main/services/skill-installer-platform";
import { invalidateCustomPathsCache } from "../../../src/main/services/skill-installer-utils";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Wave 4 Desktop grok-app anti-false-positive detection and grok isolation", () => {
  const originalHome = process.env.HOME;
  const originalGrokAppHome = process.env.GROK_APP_HOME;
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
    if (originalGrokAppHome === undefined) {
      delete process.env.GROK_APP_HOME;
    } else {
      process.env.GROK_APP_HOME = originalGrokAppHome;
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

  it("detects Grok App via macOS bundle, non-symlink config.toml/AGENTS.md/skills, or $GROK_APP_HOME while rejecting empty dirs, symlinks, and grok bleed-through", async () => {
    const sandbox = await makeTempDir("grok-app-detect-");
    const fakeHome = path.join(sandbox, "home");
    const grokBuildDir = path.join(fakeHome, ".grok");
    const grokAppAgentHome = path.join(
      fakeHome,
      "Library",
      "Application Support",
      "com.grokapp.grok-app",
      "agent-home",
    );
    await fs.mkdir(grokBuildDir, { recursive: true });
    await fs.writeFile(
      path.join(grokBuildDir, "config.toml"),
      '[models]\ndefault = "grok"\n',
      "utf8",
    );
    await fs.mkdir(path.join(grokAppAgentHome, "skills"), { recursive: true });
    process.env.HOME = fakeHome;
    delete process.env.GROK_APP_HOME;

    // 1. 仅存在 ~/.grok 与空的 agent-home/skills -> grok=installed，但 grok-app=not-installed
    const emptyMac = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(emptyMac.grok?.installState).toBe("installed");
    expect(emptyMac["grok-app"]?.installState).toBe("not-installed");

    // 2. macOS 匹配 com.grokapp.grok-app 的 .app -> installed
    const bundleMac = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: async (candidate) =>
        candidate === "/Applications/Grok App.app" ||
        candidate === "/Applications/Grok App.app/Contents/Info.plist",
      readFile: async () =>
        "<plist><dict><key>CFBundleIdentifier</key><string>com.grokapp.grok-app</string></dict></plist>",
      resolveExecutable: async () => null,
    });
    expect(bundleMac["grok-app"]?.installState).toBe("installed");

    // 3. 非软链 config.toml -> installed；软链 config.toml -> not-installed
    const configTomlPath = path.join(grokAppAgentHome, "config.toml");
    await fs.writeFile(configTomlPath, '[models]\ndefault = "grok"\n', "utf8");
    const withConfigMac = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withConfigMac["grok-app"]?.installState).toBe("installed");

    if (process.platform !== "win32") {
      const outsideToml = path.join(sandbox, "outside.toml");
      await fs.writeFile(outsideToml, '[models]\ndefault = "grok"\n', "utf8");
      await fs.rm(configTomlPath);
      await fs.symlink(outsideToml, configTomlPath);
      const linkedConfigMac = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedConfigMac["grok-app"]?.installState).toBe("not-installed");
      await fs.rm(configTomlPath);
    } else {
      await fs.rm(configTomlPath);
    }

    // 4. 非软链 skills/<name>/SKILL.md -> installed
    const skillDir = path.join(grokAppAgentHome, "skills", "demo-skill");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: demo-skill\n---\n# Demo\n",
      "utf8",
    );
    const withSkillMac = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withSkillMac["grok-app"]?.installState).toBe("installed");
    await fs.rm(skillDir, { recursive: true, force: true });

    // 5. 有效 $GROK_APP_HOME/agent-home/AGENTS.md -> installed；软链 $GROK_APP_HOME 安全回退不误报
    const envHome = path.join(sandbox, "env-grok-app");
    const envAgentHome = path.join(envHome, "agent-home");
    await fs.mkdir(envAgentHome, { recursive: true });
    await fs.writeFile(
      path.join(envAgentHome, "AGENTS.md"),
      "# Grok App Rules\n",
      "utf8",
    );
    process.env.GROK_APP_HOME = envHome;
    const withEnvLinux = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(withEnvLinux["grok-app"]?.installState).toBe("installed");

    if (process.platform !== "win32") {
      const linkedEnvHome = path.join(sandbox, "linked-env-grok-app");
      await fs.symlink(envHome, linkedEnvHome);
      process.env.GROK_APP_HOME = linkedEnvHome;
      const linkedEnvLinux = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(linkedEnvLinux["grok-app"]?.installState).toBe("not-installed");
    }
  });
});
