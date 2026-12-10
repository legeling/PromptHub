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

describe("Wave 4 Desktop droid anti-false-positive detection (rejecting empty dirs and symlinks)", () => {
  const originalHome = process.env.HOME;
  const originalFactoryOverride = process.env.FACTORY_HOME_OVERRIDE;

  beforeEach(() => {
    invalidateCustomPathsCache();
    delete process.env.FACTORY_HOME_OVERRIDE;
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
    if (originalFactoryOverride === undefined) {
      delete process.env.FACTORY_HOME_OVERRIDE;
    } else {
      process.env.FACTORY_HOME_OVERRIDE = originalFactoryOverride;
    }
    invalidateCustomPathsCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("rejects empty dirs and symlinks while detecting non-symlink settings.json/mcp.json/AGENTS.md/substantive skills/, $FACTORY_HOME_OVERRIDE/.factory, and droid CLI", async () => {
    const sandbox = await makeTempDir("droid-detect-");
    const fakeHome = path.join(sandbox, "home");
    const factoryDir = path.join(fakeHome, ".factory");
    await fs.mkdir(path.join(factoryDir, "skills"), { recursive: true });
    process.env.HOME = fakeHome;

    // 1. 空 ~/.factory 与空 skills/ -> not-installed
    const emptyState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(emptyState.droid?.installState).toBe("not-installed");

    // 2. 仅 droid CLI 可解析 -> cli-only
    const cliOnlyState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async (candidate) => {
        if (candidate === "droid") {
          return "/usr/local/bin/droid";
        }
        return null;
      },
    });
    expect(cliOnlyState.droid?.installState).toBe("cli-only");

    // 3. 软链 settings.json / AGENTS.md -> 拒绝误报（not-installed）
    if (process.platform !== "win32") {
      const outsideSettings = path.join(sandbox, "outside-settings.json");
      await fs.writeFile(outsideSettings, "{}\n", "utf8");
      const linkedSettings = path.join(factoryDir, "settings.json");
      await fs.symlink(outsideSettings, linkedSettings);
      const linkedSettingsState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedSettingsState.droid?.installState).toBe("not-installed");
      await fs.rm(linkedSettings);

      const outsideAgents = path.join(sandbox, "outside-agents.md");
      await fs.writeFile(outsideAgents, "# Outside\n", "utf8");
      const linkedAgents = path.join(factoryDir, "AGENTS.md");
      await fs.symlink(outsideAgents, linkedAgents);
      const linkedRuleState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedRuleState.droid?.installState).toBe("not-installed");
      await fs.rm(linkedAgents);
    }

    // 4. 非软链 mcp.json -> installed
    const mcpPath = path.join(factoryDir, "mcp.json");
    await fs.writeFile(mcpPath, '{"mcpServers":{}}\n', "utf8");
    const withMcpState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withMcpState.droid?.installState).toBe("installed");
    await fs.rm(mcpPath);

    // 5. 非软链实质 skills/<name>/SKILL.md -> installed
    const realSkillDir = path.join(factoryDir, "skills", "my-droid-skill");
    await fs.mkdir(realSkillDir, { recursive: true });
    await fs.writeFile(path.join(realSkillDir, "SKILL.md"), "# Skill\n", "utf8");
    const withSkillState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withSkillState.droid?.installState).toBe("installed");
    await fs.rm(realSkillDir, { recursive: true, force: true });

    // 6. 有效 $FACTORY_HOME_OVERRIDE/.factory/settings.json -> installed；软链 $FACTORY_HOME_OVERRIDE 回退默认（not-installed）
    const overrideBase = path.join(sandbox, "factory-override");
    const overrideFactoryDir = path.join(overrideBase, ".factory");
    await fs.mkdir(overrideFactoryDir, { recursive: true });
    await fs.writeFile(
      path.join(overrideFactoryDir, "settings.json"),
      '{"sessionDefaultSettings":{"model":"claude-sonnet-4-6"}}\n',
      "utf8",
    );
    process.env.FACTORY_HOME_OVERRIDE = overrideBase;
    const overrideState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(overrideState.droid?.installState).toBe("installed");

    if (process.platform !== "win32") {
      const linkedOverride = path.join(sandbox, "linked-factory-override");
      await fs.symlink(overrideBase, linkedOverride);
      process.env.FACTORY_HOME_OVERRIDE = linkedOverride;
      const linkedOverrideState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedOverrideState.droid?.installState).toBe("not-installed");
    }
  });
});
