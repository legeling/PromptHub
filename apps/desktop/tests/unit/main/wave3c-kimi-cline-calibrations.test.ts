import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getPlatformById } from "@prompthub/shared/constants/platforms";

const { getDatabaseMock } = vi.hoisted(() => ({
  getDatabaseMock: vi.fn(),
}));

vi.mock("../../../src/main/database", () => ({
  getDatabase: getDatabaseMock,
}));

import {
  scanAgentPlatformSkills,
  uninstallAgentPlatformSkill,
} from "../../../src/main/services/skill-installer-agent-discovery";
import {
  detectInstalledPlatformStates,
  getSupportedPlatforms,
} from "../../../src/main/services/skill-installer-platform";
import {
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

describe("Wave 3C-1 Desktop calibrations (Kimi 1.x/2.x skills compatibility & Cline MCP env)", () => {
  const originalHome = process.env.HOME;
  const originalKimiHome = process.env.KIMI_CODE_HOME;
  const originalClineMcpPath = process.env.CLINE_MCP_SETTINGS_PATH;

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
    if (originalKimiHome === undefined) {
      delete process.env.KIMI_CODE_HOME;
    } else {
      process.env.KIMI_CODE_HOME = originalKimiHome;
    }
    if (originalClineMcpPath === undefined) {
      delete process.env.CLINE_MCP_SETTINGS_PATH;
    } else {
      process.env.CLINE_MCP_SETTINGS_PATH = originalClineMcpPath;
    }
    invalidateCustomPathsCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("discovers Kimi 2.x ($KIMI_CODE_HOME/skills) as writable and Kimi 1.x (~/.kimi/skills) as read-only while rejecting symlinked KIMI_CODE_HOME", async () => {
    const sandbox = await makeTempDir("wave3c-kimi-");
    const fakeHome = path.join(sandbox, "home");
    const kimiV2Home = path.join(sandbox, "kimi-v2-home");
    const kimiV2Skills = path.join(kimiV2Home, "skills");
    const legacyKimiSkills = path.join(fakeHome, ".kimi", "skills");
    await fs.mkdir(path.join(kimiV2Skills, "modern-skill"), {
      recursive: true,
    });
    await fs.mkdir(path.join(legacyKimiSkills, "legacy-skill"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(kimiV2Skills, "modern-skill", "SKILL.md"),
      "# Modern Skill\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(legacyKimiSkills, "legacy-skill", "SKILL.md"),
      "# Legacy Skill\n",
      "utf8",
    );

    process.env.HOME = fakeHome;
    process.env.KIMI_CODE_HOME = kimiV2Home;

    const kimi = getPlatformById("kimi");
    expect(kimi).toBeDefined();
    expect(getPlatformRootDir(kimi!)).toBe(kimiV2Home);
    expect(getPlatformSkillsDir(kimi!)).toBe(kimiV2Skills);

    const scannedRoots: string[] = [];
    const scanResult = await scanAgentPlatformSkills(
      "kimi",
      async (roots) => {
        scannedRoots.push(...roots);
        return [
          {
            name: "modern-skill",
            description: "Modern",
            author: "tester",
            tags: [],
            instructions: "# Modern Skill",
            filePath: path.join(kimiV2Skills, "modern-skill", "SKILL.md"),
            localPath: path.join(kimiV2Skills, "modern-skill"),
            platforms: ["Kimi Code"],
            installMode: "copy",
            existsInDb: false,
            existsOnDisk: true,
          },
          {
            name: "legacy-skill",
            description: "Legacy",
            author: "tester",
            tags: [],
            instructions: "# Legacy Skill",
            filePath: path.join(legacyKimiSkills, "legacy-skill", "SKILL.md"),
            localPath: path.join(legacyKimiSkills, "legacy-skill"),
            platforms: ["Kimi Code"],
            installMode: "copy",
            existsInDb: false,
            existsOnDisk: true,
          },
        ];
      },
      { homeDir: fakeHome },
    );

    expect(scanResult.skillsDir).toBe(kimiV2Skills);
    expect(scannedRoots).toEqual([kimiV2Skills, legacyKimiSkills]);
    const modernEntry = scanResult.scannedSkills.find(
      (entry) => entry.name === "modern-skill",
    );
    const legacyEntry = scanResult.scannedSkills.find(
      (entry) => entry.name === "legacy-skill",
    );
    expect(modernEntry?.isReadOnlyDiscovery).toBeUndefined();
    expect(legacyEntry?.isReadOnlyDiscovery).toBe(true);

    // 尝试通过卸载接口删除旧版 ~/.kimi/skills 下的技能会被边界校验拒绝，绝不破坏旧目录
    await expect(
      uninstallAgentPlatformSkill(
        "kimi",
        path.join(legacyKimiSkills, "legacy-skill"),
      ),
    ).rejects.toThrow(/outside platform/i);
    expect(
      await fs.readFile(
        path.join(legacyKimiSkills, "legacy-skill", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# Legacy Skill\n");

    // $KIMI_CODE_HOME 指向符号链接时 fail-closed 回退默认 ~/.kimi-code/skills
    if (process.platform !== "win32") {
      const symlinkHome = path.join(sandbox, "linked-kimi-home");
      await fs.symlink(kimiV2Home, symlinkHome);
      process.env.KIMI_CODE_HOME = symlinkHome;
      expect(getPlatformRootDir(kimi!)).toBe(path.join(fakeHome, ".kimi-code"));
      expect(getPlatformSkillsDir(kimi!)).toBe(
        path.join(fakeHome, ".kimi-code", "skills"),
      );
    }
  });

  it("detects substantive legacy ~/.kimi/skills installation without false-positiving on empty or symlinked directories", async () => {
    const sandbox = await makeTempDir("wave3c-kimi-detect-");
    const fakeHome = path.join(sandbox, "home");
    await fs.mkdir(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    delete process.env.KIMI_CODE_HOME;

    // 空 ~/.kimi 与空 ~/.kimi/skills 不误报为已安装
    const legacySkillsDir = path.join(fakeHome, ".kimi", "skills");
    await fs.mkdir(legacySkillsDir, { recursive: true });
    const emptyStates = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(emptyStates.kimi?.installState).toBe("not-installed");

    // 存在真实非空旧版技能后如实识别为已安装
    await fs.mkdir(path.join(legacySkillsDir, "legacy-skill"), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(legacySkillsDir, "legacy-skill", "SKILL.md"),
      "# Legacy\n",
      "utf8",
    );
    const installedStates = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(installedStates.kimi?.installState).toBe("installed");

    // 符号链接形式的 ~/.kimi/skills 不得误报已安装且不纳入只读扫描
    if (process.platform !== "win32") {
      const outsideSkills = path.join(sandbox, "outside-skills");
      await fs.mkdir(path.join(outsideSkills, "ext-skill"), {
        recursive: true,
      });
      await fs.rm(legacySkillsDir, { recursive: true, force: true });
      await fs.symlink(outsideSkills, legacySkillsDir);

      const symlinkStates = await detectInstalledPlatformStates({
        resolveExecutable: async () => null,
      });
      expect(symlinkStates.kimi?.installState).toBe("not-installed");

      const scannedRoots: string[] = [];
      await scanAgentPlatformSkills(
        "kimi",
        async (roots) => {
          scannedRoots.push(...roots);
          return [];
        },
        { homeDir: fakeHome },
      );
      expect(scannedRoots).toEqual([
        path.join(fakeHome, ".kimi-code", "skills"),
      ]);
    }
  });

  it("enriches desktop Cline platform with validated CLINE_MCP_SETTINGS_PATH and falls back on symlink or relative values", async () => {
    const sandbox = await makeTempDir("wave3c-cline-desktop-");
    const validMcpPath = path.join(sandbox, "custom_cline_mcp.json");
    process.env.CLINE_MCP_SETTINGS_PATH = validMcpPath;

    const validCline = getSupportedPlatforms().find(
      (entry) => entry.id === "cline",
    );
    expect(validCline?.resolvedMcpPath).toBe(validMcpPath);

    process.env.CLINE_MCP_SETTINGS_PATH = "relative/cline_mcp_settings.json";
    const relativeCline = getSupportedPlatforms().find(
      (entry) => entry.id === "cline",
    );
    expect(relativeCline?.resolvedMcpPath).toBeUndefined();

    if (process.platform !== "win32") {
      const danglingLink = path.join(sandbox, "dangling_cline_mcp.json");
      await fs.symlink(path.join(sandbox, "nonexistent.json"), danglingLink);
      process.env.CLINE_MCP_SETTINGS_PATH = danglingLink;
      const symlinkCline = getSupportedPlatforms().find(
        (entry) => entry.id === "cline",
      );
      expect(symlinkCline?.resolvedMcpPath).toBeUndefined();
    }
  });
});
