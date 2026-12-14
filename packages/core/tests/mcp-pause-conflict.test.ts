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
      expect(fs.readFileSync(outsidePath, "utf8")).toBe(outsideOriginal);

      const resumed = service.setServerPaused(server.id, false);
      expect(resumed.affectedTargets[0]?.action).toBe("failed");
      expect(fs.readFileSync(outsidePath, "utf8")).toBe(outsideOriginal);
    },
  );
});
