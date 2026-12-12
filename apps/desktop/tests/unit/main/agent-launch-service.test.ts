import { getPlatformById } from "@prompthub/shared/constants/platforms";
import { describe, expect, it, vi } from "vitest";

import { launchAgentPlatform } from "../../../src/main/services/agent-launch-service";

const platform = {
  id: "antigravity",
  name: "Antigravity",
  icon: "Sparkles",
  rootDir: { darwin: "~/.gemini/config", win32: "", linux: "" },
  skillsRelativePath: "skills",
  launchPaths: {
    darwin: ["/Applications/Antigravity.app", "~/Applications/Antigravity.app"],
  },
};

describe("Agent launch service", () => {
  it("opens the first installed allowlisted application and focuses an existing instance", async () => {
    const openPath = vi.fn(async () => "");
    const result = await launchAgentPlatform(platform, {
      platform: "darwin",
      homePath: "/Users/test",
      pathExists: vi.fn(async (candidate) =>
        candidate.endsWith("/Applications/Antigravity.app"),
      ),
      openPath,
    });

    expect(result).toEqual({ success: true });
    expect(openPath).toHaveBeenCalledWith("/Applications/Antigravity.app");
  });

  it("expands the user Applications fallback without accepting renderer paths", async () => {
    const openPath = vi.fn(async () => "");
    const result = await launchAgentPlatform(platform, {
      platform: "darwin",
      homePath: "/Users/test",
      pathExists: vi.fn(
        async (candidate) =>
          candidate === "/Users/test/Applications/Antigravity.app",
      ),
      openPath,
    });

    expect(result).toEqual({ success: true });
    expect(openPath).toHaveBeenCalledWith(
      "/Users/test/Applications/Antigravity.app",
    );
  });

  it("returns a classified result when no verified launch target exists", async () => {
    await expect(
      launchAgentPlatform(
        { ...platform, launchPaths: undefined },
        {
          platform: "darwin",
          homePath: "/Users/test",
          pathExists: vi.fn(),
          openPath: vi.fn(),
        },
      ),
    ).resolves.toEqual({ success: false, errorCode: "unsupported" });

    await expect(
      launchAgentPlatform(platform, {
        platform: "darwin",
        homePath: "/Users/test",
        pathExists: vi.fn(async () => false),
        openPath: vi.fn(),
      }),
    ).resolves.toEqual({ success: false, errorCode: "not-installed" });
  });

  it("does not report success when Electron rejects the launch", async () => {
    await expect(
      launchAgentPlatform(platform, {
        platform: "darwin",
        homePath: "/Users/test",
        pathExists: vi.fn(async () => true),
        openPath: vi.fn(async () => "Launch denied"),
      }),
    ).resolves.toEqual({ success: false, errorCode: "launch-failed" });
  });

  it("prioritizes Grok Build.app and Devin Desktop.app on macOS while falling back to legacy Cursor.app and Windsurf.app", async () => {
    const cursorPlatform = getPlatformById("cursor");
    const windsurfPlatform = getPlatformById("windsurf");
    expect(cursorPlatform).toBeDefined();
    expect(windsurfPlatform).toBeDefined();

    const openGrok = vi.fn(async () => "");
    const grokResult = await launchAgentPlatform(cursorPlatform!, {
      platform: "darwin",
      homePath: "/Users/test",
      pathExists: vi.fn(
        async (candidate) =>
          candidate === "/Applications/Grok Build.app" ||
          candidate === "/Applications/Cursor.app",
      ),
      openPath: openGrok,
    });
    expect(grokResult).toEqual({ success: true });
    expect(openGrok).toHaveBeenCalledWith("/Applications/Grok Build.app");

    const openLegacyCursor = vi.fn(async () => "");
    const legacyCursorResult = await launchAgentPlatform(cursorPlatform!, {
      platform: "darwin",
      homePath: "/Users/test",
      pathExists: vi.fn(
        async (candidate) => candidate === "/Applications/Cursor.app",
      ),
      openPath: openLegacyCursor,
    });
    expect(legacyCursorResult).toEqual({ success: true });
    expect(openLegacyCursor).toHaveBeenCalledWith("/Applications/Cursor.app");

    const openDevinDesktop = vi.fn(async () => "");
    const devinDesktopResult = await launchAgentPlatform(windsurfPlatform!, {
      platform: "darwin",
      homePath: "/Users/test",
      pathExists: vi.fn(
        async (candidate) =>
          candidate === "/Applications/Devin Desktop.app" ||
          candidate === "/Applications/Windsurf.app",
      ),
      openPath: openDevinDesktop,
    });
    expect(devinDesktopResult).toEqual({ success: true });
    expect(openDevinDesktop).toHaveBeenCalledWith(
      "/Applications/Devin Desktop.app",
    );

    const openLegacyWindsurf = vi.fn(async () => "");
    const legacyWindsurfResult = await launchAgentPlatform(windsurfPlatform!, {
      platform: "darwin",
      homePath: "/Users/test",
      pathExists: vi.fn(
        async (candidate) => candidate === "/Applications/Windsurf.app",
      ),
      openPath: openLegacyWindsurf,
    });
    expect(legacyWindsurfResult).toEqual({ success: true });
    expect(openLegacyWindsurf).toHaveBeenCalledWith(
      "/Applications/Windsurf.app",
    );
  });
});
