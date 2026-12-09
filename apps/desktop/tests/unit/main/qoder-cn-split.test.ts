import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { closeDatabase, initDatabase } from "@prompthub/db";
import { getPlatformById } from "@prompthub/shared/constants/platforms";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  inspectAgentModelConfig,
  updateAgentModelConfig,
} from "../../../src/main/services/agent-model-config";
import { resolveQoderSessionRoots } from "../../../src/main/services/agent-session-qoder";
import { createAgentSessionService } from "../../../src/main/services/agent-session-service";
import { detectInstalledPlatformStates } from "../../../src/main/services/skill-installer-platform";
import {
  getPlatformGlobalRulePath,
  getPlatformRootDir,
  invalidateCustomPathsCache,
} from "../../../src/main/services/skill-installer-utils";
import { enrichBuiltinPlatformPaths } from "../../../src/main/services/trae-codebuddy-platform-helpers";

describe("Qoder & Qoder CN desktop split, detection, sessions, and model config (BACKLOG-14 Wave 3A-3)", () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    closeDatabase();
    invalidateCustomPathsCache();
    await Promise.all(
      tempRoots
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it("detects qoder (qodercli) and qoder-cn (qoderclicn) independently without empty-dir false positives", async () => {
    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "ph-qoder-detect-"),
    );
    tempRoots.push(tempDir);
    initDatabase(path.join(tempDir, "prompthub.db"));
    invalidateCustomPathsCache();

    const intlRoot = path.join(tempDir, ".qoder");
    const cnRoot = path.join(tempDir, ".qoder-cn");
    await fs.mkdir(intlRoot, { recursive: true });
    await fs.mkdir(cnRoot, { recursive: true });

    vi.stubEnv("QODER_CONFIG_DIR", intlRoot);
    vi.stubEnv("QODERCN_CONFIG_DIR", cnRoot);

    // 1. 仅存在空目录且无 CLI 时均报 not-installed（不误报）
    const emptyStates = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(emptyStates.qoder.installState).toBe("not-installed");
    expect(emptyStates["qoder-cn"].installState).toBe("not-installed");

    // 2. 仅检测到 qoderclicn 可执行文件时，qoder-cn 报 cli-only，qoder 仍为 not-installed
    const cnCliOnly = await detectInstalledPlatformStates({
      resolveExecutable: async (candidate) => {
        if (candidate === "qoderclicn") {
          return "/usr/local/bin/qoderclicn";
        }
        return null;
      },
    });
    expect(cnCliOnly["qoder-cn"].installState).toBe("cli-only");
    expect(cnCliOnly.qoder.installState).toBe("not-installed");

    // 3. 写入 qoder 真实配置文件后，qoder 报 installed 且动态解析 context.fileName，qoder-cn 保持独立
    await fs.writeFile(
      path.join(intlRoot, "settings.json"),
      JSON.stringify({ context: { fileName: "INTL_AGENTS.md" } }),
      "utf8",
    );
    const intlInstalled = await detectInstalledPlatformStates({
      resolveExecutable: async () => null,
    });
    expect(intlInstalled.qoder.installState).toBe("installed");
    expect(intlInstalled["qoder-cn"].installState).toBe("not-installed");

    const qoder = getPlatformById("qoder")!;
    const qoderCn = getPlatformById("qoder-cn")!;
    expect(getPlatformRootDir(qoder)).toBe(intlRoot);
    expect(getPlatformRootDir(qoderCn)).toBe(cnRoot);
    expect(getPlatformGlobalRulePath(qoder)).toBe(
      path.join(intlRoot, "INTL_AGENTS.md"),
    );
    expect(getPlatformGlobalRulePath(qoderCn)).toBe(
      path.join(cnRoot, "AGENTS.md"),
    );

    const enrichedIntl = enrichBuiltinPlatformPaths(qoder, intlRoot);
    const enrichedCn = enrichBuiltinPlatformPaths(qoderCn, cnRoot);
    expect(enrichedIntl.resolvedGlobalRulePath).toBe(
      path.join(intlRoot, "INTL_AGENTS.md"),
    );
    expect(enrichedCn.resolvedGlobalRulePath).toBe(
      path.join(cnRoot, "AGENTS.md"),
    );

    // 4. 环境变量指向末级软链或祖先软链时，Desktop getPlatformRootDir 与会话根解析一致回退默认根
    const outsideDir = path.join(tempDir, "outside-target");
    const leafSymlink = path.join(tempDir, "qoder-leaf-link");
    const ancestorSymlink = path.join(tempDir, "qoder-ancestor-link");
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(outsideDir, leafSymlink, "dir");
    await fs.symlink(outsideDir, ancestorSymlink, "dir");
    const nestedAncestorEnv = path.join(ancestorSymlink, "nested-qoder-cn");

    vi.stubEnv("QODER_CONFIG_DIR", leafSymlink);
    vi.stubEnv("QODERCN_CONFIG_DIR", nestedAncestorEnv);
    expect(getPlatformRootDir(qoder)).toBe(path.join(os.homedir(), ".qoder"));
    expect(getPlatformRootDir(qoderCn)).toBe(
      path.join(os.homedir(), ".qoder-cn"),
    );
    const sessionRoots = resolveQoderSessionRoots({
      homeDir: tempDir,
      environment: {
        QODER_CONFIG_DIR: leafSymlink,
        QODERCN_CONFIG_DIR: nestedAncestorEnv,
      },
    });
    expect(sessionRoots.qoder).toBe(path.join(tempDir, ".qoder"));
    expect(sessionRoots.qoderCn).toBe(path.join(tempDir, ".qoder-cn"));
  });

  it("isolates Qoder and Qoder CN sessions and supports qoder-cn model config inspection/updates", async () => {
    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "ph-qoder-sessions-"),
    );
    tempRoots.push(tempDir);

    const intlRoot = path.join(tempDir, ".qoder");
    const cnRoot = path.join(tempDir, ".qoder-cn");
    const intlTranscriptDir = path.join(
      intlRoot,
      "projects",
      "proj-intl",
      "transcript",
    );
    const cnTranscriptDir = path.join(
      cnRoot,
      "projects",
      "proj-cn",
      "transcript",
    );
    await fs.mkdir(intlTranscriptDir, { recursive: true });
    await fs.mkdir(cnTranscriptDir, { recursive: true });

    const makeTranscriptLine = (
      sessionId: string,
      role: "user" | "assistant",
      text: string,
    ) => {
      if (role === "user") {
        return JSON.stringify({
          type: "user",
          sessionId,
          uuid: `${sessionId}-user-1`,
          timestamp: "2026-12-09T10:00:00.000Z",
          cwd: "/workspace/demo",
          message: { role: "user", content: text },
        });
      }
      return JSON.stringify({
        type: "assistant",
        sessionId,
        uuid: `${sessionId}-assistant-1`,
        timestamp: "2026-12-09T10:01:00.000Z",
        cwd: "/workspace/demo",
        message: { role: "assistant", content: [{ type: "text", text }] },
      });
    };

    await fs.writeFile(
      path.join(intlTranscriptDir, "session-1.jsonl"),
      `${makeTranscriptLine("session-1", "user", "International Qoder prompt")}\n${makeTranscriptLine("session-1", "assistant", "Intl reply")}\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(cnTranscriptDir, "session-1.jsonl"),
      `${makeTranscriptLine("session-1", "user", "China Qoder CN prompt")}\n${makeTranscriptLine("session-1", "assistant", "CN reply")}\n`,
      "utf8",
    );

    const sessionService = createAgentSessionService({
      homeDir: tempDir,
      qoderRootDir: intlRoot,
      qoderCnRootDir: cnRoot,
    });
    const intlList = await sessionService.list("qoder", { limit: 20 });
    const cnList = await sessionService.list("qoder-cn", { limit: 20 });

    expect(intlList.agentId).toBe("qoder");
    expect(intlList.sessions).toHaveLength(1);
    expect(intlList.sessions[0].id).toMatch(/^qoder-[a-f0-9]{32}$/);
    expect(intlList.sessions[0].title).toContain("International Qoder prompt");

    expect(cnList.agentId).toBe("qoder-cn");
    expect(cnList.sessions).toHaveLength(1);
    expect(cnList.sessions[0].id).toMatch(/^qoder-cn-[a-f0-9]{32}$/);
    expect(cnList.sessions[0].title).toContain("China Qoder CN prompt");

    // 跨版读取会话 ID 严格隔离
    const cnDetail = await sessionService.read("qoder-cn", cnList.sessions[0].id, {
      limit: 20,
    });
    expect(cnDetail.agentId).toBe("qoder-cn");
    expect(cnDetail.entries).toHaveLength(2);
    await expect(
      sessionService.read("qoder", cnList.sessions[0].id, { limit: 20 }),
    ).rejects.toThrow("AGENT_SESSION_NOT_FOUND");

    // qoder-cn 模型配置读写保留其他原生字段
    await fs.writeFile(
      path.join(cnRoot, "settings.json"),
      JSON.stringify({
        context: { fileName: "CN_RULES.md" },
        model: { name: "qwen-max" },
      }),
      "utf8",
    );
    const inspected = await inspectAgentModelConfig({
      agentId: "qoder-cn",
      rootPath: cnRoot,
    });
    expect(inspected).toMatchObject({
      agentId: "qoder-cn",
      adapter: "qoder-settings-v1",
      model: "qwen-max",
      canSetModel: true,
    });
    await updateAgentModelConfig(
      { agentId: "qoder-cn", rootPath: cnRoot, model: "qwen-plus" },
      { backupRoot: path.join(tempDir, "backups") },
    );
    const savedSettings = JSON.parse(
      await fs.readFile(path.join(cnRoot, "settings.json"), "utf8"),
    ) as { context: { fileName: string }; model: { name: string } };
    expect(savedSettings).toEqual({
      context: { fileName: "CN_RULES.md" },
      model: { name: "qwen-plus" },
    });
  });
});
