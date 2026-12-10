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

describe("Wave 5 Desktop crush anti-false-positive detection", () => {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const originalXdgDataHome = process.env.XDG_DATA_HOME;

  beforeEach(() => {
    invalidateCustomPathsCache();
    delete process.env.USERPROFILE;
    delete process.env.LOCALAPPDATA;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_DATA_HOME;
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
    if (originalXdgConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    }
    if (originalXdgDataHome === undefined) {
      delete process.env.XDG_DATA_HOME;
    } else {
      process.env.XDG_DATA_HOME = originalXdgDataHome;
    }
    invalidateCustomPathsCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("rejects empty dirs, logs/cache/.DS_Store, and symlinks while detecting crush.json, CRUSH.md, substantive skills/, and POSIX data crush.json", async () => {
    const sandbox = await makeTempDir("crush-detect-");
    const fakeHome = path.join(sandbox, "home");
    const crushRoot = path.join(fakeHome, ".config", "crush");
    const crushDataDir = path.join(fakeHome, ".local", "share", "crush");
    await fs.mkdir(path.join(crushRoot, "skills"), { recursive: true });
    await fs.mkdir(path.join(crushRoot, "logs"), { recursive: true });
    await fs.mkdir(path.join(crushRoot, "cache"), { recursive: true });
    await fs.writeFile(path.join(crushRoot, ".DS_Store"), "", "utf8");
    await fs.mkdir(crushDataDir, { recursive: true });
    process.env.HOME = fakeHome;

    // 1. 仅空 ~/.config/crush、空 skills/、logs/cache/.DS_Store -> not-installed
    const emptyState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(emptyState.crush?.installState).toBe("not-installed");
    expect(emptyState.crush?.rootDirExists).toBe(true);

    // 2. 软链 crush.json / CRUSH.md -> 拒绝误报（not-installed）
    if (process.platform !== "win32") {
      const outsideJson = path.join(sandbox, "outside-crush.json");
      await fs.writeFile(outsideJson, '{"mcp":{}}\n', "utf8");
      const linkedJson = path.join(crushRoot, "crush.json");
      await fs.symlink(outsideJson, linkedJson);
      const linkedJsonState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedJsonState.crush?.installState).toBe("not-installed");
      await fs.rm(linkedJson);

      const outsideMd = path.join(sandbox, "outside-crush.md");
      await fs.writeFile(outsideMd, "# Crush\n", "utf8");
      const linkedMd = path.join(crushRoot, "CRUSH.md");
      await fs.symlink(outsideMd, linkedMd);
      const linkedMdState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedMdState.crush?.installState).toBe("not-installed");
      await fs.rm(linkedMd);
    }

    // 3. 非软链 crush.json -> installed
    const configPath = path.join(crushRoot, "crush.json");
    await fs.writeFile(configPath, '{"mcp":{}}\n', "utf8");
    const withJsonState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withJsonState.crush?.installState).toBe("installed");
    await fs.rm(configPath);

    // 4. 非软链 CRUSH.md -> installed
    const rulePath = path.join(crushRoot, "CRUSH.md");
    await fs.writeFile(rulePath, "# Crush Rules\n", "utf8");
    const withRuleState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withRuleState.crush?.installState).toBe("installed");
    await fs.rm(rulePath);

    // 5. 非软链实质 skills/<name>/SKILL.md -> installed
    const realSkillDir = path.join(crushRoot, "skills", "crush-sample");
    await fs.mkdir(realSkillDir, { recursive: true });
    await fs.writeFile(path.join(realSkillDir, "SKILL.md"), "# Skill\n", "utf8");
    const withSkillState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withSkillState.crush?.installState).toBe("installed");
    await fs.rm(realSkillDir, { recursive: true, force: true });

    // 6. POSIX 数据目录 ~/.local/share/crush/crush.json -> installed
    const dataFilePath = path.join(crushDataDir, "crush.json");
    await fs.writeFile(dataFilePath, '{"models":{}}\n', "utf8");
    const withDataState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(withDataState.crush?.installState).toBe("installed");
    await fs.rm(dataFilePath);
  });

  it("validates crush CLI binary strictly on disk: rejects 0644, 0-byte, and symlink binaries; accepts real 0755 executable as cli-only", async () => {
    if (process.platform === "win32") {
      return;
    }
    const sandbox = await makeTempDir("crush-cli-guard-");
    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    process.env.HOME = fakeHome;

    const crushBinPath = path.join(binDir, "crush");

    // 1. 0644 不可执行空文件 -> not-installed
    await fs.writeFile(crushBinPath, "", { mode: 0o644 });
    await fs.chmod(crushBinPath, 0o644);
    const nonExecEmptyState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "crush") {
          return crushBinPath;
        }
        return null;
      },
    });
    expect(nonExecEmptyState.crush?.installState).toBe("not-installed");

    // 2. 0644 非空但不可执行 -> not-installed
    await fs.writeFile(crushBinPath, "#!/bin/sh\necho crush\n", { mode: 0o644 });
    await fs.chmod(crushBinPath, 0o644);
    const nonExecState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "crush") {
          return crushBinPath;
        }
        return null;
      },
    });
    expect(nonExecState.crush?.installState).toBe("not-installed");

    // 3. 0755 零字节空文件 -> not-installed
    await fs.writeFile(crushBinPath, "", { mode: 0o755 });
    await fs.chmod(crushBinPath, 0o755);
    const execEmptyState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "crush") {
          return crushBinPath;
        }
        return null;
      },
    });
    expect(execEmptyState.crush?.installState).toBe("not-installed");

    // 4. 指向合法可执行文件的软链 -> not-installed
    const realOutsideBin = path.join(sandbox, "real-crush");
    await fs.writeFile(realOutsideBin, "#!/bin/sh\necho crush\n", {
      mode: 0o755,
    });
    await fs.chmod(realOutsideBin, 0o755);
    await fs.rm(crushBinPath);
    await fs.symlink(realOutsideBin, crushBinPath);
    const symlinkCliState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "crush") {
          return crushBinPath;
        }
        return null;
      },
    });
    expect(symlinkCliState.crush?.installState).toBe("not-installed");
    await fs.rm(crushBinPath);

    // 5. 真实非软链非空 0755 可执行文件 -> cli-only
    await fs.writeFile(crushBinPath, "#!/bin/sh\necho crush\n", { mode: 0o755 });
    await fs.chmod(crushBinPath, 0o755);
    const genuineCliState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "crush") {
          return crushBinPath;
        }
        return null;
      },
    });
    expect(genuineCliState.crush?.installState).toBe("cli-only");
  });

  it("ignores relative XDG_DATA_HOME per XDG spec and falls back to ~/.local/share/crush/crush.json", async () => {
    const sandbox = await makeTempDir("crush-xdg-data-");
    const fakeHome = path.join(sandbox, "home");
    const defaultDataDir = path.join(fakeHome, ".local", "share", "crush");
    const defaultDataFile = path.join(defaultDataDir, "crush.json");
    const absoluteXdgData = path.join(sandbox, "abs-xdg-data");
    const absoluteDataFile = path.join(absoluteXdgData, "crush", "crush.json");
    await fs.mkdir(defaultDataDir, { recursive: true });
    await fs.mkdir(path.dirname(absoluteDataFile), { recursive: true });
    process.env.HOME = fakeHome;

    // 1. 相对路径 XDG_DATA_HOME：即使相对目录存在 crush/crush.json 也不误判为 installed
    process.env.XDG_DATA_HOME = "relative-xdg-data";
    const relativeExisting = new Set([
      path.join("relative-xdg-data", "crush", "crush.json"),
      path.resolve("relative-xdg-data", "crush", "crush.json"),
    ]);
    const relativeOnlyState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      pathExists: async (candidate) => relativeExisting.has(candidate),
      resolveExecutable: async () => null,
    });
    expect(relativeOnlyState.crush?.installState).toBe("not-installed");

    // 2. 相对路径 XDG_DATA_HOME 时忽略它并回退到真实 ~/.local/share/crush/crush.json
    await fs.writeFile(defaultDataFile, '{"models":{}}\n', "utf8");
    const fallbackToDefaultState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(fallbackToDefaultState.crush?.installState).toBe("installed");

    // 3. 合法绝对路径 XDG_DATA_HOME 生效（若该目录下无文件，不读取旧 ~/.local/share）
    process.env.XDG_DATA_HOME = absoluteXdgData;
    const absEmptyState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(absEmptyState.crush?.installState).toBe("not-installed");

    await fs.writeFile(absoluteDataFile, '{"models":{}}\n', "utf8");
    const absPresentState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(absPresentState.crush?.installState).toBe("installed");
  });

  it("does not treat misplaced %LOCALAPPDATA%\\crush\\CRUSH.md as installed on win32 and only checks CRUSH.md at the split rule root", async () => {
    process.env.USERPROFILE = "C:\\Users\\demo";
    process.env.LOCALAPPDATA = "C:\\Local";

    // 1. 仅错位 C:\Local\crush\CRUSH.md 存在 -> 必须返回 not-installed
    const misplacedOnly = new Set([
      "C:\\Local\\crush",
      "C:\\Local\\crush\\CRUSH.md",
    ]);
    const misplacedState = await detectInstalledPlatformStates({
      targetPlatform: "win32",
      pathExists: async (candidate) => misplacedOnly.has(candidate),
      listDirectoryEntries: async () => [],
      resolveExecutable: async () => null,
    });
    expect(misplacedState.crush?.installState).toBe("not-installed");

    // 2. 拆分规则根 C:\Users\demo\.config\crush\CRUSH.md 存在（无 XDG_CONFIG_HOME） -> installed
    const splitDefaultRule = new Set([
      "C:\\Users\\demo\\.config\\crush\\CRUSH.md",
    ]);
    const splitDefaultState = await detectInstalledPlatformStates({
      targetPlatform: "win32",
      pathExists: async (candidate) => splitDefaultRule.has(candidate),
      listDirectoryEntries: async () => [],
      resolveExecutable: async () => null,
    });
    expect(splitDefaultState.crush?.installState).toBe("installed");

    // 3. 设置 XDG_CONFIG_HOME = D:\xdg 时，仅认 D:\xdg\crush\CRUSH.md，不认错位或旧默认规则路径
    process.env.XDG_CONFIG_HOME = "D:\\xdg";
    const stalePaths = new Set([
      "C:\\Local\\crush\\CRUSH.md",
      "C:\\Users\\demo\\.config\\crush\\CRUSH.md",
    ]);
    const staleXdgState = await detectInstalledPlatformStates({
      targetPlatform: "win32",
      pathExists: async (candidate) => stalePaths.has(candidate),
      listDirectoryEntries: async () => [],
      resolveExecutable: async () => null,
    });
    expect(staleXdgState.crush?.installState).toBe("not-installed");

    const xdgRule = new Set(["D:\\xdg\\crush\\CRUSH.md"]);
    const xdgRuleState = await detectInstalledPlatformStates({
      targetPlatform: "win32",
      pathExists: async (candidate) => xdgRule.has(candidate),
      listDirectoryEntries: async () => [],
      resolveExecutable: async () => null,
    });
    expect(xdgRuleState.crush?.installState).toBe("installed");

    // 4. 默认根 %LOCALAPPDATA%\crush\crush.json 依然正确判 installed
    const winConfigJson = new Set(["C:\\Local\\crush\\crush.json"]);
    const winConfigState = await detectInstalledPlatformStates({
      targetPlatform: "win32",
      pathExists: async (candidate) => winConfigJson.has(candidate),
      listDirectoryEntries: async () => [],
      resolveExecutable: async () => null,
    });
    expect(winConfigState.crush?.installState).toBe("installed");
  });
});
