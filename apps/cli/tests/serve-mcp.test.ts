import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "child_process";
import fs from "fs";
import path from "path";

import { afterEach, describe, expect, it } from "vitest";

import { closeDatabase, resetRuntimePaths } from "@prompthub/core";

import { execCli, makeTempRoot, withDataDir } from "./helpers/cli-harness";
import { getCliProcessEntry } from "./helpers/cli-process";

const JSON_RPC_VERSION = "2.0";
const OVERFLOW_ID = "9".repeat(400);
const PROTOCOL_2025 = "2025-03-26";
const LINE_LIMIT_BYTES = 1024 * 1024;
const LINE_LIMIT_EXCEED_BYTES = LINE_LIMIT_BYTES + 4096;
const RESPONSE_TIMEOUT_MS = 10_000;
const PROCESS_EXIT_TIMEOUT_MS = 10_000;

interface StdioMcpClient {
  child: ChildProcessWithoutNullStreams;
  sendRawLine: (line: string) => void;
  sendJson: (payload: Record<string, unknown> | Array<unknown>) => void;
  nextResponse: () => Promise<Record<string, unknown>>;
  nextFrame: () => Promise<unknown>;
  getAllStdoutLines: () => string[];
  getStderrText: () => string;
  waitForExit: () => Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>;
}

/**
 * 拉起真实打包后的 `prompthub serve-mcp` 子进程并封装按行 JSON-RPC 2.0 交互客户端。
 * 任何写到 `stdout` 的非合法 JSON 行都会立即抛出，强校验 `stdout` 纯净度。
 *
 * @param userDataDir - 隔离的 `--data-dir` 路径
 * @returns 可交互的子进程 MCP 客户端句柄
 * @throws {Error} 打包产物入口不可用或响应超时时抛出
 */
function spawnPackagedServeMcp(userDataDir: string): StdioMcpClient {
  const cliEntry = getCliProcessEntry();
  const child = spawn(
    process.execPath,
    [
      cliEntry,
      "--data-dir",
      userDataDir,
      "serve-mcp",
    ],
    {
      stdio: [
        "pipe",
        "pipe",
        "pipe",
      ],
    },
  );

  const stdoutLines: string[] = [];
  const pendingResponses: unknown[] = [];
  const waiters: Array<{
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  let stdoutBuffer = "";
  let stderrText = "";

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");

  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });

  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let newlineIndex = stdoutBuffer.indexOf("\n");

    while (newlineIndex !== -1) {
      const rawLine = stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, "");
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      newlineIndex = stdoutBuffer.indexOf("\n");

      if (rawLine.length === 0) {
        continue;
      }

      stdoutLines.push(rawLine);
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine);
      } catch (error) {
        const failure = new Error(
          `serve-mcp emitted non-JSON line on stdout: ${rawLine} (${String(error)})`,
        );
        while (waiters.length > 0) {
          const waiter = waiters.shift();
          if (waiter) {
            clearTimeout(waiter.timer);
            waiter.reject(failure);
          }
        }
        return;
      }

      const waiter = waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      } else {
        pendingResponses.push(parsed);
      }
    }
  });

  const exitPromise = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once("exit", (code, signal) => {
      resolve({
        code,
        signal,
      });
    });
  });

  const nextFrame = (): Promise<unknown> => {
    const queued = pendingResponses.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for serve-mcp JSON-RPC response (stderr=${stderrText})`,
          ),
        );
      }, RESPONSE_TIMEOUT_MS);

      waiters.push({
        resolve,
        reject,
        timer,
      });
    });
  };

  return {
    child,
    sendRawLine: (line: string) => {
      child.stdin.write(line);
    },
    sendJson: (payload: Record<string, unknown> | Array<unknown>) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },
    nextFrame,
    nextResponse: async () => {
      return (await nextFrame()) as Record<string, unknown>;
    },
    getAllStdoutLines: () => [...stdoutLines],
    getStderrText: () => stderrText,
    waitForExit: () => {
      return Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => {
          setTimeout(() => {
            reject(new Error("Timed out waiting for serve-mcp process to exit"));
          }, PROCESS_EXIT_TIMEOUT_MS);
        }),
      ]);
    },
  };
}

/**
 * 解析 `tools/call` 响应文本块中的 JSON 载荷。
 *
 * @param response - JSON-RPC 2.0 响应帧
 * @returns `isError` 标志与解析后的 JSON 对象
 * @throws {Error} 响应格式非法时抛出
 */
function parseToolPayload(response: Record<string, unknown>): {
  isError: boolean;
  payload: Record<string, unknown>;
} {
  const result = response.result as {
    isError: boolean;
    content: Array<{
      type: string;
      text: string;
    }>;
  };
  return {
    isError: result.isError,
    payload: JSON.parse(result.content[0].text) as Record<string, unknown>,
  };
}

describe("CLI packaged binary prompthub serve-mcp stdio E2E (V073-MCP-SERVER)", () => {
  const tempDirs: string[] = [];
  const activeChildren: ChildProcessWithoutNullStreams[] = [];

  afterEach(() => {
    for (const child of activeChildren.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }

    closeDatabase();
    resetRuntimePaths();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  });

  it("prints serve-mcp help without creating a DB, rejects unknown flags, and keeps prompthub mcp list intact", async () => {
    const root = makeTempRoot(tempDirs, {
      seedDatabase: false,
    });
    const userDataDir = path.join(root, "user-data");
    const cliEntry = getCliProcessEntry();

    const helpOutput = execFileSync(
      process.execPath,
      [
        cliEntry,
        "--data-dir",
        userDataDir,
        "serve-mcp",
        "--help",
      ],
      {
        encoding: "utf8",
      },
    );
    expect(helpOutput).toContain("prompthub [global options] serve-mcp");
    expect(helpOutput).toContain("search_prompts");
    expect(fs.existsSync(path.join(userDataDir, "data", "prompthub.db"))).toBe(
      false,
    );

    const invalidArgRes = await execCli([
      ...withDataDir(root),
      "serve-mcp",
      "--unknown-option",
    ]);
    expect(invalidArgRes.exitCode).toBe(2);

    const seededRoot = makeTempRoot(tempDirs);
    const mcpListRes = await execCli([
      ...withDataDir(seededRoot),
      "mcp",
      "list",
    ]);
    expect(mcpListRes.exitCode).toBe(0);
  });

  it("runs full read-only MCP stdio session, blocks private vault bypass, allows concurrent writes, and exits cleanly on EOF", async () => {
    const root = makeTempRoot(tempDirs);
    const userDataDir = path.join(root, "user-data");
    const baseArgs = withDataDir(root);

    // 1. 准备公开目录、私密根目录、私密子目录与对应 Prompt
    const publicFolderRes = await execCli([
      ...baseArgs,
      "folder",
      "create",
      "--name",
      "Public Docs",
    ]);
    expect(publicFolderRes.exitCode).toBe(0);
    const publicFolderId = publicFolderRes.json.id as string;

    const privateFolderRes = await execCli([
      ...baseArgs,
      "folder",
      "create",
      "--name",
      "Private Vault",
      "--private",
    ]);
    expect(privateFolderRes.exitCode).toBe(0);
    const privateFolderId = privateFolderRes.json.id as string;

    const privateChildRes = await execCli([
      ...baseArgs,
      "folder",
      "create",
      "--name",
      "Private Child",
      "--parent-id",
      privateFolderId,
    ]);
    expect(privateChildRes.exitCode).toBe(0);
    const privateChildId = privateChildRes.json.id as string;

    const publicPromptRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "API Review Helper",
      "--description",
      "Review REST API contracts",
      "--system-prompt",
      "Style={{style|concise|detailed}}",
      "--user-prompt",
      "Inspect {{endpoint}} with clip={{CLIPBOARD}}",
      "--tags",
      "api,review",
      "--folder-id",
      publicFolderId,
      "--variables",
      JSON.stringify([
        {
          name: "endpoint",
          type: "text",
          required: true,
        },
      ]),
    ]);
    expect(publicPromptRes.exitCode).toBe(0);
    const publicPromptId = publicPromptRes.json.id as string;

    const privatePromptRes = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "Top Secret Credential Guide",
      "--user-prompt",
      "DO_NOT_EXPOSE_PRIVATE_DATA",
      "--tags",
      "api,review",
      "--folder-id",
      privateChildId,
    ]);
    expect(privatePromptRes.exitCode).toBe(0);
    const privatePromptId = privatePromptRes.json.id as string;

    // 2. 启动真实打包的 prompthub serve-mcp 子进程
    const client = spawnPackagedServeMcp(userDataDir);
    activeChildren.push(client.child);

    // initialize
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_2025,
      },
    });
    const initRes = await client.nextResponse();
    expect(initRes.id).toBe(1);
    expect(
      (initRes.result as { protocolVersion: string }).protocolVersion,
    ).toBe(PROTOCOL_2025);

    // notifications/initialized（不回包）+ ping
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      method: "notifications/initialized",
    });
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 2,
      method: "ping",
    });
    const pingRes = await client.nextResponse();
    expect(pingRes).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: 2,
      result: {},
    });

    // tools/list（仅 4 个只读工具）
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 3,
      method: "tools/list",
    });
    const toolsRes = await client.nextResponse();
    const tools = (
      toolsRes.result as {
        tools: Array<{ name: string }>;
      }
    ).tools.map((item) => item.name);
    expect(tools).toEqual([
      "search_prompts",
      "get_prompt",
      "render_prompt",
      "list_folders",
    ]);

    // list_folders：仅含公开目录
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 4,
      method: "tools/call",
      params: {
        name: "list_folders",
        arguments: {},
      },
    });
    const foldersPayload = parseToolPayload(await client.nextResponse());
    expect(foldersPayload.isError).toBe(false);
    const folderIds = (
      foldersPayload.payload.folders as Array<{ id: string }>
    ).map((item) => item.id);
    expect(folderIds).toContain(publicFolderId);
    expect(folderIds).not.toContain(privateFolderId);
    expect(folderIds).not.toContain(privateChildId);

    // search_prompts：不含私密目录 Prompt
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 5,
      method: "tools/call",
      params: {
        name: "search_prompts",
        arguments: {
          tags: [
            "review",
          ],
        },
      },
    });
    const searchPayload = parseToolPayload(await client.nextResponse());
    expect(searchPayload.isError).toBe(false);
    expect(searchPayload.payload.total).toBe(1);
    expect(
      (searchPayload.payload.items as Array<{ id: string }>)[0].id,
    ).toBe(publicPromptId);

    // get_prompt 按 ID 直查私密子目录 Prompt -> 统一未找到
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 6,
      method: "tools/call",
      params: {
        name: "get_prompt",
        arguments: {
          id_or_title: privatePromptId,
        },
      },
    });
    const privateGetPayload = parseToolPayload(await client.nextResponse());
    expect(privateGetPayload.isError).toBe(true);
    expect(
      (privateGetPayload.payload.error as { code: string }).code,
    ).toBe("PROMPT_NOT_FOUND");

    // render_prompt 缺必填变量 -> 结构化错误；补齐后正确渲染
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 7,
      method: "tools/call",
      params: {
        name: "render_prompt",
        arguments: {
          id_or_title: publicPromptId,
        },
      },
    });
    const missingRenderPayload = parseToolPayload(await client.nextResponse());
    expect(missingRenderPayload.isError).toBe(true);
    expect(
      (missingRenderPayload.payload.error as { code: string }).code,
    ).toBe("MISSING_REQUIRED_VARIABLES");

    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 8,
      method: "tools/call",
      params: {
        name: "render_prompt",
        arguments: {
          id_or_title: "API Review Helper",
          variables: {
            endpoint: "/v1/prompts",
          },
          clipboard: "GET 200 OK",
        },
      },
    });
    const okRenderPayload = parseToolPayload(await client.nextResponse());
    expect(okRenderPayload.isError).toBe(false);
    expect(okRenderPayload.payload.systemPrompt).toBe("Style=concise");
    expect(okRenderPayload.payload.userPrompt).toBe(
      "Inspect /v1/prompts with clip=GET 200 OK",
    );

    // prompts/list 与 prompts/get
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 9,
      method: "prompts/list",
    });
    const promptsListRes = await client.nextResponse();
    const listedPromptIds = (
      promptsListRes.result as {
        prompts: Array<{ name: string }>;
      }
    ).prompts.map((entry) => entry.name);
    expect(listedPromptIds).toContain(publicPromptId);
    expect(listedPromptIds).not.toContain(privatePromptId);

    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 10,
      method: "prompts/get",
      params: {
        name: publicPromptId,
        arguments: {
          endpoint: "/v1/health",
          style: "detailed",
        },
      },
    });
    const promptGetRes = await client.nextResponse();
    expect(
      (
        promptGetRes.result as {
          messages: Array<{ content: { text: string } }>;
        }
      ).messages.map((item) => item.content.text),
    ).toEqual([
      "Style=detailed",
      "Inspect /v1/health with clip=",
    ]);

    // 畸形 JSON 与超限行 (>1 MiB) 安全返回规范错误且不中断进程
    client.sendRawLine("{bad-json\r\n");
    const parseErrRes = await client.nextResponse();
    expect((parseErrRes.error as { code: number }).code).toBe(-32700);

    client.sendRawLine(`${"z".repeat(LINE_LIMIT_EXCEED_BYTES)}\n`);
    const hugeErrRes = await client.nextResponse();
    expect((hugeErrRes.error as { code: number }).code).toBe(-32600);

    // 3. 在 serve-mcp 长连接存活期间，由另一独立 CLI 进程并发写入新 Prompt，验证零写锁阻塞且立即读到最新数据
    const cliEntry = getCliProcessEntry();
    const createOut = execFileSync(
      process.execPath,
      [
        cliEntry,
        "--data-dir",
        userDataDir,
        "prompt",
        "create",
        "--title",
        "Concurrent Live Write",
        "--user-prompt",
        "Written while serve-mcp was running",
        "--folder-id",
        publicFolderId,
      ],
      {
        encoding: "utf8",
      },
    );
    const createdLive = JSON.parse(createOut) as { id: string };

    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 11,
      method: "tools/call",
      params: {
        name: "get_prompt",
        arguments: {
          id_or_title: createdLive.id,
        },
      },
    });
    const liveReadPayload = parseToolPayload(await client.nextResponse());
    expect(liveReadPayload.isError).toBe(false);
    expect(liveReadPayload.payload.title).toBe("Concurrent Live Write");
    expect(liveReadPayload.payload.userPrompt).toBe(
      "Written while serve-mcp was running",
    );

    // 4. 关闭 stdin (EOF) 优雅退出，退出码为 0，零残留锁文件，stdout 全行皆为 JSON-RPC 2.0
    client.child.stdin.end();
    const exitResult = await client.waitForExit();
    expect(exitResult.code).toBe(0);

    const allStdoutLines = client.getAllStdoutLines();
    expect(allStdoutLines.length).toBeGreaterThanOrEqual(13);
    for (const line of allStdoutLines) {
      const parsed = JSON.parse(line) as { jsonrpc: string };
      expect(parsed.jsonrpc).toBe(JSON_RPC_VERSION);
    }

    const dataDirEntries = fs.readdirSync(path.join(userDataDir, "data"));
    expect(dataDirEntries).not.toContain("prompthub.db.lock");
    expect(dataDirEntries).not.toContain("prompthub.db.clients");
  });

  it("exits cleanly on SIGTERM with zero residual lock files", async () => {
    const root = makeTempRoot(tempDirs);
    const userDataDir = path.join(root, "user-data");

    const client = spawnPackagedServeMcp(userDataDir);
    activeChildren.push(client.child);

    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 1,
      method: "ping",
    });
    const pong = await client.nextResponse();
    expect(pong.id).toBe(1);

    client.child.kill("SIGTERM");
    const exitResult = await client.waitForExit();
    expect(exitResult.code).toBe(0);

    const dataDirEntries = fs.readdirSync(path.join(userDataDir, "data"));
    expect(dataDirEntries).not.toContain("prompthub.db.lock");
    expect(dataDirEntries).not.toContain("prompthub.db.clients");
  });

  it("preserves large numeric IDs on the wire in mixed batches and errors", async () => {
    const root = makeTempRoot(tempDirs);
    const client = spawnPackagedServeMcp(path.join(root, "user-data"));
    activeChildren.push(client.child);

    client.sendRawLine(
      '[{"jsonrpc":"2.0","id":9007199254740993,"method":"ping","params":{"id":42}},' +
        '{"jsonrpc":"2.0","method":"notifications/initialized"},' +
        '{"jsonrpc":"2.0","method":"missing","id":-9007199254740993}]\n',
    );
    client.sendRawLine(
      '{"jsonrpc":"2.0","id":18446744073709551615,"method":"ping"}\n',
    );
    client.sendRawLine(
      '[{"jsonrpc":"2.0","id":' + OVERFLOW_ID + ',"method":"ping"},' +
        '{"jsonrpc":"2.0","id":-0,"method":"ping"}] \t\n',
    );
    client.child.stdin.end();
    await client.nextFrame();
    await client.nextFrame();
    await client.nextFrame();
    expect((await client.waitForExit()).code).toBe(0);

    // nextFrame 已把数字转为 Number，必须对原始 stdout 逐行校验。
    const lines = client.getAllStdoutLines();
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('"id":9007199254740993,"result":{}');
    expect(lines[0]).toContain('"id":-9007199254740993,"error":{"code":-32601,');
    expect(lines[1]).toBe(
      '{"jsonrpc":"2.0","id":18446744073709551615,"result":{}}',
    );
    expect(lines[2]).toContain('"id":null,"error":{"code":-32600,');
    expect(lines[2]).toContain('"id":0,"result":{}');
  });

  it("handles batch arrays, strict tool additionalProperties, strict MCP request ids, and exact 1 MiB CRLF/LF parity in packaged binary", async () => {
    const root = makeTempRoot(tempDirs);
    const userDataDir = path.join(root, "user-data");
    const baseArgs = withDataDir(root);

    const createdPrompt = await execCli([
      ...baseArgs,
      "prompt",
      "create",
      "--title",
      "Batch Spec Check",
      "--user-prompt",
      "Hello {{name:world}}",
      "--tags",
      "Trip",
    ]);
    expect(createdPrompt.exitCode).toBe(0);
    const promptId = createdPrompt.json.id as string;

    const client = spawnPackagedServeMcp(userDataDir);
    activeChildren.push(client.child);

    // 1. 协商 2025-03-26 后发送合法非空批量请求数组
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_2025,
      },
    });
    const initRes = await client.nextResponse();
    expect(
      (initRes.result as { protocolVersion: string }).protocolVersion,
    ).toBe(PROTOCOL_2025);

    client.sendJson([
      {
        jsonrpc: JSON_RPC_VERSION,
        id: "a",
        method: "ping",
      },
      {
        jsonrpc: JSON_RPC_VERSION,
        method: "notifications/initialized",
      },
      {
        jsonrpc: JSON_RPC_VERSION,
        id: "b",
        method: "tools/list",
      },
    ]);
    const batchFrame = (await client.nextFrame()) as Array<{
      id: string;
      result: Record<string, unknown>;
    }>;
    expect(Array.isArray(batchFrame)).toBe(true);
    expect(batchFrame).toHaveLength(2);
    expect(batchFrame[0].id).toBe("a");
    expect(batchFrame[0].result).toEqual({});
    expect(batchFrame[1].id).toBe("b");
    expect(
      (batchFrame[1].result.tools as Array<{ name: string }>).map(
        (tool) => tool.name,
      ),
    ).toEqual([
      "search_prompts",
      "get_prompt",
      "render_prompt",
      "list_folders",
    ]);

    // 纯通知批次不回包，随后立即发送空数组 [] 应只收到 [] 对应的 -32600
    client.sendJson([
      {
        jsonrpc: JSON_RPC_VERSION,
        method: "notifications/initialized",
      },
    ]);
    client.sendJson([]);
    const emptyBatchRes = await client.nextResponse();
    expect(emptyBatchRes.id).toBeNull();
    expect((emptyBatchRes.error as { code: number }).code).toBe(-32600);

    // 2. 四个工具均严格拒绝未声明额外参数 (-32602)
    const unknownCases: Array<{
      name: string;
      arguments: Record<string, unknown>;
      badKey: string;
    }> = [
      {
        name: "search_prompts",
        arguments: {
          tag: "Trip",
        },
        badKey: "tag",
      },
      {
        name: "get_prompt",
        arguments: {
          id_or_title: promptId,
          unknownFlag: true,
        },
        badKey: "unknownFlag",
      },
      {
        name: "render_prompt",
        arguments: {
          id_or_title: promptId,
          extraOption: "x",
        },
        badKey: "extraOption",
      },
      {
        name: "list_folders",
        arguments: {
          extra: 1,
        },
        badKey: "extra",
      },
    ];

    for (const item of unknownCases) {
      client.sendJson({
        jsonrpc: JSON_RPC_VERSION,
        id: `bad-arg-${item.name}`,
        method: "tools/call",
        params: {
          name: item.name,
          arguments: item.arguments,
        },
      });
      const errRes = await client.nextResponse();
      expect(errRes.id).toBe(`bad-arg-${item.name}`);
      expect((errRes.error as { code: number }).code).toBe(-32602);
      expect((errRes.error as { message: string }).message).toContain(
        item.badKey,
      );
    }

    // 3. 非法 MCP 请求 ID（null / 1.5）返回 -32600
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: null,
      method: "ping",
    });
    const nullIdRes = await client.nextResponse();
    expect(nullIdRes.id).toBeNull();
    expect((nullIdRes.error as { code: number }).code).toBe(-32600);

    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: 1.5,
      method: "ping",
    });
    const floatIdRes = await client.nextResponse();
    expect(floatIdRes.id).toBeNull();
    expect((floatIdRes.error as { code: number }).code).toBe(-32600);

    // 4. 精确 1,048,576 字节正文在 LF 与 CRLF 下均成功；1,048,577 字节在 LF 与 CRLF 下均拒
    const makeSizedPing = (id: string, bytes: number): string => {
      const prefix = `{"jsonrpc":"2.0","id":"${id}","method":"ping","params":{"p":"`;
      const suffix = `"}}`;
      const padCount = bytes - Buffer.byteLength(prefix + suffix, "utf8");
      return `${prefix}${"a".repeat(padCount)}${suffix}`;
    };

    client.sendRawLine(`${makeSizedPing("lf-exact", LINE_LIMIT_BYTES)}\n`);
    const lfExactRes = await client.nextResponse();
    expect(lfExactRes).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: "lf-exact",
      result: {},
    });

    client.sendRawLine(`${makeSizedPing("crlf-exact", LINE_LIMIT_BYTES)}\r\n`);
    const crlfExactRes = await client.nextResponse();
    expect(crlfExactRes).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: "crlf-exact",
      result: {},
    });

    client.sendRawLine(`${makeSizedPing("lf-over", LINE_LIMIT_BYTES + 1)}\n`);
    const lfOverRes = await client.nextResponse();
    expect((lfOverRes.error as { code: number }).code).toBe(-32600);

    client.sendRawLine(`${makeSizedPing("crlf-over", LINE_LIMIT_BYTES + 1)}\r\n`);
    const crlfOverRes = await client.nextResponse();
    expect((crlfOverRes.error as { code: number }).code).toBe(-32600);

    // 超限后仍可继续正常服务并优雅退出
    client.sendJson({
      jsonrpc: JSON_RPC_VERSION,
      id: "after-all",
      method: "ping",
    });
    const finalPing = await client.nextResponse();
    expect(finalPing).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: "after-all",
      result: {},
    });

    client.child.stdin.end();
    const exitResult = await client.waitForExit();
    expect(exitResult.code).toBe(0);
  });
});
