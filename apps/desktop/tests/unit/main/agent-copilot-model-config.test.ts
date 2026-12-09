import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "../../../src/main/database";

import {
  createAgentModelProviderAdapter,
  AGENT_MODEL_PROVIDER_PLATFORM_IDS,
} from "../../../src/main/services/agent-model-provider-adapter";
import {
  inspectAgentModelConfig,
  updateAgentModelConfig,
} from "../../../src/main/services/agent-model-config";
import { getPlatformRootDir } from "../../../src/main/services/skill-installer-utils";
import { getAgentPlatformCapabilityInventory } from "@prompthub/shared/constants/agent-platform-capabilities";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import {
  KNOWN_RULE_FILE_TEMPLATES,
  RULE_PLATFORM_ORDER,
} from "@prompthub/shared/constants/rules";

const temporaryRoots: string[] = [];
beforeEach(() => {
  initDatabase();
});

async function temporaryRoot(): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), "prompthub-copilot-model-"),
  );
  temporaryRoots.push(root);
  return root;
}

afterEach(async () => {
  closeDatabase();
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("GitHub Copilot CLI native model boundary", () => {
  it("declares the current root and user-owned asset paths", () => {
    const platform = getPlatformById("copilot")!;
    expect(platform).toMatchObject({
      id: "copilot",
      rootEnvironmentVariable: "COPILOT_HOME",
      rootDir: {
        darwin: "~/.copilot",
        win32: "%USERPROFILE%\\.copilot",
        linux: "~/.copilot",
      },
      skillsRelativePath: "skills",
      agentsRelativePath: "agents",
      mcpRelativePath: "mcp-config.json",
      pluginsRelativePath: "installed-plugins",
      globalRuleFile: "copilot-instructions.md",
      configFiles: ["settings.json"],
    });
    expect(
      getAgentPlatformCapabilityInventory(getPlatformById("copilot")!),
    ).toMatchObject({
      providerModel: {
        status: "partial",
        evidence: "model-config-adapter",
      },
      sessions: {
        status: "partial",
        evidence: "verified-readonly-session-store",
      },
      usage: {
        status: "supported",
        evidence: "verified-usage-adapter",
      },
    });
    expect(AGENT_MODEL_PROVIDER_PLATFORM_IDS).toContain("copilot");
    expect(RULE_PLATFORM_ORDER).toContain("copilot");
    expect(KNOWN_RULE_FILE_TEMPLATES["copilot-global"]).toMatchObject({
      platformId: "copilot",
      name: "copilot-instructions.md",
      group: "assistant",
    });
    expect(
      getPlatformRootDir(
        platform,
        {},
        {
          environment: { COPILOT_HOME: "/tmp/custom-copilot-home" },
          pathExists: () => false,
        },
      ),
    ).toBe("/tmp/custom-copilot-home");
    expect(
      getPlatformRootDir(
        platform,
        {},
        {
          environment: {},
          pathExists: () => false,
        },
      ),
    ).toContain(".copilot");
  });

  it("inspects and updates only the JSONC model preference", async () => {
    const rootPath = await temporaryRoot();
    const targetPath = path.join(rootPath, "settings.json");
    await fs.writeFile(
      targetPath,
      [
        "{",
        "  // Preserve this user setting.",
        '  "model": "claude-sonnet-4.6",',
        '  "theme": "dark",',
        '  "allowedUrls": ["https://github.com"],',
        "}",
        "",
      ].join("\n"),
    );

    await expect(
      inspectAgentModelConfig({ agentId: "copilot", rootPath }),
    ).resolves.toMatchObject({
      agentId: "copilot",
      adapter: "copilot-settings-v1",
      status: "configured",
      model: "claude-sonnet-4.6",
      provider: "github-copilot",
      credentialStatus: "platform-managed",
      sourceRelativePath: "settings.json",
      canSetModel: true,
    });

    const result = await updateAgentModelConfig(
      { agentId: "copilot", rootPath, model: "gpt-5.4" },
      { backupRoot: path.join(rootPath, "backups") },
    );
    const saved = await fs.readFile(targetPath, "utf8");

    expect(result).toMatchObject({
      adapter: "copilot-settings-v1",
      model: "gpt-5.4",
      backupPath: expect.stringMatching(/settings\.json$/),
    });
    expect(saved).toContain("// Preserve this user setting.");
    expect(saved).toContain('"theme": "dark"');
    expect(saved).toContain('"allowedUrls": ["https://github.com"]');
    expect(saved).toContain('"model": "gpt-5.4"');
  });

  it("creates a missing settings file without claiming BYOK ownership", async () => {
    const rootPath = await temporaryRoot();

    await expect(
      inspectAgentModelConfig({ agentId: "copilot", rootPath }),
    ).resolves.toMatchObject({
      adapter: "copilot-settings-v1",
      status: "missing",
      model: null,
      sourceRelativePath: "settings.json",
      canSetModel: true,
    });

    await expect(
      updateAgentModelConfig(
        { agentId: "copilot", rootPath, model: "gpt-5.4" },
        { backupRoot: path.join(rootPath, "backups") },
      ),
    ).resolves.toMatchObject({
      adapter: "copilot-settings-v1",
      status: "configured",
      model: "gpt-5.4",
      provider: "github-copilot",
      credentialStatus: "platform-managed",
      endpoint: null,
      backupPath: null,
    });
    await expect(
      fs.readFile(path.join(rootPath, "settings.json"), "utf8"),
    ).resolves.toBe('{\n  "model": "gpt-5.4"\n}\n');
  });

  it("fails closed for malformed, oversized, and symlinked settings", async () => {
    const malformedRoot = await temporaryRoot();
    await fs.writeFile(
      path.join(malformedRoot, "settings.json"),
      '{ "model": ',
    );
    await expect(
      inspectAgentModelConfig({
        agentId: "copilot",
        rootPath: malformedRoot,
      }),
    ).resolves.toMatchObject({
      status: "invalid",
      canSetModel: false,
      errorCode: "AGENT_MODEL_CONFIG_INVALID",
    });

    const oversizedRoot = await temporaryRoot();
    await fs.writeFile(
      path.join(oversizedRoot, "settings.json"),
      `{"model":"gpt-5.4","pad":"${"x".repeat(2 * 1024 * 1024)}"}`,
    );
    await expect(
      inspectAgentModelConfig({
        agentId: "copilot",
        rootPath: oversizedRoot,
      }),
    ).resolves.toMatchObject({ status: "invalid", canSetModel: false });

    if (process.platform !== "win32") {
      const symlinkRoot = await temporaryRoot();
      const outside = path.join(await temporaryRoot(), "settings.json");
      await fs.writeFile(outside, '{"model":"gpt-5.4"}\n');
      await fs.symlink(outside, path.join(symlinkRoot, "settings.json"));
      await expect(
        inspectAgentModelConfig({
          agentId: "copilot",
          rootPath: symlinkRoot,
        }),
      ).resolves.toMatchObject({ status: "invalid", canSetModel: false });
    }
  });

  it("supports end-to-end native model activation, verification, and rollback while blocking endpoint/secret profiles", async () => {
    const rootPath = await temporaryRoot();
    const targetPath = path.join(rootPath, "settings.json");
    const original = '{\n  "model": "claude-sonnet-4.6",\n  "theme": "dark"\n}\n';
    await fs.writeFile(targetPath, original, "utf8");

    const adapter = createAgentModelProviderAdapter("copilot", {
      backupRoot: path.join(rootPath, "backups"),
    });
    const context = {
      agentId: "copilot",
      platformId: "copilot",
      rootPath,
    };

    const imported = await adapter.importCurrent(context);
    expect(imported.profile).toMatchObject({
      platformId: "copilot",
      providerKind: "github-copilot",
      protocol: "platform-native",
      endpoint: null,
      secretRef: null,
    });
    expect(imported.modelMappings).toEqual([
      { routeKey: "primary", modelId: "claude-sonnet-4.6", parameters: {} },
    ]);

    const blockedPlan = await adapter.planActivation({
      context,
      baseline: imported.state,
      profile: {
        id: "copilot-invalid",
        platformId: "copilot",
        name: "Invalid BYOK",
        providerKind: "github-copilot",
        protocol: "openai-chat",
        endpoint: "https://example.com/v1",
        config: {},
        secretRef: "agent-provider:secret",
        source: "manual",
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
      modelMappings: [
        {
          id: "m1",
          providerProfileId: "copilot-invalid",
          routeKey: "primary",
          modelId: "gpt-5.4",
          parameters: {},
        },
      ],
    });
    expect(blockedPlan.canApply).toBe(false);
    expect(blockedPlan.blockedReasons).toEqual(
      expect.arrayContaining([
        "provider-endpoint-unsupported",
        "provider-secret-unsupported",
        "provider-protocol-unsupported",
      ]),
    );

    const copilotProfile = {
      id: "copilot-native",
      platformId: "copilot",
      name: "Copilot GPT-5.4",
      providerKind: "github-copilot",
      protocol: "platform-native",
      endpoint: null,
      config: {},
      secretRef: null,
      source: "manual" as const,
      archived: false,
      createdAt: 1,
      updatedAt: 1,
    };
    const copilotMappings = [
      {
        id: "m2",
        providerProfileId: "copilot-native",
        routeKey: "primary",
        modelId: "gpt-5.4",
        parameters: {},
      },
    ];
    const plan = await adapter.planActivation({
      context,
      baseline: imported.state,
      profile: copilotProfile,
      modelMappings: copilotMappings,
    });
    expect(plan.canApply).toBe(true);

    const receipt = await adapter.apply(context, plan, {
      profile: copilotProfile,
      modelMappings: copilotMappings,
    });
    const verification = await adapter.verify(context, plan, receipt);
    expect(verification.verified).toBe(true);
    expect(await fs.readFile(targetPath, "utf8")).toContain('"model": "gpt-5.4"');
    expect(await fs.readFile(targetPath, "utf8")).toContain('"theme": "dark"');

    const rollback = await adapter.rollback(context, receipt);
    expect(rollback.restored).toBe(true);
    expect(await fs.readFile(targetPath, "utf8")).toBe(original);
  });

  it("rejects invalid UTF-8 bytes in settings.json without mutating raw bytes", async () => {
    const rootPath = await temporaryRoot();
    const targetPath = path.join(rootPath, "settings.json");
    const rawBytes = Buffer.concat([
      Buffer.from("// comment "),
      Buffer.from([0xff]),
      Buffer.from('\n{\n  "model": "claude-sonnet-4.6"\n}\n'),
    ]);
    await fs.writeFile(targetPath, rawBytes);

    await expect(
      inspectAgentModelConfig({ agentId: "copilot", rootPath }),
    ).resolves.toMatchObject({
      status: "invalid",
      canSetModel: false,
      errorCode: "AGENT_MODEL_CONFIG_INVALID",
    });

    const adapter = createAgentModelProviderAdapter("copilot", {
      backupRoot: path.join(rootPath, "backups"),
    });
    const plan = await adapter.planActivation({
      context: { agentId: "copilot", platformId: "copilot", rootPath },
      baseline: null,
      profile: {
        id: "copilot-utf8",
        platformId: "copilot",
        name: "Copilot GPT-5.4",
        providerKind: "github-copilot",
        protocol: "platform-native",
        endpoint: null,
        config: {},
        secretRef: null,
        source: "manual",
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
      modelMappings: [
        {
          id: "m-utf8",
          providerProfileId: "copilot-utf8",
          routeKey: "primary",
          modelId: "gpt-5.4",
          parameters: {},
        },
      ],
    });
    expect(plan.canApply).toBe(false);
    expect(plan.blockedReasons).toContain("native-config-invalid");

    await expect(
      updateAgentModelConfig(
        { agentId: "copilot", rootPath, model: "gpt-5.4" },
        { backupRoot: path.join(rootPath, "backups") },
      ),
    ).rejects.toThrow("AGENT_MODEL_CONFIG_ENCODING_INVALID");

    const bytesAfter = await fs.readFile(targetPath);
    expect(bytesAfter.equals(rawBytes)).toBe(true);
  });

  it("blocks preview and rejects write for dangling symlink targets without replacing the link", async () => {
    if (process.platform === "win32") {
      return;
    }
    const rootPath = await temporaryRoot();
    const missingTarget = path.join(rootPath, "missing-target.json");
    const linkPath = path.join(rootPath, "settings.json");
    await fs.symlink(missingTarget, linkPath);

    await expect(
      inspectAgentModelConfig({ agentId: "copilot", rootPath }),
    ).resolves.toMatchObject({ status: "invalid", canSetModel: false });

    const adapter = createAgentModelProviderAdapter("copilot", {
      backupRoot: path.join(rootPath, "backups"),
    });
    const plan = await adapter.planActivation({
      context: { agentId: "copilot", platformId: "copilot", rootPath },
      baseline: null,
      profile: {
        id: "copilot-dangling",
        platformId: "copilot",
        name: "Copilot GPT-5.4",
        providerKind: "github-copilot",
        protocol: "platform-native",
        endpoint: null,
        config: {},
        secretRef: null,
        source: "manual",
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      },
      modelMappings: [
        {
          id: "m-dangling",
          providerProfileId: "copilot-dangling",
          routeKey: "primary",
          modelId: "gpt-5.4",
          parameters: {},
        },
      ],
    });
    expect(plan.canApply).toBe(false);
    expect(plan.blockedReasons).toContain("native-config-invalid");

    await expect(
      updateAgentModelConfig(
        { agentId: "copilot", rootPath, model: "gpt-5.4" },
        { backupRoot: path.join(rootPath, "backups") },
      ),
    ).rejects.toThrow("AGENT_MODEL_CONFIG_SYMLINK_INVALID");

    const statAfter = await fs.lstat(linkPath);
    expect(statAfter.isSymbolicLink()).toBe(true);
    expect(await fs.readlink(linkPath)).toBe(missingTarget);
  });
});
