import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  getPlatformById,
  SKILL_PLATFORMS,
} from "@prompthub/shared/constants/platforms";
import { buildCliManagedAgentInventory } from "../src/agent-management/agent-inventory";
import {
  executeLegacyPromptHubArtifactPlan,
  listManagedAgentConfigBackups,
  previewLegacyPromptHubArtifacts,
  resolveDefaultBuiltinAgentScanTargets,
} from "../src/agent-management";
import { getMcpTargetPresets } from "../src/mcp-target-presets";
import {
  discoverCodebuddyMcpConfigPath,
  resolveCodebuddyMcpCandidatePaths,
} from "../src/mcp-trae-jsonc";
import {
  getDefaultPlatformGlobalRulePath,
  getDefaultPlatformRootDir,
  isPlatformRootConfigured,
  resolvePlatformEnvironmentRootDir,
} from "../src/platform-paths";

const TEMP_ROOT_PREFIX = "prompthub-codebuddy-env-";
const CODEBUDDY_ID = "codebuddy";
const WORKBUDDY_ID = "workbuddy";
const WIN32_HOME = "C:\\Users\\demo";
const WIN32_WORKBUDDY_DIR = "C:\\Users\\demo\\wb-config";
const WIN32_CODEBUDDY_DIR = "C:\\Users\\demo\\cb-config";

const createdRoots: string[] = [];

/**
 * 创建隔离测试临时目录并登记到清理队列。
 *
 * @throws {Error} 临时目录创建失败时抛出文件系统异常。
 */
function createTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_ROOT_PREFIX));
  createdRoots.push(dir);
  return dir;
}

/**
 * 获取内置 CodeBuddy 平台定义并在缺失时直接失败。
 *
 * @throws {Error} 平台注册表缺失 `codebuddy` 时抛出异常。
 */
function requireCodebuddyPlatform() {
  const platform = getPlatformById(CODEBUDDY_ID);
  if (!platform) {
    throw new Error("Missing built-in codebuddy platform definition");
  }
  return platform;
}

afterEach(() => {
  for (const root of createdRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("CodeBuddy environment variable precedence (WORKBUDDY_CONFIG_DIR > CODEBUDDY_CONFIG_DIR)", () => {
  it("resolves WORKBUDDY_CONFIG_DIR over CODEBUDDY_CONFIG_DIR across root, rules, MCP, CLI inventory, and legacy scan", async () => {
    const sandbox = createTempRoot();
    const homeDir = path.join(sandbox, "home");
    const wbDir = path.join(sandbox, "workbuddy-cfg");
    const cbDir = path.join(sandbox, "codebuddy-cfg");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(wbDir, { recursive: true });
    fs.mkdirSync(cbDir, { recursive: true });

    const platform = requireCodebuddyPlatform();
    const wbSidecar = path.join(wbDir, ".codebuddy.json");
    const cbSidecar = path.join(cbDir, ".codebuddy.json");
    const legacyBackup = path.join(wbDir, "CODEBUDDY.md.prompthub-backup-20260701");
    fs.writeFileSync(wbSidecar, '{"mcpServers":{}}\n', "utf8");
    fs.writeFileSync(cbSidecar, '{"mcpServers":{}}\n', "utf8");
    fs.writeFileSync(legacyBackup, "# old backup\n", "utf8");

    const onlyWbEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      WORKBUDDY_CONFIG_DIR: wbDir,
    };
    expect(
      getDefaultPlatformRootDir(platform, "darwin", onlyWbEnv, homeDir),
    ).toBe(wbDir);
    expect(
      resolvePlatformEnvironmentRootDir(platform, "darwin", onlyWbEnv, homeDir),
    ).toBe(wbDir);
    expect(
      isPlatformRootConfigured(platform, wbDir, {
        environment: onlyWbEnv,
        homeDir,
        targetPlatform: "darwin",
      }),
    ).toBe(true);
    expect(
      getDefaultPlatformGlobalRulePath(platform, "darwin", onlyWbEnv, homeDir),
    ).toBe(path.join(wbDir, "CODEBUDDY.md"));
    expect(
      discoverCodebuddyMcpConfigPath(wbDir, homeDir, onlyWbEnv, false),
    ).toBe(wbSidecar);
    expect(
      getMcpTargetPresets(homeDir, "darwin", onlyWbEnv).find(
        (preset) => preset.id === CODEBUDDY_ID,
      )?.path,
    ).toBe(wbSidecar);

    const onlyCbEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      CODEBUDDY_CONFIG_DIR: cbDir,
    };
    expect(
      getDefaultPlatformRootDir(platform, "darwin", onlyCbEnv, homeDir),
    ).toBe(cbDir);
    expect(
      getDefaultPlatformGlobalRulePath(platform, "darwin", onlyCbEnv, homeDir),
    ).toBe(path.join(cbDir, "CODEBUDDY.md"));
    expect(
      getMcpTargetPresets(homeDir, "darwin", onlyCbEnv).find(
        (preset) => preset.id === CODEBUDDY_ID,
      )?.path,
    ).toBe(cbSidecar);

    const bothEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      WORKBUDDY_CONFIG_DIR: wbDir,
      CODEBUDDY_CONFIG_DIR: cbDir,
    };
    expect(
      getDefaultPlatformRootDir(platform, "darwin", bothEnv, homeDir),
    ).toBe(wbDir);
    expect(
      getDefaultPlatformGlobalRulePath(platform, "darwin", bothEnv, homeDir),
    ).toBe(path.join(wbDir, "CODEBUDDY.md"));
    expect(
      discoverCodebuddyMcpConfigPath(
        path.join(homeDir, ".codebuddy"),
        homeDir,
        bothEnv,
        false,
      ),
    ).toBe(wbSidecar);
    expect(
      getMcpTargetPresets(homeDir, "darwin", bothEnv).find(
        (preset) => preset.id === CODEBUDDY_ID,
      )?.path,
    ).toBe(wbSidecar);

    const inventory = await buildCliManagedAgentInventory(
      SKILL_PLATFORMS,
      {
        customAgents: [],
        builtinAgentOverrides: {},
        disabledPlatformIds: [],
        agentIdentityPreferences: {},
      },
      {
        environment: bothEnv,
        platform: "darwin",
      },
    );
    const codebuddyAgent = inventory.find((agent) => agent.id === CODEBUDDY_ID);
    expect(codebuddyAgent).toBeDefined();
    expect(codebuddyAgent?.paths.root).toBe(wbDir);
    expect(codebuddyAgent?.paths.skills).toBe(path.join(wbDir, "skills"));
    expect(codebuddyAgent?.paths.rules).toBe(path.join(wbDir, "CODEBUDDY.md"));
    expect(codebuddyAgent?.paths.mcp).toBe(wbSidecar);

    const defaultScanTargets = resolveDefaultBuiltinAgentScanTargets({
      homeDir,
      environment: bothEnv,
      targetPlatform: "darwin",
    });
    expect(
      defaultScanTargets.find((target) => target.agentId === CODEBUDDY_ID),
    ).toMatchObject({
      agentId: CODEBUDDY_ID,
      rootPath: path.resolve(wbDir),
      scopeKind: "builtin-agent",
    });

    const legacyScan = await previewLegacyPromptHubArtifacts({
      homeDir,
      environment: bothEnv,
      targetPlatform: "darwin",
    });
    expect(
      legacyScan.entries.some((entry) => entry.filePath === legacyBackup),
    ).toBe(true);
  });

  it("falls back cleanly from blank WORKBUDDY_CONFIG_DIR to CODEBUDDY_CONFIG_DIR and then default root on POSIX and win32", () => {
    const sandbox = createTempRoot();
    const homeDir = path.join(sandbox, "home");
    const cbDir = path.join(sandbox, "cb-fallback");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cbDir, { recursive: true });

    const platform = requireCodebuddyPlatform();

    const blankWbEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      WORKBUDDY_CONFIG_DIR: "   ",
      CODEBUDDY_CONFIG_DIR: cbDir,
    };
    expect(
      getDefaultPlatformRootDir(platform, "darwin", blankWbEnv, homeDir),
    ).toBe(cbDir);
    expect(
      getDefaultPlatformGlobalRulePath(platform, "darwin", blankWbEnv, homeDir),
    ).toBe(path.join(cbDir, "CODEBUDDY.md"));

    const bothBlankEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      WORKBUDDY_CONFIG_DIR: "",
      CODEBUDDY_CONFIG_DIR: "   ",
    };
    const defaultPosixRoot = path.join(homeDir, ".codebuddy");
    expect(
      getDefaultPlatformRootDir(platform, "darwin", bothBlankEnv, homeDir),
    ).toBe(defaultPosixRoot);
    expect(
      isPlatformRootConfigured(platform, defaultPosixRoot, {
        environment: bothBlankEnv,
        homeDir,
        targetPlatform: "darwin",
      }),
    ).toBe(false);

    expect(
      getDefaultPlatformRootDir(
        platform,
        "win32",
        {
          USERPROFILE: WIN32_HOME,
          WORKBUDDY_CONFIG_DIR: WIN32_WORKBUDDY_DIR,
          CODEBUDDY_CONFIG_DIR: WIN32_CODEBUDDY_DIR,
        },
        WIN32_HOME,
      ),
    ).toBe(WIN32_WORKBUDDY_DIR);

    expect(
      getDefaultPlatformRootDir(
        platform,
        "win32",
        {
          USERPROFILE: WIN32_HOME,
          WORKBUDDY_CONFIG_DIR: "  ",
          CODEBUDDY_CONFIG_DIR: WIN32_CODEBUDDY_DIR,
        },
        WIN32_HOME,
      ),
    ).toBe(WIN32_CODEBUDDY_DIR);

    expect(
      getDefaultPlatformRootDir(
        platform,
        "win32",
        {
          USERPROFILE: WIN32_HOME,
        },
        WIN32_HOME,
      ),
    ).toBe(path.win32.join(WIN32_HOME, ".codebuddy"));
  });

  it("skips unsafe relative, control-character, and symlink WORKBUDDY_CONFIG_DIR values without escaping", () => {
    const sandbox = createTempRoot();
    const homeDir = path.join(sandbox, "home");
    const cbDir = path.join(sandbox, "safe-cb");
    const externalTarget = path.join(sandbox, "external-target");
    const symlinkWbDir = path.join(sandbox, "wb-symlink");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cbDir, { recursive: true });
    fs.mkdirSync(externalTarget, { recursive: true });

    const externalSidecar = path.join(externalTarget, ".codebuddy.json");
    fs.writeFileSync(externalSidecar, '{"mcpServers":{}}\n', "utf8");

    const platform = requireCodebuddyPlatform();
    const defaultRoot = path.join(homeDir, ".codebuddy");
    const unsafeValues: string[] = [
      "relative/workbuddy",
      `${cbDir}\0injected`,
      `${cbDir}\ninjected`,
      `\t${cbDir}`,
    ];

    if (process.platform !== "win32") {
      fs.symlinkSync(externalTarget, symlinkWbDir, "dir");
      unsafeValues.push(symlinkWbDir);
    }

    for (const unsafeValue of unsafeValues) {
      const envWithFallback: NodeJS.ProcessEnv = {
        HOME: homeDir,
        WORKBUDDY_CONFIG_DIR: unsafeValue,
        CODEBUDDY_CONFIG_DIR: cbDir,
      };
      expect(
        getDefaultPlatformRootDir(platform, "darwin", envWithFallback, homeDir),
      ).toBe(cbDir);
      expect(
        resolvePlatformEnvironmentRootDir(
          platform,
          "darwin",
          envWithFallback,
          homeDir,
        ),
      ).toBe(cbDir);

      const envWithoutFallback: NodeJS.ProcessEnv = {
        HOME: homeDir,
        WORKBUDDY_CONFIG_DIR: unsafeValue,
      };
      expect(
        getDefaultPlatformRootDir(
          platform,
          "darwin",
          envWithoutFallback,
          homeDir,
        ),
      ).toBe(defaultRoot);
      expect(
        isPlatformRootConfigured(platform, defaultRoot, {
          environment: envWithoutFallback,
          homeDir,
          targetPlatform: "darwin",
        }),
      ).toBe(false);
      expect(
        discoverCodebuddyMcpConfigPath(
          defaultRoot,
          homeDir,
          envWithoutFallback,
          false,
        ),
      ).toBe(path.join(defaultRoot, ".mcp.json"));
    }
  });

  it("attributes WorkBuddy and CodeBuddy legacy backups accurately in shared WORKBUDDY_CONFIG_DIR and skips ambiguous files", async () => {
    const scenarios: Array<{
      name: string;
      includeCodebuddyEnv: boolean;
    }> = [
      {
        name: "only-workbuddy-env",
        includeCodebuddyEnv: false,
      },
      {
        name: "both-env-coexist",
        includeCodebuddyEnv: true,
      },
    ];

    for (const scenario of scenarios) {
      const sandbox = createTempRoot();
      const homeDir = path.join(sandbox, "home");
      const wbDir = path.join(sandbox, "wb-shared");
      const cbDir = path.join(sandbox, "cb-secondary");
      const backupRoot = path.join(sandbox, "backups");
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(path.join(wbDir, "app"), { recursive: true });
      fs.mkdirSync(cbDir, { recursive: true });

      const wbAppBackup = path.join(
        wbDir,
        "app",
        "app-config.json.prompthub-config-backup-1700000000",
      );
      const wbModelsBackup = path.join(
        wbDir,
        "models.json.prompthub-config-backup-1700000001",
      );
      const wbMcpBackup = path.join(
        wbDir,
        "mcp.json.prompthub-mcp-backup-1700000002",
      );
      const cbRuleBackup = path.join(
        wbDir,
        "CODEBUDDY.md.prompthub-backup-1700000003",
      );
      const cbDotMcpBackup = path.join(
        wbDir,
        ".mcp.json.prompthub-mcp-backup-1700000004",
      );
      const cbSettingsBackup = path.join(
        wbDir,
        "settings.json.prompthub-backup-1700000005",
      );
      const cbSidecarBackup = path.join(
        wbDir,
        ".codebuddy.json.prompthub-mcp-backup-1700000006",
      );
      const ambiguousBackup = path.join(
        wbDir,
        "unowned-custom.json.prompthub-backup-1700000007",
      );

      fs.writeFileSync(
        wbAppBackup,
        `{"scenario":"${scenario.name}","personalization":{"customPrompt":"wb"}}\n`,
        "utf8",
      );
      fs.writeFileSync(wbModelsBackup, '{"models":["wb-v1"]}\n', "utf8");
      fs.writeFileSync(wbMcpBackup, '{"mcpServers":{"wb":{}}}\n', "utf8");
      fs.writeFileSync(cbRuleBackup, "# codebuddy rule\n", "utf8");
      fs.writeFileSync(cbDotMcpBackup, '{"mcpServers":{"cb-dot":{}}}\n', "utf8");
      fs.writeFileSync(cbSettingsBackup, '{"theme":"dark"}\n', "utf8");
      fs.writeFileSync(
        cbSidecarBackup,
        '{"mcpServers":{"cb-sidecar":{}}}\n',
        "utf8",
      );
      fs.writeFileSync(ambiguousBackup, '{"unknown":true}\n', "utf8");

      const environment: NodeJS.ProcessEnv = {
        HOME: homeDir,
        WORKBUDDY_CONFIG_DIR: wbDir,
      };
      if (scenario.includeCodebuddyEnv) {
        environment.CODEBUDDY_CONFIG_DIR = cbDir;
      }

      const preview = await previewLegacyPromptHubArtifacts({
        homeDir,
        environment,
        targetPlatform: "darwin",
      });

      const byPath = new Map(
        preview.entries.map((entry) => [entry.filePath, entry]),
      );

      expect(byPath.get(wbAppBackup)).toMatchObject({
        agentId: WORKBUDDY_ID,
        actionable: true,
        recommendedAction: "migrate",
        derivedSourcePath: path.join(wbDir, "app", "app-config.json"),
      });
      expect(byPath.get(wbModelsBackup)).toMatchObject({
        agentId: WORKBUDDY_ID,
        actionable: true,
        recommendedAction: "migrate",
        derivedSourcePath: path.join(wbDir, "models.json"),
      });
      expect(byPath.get(wbMcpBackup)).toMatchObject({
        agentId: WORKBUDDY_ID,
        actionable: true,
        recommendedAction: "migrate",
        derivedSourcePath: path.join(wbDir, "mcp.json"),
      });

      expect(byPath.get(cbRuleBackup)).toMatchObject({
        agentId: CODEBUDDY_ID,
        actionable: true,
        recommendedAction: "migrate",
      });
      expect(byPath.get(cbDotMcpBackup)).toMatchObject({
        agentId: CODEBUDDY_ID,
        actionable: true,
        recommendedAction: "migrate",
      });
      expect(byPath.get(cbSettingsBackup)).toMatchObject({
        agentId: CODEBUDDY_ID,
        actionable: true,
        recommendedAction: "migrate",
      });
      expect(byPath.get(cbSidecarBackup)).toMatchObject({
        agentId: CODEBUDDY_ID,
        actionable: true,
        recommendedAction: "migrate",
      });

      expect(byPath.get(ambiguousBackup)).toMatchObject({
        actionable: false,
        recommendedAction: "skip",
      });

      const executed = await executeLegacyPromptHubArtifactPlan({
        preview,
        backupRoot,
        allowedScanRoots: [wbDir],
      });
      expect(executed.migratedCount).toBe(7);
      expect(executed.failedCount).toBe(0);
      expect(executed.rejectedCount).toBe(0);
      expect(fs.existsSync(ambiguousBackup)).toBe(true);

      const wbBackups = await listManagedAgentConfigBackups({
        backupRoot,
        agentId: WORKBUDDY_ID,
      });
      expect(wbBackups.entries.map((entry) => entry.sourcePath).sort()).toEqual(
        [
          path.join(wbDir, "app", "app-config.json"),
          path.join(wbDir, "mcp.json"),
          path.join(wbDir, "models.json"),
        ].sort(),
      );

      const cbBackups = await listManagedAgentConfigBackups({
        backupRoot,
        agentId: CODEBUDDY_ID,
      });
      expect(cbBackups.entries.map((entry) => entry.sourcePath).sort()).toEqual(
        [
          path.join(wbDir, ".codebuddy.json"),
          path.join(wbDir, ".mcp.json"),
          path.join(wbDir, "CODEBUDDY.md"),
          path.join(wbDir, "settings.json"),
        ].sort(),
      );
    }
  });

  it("scans default ~/.codebuddy.json sibling backups non-recursively without scanning HOME subdirectories", async () => {
    const sandbox = createTempRoot();
    const homeDir = path.join(sandbox, "home");
    const defaultRoot = path.join(homeDir, ".codebuddy");
    const nestedHomeDir = path.join(homeDir, "unrelated-docs");
    fs.mkdirSync(defaultRoot, { recursive: true });
    fs.mkdirSync(nestedHomeDir, { recursive: true });

    const sidecarBackup = path.join(
      homeDir,
      ".codebuddy.json.prompthub-mcp-backup-1700000000",
    );
    const rootMcpBackup = path.join(
      defaultRoot,
      ".mcp.json.prompthub-mcp-backup-1700000001",
    );
    const unrelatedHomeBackup = path.join(
      homeDir,
      "other-file.json.prompthub-backup-1700000002",
    );
    const nestedHomeBackup = path.join(
      nestedHomeDir,
      "nested.json.prompthub-backup-1700000003",
    );
    fs.writeFileSync(sidecarBackup, '{"mcpServers":{"sidecar":{}}}\n', "utf8");
    fs.writeFileSync(rootMcpBackup, '{"mcpServers":{"root":{}}}\n', "utf8");
    fs.writeFileSync(unrelatedHomeBackup, '{"ignore":true}\n', "utf8");
    fs.writeFileSync(nestedHomeBackup, '{"ignore":true}\n', "utf8");

    expect(
      resolveCodebuddyMcpCandidatePaths(
        defaultRoot,
        homeDir,
        { HOME: homeDir },
        false,
        "darwin",
      ),
    ).toEqual([
      path.join(defaultRoot, ".mcp.json"),
      path.join(defaultRoot, "mcp.json"),
      path.join(homeDir, ".codebuddy.json"),
    ]);

    const defaultEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
    };
    const targets = resolveDefaultBuiltinAgentScanTargets({
      homeDir,
      environment: defaultEnv,
      targetPlatform: "darwin",
    });
    expect(
      targets.find(
        (target) =>
          target.agentId === CODEBUDDY_ID &&
          target.siblingFilePrefix === ".codebuddy.json.prompthub-",
      ),
    ).toMatchObject({
      agentId: CODEBUDDY_ID,
      rootPath: path.resolve(homeDir),
      scopeKind: "builtin-agent",
      siblingFilePrefix: ".codebuddy.json.prompthub-",
    });

    const preview = await previewLegacyPromptHubArtifacts({
      homeDir,
      environment: defaultEnv,
      targetPlatform: "darwin",
    });
    const foundPaths = preview.entries.map((entry) => entry.filePath);
    expect(foundPaths).toContain(sidecarBackup);
    expect(foundPaths).toContain(rootMcpBackup);
    expect(foundPaths).not.toContain(unrelatedHomeBackup);
    expect(foundPaths).not.toContain(nestedHomeBackup);
    expect(
      preview.entries.find((entry) => entry.filePath === sidecarBackup),
    ).toMatchObject({
      agentId: CODEBUDDY_ID,
      actionable: true,
      derivedSourcePath: path.join(homeDir, ".codebuddy.json"),
    });

    // Env-configured root must keep .codebuddy.json inside envDir and not add a HOME sibling target.
    const envDir = path.join(sandbox, "env-cb");
    fs.mkdirSync(envDir, { recursive: true });
    const envTargets = resolveDefaultBuiltinAgentScanTargets({
      homeDir,
      environment: {
        HOME: homeDir,
        CODEBUDDY_CONFIG_DIR: envDir,
      },
      targetPlatform: "darwin",
    });
    expect(
      envTargets.some(
        (target) =>
          target.agentId === CODEBUDDY_ID &&
          target.siblingFilePrefix === ".codebuddy.json.prompthub-",
      ),
    ).toBe(false);
  });
});
