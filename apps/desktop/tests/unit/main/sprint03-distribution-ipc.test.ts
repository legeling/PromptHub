/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, initDatabase } from "@prompthub/db";
import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import { MCP_REDACTED_VALUE } from "@prompthub/shared/utils/mcp-config";

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  resolveMcpAddress: vi.fn(),
  resolveSkillSameNameConflict: vi.fn(),
  cleanupSkillDangling: vi.fn(),
  getSupportedPlatforms: vi.fn(),
  installSkillMdForSkill: vi.fn(),
  getPlatformSkillsDir: vi.fn(),
  getPlatformRootDir: vi.fn(),
  getBackupsDir: vi.fn(() => "/tmp/prompthub-test-backups"),
  ensureLocalRepoPathBySkillId: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: { handle: mocks.handle },
}));

vi.mock("@prompthub/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@prompthub/core")>();
  return {
    ...actual,
    resolveMcpAddress: mocks.resolveMcpAddress,
    resolveSkillSameNameConflict: mocks.resolveSkillSameNameConflict,
    cleanupSkillDangling: mocks.cleanupSkillDangling,
  };
});

vi.mock("../../../src/main/services/skill-installer", () => ({
  SkillInstaller: {
    getSupportedPlatforms: mocks.getSupportedPlatforms,
    installSkillMdForSkill: mocks.installSkillMdForSkill,
  },
}));

vi.mock("../../../src/main/services/skill-installer-utils", () => ({
  getBuiltinAgentOverride: vi.fn(() => undefined),
  getPlatformRootDir: mocks.getPlatformRootDir,
  getPlatformSkillsDir: mocks.getPlatformSkillsDir,
}));

vi.mock("../../../src/main/runtime-paths", () => ({
  getBackupsDir: mocks.getBackupsDir,
}));

vi.mock("../../../src/main/ipc/skill/shared", () => ({
  ensureLocalRepoPathBySkillId: mocks.ensureLocalRepoPathBySkillId,
}));

type IpcHandler = (...args: unknown[]) => Promise<unknown>;

function collectHandlers(): Record<string, IpcHandler> {
  return Object.fromEntries(
    mocks.handle.mock.calls.map(([channel, handler]) => [channel, handler]),
  ) as Record<string, IpcHandler>;
}

describe("Distribution IPC channels (MCP & Skill)", () => {
  beforeEach(() => {
    vi.resetModules();
    Object.values(mocks).forEach((mock) => mock.mockReset());
    mocks.getBackupsDir.mockReturnValue("/tmp/prompthub-test-backups");
  });

  it("注册 MCP 贴址解析、安装（凭据脱敏）、真实握手与全局暂停 IPC 通道", async () => {
    const { registerMcpIPC } = await import("../../../src/main/ipc/mcp.ipc");
    const serviceStub = {
      installResolved: vi.fn().mockResolvedValue({
        server: {
          id: "srv-1",
          name: "github-mcp",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: { GITHUB_TOKEN: "ghp_plaintext_secret_value" },
          enabled: true,
          source: { type: "market" },
          createdAt: 1,
          updatedAt: 1,
        },
      }),
      probeHandshake: vi.fn().mockResolvedValue({
        serverId: "srv-1",
        serverName: "github-mcp",
        status: "healthy",
        tools: [{ name: "list_issues" }],
        toolCount: 1,
        durationMs: 24,
        checkedAt: "2026-01-01T00:00:00.000Z",
        requiresOAuth: false,
      }),
      setServerPaused: vi.fn().mockReturnValue({
        server: {
          id: "srv-1",
          name: "github-mcp",
          transport: "stdio",
          command: "npx",
          env: { GITHUB_TOKEN: "ghp_plaintext_secret_value" },
          enabled: true,
          paused: true,
          source: { type: "market" },
          createdAt: 1,
          updatedAt: 2,
        },
        paused: true,
        retainedBindingCount: 1,
        affectedTargets: [
          {
            bindingId: "b1",
            target: "claude-code",
            path: "/tmp/claude.json",
            action: "withdrawn",
          },
        ],
      }),
      readForTransport: vi.fn().mockReturnValue({
        kind: "prompthub-mcp-library",
        version: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        servers: [],
        bindings: [
          {
            id: "zed:global:/tmp/zed/settings.json",
            serverIds: ["srv-1"],
            target: "zed",
            scope: "global",
            path: "/tmp/zed/settings.json",
            enabled: true,
            createdAt: 1,
            updatedAt: 2,
            pausedTargetExtras: {
              "srv-1": { oauth: { client_secret: "IPC_LEAK_SENTINEL_123" } },
            },
            entryDigests: {
              "srv-1": {
                algorithm: "mcp-target-entry-sha256-v1",
                digest: "a".repeat(64),
                serverName: "github-mcp",
                recordedAt: 2,
                pausedExtraFields: {
                  oauth: { client_secret: "IPC_LEAK_SENTINEL_456" },
                },
              },
            },
          },
        ],
      }),
    };
    mocks.resolveMcpAddress.mockResolvedValue({
      sourceKind: "npm",
      sourceUrl: "https://www.npmjs.com/package/@modelcontextprotocol/server-github",
      normalizedPackage: "@modelcontextprotocol/server-github",
      draft: {
        name: "modelcontextprotocol-server-github",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
      },
      envVariables: [],
      safetySummary: {
        commandSummary: "npx -y @modelcontextprotocol/server-github",
        externalDomains: [],
        warnings: [],
      },
    });

    registerMcpIPC(serviceStub as never);
    const handlers = collectHandlers();

    const resolved = await handlers[IPC_CHANNELS.MCP_RESOLVE_ADDRESS](
      null,
      "npm:@modelcontextprotocol/server-github",
    );
    expect(resolved).toMatchObject({ sourceKind: "npm" });

    const installed = (await handlers[IPC_CHANNELS.MCP_INSTALL_RESOLVED](null, {
      draft: { name: "github-mcp", transport: "stdio", command: "npx" },
    })) as { server: { env?: Record<string, string> } };
    expect(installed.server.env?.GITHUB_TOKEN).toBe(MCP_REDACTED_VALUE);

    const probed = await handlers[IPC_CHANNELS.MCP_PROBE_HANDSHAKE](
      null,
      "srv-1",
    );
    expect(probed).toMatchObject({ status: "healthy", toolCount: 1 });

    const paused = (await handlers[IPC_CHANNELS.MCP_SET_PAUSED](
      null,
      "srv-1",
      true,
    )) as { paused: boolean; server: { env?: Record<string, string> } };
    expect(paused.paused).toBe(true);
    expect(paused.server.env?.GITHUB_TOKEN).toBe(MCP_REDACTED_VALUE);

    const libraryPayload = await handlers[IPC_CHANNELS.MCP_LIBRARY_GET](null);
    const serializedLibrary = JSON.stringify(libraryPayload);
    expect(serializedLibrary).not.toContain("IPC_LEAK_SENTINEL_123");
    expect(serializedLibrary).not.toContain("IPC_LEAK_SENTINEL_456");
    expect(serializedLibrary).not.toContain("pausedTargetExtras");
    expect(serializedLibrary).not.toContain("pausedExtraFields");

    await expect(
      handlers[IPC_CHANNELS.MCP_RESOLVE_ADDRESS](null, "   "),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", "yes"),
    ).rejects.toThrow();

    // 透传经去重/裁剪后的 forceBindingIds 并严格拦截非法 options
    await handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, {
      forceBindingIds: [" b1 ", "b2", "b1"],
    });
    expect(serviceStub.setServerPaused).toHaveBeenLastCalledWith("srv-1", true, {
      forceBindingIds: ["b1", "b2"],
    });

    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, "bad"),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, []),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, new Date()),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, new Map()),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, {
        forceBindingIds: "b1",
      }),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, {
        forceBindingIds: ["   "],
      }),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, {
        forceBindingIds: ["bad\nid"],
      }),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, {
        forceBindingIds: ["b1\n"],
      }),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, {
        forceBindingIds: ["b1\r\n"],
      }),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.MCP_SET_PAUSED](null, "srv-1", true, {
        forceBindingIds: Array.from({ length: 201 }, (_, idx) => `b-${idx}`),
      }),
    ).rejects.toThrow();
  });

  it("注册 Skill 同名冲突裁决与断链清理 IPC 通道并校验参数", async () => {
    const { registerSkillPlatformHandlers } = await import(
      "../../../src/main/ipc/skill/platform-handlers"
    );
    const platform = {
      id: "claude",
      name: "Claude Code",
      skillsPath: "~/.claude/skills",
      globalConfigPath: "~/.claude",
      description: "Claude",
    };
    mocks.getSupportedPlatforms.mockReturnValue([platform]);
    mocks.getPlatformSkillsDir.mockReturnValue("/tmp/claude/skills");
    mocks.resolveSkillSameNameConflict.mockResolvedValue({
      skillId: "skill-1",
      platformId: "claude",
      decision: "use_library",
      backupPath: "/tmp/prompthub-test-backups/skill-conflicts/claude/demo",
      installedPath: "/tmp/claude/skills/demo",
    });
    mocks.cleanupSkillDangling.mockResolvedValue({
      skillId: "skill-1",
      cleanedPlatformIds: ["claude"],
      removedPaths: ["/tmp/claude/skills/demo"],
      clearedOrphanedSource: true,
      remainingDanglingTargets: [],
    });

    const dbStub = {
      getById: vi.fn().mockReturnValue({
        id: "skill-1",
        name: "demo",
        content: "# Demo\n",
        local_repo_path: "/tmp/missing-demo",
      }),
      update: vi.fn(),
    };

    registerSkillPlatformHandlers({ db: dbStub as never } as never);
    const handlers = collectHandlers();

    const conflictResult = await handlers[
      IPC_CHANNELS.SKILL_RESOLVE_SAME_NAME_CONFLICT
    ](null, {
      skillId: "skill-1",
      platformId: "claude",
      decision: "use_library",
    });
    expect(conflictResult).toMatchObject({
      decision: "use_library",
      skillId: "skill-1",
    });

    const cleanupResult = await handlers[IPC_CHANNELS.SKILL_CLEANUP_DANGLING](
      null,
      { skillId: "skill-1" },
    );
    expect(cleanupResult).toMatchObject({
      skillId: "skill-1",
      cleanedPlatformIds: ["claude"],
      clearedOrphanedSource: true,
    });

    await expect(
      handlers[IPC_CHANNELS.SKILL_RESOLVE_SAME_NAME_CONFLICT](null, {
        skillId: "skill-1",
        platformId: "claude",
        decision: "invalid",
      }),
    ).rejects.toThrow();
    await expect(
      handlers[IPC_CHANNELS.SKILL_CLEANUP_DANGLING](null, { skillId: "" }),
    ).rejects.toThrow();

    // P1-4: skillsSupported === false 平台（如 zed）在同名冲突裁决入口直接拒写且绝不解析根目录
    const zedPlatform = {
      id: "zed",
      name: "Zed",
      icon: "Terminal",
      rootDir: {
        darwin: "~/.config/zed",
        win32: "%APPDATA%\\Zed",
        linux: "~/.config/zed",
      },
      skillsRelativePath: "",
      skillsSupported: false,
    };
    mocks.getSupportedPlatforms.mockReturnValue([platform, zedPlatform]);
    mocks.getPlatformSkillsDir.mockClear();
    mocks.resolveSkillSameNameConflict.mockClear();
    await expect(
      handlers[IPC_CHANNELS.SKILL_RESOLVE_SAME_NAME_CONFLICT](null, {
        skillId: "skill-1",
        platformId: "zed",
        decision: "use_library",
      }),
    ).rejects.toThrow(/does not support local Skills/i);
    expect(mocks.getPlatformSkillsDir).not.toHaveBeenCalled();
    expect(mocks.resolveSkillSameNameConflict).not.toHaveBeenCalled();

    mocks.cleanupSkillDangling.mockClear();
    await handlers[IPC_CHANNELS.SKILL_CLEANUP_DANGLING](null, {
      skillId: "skill-1",
    });
    const cleanupArg = mocks.cleanupSkillDangling.mock.calls[0]?.[0] as {
      platforms: Array<{ id: string }>;
    };
    expect(cleanupArg.platforms.map((entry) => entry.id)).toEqual(["claude"]);
  });

  it("MCP_APPLY 回执彻底脱敏旁项模型表 [model.custom].api_key，同时保留磁盘原配置", async () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "ipc-mcp-apply-"));
    const dataDir = path.join(sandbox, "data");
    const grokAppRoot = path.join(sandbox, "grok-app");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(grokAppRoot, { recursive: true });

    try {
      const {
        configureRuntimePaths,
        CoreMcpLibraryService,
        getDatabasePath,
        resetRuntimePaths,
      } = await import("@prompthub/core");
      configureRuntimePaths({ userDataPath: dataDir });
      const dbPath = getDatabasePath();
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      const keys = new Map<string, Buffer>();
      const database = initDatabase(dbPath);
      const realService = new CoreMcpLibraryService({
        database,
        masterKeyStore: {
          read: (id: string) => keys.get(id) ?? null,
          write: (id: string, key: Buffer) => {
            keys.set(id, Buffer.from(key));
          },
        },
      });

      const configPath = path.join(grokAppRoot, "config.toml");
      fs.writeFileSync(
        configPath,
        [
          "[models]",
          'default = "grok"',
          "",
          "[model.custom]",
          'api_key = "sk-ipc-apply-model-secret-42"',
          'access_token = "tok-ipc-apply-secret-42"',
          "",
        ].join("\n"),
        "utf8",
      );

      const server = realService.createServer({
        name: "ipc-grok-srv",
        transport: "stdio",
        command: "node",
        args: ["server.js"],
        enabled: true,
      });

      const { registerMcpIPC } = await import("../../../src/main/ipc/mcp.ipc");
      registerMcpIPC(realService);
      const handlers = collectHandlers();

      const applyReceipt = (await handlers[IPC_CHANNELS.MCP_APPLY](null, {
        target: "grok-app",
        scope: "global",
        path: configPath,
        serverIds: [server.id],
        force: true,
      })) as { content: string };

      expect(applyReceipt.content).not.toContain("sk-ipc-apply-model-secret-42");
      expect(applyReceipt.content).not.toContain("tok-ipc-apply-secret-42");
      expect(applyReceipt.content).toContain(`api_key = "${MCP_REDACTED_VALUE}"`);
      expect(applyReceipt.content).toContain(
        `access_token = "${MCP_REDACTED_VALUE}"`,
      );
      expect(fs.readFileSync(configPath, "utf8")).toContain(
        'api_key = "sk-ipc-apply-model-secret-42"',
      );

      closeDatabase();
      resetRuntimePaths();
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
