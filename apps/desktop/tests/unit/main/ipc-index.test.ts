/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AgentSettingsRepository,
  createManagedAgentConfigBackup,
  ERR_LEGACY_ARTIFACT_PATH_INVALID,
} from "@prompthub/core";
import { closeDatabase, type Database } from "@prompthub/db";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import type {
  AgentConfigBackupListResponse,
  AgentLegacyArtifactPreviewResponse,
} from "@prompthub/shared/types";
import { app, ipcMain } from "electron";
import { initializeAgentSettingsFixture } from "../../helpers/agent-settings";
import { resetRuntimePaths } from "../../../src/main/runtime-paths";
import { clearDesktopLegacyArtifactPreviewCache } from "../../../src/main/services/agent-legacy-artifact-service";
import { invalidateCustomPathsCache } from "../../../src/main/services/skill-installer-utils";

type RegisteredIpcHandler = (
  _event: unknown,
  ...args: unknown[]
) => Promise<unknown>;

const STALE_TEMP_OFFSET_MS = 20 * 60 * 1000;
const ipcMocks = vi.hoisted(() => {
  const registered = new Set<string>();
  const handlers = new Map<string, RegisteredIpcHandler>();
  return {
    registered,
    handlers,
    handle: vi.fn((channel: string, listener: RegisteredIpcHandler) => {
      if (registered.has(channel)) {
        throw new Error(
          `Attempted to register a second handler for '${channel}'`,
        );
      }
      registered.add(channel);
      handlers.set(channel, listener);
    }),
    removeHandler: vi.fn((channel: string) => {
      registered.delete(channel);
      handlers.delete(channel);
    }),
  };
});

const registerPromptIPCMock = vi.fn();
const registerFolderIPCMock = vi.fn();
const registerSettingsIPCMock = vi.fn();
const registerImageIPCMock = vi.fn();
const registerRulesIPCMock = vi.fn();
const registerSkillIPCMock = vi.fn();
const registerAIIPCMock = vi.fn();
const registerSecurityIPCMock = vi.fn();
const registerBackupIPCMock = vi.fn();
const registerMcpIPCMock = vi.fn();
const registerPluginIPCMock = vi.fn();

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => "/tmp/prompthub-ipc-test"),
    getVersion: vi.fn(() => "0.5.9-test"),
    once: vi.fn(),
  },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn(() => Buffer.from("encrypted")),
    decryptString: vi.fn(() => "token"),
  },
  ipcMain: {
    removeHandler: ipcMocks.removeHandler,
    handle: ipcMocks.handle,
  },
}));

vi.mock("../../../src/main/ipc/prompt.ipc", () => ({
  registerPromptIPC: registerPromptIPCMock,
}));
vi.mock("../../../src/main/ipc/folder.ipc", () => ({
  registerFolderIPC: registerFolderIPCMock,
}));
vi.mock("../../../src/main/ipc/settings.ipc", () => ({
  registerSettingsIPC: registerSettingsIPCMock,
}));
vi.mock("../../../src/main/ipc/image.ipc", () => ({
  registerImageIPC: registerImageIPCMock,
}));
vi.mock("../../../src/main/ipc/rules.ipc", () => ({
  registerRulesIPC: registerRulesIPCMock,
}));
vi.mock("../../../src/main/ipc/skill.ipc", () => ({
  registerSkillIPC: registerSkillIPCMock,
}));
vi.mock("../../../src/main/ipc/ai.ipc", () => ({
  registerAIIPC: registerAIIPCMock,
}));
vi.mock("../../../src/main/ipc/security.ipc", () => ({
  registerSecurityIPC: registerSecurityIPCMock,
}));
vi.mock("../../../src/main/ipc/backup.ipc", () => ({
  registerBackupIPC: registerBackupIPCMock,
}));
vi.mock("../../../src/main/ipc/mcp.ipc", () => ({
  registerMcpIPC: registerMcpIPCMock,
}));
vi.mock("../../../src/main/ipc/plugin.ipc", () => ({
  registerPluginIPC: registerPluginIPCMock,
}));

describe("ipc index registration order", () => {
  let root: string;
  let database: Database.Database;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-ipc-index-"));
    database = initializeAgentSettingsFixture(root);
    vi.clearAllMocks();
    ipcMocks.registered.clear();
    ipcMocks.handlers.clear();
    registerPromptIPCMock.mockReset();
    registerSkillIPCMock.mockReset();
  });

  afterEach(() => {
    clearDesktopLegacyArtifactPreviewCache();
    closeDatabase();
    resetRuntimePaths();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("registers rules handlers before skill handlers", async () => {
    const { registerAllIPC } = await import("../../../src/main/ipc/index");

    registerAllIPC(database, vi.fn());

    const rulesOrder = registerRulesIPCMock.mock.invocationCallOrder[0];
    const skillOrder = registerSkillIPCMock.mock.invocationCallOrder[0];

    expect(rulesOrder).toBeLessThan(skillOrder);
  });

  it("rebinds handlers registered by both direct and nested domain modules", async () => {
    registerPromptIPCMock.mockImplementation(() => {
      ipcMain.handle(IPC_CHANNELS.PROMPT_GET_ALL_META, vi.fn());
      ipcMain.handle(IPC_CHANNELS.PROMPT_SEARCH_IDS, vi.fn());
    });
    registerSkillIPCMock.mockImplementation(() => {
      ipcMain.handle(IPC_CHANNELS.SKILL_SCAN_PLATFORM_SKILLS, vi.fn());
    });
    const { registerAllIPC } = await import("../../../src/main/ipc/index");

    registerAllIPC(database, vi.fn());
    expect(() => registerAllIPC(database, vi.fn())).not.toThrow();

    expect(ipcMocks.removeHandler).toHaveBeenCalledWith(
      IPC_CHANNELS.PROMPT_GET_ALL_META,
    );
    expect(ipcMocks.removeHandler).toHaveBeenCalledWith(
      IPC_CHANNELS.PROMPT_SEARCH_IDS,
    );
    expect(ipcMocks.removeHandler).toHaveBeenCalledWith(
      IPC_CHANNELS.SKILL_SCAN_PLATFORM_SKILLS,
    );
    for (const channel of [
      IPC_CHANNELS.PROMPT_GET_ALL_META,
      IPC_CHANNELS.PROMPT_SEARCH_IDS,
      IPC_CHANNELS.SKILL_SCAN_PLATFORM_SKILLS,
    ]) {
      expect(
        ipcMocks.handle.mock.calls.filter(
          ([registered]) => registered === channel,
        ),
      ).toHaveLength(2);
    }
  });

  it("includes PROMPT_SEARCH_IDS in REBINDABLE_DB_CHANNELS for backup database rebinds", async () => {
    const { REBINDABLE_DB_CHANNELS } = await import(
      "../../../src/main/ipc/index"
    );

    expect(REBINDABLE_DB_CHANNELS).toContain(IPC_CHANNELS.PROMPT_SEARCH_IDS);
  });

  it("removes handlers captured by a failed partial registration", async () => {
    registerPromptIPCMock.mockImplementationOnce(() => {
      ipcMain.handle(IPC_CHANNELS.PROMPT_GET_ALL_META, vi.fn());
      throw new Error("registration failed");
    });
    const { registerAllIPC } = await import("../../../src/main/ipc/index");

    expect(() => registerAllIPC(database, vi.fn())).toThrow(
      "registration failed",
    );
    expect(ipcMocks.registered.has(IPC_CHANNELS.PROMPT_GET_ALL_META)).toBe(
      false,
    );

    registerPromptIPCMock.mockImplementation(() => {
      ipcMain.handle(IPC_CHANNELS.PROMPT_GET_ALL_META, vi.fn());
    });
    expect(() => registerAllIPC(database, vi.fn())).not.toThrow();
  });

  it("preserves the renderer migration callback across backup database rebinds", async () => {
    let rebind: ((database: Database.Database) => void) | undefined;
    registerBackupIPCMock.mockImplementationOnce(
      (
        _setDbRef: unknown,
        onDatabaseRebind: (database: Database.Database) => void,
      ) => {
        rebind = onDatabaseRebind;
      },
    );
    const migrationCallback = vi.fn();
    const readCallback = vi.fn();
    const { registerAllIPC } = await import("../../../src/main/ipc/index");

    registerAllIPC(database, vi.fn(), vi.fn(), migrationCallback, readCallback);
    expect(registerSettingsIPCMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        onRendererPersistenceMigration: migrationCallback,
        onRendererPersistenceRead: readCallback,
      }),
    );
    expect(rebind).toBeDefined();

    rebind?.(database);
    expect(registerSettingsIPCMock).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        onRendererPersistenceMigration: migrationCallback,
        onRendererPersistenceRead: readCallback,
      }),
    );
  });

  it("wires agent config backup IPC with os.homedir() instead of app.getPath('home') for consistent custom HOME boundaries", async () => {
    const customHomeParent = path.join(root, "sandbox-homes");
    const customHome = path.join(customHomeParent, "custom-home");
    const electronFixedHome = path.join(root, "electron-fixed-home");
    const isolatedUserData = path.join(root, "isolated-user-data");
    const customCodexRoot = path.join(customHome, ".codex");
    const customCodexConfig = path.join(customCodexRoot, "config.toml");
    const fixedHomeCodexConfig = path.join(
      electronFixedHome,
      ".codex",
      "config.toml",
    );
    const customLegacyBackup = path.join(
      customCodexRoot,
      "config.toml.prompthub-mcp-backup-1700000001",
    );
    const projectTempArtifact = path.join(
      electronFixedHome,
      "demo.prompthub-tmp-1-a",
    );

    fs.mkdirSync(customCodexRoot, { recursive: true });
    fs.mkdirSync(electronFixedHome, { recursive: true });
    fs.mkdirSync(isolatedUserData, { recursive: true });
    fs.writeFileSync(customLegacyBackup, 'model = "legacy"\n', "utf8");
    fs.writeFileSync(projectTempArtifact, "stale-temp", "utf8");
    const staleDate = new Date(Date.now() - STALE_TEMP_OFFSET_MS);
    fs.utimesSync(customLegacyBackup, staleDate, staleDate);
    fs.utimesSync(projectTempArtifact, staleDate, staleDate);

    const backupRoot = path.join(isolatedUserData, "agent-config-backups");
    const customHomeBackup = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: customCodexConfig,
      content: 'model = "custom-home"\n',
      mode: "plain",
    });
    const fixedHomeBackup = await createManagedAgentConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: fixedHomeCodexConfig,
      content: 'model = "fixed-home"\n',
      mode: "plain",
    });

    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.HOME = customHome;
    process.env.USERPROFILE = customHome;
    delete process.env.CODEX_HOME;

    // 仅移除 codex 的测试目录覆写，使其走 os.homedir() 默认解析，同时其余平台继续隔离在临时目录内。
    const isolatedOverridesWithoutCodex: Record<string, { rootPath: string }> =
      {};
    for (const platform of SKILL_PLATFORMS) {
      if (platform.id !== "codex") {
        isolatedOverridesWithoutCodex[platform.id] = {
          rootPath: path.join(root, "agent-homes", platform.id),
        };
      }
    }
    new AgentSettingsRepository(database).patch({
      builtinAgentOverrides: isolatedOverridesWithoutCodex,
    });
    invalidateCustomPathsCache();

    const getPathMock = vi.mocked(app.getPath);
    getPathMock.mockImplementation((name: string) => {
      if (name === "userData") {
        return isolatedUserData;
      }
      if (name === "home") {
        return electronFixedHome;
      }
      return path.join(root, name);
    });

    try {
      const { registerAllIPC } = await import("../../../src/main/ipc/index");
      registerAllIPC(database, vi.fn());

      const previewHandler = ipcMocks.handlers.get(
        IPC_CHANNELS.AGENT_LEGACY_ARTIFACTS_PREVIEW,
      );
      const listBackupsHandler = ipcMocks.handlers.get(
        IPC_CHANNELS.AGENT_CONFIG_BACKUPS_LIST,
      );
      expect(previewHandler).toBeDefined();
      expect(listBackupsHandler).toBeDefined();

      // Custom HOME from os.homedir() and its ancestor must be blocked as recursive projectDirs.
      await expect(
        previewHandler!({}, { projectDirs: [customHome] }),
      ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);
      await expect(
        previewHandler!({}, { projectDirs: [customHomeParent] }),
      ).rejects.toThrow(ERR_LEGACY_ARTIFACT_PATH_INVALID);

      // A regular directory equal to app.getPath("home") is not os.homedir() and scans alongside builtin dirs under customHome.
      const preview = (await previewHandler!(
        {},
        { projectDirs: [electronFixedHome] },
      )) as AgentLegacyArtifactPreviewResponse;
      const scannedPaths = preview.entries.map((entry) => entry.filePath);
      expect(scannedPaths).toContain(customLegacyBackup);
      expect(scannedPaths).toContain(projectTempArtifact);

      // Builtin restore allowlist derives from os.homedir() so customHome backup is restorable while electronFixedHome backup is not.
      const listed = (await listBackupsHandler!(
        {},
        { agentId: "codex" },
      )) as AgentConfigBackupListResponse;
      const customEntry = listed.entries.find(
        (entry) => entry.backupId === customHomeBackup?.backupId,
      );
      const fixedEntry = listed.entries.find(
        (entry) => entry.backupId === fixedHomeBackup?.backupId,
      );
      expect(customEntry?.restorable).toBe(true);
      expect(fixedEntry?.restorable).toBe(false);
    } finally {
      getPathMock.mockImplementation(() => "/tmp/prompthub-ipc-test");
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      if (previousUserProfile === undefined) {
        delete process.env.USERPROFILE;
      } else {
        process.env.USERPROFILE = previousUserProfile;
      }
      if (previousCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = previousCodexHome;
      }
    }
  });
});
