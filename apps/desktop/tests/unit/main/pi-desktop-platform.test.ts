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

import {
  buildManagedAgents,
  createAgentUserConfigFileService,
} from "@prompthub/core";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import { getAgentConfigContext } from "../../../src/main/services/agent-platform-context";
import {
  detectInstalledPlatformStates,
  getSupportedPlatforms,
} from "../../../src/main/services/skill-installer-platform";
import {
  getPlatformGlobalRulePath,
  getPlatformRootDir,
  getPlatformSkillsDir,
  invalidateCustomPathsCache,
} from "../../../src/main/services/skill-installer-utils";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Wave 5 Desktop pi-desktop (PI-Desktop) anti-false-positive detection and split-rule isolation", () => {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalPiDesktopAgentsDir = process.env.PI_DESKTOP_AGENTS_DIR;
  const originalPiDesktopDataDir = process.env.PI_DESKTOP_DATA_DIR;

  beforeEach(() => {
    invalidateCustomPathsCache();
    delete process.env.USERPROFILE;
    delete process.env.PI_DESKTOP_AGENTS_DIR;
    delete process.env.PI_DESKTOP_DATA_DIR;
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
    if (originalPiDesktopAgentsDir === undefined) {
      delete process.env.PI_DESKTOP_AGENTS_DIR;
    } else {
      process.env.PI_DESKTOP_AGENTS_DIR = originalPiDesktopAgentsDir;
    }
    if (originalPiDesktopDataDir === undefined) {
      delete process.env.PI_DESKTOP_DATA_DIR;
    } else {
      process.env.PI_DESKTOP_DATA_DIR = originalPiDesktopDataDir;
    }
    invalidateCustomPathsCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("never misclassifies shared ~/.agents, ~/.agents/skills, or ~/.pi/agent/AGENTS.md as PI-Desktop installed, and requires exclusive app bundle, pi.sqlite, or valid servers/*.json", async () => {
    const sandbox = await makeTempDir("pi-desktop-detect-");
    const fakeHome = path.join(sandbox, "home");
    const agentsDir = path.join(fakeHome, ".agents");
    const sharedSkillsDir = path.join(agentsDir, "skills", "shared-skill");
    const serversDir = path.join(agentsDir, "servers");
    const piRuleDir = path.join(fakeHome, ".pi", "agent");
    await fs.mkdir(sharedSkillsDir, { recursive: true });
    await fs.mkdir(serversDir, { recursive: true });
    await fs.mkdir(piRuleDir, { recursive: true });
    await fs.writeFile(
      path.join(sharedSkillsDir, "SKILL.md"),
      "---\nname: shared-skill\n---\n# Shared\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(piRuleDir, "AGENTS.md"),
      "# Pi CLI Rules\n",
      "utf8",
    );
    process.env.HOME = fakeHome;
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

    // 1. 存在通用 ~/.agents、~/.agents/skills 与 ~/.pi/agent/AGENTS.md 及空 servers/ -> 严禁误报
    const sharedOnlyState = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(sharedOnlyState["pi-desktop"]?.installState).toBe("not-installed");
    expect(sharedOnlyState["pi-desktop"]?.rootDirExists).toBe(true);

    // 2. 错误 Bundle ID 与软链 .app -> 拒绝误报
    if (process.platform === "darwin") {
      const wrongApp = path.join(fakeHome, "Applications", "PI-Desktop.app");
      await fs.mkdir(path.join(wrongApp, "Contents"), { recursive: true });
      await fs.writeFile(
        path.join(wrongApp, "Contents", "Info.plist"),
        '<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>com.wrong.app</string></dict></plist>',
        "utf8",
      );
      const wrongBundleState = await detectInstalledPlatformStates({
        resolveExecutable: async () => null,
      });
      expect(wrongBundleState["pi-desktop"]?.installState).toBe(
        "not-installed",
      );

      // 正确 Bundle ID net.aiuo.pi-desktop -> installed
      await fs.writeFile(
        path.join(wrongApp, "Contents", "Info.plist"),
        '<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>net.aiuo.pi-desktop</string></dict></plist>',
        "utf8",
      );
      const validBundleState = await detectInstalledPlatformStates({
        resolveExecutable: async () => null,
      });
      expect(validBundleState["pi-desktop"]?.installState).toBe("installed");

      // 软链 .app -> 拒绝误报
      const outsideApp = path.join(sandbox, "OutsidePI.app");
      await fs.rename(wrongApp, outsideApp);
      await fs.symlink(outsideApp, wrongApp);
      const symlinkAppState = await detectInstalledPlatformStates({
        resolveExecutable: async () => null,
      });
      expect(symlinkAppState["pi-desktop"]?.installState).toBe("not-installed");
      await fs.unlink(wrongApp);
    }

    // 3. 专属数据目录 pi.sqlite -> installed（软链 pi.sqlite 拒绝）
    const piDesktopDataDir = path.join(fakeHome, ".pi-desktop");
    await fs.mkdir(piDesktopDataDir, { recursive: true });
    const sqlitePath = path.join(piDesktopDataDir, "pi.sqlite");
    if (process.platform !== "win32") {
      const outsideDb = path.join(sandbox, "outside.sqlite");
      await fs.writeFile(outsideDb, "SQLite format 3\0", "utf8");
      await fs.symlink(outsideDb, sqlitePath);
      const symlinkDbState = await detectInstalledPlatformStates({
        resolveExecutable: async () => null,
      });
      expect(symlinkDbState["pi-desktop"]?.installState).toBe("not-installed");
      await fs.unlink(sqlitePath);
    }
    await fs.writeFile(sqlitePath, "SQLite format 3\0", "utf8");
    const dbState = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(dbState["pi-desktop"]?.installState).toBe("installed");
    await fs.unlink(sqlitePath);

    // 4. 损坏的 servers/*.json 拒绝，合法的 servers/<id>.json 判 installed
    const badServerJson = path.join(serversDir, "broken.json");
    await fs.writeFile(badServerJson, '{"broken":', "utf8");
    const badJsonState = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(badJsonState["pi-desktop"]?.installState).toBe("not-installed");
    await fs.unlink(badServerJson);

    const validServerJson = path.join(serversDir, "fs.json");
    await fs.writeFile(
      validServerJson,
      JSON.stringify({
        id: "fs",
        label: "FS",
        transport: "stdio",
        command: "npx",
      }),
      "utf8",
    );
    const validServerState = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(validServerState["pi-desktop"]?.installState).toBe("installed");
  });

  it("detects Windows PI-Desktop.exe via simulated win32 paths without false positives on ~/.agents alone", async () => {
    const winHome = "C:\\Users\\demo";
    process.env.USERPROFILE = winHome;
    const winExe = `${winHome}\\AppData\\Local\\Programs\\PI-Desktop\\PI-Desktop.exe`;

    const onlyAgents = await detectInstalledPlatformStates({
      targetPlatform: "win32",
      pathExists: async (candidate) =>
        candidate === `${winHome}\\.agents` ||
        candidate === `${winHome}\\.agents\\skills`,
      resolveExecutable: async () => null,
    });
    expect(onlyAgents["pi-desktop"]?.installState).toBe("not-installed");

    const withExe = await detectInstalledPlatformStates({
      targetPlatform: "win32",
      pathExists: async (candidate) => candidate === winExe,
      resolveExecutable: async () => null,
    });
    expect(withExe["pi-desktop"]?.installState).toBe("installed");
  });

  it("aligns desktop overview (buildManagedAgents), getPlatformGlobalRulePath, and config list/read/write IPC on ~/.pi/agent/AGENTS.md without touching <agentsDir>/AGENTS.md", async () => {
    const sandbox = await makeTempDir("pi-desktop-split-rule-");
    const fakeHome = path.join(sandbox, "home");
    const customAgentsDir = path.join(sandbox, "custom-agents");
    const piRuleDir = path.join(fakeHome, ".pi", "agent");
    await fs.mkdir(customAgentsDir, { recursive: true });
    await fs.mkdir(piRuleDir, { recursive: true });

    const sharedPiRulePath = path.join(piRuleDir, "AGENTS.md");
    const decoyAgentsRulePath = path.join(customAgentsDir, "AGENTS.md");
    await fs.writeFile(sharedPiRulePath, "# Real Pi Shared Rules\n", "utf8");
    await fs.writeFile(decoyAgentsRulePath, "# Decoy Untouched\n", "utf8");

    process.env.HOME = fakeHome;
    process.env.PI_DESKTOP_AGENTS_DIR = customAgentsDir;
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

    const piDesktop = getPlatformById("pi-desktop")!;
    expect(getPlatformRootDir(piDesktop)).toBe(customAgentsDir);
    expect(getPlatformSkillsDir(piDesktop)).toBe(
      path.join(customAgentsDir, "skills"),
    );
    expect(getPlatformGlobalRulePath(piDesktop)).toBe(sharedPiRulePath);

    const supported = getSupportedPlatforms();
    let osKey: "darwin" | "win32" | "linux" = "linux";
    if (process.platform === "darwin" || process.platform === "win32") {
      osKey = process.platform;
    }
    const managed = buildManagedAgents({
      platforms: supported,
      detectedPlatformIds: ["pi-desktop"],
      pinnedPlatformIds: [],
      builtinOverrides: {},
      osKey,
    }).find((item) => item.id === "pi-desktop");
    expect(managed?.paths.root).toBe(customAgentsDir);
    expect(managed?.paths.skills).toBe(path.join(customAgentsDir, "skills"));
    expect(managed?.paths.mcp).toBe(path.join(customAgentsDir, "servers"));
    expect(managed?.paths.rules).toBe(sharedPiRulePath);
    expect(managed?.paths.configFiles).toEqual([sharedPiRulePath]);

    const configContext = getAgentConfigContext("pi-desktop");
    expect(configContext.externalFileOverrides).toEqual({
      "AGENTS.md": sharedPiRulePath,
    });
    const configService = createAgentUserConfigFileService({
      createBackup: async () => undefined,
    });
    const readRes = await configService.read(configContext, "AGENTS.md");
    expect(readRes?.content).toBe("# Real Pi Shared Rules\n");
    await configService.write(
      configContext,
      "AGENTS.md",
      "# Edited via PI-Desktop Config IPC\n",
      readRes?.revision,
    );
    expect(await fs.readFile(sharedPiRulePath, "utf8")).toBe(
      "# Edited via PI-Desktop Config IPC\n",
    );
    expect(await fs.readFile(decoyAgentsRulePath, "utf8")).toBe(
      "# Decoy Untouched\n",
    );
  });
});
