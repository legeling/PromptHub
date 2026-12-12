/**
 * @vitest-environment node
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentSessionIndexDB } from "@prompthub/db";
import Database from "../../../src/main/database/sqlite";
import { SCHEMA } from "../../../src/main/database/schema";
import {
  CLAUDE_SESSION_MAX_DEPTH,
  deduplicateClaudeSessionFiles,
  extractClaudeProjectLabel,
  safeClaudeSessionFile,
  scanClaudeFiles,
} from "../../../src/main/services/agent-session-claude";
import { createAgentSessionIndexService } from "../../../src/main/services/agent-session-index-service";
import { createAgentSessionService } from "../../../src/main/services/agent-session-service";

const TEMP_DIR_PREFIX = "prompthub-agent-session-claude-";
const CLAUDE_AGENT_ID = "claude";
const CLAUDE_ADAPTER_ID = "claude-jsonl-v1";
const PROJECT_ALPHA = "-Users-sandbox-alpha";
const PROJECT_BETA = "-Users-sandbox-beta";
const UUID_SESSION_ID = "550e8400-e29b-41d4-a716-446655440000";
const ORPHAN_UUID_DIR = "11111111-2222-3333-4444-555555555555";
const UPPERCASE_UUID_DIR = "ABCDEF01-2345-6789-ABCD-EF0123456789";
const CUSTOM_SESSION_ID = "custom-nested-session";
const DEPTH_LIMIT = CLAUDE_SESSION_MAX_DEPTH;
const SCAN_LIMIT_UNDER_TEST = 2;
const LIST_LIMIT = 50;
const FIXED_CLOCK_MS = 1_760_000_000_000;
const OLDER_MTIME = new Date("2026-07-01T10:00:00.000Z");
const NEWER_MTIME = new Date("2026-07-10T10:00:00.000Z");
const TIED_MTIME = new Date("2026-07-12T10:00:00.000Z");

/**
 * 构造一条合法的 Claude Code 用户消息 JSONL 行。
 *
 * @throws {never} 仅序列化基础字段，不会抛出异常。
 */
function buildClaudeUserLine(
  sessionId: string,
  text: string,
  cwd?: string,
): string {
  const payload: Record<string, unknown> = {
    type: "user",
    sessionId,
    timestamp: "2026-07-10T10:00:00.000Z",
    message: {
      role: "user",
      content: text,
    },
  };

  if (cwd) {
    payload.cwd = cwd;
  }

  return `${JSON.stringify(payload)}\n`;
}

/**
 * 在隔离目录的 `~/.claude/projects` 下写入一条 Claude JSONL 测试文件。
 *
 * @throws {Error} 临时目录创建或写入失败时抛出文件系统异常。
 */
async function writeClaudeProjectFile(
  homeDir: string,
  relativeSegments: string[],
  content: string,
  mtime?: Date,
): Promise<string> {
  const targetPath = path.join(
    homeDir,
    ".claude",
    "projects",
    ...relativeSegments,
  );

  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  await fs.writeFile(targetPath, content, "utf8");

  if (mtime) {
    await fs.utimes(targetPath, mtime, mtime);
  }

  return targetPath;
}

describe("Claude Code nested session scanning", () => {
  let homeDir: string;
  let database: Database.Database;
  let index: AgentSessionIndexDB;
  let sessionService: ReturnType<typeof createAgentSessionService>;
  let indexService: ReturnType<typeof createAgentSessionIndexService>;

  beforeEach(async () => {
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), TEMP_DIR_PREFIX));
    database = new Database(path.join(homeDir, "prompthub.db"));
    database.pragma("foreign_keys = ON");
    database.exec(SCHEMA);
    index = new AgentSessionIndexDB(database);
    sessionService = createAgentSessionService({ homeDir });
    indexService = createAgentSessionIndexService({
      index,
      reader: sessionService,
      now: () => FIXED_CLOCK_MS,
    });
  });

  afterEach(async () => {
    database.close();
    await fs.rm(homeDir, { recursive: true, force: true });
  });

  it("discovers, reads, indexes, and deletes 1st-level and 2-to-3-level nested sessions while keeping top-level projectLabel", async () => {
    const topPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "top-session.jsonl"],
      buildClaudeUserLine("top-session", "Top level task"),
      new Date("2026-07-01T00:00:00.000Z"),
    );
    const depth2Path = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "team-a", "sprint-1", "depth2-session.jsonl"],
      buildClaudeUserLine("depth2-session", "Two levels nested task"),
      new Date("2026-07-02T00:00:00.000Z"),
    );
    const depth3Path = await writeClaudeProjectFile(
      homeDir,
      [
        PROJECT_ALPHA,
        "team-a",
        "sprint-1",
        "archive",
        "depth3-session.jsonl",
      ],
      buildClaudeUserLine("depth3-session", "Three levels nested task"),
      new Date("2026-07-03T00:00:00.000Z"),
    );
    const depth3WithCwdPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_BETA, "work", "feature", "branch", "cwd-nested-session.jsonl"],
      buildClaudeUserLine(
        "cwd-nested-session",
        "Nested session with explicit cwd",
        "/workspace/explicit-repo",
      ),
      new Date("2026-07-04T00:00:00.000Z"),
    );

    const liveList = await sessionService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
    });

    expect(liveList.adapter).toBe(CLAUDE_ADAPTER_ID);
    expect(liveList.total).toBe(4);
    expect(liveList.sessions.map((session) => session.id)).toEqual([
      "cwd-nested-session",
      "depth3-session",
      "depth2-session",
      "top-session",
    ]);
    expect(liveList.sessions[0]).toMatchObject({
      id: "cwd-nested-session",
      title: "Nested session with explicit cwd",
      projectLabel: "explicit-repo",
      projectPath: "/workspace/explicit-repo",
      sourcePath: depth3WithCwdPath,
    });
    expect(liveList.sessions[1]).toMatchObject({
      id: "depth3-session",
      title: "Three levels nested task",
      projectLabel: PROJECT_ALPHA,
      projectPath: null,
      sourcePath: depth3Path,
    });
    expect(liveList.sessions[2]).toMatchObject({
      id: "depth2-session",
      title: "Two levels nested task",
      projectLabel: PROJECT_ALPHA,
      projectPath: null,
      sourcePath: depth2Path,
    });
    expect(liveList.sessions[3]).toMatchObject({
      id: "top-session",
      title: "Top level task",
      projectLabel: PROJECT_ALPHA,
      projectPath: null,
      sourcePath: topPath,
    });

    const depth3Detail = await sessionService.read(
      CLAUDE_AGENT_ID,
      "depth3-session",
    );
    expect(depth3Detail.entries).toMatchObject([
      {
        role: "user",
        text: "Three levels nested task",
      },
    ]);

    indexService.setEnabled(CLAUDE_AGENT_ID, true);
    const commitResult = await indexService.refresh(CLAUDE_AGENT_ID);
    expect(commitResult.changedCount).toBe(4);

    const indexedList = await indexService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
      offset: 0,
    });
    expect(indexedList.total).toBe(4);
    expect(indexedList.sessions.map((session) => session.id)).toEqual([
      "cwd-nested-session",
      "depth3-session",
      "depth2-session",
      "top-session",
    ]);
    expect(indexedList.sessions[1]).toMatchObject({
      id: "depth3-session",
      projectLabel: PROJECT_ALPHA,
      projectPath: null,
      sourcePath: depth3Path,
    });
    expect(indexedList.sessions[2]).toMatchObject({
      id: "depth2-session",
      projectLabel: PROJECT_ALPHA,
      projectPath: null,
      sourcePath: depth2Path,
    });

    await indexService.delete(CLAUDE_AGENT_ID, "depth3-session");
    await expect(fs.access(depth3Path)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      sessionService.read(CLAUDE_AGENT_ID, "depth3-session"),
    ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");

    const afterDelete = await indexService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
      offset: 0,
    });
    expect(afterDelete.total).toBe(3);
    expect(afterDelete.sessions.map((session) => session.id)).toEqual([
      "cwd-nested-session",
      "depth2-session",
      "top-session",
    ]);
  });

  it("strictly excludes companion directories, subagents, tool-results, and journal.jsonl at every level", async () => {
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, `${UUID_SESSION_ID}.jsonl`],
      buildClaudeUserLine(UUID_SESSION_ID, "Real UUID session"),
      NEWER_MTIME,
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, UUID_SESSION_ID, "tool-results", "tool-1.jsonl"],
      buildClaudeUserLine("tool-1", "Must exclude tool result"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, UUID_SESSION_ID, "subagents", "agent-a1.jsonl"],
      buildClaudeUserLine("agent-a1", "Must exclude subagent"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [
        PROJECT_ALPHA,
        UUID_SESSION_ID,
        "subagents",
        "workflows",
        "run-1",
        "agent-r1.jsonl",
      ],
      buildClaudeUserLine("agent-r1", "Must exclude workflow subagent"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [
        PROJECT_ALPHA,
        UUID_SESSION_ID,
        "subagents",
        "workflows",
        "run-1",
        "journal.jsonl",
      ],
      buildClaudeUserLine("journal", "Must exclude workflow journal"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, UUID_SESSION_ID, "sidecar-inside-uuid.jsonl"],
      buildClaudeUserLine("sidecar-inside-uuid", "Must exclude UUID child"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, ORPHAN_UUID_DIR, "subagents", "agent-orphan.jsonl"],
      buildClaudeUserLine("agent-orphan", "Must exclude orphan UUID subagent"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, ORPHAN_UUID_DIR, "orphan-nested.jsonl"],
      buildClaudeUserLine("orphan-nested", "Must exclude orphan UUID child"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, UPPERCASE_UUID_DIR, "upper-uuid-child.jsonl"],
      buildClaudeUserLine("upper-uuid-child", "Must exclude uppercase UUID"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "nested-user", ".jsonl"],
      buildClaudeUserLine("empty-stem", "Must ignore empty stem file"),
    );

    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "nested-user", `${CUSTOM_SESSION_ID}.jsonl`],
      buildClaudeUserLine(CUSTOM_SESSION_ID, "Real nested custom session"),
      OLDER_MTIME,
    );
    await writeClaudeProjectFile(
      homeDir,
      [
        PROJECT_ALPHA,
        "nested-user",
        CUSTOM_SESSION_ID,
        "tool-results",
        "custom-tool.jsonl",
      ],
      buildClaudeUserLine("custom-tool", "Must exclude custom tool result"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [
        PROJECT_ALPHA,
        "nested-user",
        CUSTOM_SESSION_ID,
        "subagents",
        "agent-custom.jsonl",
      ],
      buildClaudeUserLine("agent-custom", "Must exclude custom subagent"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [
        PROJECT_ALPHA,
        "nested-user",
        CUSTOM_SESSION_ID,
        "subagents",
        "workflows",
        "run-2",
        "agent-r2.jsonl",
      ],
      buildClaudeUserLine("agent-r2", "Must exclude custom workflow agent"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "nested-user", CUSTOM_SESSION_ID, "sidecar-custom.jsonl"],
      buildClaudeUserLine("sidecar-custom", "Must exclude companion child"),
    );

    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "subagents", "top-subagent.jsonl"],
      buildClaudeUserLine("top-subagent", "Must exclude top subagents dir"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "tool-results", "top-tool.jsonl"],
      buildClaudeUserLine("top-tool", "Must exclude top tool-results dir"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [
        PROJECT_ALPHA,
        "nested-user",
        "subagents",
        "workflows",
        "run-3",
        "agent-r3.jsonl",
      ],
      buildClaudeUserLine("agent-r3", "Must exclude nested subagents dir"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "nested-user", "tool-results", "nested-tool.jsonl"],
      buildClaudeUserLine("nested-tool", "Must exclude nested tool-results"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "journal.jsonl"],
      buildClaudeUserLine("journal", "Must exclude root journal"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "nested-user", "journal.jsonl"],
      buildClaudeUserLine("journal", "Must exclude nested journal"),
    );

    const liveList = await sessionService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
    });
    expect(liveList.total).toBe(2);
    expect(liveList.sessions.map((session) => session.id)).toEqual([
      UUID_SESSION_ID,
      CUSTOM_SESSION_ID,
    ]);

    indexService.setEnabled(CLAUDE_AGENT_ID, true);
    await indexService.refresh(CLAUDE_AGENT_ID);
    const indexedList = await indexService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
      offset: 0,
    });
    expect(indexedList.total).toBe(2);
    expect(indexedList.sessions.map((session) => session.id)).toEqual([
      UUID_SESSION_ID,
      CUSTOM_SESSION_ID,
    ]);

    const excludedIds = [
      "tool-1",
      "agent-a1",
      "agent-r1",
      "journal",
      "sidecar-inside-uuid",
      "agent-orphan",
      "orphan-nested",
      "upper-uuid-child",
      "custom-tool",
      "agent-custom",
      "agent-r2",
      "sidecar-custom",
      "top-subagent",
      "top-tool",
      "agent-r3",
      "nested-tool",
    ];
    for (const excludedId of excludedIds) {
      await expect(
        sessionService.read(CLAUDE_AGENT_ID, excludedId),
      ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");
    }
  });

  it("caps nested recursion at depth 8 and truncates deeper directories safely", async () => {
    const depth8Segments = Array.from(
      { length: DEPTH_LIMIT },
      (_, indexValue) => `d${indexValue + 1}`,
    );
    const depth9Segments = [...depth8Segments, "d9"];

    const depth8Path = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, ...depth8Segments, "at-depth-8.jsonl"],
      buildClaudeUserLine("at-depth-8", "Visible at exact depth limit"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, ...depth9Segments, "at-depth-9.jsonl"],
      buildClaudeUserLine("at-depth-9", "Truncated beyond depth limit"),
    );

    const liveList = await sessionService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
    });
    expect(liveList.total).toBe(1);
    expect(liveList.sessions[0]).toMatchObject({
      id: "at-depth-8",
      projectLabel: PROJECT_ALPHA,
      sourcePath: depth8Path,
    });
    await expect(
      sessionService.read(CLAUDE_AGENT_ID, "at-depth-9"),
    ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");
  });

  it.skipIf(process.platform === "win32")(
    "skips symlink files, symlink directories, and self-referential symlink loops",
    async () => {
      const outsideDir = path.join(homeDir, "outside-claude");
      const outsideFile = path.join(outsideDir, "escaped-session.jsonl");
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.writeFile(
        outsideFile,
        buildClaudeUserLine("escaped-session", "Outside secret session"),
        "utf8",
      );

      const validPath = await writeClaudeProjectFile(
        homeDir,
        [PROJECT_ALPHA, "nested", "valid-session.jsonl"],
        buildClaudeUserLine("valid-session", "Safe regular session"),
      );
      const projectsRoot = path.join(homeDir, ".claude", "projects");
      const projectDir = path.join(projectsRoot, PROJECT_ALPHA);
      const nestedDir = path.join(projectDir, "nested");

      await fs.symlink(
        outsideFile,
        path.join(nestedDir, "linked-file.jsonl"),
      );
      await fs.symlink(
        outsideDir,
        path.join(nestedDir, "linked-outside-dir"),
      );
      await fs.symlink(
        projectDir,
        path.join(nestedDir, "self-loop-dir"),
      );
      await fs.symlink(
        outsideDir,
        path.join(projectsRoot, "linked-project-dir"),
      );

      const liveList = await sessionService.list(CLAUDE_AGENT_ID, {
        limit: LIST_LIMIT,
      });
      expect(liveList.total).toBe(1);
      expect(liveList.sessions[0]).toMatchObject({
        id: "valid-session",
        sourcePath: validPath,
      });
      await expect(
        sessionService.read(CLAUDE_AGENT_ID, "linked-file"),
      ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");
      await expect(
        sessionService.read(CLAUDE_AGENT_ID, "escaped-session"),
      ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");
    },
  );

  it("handles duplicate session ids deterministically across list, read, index refresh, and delete", async () => {
    const olderDupPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "a-older", "dup-diff-ts.jsonl"],
      buildClaudeUserLine("dup-diff-ts", "Older duplicate copy"),
      OLDER_MTIME,
    );
    const newerDupPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "z-newer", "dup-diff-ts.jsonl"],
      buildClaudeUserLine("dup-diff-ts", "Newer duplicate copy"),
      NEWER_MTIME,
    );
    const tieZPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "z-branch", "dup-same-ts.jsonl"],
      buildClaudeUserLine("dup-same-ts", "Lexicographically later copy"),
      TIED_MTIME,
    );
    const tieAPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "a-branch", "dup-same-ts.jsonl"],
      buildClaudeUserLine("dup-same-ts", "Lexicographically earlier copy"),
      TIED_MTIME,
    );
    const survivorPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "keep", "survivor.jsonl"],
      buildClaudeUserLine("survivor", "Must survive duplicate deletion"),
      OLDER_MTIME,
    );

    const liveList = await sessionService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
    });
    expect(liveList.total).toBe(3);
    expect(liveList.sessions.map((session) => session.id)).toEqual([
      "dup-same-ts",
      "dup-diff-ts",
      "survivor",
    ]);
    expect(liveList.sessions[0]).toMatchObject({
      id: "dup-same-ts",
      title: "Lexicographically earlier copy",
      sourcePath: tieAPath,
      projectLabel: PROJECT_ALPHA,
    });
    expect(liveList.sessions[1]).toMatchObject({
      id: "dup-diff-ts",
      title: "Newer duplicate copy",
      sourcePath: newerDupPath,
      projectLabel: PROJECT_ALPHA,
    });

    const readSameTs = await sessionService.read(
      CLAUDE_AGENT_ID,
      "dup-same-ts",
    );
    expect(readSameTs.entries[0]?.text).toBe("Lexicographically earlier copy");

    const readDiffTs = await sessionService.read(
      CLAUDE_AGENT_ID,
      "dup-diff-ts",
    );
    expect(readDiffTs.entries[0]?.text).toBe("Newer duplicate copy");

    indexService.setEnabled(CLAUDE_AGENT_ID, true);
    const commitResult = await indexService.refresh(CLAUDE_AGENT_ID);
    expect(commitResult.changedCount).toBe(3);

    const indexedList = await indexService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
      offset: 0,
    });
    expect(indexedList.total).toBe(3);
    expect(indexedList.sessions[0]).toMatchObject({
      id: "dup-same-ts",
      title: "Lexicographically earlier copy",
      sourcePath: tieAPath,
      projectLabel: PROJECT_ALPHA,
    });
    expect(indexedList.sessions[1]).toMatchObject({
      id: "dup-diff-ts",
      title: "Newer duplicate copy",
      sourcePath: newerDupPath,
      projectLabel: PROJECT_ALPHA,
    });

    await indexService.delete(CLAUDE_AGENT_ID, "dup-diff-ts");
    await expect(fs.access(olderDupPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(fs.access(newerDupPath)).rejects.toMatchObject({
      code: "ENOENT",
    });

    await indexService.delete(CLAUDE_AGENT_ID, "dup-same-ts");
    await expect(fs.access(tieAPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(fs.access(tieZPath)).rejects.toMatchObject({
      code: "ENOENT",
    });

    await expect(fs.access(survivorPath)).resolves.toBeUndefined();
    await indexService.refresh(CLAUDE_AGENT_ID);
    const afterCleanup = await indexService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
      offset: 0,
    });
    expect(afterCleanup.total).toBe(1);
    expect(afterCleanup.sessions[0]?.id).toBe("survivor");
  });

  it("enforces maxFiles scan limit without counting excluded companion or journal files", async () => {
    const projectsRoot = path.join(homeDir, ".claude", "projects");

    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "first.jsonl"],
      buildClaudeUserLine("first", "First valid session"),
      OLDER_MTIME,
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "nested", "second.jsonl"],
      buildClaudeUserLine("second", "Second valid session"),
      NEWER_MTIME,
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "journal.jsonl"],
      buildClaudeUserLine("journal", "Excluded journal"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "subagents", "agent-ignored.jsonl"],
      buildClaudeUserLine("agent-ignored", "Excluded subagent"),
    );

    const withinLimit = await scanClaudeFiles(
      projectsRoot,
      SCAN_LIMIT_UNDER_TEST,
    );
    expect(withinLimit.map((file) => file.id)).toEqual(["second", "first"]);

    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "nested", "deeper", "third.jsonl"],
      buildClaudeUserLine("third", "Third valid session exceeds cap"),
    );

    await expect(
      scanClaudeFiles(projectsRoot, SCAN_LIMIT_UNDER_TEST),
    ).rejects.toThrow("AGENT_SESSION_SCAN_LIMIT");
  });

  it("cancels recursive scanning cleanly when AbortSignal aborts before or during traversal", async () => {
    const projectsRoot = path.join(homeDir, ".claude", "projects");

    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "branch-a", "session-a.jsonl"],
      buildClaudeUserLine("session-a", "Branch A"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "branch-b", "session-b.jsonl"],
      buildClaudeUserLine("session-b", "Branch B"),
    );

    const preAbortedController = new AbortController();
    preAbortedController.abort("already-aborted");

    await expect(
      scanClaudeFiles(
        projectsRoot,
        LIST_LIMIT,
        preAbortedController.signal,
      ),
    ).rejects.toMatchObject({
      name: "AbortError",
      message: "AGENT_SESSION_SCAN_CANCELLED",
    });

    const midScanController = new AbortController();
    const originalReaddir = fs.readdir.bind(fs);
    let readdirCalls = 0;
    const readdirSpy = vi
      .spyOn(fs, "readdir")
      .mockImplementation((...args: Parameters<typeof fs.readdir>) => {
        readdirCalls += 1;
        if (readdirCalls === 2) {
          midScanController.abort("aborted-mid-scan");
        }
        return originalReaddir(...args);
      });

    try {
      await expect(
        scanClaudeFiles(
          projectsRoot,
          LIST_LIMIT,
          midScanController.signal,
        ),
      ).rejects.toMatchObject({
        name: "AbortError",
        message: "AGENT_SESSION_SCAN_CANCELLED",
      });
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it("returns empty array for missing root, rethrows non-ENOENT root errors, and extracts stable projectLabel", async () => {
    const missingRoot = path.join(homeDir, ".claude", "missing-projects");
    await expect(scanClaudeFiles(missingRoot)).resolves.toEqual([]);

    const fileAsRoot = path.join(homeDir, ".claude", "projects-file");
    await fs.mkdir(path.dirname(fileAsRoot), { recursive: true });
    await fs.writeFile(fileAsRoot, "not-a-directory", "utf8");
    await expect(scanClaudeFiles(fileAsRoot)).rejects.toThrow();

    const projectsRoot = path.join(homeDir, ".claude", "projects");
    expect(
      extractClaudeProjectLabel(
        projectsRoot,
        path.join(projectsRoot, PROJECT_ALPHA, "top.jsonl"),
      ),
    ).toBe(PROJECT_ALPHA);
    expect(
      extractClaudeProjectLabel(
        projectsRoot,
        path.join(projectsRoot, PROJECT_ALPHA, "team", "sub", "nested.jsonl"),
      ),
    ).toBe(PROJECT_ALPHA);
    expect(
      extractClaudeProjectLabel(
        projectsRoot,
        path.join(homeDir, "external-dir", "orphan.jsonl"),
      ),
    ).toBe("external-dir");

    const deduplicated = deduplicateClaudeSessionFiles([
      {
        id: "same-id",
        path: path.join(projectsRoot, PROJECT_ALPHA, "a", "same-id.jsonl"),
        projectLabel: PROJECT_ALPHA,
        projectPath: null,
        size: 10,
        updatedAt: 200,
      },
      {
        id: "same-id",
        path: path.join(projectsRoot, PROJECT_ALPHA, "b", "same-id.jsonl"),
        projectLabel: PROJECT_ALPHA,
        projectPath: null,
        size: 10,
        updatedAt: 100,
      },
    ]);
    expect(deduplicated).toHaveLength(1);
    expect(deduplicated[0]?.updatedAt).toBe(200);
  });

  it("protects companion subtree beside journal.jsonl from being scanned, read, or deleted", async () => {
    const userRealPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "real.jsonl"],
      buildClaudeUserLine("real", "User real session"),
      OLDER_MTIME,
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "box", "journal.jsonl"],
      buildClaudeUserLine("journal", "Workflow journal marker"),
      OLDER_MTIME,
    );
    const companionRealPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "box", "journal", "real.jsonl"],
      buildClaudeUserLine("real", "Journal companion child"),
      NEWER_MTIME,
    );

    const liveList = await sessionService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
    });
    expect(liveList.total).toBe(1);
    expect(liveList.sessions[0]).toMatchObject({
      id: "real",
      title: "User real session",
      sourcePath: userRealPath,
      projectLabel: PROJECT_ALPHA,
    });

    const detail = await sessionService.read(CLAUDE_AGENT_ID, "real");
    expect(detail.entries[0]?.text).toBe("User real session");

    indexService.setEnabled(CLAUDE_AGENT_ID, true);
    const commitResult = await indexService.refresh(CLAUDE_AGENT_ID);
    expect(commitResult.changedCount).toBe(1);
    const indexedList = await indexService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
      offset: 0,
    });
    expect(indexedList.sessions[0]).toMatchObject({
      id: "real",
      title: "User real session",
      sourcePath: userRealPath,
    });

    await indexService.delete(CLAUDE_AGENT_ID, "real");
    await expect(fs.access(userRealPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(fs.access(companionRealPath)).resolves.toBeUndefined();
    await expect(
      sessionService.read(CLAUDE_AGENT_ID, "real"),
    ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");
  });

  it("excludes direct subagents, tool-results, UUID, and companion directories directly under projects root", async () => {
    const legitPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "legit-session.jsonl"],
      buildClaudeUserLine("legit-session", "Legitimate project session"),
    );
    const rootSubagentPath = await writeClaudeProjectFile(
      homeDir,
      ["subagents", "workflows", "run-2", "agent-test.jsonl"],
      buildClaudeUserLine("agent-test", "Root level subagent"),
    );
    const rootToolResultPath = await writeClaudeProjectFile(
      homeDir,
      ["tool-results", "result.jsonl"],
      buildClaudeUserLine("result", "Root level tool result"),
    );
    const rootUuidChildPath = await writeClaudeProjectFile(
      homeDir,
      [UUID_SESSION_ID, "direct-uuid-child.jsonl"],
      buildClaudeUserLine("direct-uuid-child", "Root level UUID companion"),
    );
    await writeClaudeProjectFile(
      homeDir,
      ["direct-companion.jsonl"],
      buildClaudeUserLine("direct-companion", "Root level sibling marker"),
    );
    const rootCompanionChildPath = await writeClaudeProjectFile(
      homeDir,
      ["direct-companion", "hidden-child.jsonl"],
      buildClaudeUserLine("hidden-child", "Root level sibling companion"),
    );

    const liveList = await sessionService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
    });
    expect(liveList.total).toBe(1);
    expect(liveList.sessions[0]).toMatchObject({
      id: "legit-session",
      sourcePath: legitPath,
    });

    indexService.setEnabled(CLAUDE_AGENT_ID, true);
    await indexService.refresh(CLAUDE_AGENT_ID);
    const indexedList = await indexService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
      offset: 0,
    });
    expect(indexedList.total).toBe(1);
    expect(indexedList.sessions[0]?.id).toBe("legit-session");

    const excludedRootIds = [
      "agent-test",
      "result",
      "direct-uuid-child",
      "hidden-child",
    ];
    for (const excludedId of excludedRootIds) {
      await expect(
        sessionService.read(CLAUDE_AGENT_ID, excludedId),
      ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");
      await expect(
        sessionService.delete(CLAUDE_AGENT_ID, excludedId),
      ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");
    }

    await expect(fs.access(rootSubagentPath)).resolves.toBeUndefined();
    await expect(fs.access(rootToolResultPath)).resolves.toBeUndefined();
    await expect(fs.access(rootUuidChildPath)).resolves.toBeUndefined();
    await expect(fs.access(rootCompanionChildPath)).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "refuses to scan, read, index, or delete when projects root itself is a symlink",
    async () => {
      const externalProjectsDir = path.join(homeDir, "external-projects-root");
      const externalTopFile = path.join(
        externalProjectsDir,
        PROJECT_ALPHA,
        "ext-top.jsonl",
      );
      const externalNestedFile = path.join(
        externalProjectsDir,
        PROJECT_ALPHA,
        "nested",
        "ext-nested.jsonl",
      );
      await fs.mkdir(path.dirname(externalNestedFile), { recursive: true });
      await fs.writeFile(
        externalTopFile,
        buildClaudeUserLine("ext-top", "External top session"),
        "utf8",
      );
      await fs.writeFile(
        externalNestedFile,
        buildClaudeUserLine("ext-nested", "External nested session"),
        "utf8",
      );

      const claudeConfigDir = path.join(homeDir, ".claude");
      const symlinkedProjectsRoot = path.join(claudeConfigDir, "projects");
      await fs.mkdir(claudeConfigDir, { recursive: true });
      await fs.symlink(externalProjectsDir, symlinkedProjectsRoot);

      const liveList = await sessionService.list(CLAUDE_AGENT_ID, {
        limit: LIST_LIMIT,
      });
      expect(liveList.total).toBe(0);
      expect(liveList.sessions).toEqual([]);

      await expect(
        safeClaudeSessionFile(
          symlinkedProjectsRoot,
          path.join(symlinkedProjectsRoot, PROJECT_ALPHA, "ext-top.jsonl"),
        ),
      ).resolves.toBeNull();

      indexService.setEnabled(CLAUDE_AGENT_ID, true);
      const commitResult = await indexService.refresh(CLAUDE_AGENT_ID);
      expect(commitResult.changedCount).toBe(0);

      await expect(
        sessionService.read(CLAUDE_AGENT_ID, "ext-top"),
      ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");
      await expect(
        sessionService.read(CLAUDE_AGENT_ID, "ext-nested"),
      ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");
      await expect(
        sessionService.delete(CLAUDE_AGENT_ID, "ext-top"),
      ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");
      await expect(
        sessionService.delete(CLAUDE_AGENT_ID, "ext-nested"),
      ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");

      await expect(fs.access(externalTopFile)).resolves.toBeUndefined();
      await expect(fs.access(externalNestedFile)).resolves.toBeUndefined();
    },
  );

  it("filters out jsonl files whose stem does not match isSessionId contract", async () => {
    const validPath = await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "nested", "valid-nested.jsonl"],
      buildClaudeUserLine("valid-nested", "Valid nested session"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "nested", "log.1.jsonl"],
      buildClaudeUserLine("log-1", "Dotted log file must be ignored"),
    );
    await writeClaudeProjectFile(
      homeDir,
      [PROJECT_ALPHA, "nested", "bad space.jsonl"],
      buildClaudeUserLine("bad-space", "Spaced filename must be ignored"),
    );

    const liveList = await sessionService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
    });
    expect(liveList.total).toBe(1);
    expect(liveList.sessions[0]).toMatchObject({
      id: "valid-nested",
      sourcePath: validPath,
    });

    indexService.setEnabled(CLAUDE_AGENT_ID, true);
    const commitResult = await indexService.refresh(CLAUDE_AGENT_ID);
    expect(commitResult.changedCount).toBe(1);
    const indexedList = await indexService.list(CLAUDE_AGENT_ID, {
      limit: LIST_LIMIT,
      offset: 0,
    });
    expect(indexedList.total).toBe(1);
    expect(indexedList.sessions[0]?.id).toBe("valid-nested");
  });
});
