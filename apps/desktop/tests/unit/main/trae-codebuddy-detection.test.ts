import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildManagedAgents } from "@prompthub/core";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import { closeDatabase, initDatabase } from "../../../src/main/database";
import { detectInstalledPlatformStates } from "../../../src/main/services/skill-installer-platform";

beforeEach(() => {
  initDatabase();
});

afterEach(() => {
  closeDatabase();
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

    const realLinuxInstall = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      pathExists: async (candidate: string) =>
        candidate.endsWith("/.config/Trae CN/User"),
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
        configFiles: ["~/.trae-cn/settings.json", "~/.trae-cn/mcp.json"],
      },
      capabilities: {
        configFiles: { status: "partial" },
      },
    });
  });
});
