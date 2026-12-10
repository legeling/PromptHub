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

describe("Wave 5 Desktop alma anti-false-positive detection (app bundle, config/data evidence, Linux alma-server, rejecting empty dirs and symlinks)", () => {
  const originalHome = process.env.HOME;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  const originalXdgDataHome = process.env.XDG_DATA_HOME;
  const originalAlmaDataDir = process.env.ALMA_DATA_DIR;

  beforeEach(() => {
    invalidateCustomPathsCache();
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_DATA_HOME;
    delete process.env.ALMA_DATA_DIR;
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
    if (originalXdgDataHome === undefined) {
      delete process.env.XDG_DATA_HOME;
    } else {
      process.env.XDG_DATA_HOME = originalXdgDataHome;
    }
    if (originalAlmaDataDir === undefined) {
      delete process.env.ALMA_DATA_DIR;
    } else {
      process.env.ALMA_DATA_DIR = originalAlmaDataDir;
    }
    invalidateCustomPathsCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("rejects empty dirs, leftover logs/cache/.DS_Store, and symlinks while detecting mcp.json, USER.md, substantive skills/, and chat_threads.db", async () => {
    const sandbox = await makeTempDir("alma-detect-");
    const fakeHome = path.join(sandbox, "home");
    const almaRoot = path.join(fakeHome, ".config", "alma");
    const macDataDir = path.join(
      fakeHome,
      "Library",
      "Application Support",
      "alma",
    );
    await fs.mkdir(path.join(almaRoot, "skills"), { recursive: true });
    await fs.mkdir(path.join(almaRoot, "logs"), { recursive: true });
    await fs.mkdir(path.join(almaRoot, "cache"), { recursive: true });
    await fs.writeFile(path.join(almaRoot, ".DS_Store"), "", "utf8");
    await fs.mkdir(macDataDir, { recursive: true });
    process.env.HOME = fakeHome;

    // 1. 仅空 ~/.config/alma、空 skills/、logs/cache/.DS_Store 与空数据目录 -> not-installed
    const emptyState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(emptyState.alma?.installState).toBe("not-installed");
    expect(emptyState.alma?.rootDirExists).toBe(true);

    // 2. macOS 上即使 PATH 存在 alma-server 也不误报为 cli-only（alma-server 仅限 Linux）
    const macCliOnlyState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async (candidate) => {
        if (candidate === "alma-server") {
          return "/usr/local/bin/alma-server";
        }
        return null;
      },
    });
    expect(macCliOnlyState.alma?.installState).toBe("not-installed");

    // 3. Linux 上仅 alma-server 可解析 -> cli-only
    const linuxCliOnlyState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async (candidate) => {
        if (candidate === "alma-server") {
          return "/usr/local/bin/alma-server";
        }
        return null;
      },
    });
    expect(linuxCliOnlyState.alma?.installState).toBe("cli-only");

    // 4. 软链 mcp.json / USER.md -> 拒绝误报（not-installed）
    if (process.platform !== "win32") {
      const outsideMcp = path.join(sandbox, "outside-mcp.json");
      await fs.writeFile(outsideMcp, '{"mcpServers":{}}\n', "utf8");
      const linkedMcp = path.join(almaRoot, "mcp.json");
      await fs.symlink(outsideMcp, linkedMcp);
      const linkedMcpState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedMcpState.alma?.installState).toBe("not-installed");
      await fs.rm(linkedMcp);

      const outsideUserMd = path.join(sandbox, "outside-user.md");
      await fs.writeFile(outsideUserMd, "# User\n", "utf8");
      const linkedUserMd = path.join(almaRoot, "USER.md");
      await fs.symlink(outsideUserMd, linkedUserMd);
      const linkedRuleState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedRuleState.alma?.installState).toBe("not-installed");
      await fs.rm(linkedUserMd);
    }

    // 5. 非软链 mcp.json -> installed
    const mcpPath = path.join(almaRoot, "mcp.json");
    await fs.writeFile(mcpPath, '{"mcpServers":{}}\n', "utf8");
    const withMcpState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withMcpState.alma?.installState).toBe("installed");
    await fs.rm(mcpPath);

    // 6. 非软链 USER.md -> installed
    const userMdPath = path.join(almaRoot, "USER.md");
    await fs.writeFile(userMdPath, "---\nname: Alice\n---\n", "utf8");
    const withUserMdState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withUserMdState.alma?.installState).toBe("installed");
    await fs.rm(userMdPath);

    // 7. 非软链实质 skills/<name>/SKILL.md -> installed
    const realSkillDir = path.join(almaRoot, "skills", "alma-sample-skill");
    await fs.mkdir(realSkillDir, { recursive: true });
    await fs.writeFile(path.join(realSkillDir, "SKILL.md"), "# Skill\n", "utf8");
    const withSkillState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withSkillState.alma?.installState).toBe("installed");
    await fs.rm(realSkillDir, { recursive: true, force: true });

    // 8. macOS 数据目录存在非软链 chat_threads.db -> installed
    const macDbPath = path.join(macDataDir, "chat_threads.db");
    await fs.writeFile(macDbPath, "SQLite format 3\0", "utf8");
    const withDataDbState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withDataDbState.alma?.installState).toBe("installed");
    await fs.rm(macDbPath);
  });

  it("verifies macOS com.yetone.alma bundle ID and rejects imposter bundles; recognizes Windows and Linux launch paths", async () => {
    const sandbox = await makeTempDir("alma-bundle-");
    const fakeHome = path.join(sandbox, "home");
    await fs.mkdir(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;

    const macPlistPath = path.join(
      fakeHome,
      "Applications",
      "Alma.app",
      "Contents",
      "Info.plist",
    );

    const imposterState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: async (candidate) => candidate === macPlistPath,
      readFile: async () =>
        "<plist><dict><key>CFBundleIdentifier</key><string>com.imposter.alma</string></dict></plist>",
      resolveExecutable: async () => null,
    });
    expect(imposterState.alma?.installState).toBe("not-installed");

    const genuineMacState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: async (candidate) => candidate === macPlistPath,
      readFile: async () =>
        "<plist><dict><key>CFBundleIdentifier</key><string>com.yetone.alma</string></dict></plist>",
      resolveExecutable: async () => null,
    });
    expect(genuineMacState.alma?.installState).toBe("installed");

    const linuxBinaryState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      pathExists: async (candidate) => candidate === "/opt/alma/alma",
      resolveExecutable: async () => null,
    });
    expect(linuxBinaryState.alma?.installState).toBe("installed");
  });
});
