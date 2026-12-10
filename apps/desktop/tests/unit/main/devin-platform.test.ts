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

describe("Wave 4 Desktop devin anti-false-positive detection (rejecting empty dirs and symlinks)", () => {
  const originalHome = process.env.HOME;
  const originalXdg = process.env.XDG_CONFIG_HOME;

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
    if (originalXdg === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = originalXdg;
    }
    invalidateCustomPathsCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("rejects empty dirs and symlinks while detecting non-symlink config.json/mcp_config.json/AGENTS.md/AGENT.md/substantive skills/ and devin CLI", async () => {
    const sandbox = await makeTempDir("devin-detect-");
    const fakeHome = path.join(sandbox, "home");
    const devinDir = path.join(fakeHome, ".config", "devin");
    await fs.mkdir(path.join(devinDir, "skills"), { recursive: true });
    process.env.HOME = fakeHome;

    // 1. 空 ~/.config/devin 与空 skills/ -> not-installed
    const emptyState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(emptyState.devin?.installState).toBe("not-installed");

    // 2. 仅 devin CLI 可解析 -> cli-only
    const cliOnlyState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async (candidate) => {
        if (candidate === "devin") {
          return "/usr/local/bin/devin";
        }
        return null;
      },
    });
    expect(cliOnlyState.devin?.installState).toBe("cli-only");

    // 3. 软链 config.json / AGENT.md -> 拒绝误报（not-installed）
    if (process.platform !== "win32") {
      const outsideConfig = path.join(sandbox, "outside-config.json");
      await fs.writeFile(outsideConfig, '{"agent":{"model":"swe-2"}}\n', "utf8");
      const linkedConfig = path.join(devinDir, "config.json");
      await fs.symlink(outsideConfig, linkedConfig);
      const linkedConfigState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedConfigState.devin?.installState).toBe("not-installed");
      await fs.rm(linkedConfig);

      const outsideAgentMd = path.join(sandbox, "outside-agent.md");
      await fs.writeFile(outsideAgentMd, "# Outside\n", "utf8");
      const linkedAgentMd = path.join(devinDir, "AGENT.md");
      await fs.symlink(outsideAgentMd, linkedAgentMd);
      const linkedRuleState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedRuleState.devin?.installState).toBe("not-installed");
      await fs.rm(linkedAgentMd);
    }

    // 4. 非软链 mcp_config.json -> installed
    const mcpConfigPath = path.join(devinDir, "mcp_config.json");
    await fs.writeFile(mcpConfigPath, '{"mcpServers":{}}\n', "utf8");
    const withMcpState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withMcpState.devin?.installState).toBe("installed");
    await fs.rm(mcpConfigPath);

    // 5. 非软链 AGENT.md -> installed
    const singularRulePath = path.join(devinDir, "AGENT.md");
    await fs.writeFile(singularRulePath, "# Singular Rule\n", "utf8");
    const withSingularRuleState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withSingularRuleState.devin?.installState).toBe("installed");
    await fs.rm(singularRulePath);

    // 6. 非软链实质 skills/<name>/SKILL.md -> installed
    const realSkillDir = path.join(devinDir, "skills", "my-devin-skill");
    await fs.mkdir(realSkillDir, { recursive: true });
    await fs.writeFile(path.join(realSkillDir, "SKILL.md"), "# Skill\n", "utf8");
    const withSkillState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withSkillState.devin?.installState).toBe("installed");
    await fs.rm(realSkillDir, { recursive: true, force: true });

    // 7. Linux 下有效 $XDG_CONFIG_HOME/devin/AGENTS.md -> installed
    const xdgHome = path.join(sandbox, "xdg-home");
    const xdgDevinDir = path.join(xdgHome, "devin");
    await fs.mkdir(xdgDevinDir, { recursive: true });
    await fs.writeFile(
      path.join(xdgDevinDir, "AGENTS.md"),
      "# Linux Devin Rules\n",
      "utf8",
    );
    process.env.XDG_CONFIG_HOME = xdgHome;
    const linuxXdgState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(linuxXdgState.devin?.installState).toBe("installed");
  });
});
