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

  it("isolates custom $STEP_CODING_AGENT_DIR (profile-blue) from sibling agent/AGENTS.md across desktop overview (buildManagedAgents) and config list/read/write IPC", async () => {
    const sandbox = await makeTempDir("stepcode-split-isolation-");
    const fakeHome = path.join(sandbox, "home");
    const profileBlueDir = path.join(sandbox, "profile-blue");
    const siblingAgentDir = path.join(sandbox, "agent");
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(profileBlueDir, { recursive: true });
    await fs.mkdir(siblingAgentDir, { recursive: true });

    const profileBlueRulePath = path.join(profileBlueDir, "AGENTS.md");
    const siblingRulePath = path.join(siblingAgentDir, "AGENTS.md");
    await fs.writeFile(
      profileBlueRulePath,
      "# Profile Blue Original\n",
      "utf8",
    );
    await fs.writeFile(siblingRulePath, "# Sibling Untouched\n", "utf8");
    await fs.writeFile(
      path.join(sandbox, "config.toml"),
      'defaultProvider = "stepfun"\n',
      "utf8",
    );

    process.env.HOME = fakeHome;
    process.env.STEP_CODING_AGENT_DIR = profileBlueDir;
    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

    // 1. 桌面 getSupportedPlatforms + buildManagedAgents（概览与配置路径）必须命中 profile-blue/AGENTS.md
    const supported = getSupportedPlatforms();
    const enrichedStepCode = supported.find((item) => item.id === "stepcode");
    expect(enrichedStepCode?.resolvedRootPath).toBe(sandbox);
    expect(enrichedStepCode?.resolvedGlobalRulePath).toBe(profileBlueRulePath);

    let osKey: "darwin" | "win32" | "linux" = "linux";
    if (process.platform === "darwin" || process.platform === "win32") {
      osKey = process.platform;
    }
    const managedAgents = buildManagedAgents({
      platforms: supported,
      detectedPlatformIds: ["stepcode"],
      pinnedPlatformIds: [],
      builtinOverrides: {},
      osKey,
    });
    const managedStepCode = managedAgents.find(
      (item) => item.id === "stepcode",
    );
    expect(managedStepCode?.paths.root).toBe(sandbox);
    expect(managedStepCode?.paths.rules).toBe(profileBlueRulePath);
    expect(managedStepCode?.paths.configFiles).toEqual([
      path.join(sandbox, "config.toml"),
      path.join(sandbox, "models.json"),
      profileBlueRulePath,
    ]);

    // 2. 桌面配置上下文（getAgentConfigContext）与配置读写服务必须仅命中 profile-blue/AGENTS.md 且旁侧 agent/AGENTS.md 原样无损
    const configContext = getAgentConfigContext("stepcode");
    expect(configContext.rootPath).toBe(sandbox);
    expect(configContext.externalFileOverrides).toEqual({
      "agent/AGENTS.md": profileBlueRulePath,
    });

    const backups: Array<{ sourcePath: string; content: string | null }> = [];
    const configFileService = createAgentUserConfigFileService({
      createBackup: async (input) => {
        backups.push({
          sourcePath: input.sourcePath,
          content: input.content,
        });
      },
    });

    const listed = await configFileService.list(configContext);
    expect(listed.some((entry) => entry.path === "agent/AGENTS.md")).toBe(true);

    const readBefore = await configFileService.read(
      configContext,
      "agent/AGENTS.md",
    );
    expect(readBefore?.content).toBe("# Profile Blue Original\n");

    const written = await configFileService.write(
      configContext,
      "agent/AGENTS.md",
      "# Profile Blue Edited via Desktop IPC\n",
      readBefore?.revision,
    );
    expect(written.content).toBe("# Profile Blue Edited via Desktop IPC\n");
    expect(await fs.readFile(profileBlueRulePath, "utf8")).toBe(
      "# Profile Blue Edited via Desktop IPC\n",
    );
    expect(await fs.readFile(siblingRulePath, "utf8")).toBe(
      "# Sibling Untouched\n",
    );
    expect(backups).toEqual([
      {
        sourcePath: profileBlueRulePath,
        content: "# Profile Blue Original\n",
      },
    ]);
  });
});
