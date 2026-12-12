/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  configureRuntimePaths,
  getDatabasePath,
  resetRuntimePaths,
} from "../../../src/main/runtime-paths";
import { resolveAllowedAgentBackupRestoreTargets } from "../../../src/main/services/agent-config-backup-service";
import {
  detectInstalledPlatforms,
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

const TEMP_DIR_PREFIX = "prompthub-desktop-codebuddy-env-";
const CODEBUDDY_ID = "codebuddy";

const createdRoots: string[] = [];

/**
 * 创建隔离临时测试目录并加入清理列表。
 *
 * @throws {Error} 临时目录创建失败时抛出文件系统异常。
 */
function createTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_DIR_PREFIX));
  createdRoots.push(dir);
  return dir;
}

/**
 * 获取内置 CodeBuddy 平台定义。
 *
 * @throws {Error} 平台定义缺失时抛出异常。
 */
function requireCodebuddyPlatform() {
  const platform = getPlatformById(CODEBUDDY_ID);
  if (!platform) {
    throw new Error("Missing built-in codebuddy platform definition");
  }
  return platform;
}

afterEach(() => {
  closeDatabase();
  resetRuntimePaths();
  vi.unstubAllEnvs();
  invalidateCustomPathsCache();
  for (const root of createdRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("Desktop CodeBuddy environment precedence across Skills, Rules, MCP, detection, and backup whitelist", () => {
  it("prioritizes WORKBUDDY_CONFIG_DIR over CODEBUDDY_CONFIG_DIR and falls back cleanly on blank or unsafe values", async () => {
    const sandbox = createTempRoot();
    configureRuntimePaths({ userDataPath: sandbox });
    initDatabase(getDatabasePath());
    invalidateCustomPathsCache();
    const homeDir = path.join(sandbox, "home");
    const wbDir = path.join(sandbox, "wb-root");
    const cbDir = path.join(sandbox, "cb-root");
    const externalTarget = path.join(sandbox, "external-target");
    const symlinkWbDir = path.join(sandbox, "wb-symlink");

    fs.mkdirSync(path.join(wbDir, "skills"), { recursive: true });
    fs.mkdirSync(path.join(cbDir, "skills"), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(externalTarget, { recursive: true });

    const wbSidecar = path.join(wbDir, ".codebuddy.json");
    const cbSidecar = path.join(cbDir, ".codebuddy.json");
    fs.writeFileSync(wbSidecar, '{"mcpServers":{}}\n', "utf8");
    fs.writeFileSync(cbSidecar, '{"mcpServers":{}}\n', "utf8");
    fs.writeFileSync(
      path.join(wbDir, "CODEBUDDY.md"),
      "# WorkBuddy override rule\n",
      "utf8",
    );

    const platform = requireCodebuddyPlatform();

    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("USERPROFILE", homeDir);
    vi.stubEnv("WORKBUDDY_CONFIG_DIR", wbDir);
    vi.stubEnv("CODEBUDDY_CONFIG_DIR", cbDir);

    expect(getPlatformRootDir(platform)).toBe(wbDir);
    expect(getPlatformSkillsDir(platform)).toBe(path.join(wbDir, "skills"));
    expect(getPlatformGlobalRulePath(platform)).toBe(
      path.join(wbDir, "CODEBUDDY.md"),
    );

    const supportedWithWb = getSupportedPlatforms().find(
      (item) => item.id === CODEBUDDY_ID,
    );
    expect(supportedWithWb?.resolvedRootPath).toBe(wbDir);
    expect(supportedWithWb?.resolvedMcpPath).toBe(wbSidecar);

    const enrichedBoth = enrichBuiltinPlatformPaths(platform, wbDir);
    expect(enrichedBoth.resolvedRootPath).toBe(wbDir);
    expect(enrichedBoth.resolvedMcpPath).toBe(wbSidecar);

    const backupTargetsBoth = resolveAllowedAgentBackupRestoreTargets(
      CODEBUDDY_ID,
      {
        homeDir,
        environment: {
          HOME: homeDir,
          WORKBUDDY_CONFIG_DIR: wbDir,
          CODEBUDDY_CONFIG_DIR: cbDir,
        },
        overrideLookup: () => undefined,
      },
    );
    expect(backupTargetsBoth).toEqual(
      expect.arrayContaining([
        path.resolve(wbDir, "settings.json"),
        path.resolve(wbDir, ".mcp.json"),
        path.resolve(wbDir, "CODEBUDDY.md"),
      ]),
    );
    expect(backupTargetsBoth).not.toContain(path.resolve(cbDir, "CODEBUDDY.md"));

    const detectedStatesWithWb = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(detectedStatesWithWb[CODEBUDDY_ID]).toMatchObject({
      platformId: CODEBUDDY_ID,
      installState: "installed",
      rootDirExists: true,
    });
    const detectedIdsWithWb = await detectInstalledPlatforms({
      resolveExecutable: async () => null,
    });
    expect(detectedIdsWithWb).toContain(CODEBUDDY_ID);

    // 1. Blank WORKBUDDY_CONFIG_DIR falls back to CODEBUDDY_CONFIG_DIR
    vi.stubEnv("WORKBUDDY_CONFIG_DIR", "   ");
    expect(getPlatformRootDir(platform)).toBe(cbDir);
    expect(getPlatformSkillsDir(platform)).toBe(path.join(cbDir, "skills"));
    expect(getPlatformGlobalRulePath(platform)).toBe(
      path.join(cbDir, "CODEBUDDY.md"),
    );
    expect(enrichBuiltinPlatformPaths(platform, cbDir).resolvedMcpPath).toBe(
      cbSidecar,
    );

    const backupTargetsFallback = resolveAllowedAgentBackupRestoreTargets(
      CODEBUDDY_ID,
      {
        homeDir,
        environment: {
          HOME: homeDir,
          WORKBUDDY_CONFIG_DIR: "   ",
          CODEBUDDY_CONFIG_DIR: cbDir,
        },
        overrideLookup: () => undefined,
      },
    );
    expect(backupTargetsFallback).toEqual(
      expect.arrayContaining([
        path.resolve(cbDir, "settings.json"),
        path.resolve(cbDir, ".mcp.json"),
        path.resolve(cbDir, "CODEBUDDY.md"),
      ]),
    );

    // 2. Relative & control-character WORKBUDDY_CONFIG_DIR safely fall back to CODEBUDDY_CONFIG_DIR
    expect(
      getPlatformRootDir(platform, undefined, {
        environment: {
          HOME: homeDir,
          WORKBUDDY_CONFIG_DIR: "relative/unsafe",
          CODEBUDDY_CONFIG_DIR: cbDir,
        },
      }),
    ).toBe(cbDir);
    expect(
      getPlatformRootDir(platform, undefined, {
        environment: {
          HOME: homeDir,
          WORKBUDDY_CONFIG_DIR: `${wbDir}\nnewline`,
          CODEBUDDY_CONFIG_DIR: cbDir,
        },
      }),
    ).toBe(cbDir);

    // 3. Symlink WORKBUDDY_CONFIG_DIR is rejected and falls back cleanly
    if (process.platform !== "win32") {
      fs.symlinkSync(externalTarget, symlinkWbDir, "dir");

      expect(
        getPlatformRootDir(platform, undefined, {
          environment: {
            HOME: homeDir,
            WORKBUDDY_CONFIG_DIR: symlinkWbDir,
            CODEBUDDY_CONFIG_DIR: cbDir,
          },
        }),
      ).toBe(cbDir);

      const defaultRoot = path.join(os.homedir(), ".codebuddy");
      expect(
        getPlatformRootDir(platform, undefined, {
          environment: {
            HOME: homeDir,
            WORKBUDDY_CONFIG_DIR: symlinkWbDir,
          },
        }),
      ).toBe(defaultRoot);

      const backupTargetsSymlink = resolveAllowedAgentBackupRestoreTargets(
        CODEBUDDY_ID,
        {
          homeDir,
          environment: {
            HOME: homeDir,
            WORKBUDDY_CONFIG_DIR: symlinkWbDir,
          },
          overrideLookup: () => undefined,
        },
      );
      expect(backupTargetsSymlink).toEqual(
        expect.arrayContaining([
          path.resolve(homeDir, ".codebuddy", "settings.json"),
          path.resolve(homeDir, ".codebuddy", "CODEBUDDY.md"),
        ]),
      );
      expect(backupTargetsSymlink).not.toContain(
        path.resolve(externalTarget, "CODEBUDDY.md"),
      );
    }
  });
});
