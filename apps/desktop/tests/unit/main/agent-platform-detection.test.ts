import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildManagedAgents } from "@prompthub/core";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import { closeDatabase, initDatabase } from "../../../src/main/database";

import {
  detectInstalledPlatforms,
  detectInstalledPlatformStates,
} from "../../../src/main/services/skill-installer-platform";
import { inspectAgentRootDirectory } from "../../../src/main/services/agent-platform-detection-helpers";

beforeEach(() => {
  initDatabase();
});
afterEach(() => {
  closeDatabase();
});

describe("Agent platform detection", () => {
  it("detects Antigravity CLI before its shared configuration directory exists", async () => {
    const detected = await detectInstalledPlatforms({
      pathExists: vi.fn().mockResolvedValue(false),
      resolveExecutable: vi.fn(async (candidate: string) =>
        candidate === "agy" ? "/Users/test/.local/bin/agy" : null,
      ),
    });
    expect(detected).toContain("antigravity-cli");
    expect(detected).not.toContain("antigravity");
  });

  it("does not infer Antigravity from an unrelated Gemini root", async () => {
    const detected = await detectInstalledPlatforms({
      pathExists: vi.fn(async (candidate: string) =>
        candidate.endsWith("/.gemini"),
      ),
      resolveExecutable: vi.fn().mockResolvedValue(null),
    });
    expect(detected).not.toContain("antigravity");
  });
  it("does not infer desktop installation from shared customization files", async () => {
    const detected = await detectInstalledPlatforms({
      pathExists: async (candidate) => candidate.endsWith("/.gemini/config"),
      resolveExecutable: async () => null,
    });
    expect(detected).not.toContain("antigravity");
    expect(detected).not.toContain("antigravity-cli");
  });
  it("detects plugin Harness agents by CLI even before the profile root exists", async () => {
    const detected = await detectInstalledPlatforms({
      pathExists: vi.fn().mockResolvedValue(false),
      resolveExecutable: vi.fn(async (candidate: string) =>
        candidate === "dsh" ? "/usr/local/bin/dsh" : null,
      ),
    });

    expect(detected).toContain("deepseek-harness");
  });

  it("stratifies cli-only vs installed states and propagates installState and rootDirExists into ManagedAgentSummary", async () => {
    const states = await detectInstalledPlatformStates({
      pathExists: vi.fn().mockResolvedValue(false),
      resolveExecutable: vi.fn(async (candidate: string) => {
        if (candidate === "dsh") {
          return "/opt/node_modules/@deepseek-ai/dsh/bin/dsh";
        }
        if (candidate === "agy") {
          return "/opt/bin/agy";
        }
        return null;
      }),
    });

    expect(states["deepseek-harness"]).toEqual({
      platformId: "deepseek-harness",
      installState: "cli-only",
      rootDirExists: false,
    });
    expect(states["antigravity-cli"]).toEqual({
      platformId: "antigravity-cli",
      installState: "cli-only",
      rootDirExists: false,
    });
    expect(states.claude).toEqual({
      platformId: "claude",
      installState: "not-installed",
      rootDirExists: false,
    });

    const agents = buildManagedAgents({
      platforms: SKILL_PLATFORMS,
      detectedPlatformIds: ["deepseek-harness", "antigravity-cli"],
      detectionRecords: states,
      pinnedPlatformIds: [],
      builtinOverrides: {},
      osKey: "darwin",
    });
    const dshAgent = agents.find((item) => item.id === "deepseek-harness");
    expect(dshAgent).toMatchObject({
      isDetected: true,
      installState: "cli-only",
      rootDirExists: false,
    });
    expect(dshAgent?.paths.skills).toBe("~/.dsh/skills");
    expect(dshAgent?.paths.mcp).toBe("~/.dsh/profiles/web/cordis.patch.yml");
    expect(dshAgent?.paths.rules).toBe("~/.dsh/AGENTS.md");
  });

  it("rejects Unix Dancer's Shell imposter dsh binaries and accepts genuine DeepSeek Harness CLI", async () => {
    const imposterByPath = await detectInstalledPlatformStates({
      pathExists: vi.fn().mockResolvedValue(false),
      resolveExecutable: vi.fn(async (candidate: string) => {
        if (candidate === "dsh") {
          return "/opt/homebrew/Cellar/dsh/0.25.10/bin/dsh";
        }
        return null;
      }),
    });
    expect(imposterByPath["deepseek-harness"]).toEqual({
      platformId: "deepseek-harness",
      installState: "not-installed",
      rootDirExists: false,
    });

    const imposterByOutput = await detectInstalledPlatformStates({
      pathExists: vi.fn().mockResolvedValue(false),
      resolveExecutable: vi.fn(async (candidate: string) => {
        if (candidate === "dsh") {
          return "/usr/local/bin/dsh";
        }
        return null;
      }),
      runExecutable: vi.fn(async () => ({
        stdout: "Distributed Shell / Dancer's shell version 0.25.10",
        stderr: "",
      })),
    });
    expect(imposterByOutput["deepseek-harness"]).toEqual({
      platformId: "deepseek-harness",
      installState: "not-installed",
      rootDirExists: false,
    });

    const genuineByOutput = await detectInstalledPlatformStates({
      pathExists: vi.fn().mockResolvedValue(false),
      resolveExecutable: vi.fn(async (candidate: string) => {
        if (candidate === "dsh") {
          return "/usr/local/bin/dsh";
        }
        return null;
      }),
      runExecutable: vi.fn(async () => ({
        stdout: "dsh 0.4.2 (DeepSeek Harness)",
        stderr: "",
        exitCode: 0,
      })),
    });
    expect(genuineByOutput["deepseek-harness"]).toEqual({
      platformId: "deepseek-harness",
      installState: "cli-only",
      rootDirExists: false,
    });

    const unbrandedVersion = await detectInstalledPlatformStates({
      pathExists: vi.fn().mockResolvedValue(false),
      resolveExecutable: vi.fn(async (candidate: string) => {
        if (candidate === "dsh") {
          return "/usr/local/bin/dsh";
        }
        return null;
      }),
      runExecutable: vi.fn(async () => ({
        stdout: "Example 1.2.3",
        stderr: "",
        exitCode: 0,
      })),
    });
    expect(unbrandedVersion["deepseek-harness"]).toEqual({
      platformId: "deepseek-harness",
      installState: "not-installed",
      rootDirExists: false,
    });

    const nonZeroExit = await detectInstalledPlatformStates({
      pathExists: vi.fn().mockResolvedValue(false),
      resolveExecutable: vi.fn(async (candidate: string) => {
        if (candidate === "dsh") {
          return "/usr/local/bin/dsh";
        }
        return null;
      }),
      runExecutable: vi.fn(async () => ({
        stdout: "dsh 0.4.2 (DeepSeek Harness)",
        stderr: "error",
        exitCode: 1,
      })),
    });
    expect(nonZeroExit["deepseek-harness"]).toEqual({
      platformId: "deepseek-harness",
      installState: "not-installed",
      rootDirExists: false,
    });
  });

  it("reports honest rootDirExists, recognizes non-empty skills/, and rejects broken symlinks and plain files", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-detect-"));
    try {
      const leftoverClaude = path.join(tempRoot, "leftover-claude");
      fs.mkdirSync(path.join(leftoverClaude, "skills"), { recursive: true });
      fs.mkdirSync(path.join(leftoverClaude, "logs"), { recursive: true });
      fs.writeFileSync(path.join(leftoverClaude, ".DS_Store"), "");

      const skillPopulatedClaude = path.join(tempRoot, "populated-claude");
      fs.mkdirSync(path.join(skillPopulatedClaude, "skills", "code-review"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(skillPopulatedClaude, "skills", "code-review", "SKILL.md"),
        "# Code Review\n",
      );

      const emptyCodex = path.join(tempRoot, "empty-codex");
      fs.mkdirSync(emptyCodex, { recursive: true });

      const plainDshFile = path.join(tempRoot, "plain-dsh-file");
      fs.writeFileSync(plainDshFile, "not a directory\n");

      const brokenLink = path.join(tempRoot, "broken-link");
      fs.symlinkSync(path.join(tempRoot, "does-not-exist"), brokenLink);

      const realHermes = path.join(tempRoot, "real-hermes");
      fs.mkdirSync(realHermes, { recursive: true });
      fs.writeFileSync(path.join(realHermes, "config.yaml"), "model: claude\n");

      const realPathExists = async (candidate: string): Promise<boolean> => {
        try {
          fs.lstatSync(candidate);
          return true;
        } catch {
          return false;
        }
      };
      await expect(
        inspectAgentRootDirectory(leftoverClaude, {
          pathExists: realPathExists,
          customPathExistsInjected: false,
        }),
      ).resolves.toEqual({ existsAsDirectory: true, isSubstantive: false });
      await expect(
        inspectAgentRootDirectory(skillPopulatedClaude, {
          pathExists: realPathExists,
          customPathExistsInjected: false,
        }),
      ).resolves.toEqual({ existsAsDirectory: true, isSubstantive: true });
      await expect(
        inspectAgentRootDirectory(emptyCodex, {
          pathExists: realPathExists,
          customPathExistsInjected: false,
        }),
      ).resolves.toEqual({ existsAsDirectory: true, isSubstantive: false });
      await expect(
        inspectAgentRootDirectory(plainDshFile, {
          pathExists: realPathExists,
          customPathExistsInjected: false,
        }),
      ).resolves.toEqual({ existsAsDirectory: false, isSubstantive: false });
      await expect(
        inspectAgentRootDirectory(brokenLink, {
          pathExists: realPathExists,
          customPathExistsInjected: false,
        }),
      ).resolves.toEqual({ existsAsDirectory: false, isSubstantive: false });
      await expect(
        inspectAgentRootDirectory(realHermes, {
          pathExists: realPathExists,
          customPathExistsInjected: false,
        }),
      ).resolves.toEqual({ existsAsDirectory: true, isSubstantive: true });

      const states = await detectInstalledPlatformStates({
        pathExists: async (candidate: string) => {
          if (
            candidate.endsWith("/.claude") ||
            candidate.endsWith("/.codex") ||
            candidate.endsWith("/.dsh") ||
            candidate.endsWith("/.hermes") ||
            candidate.endsWith("/.cursor")
          ) {
            return true;
          }
          return false;
        },
        listDirectoryEntries: async (candidate: string) => {
          if (candidate.endsWith("/.claude")) {
            return [
              { name: "skills", isDirectory: true },
              { name: "logs", isDirectory: true },
              { name: ".DS_Store", isDirectory: false },
            ];
          }
          if (candidate.endsWith("/.claude/skills")) {
            return [];
          }
          if (candidate.endsWith("/.cursor")) {
            return [{ name: "skills", isDirectory: true }];
          }
          if (candidate.endsWith("/.cursor/skills")) {
            return [{ name: "my-skill", isDirectory: true }];
          }
          if (candidate.endsWith("/.codex")) {
            return [];
          }
          if (candidate.endsWith("/.dsh")) {
            return null;
          }
          if (candidate.endsWith("/.hermes")) {
            return [{ name: "config.yaml", isDirectory: false }];
          }
          return [];
        },
        resolveExecutable: async () => null,
      });

      expect(states.claude).toEqual({
        platformId: "claude",
        installState: "not-installed",
        rootDirExists: true,
      });
      expect(states.cursor).toEqual({
        platformId: "cursor",
        installState: "installed",
        rootDirExists: true,
      });
      expect(states.codex).toEqual({
        platformId: "codex",
        installState: "not-installed",
        rootDirExists: true,
      });
      expect(states["deepseek-harness"]).toEqual({
        platformId: "deepseek-harness",
        installState: "not-installed",
        rootDirExists: false,
      });
      expect(states.hermes).toEqual({
        platformId: "hermes",
        installState: "installed",
        rootDirExists: true,
      });
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
