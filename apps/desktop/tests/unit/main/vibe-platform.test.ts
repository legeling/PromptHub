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

describe("Wave 5 Desktop vibe (Mistral Vibe) anti-false-positive detection", () => {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const originalVibeHome = process.env.VIBE_HOME;

  beforeEach(() => {
    invalidateCustomPathsCache();
    delete process.env.USERPROFILE;
    delete process.env.LOCALAPPDATA;
    delete process.env.VIBE_HOME;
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
    if (originalUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = originalUserProfile;
    }
    if (originalLocalAppData === undefined) {
      delete process.env.LOCALAPPDATA;
    } else {
      process.env.LOCALAPPDATA = originalLocalAppData;
    }
    if (originalVibeHome === undefined) {
      delete process.env.VIBE_HOME;
    } else {
      process.env.VIBE_HOME = originalVibeHome;
    }
    invalidateCustomPathsCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("rejects empty dirs, empty skills/, logs/cache/.DS_Store, symlinks, and invalid $VIBE_HOME while detecting config.toml, AGENTS.md, and substantive skills/", async () => {
    const sandbox = await makeTempDir("vibe-detect-");
    const fakeHome = path.join(sandbox, "home");
    const vibeRoot = path.join(fakeHome, ".vibe");
    await fs.mkdir(path.join(vibeRoot, "skills"), { recursive: true });
    await fs.mkdir(path.join(vibeRoot, "logs"), { recursive: true });
    await fs.mkdir(path.join(vibeRoot, "cache"), { recursive: true });
    await fs.writeFile(path.join(vibeRoot, ".DS_Store"), "", "utf8");
    process.env.HOME = fakeHome;

    // 1. 仅空 ~/.vibe、空 skills/、logs/cache/.DS_Store -> not-installed
    const emptyState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(emptyState.vibe?.installState).toBe("not-installed");
    expect(emptyState.vibe?.rootDirExists).toBe(true);

    // 2. 相对路径 / POSIX ~\relative / 普通文件 $VIBE_HOME 均不得误判为已安装
    const regularFile = path.join(sandbox, "vibe-regular-file");
    await fs.writeFile(regularFile, "plain\n", "utf8");
    for (const invalidEnv of [
      "relative-vibe-home",
      "~\\relative-vibe-home",
      regularFile,
    ]) {
      process.env.VIBE_HOME = invalidEnv;
      const invalidState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(invalidState.vibe?.installState).toBe("not-installed");
    }
    delete process.env.VIBE_HOME;

    // 3. 软链 config.toml / AGENTS.md / skills -> 拒绝误报（not-installed）
    if (process.platform !== "win32") {
      const outsideToml = path.join(sandbox, "outside-config.toml");
      await fs.writeFile(outsideToml, 'active_model = "devstral-2"\n', "utf8");
      const linkedToml = path.join(vibeRoot, "config.toml");
      await fs.symlink(outsideToml, linkedToml);

      const linkedState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(linkedState.vibe?.installState).toBe("not-installed");
      await fs.unlink(linkedToml);

      const outsideSkills = path.join(sandbox, "outside-skills");
      await fs.mkdir(path.join(outsideSkills, "demo"), { recursive: true });
      await fs.writeFile(
        path.join(outsideSkills, "demo", "SKILL.md"),
        "# Skill\n",
        "utf8",
      );
      await fs.rm(path.join(vibeRoot, "skills"), {
        recursive: true,
        force: true,
      });
      await fs.symlink(outsideSkills, path.join(vibeRoot, "skills"));

      const linkedSkillsState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(linkedSkillsState.vibe?.installState).toBe("not-installed");
      await fs.unlink(path.join(vibeRoot, "skills"));
      await fs.mkdir(path.join(vibeRoot, "skills"), { recursive: true });
    }

    // 4. 真实非软链 config.toml -> installed
    await fs.writeFile(
      path.join(vibeRoot, "config.toml"),
      'active_model = "devstral-2"\n',
      "utf8",
    );
    const tomlState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(tomlState.vibe?.installState).toBe("installed");
    await fs.unlink(path.join(vibeRoot, "config.toml"));

    // 5. 真实非软链 AGENTS.md -> installed
    await fs.writeFile(
      path.join(vibeRoot, "AGENTS.md"),
      "# Vibe Global Rules\n",
      "utf8",
    );
    const rulesState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(rulesState.vibe?.installState).toBe("installed");
    await fs.unlink(path.join(vibeRoot, "AGENTS.md"));

    // 6. 非软链 skills/<name>/SKILL.md -> installed
    await fs.mkdir(path.join(vibeRoot, "skills", "code-review"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(vibeRoot, "skills", "code-review", "SKILL.md"),
      "---\nname: code-review\n---\n# Review\n",
      "utf8",
    );
    const skillsState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(skillsState.vibe?.installState).toBe("installed");
    await fs.rm(path.join(vibeRoot, "skills", "code-review"), {
      recursive: true,
      force: true,
    });

    // 7. 合法绝对路径 $VIBE_HOME 含实质 config.toml -> installed
    const customVibeHome = path.join(sandbox, "custom-vibe-home");
    await fs.mkdir(customVibeHome, { recursive: true });
    await fs.writeFile(
      path.join(customVibeHome, "config.toml"),
      'active_model = "devstral-2"\n',
      "utf8",
    );
    process.env.VIBE_HOME = customVibeHome;
    const customHomeState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(customHomeState.vibe?.installState).toBe("installed");
  });

  it("verifies macOS Vibe.app Bundle ID (ai.mistral.lechat.desktop), rejects symlinked .app or wrong Bundle ID, and detects Windows Vibe.exe", async () => {
    const sandbox = await makeTempDir("vibe-desktop-app-");
    const fakeHome = path.join(sandbox, "home");
    const userApps = path.join(fakeHome, "Applications");
    await fs.mkdir(userApps, { recursive: true });
    process.env.HOME = fakeHome;

    // 1. 合法 macOS ~/Applications/Vibe.app (ai.mistral.lechat.desktop) -> installed
    const vibeApp = path.join(userApps, "Vibe.app");
    const contentsDir = path.join(vibeApp, "Contents");
    await fs.mkdir(contentsDir, { recursive: true });
    const plistPath = path.join(contentsDir, "Info.plist");
    await fs.writeFile(
      plistPath,
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>ai.mistral.lechat.desktop</string></dict></plist>',
      "utf8",
    );
    const macValidState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(macValidState.vibe?.installState).toBe("installed");

    // 2. 错误 Bundle ID -> 拒绝误报（not-installed）
    await fs.writeFile(
      plistPath,
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.fake.vibe</string></dict></plist>',
      "utf8",
    );
    const macWrongBundleState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(macWrongBundleState.vibe?.installState).toBe("not-installed");

    // 3. 软链 .app 或软链 Info.plist -> 拒绝误报（not-installed）
    if (process.platform !== "win32") {
      const outsideApp = path.join(sandbox, "RealOutsideVibe.app");
      await fs.mkdir(path.join(outsideApp, "Contents"), { recursive: true });
      await fs.writeFile(
        path.join(outsideApp, "Contents", "Info.plist"),
        '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>ai.mistral.lechat.desktop</string></dict></plist>',
        "utf8",
      );
      await fs.rm(vibeApp, { recursive: true, force: true });
      await fs.symlink(outsideApp, vibeApp);

      const symlinkAppState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(symlinkAppState.vibe?.installState).toBe("not-installed");
      await fs.unlink(vibeApp);
    }

    // 4. Windows %LOCALAPPDATA%\Programs\le-chat-desktop\Vibe.exe -> installed（无此路径时 not-installed）
    process.env.USERPROFILE = "C:\\Users\\demo";
    process.env.LOCALAPPDATA = "C:\\Users\\demo\\AppData\\Local";
    const winExePath =
      "C:\\Users\\demo\\AppData\\Local\\Programs\\le-chat-desktop\\Vibe.exe";
    const winInstalledState = await detectInstalledPlatformStates({
      targetPlatform: "win32",
      pathExists: async (candidate) => candidate === winExePath,
      listDirectoryEntries: async () => [],
      resolveExecutable: async () => null,
    });
    expect(winInstalledState.vibe?.installState).toBe("installed");

    const winMissingState = await detectInstalledPlatformStates({
      targetPlatform: "win32",
      pathExists: async () => false,
      listDirectoryEntries: async () => [],
      resolveExecutable: async () => null,
    });
    expect(winMissingState.vibe?.installState).toBe("not-installed");
  });

  it("detects valid executable vibe CLI (including Homebrew/uv symlinks) as cli-only while rejecting avibe, 0644, empty files, and broken symlinks", async () => {
    const sandbox = await makeTempDir("vibe-cli-detect-");
    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    const toolsDir = path.join(sandbox, "uv-tools", "mistral-vibe", "bin");
    const avibeDir = path.join(sandbox, "uv-tools", "avibe", "bin");
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(toolsDir, { recursive: true });
    await fs.mkdir(avibeDir, { recursive: true });
    process.env.HOME = fakeHome;

    // 1. 0644 不可执行文件 -> not-installed
    const nonExecVibe = path.join(binDir, "vibe-0644");
    await fs.writeFile(nonExecVibe, "#!/bin/sh\necho 1.0.0\n", "utf8");
    await fs.chmod(nonExecVibe, 0o644);
    const nonExecState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "vibe") {
          return nonExecVibe;
        }
        return null;
      },
    });
    expect(nonExecState.vibe?.installState).toBe("not-installed");

    // 2. 0 字节空可执行文件 -> not-installed
    const emptyVibe = path.join(binDir, "vibe-empty");
    await fs.writeFile(emptyVibe, "", "utf8");
    await fs.chmod(emptyVibe, 0o755);
    const emptyExecState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "vibe") {
          return emptyVibe;
        }
        return null;
      },
    });
    expect(emptyExecState.vibe?.installState).toBe("not-installed");

    // 3. avibe 目录下的同名 vibe 可执行文件 -> 严格拒绝（not-installed）
    const avibeDirect = path.join(avibeDir, "vibe");
    await fs.writeFile(avibeDirect, "#!/bin/sh\necho avibe\n", "utf8");
    await fs.chmod(avibeDirect, 0o755);
    const avibeDirectState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "vibe") {
          return avibeDirect;
        }
        return null;
      },
    });
    expect(avibeDirectState.vibe?.installState).toBe("not-installed");

    // 4. 指向 avibe 的软链与断链 -> 严格拒绝（not-installed）
    if (process.platform !== "win32") {
      const linkToAvibe = path.join(binDir, "vibe-link-avibe");
      await fs.symlink(avibeDirect, linkToAvibe);
      const avibeLinkState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async (candidate) => {
          if (candidate === "vibe") {
            return linkToAvibe;
          }
          return null;
        },
      });
      expect(avibeLinkState.vibe?.installState).toBe("not-installed");

      const brokenLink = path.join(binDir, "vibe-broken");
      await fs.symlink(path.join(sandbox, "missing-target"), brokenLink);
      const brokenLinkState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async (candidate) => {
          if (candidate === "vibe") {
            return brokenLink;
          }
          return null;
        },
      });
      expect(brokenLinkState.vibe?.installState).toBe("not-installed");
    }

    // 5. 真实 0755 非空 vibe 可执行文件 -> cli-only
    const realVibe = path.join(toolsDir, "vibe");
    await fs.writeFile(realVibe, "#!/bin/sh\necho 'mistral-vibe 3.1.2'\n", "utf8");
    await fs.chmod(realVibe, 0o755);
    const realCliState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "vibe") {
          return realVibe;
        }
        return null;
      },
    });
    expect(realCliState.vibe?.installState).toBe("cli-only");

    // 6. Homebrew / uv 形态软链指向真实可执行 mistral-vibe -> 合法识别为 cli-only
    if (process.platform !== "win32") {
      const uvSymlink = path.join(binDir, "vibe");
      await fs.symlink(realVibe, uvSymlink);
      const symlinkCliState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async (candidate) => {
          if (candidate === "vibe") {
            return uvSymlink;
          }
          return null;
        },
      });
      expect(symlinkCliState.vibe?.installState).toBe("cli-only");
    }

    // 7. 路径段边界区分：放行含 avibe 子串的普通词目录（如 lavibelle/bin/vibe），拦截 avibe-cli / @avibe 边界段
    const neutralWordDir = path.join(sandbox, "lavibelle", "bin");
    const avibeDashedDir = path.join(sandbox, "avibe-cli", "bin");
    const avibeScopedDir = path.join(sandbox, "@avibe", "cli", "bin");
    await fs.mkdir(neutralWordDir, { recursive: true });
    await fs.mkdir(avibeDashedDir, { recursive: true });
    await fs.mkdir(avibeScopedDir, { recursive: true });

    const lavibelleVibe = path.join(neutralWordDir, "vibe");
    const avibeDashedVibe = path.join(avibeDashedDir, "vibe");
    const avibeScopedVibe = path.join(avibeScopedDir, "vibe");
    await fs.writeFile(lavibelleVibe, "#!/bin/sh\necho mistral-vibe\n", "utf8");
    await fs.writeFile(avibeDashedVibe, "#!/bin/sh\necho avibe\n", "utf8");
    await fs.writeFile(avibeScopedVibe, "#!/bin/sh\necho avibe\n", "utf8");
    await fs.chmod(lavibelleVibe, 0o755);
    await fs.chmod(avibeDashedVibe, 0o755);
    await fs.chmod(avibeScopedVibe, 0o755);

    const lavibelleState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "vibe") {
          return lavibelleVibe;
        }
        return null;
      },
    });
    expect(lavibelleState.vibe?.installState).toBe("cli-only");

    for (const blockedAvibe of [avibeDashedVibe, avibeScopedVibe]) {
      const blockedState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async (candidate) => {
          if (candidate === "vibe") {
            return blockedAvibe;
          }
          return null;
        },
      });
      expect(blockedState.vibe?.installState).toBe("not-installed");
    }
  });
});
