import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CURRENT_DATABASE_SCHEMA_VERSION,
  DatabaseAdapter,
  MCP_PAUSED_SCHEMA_VERSION,
  McpDB,
  migrateMcpServerPaused,
} from "@prompthub/db";
import { MCP_REDACTED_VALUE } from "@prompthub/shared/utils/mcp-config";
import type { McpServerConfig } from "@prompthub/shared/types/mcp";
import {
  CoreMcpLibraryService,
  configureRuntimePaths,
  probeMcpHandshake,
  resetRuntimePaths,
  resolveMcpAddress,
} from "../src";
import type { MarketFetchFn } from "../src/market/market-fetcher";
import { createMcpTestStorage } from "./helpers/mcp-storage";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockMarketFetch(
  fixtures: Record<string, { status: number; body: string }>,
): MarketFetchFn {
  return async (url) => {
    const matched = fixtures[url];
    if (matched === undefined) {
      return {
        ok: false,
        status: 404,
        arrayBuffer: async () => new Uint8Array(0).buffer,
      };
    }
    const bytes = Buffer.from(matched.body, "utf8");
    return {
      ok: matched.status >= 200 && matched.status < 300,
      status: matched.status,
      headers: {
        get: (name: string) => {
          if (name.toLowerCase() === "content-length") {
            return String(bytes.byteLength);
          }
          return null;
        },
      },
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  };
}

afterEach(() => {
  resetRuntimePaths();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("MCP 贴址即装解析器 (resolveMcpAddress)", () => {
  it("支持 GitHub #subdirectory 仓库并提取敏感环境变量与安全摘要", async () => {
    const fetchFn = createMockMarketFetch({
      "https://raw.githubusercontent.com/modelcontextprotocol/servers/main/src/github/package.json":
        {
          status: 200,
          body: JSON.stringify({
            name: "@modelcontextprotocol/server-github",
            description: "GitHub MCP server",
            homepage: "https://api.github.com",
          }),
        },
      "https://raw.githubusercontent.com/modelcontextprotocol/servers/main/src/github/README.md":
        {
          status: 200,
          body: [
            "# GitHub MCP",
            "Set `GITHUB_PERSONAL_ACCESS_TOKEN` and `GITHUB_API_URL`.",
            "```json",
            JSON.stringify({
              mcpServers: {
                github: {
                  command: "npx",
                  args: ["-y", "@modelcontextprotocol/server-github"],
                  env: {
                    GITHUB_PERSONAL_ACCESS_TOKEN: "<YOUR_TOKEN>",
                  },
                },
              },
            }),
            "```",
            "Docs at https://docs.github.com/en/rest",
          ].join("\n"),
        },
    });

    const result = await resolveMcpAddress(
      "https://github.com/modelcontextprotocol/servers#subdirectory=src/github",
      { fetchFn },
    );

    expect(result.sourceKind).toBe("github");
    expect(result.subdirectory).toBe("src/github");
    expect(result.branch).toBe("main");
    expect(result.normalizedPackage).toBe("@modelcontextprotocol/server-github");
    expect(result.draft.transport).toBe("stdio");
    expect(result.draft.command).toBe("npx");
    expect(result.draft.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-github",
    ]);
    const tokenVar = result.envVariables.find(
      (item) => item.name === "GITHUB_PERSONAL_ACCESS_TOKEN",
    );
    expect(tokenVar?.sensitive).toBe(true);
    expect(tokenVar?.required).toBe(true);
    expect(result.safetySummary.commandSummary).toBe(
      "npx -y @modelcontextprotocol/server-github",
    );
    expect(result.safetySummary.externalDomains).toContain("api.github.com");
    expect(result.safetySummary.externalDomains).toContain("docs.github.com");
    expect(result.safetySummary.warnings.length).toBeGreaterThan(0);
  });

  it("支持 GitHub /tree/<branch>/<subdir> Python pyproject.toml 推断 uvx 启动", async () => {
    const fetchFn = createMockMarketFetch({
      "https://raw.githubusercontent.com/acme/mcp-suite/develop/packages/fetch/pyproject.toml":
        {
          status: 200,
          body: [
            "[project]",
            'name = "mcp-server-fetch"',
            'description = "Fetch web content via MCP"',
            "",
            "[project.scripts]",
            'mcp-server-fetch = "mcp_server_fetch:main"',
          ].join("\n"),
        },
    });

    const result = await resolveMcpAddress(
      "https://github.com/acme/mcp-suite/tree/develop/packages/fetch",
      { fetchFn },
    );

    expect(result.sourceKind).toBe("github");
    expect(result.branch).toBe("develop");
    expect(result.subdirectory).toBe("packages/fetch");
    expect(result.draft.command).toBe("uvx");
    expect(result.draft.args).toEqual([
      "--from",
      "git+https://github.com/acme/mcp-suite.git@develop#subdirectory=packages/fetch",
      "mcp-server-fetch",
    ]);
  });

  it("支持 npm scoped 包与 PyPI 包地址解析", async () => {
    const fetchFn = createMockMarketFetch({
      "https://registry.npmjs.org/%40modelcontextprotocol%2Fserver-postgres": {
        status: 200,
        body: JSON.stringify({
          name: "@modelcontextprotocol/server-postgres",
          description: "PostgreSQL MCP server",
          readme: "Provide process.env.POSTGRES_PASSWORD before running.",
        }),
      },
      "https://pypi.org/pypi/mcp-server-git/json": {
        status: 200,
        body: JSON.stringify({
          info: {
            name: "mcp-server-git",
            summary: "Git MCP server",
            description: 'Uses os.getenv("GIT_AUTH_TOKEN") for private repos.',
            home_page: "https://github.com/modelcontextprotocol/servers",
          },
        }),
      },
    });

    const npmResult = await resolveMcpAddress(
      "https://www.npmjs.com/package/@modelcontextprotocol/server-postgres",
      { fetchFn },
    );
    expect(npmResult.sourceKind).toBe("npm");
    expect(npmResult.draft.command).toBe("npx");
    expect(npmResult.draft.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-postgres",
    ]);
    expect(
      npmResult.envVariables.some(
        (item) => item.name === "POSTGRES_PASSWORD" && item.sensitive,
      ),
    ).toBe(true);

    const pypiResult = await resolveMcpAddress(
      "https://pypi.org/project/mcp-server-git/",
      { fetchFn },
    );
    expect(pypiResult.sourceKind).toBe("pypi");
    expect(pypiResult.draft.command).toBe("uvx");
    expect(pypiResult.draft.args).toEqual(["mcp-server-git"]);
    expect(
      pypiResult.envVariables.some(
        (item) => item.name === "GIT_AUTH_TOKEN" && item.sensitive,
      ),
    ).toBe(true);
  });

  it("拒绝非 HTTPS、回环地址与子目录路径穿越", async () => {
    await expect(
      resolveMcpAddress("http://github.com/org/repo"),
    ).rejects.toThrow();
    await expect(
      resolveMcpAddress("https://127.0.0.1/org/repo"),
    ).rejects.toThrow();
    await expect(
      resolveMcpAddress("https://github.com/org/repo#subdirectory=../secret"),
    ).rejects.toThrow();
  });
});

describe("MCP 真实协议握手探活 (probeMcpHandshake)", () => {
  it("通过真实 stdio 子进程完成 initialize + tools/list 握手并返回工具清单与耗时", async () => {
    const mockServerScript = [
      "const readline = require('node:readline');",
      "const rl = readline.createInterface({ input: process.stdin });",
      "rl.on('line', (line) => {",
      "  const req = JSON.parse(line);",
      "  if (req.method === 'initialize') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'mock-stdio-mcp', version: '1.2.3' }, capabilities: { tools: {} } } }) + '\\n');",
      "  } else if (req.method === 'tools/list') {",
      "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'read_file', description: 'Read file content' }, { name: 'list_dir', description: 'List directory entries' }] } }) + '\\n');",
      "  }",
      "});",
    ].join("\n");

    const server: McpServerConfig = {
      id: "mcp-stdio-probe-1",
      name: "mock-stdio-mcp",
      displayName: "Mock Stdio MCP",
      transport: "stdio",
      command: process.execPath,
      args: ["-e", mockServerScript],
      enabled: true,
      source: { type: "manual" },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const result = await probeMcpHandshake(server, { timeoutMs: 4000 });
    expect(result.status).toBe("healthy");
    expect(result.protocolVersion).toBe("2025-06-18");
    expect(result.serverInfo).toEqual({
      name: "mock-stdio-mcp",
      version: "1.2.3",
    });
    expect(result.toolCount).toBe(2);
    expect(result.tools.map((tool) => tool.name)).toEqual([
      "read_file",
      "list_dir",
    ]);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.requiresOAuth).toBe(false);
  });

  it("stdio 子进程卡死超时时正确返回失败并强制回收子进程", async () => {
    const hangingServer: McpServerConfig = {
      id: "mcp-stdio-hang",
      name: "hanging-mcp",
      displayName: "Hanging MCP",
      transport: "stdio",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 10000);"],
      enabled: true,
      source: { type: "manual" },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const result = await probeMcpHandshake(hangingServer, { timeoutMs: 250 });
    expect(result.status).toBe("failed");
    expect(result.errorReason).toContain("超时");
    expect(result.toolCount).toBe(0);
  });

  it("HTTP/SSE 遇到 401 WWW-Authenticate 时准确识别 OAuth 鉴权需求，无需内置代理网关", async () => {
    const server: McpServerConfig = {
      id: "mcp-http-oauth",
      name: "remote-oauth-mcp",
      displayName: "Remote OAuth MCP",
      transport: "streamable-http",
      url: "https://mcp.example.org/v1",
      enabled: true,
      source: { type: "manual" },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const result = await probeMcpHandshake(server, {
      fetchFn: async () =>
        new Response("Unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate":
              'Bearer realm="mcp", resource_metadata="https://mcp.example.org/.well-known/oauth-protected-resource"',
          },
        }),
    });

    expect(result.status).toBe("failed");
    expect(result.requiresOAuth).toBe(true);
    expect(result.oauthChallenge).toContain("Bearer");
    expect(result.errorReason).toContain("401");
  });

  it("HTTP/SSE 正常握手时发送 notifications/initialized、透传 Mcp-Session-Id 并解析 SSE data 帧工具列表", async () => {
    const seenSessionIds: Array<string | null> = [];
    const seenMethods: string[] = [];
    const server: McpServerConfig = {
      id: "mcp-http-sse-ok",
      name: "remote-sse-mcp",
      displayName: "Remote SSE MCP",
      transport: "sse",
      url: "https://mcp.example.org/sse",
      enabled: true,
      source: { type: "manual" },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const result = await probeMcpHandshake(server, {
      fetchFn: async (_url, init) => {
        const headers = new Headers(init.headers);
        seenSessionIds.push(headers.get("Mcp-Session-Id"));
        const body = JSON.parse(String(init.body)) as {
          method: string;
          id?: number;
        };
        seenMethods.push(body.method);
        if (body.method === "initialize") {
          return new Response(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-06-18",
                serverInfo: { name: "remote-sse", version: "2.0.0" },
              },
            })}\n\n`,
            {
              status: 200,
              headers: {
                "Content-Type": "text/event-stream",
                "Mcp-Session-Id": "sess-xyz-99",
              },
            },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [{ name: "remote_search", description: "Search docs" }],
            },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      },
    });

    expect(result.status).toBe("healthy");
    expect(result.serverInfo?.name).toBe("remote-sse");
    expect(result.tools).toEqual([
      { name: "remote_search", description: "Search docs" },
    ]);
    expect(seenMethods).toEqual([
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
    expect(seenSessionIds).toEqual([null, "sess-xyz-99", "sess-xyz-99"]);
  });

  it("长连接 SSE 读到首条匹配响应即主动 cancel 流，不等待 EOF 也不超时", async () => {
    let streamCanceled = false;
    const server: McpServerConfig = {
      id: "mcp-http-sse-keepalive",
      name: "keepalive-sse-mcp",
      displayName: "Keepalive SSE MCP",
      transport: "sse",
      url: "https://mcp.example.org/keepalive-sse",
      enabled: true,
      source: { type: "manual" },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const result = await probeMcpHandshake(server, {
      timeoutMs: 1_500,
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as {
          method: string;
          id?: number;
        };
        if (body.method === "initialize") {
          const encoder = new TextEncoder();
          const persistentStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `event: message\ndata: ${JSON.stringify({
                    jsonrpc: "2.0",
                    id: body.id,
                    result: {
                      protocolVersion: "2025-06-18",
                      capabilities: { tools: {} },
                      serverInfo: { name: "persistent-sse", version: "1.0.0" },
                    },
                  })}\n\n`,
                ),
              );
              // 刻意不调用 controller.close() 模拟永不结束的 SSE 长连接
            },
            cancel() {
              streamCanceled = true;
            },
          });
          return new Response(persistentStream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 204 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "ping" }] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    expect(result.status).toBe("healthy");
    expect(result.serverInfo?.name).toBe("persistent-sse");
    expect(result.toolCount).toBe(1);
    expect(streamCanceled).toBe(true);
  });

  it("HTTP initialize 拒绝非 JSON-RPC 2.0 任意 JSON 响应，且对错误与 oauthChallenge 执行秘钥脱敏", async () => {
    const secretToken = "sk-live-super-secret-987654";
    const server: McpServerConfig = {
      id: "mcp-http-strict",
      name: "strict-http-mcp",
      displayName: "Strict HTTP MCP",
      transport: "streamable-http",
      url: "https://mcp.example.org/strict",
      headers: { Authorization: `Bearer ${secretToken}` },
      enabled: true,
      source: { type: "manual" },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const nonJsonRpcResult = await probeMcpHandshake(server, {
      fetchFn: async () =>
        new Response(JSON.stringify({ ok: true, status: "running" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    expect(nonJsonRpcResult.status).toBe("failed");
    expect(nonJsonRpcResult.errorReason).toContain("JSON-RPC 2.0");

    const oauthLeakResult = await probeMcpHandshake(server, {
      fetchFn: async () =>
        new Response("Unauthorized", {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer error_description="rejected ${secretToken}"`,
          },
        }),
    });
    expect(oauthLeakResult.status).toBe("failed");
    expect(oauthLeakResult.requiresOAuth).toBe(true);
    expect(oauthLeakResult.oauthChallenge).not.toContain(secretToken);
    expect(oauthLeakResult.oauthChallenge).toContain("[REDACTED]");
    expect(oauthLeakResult.errorReason).not.toContain(secretToken);

    const rpcErrLeakResult = await probeMcpHandshake(server, {
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            error: { code: -32000, message: `bad credential ${secretToken}` },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    expect(rpcErrLeakResult.status).toBe("failed");
    expect(rpcErrLeakResult.errorReason).not.toContain(secretToken);
    expect(rpcErrLeakResult.errorReason).toContain("[REDACTED]");
  });

  it("stdio stdout 缓冲超限时立即中止子进程并返回失败", async () => {
    const floodServer: McpServerConfig = {
      id: "mcp-stdio-flood",
      name: "flood-mcp",
      displayName: "Flood MCP",
      transport: "stdio",
      command: process.execPath,
      args: [
        "-e",
        "process.stdout.write('A'.repeat(20000)); setInterval(() => {}, 10000);",
      ],
      enabled: true,
      source: { type: "manual" },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const result = await probeMcpHandshake(floodServer, {
      timeoutMs: 2_000,
      maxBufferBytes: 4_096,
    });
    expect(result.status).toBe("failed");
    expect(result.errorReason).toContain("超过上限");
  });
});

describe("MCP SQLite v10 迁移、贴址安装与全局暂停/恢复", () => {
  it("幂等迁移旧版无 paused 列的 mcp_servers 表并保持历史记录完整", () => {
    const tempDir = createTempDir("prompthub-mcp-v10-");
    const db = new DatabaseAdapter(path.join(tempDir, "legacy.db"));
    db.exec(`
      CREATE TABLE mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        display_name TEXT,
        description TEXT,
        transport TEXT NOT NULL,
        command TEXT,
        args_json TEXT,
        cwd TEXT,
        url TEXT,
        env_json TEXT,
        headers_json TEXT,
        oauth_json TEXT,
        enabled INTEGER NOT NULL,
        tags_json TEXT,
        source_json TEXT NOT NULL,
        current_version INTEGER NOT NULL,
        max_version INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO mcp_servers (
        id, name, transport, command, enabled, source_json,
        current_version, max_version, created_at, updated_at
      ) VALUES (
        'srv-legacy', 'legacy-srv', 'stdio', 'npx', 1, '{"type":"manual"}',
        1, 1, 1700000000000, 1700000000000
      );
    `);

    migrateMcpServerPaused(db);
    migrateMcpServerPaused(db);

    const columns = db
      .prepare("PRAGMA table_info(mcp_servers)")
      .all() as Array<{ name: string }>;
    expect(columns.some((col) => col.name === "paused")).toBe(true);
    const row = db
      .prepare("SELECT paused FROM mcp_servers WHERE id = ?")
      .get("srv-legacy") as { paused: number };
    expect(row.paused).toBe(0);
    expect(MCP_PAUSED_SCHEMA_VERSION).toBe(10);
    expect(CURRENT_DATABASE_SCHEMA_VERSION).toBeGreaterThanOrEqual(
      MCP_PAUSED_SCHEMA_VERSION,
    );
    db.close();
  });

  it("全局暂停撤回 JSON/TOML 激活条目但保留全部绑定与环境变量，恢复后自动重投生效", async () => {
    const userDataDir = createTempDir("prompthub-mcp-pause-userdata-");
    configureRuntimePaths({ userDataPath: userDataDir });
    const storage = createMcpTestStorage();
    const tempDir = userDataDir;
    const db = storage.database;
    try {
      const service = new CoreMcpLibraryService(storage.options);

      const installResult = await service.installResolved(
        {
          draft: {
            name: "github-mcp",
            displayName: "GitHub MCP",
            transport: "stdio",
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-github"],
            enabled: true,
            source: { type: "market", url: "https://github.com/org/repo" },
          },
          envValues: {
            GITHUB_TOKEN: "ghp_super_secret_token_999",
          },
          probeAfterInstall: true,
        },
        {
          probeFn: async (hydrated) => ({
            serverId: hydrated.id,
            serverName: hydrated.name,
            status: "healthy",
            protocolVersion: "2025-06-18",
            tools: [{ name: "get_repo" }],
            toolCount: 1,
            durationMs: 12,
            checkedAt: new Date().toISOString(),
            requiresOAuth: false,
          }),
        },
      );

      expect(installResult.probeResult?.status).toBe("healthy");
      expect(installResult.server.env?.GITHUB_TOKEN).toBe(MCP_REDACTED_VALUE);
      const serverId = installResult.server.id;

      const jsonConfigPath = path.join(tempDir, "claude.json");
      fs.writeFileSync(
        jsonConfigPath,
        JSON.stringify(
          {
            mcpServers: {
              "other-server": { command: "node", args: ["other.js"] },
            },
          },
          null,
          2,
        ),
        "utf8",
      );
      const tomlConfigPath = path.join(tempDir, "codex.toml");
      fs.writeFileSync(
        tomlConfigPath,
        ['[mcp_servers.other_toml]', 'command = "node"', 'args = ["keep.js"]'].join(
          "\n",
        ),
        "utf8",
      );

      service.apply({
        target: "claude",
        scope: "global",
        path: jsonConfigPath,
        serverIds: [serverId],
      });
      service.apply({
        target: "codex",
        scope: "global",
        path: tomlConfigPath,
        serverIds: [serverId],
      });

      const pausedResult = service.setServerPaused(serverId, true);
      expect(pausedResult.paused).toBe(true);
      expect(pausedResult.server.paused).toBe(true);
      expect(pausedResult.retainedBindingCount).toBe(2);
      expect(
        pausedResult.affectedTargets.every((item) => item.action === "withdrawn"),
      ).toBe(true);

      const jsonAfterPause = JSON.parse(
        fs.readFileSync(jsonConfigPath, "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      expect(jsonAfterPause.mcpServers["github-mcp"]).toBeUndefined();
      expect(jsonAfterPause.mcpServers["other-server"]).toBeDefined();

      const tomlAfterPause = fs.readFileSync(tomlConfigPath, "utf8");
      expect(tomlAfterPause).not.toContain("github-mcp");
      expect(tomlAfterPause).toContain("other_toml");

      // 确认 SQLite 绑定与密文凭据原样保留
      const records = new McpDB(db);
      expect(records.bindings().length).toBe(2);
      expect(
        records.bindings().every((binding) => binding.serverIds.includes(serverId)),
      ).toBe(true);

      const syncWhilePaused = service.checkServerTargetSync(serverId);
      expect(
        syncWhilePaused.every((item) => item.status === "skipped-server-disabled"),
      ).toBe(true);

      const resumedResult = service.setServerPaused(serverId, false);
      expect(resumedResult.paused).toBe(false);
      expect(resumedResult.server.paused).not.toBe(true);
      expect(
        resumedResult.affectedTargets.every((item) => item.action === "restored"),
      ).toBe(true);

      const jsonAfterResume = JSON.parse(
        fs.readFileSync(jsonConfigPath, "utf8"),
      ) as { mcpServers: Record<string, { env?: Record<string, string> }> };
      expect(jsonAfterResume.mcpServers["github-mcp"]?.env?.GITHUB_TOKEN).toBe(
        "ghp_super_secret_token_999",
      );
      const tomlAfterResume = fs.readFileSync(tomlConfigPath, "utf8");
      expect(tomlAfterResume).toContain("github-mcp");
      expect(tomlAfterResume).toContain("ghp_super_secret_token_999");
    } finally {
      storage.dispose();
    }
  });
});
