import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  configureRuntimePaths,
  resetRuntimePaths,
} from "../src/runtime-paths";
import {
  writeCanonicalStorageAuthority,
  writeRuntimeLayoutState,
} from "../src";
import { CoreMcpError, CoreMcpLibraryService } from "../src/mcp-library";
import { readMcpTargetServers } from "../src/mcp-import";
import { withdrawPausedServerFromTarget } from "../src/mcp-pause";
import {
  commitMcpTargetProjection,
  readMcpTargetFileStrictUtf8,
} from "../src/mcp-target-projection";
import { createMcpTestStorage } from "./helpers/mcp-storage";

describe("commitMcpTargetProjection", () => {
  let root: string;
  let targetPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-projection-"));
    targetPath = path.join(root, "agent", "mcp.json");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("publishes, verifies, and persists a changed projection without sidecars", () => {
    const verify = vi.fn(() => {
      expect(fs.readFileSync(targetPath, "utf8")).toBe('{"next":true}\n');
    });
    const persist = vi.fn();

    const result = commitMcpTargetProjection({
      filePath: targetPath,
      previousContent: undefined,
      nextContent: '{"next":true}\n',
      verify,
      persist,
    });

    expect(result).toEqual({ changed: true });
    expect(verify).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledOnce();
    expect(fs.readdirSync(path.dirname(targetPath))).toEqual(["mcp.json"]);
    // Windows does not expose POSIX owner/group permission bits through stat.
    if (process.platform !== "win32") {
      expect(fs.statSync(targetPath).mode & 0o777).toBe(0o600);
    }
  });

  it("verifies and persists an unchanged projection without replacing the file", () => {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, "stable", "utf8");
    const timestamp = new Date("2020-01-02T03:04:05.000Z");
    fs.utimesSync(targetPath, timestamp, timestamp);
    const before = fs.statSync(targetPath);

    const result = commitMcpTargetProjection({
      filePath: targetPath,
      previousContent: "stable",
      nextContent: "stable",
      verify: () => undefined,
      persist: () => undefined,
    });

    const after = fs.statSync(targetPath);
    expect(result).toEqual({ changed: false });
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  it("restores an existing projection when verification fails", () => {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, "original", { encoding: "utf8", mode: 0o640 });
    const originalMode = fs.statSync(targetPath).mode & 0o777;

    expect(() =>
      commitMcpTargetProjection({
        filePath: targetPath,
        previousContent: "original",
        nextContent: "candidate",
        verify: () => {
          throw new Error("verification failed");
        },
        persist: () => undefined,
      }),
    ).toThrow("verification failed");

    expect(fs.readFileSync(targetPath, "utf8")).toBe("original");
    expect(fs.statSync(targetPath).mode & 0o777).toBe(originalMode);
    expect(fs.readdirSync(path.dirname(targetPath))).toEqual(["mcp.json"]);
  });

  it("removes a newly created projection when persistence fails", () => {
    expect(() =>
      commitMcpTargetProjection({
        filePath: targetPath,
        previousContent: undefined,
        nextContent: "candidate",
        verify: () => undefined,
        persist: () => {
          throw new Error("persistence failed");
        },
      }),
    ).toThrow("persistence failed");

    expect(fs.existsSync(targetPath)).toBe(false);
    expect(fs.readdirSync(path.dirname(targetPath))).toEqual([]);
  });

  it("cleans the temporary file when replacement fails before publication", () => {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, "original", "utf8");
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("rename failed");
    });

    expect(() =>
      commitMcpTargetProjection({
        filePath: targetPath,
        previousContent: "original",
        nextContent: "candidate",
        verify: () => undefined,
        persist: () => undefined,
      }),
    ).toThrow("rename failed");

    expect(fs.readFileSync(targetPath, "utf8")).toBe("original");
    expect(fs.readdirSync(path.dirname(targetPath))).toEqual(["mcp.json"]);
  });

  it("closes the temporary descriptor when writing the candidate fails", () => {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, "original", "utf8");
    const write = fs.writeFileSync.bind(fs);
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      if (typeof file === "number") throw new Error("write failed");
      return write(file, data, options);
    });

    expect(() =>
      commitMcpTargetProjection({
        filePath: targetPath,
        previousContent: "original",
        nextContent: "candidate",
        verify: () => undefined,
        persist: () => undefined,
      }),
    ).toThrow("write failed");

    expect(fs.readFileSync(targetPath, "utf8")).toBe("original");
    expect(fs.readdirSync(path.dirname(targetPath))).toEqual(["mcp.json"]);
  });

  it("fails rollback when a new target cannot be removed", () => {
    const remove = fs.rmSync.bind(fs);
    vi.spyOn(fs, "rmSync").mockImplementation((candidate, options) => {
      if (candidate === targetPath) return;
      remove(candidate, options);
    });

    expect(() =>
      commitMcpTargetProjection({
        filePath: targetPath,
        previousContent: undefined,
        nextContent: "candidate",
        verify: () => undefined,
        persist: () => {
          throw new Error("persistence failed");
        },
      }),
    ).toThrow(
      "MCP target update failed (persistence failed) and rollback failed (new target file still exists after rollback)",
    );
  });

  it("fails rollback when restored bytes do not match the original", () => {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, "original", "utf8");
    const read = fs.readFileSync.bind(fs);
    vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (file === targetPath) return "tampered";
      return read(file, options);
    });

    expect(() =>
      commitMcpTargetProjection({
        filePath: targetPath,
        previousContent: "original",
        nextContent: "candidate",
        verify: () => undefined,
        persist: () => {
          throw new Error("persistence failed");
        },
      }),
    ).toThrow(
      "MCP target update failed (persistence failed) and rollback failed (target content differs after rollback)",
    );
  });

  it("reports both the update and rollback errors when restoration fails", () => {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, "original", "utf8");
    const rename = fs.renameSync.bind(fs);
    let renameCount = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
      renameCount += 1;
      if (renameCount === 2) throw "rollback rename failed";
      rename(source, destination);
    });

    expect(() =>
      commitMcpTargetProjection({
        filePath: targetPath,
        previousContent: "original",
        nextContent: "candidate",
        verify: () => undefined,
        persist: () => {
          throw "persistence failed";
        },
      }),
    ).toThrow(
      "MCP target update failed (persistence failed) and rollback failed (rollback rename failed)",
    );

    expect(fs.readFileSync(targetPath, "utf8")).toBe("candidate");
    expect(fs.readdirSync(path.dirname(targetPath))).toEqual(["mcp.json"]);
  });
});

const INVALID_UTF8_TARGET_BYTES = Buffer.concat([
  Buffer.from("{\n  // invalid utf8 byte below: ", "utf8"),
  Buffer.from([0xff, 0xfe]),
  Buffer.from('\n  "mcpServers": {}\n}\n', "utf8"),
]);
const UTF8_BOM_PREFIX = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * 断言给定回调抛出指定错误码的 `CoreMcpError`。
 *
 * @param action - 待执行操作
 * @param expectedCode - 预期错误码
 * @returns 无返回值
 * @throws {Error} 断言不满足时抛出异常
 */
function expectCoreMcpErrorCode(action: () => void, expectedCode: string): void {
  let caught: unknown;
  try {
    action();
  } catch (error: unknown) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(CoreMcpError);
  if (caught instanceof CoreMcpError) {
    expect(caught.code).toBe(expectedCode);
    expect(caught.message).toMatch(/UTF-8/);
  }
}

describe("strict UTF-8 target config reads (fail-closed)", () => {
  let userDataRoot: string;
  let mcpStorage: ReturnType<typeof createMcpTestStorage>;

  beforeEach(() => {
    userDataRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "mcp-strict-utf8-"),
    );
    configureRuntimePaths({ userDataPath: userDataRoot });
    mcpStorage = createMcpTestStorage();
    writeRuntimeLayoutState(userDataRoot);
    writeCanonicalStorageAuthority(userDataRoot, {
      consistencyId: "e".repeat(64),
      operationId: "mcp-strict-utf8-test",
    });
  });

  afterEach(() => {
    mcpStorage.dispose();
    resetRuntimePaths();
    fs.rmSync(userDataRoot, { recursive: true, force: true });
  });

  it("rejects non-UTF-8 target MCP files across apply/remove/pause/import without altering original bytes", () => {
    const service = new CoreMcpLibraryService();
    const server = service.createServer({
      name: "context7",
      displayName: "Context7",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      enabled: true,
    });

    const traeConfigPath = path.join(
      userDataRoot,
      "trae",
      "User",
      "mcp.json",
    );
    fs.mkdirSync(path.dirname(traeConfigPath), { recursive: true });
    fs.writeFileSync(traeConfigPath, INVALID_UTF8_TARGET_BYTES);

    expectCoreMcpErrorCode(() => {
      service.apply({
        target: "trae",
        scope: "global",
        path: traeConfigPath,
        serverIds: [server.id],
      });
    }, "INVALID_TARGET_CONFIG");

    expectCoreMcpErrorCode(() => {
      service.removeFromTarget({
        target: "trae",
        scope: "global",
        path: traeConfigPath,
        serverIds: [server.id],
      });
    }, "INVALID_TARGET_CONFIG");

    expectCoreMcpErrorCode(() => {
      service.removeNamesFromTarget({
        target: "trae",
        scope: "global",
        path: traeConfigPath,
        serverNames: [server.name],
      });
    }, "INVALID_TARGET_CONFIG");

    expect(() =>
      readMcpTargetServers(traeConfigPath, "trae", Date.now()),
    ).toThrow(/UTF-8/);

    const pauseResult = withdrawPausedServerFromTarget(
      {
        id: `trae:global:${traeConfigPath}`,
        target: "trae",
        scope: "global",
        path: traeConfigPath,
        serverIds: [server.id],
        enabled: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      server.name,
    );
    expect(pauseResult.action).toBe("failed");
    expect(pauseResult.reason).toMatch(/UTF-8/);

    expect(fs.readFileSync(traeConfigPath)).toEqual(INVALID_UTF8_TARGET_BYTES);
  });

  it("reads valid UTF-8 target files with BOM without stripping BOM bytes unexpectedly", () => {
    const bomFilePath = path.join(userDataRoot, "bom-mcp.json");
    const body = '{\n  "mcpServers": {}\n}\n';
    fs.writeFileSync(
      bomFilePath,
      Buffer.concat([UTF8_BOM_PREFIX, Buffer.from(body, "utf8")]),
    );

    const decoded = readMcpTargetFileStrictUtf8(bomFilePath);
    expect(decoded).toBe(`\uFEFF${body}`);
  });
});
