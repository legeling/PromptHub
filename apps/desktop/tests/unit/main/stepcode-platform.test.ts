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
import { detectInstalledPlatformStates } from "../../../src/main/services/skill-installer-platform";
import {
  getPlatformGlobalRulePath,
  getPlatformRootDir,
  getPlatformSkillsDir,
  invalidateCustomPathsCache,
} from "../../../src/main/services/skill-installer-utils";
import { enrichBuiltinPlatformPaths } from "../../../src/main/services/trae-codebuddy-platform-helpers";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Wave 5 Desktop stepcode (StepCode) anti-false-positive detection and path contract", () => {
  const originalHome = process.env.HOME;
  const originalUserProfile = process.env.USERPROFILE;
  const originalStepAgentDir = process.env.STEP_CODING_AGENT_DIR;
  const originalStepConfigDir = process.env.STEPCODE_CONFIG_DIR;

  beforeEach(() => {
    invalidateCustomPathsCache();
    delete process.env.USERPROFILE;
    delete process.env.STEP_CODING_AGENT_DIR;
    delete process.env.STEPCODE_CONFIG_DIR;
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
    if (originalStepAgentDir === undefined) {
      delete process.env.STEP_CODING_AGENT_DIR;
    } else {
      process.env.STEP_CODING_AGENT_DIR = originalStepAgentDir;
    }
    if (originalStepConfigDir === undefined) {
      delete process.env.STEPCODE_CONFIG_DIR;
    } else {
      process.env.STEPCODE_CONFIG_DIR = originalStepConfigDir;
    }
    invalidateCustomPathsCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("rejects empty dirs, logs/cache/.DS_Store, symlinks, and invalid/traversal env vars while detecting config.toml, models.json, and <agentDir>/AGENTS(.override).md", async () => {
    const sandbox = await makeTempDir("stepcode-detect-");
    const fakeHome = path.join(sandbox, "home");
    const stepRoot = path.join(fakeHome, ".stepcode");
    const stepAgentDir = path.join(stepRoot, "agent");
    await fs.mkdir(stepAgentDir, { recursive: true });
    await fs.mkdir(path.join(stepRoot, "logs"), { recursive: true });
    await fs.mkdir(path.join(stepRoot, "cache"), { recursive: true });
    await fs.writeFile(path.join(stepRoot, ".DS_Store"), "", "utf8");
    process.env.HOME = fakeHome;
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

    // 1. 空目录 + 空 agent/ + logs/cache/.DS_Store -> not-installed
    const emptyState = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(emptyState.stepcode?.installState).toBe("not-installed");
    expect(emptyState.stepcode?.rootDirExists).toBe(true);

    // 2. 非法与穿越环境变量 -> 安全回退且不误报
    const regularFile = path.join(sandbox, "stepcode-plain-file");
    await fs.writeFile(regularFile, "plain", "utf8");
    for (const invalidConfig of [
      "../escape",
      "~\\relative-stepcode",
      ".",
      regularFile,
    ]) {
      process.env.STEPCODE_CONFIG_DIR = invalidConfig;
      process.env.STEP_CODING_AGENT_DIR = "relative/agent";
      const invalidState = await detectInstalledPlatformStates({
        resolveExecutable: async () => null,
      });
      expect(invalidState.stepcode?.installState).toBe("not-installed");
    }
    delete process.env.STEPCODE_CONFIG_DIR;
    delete process.env.STEP_CODING_AGENT_DIR;

    // 3. 符号链接 config.toml 与 AGENTS.md 必须拒绝
    if (process.platform !== "win32") {
      const outsideToml = path.join(sandbox, "outside-config.toml");
      await fs.writeFile(outsideToml, 'defaultProvider = "x"\n', "utf8");
      const linkedToml = path.join(stepRoot, "config.toml");
      await fs.symlink(outsideToml, linkedToml);
      const linkedState = await detectInstalledPlatformStates({
        resolveExecutable: async () => null,
      });
      expect(linkedState.stepcode?.installState).toBe("not-installed");
      await fs.unlink(linkedToml);

      const outsideRule = path.join(sandbox, "outside-agents.md");
      await fs.writeFile(outsideRule, "# Outside\n", "utf8");
      const linkedRule = path.join(stepAgentDir, "AGENTS.md");
      await fs.symlink(outsideRule, linkedRule);
      const linkedRuleState = await detectInstalledPlatformStates({
        resolveExecutable: async () => null,
      });
      expect(linkedRuleState.stepcode?.installState).toBe("not-installed");
      await fs.unlink(linkedRule);
    }

    // 4. 真实非软链 config.toml / models.json 均判 installed
    for (const rootFile of ["config.toml", "models.json"]) {
      const targetPath = path.join(stepRoot, rootFile);
      await fs.writeFile(targetPath, "substantive\n", "utf8");
      const state = await detectInstalledPlatformStates({
        resolveExecutable: async () => null,
      });
      expect(state.stepcode?.installState).toBe("installed");
      await fs.unlink(targetPath);
    }

    // 5. 真实非软链 <agentDir>/AGENTS.md 与 AGENTS.override.md 均判 installed
    for (const ruleFile of ["AGENTS.md", "AGENTS.override.md"]) {
      const rulePath = path.join(stepAgentDir, ruleFile);
      await fs.writeFile(rulePath, "# StepCode Rule\n", "utf8");
      const state = await detectInstalledPlatformStates({
        resolveExecutable: async () => null,
      });
      expect(state.stepcode?.installState).toBe("installed");
      await fs.unlink(rulePath);
    }

    // 6. $STEP_CODING_AGENT_DIR 指向非 "agent" 命名的自定义目录，含 AGENTS.md 判 installed
    const customParent = path.join(sandbox, "custom-step");
    const customAgentDir = path.join(customParent, "my-agent-dir");
    await fs.mkdir(customAgentDir, { recursive: true });
    await fs.writeFile(
      path.join(customAgentDir, "AGENTS.md"),
      "# Custom AgentDir\n",
      "utf8",
    );
    process.env.STEP_CODING_AGENT_DIR = customAgentDir;
    const customAgentState = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(customAgentState.stepcode?.installState).toBe("installed");
  });

  it("detects real executable step CLI (including Homebrew/npm symlink) as cli-only and rejects 0644, 0-byte, and broken symlink", async () => {
    const sandbox = await makeTempDir("stepcode-cli-");
    const fakeHome = path.join(sandbox, "home");
    await fs.mkdir(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

    // 1. 零字节文件 -> 拒绝
    const emptyBin = path.join(sandbox, "step-empty");
    await fs.writeFile(emptyBin, "", "utf8");
    if (process.platform !== "win32") {
      await fs.chmod(emptyBin, 0o755);
    }
    const emptyState = await detectInstalledPlatformStates({
      resolveExecutable: async (candidate) => {
        if (candidate === "step") {
          return emptyBin;
        }
        return null;
      },
    });
    expect(emptyState.stepcode?.installState).toBe("not-installed");

    // 2. POSIX 0644 不可执行文件 -> 拒绝
    if (process.platform !== "win32") {
      const nonExecBin = path.join(sandbox, "step-nonexec");
      await fs.writeFile(nonExecBin, "#!/bin/sh\necho step\n", "utf8");
      await fs.chmod(nonExecBin, 0o644);
      const nonExecState = await detectInstalledPlatformStates({
        resolveExecutable: async (candidate) => {
          if (candidate === "step") {
            return nonExecBin;
          }
          return null;
        },
      });
      expect(nonExecState.stepcode?.installState).toBe("not-installed");

      // 3. 断链 -> 拒绝
      const brokenLink = path.join(sandbox, "step-broken");
      await fs.symlink(path.join(sandbox, "missing-target"), brokenLink);
      const brokenState = await detectInstalledPlatformStates({
        resolveExecutable: async (candidate) => {
          if (candidate === "step") {
            return brokenLink;
          }
          return null;
        },
      });
      expect(brokenState.stepcode?.installState).toBe("not-installed");
    }

    // 4. 真实可执行文件 -> cli-only
    const realBin = path.join(sandbox, "step-real");
    await fs.writeFile(realBin, "#!/bin/sh\necho step 1.0.0\n", "utf8");
    if (process.platform !== "win32") {
      await fs.chmod(realBin, 0o755);
    }
    const realState = await detectInstalledPlatformStates({
      resolveExecutable: async (candidate) => {
        if (candidate === "step") {
          return realBin;
        }
        return null;
      },
    });
    expect(realState.stepcode?.installState).toBe("cli-only");

    // 5. Homebrew / npm -g 软链指向真实可执行文件 -> cli-only
    if (process.platform !== "win32") {
      const linkedBin = path.join(sandbox, "step");
      await fs.symlink(realBin, linkedBin);
      const linkedState = await detectInstalledPlatformStates({
        resolveExecutable: async (candidate) => {
          if (candidate === "step") {
            return linkedBin;
          }
          return null;
        },
      });
      expect(linkedState.stepcode?.installState).toBe("cli-only");
    }
  });

  it("refuses getPlatformSkillsDir and aligns getPlatformRootDir, getPlatformGlobalRulePath, and enrichBuiltinPlatformPaths with $STEP_CODING_AGENT_DIR", async () => {
    const stepcode = getPlatformById("stepcode");
    expect(stepcode).toBeDefined();

    const sandbox = await makeTempDir("stepcode-desktop-paths-");
    const fakeHome = path.join(sandbox, "home");
    const customParent = path.join(sandbox, "custom-step-root");
    const customAgentDir = path.join(customParent, "custom-agent-dir");
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(customAgentDir, { recursive: true });
    process.env.HOME = fakeHome;
    process.env.STEP_CODING_AGENT_DIR = customAgentDir;
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

    expect(() => getPlatformSkillsDir(stepcode!)).toThrow(
      /does not support local Skills/,
    );
    const resolvedRoot = getPlatformRootDir(stepcode!);
    expect(resolvedRoot).toBe(customParent);
    const resolvedRule = getPlatformGlobalRulePath(stepcode!);
    expect(resolvedRule).toBe(path.join(customAgentDir, "AGENTS.md"));

    const enriched = enrichBuiltinPlatformPaths(stepcode!, resolvedRoot);
    expect(enriched.resolvedRootPath).toBe(customParent);
    expect(enriched.resolvedGlobalRulePath).toBe(
      path.join(customAgentDir, "AGENTS.md"),
    );
  });
});
