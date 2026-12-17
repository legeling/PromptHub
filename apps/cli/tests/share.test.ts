import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeDatabase,
  CorePluginLibraryService,
  createCommunityShareLocalStore,
  EXIT_CODES,
  getImagesDir,
  initDatabase,
  resetRuntimePaths,
  SkillDB,
} from "@prompthub/core";

import { execCli, makeTempRoot, withDataDir } from "./helpers/cli-harness";

const TEST_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

interface RecordedRequest {
  method: string;
  url: string;
  authorization?: string;
  body: Record<string, unknown> | null;
}

interface MockShareRecord {
  shareId: string;
  kind: string;
  token: string;
  version: number;
  body: Record<string, unknown>;
}

interface MockCommunityServer {
  baseUrl: string;
  requests: RecordedRequest[];
  records: Map<string, MockShareRecord>;
  setPostBarrier: (expectedCount: number, timeoutMs?: number) => void;
  close: () => Promise<void>;
}

async function startMockCommunityServer(): Promise<MockCommunityServer> {
  const requests: RecordedRequest[] = [];
  const records = new Map<string, MockShareRecord>();
  let seq = 0;
  let barrierExpected = 0;
  let barrierWaiters: Array<() => void> = [];
  let barrierTimer: ReturnType<typeof setTimeout> | null = null;

  const releaseBarrier = (): void => {
    if (barrierTimer !== null) {
      clearTimeout(barrierTimer);
      barrierTimer = null;
    }
    const waiters = barrierWaiters;
    barrierWaiters = [];
    barrierExpected = 0;
    for (const resolve of waiters) {
      resolve();
    }
  };

  const awaitPostBarrierIfConfigured = async (): Promise<void> => {
    if (barrierExpected <= 1) {
      return;
    }
    await new Promise<void>((resolve) => {
      barrierWaiters.push(resolve);
      if (barrierWaiters.length >= barrierExpected) {
        releaseBarrier();
      }
    });
  };

  const nextShareId = (): string => {
    seq += 1;
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    let suffix = "";
    let n = seq;
    for (let i = 0; i < 6; i += 1) {
      suffix = alphabet[n % alphabet.length] + suffix;
      n = Math.floor(n / alphabet.length);
    }
    return `clishr${suffix}`;
  };

  let baseUrl = "";
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody =
      rawBody.trim().length > 0
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : null;
    const method = req.method ?? "GET";
    const reqUrl = req.url ?? "/";
    const authorization = req.headers.authorization;
    requests.push({ method, url: reqUrl, authorization, body: parsedBody });

    const createMatch = /^\/v1\/community\/shares\/(prompt|mcp|rule|skill|plugin)$/u.exec(
      reqUrl,
    );
    if (method === "POST" && createMatch && parsedBody) {
      await awaitPostBarrierIfConfigured();
      const kind = createMatch[1];
      const shareId = nextShareId();
      const token = `secret-manage-token-${shareId}`;
      const now = new Date().toISOString();
      records.set(shareId, {
        shareId,
        kind,
        token,
        version: 1,
        body: parsedBody,
      });
      res.writeHead(201, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          shareId,
          token,
          version: 1,
          shareUrl: `${baseUrl}/s/${kind}/${shareId}`,
          deepLinkUrl: `prompthub://share/${kind}/${shareId}`,
          createdAt: now,
          updatedAt: now,
        }),
      );
      return;
    }

    const itemMatch =
      /^\/v1\/community\/shares\/(prompt|mcp|rule|skill|plugin)\/([a-z2-7]{12})$/u.exec(
        reqUrl,
      );
    if (itemMatch) {
      const [, kind, shareId] = itemMatch;
      const existing = records.get(shareId);
      if (!existing || existing.kind !== kind) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Share not found" }));
        return;
      }
      if (authorization !== `Bearer ${existing.token}`) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid management token" }));
        return;
      }

      if (method === "PUT" && parsedBody) {
        existing.version += 1;
        existing.body = parsedBody;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            version: existing.version,
            shareUrl: `${baseUrl}/s/${kind}/${shareId}`,
            deepLinkUrl: `prompthub://share/${kind}/${shareId}`,
            updatedAt: new Date().toISOString(),
          }),
        );
        return;
      }

      if (method === "DELETE") {
        records.delete(shareId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ deleted: true }));
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    requests,
    records,
    setPostBarrier: (expectedCount: number, timeoutMs = 1_500) => {
      releaseBarrier();
      barrierExpected = expectedCount;
      if (expectedCount > 1) {
        barrierTimer = setTimeout(() => {
          releaseBarrier();
        }, timeoutMs);
      }
    },
    close: () => {
      releaseBarrier();
      return new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

const CLI_PACKAGE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const CLI_ENTRY_PATH = path.resolve(CLI_PACKAGE_DIR, "src/index.ts");

async function spawnRealCliProcess(
  args: string[],
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
  errorJson: { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--no-deprecation", "--import", "tsx", CLI_ENTRY_PATH, ...args],
      {
        cwd: CLI_PACKAGE_DIR,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env },
      },
    );
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      let json: Record<string, unknown> | null = null;
      let errorJson: {
        error?: { code?: string; message?: string; details?: Record<string, unknown> };
      } | null = null;
      const parseTrailingJson = <T>(text: string): T | null => {
        const start = text.indexOf("{");
        if (start < 0) return null;
        try {
          return JSON.parse(text.slice(start)) as T;
        } catch {
          return null;
        }
      };
      json = parseTrailingJson<Record<string, unknown>>(stdout);
      errorJson = parseTrailingJson<{
        error?: { code?: string; message?: string; details?: Record<string, unknown> };
      }>(stderr);
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        json,
        errorJson,
      });
    });
  });
}

describe("prompthub share CLI", () => {
  const tempDirs: string[] = [];
  let mockServer: MockCommunityServer | null = null;
  let previousShareApiUrl: string | undefined;

  beforeEach(async () => {
    previousShareApiUrl = process.env.PROMPTHUB_COMMUNITY_SHARE_API_URL;
    delete process.env.PROMPTHUB_COMMUNITY_SHARE_API_URL;
    mockServer = await startMockCommunityServer();
  });

  afterEach(async () => {
    if (previousShareApiUrl === undefined) {
      delete process.env.PROMPTHUB_COMMUNITY_SHARE_API_URL;
    } else {
      process.env.PROMPTHUB_COMMUNITY_SHARE_API_URL = previousShareApiUrl;
    }
    if (mockServer !== null) {
      await mockServer.close();
      mockServer = null;
    }
    closeDatabase();
    resetRuntimePaths();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes share in ROOT_HELP and renders SHARE_HELP without initializing SQLite", async () => {
    const root = makeTempRoot(tempDirs, { seedDatabase: false });
    const dbPath = path.join(root, "user-data", "data", "prompthub.db");

    const rootHelp = await execCli(["--help"]);
    expect(rootHelp.exitCode).toBe(0);
    expect(rootHelp.joinedStdout).toContain("share");
    expect(rootHelp.joinedStdout).toContain("prompthub share --help");

    for (const argv of [
      [...withDataDir(root), "share"],
      [...withDataDir(root), "share", "--help"],
      [...withDataDir(root), "share", "-h"],
      [...withDataDir(root), "share", "prompt", "--help"],
      [...withDataDir(root), "share", "list", "-h"],
    ]) {
      const res = await execCli(argv);
      expect(res.exitCode).toBe(0);
      expect(res.joinedStdout).toContain("prompthub share prompt");
      expect(res.joinedStdout).toContain("prompthub share update");
      expect(fs.existsSync(dbPath)).toBe(false);
    }
    expect(mockServer!.requests).toHaveLength(0);
  });

  it("publishes, blocks duplicate, updates, and removes a Prompt with sample media and dry-run", async () => {
    const root = makeTempRoot(tempDirs);

    const created = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Code Review Helper",
      "--description",
      "Structured PR review checklist",
      "--user-prompt",
      "Review the following diff carefully for bugs and edge cases.",
      "--tags",
      "review,engineering",
      "--images",
      "sample.png",
    ]);
    expect(created.exitCode).toBe(0);

    // Seed sample PNG under isolated userData images dir.
    const imagesDir = path.join(root, "user-data", "data", "assets", "images");
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.writeFileSync(path.join(imagesDir, "sample.png"), TEST_PNG_BYTES);

    // Dry-run must perform preflight without sending any HTTP request or writing local store.
    const dryRun = await execCli([
      ...withDataDir(root),
      "share",
      "prompt",
      "Code Review",
      "--dry-run",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.json).toMatchObject({
      dryRun: true,
      kind: "prompt",
      title: "Code Review Helper",
      visibility: "public",
      license: "CC-BY-4.0",
      mediaCount: 1,
      blocked: false,
    });
    expect(mockServer!.requests).toHaveLength(0);

    // One-command publish with zero required extra flags.
    const published = await execCli([
      ...withDataDir(root),
      "share",
      "prompt",
      "Code Review",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(published.exitCode).toBe(0);
    const shareId = published.json.record.shareId as string;
    expect(shareId).toMatch(/^[a-z2-7]{12}$/u);
    expect(published.json.version).toBe(1);
    expect(published.json.record.visibility).toBe("public");
    expect(published.joinedStdout).not.toContain("secret-manage-token-");
    expect(mockServer!.requests).toHaveLength(1);
    expect(mockServer!.requests[0].url).toBe("/v1/community/shares/prompt");
    expect(
      (mockServer!.requests[0].body?.media as Array<{ filename: string }>)
        ?.length,
    ).toBe(1);

    // Duplicate publish must fail closed with CONFLICT and guide user to `share update`.
    const duplicate = await execCli([
      ...withDataDir(root),
      "share",
      "prompt",
      "Code Review Helper",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(duplicate.exitCode).toBe(EXIT_CODES.CONFLICT);
    expect(duplicate.errorJson?.error?.code).toBe("CONFLICT");
    expect(duplicate.errorJson?.error?.message).toContain(
      `prompthub share update ${shareId}`,
    );
    expect(mockServer!.requests).toHaveLength(1);

    // Mutate local prompt and run one-command `share update`.
    const promptId = created.json.id as string;
    const edited = await execCli([
      ...withDataDir(root),
      "prompt",
      "update",
      promptId,
      "--user-prompt",
      "Review the diff for security, performance, and test coverage.",
    ]);
    expect(edited.exitCode).toBe(0);

    const updated = await execCli([
      ...withDataDir(root),
      "share",
      "update",
      shareId,
      "--unlisted",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(updated.exitCode).toBe(0);
    expect(updated.json.version).toBe(2);
    expect(updated.json.record.visibility).toBe("unlisted");
    expect(mockServer!.requests[1].method).toBe("PUT");
    expect(mockServer!.requests[1].body?.visibility).toBe("unlisted");
    expect(
      (mockServer!.requests[1].body?.payload as { content: string }).content,
    ).toContain("security, performance");

    // Origin mismatch on update/remove must fail closed before sending manageToken.
    const mismatch = await execCli([
      ...withDataDir(root),
      "share",
      "remove",
      shareId,
      "--service-url",
      "http://127.0.0.1:9",
    ]);
    expect(mismatch.exitCode).toBe(EXIT_CODES.CONFLICT);
    expect(mismatch.errorJson?.error?.code).toBe("SHARE_ORIGIN_MISMATCH");

    // Remove via `share remove`.
    const removed = await execCli([
      ...withDataDir(root),
      "share",
      "remove",
      shareId,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(removed.exitCode).toBe(0);
    expect(removed.json).toMatchObject({ removed: true, shareId, kind: "prompt" });
    expect(mockServer!.records.has(shareId)).toBe(false);

    const listAfterRemove = await execCli([...withDataDir(root), "share", "list"]);
    expect(listAfterRemove.exitCode).toBe(0);
    expect(listAfterRemove.json.total).toBe(0);
  });

  it("redacts MCP secrets to placeholders before publishing and never leaks raw credentials", async () => {
    const root = makeTempRoot(tempDirs);
    const rawApiKey = "sk-proj-supersecret1234567890abcdef";
    const rawBearer = "Bearer supersecrettokenvalue1234567890";

    const created = await execCli([
      ...withDataDir(root),
      "mcp",
      "create",
      "--name",
      "remote-docs-mcp",
      "--transport",
      "streamable-http",
      "--url",
      "https://api.example.com/mcp",
      "--env",
      JSON.stringify({ OPENAI_API_KEY: rawApiKey }),
      "--headers",
      JSON.stringify({ Authorization: rawBearer, Accept: "application/json" }),
    ]);
    expect(created.exitCode).toBe(0);

    const dryRun = await execCli([
      ...withDataDir(root),
      "share",
      "mcp",
      "remote-docs-mcp",
      "--dry-run",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.json.redactions.length).toBeGreaterThanOrEqual(2);
    expect(dryRun.joinedStdout).not.toContain(rawApiKey);
    expect(dryRun.joinedStdout).not.toContain("supersecrettokenvalue");
    expect(mockServer!.requests).toHaveLength(0);

    const published = await execCli([
      ...withDataDir(root),
      "share",
      "mcp",
      "remote-docs-mcp",
      "--license",
      "MIT",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(published.exitCode).toBe(0);
    expect(published.json.record.kind).toBe("mcp");
    expect(published.json.record.license).toBe("MIT");
    expect(published.joinedStdout).not.toContain(rawApiKey);
    expect(published.joinedStdout).not.toContain("supersecrettokenvalue");

    const sentJson = JSON.stringify(mockServer!.requests[0].body);
    expect(sentJson).not.toContain(rawApiKey);
    expect(sentJson).not.toContain("supersecrettokenvalue");
    expect(sentJson).toContain("${OPENAI_API_KEY}");
  });

  it("publishes and updates both standalone local rule files and workspace rules, and blocks symlinks", async () => {
    const root = makeTempRoot(tempDirs);
    const localRulePath = path.join(root, "typescript-style.mdc");
    fs.writeFileSync(
      localRulePath,
      "# TypeScript Rules\n\nAlways prefer strict types and explicit return values.\n",
      "utf8",
    );

    // Symlink rule file must fail closed.
    const symlinkRulePath = path.join(root, "symlink-rule.md");
    fs.symlinkSync(localRulePath, symlinkRulePath);
    const symlinkRes = await execCli([
      ...withDataDir(root),
      "share",
      "rule",
      symlinkRulePath,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(symlinkRes.exitCode).toBe(EXIT_CODES.CONFLICT);
    expect(symlinkRes.errorJson?.error?.code).toBe("SHARE_SECURITY_BLOCKED");
    expect(mockServer!.requests).toHaveLength(0);

    // Direct local .mdc file publish.
    const filePublish = await execCli([
      ...withDataDir(root),
      "share",
      "rule",
      localRulePath,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(filePublish.exitCode).toBe(0);
    const fileShareId = filePublish.json.record.shareId as string;
    expect(filePublish.json.record.kind).toBe("rule");
    expect(filePublish.json.record.title).toBe("typescript-style");
    expect(
      (mockServer!.requests[0].body?.payload as { targetFormat?: string })
        .targetFormat,
    ).toBe("cursor");

    // Edit local file and run `share update`.
    fs.writeFileSync(
      localRulePath,
      "# TypeScript Rules v2\n\nPrefer immutable records and explicit types.\n",
      "utf8",
    );
    const fileUpdate = await execCli([
      ...withDataDir(root),
      "share",
      "update",
      fileShareId,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(fileUpdate.exitCode).toBe(0);
    expect(fileUpdate.json.version).toBe(2);
    expect(
      (mockServer!.requests[1].body?.payload as { content: string }).content,
    ).toContain("immutable records");

    // Workspace rule publish (create a project rule inside isolated temp root).
    const projectDir = path.join(root, "demo-project");
    fs.mkdirSync(projectDir, { recursive: true });
    const addProject = await execCli([
      ...withDataDir(root),
      "rules",
      "add-project",
      "--name",
      "Demo Workspace",
      "--root-path",
      projectDir,
      "--id",
      "demo-ws",
    ]);
    expect(addProject.exitCode).toBe(0);
    const savedRule = await execCli([
      ...withDataDir(root),
      "rules",
      "save",
      "project:demo-ws",
      "--content",
      "# Demo Workspace Rules\n\nKeep modules small and cohesive.\n",
    ]);
    expect(savedRule.exitCode).toBe(0);

    const wsPublish = await execCli([
      ...withDataDir(root),
      "share",
      "rule",
      "project:demo-ws",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(wsPublish.exitCode).toBe(0);
    expect(wsPublish.json.record.assetId).toBe("project:demo-ws");
  });

  it("auto-selects GitHub vs ZIP for Skills and Plugins, supports local dirs, update, list table, and remove", async () => {
    const root = makeTempRoot(tempDirs);

    // 1. Local Skill directory (ZIP mode).
    const localSkillDir = path.join(root, "my-local-skill");
    fs.mkdirSync(localSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(localSkillDir, "SKILL.md"),
      "---\nname: local-lint-skill\ndescription: Lint helper skill\ntags:\n  - lint\n  - quality\n---\nRun lint checks before commit.\n",
      "utf8",
    );

    const skillZipRes = await execCli([
      ...withDataDir(root),
      "share",
      "skill",
      localSkillDir,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(skillZipRes.exitCode).toBe(0);
    const skillZipShareId = skillZipRes.json.record.shareId as string;
    expect(skillZipRes.json.record.packageSourceMode).toBe("zip");
    const sentZipBase64 = mockServer!.requests[0].body
      ?.packageZipBase64 as string;
    expect(typeof sentZipBase64).toBe("string");
    const zipBytes = Buffer.from(sentZipBase64, "base64");
    const actualSha256 = crypto
      .createHash("sha256")
      .update(zipBytes)
      .digest("hex");
    expect(
      (
        mockServer!.requests[0].body?.payload as {
          packageArchive: { sha256: string };
        }
      ).packageArchive.sha256,
    ).toBe(actualSha256);

    // Update local skill directory and verify re-zipping.
    fs.writeFileSync(
      path.join(localSkillDir, "extra.md"),
      "Additional guidelines.\n",
      "utf8",
    );
    const skillZipUpdate = await execCli([
      ...withDataDir(root),
      "share",
      "update",
      skillZipShareId,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(skillZipUpdate.exitCode).toBe(0);
    expect(skillZipUpdate.json.version).toBe(2);

    // 2. Managed GitHub-sourced Skill (GitHub mode).
    const ghSkillDir = path.join(root, "gh-skill-repo");
    fs.mkdirSync(ghSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(ghSkillDir, "SKILL.md"),
      "---\nname: gh-docs-skill\ndescription: Public GitHub skill\n---\nGuide.\n",
      "utf8",
    );
    // Bootstrap runtime paths & seed managed GitHub skill directly in isolated DB.
    expect(
      (await execCli([...withDataDir(root), "skill", "list"])).exitCode,
    ).toBe(0);
    // Configure runtime paths via execCli data-dir helper is reset after execCli; initialize directly for seeding.
    const { configureRuntimePaths } = await import("@prompthub/core");
    configureRuntimePaths({
      userDataPath: path.join(root, "user-data"),
      exePath: process.execPath,
      isPackaged: false,
      platform: process.platform,
    });
    const db = initDatabase();
    const skillDb = new SkillDB(db);
    skillDb.create({
      name: "gh-docs-skill",
      description: "Public GitHub skill",
      instructions: "Guide.",
      protocol_type: "skill",
      is_favorite: false,
      source_url: "https://github.com/example-org/docs-skill",
      source_branch: "main",
      local_repo_path: ghSkillDir,
      tags: ["docs"],
    });

    // 3. Managed GitHub-sourced Plugin (GitHub mode).
    const ghPluginDir = path.join(root, "gh-plugin-repo");
    fs.mkdirSync(path.join(ghPluginDir, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(ghPluginDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "gh-review-plugin",
        description: "GitHub review plugin",
      }),
      "utf8",
    );
    const pluginService = new CorePluginLibraryService({
      materializePackages: false,
    });
    const nowMs = Date.now();
    pluginService.write({
      kind: "prompthub-plugin-library",
      version: 1,
      updatedAt: new Date(nowMs).toISOString(),
      plugins: [
        {
          id: "plugin-gh-review",
          name: "gh-review-plugin",
          displayName: "GitHub Review Plugin",
          description: "GitHub review plugin",
          author: { name: "Review Author" },
          trustLevel: "community",
          inventory: {
            skills: 0,
            mcpServers: 0,
            apps: 0,
            commands: 0,
            hooks: 0,
            agents: 0,
            assets: 0,
            docs: 1,
            lspServers: 0,
            scripts: 0,
          },
          classification: "bundle",
          repository: "https://github.com/example-org/review-plugin",
          localPackagePath: ghPluginDir,
          tags: ["review"],
          source: {
            kind: "git",
            url: "https://github.com/example-org/review-plugin",
            branch: "main",
          },
          installedAt: nowMs,
          updatedAt: nowMs,
        },
      ],
    });
    closeDatabase();
    resetRuntimePaths();

    const ghSkillRes = await execCli([
      ...withDataDir(root),
      "share",
      "skill",
      "gh-docs-skill",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(ghSkillRes.exitCode).toBe(0);
    expect(ghSkillRes.json.record.packageSourceMode).toBe("github");
    const ghSkillReq = mockServer!.requests[mockServer!.requests.length - 1];
    expect(ghSkillReq.body?.packageZipBase64).toBeUndefined();
    expect(
      (ghSkillReq.body?.payload as { github: { repoUrl: string } }).github
        .repoUrl,
    ).toBe("https://github.com/example-org/docs-skill");

    const ghPluginRes = await execCli([
      ...withDataDir(root),
      "share",
      "plugin",
      "gh-review-plugin",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(ghPluginRes.exitCode).toBe(0);
    expect(ghPluginRes.json.record.packageSourceMode).toBe("github");

    // 4. Local Plugin directory (ZIP mode).
    const localPluginDir = path.join(root, "local-zip-plugin");
    fs.mkdirSync(path.join(localPluginDir, ".claude-plugin"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(localPluginDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "local-zip-plugin",
        description: "Pure local plugin",
      }),
      "utf8",
    );
    const localPluginRes = await execCli([
      ...withDataDir(root),
      "share",
      "plugin",
      localPluginDir,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(localPluginRes.exitCode).toBe(0);
    expect(localPluginRes.json.record.packageSourceMode).toBe("zip");

    // 5. `share list` filtering, table output, quiet mode, and token confidentiality.
    const listAll = await execCli([...withDataDir(root), "share", "list"]);
    expect(listAll.exitCode).toBe(0);
    expect(listAll.json.total).toBe(4);
    expect(listAll.joinedStdout).not.toContain("secret-manage-token-");

    const listPlugins = await execCli([
      ...withDataDir(root),
      "--output",
      "table",
      "share",
      "list",
      "--kind",
      "plugin",
    ]);
    expect(listPlugins.exitCode).toBe(0);
    expect(listPlugins.joinedStdout).toContain("shareId");
    expect(listPlugins.joinedStdout).toContain("GitHub Review Plugin");
    expect(listPlugins.joinedStdout).toContain("local-zip-plugin");
    expect(listPlugins.joinedStdout).not.toContain("local-lint-skill");

    const quietList = await execCli([
      ...withDataDir(root),
      "--quiet",
      "share",
      "list",
    ]);
    expect(quietList.exitCode).toBe(0);
    expect(quietList.joinedStdout).toBe("");

    // Verify secrets/community-shares.json is shared in exact Desktop path with 0600 permissions.
    const storeFile = path.join(
      root,
      "user-data",
      "secrets",
      "community-shares.json",
    );
    expect(fs.existsSync(storeFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(storeFile).mode & 0o777).toBe(0o600);
    }
    const localStore = createCommunityShareLocalStore({
      secretsDir: path.join(root, "user-data", "secrets"),
    });
    expect(localStore.listPublicRecords()).toHaveLength(4);
  });

  it("blocks secrets, ad links, private paths, and symlink packages and validates CLI usage errors", async () => {
    const root = makeTempRoot(tempDirs);

    // 1. Prompt with API key -> SHARE_SECURITY_BLOCKED (exit 4, 0 HTTP calls).
    const secretPrompt = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Leaked Key Prompt",
      "--user-prompt",
      "Use api key sk-proj-1234567890abcdefghij1234 to call API",
    ]);
    expect(secretPrompt.exitCode).toBe(0);
    const blockedPrompt = await execCli([
      ...withDataDir(root),
      "share",
      "prompt",
      "Leaked Key Prompt",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(blockedPrompt.exitCode).toBe(EXIT_CODES.CONFLICT);
    expect(blockedPrompt.errorJson?.error?.code).toBe("SHARE_SECURITY_BLOCKED");
    expect(blockedPrompt.errorJson?.error?.message).toContain("修复建议");

    // 2. Ad link in --title or --description -> SHARE_SECURITY_BLOCKED.
    const cleanPrompt = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Clean Prompt",
      "--user-prompt",
      "Summarize the release notes clearly.",
    ]);
    expect(cleanPrompt.exitCode).toBe(0);
    const adBlocked = await execCli([
      ...withDataDir(root),
      "share",
      "prompt",
      "Clean Prompt",
      "--description",
      "Visit https://spam-promo.example.com for deals",
      "--dry-run",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(adBlocked.exitCode).toBe(EXIT_CODES.CONFLICT);
    expect(adBlocked.errorJson?.error?.code).toBe("SHARE_SECURITY_BLOCKED");

    // 3. Rule file containing local private absolute path -> SHARE_SECURITY_BLOCKED.
    const privateRule = path.join(root, "private-path.md");
    fs.writeFileSync(
      privateRule,
      "Load config from /Users/alice/private-workspace/secrets.yaml\n",
      "utf8",
    );
    const ruleBlocked = await execCli([
      ...withDataDir(root),
      "share",
      "rule",
      privateRule,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(ruleBlocked.exitCode).toBe(EXIT_CODES.CONFLICT);
    expect(ruleBlocked.errorJson?.error?.code).toBe("SHARE_SECURITY_BLOCKED");

    // 4. Skill directory containing .env secret file or symlink -> SHARE_SECURITY_BLOCKED.
    const dirtySkill = path.join(root, "dirty-skill");
    fs.mkdirSync(dirtySkill, { recursive: true });
    fs.writeFileSync(
      path.join(dirtySkill, "SKILL.md"),
      "---\nname: dirty-skill\ndescription: Test\n---\nBody.\n",
      "utf8",
    );
    fs.writeFileSync(path.join(dirtySkill, ".env"), "SECRET=123\n", "utf8");
    const skillBlocked = await execCli([
      ...withDataDir(root),
      "share",
      "skill",
      dirtySkill,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(skillBlocked.exitCode).toBe(EXIT_CODES.CONFLICT);
    expect(skillBlocked.errorJson?.error?.code).toBe("SHARE_SECURITY_BLOCKED");

    // 5. Usage and NOT_FOUND validation checks.
    const badLicense = await execCli([
      ...withDataDir(root),
      "share",
      "prompt",
      "Clean Prompt",
      "--license",
      "GPL-3.0",
    ]);
    expect(badLicense.exitCode).toBe(EXIT_CODES.USAGE);

    const badKind = await execCli([
      ...withDataDir(root),
      "share",
      "list",
      "--kind",
      "unknown",
    ]);
    expect(badKind.exitCode).toBe(EXIT_CODES.USAGE);

    const badShareId = await execCli([
      ...withDataDir(root),
      "share",
      "remove",
      "not-valid-id",
    ]);
    expect(badShareId.exitCode).toBe(EXIT_CODES.USAGE);

    const missingShareId = await execCli([
      ...withDataDir(root),
      "share",
      "update",
      "abcdefghijkl",
    ]);
    expect(missingShareId.exitCode).toBe(EXIT_CODES.NOT_FOUND);

    const conflictingVisibility = await execCli([
      ...withDataDir(root),
      "share",
      "prompt",
      "Clean Prompt",
      "--unlisted",
      "--public",
    ]);
    expect(conflictingVisibility.exitCode).toBe(EXIT_CODES.USAGE);

    expect(mockServer!.requests).toHaveLength(0);
    // Keep getImagesDir reference valid in imports check.
    void getImagesDir;
  });

  it("serializes concurrent multi-process publishes for same and distinct assets without duplicates or lost ledger records", async () => {
    const root = makeTempRoot(tempDirs);
    const sameRulePath = path.join(root, "concurrent-same.mdc");
    const ruleAPath = path.join(root, "concurrent-a.mdc");
    const ruleBPath = path.join(root, "concurrent-b.mdc");
    fs.writeFileSync(sameRulePath, "# Same Rule\nNever duplicate publishes.\n", "utf8");
    fs.writeFileSync(ruleAPath, "# Rule A\nDistinct concurrent rule A.\n", "utf8");
    fs.writeFileSync(ruleBPath, "# Rule B\nDistinct concurrent rule B.\n", "utf8");

    // 1. Two real CLI processes concurrently sharing the SAME rule -> only 1 succeeds, other exits CONFLICT (4)
    mockServer!.setPostBarrier(2, 600);
    const [sameRes1, sameRes2] = await Promise.all([
      spawnRealCliProcess([
        ...withDataDir(root),
        "share",
        "rule",
        sameRulePath,
        "--service-url",
        mockServer!.baseUrl,
      ]),
      spawnRealCliProcess([
        ...withDataDir(root),
        "share",
        "rule",
        sameRulePath,
        "--service-url",
        mockServer!.baseUrl,
      ]),
    ]);
    const sameResults = [sameRes1, sameRes2];
    const sameSucceeded = sameResults.filter((item) => item.exitCode === 0);
    const sameConflicted = sameResults.filter(
      (item) =>
        item.exitCode === EXIT_CODES.CONFLICT &&
        item.errorJson?.error?.code === "CONFLICT",
    );
    expect(sameSucceeded).toHaveLength(1);
    expect(sameConflicted).toHaveLength(1);
    expect(mockServer!.records.size).toBe(1);

    const sameShareId = (
      sameSucceeded[0].json?.record as { shareId: string }
    ).shareId;
    const listAfterSame = await execCli([...withDataDir(root), "share", "list"]);
    expect(listAfterSame.exitCode).toBe(0);
    expect(listAfterSame.json?.total).toBe(1);

    // 2. Two real CLI processes concurrently sharing TWO DISTINCT rules -> both succeed and BOTH remain manageable in ledger
    mockServer!.setPostBarrier(2, 1_500);
    const [distResA, distResB] = await Promise.all([
      spawnRealCliProcess([
        ...withDataDir(root),
        "share",
        "rule",
        ruleAPath,
        "--service-url",
        mockServer!.baseUrl,
      ]),
      spawnRealCliProcess([
        ...withDataDir(root),
        "share",
        "rule",
        ruleBPath,
        "--service-url",
        mockServer!.baseUrl,
      ]),
    ]);
    expect(distResA.exitCode).toBe(0);
    expect(distResB.exitCode).toBe(0);
    expect(mockServer!.records.size).toBe(3);

    const shareIdA = (distResA.json?.record as { shareId: string }).shareId;
    const shareIdB = (distResB.json?.record as { shareId: string }).shareId;
    expect(shareIdA).not.toBe(shareIdB);

    const listAfterDistinct = await execCli([
      ...withDataDir(root),
      "share",
      "list",
    ]);
    expect(listAfterDistinct.exitCode).toBe(0);
    expect(listAfterDistinct.json?.total).toBe(3);
    const listedIds = new Set(
      (listAfterDistinct.json?.items as Array<{ shareId: string }>).map(
        (item) => item.shareId,
      ),
    );
    expect(listedIds).toEqual(new Set([sameShareId, shareIdA, shareIdB]));

    // Every published share must be cleanly removable via its local management token
    for (const shareId of [sameShareId, shareIdA, shareIdB]) {
      const removed = await execCli([
        ...withDataDir(root),
        "share",
        "remove",
        shareId,
        "--service-url",
        mockServer!.baseUrl,
      ]);
      expect(removed.exitCode).toBe(0);
    }
    expect(mockServer!.records.size).toBe(0);
  });

  it("fails before network POST when secrets dir is read-only and preserves metadata overrides on bare share update", async () => {
    const root = makeTempRoot(tempDirs);
    const rulePath = path.join(root, "metadata-rule.mdc");
    fs.writeFileSync(rulePath, "# Metadata Rule v1\nStay consistent.\n", "utf8");

    // 1. Read-only secrets directory must fail with SHARE_LOCAL_STORE_ERROR and zero remote POSTs
    if (process.platform !== "win32") {
      const secretsDir = path.join(root, "user-data", "secrets");
      fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(secretsDir, 0o500);
      try {
        const roResult = await execCli([
          ...withDataDir(root),
          "share",
          "rule",
          rulePath,
          "--service-url",
          mockServer!.baseUrl,
        ]);
        expect(roResult.exitCode).toBe(EXIT_CODES.IO);
        expect(roResult.errorJson?.error?.code).toBe("SHARE_LOCAL_STORE_ERROR");
        expect(mockServer!.records.size).toBe(0);
        expect(mockServer!.requests).toHaveLength(0);
      } finally {
        fs.chmodSync(secretsDir, 0o700);
      }
    }

    // 2. Restoring permissions and retrying creates exactly 1 remote entry
    const pub = await execCli([
      ...withDataDir(root),
      "share",
      "rule",
      rulePath,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(pub.exitCode).toBe(0);
    expect(mockServer!.records.size).toBe(1);
    const shareId = (pub.json?.record as { shareId: string }).shareId;

    // 3. Explicit update sets custom title, description, author, tags, license (v2)
    const updV2 = await execCli([
      ...withDataDir(root),
      "share",
      "update",
      shareId,
      "--title",
      "Custom Rule Title",
      "--description",
      "Explicit custom rule description",
      "--author",
      "Alice",
      "--tags",
      "style,lint",
      "--license",
      "MIT",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(updV2.exitCode).toBe(0);
    expect(updV2.json?.version).toBe(2);

    // 4. Bare `share update <shareId>` without flags must preserve all previously set metadata including description & tags (v3)
    fs.writeFileSync(rulePath, "# Metadata Rule v3\nUpdated rule body.\n", "utf8");
    const updV3 = await execCli([
      ...withDataDir(root),
      "share",
      "update",
      shareId,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(updV3.exitCode).toBe(0);
    expect(updV3.json?.version).toBe(3);

    const remoteBodyV3 = mockServer!.records.get(shareId)?.body;
    expect(remoteBodyV3?.title).toBe("Custom Rule Title");
    expect(remoteBodyV3?.description).toBe("Explicit custom rule description");
    expect(remoteBodyV3?.author).toBe("Alice");
    expect(remoteBodyV3?.license).toBe("MIT");
    expect(remoteBodyV3?.tags).toEqual(["style", "lint"]);

    // 5. Skill manifest license priority and SHARE_HELP license priority documentation
    const mitSkillDir = path.join(root, "mit-declared-skill");
    fs.mkdirSync(mitSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(mitSkillDir, "SKILL.md"),
      "---\nname: mit-declared-skill\ndescription: Skill with MIT license\nlicense: MIT\n---\n# Guide\n",
      "utf8",
    );
    const drySkill = await execCli([
      ...withDataDir(root),
      "share",
      "skill",
      mitSkillDir,
      "--dry-run",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(drySkill.exitCode).toBe(0);
    expect(drySkill.json?.license).toBe("MIT");

    const helpRes = await execCli(["share", "--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout.join("\n")).toContain("优先沿用源包声明");
  });

  it("keeps explicitly cleared description and tags empty on the clearing update and subsequent bare updates across Prompt and Packages", async () => {
    const root = makeTempRoot(tempDirs);

    // 1. Prompt with non-empty source description and 2 source tags
    const createPrompt = await execCli([
      ...withDataDir(root),
      "prompt",
      "create",
      "--title",
      "Clearable Prompt",
      "--description",
      "Source prompt description",
      "--tags",
      "orig1,orig2",
      "--user-prompt",
      "Analyze {{topic}} concisely.",
    ]);
    expect(createPrompt.exitCode).toBe(0);

    const pubPrompt = await execCli([
      ...withDataDir(root),
      "share",
      "prompt",
      "Clearable Prompt",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(pubPrompt.exitCode).toBe(0);
    const promptShareId = (pubPrompt.json?.record as { shareId: string }).shareId;
    expect(mockServer!.records.get(promptShareId)?.body.description).toBe(
      "Source prompt description",
    );
    expect(mockServer!.records.get(promptShareId)?.body.tags).toEqual([
      "orig1",
      "orig2",
    ]);

    // Explicitly clear description and tags -> current PUT must send empty description and empty tags
    const clearPrompt = await execCli([
      ...withDataDir(root),
      "share",
      "update",
      promptShareId,
      "--description",
      "",
      "--tags",
      "",
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(clearPrompt.exitCode).toBe(0);
    expect(mockServer!.records.get(promptShareId)?.body.description).toBe("");
    expect(mockServer!.records.get(promptShareId)?.body.tags).toEqual([]);

    // Subsequent bare update must keep description and tags empty (never resurrect source values)
    const barePrompt = await execCli([
      ...withDataDir(root),
      "share",
      "update",
      promptShareId,
      "--service-url",
      mockServer!.baseUrl,
    ]);
    expect(barePrompt.exitCode).toBe(0);
    expect(mockServer!.records.get(promptShareId)?.body.description).toBe("");
    expect(mockServer!.records.get(promptShareId)?.body.tags).toEqual([]);

    // 2. Local Skill (ZIP) & Local Plugin (GitHub) with source description and tag
    const skillDir = path.join(root, "clearable-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: clearable-skill\ndescription: Source skill description\ntags:\n  - skill-tag\n---\n# Guide\n",
      "utf8",
    );
    const pluginDir = path.join(root, "clearable-plugin");
    fs.mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "clearable-plugin",
        version: "1.0.0",
        description: "Source plugin description",
        tags: ["plugin-tag"],
        repository: "https://github.com/octocat/clearable-plugin",
      }),
      "utf8",
    );

    for (const [kind, dir] of [
      ["skill", skillDir],
      ["plugin", pluginDir],
    ] as const) {
      const pubPkg = await execCli([
        ...withDataDir(root),
        "share",
        kind,
        dir,
        "--service-url",
        mockServer!.baseUrl,
      ]);
      expect(pubPkg.exitCode).toBe(0);
      const pkgShareId = (pubPkg.json?.record as { shareId: string }).shareId;

      const clearPkg = await execCli([
        ...withDataDir(root),
        "share",
        "update",
        pkgShareId,
        "--description",
        "",
        "--tags",
        "",
        "--service-url",
        mockServer!.baseUrl,
      ]);
      expect(clearPkg.exitCode).toBe(0);
      expect(mockServer!.records.get(pkgShareId)?.body.description).toBe("");
      expect(mockServer!.records.get(pkgShareId)?.body.tags).toEqual([]);

      const barePkg = await execCli([
        ...withDataDir(root),
        "share",
        "update",
        pkgShareId,
        "--service-url",
        mockServer!.baseUrl,
      ]);
      expect(barePkg.exitCode).toBe(0);
      expect(mockServer!.records.get(pkgShareId)?.body.description).toBe("");
      expect(mockServer!.records.get(pkgShareId)?.body.tags).toEqual([]);
    }
  });
});
