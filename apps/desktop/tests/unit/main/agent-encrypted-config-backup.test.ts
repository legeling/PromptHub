/**
 * @vitest-environment node
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  createEncryptedConfigBackup,
  listManagedAgentConfigBackups,
  readEncryptedConfigBackup,
  restoreManagedAgentConfigBackup,
} from "../../../src/main/services/agent-encrypted-config-backup";
import { createBackup } from "../../../src/main/services/agent-model-config";

const temporaryRoots: string[] = [];

async function temporaryRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-backup-"));
  temporaryRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

function encryption(available = true) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (value: string) =>
      Buffer.from(`cipher:${Buffer.from(value).toString("base64")}`),
    decryptString: (value: Buffer) =>
      Buffer.from(
        value.toString().replace(/^cipher:/, ""),
        "base64",
      ).toString(),
  };
}

describe("encrypted Agent config backups", () => {
  it("persists only encrypted material and restores the exact text", async () => {
    const root = await temporaryRoot();
    const content = 'experimental_bearer_token = "secret-token"\n';
    const backupRef = await createEncryptedConfigBackup({
      backupRoot: root,
      agentId: "codex",
      sourcePath: "/tmp/config.toml",
      content,
      encryption: encryption(),
    });

    expect(backupRef).not.toBeNull();
    const persisted = await fs.readFile(backupRef!, "utf8");
    expect(persisted).not.toContain("secret-token");
    await expect(
      readEncryptedConfigBackup({
        backupRoot: root,
        backupRef: backupRef!,
        encryption: encryption(),
      }),
    ).resolves.toBe(content);
  });

  it("returns no backup for a config that did not exist", async () => {
    const root = await temporaryRoot();
    await expect(
      createEncryptedConfigBackup({
        backupRoot: root,
        agentId: "codex",
        sourcePath: "/tmp/config.toml",
        content: null,
        encryption: encryption(),
      }),
    ).resolves.toBeNull();
  });

  it("fails closed when encryption is unavailable", async () => {
    const root = await temporaryRoot();
    await expect(
      createEncryptedConfigBackup({
        backupRoot: root,
        agentId: "codex",
        sourcePath: "/tmp/config.toml",
        content: 'model = "gpt-5"\n',
        encryption: encryption(false),
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_ENCRYPTION_UNAVAILABLE");
  });

  it("rejects traversal, symlink, malformed, and oversized backup inputs", async () => {
    const root = await temporaryRoot();
    const outside = path.join(await temporaryRoot(), "outside.enc");
    await fs.writeFile(outside, "{}");
    await expect(
      readEncryptedConfigBackup({
        backupRoot: root,
        backupRef: outside,
        encryption: encryption(),
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_PATH_INVALID");

    const malformed = path.join(root, "malformed.enc");
    await fs.writeFile(malformed, '{"version":1,"payload":7}');
    await expect(
      readEncryptedConfigBackup({
        backupRoot: root,
        backupRef: malformed,
        encryption: encryption(),
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_INVALID");

    const symlink = path.join(root, "symlink.enc");
    await fs.symlink(malformed, symlink);
    await expect(
      readEncryptedConfigBackup({
        backupRoot: root,
        backupRef: symlink,
        encryption: encryption(),
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_INVALID");

    await expect(
      createEncryptedConfigBackup({
        backupRoot: root,
        agentId: "codex",
        sourcePath: "/tmp/config.toml",
        content: "x".repeat(2 * 1024 * 1024 + 1),
        encryption: encryption(),
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_SIZE_INVALID");
  });

  it("rejects unreadable JSON and ciphertext that cannot be decrypted", async () => {
    const root = await temporaryRoot();
    const invalidJson = path.join(root, "invalid-json.enc");
    await fs.writeFile(invalidJson, "{");
    await expect(
      readEncryptedConfigBackup({
        backupRoot: root,
        backupRef: invalidJson,
        encryption: encryption(),
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_INVALID");

    const invalidCiphertext = path.join(root, "invalid-ciphertext.enc");
    await fs.writeFile(
      invalidCiphertext,
      JSON.stringify({ version: 1, payload: "Y2lwaGVyOg==" }),
    );
    await expect(
      readEncryptedConfigBackup({
        backupRoot: root,
        backupRef: invalidCiphertext,
        encryption: {
          ...encryption(),
          decryptString: () => {
            throw new Error("decrypt failed");
          },
        },
      }),
    ).rejects.toThrow("AGENT_CONFIG_BACKUP_INVALID");
  });

  it("deduplicates both encrypted and desktop plain model config backups and restores with an auto safety point", async () => {
    const workspace = await temporaryRoot();
    const backupRoot = path.join(workspace, "agent-config-backups");
    const configPath = path.join(workspace, "settings.json");
    await fs.writeFile(configPath, '{"model":"gpt-5"}\n', "utf8");

    const plain1 = await createBackup(configPath, backupRoot, "cursor");
    const plain2 = await createBackup(configPath, backupRoot, "cursor");
    expect(plain1).not.toBeNull();
    expect(plain2).toBe(plain1);

    const enc1 = await createEncryptedConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: path.join(workspace, "codex.toml"),
      content: 'model = "gpt-5"\n',
      encryption: encryption(),
    });
    const enc2 = await createEncryptedConfigBackup({
      backupRoot,
      agentId: "codex",
      sourcePath: path.join(workspace, "codex.toml"),
      content: 'model = "gpt-5"\n',
      encryption: encryption(),
    });
    expect(enc2).toBe(enc1);

    const listed = await listManagedAgentConfigBackups({ backupRoot });
    expect(listed.totalCount).toBe(2);

    const cursorEntry = listed.entries.find((e) => e.agentId === "cursor")!;
    await fs.writeFile(configPath, '{"model":"changed"}\n', "utf8");
    const restored = await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: cursorEntry.backupId,
      allowedTargetPaths: [configPath],
    });
    expect(restored.safetyBackupId).not.toBeNull();
    expect(await fs.readFile(configPath, "utf8")).toBe('{"model":"gpt-5"}\n');
    expect(await fs.readFile(restored.safetyBackupPath!, "utf8")).toBe(
      '{"model":"changed"}\n',
    );
  });

  it("preserves UTF-16LE BOM bytes losslessly through Desktop createBackup and restore safety points", async () => {
    const workspace = await temporaryRoot();
    const backupRoot = path.join(workspace, "agent-config-backups");
    const configPath = path.join(workspace, "settings.json");

    const utf16V1 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('{"model":"a"}\n', "utf16le"),
    ]);
    const utf16V2 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('{"model":"bb"}\n', "utf16le"),
    ]);
    await fs.writeFile(configPath, utf16V1);

    const backupPath = await createBackup(configPath, backupRoot, "cursor");
    expect(backupPath).not.toBeNull();
    expect((await fs.readFile(backupPath!)).equals(utf16V1)).toBe(true);

    const listed = await listManagedAgentConfigBackups({
      backupRoot,
      agentId: "cursor",
    });
    expect(listed.totalCount).toBe(1);
    expect(listed.entries[0].contentBytes).toBe(utf16V1.length);

    await fs.writeFile(configPath, utf16V2);
    const restored = await restoreManagedAgentConfigBackup({
      backupRoot,
      backupId: listed.entries[0].backupId,
      targetPath: configPath,
    });
    expect((await fs.readFile(configPath)).equals(utf16V1)).toBe(true);
    expect(
      (await fs.readFile(restored.safetyBackupPath!)).equals(utf16V2),
    ).toBe(true);
  });
});
