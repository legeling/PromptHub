/**
 * @vitest-environment node
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  AgentProviderProfileDB,
  closeDatabase,
  initDatabase,
} from "@prompthub/db";
import { writeCanonicalStorageAuthority } from "@prompthub/core";
import type { CreateAgentProviderProfileInput } from "@prompthub/shared";
import Database from "../../../src/main/database/sqlite";
import { createAgentProviderRuntime } from "../../../src/main/services/agent-provider-runtime";
import {
  getDatabasePath,
  resetRuntimePaths,
} from "../../../src/main/runtime-paths";
import { initializeAgentSettingsFixture } from "../../helpers/agent-settings";

describe("agent provider runtime", () => {
  let database: Database.Database;
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "prompthub-agent-provider-runtime-"),
    );
    database = initializeAgentSettingsFixture(tempDir);
  });

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists profiles in SQLite without publishing a second JSON authority", async () => {
    writeCanonicalStorageAuthority(tempDir, {
      consistencyId: "a".repeat(64),
      operationId: "provider-sqlite-test",
    });
    const runtime = createAgentProviderRuntime({
      database,
      userDataPath: tempDir,
      encryption: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value, "utf8"),
        decryptString: (value) => value.toString("utf8"),
      },
    });
    const created = await runtime.profileService.create({
      profile: {
        platformId: "codex",
        name: "SQL provider",
        providerKind: "openai",
        protocol: "openai-responses",
        config: {},
        source: "manual",
      },
      modelMappings: [
        { routeKey: "primary", modelId: "fixture", parameters: {} },
      ],
    });
    expect(fs.existsSync(path.join(tempDir, "data", "agents"))).toBe(false);
    closeDatabase();
    database = initDatabase(getDatabasePath());
    const stored = new AgentProviderProfileDB(database);
    expect(stored.listProfiles()).toMatchObject([{ name: "SQL provider" }]);
    expect(stored.listModelMappings(stored.listProfiles()[0].id)).toMatchObject(
      [{ modelId: "fixture" }],
    );
    expect(created).toBeDefined();
  });

  it("preserves historical unsupported profiles while refusing new writes and activation", async () => {
    const runtime = createAgentProviderRuntime({
      database,
      userDataPath: tempDir,
      encryption: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value, "utf8"),
        decryptString: (value) => value.toString("utf8"),
      },
    });
    const input: Omit<CreateAgentProviderProfileInput, "secretRef"> = {
      platformId: "cursor",
      name: "Existing Cursor",
      providerKind: "openai-compatible",
      protocol: "openai-chat",
      endpoint: "https://example.com",
      config: {},
      source: "manual",
    };
    const existing = runtime.profileDb.createProfileWithMappings(
      { ...input, secretRef: null },
      [],
    );
    await expect(
      runtime.profileService.create({ profile: input, modelMappings: [] }),
    ).rejects.toThrow("AGENT_PROVIDER_ADAPTER_UNSUPPORTED");
    await expect(
      runtime.profileService.update({
        id: existing.id,
        expectedUpdatedAt: existing.updatedAt,
        profile: { name: "Changed" },
        secretAction: "preserve",
      }),
    ).rejects.toThrow("AGENT_PROVIDER_ADAPTER_UNSUPPORTED");
    await expect(
      runtime.activationService.importCurrent({
        context: { agentId: "cursor", platformId: "cursor", rootPath: tempDir },
      }),
    ).rejects.toThrow("AGENT_PROVIDER_ADAPTER_UNSUPPORTED");
    expect(runtime.profileDb.getProfileById(existing.id)).toEqual(existing);
    await expect(runtime.trayService.listGroups()).resolves.toEqual([]);
    expect(
      (await runtime.profileService.list({ platformId: "cursor" })).map(
        ({ name }) => name,
      ),
    ).toEqual(["Existing Cursor"]);
    expect(runtime.profileService.export(existing.id).profile).toMatchObject({
      platformId: "cursor",
      name: "Existing Cursor",
    });
  });

  it("wires dedicated full provider adapters for gemini, qwen, kimi, grok and model adapter for copilot", async () => {
    const runtime = createAgentProviderRuntime({
      database,
      userDataPath: tempDir,
      encryption: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value, "utf8"),
        decryptString: (value) => value.toString("utf8"),
      },
    });
    const cases: Array<{
      platformId: string;
      expectedAdapterVersion: string;
      setup: (root: string) => void;
    }> = [
      {
        platformId: "gemini",
        expectedAdapterVersion: "gemini-provider-profile-v1",
        setup: (root) => {
          fs.writeFileSync(
            path.join(root, "settings.json"),
            JSON.stringify({
              model: { name: "gemini-2.5-pro" },
              security: { auth: { selectedType: "oauth-personal" } },
            }),
            "utf8",
          );
        },
      },
      {
        platformId: "qwen",
        expectedAdapterVersion: "qwen-provider-profile-v1",
        setup: (root) => {
          fs.writeFileSync(
            path.join(root, "settings.json"),
            JSON.stringify({
              $version: 4,
              modelProviders: {
                openai: [
                  {
                    id: "qwen3.6-plus",
                    name: "Qwen 3.6 Plus",
                    envKey: "DASHSCOPE_API_KEY",
                    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
                  },
                ],
              },
              security: { auth: { selectedType: "openai" } },
              model: { name: "qwen3.6-plus" },
            }),
            "utf8",
          );
        },
      },
      {
        platformId: "kimi",
        expectedAdapterVersion: "kimi-provider-profile-v1",
        setup: (root) => {
          fs.writeFileSync(
            path.join(root, "config.toml"),
            [
              'default_model = "work/kimi-k2"',
              "",
              "[providers.work]",
              'type = "kimi"',
              'base_url = "https://api.moonshot.ai/v1"',
              "",
              '[models."work/kimi-k2"]',
              'provider = "work"',
              'model = "kimi-k2"',
              "max_context_size = 131072",
            ].join("\n"),
            "utf8",
          );
        },
      },
      {
        platformId: "grok",
        expectedAdapterVersion: "grok-provider-profile-v1",
        setup: (root) => {
          fs.writeFileSync(
            path.join(root, "config.toml"),
            [
              "[models]",
              'default = "team-grok"',
              "",
              "[model.team-grok]",
              'model = "grok-4"',
              'base_url = "https://provider.example/v1"',
              'name = "Team Grok"',
              'env_key = "TEAM_GROK_KEY"',
              'api_backend = "chat_completions"',
              "context_window = 131072",
            ].join("\n"),
            "utf8",
          );
        },
      },
      {
        platformId: "copilot",
        expectedAdapterVersion: "model-profile-v1",
        setup: (root) => {
          fs.writeFileSync(
            path.join(root, "settings.json"),
            JSON.stringify({ model: "claude-sonnet-4.6" }),
            "utf8",
          );
        },
      },
    ];

    for (const entry of cases) {
      const platformRoot = path.join(tempDir, `root-${entry.platformId}`);
      fs.mkdirSync(platformRoot, { recursive: true });
      entry.setup(platformRoot);
      const imported = await runtime.activationService.importCurrent({
        context: {
          agentId: entry.platformId,
          platformId: entry.platformId,
          rootPath: platformRoot,
        },
      });
      expect(imported.state.adapterVersion, entry.platformId).toBe(
        entry.expectedAdapterVersion,
      );
    }
  });

  it("shares one profile and activation runtime with the tray projection", async () => {
    const runtime = createAgentProviderRuntime({
      database,
      encryption: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.from(value, "utf8"),
        decryptString: (value) => value.toString("utf8"),
      },
      userDataPath: tempDir,
    });

    await runtime.profileService.create({
      profile: {
        platformId: "opencode",
        name: "OpenCode Primary",
        providerKind: "openai-compatible",
        protocol: "openai-chat",
        endpoint: "https://example.com",
        config: {},
        source: "manual",
      },
      modelMappings: [
        {
          routeKey: "primary",
          modelId: "qwen3-coder",
          parameters: {},
        },
      ],
    });

    await expect(runtime.trayService.listGroups()).resolves.toEqual([
      expect.objectContaining({
        agentId: "opencode",
        currentProfileId: null,
        name: "OpenCode",
        profiles: [
          expect.objectContaining({
            model: "qwen3-coder",
            name: "OpenCode Primary",
          }),
        ],
      }),
    ]);
    expect(runtime.activationService).toBeDefined();
    expect(runtime.legacyProviderService).toBeDefined();
    expect(runtime.sessionIndexDb).toBeDefined();
    expect(runtime.secretStore).toBeDefined();

    runtime.sessionIndexDb.registerSource({
      platformId: "claude",
      rootPath: path.join(tempDir, "source-device", "projects"),
      adapterId: "claude-jsonl-v1",
      adapterVersion: "1",
      enabled: true,
    });
    await expect(runtime.backupService.exportBackup()).resolves.toMatchObject({
      sessionSourcePreferences: [
        {
          platformId: "claude",
          adapterId: "claude-jsonl-v1",
          enabled: true,
        },
      ],
    });
  });
});
