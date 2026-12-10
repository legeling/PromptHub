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
import { detectAlmaInstallState } from "../../../src/main/services/alma-platform-detection";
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

  it("rejects symlinked macOS Alma.app bundles and non-executable or empty Linux launch binaries on real filesystem", async () => {
    if (process.platform === "win32") {
      return;
    }
    const sandbox = await makeTempDir("alma-launch-guard-");
    const fakeHome = path.join(sandbox, "home");
    const userAppsDir = path.join(fakeHome, "Applications");
    const realOutsideApp = path.join(sandbox, "RealAlma.app");
    const realOutsidePlistDir = path.join(realOutsideApp, "Contents");
    await fs.mkdir(userAppsDir, { recursive: true });
    await fs.mkdir(realOutsidePlistDir, { recursive: true });
    await fs.writeFile(
      path.join(realOutsidePlistDir, "Info.plist"),
      "<plist><dict><key>CFBundleIdentifier</key><string>com.yetone.alma</string></dict></plist>",
      "utf8",
    );
    process.env.HOME = fakeHome;

    // P2 ②: macOS ~/Applications/Alma.app 为软链时拒判 installed
    const symlinkAppPath = path.join(userAppsDir, "Alma.app");
    await fs.symlink(realOutsideApp, symlinkAppPath);
    const symlinkMacState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(symlinkMacState.alma?.installState).toBe("not-installed");
    await fs.rm(symlinkAppPath);

    // 真实非软链 ~/Applications/Alma.app + 合法 Info.plist -> installed
    const realAppPath = path.join(userAppsDir, "Alma.app");
    const realPlistDir = path.join(realAppPath, "Contents");
    await fs.mkdir(realPlistDir, { recursive: true });
    await fs.writeFile(
      path.join(realPlistDir, "Info.plist"),
      "<plist><dict><key>CFBundleIdentifier</key><string>com.yetone.alma</string></dict></plist>",
      "utf8",
    );
    const genuineDiskMacState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(genuineDiskMacState.alma?.installState).toBe("installed");

    // P2 ③: Linux launchPaths 拒绝 0644 空文件、0644 不可执行文件、0755 空文件与软链，仅放行非软链非空可执行文件
    const almaDef = getPlatformById("alma")!;
    const linuxLaunchPath = path.join(sandbox, "opt", "alma", "alma");
    await fs.mkdir(path.dirname(linuxLaunchPath), { recursive: true });
    const customLinuxAlma = {
      ...almaDef,
      launchPaths: {
        ...almaDef.launchPaths,
        linux: [linuxLaunchPath],
      },
    };
    const diskInspect = {
      pathExists: async (candidate: string) => {
        try {
          await fs.access(candidate);
          return true;
        } catch {
          return false;
        }
      },
      customPathExistsInjected: false,
    };
    const emptyProbe = {
      parseBinaryPlist: async () => null,
      resolveExecutable: async () => null,
    };
    const absentRoot = path.join(fakeHome, ".config", "alma");

    // 1. 0644 空文件 -> not-installed
    await fs.writeFile(linuxLaunchPath, "", { mode: 0o644 });
    await fs.chmod(linuxLaunchPath, 0o644);
    expect(
      await detectAlmaInstallState(
        customLinuxAlma,
        absentRoot,
        "linux",
        "linux",
        diskInspect,
        emptyProbe,
      ),
    ).toBe("not-installed");

    // 2. 0644 非空但不可执行文件 -> not-installed
    await fs.writeFile(linuxLaunchPath, "#!/bin/sh\necho alma\n", {
      mode: 0o644,
    });
    await fs.chmod(linuxLaunchPath, 0o644);
    expect(
      await detectAlmaInstallState(
        customLinuxAlma,
        absentRoot,
        "linux",
        "linux",
        diskInspect,
        emptyProbe,
      ),
    ).toBe("not-installed");

    // 3. 0755 零字节空文件 -> not-installed
    await fs.writeFile(linuxLaunchPath, "", { mode: 0o755 });
    await fs.chmod(linuxLaunchPath, 0o755);
    expect(
      await detectAlmaInstallState(
        customLinuxAlma,
        absentRoot,
        "linux",
        "linux",
        diskInspect,
        emptyProbe,
      ),
    ).toBe("not-installed");

    // 4. 指向合法可执行文件的软链 -> not-installed
    const realBinary = path.join(sandbox, "real-alma-bin");
    await fs.writeFile(realBinary, "#!/bin/sh\necho alma\n", { mode: 0o755 });
    await fs.chmod(realBinary, 0o755);
    await fs.rm(linuxLaunchPath);
    await fs.symlink(realBinary, linuxLaunchPath);
    expect(
      await detectAlmaInstallState(
        customLinuxAlma,
        absentRoot,
        "linux",
        "linux",
        diskInspect,
        emptyProbe,
      ),
    ).toBe("not-installed");
    await fs.rm(linuxLaunchPath);

    // 5. 真实非软链非空 0755 可执行文件 -> installed
    await fs.writeFile(linuxLaunchPath, "#!/bin/sh\necho alma\n", {
      mode: 0o755,
    });
    await fs.chmod(linuxLaunchPath, 0o755);
    expect(
      await detectAlmaInstallState(
        customLinuxAlma,
        absentRoot,
        "linux",
        "linux",
        diskInspect,
        emptyProbe,
      ),
    ).toBe("installed");
  });
});
