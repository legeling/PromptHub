/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createManagedAgentConfigBackup,
  discoverCodebuddyMcpConfigPath,
} from "@prompthub/core";
import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  configureRuntimePaths,
  getDatabasePath,
  resetRuntimePaths,
} from "../../../src/main/runtime-paths";
import {
  createDesktopAgentConfigBackupService,
  ERR_AGENT_CONFIG_BACKUP_PATH_INVALID,
  resolveAllowedAgentBackupRestoreTargets,
} from "../../../src/main/services/agent-config-backup-service";
import {
  clearDesktopLegacyArtifactPreviewCache,
  resolveDesktopAgentScanRoots,
} from "../../../src/main/services/agent-legacy-artifact-service";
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
const WORKBUDDY_ID = "workbuddy";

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
  clearDesktopLegacyArtifactPreviewCache();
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

  it("migrates, restores, and rolls back all 3 WorkBuddy configs under WORKBUDDY_CONFIG_DIR-only and dual-env coexistence", async () => {
    const scenarios: Array<{
      label: string;
      includeCodebuddyEnv: boolean;
    }> = [
      {
        label: "workbuddy-only",
        includeCodebuddyEnv: false,
      },
      {
        label: "dual-env",
        includeCodebuddyEnv: true,
      },
    ];

    for (const scenario of scenarios) {
      const sandbox = createTempRoot();
      const userDataPath = path.join(sandbox, "userData");
      const homeDir = path.join(sandbox, "home");
      const wbDir = path.join(sandbox, "wb-shared");
      const cbDir = path.join(sandbox, "cb-secondary");
      fs.mkdirSync(userDataPath, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(path.join(wbDir, "app"), { recursive: true });
      fs.mkdirSync(cbDir, { recursive: true });

      const configCases = [
        {
          livePath: path.join(wbDir, "app", "app-config.json"),
          legacyBackupPath: path.join(
            wbDir,
            "app",
            "app-config.json.prompthub-config-backup-1700000000",
          ),
          backupContent: `{"scenario":"${scenario.label}","personalization":{"customPrompt":"v1"}}\n`,
          updatedLiveContent: `{"scenario":"${scenario.label}","personalization":{"customPrompt":"v2"}}\n`,
        },
        {
          livePath: path.join(wbDir, "models.json"),
          legacyBackupPath: path.join(
            wbDir,
            "models.json.prompthub-config-backup-1700000001",
          ),
          backupContent: '{"models":["old"]}\n',
          updatedLiveContent: '{"models":["new"]}\n',
        },
        {
          livePath: path.join(wbDir, "mcp.json"),
          legacyBackupPath: path.join(
            wbDir,
            "mcp.json.prompthub-mcp-backup-1700000002",
          ),
          backupContent: '{"mcpServers":{"wb":{"command":"old"}}}\n',
          updatedLiveContent: '{"mcpServers":{"wb":{"command":"new"}}}\n',
        },
      ];

      for (const configCase of configCases) {
        fs.writeFileSync(configCase.livePath, configCase.updatedLiveContent, "utf8");
        fs.writeFileSync(
          configCase.legacyBackupPath,
          configCase.backupContent,
          "utf8",
        );
      }

      const ambiguousBackup = path.join(
        wbDir,
        "mystery.json.prompthub-backup-1700000009",
      );
      fs.writeFileSync(ambiguousBackup, '{"keep":true}\n', "utf8");

      const environment: NodeJS.ProcessEnv = {
        HOME: homeDir,
        WORKBUDDY_CONFIG_DIR: wbDir,
      };
      if (scenario.includeCodebuddyEnv) {
        environment.CODEBUDDY_CONFIG_DIR = cbDir;
      }

      const service = createDesktopAgentConfigBackupService({
        userDataPath,
        homeDir,
        environment,
        targetPlatform: "darwin",
        overrideLookup: () => undefined,
      });

      const preview = await service.previewLegacyArtifacts();
      const workbuddyEntries = preview.entries.filter(
        (entry) => entry.agentId === WORKBUDDY_ID && entry.actionable,
      );
      expect(workbuddyEntries).toHaveLength(3);
      expect(
        preview.entries.find((entry) => entry.filePath === ambiguousBackup),
      ).toMatchObject({
        actionable: false,
        recommendedAction: "skip",
      });

      const executed = await service.executeLegacyArtifacts({
        previewId: preview.previewId,
        selectedItemIds: workbuddyEntries.map((entry) => entry.entryId),
      });
      expect(executed.migratedCount).toBe(3);
      expect(executed.failedCount).toBe(0);
      expect(executed.rejectedCount).toBe(0);
      expect(fs.existsSync(ambiguousBackup)).toBe(true);

      const listed = await service.listBackups({ agentId: WORKBUDDY_ID });
      expect(listed.totalCount).toBe(3);
      for (const entry of listed.entries) {
        expect(entry.restorable).toBe(true);
      }

      for (const configCase of configCases) {
        expect(fs.existsSync(configCase.legacyBackupPath)).toBe(false);
        const migratedEntry = listed.entries.find(
          (entry) => entry.sourcePath === configCase.livePath,
        );
        expect(migratedEntry).toBeDefined();
        expect(migratedEntry?.restorable).toBe(true);

        const restored = await service.restoreBackup({
          backupId: migratedEntry!.backupId,
        });
        expect(restored.restoredPath).toBe(configCase.livePath);
        expect(restored.safetyBackupCreated).toBe(true);
        expect(restored.safetyBackupId).toBeTruthy();
        expect(fs.readFileSync(configCase.livePath, "utf8")).toBe(
          configCase.backupContent,
        );

        // Roll back using the auto-created safety backup.
        const rolledBack = await service.restoreBackup({
          backupId: restored.safetyBackupId!,
        });
        expect(rolledBack.restoredPath).toBe(configCase.livePath);
        expect(fs.readFileSync(configCase.livePath, "utf8")).toBe(
          configCase.updatedLiveContent,
        );
      }
    }
  });

  it("rejects restoring old env-dir CODEBUDDY.md once an explicit rootOverride switches CodeBuddy root", async () => {
    const sandbox = createTempRoot();
    const userDataPath = path.join(sandbox, "userData");
    const backupRoot = path.join(userDataPath, "agent-config-backups");
    const homeDir = path.join(sandbox, "home");
    const wbDir = path.join(sandbox, "wb-env");
    const cbDir = path.join(sandbox, "cb-env");
    const overrideRoot = path.join(sandbox, "cb-override");
    fs.mkdirSync(userDataPath, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(wbDir, { recursive: true });
    fs.mkdirSync(cbDir, { recursive: true });
    fs.mkdirSync(overrideRoot, { recursive: true });

    const oldRulePath = path.join(wbDir, "CODEBUDDY.md");
    const newRulePath = path.join(overrideRoot, "CODEBUDDY.md");
    fs.writeFileSync(oldRulePath, "# old content\n", "utf8");
    fs.writeFileSync(newRulePath, "# new root content\n", "utf8");

    const oldRuleBackup = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: CODEBUDDY_ID,
      sourcePath: oldRulePath,
      content: "# backed up from env root\n",
      mode: "plain",
    });

    // Mutate the old env-dir rule after switching rootOverride.
    fs.writeFileSync(oldRulePath, "# edited after cutover\n", "utf8");

    const bothEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      WORKBUDDY_CONFIG_DIR: wbDir,
      CODEBUDDY_CONFIG_DIR: cbDir,
    };

    const allowedAfterOverride = resolveAllowedAgentBackupRestoreTargets(
      CODEBUDDY_ID,
      {
        homeDir,
        environment: bothEnv,
        targetPlatform: "darwin",
        overrideLookup: (platformId) => {
          if (platformId === CODEBUDDY_ID) {
            return {
              rootPath: overrideRoot,
            };
          }
          return undefined;
        },
      },
    );
    expect(allowedAfterOverride).toContain(newRulePath);
    expect(allowedAfterOverride).not.toContain(oldRulePath);
    expect(allowedAfterOverride).not.toContain(path.join(cbDir, "CODEBUDDY.md"));
    expect(allowedAfterOverride).not.toContain(
      path.join(homeDir, ".codebuddy", "CODEBUDDY.md"),
    );

    const serviceAfterOverride = createDesktopAgentConfigBackupService({
      userDataPath,
      homeDir,
      environment: bothEnv,
      targetPlatform: "darwin",
      overrideLookup: (platformId) => {
        if (platformId === CODEBUDDY_ID) {
          return {
            rootPath: overrideRoot,
          };
        }
        return undefined;
      },
    });

    const listed = await serviceAfterOverride.listBackups({
      agentId: CODEBUDDY_ID,
    });
    const oldEntry = listed.entries.find(
      (entry) => entry.backupId === oldRuleBackup.backupId,
    );
    expect(oldEntry).toBeDefined();
    expect(oldEntry?.restorable).toBe(false);

    await expect(
      serviceAfterOverride.restoreBackup({
        backupId: oldRuleBackup.backupId,
      }),
    ).rejects.toThrow(ERR_AGENT_CONFIG_BACKUP_PATH_INVALID);

    expect(fs.readFileSync(oldRulePath, "utf8")).toBe("# edited after cutover\n");
    expect(fs.readFileSync(newRulePath, "utf8")).toBe("# new root content\n");
  });

  it("aligns CodeBuddy 3-candidate MCP restore whitelist and non-recursive ~/.codebuddy.json sibling scan", async () => {
    const sandbox = createTempRoot();
    const userDataPath = path.join(sandbox, "userData");
    const backupRoot = path.join(userDataPath, "agent-config-backups");
    const homeDir = path.join(sandbox, "home");
    const defaultRoot = path.join(homeDir, ".codebuddy");
    const wbDir = path.join(sandbox, "wb-root");
    const cbDir = path.join(sandbox, "cb-root");
    const unrelatedHomeSubdir = path.join(homeDir, "private-folder");
    fs.mkdirSync(userDataPath, { recursive: true });
    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.mkdirSync(wbDir, { recursive: true });
    fs.mkdirSync(cbDir, { recursive: true });
    fs.mkdirSync(unrelatedHomeSubdir, { recursive: true });

    const rootModes: Array<{
      name: string;
      environment: NodeJS.ProcessEnv;
      rootDir: string;
      rootConfigured: boolean;
      expectedCandidates: string[];
    }> = [
      {
        name: "priority-workbuddy-env",
        environment: {
          HOME: homeDir,
          WORKBUDDY_CONFIG_DIR: wbDir,
          CODEBUDDY_CONFIG_DIR: cbDir,
        },
        rootDir: wbDir,
        rootConfigured: true,
        expectedCandidates: [
          path.join(wbDir, ".mcp.json"),
          path.join(wbDir, "mcp.json"),
          path.join(wbDir, ".codebuddy.json"),
        ],
      },
      {
        name: "fallback-codebuddy-env",
        environment: {
          HOME: homeDir,
          CODEBUDDY_CONFIG_DIR: cbDir,
        },
        rootDir: cbDir,
        rootConfigured: true,
        expectedCandidates: [
          path.join(cbDir, ".mcp.json"),
          path.join(cbDir, "mcp.json"),
          path.join(cbDir, ".codebuddy.json"),
        ],
      },
      {
        name: "default-home-root",
        environment: {
          HOME: homeDir,
        },
        rootDir: defaultRoot,
        rootConfigured: false,
        expectedCandidates: [
          path.join(defaultRoot, ".mcp.json"),
          path.join(defaultRoot, "mcp.json"),
          path.join(homeDir, ".codebuddy.json"),
        ],
      },
    ];

    for (const mode of rootModes) {
      const allowlist = resolveAllowedAgentBackupRestoreTargets(CODEBUDDY_ID, {
        homeDir,
        environment: mode.environment,
        targetPlatform: "darwin",
        overrideLookup: () => undefined,
      });
      for (const candidate of mode.expectedCandidates) {
        expect(allowlist).toContain(path.resolve(candidate));
      }

      const service = createDesktopAgentConfigBackupService({
        userDataPath,
        homeDir,
        environment: mode.environment,
        targetPlatform: "darwin",
        overrideLookup: () => undefined,
      });

      // Verify all 3 discovered MCP candidates can be backed up, listed restorable, and restored.
      for (const candidate of mode.expectedCandidates) {
        for (const existing of mode.expectedCandidates) {
          if (fs.existsSync(existing)) {
            fs.rmSync(existing, { force: true });
          }
        }
        const initialContent = `{"mcpServers":{"${mode.name}":{"path":"${path.basename(candidate)}"}}}\n`;
        fs.writeFileSync(candidate, initialContent, "utf8");
        expect(
          discoverCodebuddyMcpConfigPath(
            mode.rootDir,
            homeDir,
            mode.environment,
            mode.rootConfigured,
          ),
        ).toBe(candidate);

        const backup = await createManagedAgentConfigBackup({
          backupRoot,
          agentId: CODEBUDDY_ID,
          sourcePath: candidate,
          content: initialContent,
          mode: "plain",
        });
        fs.writeFileSync(candidate, '{"mcpServers":{}}\n', "utf8");

        const listed = await service.listBackups({ agentId: CODEBUDDY_ID });
        const matched = listed.entries.find(
          (entry) => entry.backupId === backup.backupId,
        );
        expect(matched?.restorable).toBe(true);

        const restored = await service.restoreBackup({
          backupId: backup.backupId,
        });
        expect(restored.restoredPath).toBe(candidate);
        expect(fs.readFileSync(candidate, "utf8")).toBe(initialContent);
      }
    }

    // Desktop non-recursive sibling scan for default ~/.codebuddy.json legacy backup.
    const defaultEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
    };
    const scanRoots = resolveDesktopAgentScanRoots({
      homeDir,
      environment: defaultEnv,
      targetPlatform: "darwin",
      overrideLookup: () => undefined,
    });
    const codebuddyScanRoot = scanRoots.find(
      (item) => item.agentId === CODEBUDDY_ID,
    );
    expect(codebuddyScanRoot?.externalMcpPaths).toEqual([
      path.join(homeDir, ".codebuddy.json"),
    ]);

    const sidecarBackup = path.join(
      homeDir,
      ".codebuddy.json.prompthub-mcp-backup-1700000010",
    );
    const unrelatedHomeBackup = path.join(
      homeDir,
      "stranger.json.prompthub-backup-1700000011",
    );
    const nestedHomeBackup = path.join(
      unrelatedHomeSubdir,
      "deep.json.prompthub-backup-1700000012",
    );
    const sidecarPayload = '{"mcpServers":{"migrated-sidecar":{}}}\n';
    fs.writeFileSync(sidecarBackup, sidecarPayload, "utf8");
    fs.writeFileSync(unrelatedHomeBackup, '{"ignore":true}\n', "utf8");
    fs.writeFileSync(nestedHomeBackup, '{"ignore":true}\n', "utf8");

    const defaultService = createDesktopAgentConfigBackupService({
      userDataPath,
      homeDir,
      environment: defaultEnv,
      targetPlatform: "darwin",
      overrideLookup: () => undefined,
    });
    const preview = await defaultService.previewLegacyArtifacts();
    const sidecarEntry = preview.entries.find(
      (entry) => entry.filePath === sidecarBackup,
    );
    expect(sidecarEntry).toMatchObject({
      agentId: CODEBUDDY_ID,
      actionable: true,
      derivedSourcePath: path.join(homeDir, ".codebuddy.json"),
    });
    expect(
      preview.entries.some((entry) => entry.filePath === unrelatedHomeBackup),
    ).toBe(false);
    expect(
      preview.entries.some((entry) => entry.filePath === nestedHomeBackup),
    ).toBe(false);

    const executed = await defaultService.executeLegacyArtifacts({
      previewId: preview.previewId,
      selectedItemIds: [sidecarEntry!.entryId],
    });
    expect(executed.migratedCount).toBe(1);
    expect(executed.failedCount).toBe(0);
    expect(fs.existsSync(sidecarBackup)).toBe(false);

    const migratedBackupId = executed.results[0].centralBackupId!;
    const sidecarLivePath = path.join(homeDir, ".codebuddy.json");
    fs.writeFileSync(sidecarLivePath, '{"mcpServers":{}}\n', "utf8");
    const restoredSidecar = await defaultService.restoreBackup({
      backupId: migratedBackupId,
    });
    expect(restoredSidecar.restoredPath).toBe(sidecarLivePath);
    expect(fs.readFileSync(sidecarLivePath, "utf8")).toBe(sidecarPayload);
  });
});
