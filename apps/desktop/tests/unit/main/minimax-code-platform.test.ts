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

describe("Wave 5 Desktop minimax-code anti-false-positive detection", () => {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const originalMinimaxDataDir = process.env.MINIMAX_DATA_DIR;
  const originalMavisDataDir = process.env.MAVIS_DATA_DIR;

  beforeEach(() => {
    invalidateCustomPathsCache();
    delete process.env.USERPROFILE;
    delete process.env.LOCALAPPDATA;
    delete process.env.MINIMAX_DATA_DIR;
    delete process.env.MAVIS_DATA_DIR;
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
    if (originalMinimaxDataDir === undefined) {
      delete process.env.MINIMAX_DATA_DIR;
    } else {
      process.env.MINIMAX_DATA_DIR = originalMinimaxDataDir;
    }
    if (originalMavisDataDir === undefined) {
      delete process.env.MAVIS_DATA_DIR;
    } else {
      process.env.MAVIS_DATA_DIR = originalMavisDataDir;
    }
    invalidateCustomPathsCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("rejects empty dirs, logs/cache/.DS_Store, symlinks, and relative MINIMAX_DATA_DIR while detecting config.yaml, AGENTS.md, substantive skills/, and Desktop moved data dir", async () => {
    const sandbox = await makeTempDir("minimax-detect-");
    const fakeHome = path.join(sandbox, "home");
    const minimaxRoot = path.join(fakeHome, ".minimax");
    await fs.mkdir(path.join(minimaxRoot, "skills"), { recursive: true });
    await fs.mkdir(path.join(minimaxRoot, "logs"), { recursive: true });
    await fs.mkdir(path.join(minimaxRoot, "cache"), { recursive: true });
    await fs.writeFile(path.join(minimaxRoot, ".DS_Store"), "", "utf8");
    process.env.HOME = fakeHome;

    // 1. 仅空 ~/.minimax、空 skills/、logs/cache/.DS_Store -> not-installed
    const emptyState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(emptyState["minimax-code"]?.installState).toBe("not-installed");
    expect(emptyState["minimax-code"]?.rootDirExists).toBe(true);

    // 2. 相对路径 MINIMAX_DATA_DIR 不得误判为已安装
    process.env.MINIMAX_DATA_DIR = "relative-minimax-data";
    const relativeExisting = new Set([
      path.join("relative-minimax-data", "config.yaml"),
      path.resolve("relative-minimax-data", "config.yaml"),
    ]);
    const relativeState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      pathExists: async (candidate) => relativeExisting.has(candidate),
      listDirectoryEntries: async () => [],
      resolveExecutable: async () => null,
    });
    expect(relativeState["minimax-code"]?.installState).toBe("not-installed");
    delete process.env.MINIMAX_DATA_DIR;

    // 3. 软链 config.yaml / AGENTS.md -> 拒绝误报（not-installed）
    if (process.platform !== "win32") {
      const outsideYaml = path.join(sandbox, "outside-config.yaml");
      await fs.writeFile(outsideYaml, "defaultModel: minimax/m1\n", "utf8");
      const linkedYaml = path.join(minimaxRoot, "config.yaml");
      await fs.symlink(outsideYaml, linkedYaml);
      const linkedYamlState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(linkedYamlState["minimax-code"]?.installState).toBe(
        "not-installed",
      );
      await fs.rm(linkedYaml);

      const outsideMd = path.join(sandbox, "outside-agents.md");
      await fs.writeFile(outsideMd, "# MiniMax\n", "utf8");
      const linkedMd = path.join(minimaxRoot, "AGENTS.md");
      await fs.symlink(outsideMd, linkedMd);
      const linkedMdState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(linkedMdState["minimax-code"]?.installState).toBe("not-installed");
      await fs.rm(linkedMd);

      const outsideMcp = path.join(sandbox, "outside-mcp.json");
      await fs.writeFile(outsideMcp, '{"mcpServers":{}}\n', "utf8");
      const linkedMcp = path.join(minimaxRoot, "mcp.json");
      await fs.symlink(outsideMcp, linkedMcp);
      const linkedMcpState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(linkedMcpState["minimax-code"]?.installState).toBe("not-installed");
      await fs.rm(linkedMcp);
    }

    // 4. 非软链 config.yaml -> installed
    const configPath = path.join(minimaxRoot, "config.yaml");
    await fs.writeFile(configPath, "defaultModel: minimax/m1\n", "utf8");
    const withConfigState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(withConfigState["minimax-code"]?.installState).toBe("installed");
    await fs.rm(configPath);

    // 4b. 非软链 mcp.json -> installed
    const mcpPath = path.join(minimaxRoot, "mcp.json");
    await fs.writeFile(mcpPath, '{"mcpServers":{}}\n', "utf8");
    const withMcpState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(withMcpState["minimax-code"]?.installState).toBe("installed");
    await fs.rm(mcpPath);

    // 5. 非软链 AGENTS.md -> installed
    const rulePath = path.join(minimaxRoot, "AGENTS.md");
    await fs.writeFile(rulePath, "# MiniMax Rules\n", "utf8");
    const withRuleState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(withRuleState["minimax-code"]?.installState).toBe("installed");
    await fs.rm(rulePath);

    // 6. 非软链实质 skills/<name>/SKILL.md -> installed
    const realSkillDir = path.join(minimaxRoot, "skills", "minimax-sample");
    await fs.mkdir(realSkillDir, { recursive: true });
    await fs.writeFile(
      path.join(realSkillDir, "SKILL.md"),
      "# Skill\n",
      "utf8",
    );
    const withSkillState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(withSkillState["minimax-code"]?.installState).toBe("installed");
    await fs.rm(realSkillDir, { recursive: true, force: true });

    // 7. macOS Desktop 迁移目录配置指向的新目录含 config.yaml -> installed
    const movedParent = path.join(sandbox, "moved-parent");
    const movedMinimax = path.join(movedParent, ".minimax");
    await fs.mkdir(movedMinimax, { recursive: true });
    await fs.writeFile(
      path.join(movedMinimax, "config.yaml"),
      "defaultModel: minimax/m1\n",
      "utf8",
    );
    const cnStorePath = path.join(
      fakeHome,
      "Library",
      "Application Support",
      "MiniMax",
      "minimax-agent-cn-config.json",
    );
    await fs.mkdir(path.dirname(cnStorePath), { recursive: true });
    await fs.writeFile(
      cnStorePath,
      JSON.stringify({ config: { localRuntimeDataParentDir: movedParent } }),
      "utf8",
    );
    const movedState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(movedState["minimax-code"]?.installState).toBe("installed");
  });

  it("validates macOS MiniMax Code.app (rejects symlink .app/plist and foreign bundle IDs; accepts CN & global bundle IDs) and Windows MiniMax Code.exe", async () => {
    if (process.platform === "win32") {
      return;
    }
    const sandbox = await makeTempDir("minimax-app-");
    const fakeHome = path.join(sandbox, "home");
    const userApps = path.join(fakeHome, "Applications");
    const appPath = path.join(userApps, "MiniMax Code.app");
    const plistPath = path.join(appPath, "Contents", "Info.plist");
    await fs.mkdir(userApps, { recursive: true });
    process.env.HOME = fakeHome;

    // 1. 软链 .app -> 拒绝误报（not-installed）
    const outsideApp = path.join(sandbox, "OutsideMiniMax.app");
    await fs.mkdir(path.join(outsideApp, "Contents"), { recursive: true });
    await fs.writeFile(
      path.join(outsideApp, "Contents", "Info.plist"),
      `<plist><dict><key>CFBundleIdentifier</key><string>com.minimax.agent.cn</string></dict></plist>`,
      "utf8",
    );
    await fs.symlink(outsideApp, appPath);
    const symlinkAppState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(symlinkAppState["minimax-code"]?.installState).toBe("not-installed");
    await fs.rm(appPath);

    // 2. 真实 .app 但 Info.plist 为无关 Bundle ID -> not-installed
    await fs.mkdir(path.dirname(plistPath), { recursive: true });
    await fs.writeFile(
      plistPath,
      `<plist><dict><key>CFBundleIdentifier</key><string>com.example.imposter</string></dict></plist>`,
      "utf8",
    );
    const foreignBundleState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(foreignBundleState["minimax-code"]?.installState).toBe(
      "not-installed",
    );

    // 3. 真实 .app + com.minimax.agent.cn -> installed
    await fs.writeFile(
      plistPath,
      `<plist><dict><key>CFBundleIdentifier</key><string>com.minimax.agent.cn</string></dict></plist>`,
      "utf8",
    );
    const cnAppState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(cnAppState["minimax-code"]?.installState).toBe("installed");

    // 4. 真实 .app + 国际版 com.minimax.agent -> installed
    await fs.writeFile(
      plistPath,
      `<plist><dict><key>CFBundleIdentifier</key><string>com.minimax.agent</string></dict></plist>`,
      "utf8",
    );
    const globalAppState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(globalAppState["minimax-code"]?.installState).toBe("installed");

    // 5. Windows 桌面端可执行路径 %LOCALAPPDATA%\Programs\MiniMax Code\MiniMax Code.exe -> installed
    process.env.USERPROFILE = "C:\\Users\\demo";
    process.env.LOCALAPPDATA = "C:\\Local";
    const winExeSet = new Set([
      "C:\\Local\\Programs\\MiniMax Code\\MiniMax Code.exe",
    ]);
    const winExeState = await detectInstalledPlatformStates({
      targetPlatform: "win32",
      pathExists: async (candidate) => winExeSet.has(candidate),
      listDirectoryEntries: async () => [],
      resolveExecutable: async () => null,
    });
    expect(winExeState["minimax-code"]?.installState).toBe("installed");
  });

  it("validates mcode CLI binary strictly on disk: rejects 0644, 0-byte, and symlink binaries; accepts real 0755 executable as cli-only", async () => {
    if (process.platform === "win32") {
      return;
    }
    const sandbox = await makeTempDir("minimax-cli-guard-");
    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    process.env.HOME = fakeHome;

    const mcodeBinPath = path.join(binDir, "mcode");

    // 1. 0644 不可执行空文件 -> not-installed
    await fs.writeFile(mcodeBinPath, "", { mode: 0o644 });
    await fs.chmod(mcodeBinPath, 0o644);
    const nonExecEmptyState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "mcode") {
          return mcodeBinPath;
        }
        return null;
      },
    });
    expect(nonExecEmptyState["minimax-code"]?.installState).toBe(
      "not-installed",
    );

    // 2. 0644 非空不可执行 -> not-installed
    await fs.writeFile(mcodeBinPath, "#!/bin/sh\necho mcode\n", {
      mode: 0o644,
    });
    await fs.chmod(mcodeBinPath, 0o644);
    const nonExecState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "mcode") {
          return mcodeBinPath;
        }
        return null;
      },
    });
    expect(nonExecState["minimax-code"]?.installState).toBe("not-installed");

    // 3. 0755 零字节空文件 -> not-installed
    await fs.writeFile(mcodeBinPath, "", { mode: 0o755 });
    await fs.chmod(mcodeBinPath, 0o755);
    const execEmptyState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "mcode") {
          return mcodeBinPath;
        }
        return null;
      },
    });
    expect(execEmptyState["minimax-code"]?.installState).toBe("not-installed");

    // 4. 指向真实可执行文件的软链 -> not-installed
    const realOutsideBin = path.join(sandbox, "real-mcode");
    await fs.writeFile(realOutsideBin, "#!/bin/sh\necho mcode\n", {
      mode: 0o755,
    });
    await fs.chmod(realOutsideBin, 0o755);
    await fs.rm(mcodeBinPath);
    await fs.symlink(realOutsideBin, mcodeBinPath);
    const symlinkCliState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "mcode") {
          return mcodeBinPath;
        }
        return null;
      },
    });
    expect(symlinkCliState["minimax-code"]?.installState).toBe("not-installed");
    await fs.rm(mcodeBinPath);

    // 5. 真实非软链非空 0755 可执行文件 -> cli-only
    await fs.writeFile(mcodeBinPath, "#!/bin/sh\necho mcode\n", {
      mode: 0o755,
    });
    await fs.chmod(mcodeBinPath, 0o755);
    const genuineCliState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "mcode") {
          return mcodeBinPath;
        }
        return null;
      },
    });
    expect(genuineCliState["minimax-code"]?.installState).toBe("cli-only");
  });
});
