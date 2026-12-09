import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildManagedAgents } from "@prompthub/core";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import { closeDatabase, initDatabase } from "../../../src/main/database";
import { detectInstalledPlatformStates } from "../../../src/main/services/skill-installer-platform";
import {
  copyRepoByPathToDirectory,
  resolveProjectSkillDistributionMode,
} from "../../../src/main/services/skill-installer-repo";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  initDatabase();
});

afterEach(() => {
  closeDatabase();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("TRAE IDE / TRAE IDE CN and CodeBuddy detection", () => {
  it("does not report TRAE CN or TRAE as installed on macOS from leftover root dirs alone", async () => {
    const states = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: async (candidate: string) =>
        candidate.endsWith("/.trae-cn") || candidate.endsWith("/.trae"),
      listDirectoryEntries: async (candidate: string) => {
        if (candidate.endsWith("/.trae-cn") || candidate.endsWith("/.trae")) {
          return [{ name: "settings.json", isDirectory: false }];
        }
        return [];
      },
      resolveExecutable: async () => null,
    });

    expect(states["trae-cn"]).toEqual({
      platformId: "trae-cn",
      installState: "not-installed",
      rootDirExists: true,
    });
    expect(states.trae).toEqual({
      platformId: "trae",
      installState: "not-installed",
      rootDirExists: true,
    });
  });

  it("distinguishes Trae CN.app (cn.trae.app) from Trae.app (com.trae.app) on macOS", async () => {
    const plistByPath: Record<string, string> = {
      "/Applications/Trae CN.app/Contents/Info.plist":
        "<plist><dict><key>CFBundleIdentifier</key><string>cn.trae.app</string></dict></plist>",
    };
    const cnOnly = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: async (candidate: string) => candidate in plistByPath,
      readFile: async (candidate: string) => plistByPath[candidate] ?? "",
      resolveExecutable: async () => null,
    });

    expect(cnOnly["trae-cn"]).toEqual({
      platformId: "trae-cn",
      installState: "installed",
      rootDirExists: false,
    });
    expect(cnOnly.trae).toEqual({
      platformId: "trae",
      installState: "not-installed",
      rootDirExists: false,
    });

    const spoofedPlist: Record<string, string> = {
      "/Applications/Trae.app/Contents/Info.plist":
        "<plist><dict><!-- <key>CFBundleIdentifier</key><string>com.trae.app</string> --><key>CFBundleIdentifier</key><string>com.other.app</string></dict></plist>",
    };
    const spoofed = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: async (candidate: string) => candidate in spoofedPlist,
      readFile: async (candidate: string) => spoofedPlist[candidate] ?? "",
      resolveExecutable: async () => null,
    });
    expect(spoofed.trae.installState).toBe("not-installed");
  });

  it("detects TRAE CN on non-macOS by its User config folder rather than leftover ~/.trae-cn", async () => {
    const leftoverOnly = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      pathExists: async (candidate: string) => candidate.endsWith("/.trae-cn"),
      listDirectoryEntries: async (candidate: string) => {
        if (candidate.endsWith("/.trae-cn")) {
          return [{ name: "settings.json", isDirectory: false }];
        }
        return [];
      },
      resolveExecutable: async () => null,
    });
    expect(leftoverOnly["trae-cn"]).toEqual({
      platformId: "trae-cn",
      installState: "not-installed",
      rootDirExists: true,
    });

    const emptyUserDir = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      pathExists: async (candidate: string) =>
        candidate.endsWith("/.config/Trae CN/User"),
      listDirectoryEntries: async (candidate: string) => {
        if (candidate.endsWith("/.config/Trae CN/User")) {
          return [];
        }
        return null;
      },
      resolveExecutable: async () => null,
    });
    expect(emptyUserDir["trae-cn"].installState).toBe("not-installed");

    const realLinuxInstall = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      pathExists: async (candidate: string) =>
        candidate.endsWith("/.config/Trae CN/User") ||
        candidate.endsWith("/.config/Trae CN/User/settings.json"),
      resolveExecutable: async () => null,
    });
    expect(realLinuxInstall["trae-cn"].installState).toBe("installed");
    expect(realLinuxInstall.trae.installState).toBe("not-installed");
  });

  it("detects CodeBuddy CLI as cli-only before ~/.codebuddy exists and projects TRAE overview capabilities", async () => {
    const cliOnlyStates = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: vi.fn().mockResolvedValue(false),
      resolveExecutable: vi.fn(async (candidate: string) => {
        if (candidate === "codebuddy") {
          return "/opt/homebrew/bin/codebuddy";
        }
        return null;
      }),
    });

    expect(cliOnlyStates.codebuddy).toEqual({
      platformId: "codebuddy",
      installState: "cli-only",
      rootDirExists: false,
    });

    const agents = buildManagedAgents({
      platforms: SKILL_PLATFORMS,
      detectedPlatformIds: ["trae-cn", "trae", "codebuddy"],
      detectionRecords: cliOnlyStates,
      pinnedPlatformIds: [],
      builtinOverrides: {},
      osKey: "darwin",
    });

    const traeCn = agents.find((item) => item.id === "trae-cn");
    expect(traeCn).toMatchObject({
      launchable: true,
      paths: {
        root: "~/.trae-cn",
        skills: "~/.trae-cn/skills",
        mcp: "~/Library/Application Support/Trae CN/User/mcp.json",
        configFiles: [],
      },
      capabilities: {
        configFiles: { status: "partial" },
      },
    });
  });

  it("forces copy mode with platform-requires-copy fallbackReason when distributing project skills to TRAE targets", async () => {
    const tempRoot = createTempDir("prompthub-trae-project-copy-");
    const sourceDir = path.join(tempRoot, "managed-skill");
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "SKILL.md"), "# TRAE Skill\n", "utf8");

    const traeProjectSkillsDir = path.join(tempRoot, "project", ".trae-cn", "skills");
    const resolvedByPath = resolveProjectSkillDistributionMode(
      traeProjectSkillsDir,
      "symlink",
    );
    expect(resolvedByPath).toEqual({
      requestedMode: "symlink",
      effectiveMode: "copy",
      fallbackReason: "platform-requires-copy",
    });

    const fallbacks: Array<{
      requestedMode: "symlink";
      effectiveMode: "copy";
      fallbackReason: string;
    }> = [];
    const deployedByPath = await copyRepoByPathToDirectory(
      sourceDir,
      "demo-skill",
      traeProjectSkillsDir,
      {
        mode: "symlink",
        manageGitExclude: false,
        onFallback: (info) => fallbacks.push(info),
      },
    );
    expect(fs.lstatSync(deployedByPath).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(deployedByPath).isDirectory()).toBe(true);
    expect(fallbacks).toEqual([
      {
        requestedMode: "symlink",
        effectiveMode: "copy",
        fallbackReason: "platform-requires-copy",
      },
    ]);

    const explicitCustomDir = path.join(tempRoot, "custom-trae-target");
    const explicitFallbacks: string[] = [];
    const deployedById = await copyRepoByPathToDirectory(
      sourceDir,
      "demo-skill",
      explicitCustomDir,
      {
        mode: "symlink",
        platformId: "trae",
        manageGitExclude: false,
        onFallback: (info) => explicitFallbacks.push(info.fallbackReason),
      },
    );
    expect(fs.lstatSync(deployedById).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(deployedById).isDirectory()).toBe(true);
    expect(explicitFallbacks).toEqual(["platform-requires-copy"]);
  });
});
