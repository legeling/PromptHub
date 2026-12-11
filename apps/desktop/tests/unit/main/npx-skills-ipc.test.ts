/**
 * @vitest-environment node
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IPC_CHANNELS } from "@prompthub/shared/constants/ipc-channels";
import type {
  ExportNpxSkillsLockResult,
  ImportNpxSkillsResult,
  ScanNpxSkillsResult,
} from "@prompthub/shared/types";
import {
  closeDatabase,
  configureRuntimePaths,
  initDatabase,
  resetRuntimePaths,
  SkillDB,
} from "@prompthub/core";

type IpcHandler = (...args: unknown[]) => Promise<unknown>;

const ipcHandlers = new Map<string, IpcHandler>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: IpcHandler) => {
      ipcHandlers.set(channel, handler);
    }),
  },
}));

import { registerSkillNpxHandlers } from "../../../src/main/ipc/skill/npx-skills-handlers";

describe("Desktop IPC npx skills handlers", () => {
  let rootDir: string;
  let skillDb: SkillDB;

  beforeEach(async () => {
    ipcHandlers.clear();
    const rawRootDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "prompthub-desktop-npx-ipc-"),
    );
    rootDir = await fs.realpath(rawRootDir);
    const userDataDir = path.join(rootDir, "user-data");
    await fs.mkdir(userDataDir, { recursive: true });

    configureRuntimePaths({
      userDataPath: userDataDir,
      appDataPath: userDataDir,
      exePath: process.execPath,
      isPackaged: false,
      platform: process.platform,
    });

    const db = initDatabase();
    skillDb = new SkillDB(db);
    registerSkillNpxHandlers({ db: skillDb });
  });

  afterEach(async () => {
    closeDatabase();
    resetRuntimePaths();
    await fs.rm(rootDir, {
      recursive: true,
      force: true,
    });
  });

  it("rejects invalid IPC payloads before touching SQLite or disk", async () => {
    const scanHandler = ipcHandlers.get(IPC_CHANNELS.SKILL_SCAN_NPX_SKILLS)!;
    const importHandler = ipcHandlers.get(IPC_CHANNELS.SKILL_IMPORT_NPX_SKILLS)!;
    const exportHandler = ipcHandlers.get(
      IPC_CHANNELS.SKILL_EXPORT_NPX_SKILLS_LOCK,
    )!;

    await expect(scanHandler(null, "not-an-object")).rejects.toThrow(
      "skill:scanNpxSkills request must be an object",
    );
    await expect(
      scanHandler(null, {
        lockPath: "bad\0path",
      }),
    ).rejects.toThrow("unsafe control characters");

    await expect(
      importHandler(null, {
        strategy: "destroy",
      }),
    ).rejects.toThrow("strategy must be skip, overwrite, or rename");
    await expect(
      importHandler(null, {
        includeRemote: "yes",
      }),
    ).rejects.toThrow("includeRemote must be a boolean");
    await expect(
      importHandler(null, {
        skillNames: [123],
      }),
    ).rejects.toThrow("skillNames entries must be non-empty strings");
    await expect(
      importHandler(null, {
        skillNames: [],
      }),
    ).rejects.toThrow("skillNames must contain at least one entry");
    await expect(
      importHandler(null, {
        entryIds: [],
      }),
    ).rejects.toThrow("entryIds must contain at least one entry");
    await expect(
      importHandler(null, {
        entryIds: [""],
      }),
    ).rejects.toThrow("entryIds entries must be non-empty strings");
    await expect(
      importHandler(null, {
        entryIds: ["bad\0entry-id"],
      }),
    ).rejects.toThrow("entryIds entries must not contain control characters");
    await expect(
      importHandler(null, {
        entryIds: "not-an-array",
      }),
    ).rejects.toThrow("entryIds must be an array of strings");

    await expect(exportHandler(null, [])).rejects.toThrow(
      "skill:exportNpxSkillsLock request must be an object",
    );
    await expect(
      exportHandler(null, {
        skillNames: [],
      }),
    ).rejects.toThrow("skillNames must contain at least one entry");
    await expect(
      exportHandler(null, {
        skillIds: [],
      }),
    ).rejects.toThrow("skillIds must contain at least one entry");
    await expect(
      exportHandler(null, {
        overwrite: "true",
      }),
    ).rejects.toThrow("overwrite must be a boolean");
    await expect(
      exportHandler(null, {
        outputPath: "bad\0file.json",
      }),
    ).rejects.toThrow("unsafe control characters");

    expect(skillDb.getAll().length).toBe(0);
  });

  it("runs scan, dryRun, managed import, and reverse lockfile export through IPC", async () => {
    const projectDir = path.join(rootDir, "project");
    const skillDir = path.join(projectDir, ".agents", "skills", "ipc-demo");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      "---\nname: ipc-demo\ndescription: IPC demo skill\nversion: 1.0.0\n---\nHello IPC\n",
      "utf8",
    );
    const lockPath = path.join(projectDir, "skills-lock.json");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: {
          "ipc-demo": {
            source: "acme/ipc-skills",
            sourceType: "github",
          },
        },
      }),
      "utf8",
    );

    const scanHandler = ipcHandlers.get(IPC_CHANNELS.SKILL_SCAN_NPX_SKILLS)!;
    const importHandler = ipcHandlers.get(IPC_CHANNELS.SKILL_IMPORT_NPX_SKILLS)!;
    const exportHandler = ipcHandlers.get(
      IPC_CHANNELS.SKILL_EXPORT_NPX_SKILLS_LOCK,
    )!;

    const scanResult = (await scanHandler(null, {
      lockPath,
      includeGlobal: false,
    })) as ScanNpxSkillsResult;
    expect(scanResult.summary.total).toBe(1);
    expect(scanResult.entries[0]?.name).toBe("ipc-demo");
    expect(scanResult.entries[0]?.conflictStatus).toBe("new");

    const dryRunResult = (await importHandler(null, {
      lockPath,
      includeGlobal: false,
      dryRun: true,
    })) as ImportNpxSkillsResult;
    expect(dryRunResult.dryRun).toBe(true);
    expect(dryRunResult.summary.imported).toBe(1);
    expect(skillDb.getAll().length).toBe(0);

    const importResult = (await importHandler(null, {
      lockPath,
      includeGlobal: false,
      strategy: "skip",
    })) as ImportNpxSkillsResult;
    expect(importResult.summary.imported).toBe(1);
    expect(skillDb.getByName("ipc-demo")).not.toBeNull();

    const exportPath = path.join(rootDir, "out-skills-lock.json");
    const exportResult = (await exportHandler(null, {
      skillNames: ["ipc-demo"],
      outputPath: exportPath,
    })) as ExportNpxSkillsLockResult;
    expect(exportResult.exportedCount).toBe(1);
    expect(exportResult.outputPath).toBe(exportPath);
    expect(exportResult.document.skills["ipc-demo"]?.sourceType).toBe("github");
    expect(exportResult.document.skills["ipc-demo"]?.computedHash).toMatch(
      /^[a-f0-9]{64}$/u,
    );
  });

  it("strips invalid computedHash and unvalidated fields from skill:scanNpxSkills full IPC response without echo", async () => {
    const projectDir = path.join(rootDir, "invalid-hash-project");
    await fs.mkdir(projectDir, { recursive: true });
    const lockPath = path.join(projectDir, "skills-lock.json");
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        version: 1,
        skills: {
          "broken-hash-skill": {
            source: "acme/skills",
            sourceType: "github",
            computedHash: "QA_INVALID_HASH",
          },
        },
      }),
      "utf8",
    );

    const scanHandler = ipcHandlers.get(IPC_CHANNELS.SKILL_SCAN_NPX_SKILLS)!;
    const response = (await scanHandler(null, {
      lockPath,
      includeGlobal: false,
    })) as ScanNpxSkillsResult;

    expect(response.summary.invalidCount).toBe(1);
    expect(response.entries[0]?.availability).toBe("invalid");
    expect(response.entries[0]?.computedHash).toBeUndefined();
    expect(JSON.stringify(response).toLowerCase()).not.toContain(
      "qa_invalid_hash",
    );
  });

  it("imports only the single selected entryId via IPC when two lockfiles contain same-named demo skills", async () => {
    const lockADir = path.join(rootDir, "lock-a");
    const lockADemoDir = path.join(lockADir, ".agents", "skills", "demo");
    await fs.mkdir(lockADemoDir, { recursive: true });
    await fs.writeFile(
      path.join(lockADemoDir, "SKILL.md"),
      "---\nname: demo\ndescription: Demo from lock A\nversion: 1.0.0\n---\nLock A body\n",
      "utf8",
    );
    const lockAPath = path.join(lockADir, "skills-lock.json");
    await fs.writeFile(
      lockAPath,
      JSON.stringify({
        version: 1,
        skills: {
          demo: {
            source: "acme/lock-a",
            sourceType: "github",
          },
        },
      }),
      "utf8",
    );

    const lockBDir = path.join(rootDir, "lock-b");
    const lockBDemoDir = path.join(lockBDir, ".agents", "skills", "demo");
    await fs.mkdir(lockBDemoDir, { recursive: true });
    await fs.writeFile(
      path.join(lockBDemoDir, "SKILL.md"),
      "---\nname: demo\ndescription: Demo from lock B\nversion: 1.0.0\n---\nLock B body\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(lockBDir, "skills-lock.json"),
      JSON.stringify({
        version: 1,
        skills: {
          demo: {
            source: "acme/lock-b",
            sourceType: "github",
          },
        },
      }),
      "utf8",
    );

    const scanHandler = ipcHandlers.get(IPC_CHANNELS.SKILL_SCAN_NPX_SKILLS)!;
    const importHandler = ipcHandlers.get(IPC_CHANNELS.SKILL_IMPORT_NPX_SKILLS)!;

    const scanResult = (await scanHandler(null, {
      lockPath: lockAPath,
      projectDir: lockBDir,
      includeGlobal: false,
    })) as ScanNpxSkillsResult;
    expect(scanResult.entries.length).toBe(2);

    const lockAEntry = scanResult.entries.find(
      (entry) => entry.lockFilePath === lockAPath,
    );
    expect(lockAEntry).toBeDefined();

    const importResult = (await importHandler(null, {
      lockPath: lockAPath,
      projectDir: lockBDir,
      includeGlobal: false,
      entryIds: [lockAEntry!.entryId],
      strategy: "rename",
    })) as ImportNpxSkillsResult;

    expect(importResult.summary.total).toBe(1);
    expect(importResult.summary.imported).toBe(1);
    expect(importResult.items[0]?.entryId).toBe(lockAEntry!.entryId);
    expect(skillDb.getAll().length).toBe(1);
    expect(skillDb.getByName("demo")?.description).toBe("Demo from lock A");
    expect(skillDb.getByName("demo-2")).toBeNull();
  });
});
