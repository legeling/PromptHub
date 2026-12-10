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

describe("Wave 4 Desktop goose anti-false-positive detection (rejecting Go pressly/goose, empty dirs, and symlinks)", () => {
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

  it("rejects empty dirs, symlinks, and Go pressly/goose SQL migration binaries while detecting genuine Goose.app, config.yaml/.goosehints, and Rust Block Goose CLI", async () => {
    const sandbox = await makeTempDir("goose-detect-");
    const fakeHome = path.join(sandbox, "home");
    const gooseDir = path.join(fakeHome, ".config", "goose");
    await fs.mkdir(path.join(gooseDir, "skills"), { recursive: true });
    process.env.HOME = fakeHome;
    delete process.env.XDG_CONFIG_HOME;

    // 1. 仅存在空 ~/.config/goose 与空 skills/ -> not-installed
    const emptyState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(emptyState.goose?.installState).toBe("not-installed");

    // 2. PATH 上是 Go 数据库迁移工具 pressly/goose（--version / --help / GOPATH / Go buildinfo 魔数）均拒绝误报
    const presslyVersionState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async (candidate) => {
        if (candidate === "goose") {
          return "/usr/local/bin/goose";
        }
        return null;
      },
      runExecutable: async (_bin, args) => {
        if (args[0] === "--version") {
          return {
            stdout: "goose version: v3.24.1\n",
            stderr: "",
            exitCode: 0,
          };
        }
        return {
          stdout: "Usage: goose [OPTIONS] DRIVER DBSTRING COMMAND\n",
          stderr: "",
          exitCode: 0,
        };
      },
    });
    expect(presslyVersionState.goose?.installState).toBe("not-installed");

    const gopathImposterState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async (candidate) => {
        if (candidate === "goose") {
          return path.join(fakeHome, "go", "bin", "goose");
        }
        return null;
      },
      runExecutable: async () => ({
        stdout: "goose 1.0.0\n",
        stderr: "",
        exitCode: 0,
      }),
    });
    expect(gopathImposterState.goose?.installState).toBe("not-installed");

    const fakeGoBinary = path.join(sandbox, "goose-go-bin");
    await fs.writeFile(
      fakeGoBinary,
      Buffer.concat([
        Buffer.from("\x7fELF\x00\x00", "latin1"),
        Buffer.from("\xff Go buildinf:pressly/goose", "latin1"),
      ]),
    );
    const goMagicState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async (candidate) => {
        if (candidate === "goose") {
          return fakeGoBinary;
        }
        return null;
      },
    });
    expect(goMagicState.goose?.installState).toBe("not-installed");

    // 3. 真实 Block Goose CLI（无 Go 魔数、--version 与 --help 命中 Block Goose 特征）-> cli-only
    const genuineCliState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async (candidate) => {
        if (candidate === "goose") {
          return "/opt/homebrew/bin/goose";
        }
        return null;
      },
      runExecutable: async (_bin, args) => {
        if (args[0] === "--version") {
          return { stdout: "goose 1.0.21\n", stderr: "", exitCode: 0 };
        }
        return {
          stdout:
            "your local AI agent\nCommands:\n  session\n  configure\n  recipe\n",
          stderr: "",
          exitCode: 0,
        };
      },
    });
    expect(genuineCliState.goose?.installState).toBe("cli-only");

    // 4. macOS com.electron.goose .app -> installed
    const macAppState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      pathExists: async (candidate) =>
        candidate === "/Applications/Goose.app" ||
        candidate === "/Applications/Goose.app/Contents/Info.plist",
      readFile: async () =>
        "<plist><dict><key>CFBundleIdentifier</key><string>com.electron.goose</string></dict></plist>",
      resolveExecutable: async () => null,
    });
    expect(macAppState.goose?.installState).toBe("installed");

    // 5. 非软链 config.yaml -> installed；软链 config.yaml -> not-installed
    const configYamlPath = path.join(gooseDir, "config.yaml");
    await fs.writeFile(configYamlPath, "GOOSE_PROVIDER: anthropic\n", "utf8");
    const withConfigState = await detectInstalledPlatformStates({
      targetPlatform: "darwin",
      resolveExecutable: async () => null,
    });
    expect(withConfigState.goose?.installState).toBe("installed");

    if (process.platform !== "win32") {
      const outsideYaml = path.join(sandbox, "outside.yaml");
      await fs.writeFile(outsideYaml, "GOOSE_PROVIDER: openai\n", "utf8");
      await fs.rm(configYamlPath);
      await fs.symlink(outsideYaml, configYamlPath);
      const linkedConfigState = await detectInstalledPlatformStates({
        targetPlatform: "darwin",
        resolveExecutable: async () => null,
      });
      expect(linkedConfigState.goose?.installState).toBe("not-installed");
      await fs.rm(configYamlPath);
    } else {
      await fs.rm(configYamlPath);
    }

    // 6. 非软链 .goosehints -> installed；Linux 下有效 $XDG_CONFIG_HOME/goose/.goosehints -> installed
    const xdgHome = path.join(sandbox, "xdg-home");
    const xdgGooseDir = path.join(xdgHome, "goose");
    await fs.mkdir(xdgGooseDir, { recursive: true });
    await fs.writeFile(
      path.join(xdgGooseDir, ".goosehints"),
      "# Goose Hints\n",
      "utf8",
    );
    process.env.XDG_CONFIG_HOME = xdgHome;
    const linuxXdgState = await detectInstalledPlatformStates({
      targetPlatform: "linux",
      resolveExecutable: async () => null,
    });
    expect(linuxXdgState.goose?.installState).toBe("installed");
  });
});
