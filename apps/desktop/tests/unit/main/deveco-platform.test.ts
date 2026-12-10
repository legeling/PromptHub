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

describe("Wave 5 Desktop deveco (DevEco Code) anti-false-positive detection", () => {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalDevecoConfigDir = process.env.DEVECO_CONFIG_DIR;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const originalXdgDataHome = process.env.XDG_DATA_HOME;

  beforeEach(() => {
    invalidateCustomPathsCache();
    delete process.env.USERPROFILE;
    delete process.env.DEVECO_CONFIG_DIR;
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
    if (originalDevecoConfigDir === undefined) {
      delete process.env.DEVECO_CONFIG_DIR;
    } else {
      process.env.DEVECO_CONFIG_DIR = originalDevecoConfigDir;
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

  it("rejects empty dirs, empty skills/, logs/cache/.DS_Store, symlinks, and invalid env vars while detecting deveco.json/deveco.jsonc/config.json/AGENTS.md/skills", async () => {
    const sandbox = await makeTempDir("deveco-detect-");
    const fakeHome = path.join(sandbox, "home");
    const devecoRoot = path.join(fakeHome, ".config", "deveco");
    await fs.mkdir(path.join(devecoRoot, "skills"), { recursive: true });
    await fs.mkdir(path.join(devecoRoot, "logs"), { recursive: true });
    await fs.mkdir(path.join(devecoRoot, "cache"), { recursive: true });
    await fs.writeFile(path.join(devecoRoot, ".DS_Store"), "", "utf8");
    process.env.HOME = fakeHome;

    // 1. 仅空目录、空 skills/、logs/cache/.DS_Store -> not-installed
    const emptyState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(emptyState.deveco?.installState).toBe("not-installed");
    expect(emptyState.deveco?.rootDirExists).toBe(true);

    // 2. 相对路径 / POSIX ~\relative / 普通文件 DEVECO_CONFIG_DIR -> not-installed
    const regularFile = path.join(sandbox, "deveco-file");
    await fs.writeFile(regularFile, "plain\n", "utf8");
    for (const invalidEnv of [
      "relative-deveco",
      "~\\relative-deveco",
      regularFile,
    ]) {
      process.env.DEVECO_CONFIG_DIR = invalidEnv;
      const invalidState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(invalidState.deveco?.installState).toBe("not-installed");
    }
    delete process.env.DEVECO_CONFIG_DIR;

    // 3. 软链 deveco.json / skills -> 拒绝误报（not-installed）
    if (process.platform !== "win32") {
      const outsideJson = path.join(sandbox, "outside-deveco.json");
      await fs.writeFile(outsideJson, '{"mcp":{}}\n', "utf8");
      const linkedJson = path.join(devecoRoot, "deveco.json");
      await fs.symlink(outsideJson, linkedJson);

      const linkedState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(linkedState.deveco?.installState).toBe("not-installed");
      await fs.unlink(linkedJson);
    }

    // 4. 真实非软链 deveco.json / deveco.jsonc / config.json / AGENTS.md 依次判 installed
    for (const configName of [
      "deveco.json",
      "deveco.jsonc",
      "config.json",
      "AGENTS.md",
    ]) {
      const configPath = path.join(devecoRoot, configName);
      await fs.writeFile(configPath, "{}\n", "utf8");
      const state = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(state.deveco?.installState).toBe("installed");
      await fs.unlink(configPath);
    }

    // 5. 非软链 skills/<name>/SKILL.md -> installed
    await fs.mkdir(path.join(devecoRoot, "skills", "ohos-review"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(devecoRoot, "skills", "ohos-review", "SKILL.md"),
      "---\nname: ohos-review\n---\n# Review\n",
      "utf8",
    );
    const skillsState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(skillsState.deveco?.installState).toBe("installed");
    await fs.rm(path.join(devecoRoot, "skills", "ohos-review"), {
      recursive: true,
      force: true,
    });

    // 6. 合法 $DEVECO_CONFIG_DIR 含实质 deveco.json -> installed
    const customConfigDir = path.join(sandbox, "custom-deveco");
    await fs.mkdir(customConfigDir, { recursive: true });
    await fs.writeFile(
      path.join(customConfigDir, "deveco.json"),
      '{"mcp":{}}\n',
      "utf8",
    );
    process.env.DEVECO_CONFIG_DIR = customConfigDir;
    const customState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(customState.deveco?.installState).toBe("installed");
  });

  it("validates XDG_DATA_HOME strictly (rejecting relative paths and falling back to ~/.local/share/deveco/auth.json)", async () => {
    const sandbox = await makeTempDir("deveco-xdg-data-");
    const fakeHome = path.join(sandbox, "home");
    const defaultAuthDir = path.join(fakeHome, ".local", "share", "deveco");
    const customDataDir = path.join(sandbox, "xdg-data");
    const customAuthDir = path.join(customDataDir, "deveco");
    await fs.mkdir(defaultAuthDir, { recursive: true });
    await fs.mkdir(customAuthDir, { recursive: true });
    process.env.HOME = fakeHome;

    // 1. 合法绝对路径 $XDG_DATA_HOME/deveco/auth.json -> installed
    const customAuthPath = path.join(customAuthDir, "auth.json");
    await fs.writeFile(customAuthPath, '{"token":"ok"}\n', "utf8");
    process.env.XDG_DATA_HOME = customDataDir;
    const validXdgState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(validXdgState.deveco?.installState).toBe("installed");

    // 2. 相对路径 XDG_DATA_HOME 必须忽略并回退 ~/.local/share/deveco/auth.json
    process.env.XDG_DATA_HOME = "relative-xdg-data";
    const missingDefaultState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(missingDefaultState.deveco?.installState).toBe("not-installed");

    const defaultAuthPath = path.join(defaultAuthDir, "auth.json");
    await fs.writeFile(defaultAuthPath, '{"token":"fallback"}\n', "utf8");
    const fallbackAuthState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(fallbackAuthState.deveco?.installState).toBe("installed");

    // 3. 软链 auth.json 必须拒绝
    if (process.platform !== "win32") {
      await fs.unlink(defaultAuthPath);
      await fs.symlink(customAuthPath, defaultAuthPath);
      const symlinkAuthState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async () => null,
      });
      expect(symlinkAuthState.deveco?.installState).toBe("not-installed");
    }
  });

  it("detects valid executable deveco CLI (including Homebrew/npm -g symlinks) as cli-only while rejecting 0644, empty files, and broken symlinks", async () => {
    const sandbox = await makeTempDir("deveco-cli-detect-");
    const fakeHome = path.join(sandbox, "home");
    const binDir = path.join(sandbox, "bin");
    const pkgBinDir = path.join(sandbox, "node_modules", "deveco-code", "bin");
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(pkgBinDir, { recursive: true });
    process.env.HOME = fakeHome;

    // 1. 0644 不可执行文件 -> not-installed
    const nonExec = path.join(binDir, "deveco-0644");
    await fs.writeFile(nonExec, "#!/bin/sh\necho 1.0.0\n", "utf8");
    await fs.chmod(nonExec, 0o644);
    const nonExecState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "deveco") {
          return nonExec;
        }
        return null;
      },
    });
    expect(nonExecState.deveco?.installState).toBe("not-installed");

    // 2. 0 字节空可执行文件 -> not-installed
    const emptyBin = path.join(binDir, "deveco-empty");
    await fs.writeFile(emptyBin, "", "utf8");
    await fs.chmod(emptyBin, 0o755);
    const emptyExecState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "deveco") {
          return emptyBin;
        }
        return null;
      },
    });
    expect(emptyExecState.deveco?.installState).toBe("not-installed");

    // 3. 断链 -> not-installed
    if (process.platform !== "win32") {
      const brokenLink = path.join(binDir, "deveco-broken");
      await fs.symlink(path.join(sandbox, "missing-target"), brokenLink);
      const brokenState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async (candidate) => {
          if (candidate === "deveco") {
            return brokenLink;
          }
          return null;
        },
      });
      expect(brokenState.deveco?.installState).toBe("not-installed");
    }

    // 4. 真实 0755 非空 deveco -> cli-only
    const realBin = path.join(pkgBinDir, "deveco");
    await fs.writeFile(realBin, "#!/bin/sh\necho deveco 1.0.0\n", "utf8");
    await fs.chmod(realBin, 0o755);
    const realState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "deveco") {
          return realBin;
        }
        return null;
      },
    });
    expect(realState.deveco?.installState).toBe("cli-only");

    // 5. Homebrew / npm -g 软链指向真实可执行 deveco -> cli-only
    if (process.platform !== "win32") {
      const npmLink = path.join(binDir, "deveco");
      await fs.symlink(realBin, npmLink);
      const symlinkState = await detectInstalledPlatformStates({
        targetPlatform: "linux",
        resolveExecutable: async (candidate) => {
          if (candidate === "deveco") {
            return npmLink;
          }
          return null;
        },
      });
      expect(symlinkState.deveco?.installState).toBe("cli-only");
    }
  });
});
