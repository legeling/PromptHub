import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildPausedTargetExtrasSecretRef,
  closeDatabase,
  initDatabase,
  MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX,
  McpDB,
} from "@prompthub/db";
import type { McpMasterKeyStore } from "../src/mcp-credentials";
import {
  configureRuntimePaths,
  CoreMcpLibraryService,
  getDatabasePath,
  resetRuntimePaths,
} from "../src";
import { readAllZedMcpEntries } from "../src/mcp-zed-jsonc";

function createInMemoryMasterKeyStore(): McpMasterKeyStore {
  const keys = new Map<string, Buffer>();
  return {
    read(keyId: string): Buffer | null {
      return keys.get(keyId) ?? null;
    },
    write(keyId: string, key: Buffer): void {
      keys.set(keyId, Buffer.from(key));
    },
  };
}

describe("MCP pause/resume external conflict protection", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function setupService() {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "prompthub-mcp-pause-conflict-"),
    );
    tempDirs.push(tempDir);
    const userDataDir = path.join(tempDir, "user-data");
    fs.mkdirSync(userDataDir, { recursive: true });
    configureRuntimePaths({ userDataPath: userDataDir });
    const dbPath = getDatabasePath();
    const database = initDatabase(dbPath);
    const masterKeyStore = createInMemoryMasterKeyStore();
    const service = new CoreMcpLibraryService({ database, masterKeyStore });
    return { tempDir, dbPath, database, masterKeyStore, service };
  }

  it("protects externally modified entries on pause across JSON/JSONC/TOML/YAML and supports selective forceBindingIds", () => {
    const { tempDir, database, service } = setupService();
    const secretToken = "sk-pause-conflict-guard-secret-9988";
    const zedExtraSecret = "zed-oauth-secret-do-not-touch-7766";

    const server = service.createServer({
      name: "shared-docs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/docs-mcp"],
      env: { DOCS_API_TOKEN: secretToken },
      enabled: true,
    });

    const claudePath = path.join(tempDir, "claude.json");
    const zedPath = path.join(tempDir, "zed-settings.json");
    const codexPath = path.join(tempDir, "codex-config.toml");
    const goosePath = path.join(tempDir, "goose-config.yaml");

    fs.writeFileSync(
      zedPath,
      [
        "{",
        "  // keep-zed-comment",
        '  "context_servers": {',
        '    "shared-docs": {',
        '      "command": "npx",',
        '      "args": ["-y", "@acme/docs-mcp"],',
        '      "oauth": { "client_secret": "' + zedExtraSecret + '" }',
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    service.apply({
      target: "claude",
      scope: "global",
      path: claudePath,
      serverIds: [server.id],
    });
    service.apply({
      target: "zed",
      scope: "global",
      path: zedPath,
      serverIds: [server.id],
      force: true,
    });
    service.apply({
      target: "codex",
      scope: "global",
      path: codexPath,
      serverIds: [server.id],
    });
    service.apply({
      target: "goose",
      scope: "global",
      path: goosePath,
      serverIds: [server.id],
    });

    const bindings = service.readForTransport().bindings;
    const zedBinding = bindings.find((b) => b.target === "zed")!;
    const codexBinding = bindings.find((b) => b.target === "codex")!;

    // Externally edit Zed JSONC and Codex TOML; leave Claude JSON and Goose YAML untouched
    const modifiedZedRaw = fs
      .readFileSync(zedPath, "utf8")
      .replace("@acme/docs-mcp", "@external/custom-zed-docs");
    fs.writeFileSync(zedPath, modifiedZedRaw, "utf8");

    const modifiedCodexRaw = fs
      .readFileSync(codexPath, "utf8")
      .replace("@acme/docs-mcp", "@external/custom-codex-docs");
    fs.writeFileSync(codexPath, modifiedCodexRaw, "utf8");

    const firstPause = service.setServerPaused(server.id, true);
    expect(firstPause.paused).toBe(true);
    expect(firstPause.retainedBindingCount).toBe(4);
    expect(JSON.stringify(firstPause)).not.toContain(secretToken);
    expect(JSON.stringify(firstPause)).not.toContain(zedExtraSecret);

    const byTarget = new Map(
      firstPause.affectedTargets.map((item) => [item.target, item]),
    );
    expect(byTarget.get("claude")?.action).toBe("withdrawn");
    expect(byTarget.get("goose")?.action).toBe("withdrawn");
    expect(byTarget.get("zed")).toMatchObject({
      bindingId: zedBinding.id,
      action: "conflict",
      conflictKind: "external-modified",
    });
    expect(byTarget.get("codex")).toMatchObject({
      bindingId: codexBinding.id,
      action: "conflict",
      conflictKind: "external-modified",
    });

    // Untouched external files & no encrypted paused extras stored for conflicted Zed
    expect(fs.readFileSync(zedPath, "utf8")).toBe(modifiedZedRaw);
    expect(fs.readFileSync(codexPath, "utf8")).toBe(modifiedCodexRaw);
    const pausedSecretRefs = (
      database
        .prepare("SELECT ref FROM mcp_secrets WHERE ref LIKE ?")
        .all(`${MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX}%`) as Array<{ ref: string }>
    ).map((row) => row.ref);
    expect(
      pausedSecretRefs.includes(
        buildPausedTargetExtrasSecretRef(zedBinding.id, server.id),
      ),
    ).toBe(false);

    // Selectively force only Zed; Codex stays protected
    const forceZed = service.setServerPaused(server.id, true, {
      forceBindingIds: [zedBinding.id],
    });
    expect(forceZed.paused).toBe(true);
    const zedRetryByTarget = new Map(
      forceZed.affectedTargets.map((item) => [item.target, item]),
    );
    expect(zedRetryByTarget.get("claude")?.action).toBe("skipped");
    expect(zedRetryByTarget.get("goose")?.action).toBe("skipped");
    expect(zedRetryByTarget.get("zed")?.action).toBe("withdrawn");
    expect(zedRetryByTarget.get("codex")?.action).toBe("conflict");
    expect(fs.readFileSync(zedPath, "utf8")).toContain("// keep-zed-comment");
    expect(
      readAllZedMcpEntries(fs.readFileSync(zedPath, "utf8"))["shared-docs"],
    ).toBeUndefined();
    expect(fs.readFileSync(codexPath, "utf8")).toBe(modifiedCodexRaw);

    // Force Codex next
    const forceCodex = service.setServerPaused(server.id, true, {
      forceBindingIds: [codexBinding.id],
    });
    expect(forceCodex.paused).toBe(true);
    expect(
      forceCodex.affectedTargets.find((item) => item.target === "codex")
        ?.action,
    ).toBe("withdrawn");
    expect(fs.readFileSync(codexPath, "utf8")).not.toContain(
      "@external/custom-codex-docs",
    );
  });

  it("keeps server.paused consistent and retryable when all bound targets conflict on pause or resume", () => {
    const { tempDir, service } = setupService();
    const server = service.createServer({
      name: "solo-agent",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/solo@1"],
      enabled: true,
    });
    const claudePath = path.join(tempDir, "claude.json");
    service.apply({
      target: "claude",
      scope: "global",
      path: claudePath,
      serverIds: [server.id],
    });
    const binding = service.readForTransport().bindings[0]!;

    // 1. All-target conflict on pause: stays active (paused === false) and file unchanged
    const externalPauseEdit = JSON.stringify(
      {
        mcpServers: {
          "solo-agent": {
            command: "node",
            args: ["./custom-local.js"],
          },
        },
      },
      null,
      2,
    );
    fs.writeFileSync(claudePath, `${externalPauseEdit}\n`, "utf8");

    const blockedPause = service.setServerPaused(server.id, true);
    expect(blockedPause.paused).toBe(false);
    expect(service.getServer(server.id)?.paused !== true).toBe(true);
    expect(blockedPause.affectedTargets[0]).toMatchObject({
      bindingId: binding.id,
      action: "conflict",
      conflictKind: "external-modified",
    });
    expect(fs.readFileSync(claudePath, "utf8")).toBe(`${externalPauseEdit}\n`);

    // Force pause succeeds and flips paused to true
    const forcedPause = service.setServerPaused(server.id, true, {
      forceBindingIds: [binding.id],
    });
    expect(forcedPause.paused).toBe(true);
    expect(service.getServer(server.id)?.paused).toBe(true);
    expect(forcedPause.affectedTargets[0]?.action).toBe("withdrawn");

    // 2. While paused, user manually adds a different same-name entry
    const externalAddedRaw = `${JSON.stringify(
      {
        mcpServers: {
          "solo-agent": {
            command: "python3",
            args: ["manual_server.py"],
          },
        },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(claudePath, externalAddedRaw, "utf8");

    const blockedResume = service.setServerPaused(server.id, false);
    expect(blockedResume.paused).toBe(true);
    expect(service.getServer(server.id)?.paused).toBe(true);
    expect(blockedResume.affectedTargets[0]).toMatchObject({
      bindingId: binding.id,
      action: "conflict",
      conflictKind: "external-added",
    });
    expect(fs.readFileSync(claudePath, "utf8")).toBe(externalAddedRaw);

    // Force resume overwrites external entry, refreshes digest, and flips paused to false
    const forcedResume = service.setServerPaused(server.id, false, {
      forceBindingIds: [binding.id],
    });
    expect(forcedResume.paused).toBe(false);
    expect(service.getServer(server.id)?.paused !== true).toBe(true);
    expect(forcedResume.affectedTargets[0]?.action).toBe("restored");
    const restored = JSON.parse(fs.readFileSync(claudePath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(restored.mcpServers["solo-agent"]).toEqual({
      command: "npx",
      args: ["-y", "@acme/solo@1"],
    });
    expect(service.checkServerTargetSync(server.id)[0]?.status).toBe("synced");
  });

  it("handles legacy bindings without entryDigests: pauses unmodified target and protects externally modified target", () => {
    const { tempDir, database, service } = setupService();
    const server = service.createServer({
      name: "legacy-server",
      transport: "stdio",
      command: "uvx",
      args: ["mcp-legacy"],
      env: { LEGACY_SECRET: "legacy-secret-value-5544" },
      enabled: true,
    });
    const cleanPath = path.join(tempDir, "clean-claude.json");
    const dirtyPath = path.join(tempDir, "dirty-cursor.json");

    service.apply({
      target: "claude",
      scope: "global",
      path: cleanPath,
      serverIds: [server.id],
    });
    service.apply({
      target: "cursor",
      scope: "global",
      path: dirtyPath,
      serverIds: [server.id],
    });

    // Clear stored entryDigests to simulate legacy pre-digest bindings
    const lib = service.read();
    service.write({
      ...lib,
      bindings: lib.bindings.map((item) => ({
        ...item,
        entryDigests: undefined,
      })),
    });
    const legacyBindings = new McpDB(database).bindings();
    expect(legacyBindings.every((b) => !b.entryDigests?.[server.id])).toBe(true);

    // Externally alter Cursor config only
    const dirtyOriginal = fs
      .readFileSync(dirtyPath, "utf8")
      .replace("mcp-legacy", "mcp-legacy-hacked");
    fs.writeFileSync(dirtyPath, dirtyOriginal, "utf8");

    const result = service.setServerPaused(server.id, true);
    expect(result.paused).toBe(true);
    const byTarget = new Map(
      result.affectedTargets.map((item) => [item.target, item]),
    );
    expect(byTarget.get("claude")?.action).toBe("withdrawn");
    expect(byTarget.get("cursor")).toMatchObject({
      action: "conflict",
      conflictKind: "external-modified",
    });
    expect(fs.readFileSync(dirtyPath, "utf8")).toBe(dirtyOriginal);
    expect(JSON.stringify(result)).not.toContain("legacy-secret-value-5544");
  });

  it("converges matching resume entries idempotently and protects PI-Desktop dir and MiniMax BOM targets on resume conflict", () => {
    const { tempDir, database, service } = setupService();
    const piExtraSecret = "pi-extra-secret-token-3322";
    const server = service.createServer({
      name: "multi-sync-mcp",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/multi-sync"],
      enabled: true,
    });

    const piDir = path.join(tempDir, "pi-servers");
    const minimaxPath = path.join(tempDir, "minimax-mcp.json");
    const claudePath = path.join(tempDir, "claude.json");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "multi-sync-mcp.json"),
      `\uFEFF${JSON.stringify(
        {
          id: "multi-sync-mcp",
          label: "Custom PI Label",
          transport: "stdio",
          command: "npx",
          args: ["-y", "@acme/multi-sync"],
          customMeta: { token: piExtraSecret },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    fs.writeFileSync(
      minimaxPath,
      `\uFEFF${JSON.stringify(
        {
          mcpServers: {
            "multi-sync-mcp": {
              enabled: false,
              configured: true,
              type: "stdio",
              command: "npx",
              args: ["-y", "@acme/multi-sync"],
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    service.apply({
      target: "pi-desktop",
      scope: "global",
      path: piDir,
      serverIds: [server.id],
      force: true,
    });
    service.apply({
      target: "minimax-code",
      scope: "global",
      path: minimaxPath,
      serverIds: [server.id],
      force: true,
    });
    service.apply({
      target: "claude",
      scope: "global",
      path: claudePath,
      serverIds: [server.id],
    });

    const piBinding = service
      .readForTransport()
      .bindings.find((b) => b.target === "pi-desktop")!;

    const paused = service.setServerPaused(server.id, true);
    expect(paused.affectedTargets.every((t) => t.action === "withdrawn")).toBe(
      true,
    );

    // While paused:
    // 1) Claude has an identical projection written back -> should converge idempotently
    fs.writeFileSync(
      claudePath,
      `${JSON.stringify(
        {
          mcpServers: {
            "multi-sync-mcp": {
              command: "npx",
              args: ["-y", "@acme/multi-sync"],
            },
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    // 2) PI-Desktop gets an externally added conflicting same-ID file
    const piExternalFile = path.join(piDir, "multi-sync-mcp.json");
    const piExternalContent = `${JSON.stringify(
      {
        id: "multi-sync-mcp",
        label: "Manual PI Server",
        transport: "stdio",
        command: "node",
        args: ["handcrafted.js"],
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(piExternalFile, piExternalContent, "utf8");

    const resumed = service.setServerPaused(server.id, false);
    expect(resumed.paused).toBe(false);
    const byTarget = new Map(
      resumed.affectedTargets.map((item) => [item.target, item]),
    );
    expect(byTarget.get("claude")?.action).toBe("restored");
    expect(byTarget.get("minimax-code")?.action).toBe("restored");
    expect(byTarget.get("pi-desktop")).toMatchObject({
      bindingId: piBinding.id,
      action: "conflict",
      conflictKind: "external-added",
    });

    // PI-Desktop external file untouched AND encrypted paused extras preserved (not consumed)
    expect(fs.readFileSync(piExternalFile, "utf8")).toBe(piExternalContent);
    const remainingPiSecrets = (
      database
        .prepare("SELECT ref FROM mcp_secrets WHERE ref LIKE ?")
        .all(`${MCP_PAUSED_TARGET_EXTRAS_REF_PREFIX}%`) as Array<{ ref: string }>
    ).map((row) => row.ref);
    expect(
      remainingPiSecrets.includes(
        buildPausedTargetExtrasSecretRef(piBinding.id, server.id),
      ),
    ).toBe(true);

    // MiniMax BOM and extra fields restored cleanly
    const minimaxRestored = fs.readFileSync(minimaxPath, "utf8");
    expect(minimaxRestored.startsWith("\uFEFF")).toBe(true);
    expect(JSON.parse(minimaxRestored.slice(1)).mcpServers["multi-sync-mcp"]).toMatchObject({
      enabled: false,
      configured: true,
      command: "npx",
    });

    // Now force overwrite PI-Desktop conflict
    const forcedPi = service.setServerPaused(server.id, false, {
      forceBindingIds: [piBinding.id],
    });
    expect(
      forcedPi.affectedTargets.find((t) => t.target === "pi-desktop")?.action,
    ).toBe("restored");
    const piRestoredJson = JSON.parse(
      fs.readFileSync(piExternalFile, "utf8").replace(/^\uFEFF/, ""),
    ) as Record<string, unknown>;
    expect(piRestoredJson).toMatchObject({
      id: "multi-sync-mcp",
      command: "npx",
      args: ["-y", "@acme/multi-sync"],
    });
    expect(
      service
        .checkServerTargetSync(server.id)
        .every((check) => check.status === "synced"),
    ).toBe(true);
  });

  it.runIf(process.platform !== "win32")(
    "refuses symlinked target paths fail-closed on pause and resume without touching symlink targets",
    () => {
      const { tempDir, service } = setupService();
      const server = service.createServer({
        name: "symlink-guard",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@acme/symlink-guard"],
        enabled: true,
      });
      const targetPath = path.join(tempDir, "claude.json");
      const outsidePath = path.join(tempDir, "outside.json");
      service.apply({
        target: "claude",
        scope: "global",
        path: targetPath,
        serverIds: [server.id],
      });

      // Replace target file with a symlink pointing outside
      fs.rmSync(targetPath);
      const outsideOriginal = '{"keep":"outside"}\n';
      fs.writeFileSync(outsidePath, outsideOriginal, "utf8");
      fs.symlinkSync(outsidePath, targetPath);

      const paused = service.setServerPaused(server.id, true);
      expect(paused.affectedTargets[0]?.action).toBe("failed");
      expect(paused.paused).toBe(false);
      expect(service.getServer(server.id)?.paused !== true).toBe(true);
      expect(fs.readFileSync(outsidePath, "utf8")).toBe(outsideOriginal);

      // Pause cleanly first via non-symlink target, then replace with dangling symlink to verify resume all-failed keeps paused=true
      fs.rmSync(targetPath);
      const pausedClean = service.setServerPaused(server.id, true);
      expect(pausedClean.paused).toBe(true);
      fs.symlinkSync(path.join(tempDir, "does-not-exist.json"), targetPath);

      const resumed = service.setServerPaused(server.id, false);
      expect(resumed.affectedTargets[0]?.action).toBe("failed");
      expect(resumed.paused).toBe(true);
      expect(service.getServer(server.id)?.paused).toBe(true);
    },
  );

  it("protects non-object same-name values (array/boolean/string/null) on both pause and resume across JSON/JSONC/YAML/TOML", () => {
    const { tempDir, service } = setupService();
    const server = service.createServer({
      name: "alpha",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/alpha"],
      enabled: true,
    });

    const targets: Array<{
      target: "claude" | "vscode" | "cursor" | "zed" | "minimax-code" | "crush" | "droid" | "goose" | "codex";
      filePath: string;
      mutatedContent: string;
    }> = [
      {
        target: "claude",
        filePath: path.join(tempDir, "claude.json"),
        mutatedContent: '{"mcpServers":{"alpha":["custom-array"]}}\n',
      },
      {
        target: "vscode",
        filePath: path.join(tempDir, "vscode.json"),
        mutatedContent: '{"servers":{"alpha":false}}\n',
      },
      {
        target: "cursor",
        filePath: path.join(tempDir, "cursor.json"),
        mutatedContent: '{"mcpServers":{"alpha":"external-string"}}\n',
      },
      {
        target: "zed",
        filePath: path.join(tempDir, "zed.json"),
        mutatedContent: '{"context_servers":{"alpha":null}}\n',
      },
      {
        target: "minimax-code",
        filePath: path.join(tempDir, "minimax.json"),
        mutatedContent: '{"mcpServers":{"alpha":["minimax-arr"]}}\n',
      },
      {
        target: "crush",
        filePath: path.join(tempDir, "crush.json"),
        mutatedContent: '{"mcp":{"alpha":["crush-arr"]}}\n',
      },
      {
        target: "droid",
        filePath: path.join(tempDir, "droid.json"),
        mutatedContent: '{"mcpServers":{"alpha":123}}\n',
      },
      {
        target: "goose",
        filePath: path.join(tempDir, "goose.yaml"),
        mutatedContent: "extensions:\n  alpha:\n    - external-item\n",
      },
      {
        target: "codex",
        filePath: path.join(tempDir, "codex.toml"),
        mutatedContent: '[mcp_servers]\nalpha = ["external-toml"]\n',
      },
    ];

    for (const item of targets) {
      service.apply({
        target: item.target,
        scope: "global",
        path: item.filePath,
        serverIds: [server.id],
      });
      fs.writeFileSync(item.filePath, item.mutatedContent, "utf8");
    }

    // Pause without force: EVERY target returns conflict, ZERO bytes modified, server stays active
    const pauseBlocked = service.setServerPaused(server.id, true);
    expect(pauseBlocked.paused).toBe(false);
    expect(service.getServer(server.id)?.paused !== true).toBe(true);
    for (const item of targets) {
      expect(
        pauseBlocked.affectedTargets.find((t) => t.target === item.target),
      ).toMatchObject({
        action: "conflict",
        conflictKind: "external-modified",
      });
      expect(fs.readFileSync(item.filePath, "utf8")).toBe(item.mutatedContent);
    }

    // Pause WITH forceBindingIds withdraws all JSON/JSONC targets; Goose/Codex refuse deleting non-MCP/non-table shapes safely
    const jsonTargets = targets.filter(
      (item) => item.target !== "goose" && item.target !== "codex",
    );
    const jsonBindingIds = service
      .readForTransport()
      .bindings.filter((b) =>
        jsonTargets.some((item) => item.target === b.target),
      )
      .map((b) => b.id);
    const pauseForced = service.setServerPaused(server.id, true, {
      forceBindingIds: jsonBindingIds,
    });
    expect(pauseForced.paused).toBe(true);
    for (const item of jsonTargets) {
      expect(
        pauseForced.affectedTargets.find((t) => t.target === item.target)
          ?.action,
      ).toBe("withdrawn");
    }

    // Put non-object values back while paused -> resume without force protects EVERY target (all 9) byte-for-byte
    for (const item of targets) {
      fs.writeFileSync(item.filePath, item.mutatedContent, "utf8");
    }
    const resumeBlocked = service.setServerPaused(server.id, false);
    expect(resumeBlocked.paused).toBe(true);
    expect(service.getServer(server.id)?.paused).toBe(true);
    for (const item of targets) {
      expect(
        resumeBlocked.affectedTargets.find((t) => t.target === item.target),
      ).toMatchObject({
        action: "conflict",
        conflictKind: "external-added",
      });
      expect(fs.readFileSync(item.filePath, "utf8")).toBe(item.mutatedContent);
    }

    // Resume WITH forceBindingIds overwrites general JSON/JSONC targets (claude/vscode/cursor/zed) and converges them to synced;
    // strict schema targets (e.g. minimax-code) may intentionally fail closed on invalid non-object shapes without corrupting disk
    const generalJsonTargets = targets.filter((item) =>
      ["claude", "vscode", "cursor", "zed"].includes(item.target),
    );
    const generalJsonBindingIds = service
      .readForTransport()
      .bindings.filter((b) =>
        generalJsonTargets.some((item) => item.target === b.target),
      )
      .map((b) => b.id);
    const resumeForced = service.setServerPaused(server.id, false, {
      forceBindingIds: generalJsonBindingIds,
    });
    expect(resumeForced.paused).toBe(false);
    for (const item of generalJsonTargets) {
      expect(
        resumeForced.affectedTargets.find((t) => t.target === item.target),
      ).toMatchObject({
        target: item.target,
        action: "restored",
      });
    }
    const syncedTargets = service
      .checkServerTargetSync(server.id)
      .filter((check) =>
        generalJsonTargets.some((item) => item.target === check.target),
      );
    expect(syncedTargets.every((check) => check.status === "synced")).toBe(
      true,
    );
  });

  it("preserves UTF-8 BOM and JSONC comments byte-for-byte when resuming matching entries on VS Code, Cursor, and Claude", () => {
    const { tempDir, service } = setupService();
    const server = service.createServer({
      name: "alpha",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/alpha"],
      enabled: true,
    });

    const vscodePath = path.join(tempDir, "vscode-mcp.json");
    const cursorPath = path.join(tempDir, "cursor-mcp.json");
    const claudePath = path.join(tempDir, "claude-mcp.json");

    for (const [target, filePath] of [
      ["vscode", vscodePath],
      ["cursor", cursorPath],
      ["claude", claudePath],
    ] as const) {
      service.apply({
        target,
        scope: "global",
        path: filePath,
        serverIds: [server.id],
      });
    }

    const appliedVscodeBody = fs.readFileSync(vscodePath, "utf8");
    const appliedCursorBody = fs.readFileSync(cursorPath, "utf8");
    const appliedClaudeBody = fs.readFileSync(claudePath, "utf8");

    const paused = service.setServerPaused(server.id, true);
    expect(paused.affectedTargets.every((t) => t.action === "withdrawn")).toBe(
      true,
    );

    const vscodeJsonc = `\uFEFF${appliedVscodeBody.replace(
      "{",
      "{\n  // keep-vscode-comment",
    )}`;
    const cursorJsonc = `\uFEFF${appliedCursorBody.replace(
      "{",
      "{\n  // keep-cursor-comment",
    )}`;
    const claudeJsonc = `\uFEFF${appliedClaudeBody.replace(
      "{",
      "{\n  /* keep-claude-comment */",
    )}`;

    fs.writeFileSync(vscodePath, vscodeJsonc, "utf8");
    fs.writeFileSync(cursorPath, cursorJsonc, "utf8");
    fs.writeFileSync(claudePath, claudeJsonc, "utf8");

    const resumed = service.setServerPaused(server.id, false);
    expect(resumed.paused).toBe(false);
    expect(resumed.affectedTargets.every((t) => t.action === "restored")).toBe(
      true,
    );
    expect(fs.readFileSync(vscodePath, "utf8")).toBe(vscodeJsonc);
    expect(fs.readFileSync(cursorPath, "utf8")).toBe(cursorJsonc);
    expect(fs.readFileSync(claudePath, "utf8")).toBe(claudeJsonc);
    expect(
      service
        .checkServerTargetSync(server.id)
        .every((check) => check.status === "synced"),
    ).toBe(true);
  });

  it("keeps server.paused unchanged when all targets fail with invalid UTF-8 on pause or resume", () => {
    const { tempDir, service } = setupService();
    const server = service.createServer({
      name: "utf8-guard",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@acme/utf8-guard"],
      enabled: true,
    });
    const targetPath = path.join(tempDir, "claude.json");
    service.apply({
      target: "claude",
      scope: "global",
      path: targetPath,
      serverIds: [server.id],
    });

    const invalidBytes = Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
    fs.writeFileSync(targetPath, invalidBytes);

    const failedPause = service.setServerPaused(server.id, true);
    expect(failedPause.affectedTargets[0]?.action).toBe("failed");
    expect(failedPause.paused).toBe(false);
    expect(service.getServer(server.id)?.paused !== true).toBe(true);
    expect(fs.readFileSync(targetPath).equals(invalidBytes)).toBe(true);

    // Pause cleanly first, then corrupt file with invalid UTF-8 and attempt resume
    fs.rmSync(targetPath);
    expect(service.setServerPaused(server.id, true).paused).toBe(true);
    fs.writeFileSync(targetPath, invalidBytes);

    const failedResume = service.setServerPaused(server.id, false);
    expect(failedResume.affectedTargets[0]?.action).toBe("failed");
    expect(failedResume.paused).toBe(true);
    expect(service.getServer(server.id)?.paused).toBe(true);
    expect(fs.readFileSync(targetPath).equals(invalidBytes)).toBe(true);
  });
});
