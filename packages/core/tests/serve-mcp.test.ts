import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";

import { afterEach, describe, expect, it } from "vitest";

import { FolderDB, PromptDB } from "@prompthub/db";

import { closeDatabase, initDatabase } from "../src/database";
import {
  configureRuntimePaths,
  getDatabasePath,
  resetRuntimePaths,
} from "../src/runtime-paths";
import { acquireStorageMaintenanceIntent } from "../src/storage-maintenance-intent";
import {
  createServeMcpDispatcher,
  handleServeMcpCommand,
  runServeMcpStdioLoop,
} from "../src/cli/serve-mcp-command";
import {
  JSON_RPC_ERROR_INVALID_PARAMS,
  JSON_RPC_ERROR_INVALID_REQUEST,
  JSON_RPC_ERROR_METHOD_NOT_FOUND,
  JSON_RPC_ERROR_PARSE,
  JSON_RPC_VERSION,
  MCP_MAX_BATCH_SIZE,
  MCP_MAX_LINE_BYTES,
  MCP_METHOD_CANCELLED_NOTIFICATION,
  MCP_METHOD_INITIALIZE,
  MCP_METHOD_INITIALIZED_NOTIFICATION,
  MCP_METHOD_PING,
  MCP_METHOD_PROMPTS_GET,
  MCP_METHOD_PROMPTS_LIST,
  MCP_METHOD_TOOLS_CALL,
  MCP_METHOD_TOOLS_LIST,
  MCP_SERVER_NAME,
  MCP_TOOL_ERROR_AMBIGUOUS_PROMPT,
  MCP_TOOL_ERROR_DATABASE_BUSY,
  MCP_TOOL_ERROR_MISSING_REQUIRED_VARIABLES,
  MCP_TOOL_ERROR_PROMPT_NOT_FOUND,
  MCP_TOOL_GET_PROMPT,
  MCP_TOOL_LIST_FOLDERS,
  MCP_TOOL_RENDER_PROMPT,
  MCP_TOOL_SEARCH_PROMPTS,
} from "../src/cli/serve-mcp-protocol";
import { CLI_VERSION, type CliContext } from "../src/cli/types";
import { createCliSkillService } from "../src/cli/skill";

const PROTOCOL_2024 = "2024-11-05";
const PROTOCOL_2025 = "2025-03-26";
const PROTOCOL_UNKNOWN = "2099-01-01";
const OUTPUT_FORMAT_JSON = "json" as const;
const OUTPUT_DETAIL_SUMMARY = "summary" as const;
const LOCAL_SECRET_IMAGE_PATH = "/Users/tester/private-media/sample.png";
const STORAGE_MAINTENANCE_OPERATION_MIGRATE = "migrate" as const;

interface SeededFixture {
  userDataPath: string;
  publicFolderId: string;
  publicSubfolderId: string;
  hiddenFolderId: string;
  privateFolderId: string;
  privateSubfolderId: string;
  publicPromptId: string;
  renderPromptId: string;
  imagePromptId: string;
  hiddenPromptId: string;
  privateRootPromptId: string;
  privateNestedPromptId: string;
  duplicateTitleFirstId: string;
  duplicateTitleSecondId: string;
}

/**
 * 创建隔离的临时 userData 根目录并记录以便用例结束后清理。
 *
 * @param tempDirs - 待清理目录收集数组
 * @returns 规范化真实路径
 * @throws {Error} 临时目录创建失败时抛出
 */
function createTempUserDataDir(tempDirs: string[]): string {
  const created = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-core-serve-mcp-")),
  );
  tempDirs.push(created);
  return created;
}

/**
 * 绑定运行时路径到隔离目录，并初始化包含公开、隐藏与私密子树的真实 SQLite 数据库。
 * 写入完成后立即关闭连接，确保后续测试严格通过 `serve-mcp` 的短生命周期只读连接访问。
 *
 * @param tempDirs - 待清理目录收集数组
 * @returns 夹具 ID 与目录信息
 * @throws {Error} 数据库初始化失败时抛出
 */
function seedIsolatedWorkspace(tempDirs: string[]): SeededFixture {
  const userDataPath = createTempUserDataDir(tempDirs);
  configureRuntimePaths({
    userDataPath,
    exePath: process.execPath,
    isPackaged: false,
    platform: process.platform,
  });

  const db = initDatabase();
  const folderDb = new FolderDB(db);
  const promptDb = new PromptDB(db);

  const publicFolder = folderDb.create({
    name: "Engineering",
    icon: "🛠️",
  });
  const publicSubfolder = folderDb.create({
    name: "Reviews",
    parentId: publicFolder.id,
  });
  const hiddenFolder = folderDb.create({
    name: "Archived Lab",
    hideInAll: true,
  });
  const privateFolder = folderDb.create({
    name: "Secret Vault",
    isPrivate: true,
  });
  const privateSubfolder = folderDb.create({
    name: "Nested Under Secret",
    parentId: privateFolder.id,
    isPrivate: false,
  });

  const publicPrompt = promptDb.create({
    title: "代码审查助手",
    description: "用于 TypeScript 架构评审",
    systemPrompt: "你是资深架构师，风格={{tone:严谨}}",
    userPrompt: "请按{{tone}}风格审查 {{target}} 的并发安全，焦点={{focus|锁|内存}}",
    notes: "内部备注：仅关注核心逻辑",
    tags: [
      "review",
      "TypeScript",
    ],
    folderId: publicSubfolder.id,
    promptType: "text",
    images: [
      LOCAL_SECRET_IMAGE_PATH,
    ],
    variables: [
      {
        name: "target",
        type: "text",
        required: true,
        label: "待审模块",
      },
    ],
  });

  const renderPrompt = promptDb.create({
    title: "Release Note Writer",
    description: "Generate release notes",
    systemPrompt: "Year={{CURRENT_YEAR}} Voice={{voice|formal|casual}}",
    userPrompt: "Module={{module}} Summary={{summary:No summary}} Clip={{CLIPBOARD}}",
    tags: [
      "release",
      "docs",
    ],
    folderId: publicFolder.id,
    promptType: "text",
    variables: [
      {
        name: "module",
        type: "text",
        required: true,
      },
    ],
  });

  const imagePrompt = promptDb.create({
    title: "Cyberpunk Poster",
    description: "Neon skyline artwork",
    userPrompt: "A neon cyberpunk skyline at dusk",
    tags: [
      "art",
      "neon",
    ],
    folderId: publicFolder.id,
    promptType: "image",
  });

  const hiddenPrompt = promptDb.create({
    title: "Hidden Draft Prompt",
    description: "Stored in hideInAll folder",
    userPrompt: "Draft experiment content",
    tags: [
      "draft",
    ],
    folderId: hiddenFolder.id,
    promptType: "text",
  });

  const privateRootPrompt = promptDb.create({
    title: "Vault Root Secret",
    description: "Top-level private entry",
    userPrompt: "SECRET_TOKEN_ROOT_ONLY",
    tags: [
      "secret",
      "review",
    ],
    folderId: privateFolder.id,
    promptType: "text",
  });

  const privateNestedPrompt = promptDb.create({
    title: "Vault Nested Secret",
    description: "Nested child under private folder",
    userPrompt: "SECRET_TOKEN_NESTED_CHILD",
    tags: [
      "secret",
      "review",
    ],
    folderId: privateSubfolder.id,
    promptType: "text",
  });

  const duplicateFirst = promptDb.create({
    title: "Duplicate Template",
    userPrompt: "First version",
    folderId: publicFolder.id,
    promptType: "text",
  });

  const duplicateSecond = promptDb.create({
    title: "Duplicate Template",
    userPrompt: "Second version",
    folderId: publicSubfolder.id,
    promptType: "text",
  });

  closeDatabase();

  return {
    userDataPath,
    publicFolderId: publicFolder.id,
    publicSubfolderId: publicSubfolder.id,
    hiddenFolderId: hiddenFolder.id,
    privateFolderId: privateFolder.id,
    privateSubfolderId: privateSubfolder.id,
    publicPromptId: publicPrompt.id,
    renderPromptId: renderPrompt.id,
    imagePromptId: imagePrompt.id,
    hiddenPromptId: hiddenPrompt.id,
    privateRootPromptId: privateRootPrompt.id,
    privateNestedPromptId: privateNestedPrompt.id,
    duplicateTitleFirstId: duplicateFirst.id,
    duplicateTitleSecondId: duplicateSecond.id,
  };
}

/**
 * 解析 MCP `tools/call` 成功响应中首条文本内容块的 JSON 结构。
 *
 * @param response - JSON-RPC 响应对象
 * @returns 解析出的工具返回体与 `isError` 标记
 * @throws {Error} 响应不符合 `tools/call` 结构时抛出
 */
function parseToolCallJson(response: unknown): {
  isError: boolean;
  payload: Record<string, unknown>;
} {
  const frame = response as {
    result: {
      isError: boolean;
      content: Array<{
        type: string;
        text: string;
      }>;
    };
  };
  const text = frame.result.content[0].text;
  return {
    isError: frame.result.isError,
    payload: JSON.parse(text) as Record<string, unknown>,
  };
}

/**
 * 构造用于单元测试的隔离 `CliContext`，分别捕获 `stdoutRaw` / `stdout` 与 `stderr`。
 *
 * @param stdin - 虚拟标准输入流
 * @returns 上下文与输出缓冲数组
 * @throws {never} 本函数不主动抛出异常
 */
function createCapturedCliContext(stdin: PassThrough): {
  context: CliContext;
  stdoutChunks: string[];
  stderrLines: string[];
} {
  const stdoutChunks: string[] = [];
  const stderrLines: string[] = [];

  const context: CliContext = {
    io: {
      stdout: (message: string) => {
        stdoutChunks.push(`${message}\n`);
      },
      stdoutRaw: (text: string) => {
        stdoutChunks.push(text);
      },
      stderr: (message: string) => {
        stderrLines.push(message);
      },
      stdin,
      isInteractive: false,
    },
    output: OUTPUT_FORMAT_JSON,
    detail: OUTPUT_DETAIL_SUMMARY,
    skills: createCliSkillService(),
  };

  return {
    context,
    stdoutChunks,
    stderrLines,
  };
}

describe("serve-mcp JSON-RPC 2.0 protocol, read-only tools, private isolation, and safety", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    closeDatabase();
    resetRuntimePaths();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
  });

  it("handles initialize version negotiation, notifications, ping, and read-only tools/list", () => {
    const errors: string[] = [];
    const dispatch = createServeMcpDispatcher(undefined, (message) => {
      errors.push(message);
    });

    const init2024 = dispatch(
      JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: 1,
        method: MCP_METHOD_INITIALIZE,
        params: {
          protocolVersion: PROTOCOL_2024,
        },
      }),
    );
    expect(init2024).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: 1,
      result: {
        protocolVersion: PROTOCOL_2024,
        capabilities: {
          tools: {},
          prompts: {},
        },
        serverInfo: {
          name: MCP_SERVER_NAME,
          version: CLI_VERSION,
        },
      },
    });

    const initUnknown = dispatch(
      JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: "init-2",
        method: MCP_METHOD_INITIALIZE,
        params: {
          protocolVersion: PROTOCOL_UNKNOWN,
        },
      }),
    );
    expect(
      (initUnknown as { result: { protocolVersion: string } }).result
        .protocolVersion,
    ).toBe(PROTOCOL_2025);

    expect(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          method: MCP_METHOD_INITIALIZED_NOTIFICATION,
        }),
      ),
    ).toBeNull();
    expect(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          method: MCP_METHOD_CANCELLED_NOTIFICATION,
          params: {
            requestId: 1,
          },
        }),
      ),
    ).toBeNull();
    expect(errors).toEqual([]);

    expect(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 2,
          method: MCP_METHOD_PING,
        }),
      ),
    ).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: 2,
      result: {},
    });

    const toolsList = dispatch(
      JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: 3,
        method: MCP_METHOD_TOOLS_LIST,
      }),
    ) as {
      result: {
        tools: Array<{
          name: string;
        }>;
      };
    };
    const toolNames = toolsList.result.tools.map((tool) => tool.name);
    expect(toolNames).toEqual([
      MCP_TOOL_SEARCH_PROMPTS,
      MCP_TOOL_GET_PROMPT,
      MCP_TOOL_RENDER_PROMPT,
      MCP_TOOL_LIST_FOLDERS,
    ]);
  });

  it("enforces 100% private folder and descendant subfolder isolation across all 6 MCP endpoints", () => {
    const fixture = seedIsolatedWorkspace(tempDirs);
    const dispatch = createServeMcpDispatcher();

    // 1. list_folders 仅返回公开非隐藏目录，私密根、私密子目录与 hideInAll 目录全部不可见
    const listFoldersRes = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 10,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_LIST_FOLDERS,
            arguments: {},
          },
        }),
      ),
    );
    expect(listFoldersRes.isError).toBe(false);
    const folders = listFoldersRes.payload.folders as Array<{
      id: string;
      name: string;
      promptCount: number;
    }>;
    const folderIds = folders.map((item) => item.id);
    expect(folderIds).toContain(fixture.publicFolderId);
    expect(folderIds).toContain(fixture.publicSubfolderId);
    expect(folderIds).not.toContain(fixture.hiddenFolderId);
    expect(folderIds).not.toContain(fixture.privateFolderId);
    expect(folderIds).not.toContain(fixture.privateSubfolderId);
    const serializedFolders = JSON.stringify(folders);
    expect(serializedFolders).not.toContain("Secret Vault");
    expect(serializedFolders).not.toContain("Nested Under Secret");

    // 2. search_prompts 搜索关键词、标签或私密目录名均不可泄露私密项
    const searchAllRes = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 11,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_SEARCH_PROMPTS,
            arguments: {
              limit: 50,
            },
          },
        }),
      ),
    );
    const allItems = searchAllRes.payload.items as Array<{ id: string }>;
    const allIds = allItems.map((item) => item.id);
    expect(allIds).toContain(fixture.publicPromptId);
    expect(allIds).toContain(fixture.renderPromptId);
    expect(allIds).not.toContain(fixture.hiddenPromptId);
    expect(allIds).not.toContain(fixture.privateRootPromptId);
    expect(allIds).not.toContain(fixture.privateNestedPromptId);

    const searchSecretKeyword = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 12,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_SEARCH_PROMPTS,
            arguments: {
              query: "SECRET_TOKEN",
            },
          },
        }),
      ),
    );
    expect(searchSecretKeyword.payload.total).toBe(0);
    expect(searchSecretKeyword.payload.items).toEqual([]);

    const searchPrivateFolderByName = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 13,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_SEARCH_PROMPTS,
            arguments: {
              folder: "Secret Vault",
            },
          },
        }),
      ),
    );
    expect(searchPrivateFolderByName.payload.total).toBe(0);
    expect(searchPrivateFolderByName.payload.items).toEqual([]);

    const searchPrivateSubfolderById = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 14,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_SEARCH_PROMPTS,
            arguments: {
              folder: fixture.privateSubfolderId,
            },
          },
        }),
      ),
    );
    expect(searchPrivateSubfolderById.payload.total).toBe(0);

    // 3. get_prompt 与 render_prompt 直查私密根/私密子目录 ID 或标题，返回与不存在项完全一致的错误
    const missingGet = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 15,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_GET_PROMPT,
            arguments: {
              id_or_title: "non-existent-id-000",
            },
          },
        }),
      ),
    );
    expect(missingGet.isError).toBe(true);
    expect(
      (missingGet.payload.error as { code: string }).code,
    ).toBe(MCP_TOOL_ERROR_PROMPT_NOT_FOUND);

    const privateIdentifiers = [
      fixture.privateRootPromptId,
      fixture.privateNestedPromptId,
      "Vault Root Secret",
      "Vault Nested Secret",
    ];

    for (const identifier of privateIdentifiers) {
      const getPrivateRes = parseToolCallJson(
        dispatch(
          JSON.stringify({
            jsonrpc: JSON_RPC_VERSION,
            id: `get-${identifier}`,
            method: MCP_METHOD_TOOLS_CALL,
            params: {
              name: MCP_TOOL_GET_PROMPT,
              arguments: {
                id_or_title: identifier,
              },
            },
          }),
        ),
      );
      expect(getPrivateRes).toEqual(missingGet);

      const renderPrivateRes = parseToolCallJson(
        dispatch(
          JSON.stringify({
            jsonrpc: JSON_RPC_VERSION,
            id: `render-${identifier}`,
            method: MCP_METHOD_TOOLS_CALL,
            params: {
              name: MCP_TOOL_RENDER_PROMPT,
              arguments: {
                id_or_title: identifier,
              },
            },
          }),
        ),
      );
      expect(renderPrivateRes).toEqual(missingGet);

      const mcpPromptGetPrivate = dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: `prompt-${identifier}`,
          method: MCP_METHOD_PROMPTS_GET,
          params: {
            name: identifier,
          },
        }),
      ) as {
        error: {
          code: number;
          message: string;
        };
      };
      expect(mcpPromptGetPrivate.error.code).toBe(JSON_RPC_ERROR_INVALID_PARAMS);
      expect(mcpPromptGetPrivate.error.message).toBe("Prompt not found");
    }

    // 4. prompts/list 同样不包含私密与隐藏目录 Prompt
    const promptsList = dispatch(
      JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: 20,
        method: MCP_METHOD_PROMPTS_LIST,
      }),
    ) as {
      result: {
        prompts: Array<{
          name: string;
          title: string;
        }>;
      };
    };
    const listedNames = promptsList.result.prompts.map((entry) => entry.name);
    expect(listedNames).toContain(fixture.publicPromptId);
    expect(listedNames).toContain(fixture.renderPromptId);
    expect(listedNames).not.toContain(fixture.privateRootPromptId);
    expect(listedNames).not.toContain(fixture.privateNestedPromptId);
    expect(listedNames).not.toContain(fixture.hiddenPromptId);
  });

  it("supports multi-word search, sanitized get_prompt, unified render_prompt, and prompts/get", () => {
    const fixture = seedIsolatedWorkspace(tempDirs);
    const dispatch = createServeMcpDispatcher();

    // 多词 AND + 标签 + 目录名 + 类型筛选
    const multiWordSearch = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 30,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_SEARCH_PROMPTS,
            arguments: {
              query: "审查 并发安全",
              tags: [
                "typescript",
              ],
              folder: "Engineering",
              type: "text",
            },
          },
        }),
      ),
    );
    expect(multiWordSearch.isError).toBe(false);
    expect(multiWordSearch.payload.total).toBe(1);
    const searchItem = (
      multiWordSearch.payload.items as Array<Record<string, unknown>>
    )[0];
    expect(searchItem.id).toBe(fixture.publicPromptId);
    expect(searchItem.folderName).toBe("Reviews");
    expect(searchItem.variableNames).toEqual([
      "tone",
      "target",
      "focus",
    ]);

    const imageSearch = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 31,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_SEARCH_PROMPTS,
            arguments: {
              type: "image",
            },
          },
        }),
      ),
    );
    expect(imageSearch.payload.total).toBe(1);
    expect(
      (imageSearch.payload.items as Array<{ id: string }>)[0].id,
    ).toBe(fixture.imagePromptId);

    // get_prompt 返回完整正文且绝不泄露本地绝对文件路径
    const getDetail = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 32,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_GET_PROMPT,
            arguments: {
              id_or_title: "代码审查助手",
            },
          },
        }),
      ),
    );
    expect(getDetail.isError).toBe(false);
    expect(getDetail.payload.id).toBe(fixture.publicPromptId);
    expect(getDetail.payload.notes).toBe("内部备注：仅关注核心逻辑");
    expect(JSON.stringify(getDetail.payload)).not.toContain(
      LOCAL_SECRET_IMAGE_PATH,
    );

    // 同名公开 Prompt 返回清晰歧义候选
    const ambiguousGet = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 33,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_GET_PROMPT,
            arguments: {
              id_or_title: "Duplicate Template",
            },
          },
        }),
      ),
    );
    expect(ambiguousGet.isError).toBe(true);
    const ambiguousError = ambiguousGet.payload.error as {
      code: string;
      candidates: Array<{ id: string }>;
    };
    expect(ambiguousError.code).toBe(MCP_TOOL_ERROR_AMBIGUOUS_PROMPT);
    expect(ambiguousError.candidates.map((item) => item.id).sort()).toEqual(
      [
        fixture.duplicateTitleFirstId,
        fixture.duplicateTitleSecondId,
      ].sort(),
    );

    // render_prompt 缺少必填变量返回结构化错误
    const missingVarRender = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 34,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_RENDER_PROMPT,
            arguments: {
              id_or_title: fixture.renderPromptId,
            },
          },
        }),
      ),
    );
    expect(missingVarRender.isError).toBe(true);
    const missingErr = missingVarRender.payload.error as {
      code: string;
      missingVariables: string[];
    };
    expect(missingErr.code).toBe(MCP_TOOL_ERROR_MISSING_REQUIRED_VARIABLES);
    expect(missingErr.missingVariables).toEqual([
      "module",
    ]);

    // render_prompt 完整渲染：系统变量 + 内联选项首项 + 默认值 + CLIPBOARD + 跨段共享默认值
    const expectedYear = String(new Date().getFullYear());
    const renderedOk = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 35,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_RENDER_PROMPT,
            arguments: {
              id_or_title: "Release Note Writer",
              variables: {
                module: "serve-mcp",
              },
              clipboard: "PR #730",
            },
          },
        }),
      ),
    );
    expect(renderedOk.isError).toBe(false);
    expect(renderedOk.payload.systemPrompt).toBe(
      `Year=${expectedYear} Voice=formal`,
    );
    expect(renderedOk.payload.userPrompt).toBe(
      "Module=serve-mcp Summary=No summary Clip=PR #730",
    );

    // systemPrompt 中的内联默认值 {{tone:严谨}} 在 userPrompt 的 {{tone}} 中同步生效
    const crossSectionRender = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 36,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_RENDER_PROMPT,
            arguments: {
              id_or_title: fixture.publicPromptId,
              variables: {
                target: "SQLitePool",
              },
            },
          },
        }),
      ),
    );
    expect(crossSectionRender.isError).toBe(false);
    expect(crossSectionRender.payload.systemPrompt).toBe(
      "你是资深架构师，风格=严谨",
    );
    expect(crossSectionRender.payload.userPrompt).toBe(
      "请按严谨风格审查 SQLitePool 的并发安全，焦点=锁",
    );

    // prompts/get 渲染标准 MCP messages
    const promptGetRes = dispatch(
      JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: 37,
        method: MCP_METHOD_PROMPTS_GET,
        params: {
          name: fixture.renderPromptId,
          arguments: {
            module: "cli",
            voice: "casual",
            CLIPBOARD: "diff-snippet",
          },
        },
      }),
    ) as {
      result: {
        description: string;
        messages: Array<{
          role: string;
          content: {
            type: string;
            text: string;
          };
        }>;
      };
    };
    expect(promptGetRes.result.description).toBe("Generate release notes");
    expect(promptGetRes.result.messages).toEqual([
      {
        role: "user",
        content: {
          type: "text",
          text: `Year=${expectedYear} Voice=casual`,
        },
      },
      {
        role: "user",
        content: {
          type: "text",
          text: "Module=cli Summary=No summary Clip=diff-snippet",
        },
      },
    ]);
  });

  it("rejects malformed frames, unknown methods, invalid params, and >1 MiB lines without crashing", async () => {
    const stdin = new PassThrough();
    const { context, stdoutChunks } = createCapturedCliContext(stdin);
    const dispatch = createServeMcpDispatcher();

    const loopPromise = runServeMcpStdioLoop(stdin, context, dispatch, false);

    // 1. 非法 JSON (-32700)
    stdin.write("{broken json\r\n");
    // 2. 非对象 JSON (-32600)
    stdin.write("[]\n");
    stdin.write("123\n");
    // 3. 未知方法 (-32601)
    stdin.write(
      `${JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: 1,
        method: "tools/write_something",
      })}\r\n`,
    );
    // 4. 未知工具 (-32602)
    stdin.write(
      `${JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: 2,
        method: MCP_METHOD_TOOLS_CALL,
        params: {
          name: "delete_prompt",
          arguments: {},
        },
      })}\n`,
    );
    // 5. 超出 1 MiB 单行上限 (-32600)，流式丢弃且不影响后续正常请求
    const oversizedPadding = "x".repeat(MCP_MAX_LINE_BYTES + 2048);
    stdin.write(`{"jsonrpc":"2.0","id":3,"method":"ping","pad":"${oversizedPadding}"}\n`);
    // 6. 紧随其后的合法 ping 仍必须正常返回
    stdin.write(
      `${JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: 4,
        method: MCP_METHOD_PING,
      })}\n`,
    );
    stdin.end();

    await loopPromise;

    const lines = stdoutChunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(lines).toHaveLength(7);
    expect((lines[0].error as { code: number }).code).toBe(JSON_RPC_ERROR_PARSE);
    expect((lines[1].error as { code: number }).code).toBe(
      JSON_RPC_ERROR_INVALID_REQUEST,
    );
    expect((lines[2].error as { code: number }).code).toBe(
      JSON_RPC_ERROR_INVALID_REQUEST,
    );
    expect((lines[3].error as { code: number }).code).toBe(
      JSON_RPC_ERROR_METHOD_NOT_FOUND,
    );
    expect((lines[4].error as { code: number }).code).toBe(
      JSON_RPC_ERROR_INVALID_PARAMS,
    );
    expect((lines[5].error as { code: number }).code).toBe(
      JSON_RPC_ERROR_INVALID_REQUEST,
    );
    expect(lines[6]).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: 4,
      result: {},
    });
  });

  it("continues serving valid requests after an oversized line and respects empty dirs and maintenance locks", async () => {
    const emptyUserDataPath = createTempUserDataDir(tempDirs);
    configureRuntimePaths({
      userDataPath: emptyUserDataPath,
      exePath: process.execPath,
      isPackaged: false,
      platform: process.platform,
    });

    const dispatch = createServeMcpDispatcher();

    // 空目录不隐式创建 SQLite 或锁目录
    const emptyFolders = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 1,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_LIST_FOLDERS,
          },
        }),
      ),
    );
    expect(emptyFolders.isError).toBe(false);
    expect(emptyFolders.payload.folders).toEqual([]);
    expect(fs.existsSync(getDatabasePath())).toBe(false);
    expect(fs.existsSync(path.join(emptyUserDataPath, "data"))).toBe(false);

    // 验证流式超限行后紧接着的合法请求确实收到了完整回包
    const stdin = new PassThrough();
    const { context, stdoutChunks } = createCapturedCliContext(stdin);
    const cmdPromise = handleServeMcpCommand([], context);

    const hugeLine = `${"a".repeat(MCP_MAX_LINE_BYTES + 1024)}\n`;
    stdin.write(hugeLine);
    stdin.write(
      `${JSON.stringify({
        jsonrpc: JSON_RPC_VERSION,
        id: "after-huge",
        method: MCP_METHOD_PING,
      })}\r\n`,
    );
    stdin.end();
    await cmdPromise;

    const frames = stdoutChunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(frames).toHaveLength(2);
    expect((frames[0].error as { code: number }).code).toBe(
      JSON_RPC_ERROR_INVALID_REQUEST,
    );
    expect(frames[1]).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: "after-huge",
      result: {},
    });

    // 验证活跃维护锁存在时，tools/call 安全返回 DATABASE_BUSY 而非崩溃
    const fixture = seedIsolatedWorkspace(tempDirs);
    const intent = acquireStorageMaintenanceIntent(fixture.userDataPath, {
      operationId: "serve-mcp-test-op",
      operationKind: STORAGE_MAINTENANCE_OPERATION_MIGRATE,
    });

    try {
      const busyRes = parseToolCallJson(
        dispatch(
          JSON.stringify({
            jsonrpc: JSON_RPC_VERSION,
            id: 99,
            method: MCP_METHOD_TOOLS_CALL,
            params: {
              name: MCP_TOOL_SEARCH_PROMPTS,
              arguments: {},
            },
          }),
        ),
      );
      expect(busyRes.isError).toBe(true);
      expect((busyRes.payload.error as { code: string }).code).toBe(
        MCP_TOOL_ERROR_DATABASE_BUSY,
      );
    } finally {
      intent.release();
    }
  });

  it("sees fresh concurrent SQLite writes on the next request and leaves zero residual lock files", () => {
    const fixture = seedIsolatedWorkspace(tempDirs);
    const dispatch = createServeMcpDispatcher();

    const beforeSearch = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 1,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_SEARCH_PROMPTS,
            arguments: {
              query: "FreshlyCreatedPrompt",
            },
          },
        }),
      ),
    );
    expect(beforeSearch.payload.total).toBe(0);

    // 模拟桌面端并发写入一条新公开 Prompt
    const db = initDatabase();
    const promptDb = new PromptDB(db);
    const created = promptDb.create({
      title: "FreshlyCreatedPrompt",
      userPrompt: "Live update content",
      folderId: fixture.publicFolderId,
      promptType: "text",
    });
    closeDatabase();

    const afterSearch = parseToolCallJson(
      dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: 2,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: MCP_TOOL_SEARCH_PROMPTS,
            arguments: {
              query: "FreshlyCreatedPrompt",
            },
          },
        }),
      ),
    );
    expect(afterSearch.payload.total).toBe(1);
    expect(
      (afterSearch.payload.items as Array<{ id: string }>)[0].id,
    ).toBe(created.id);

    const dataDir = path.join(fixture.userDataPath, "data");
    const entries = fs.readdirSync(dataDir);
    expect(entries).not.toContain("prompthub.db.lock");
    expect(entries).not.toContain("prompthub.db.clients");
  });

  it("supports MCP 2025-03-26 JSON-RPC batch arrays while rejecting empty or oversized batches", () => {
    const dispatch = createServeMcpDispatcher();

    // 1. 合法非空批量请求数组：按序返回每条请求的对应 ID 响应
    const validBatch = dispatch(
      JSON.stringify([
        {
          jsonrpc: JSON_RPC_VERSION,
          id: "a",
          method: MCP_METHOD_PING,
        },
        {
          jsonrpc: JSON_RPC_VERSION,
          id: "b",
          method: MCP_METHOD_TOOLS_LIST,
        },
      ]),
    ) as Array<{
      jsonrpc: string;
      id: string | number | null;
      result?: Record<string, unknown>;
    }>;

    expect(Array.isArray(validBatch)).toBe(true);
    expect(validBatch).toHaveLength(2);
    expect(validBatch[0]).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: "a",
      result: {},
    });
    expect(validBatch[1].id).toBe("b");
    expect(
      (validBatch[1].result?.tools as Array<{ name: string }>).map(
        (tool) => tool.name,
      ),
    ).toEqual([
      MCP_TOOL_SEARCH_PROMPTS,
      MCP_TOOL_GET_PROMPT,
      MCP_TOOL_RENDER_PROMPT,
      MCP_TOOL_LIST_FOLDERS,
    ]);

    // 2. 混合批次（合法请求 + 通知 + 非法条目 + 非法 ID + 未知方法）：通知静默，其余原位回包
    const mixedBatch = dispatch(
      JSON.stringify([
        {
          jsonrpc: JSON_RPC_VERSION,
          id: 1,
          method: MCP_METHOD_PING,
        },
        {
          jsonrpc: JSON_RPC_VERSION,
          method: MCP_METHOD_INITIALIZED_NOTIFICATION,
        },
        123,
        {
          jsonrpc: JSON_RPC_VERSION,
          id: null,
          method: MCP_METHOD_PING,
        },
        {
          jsonrpc: JSON_RPC_VERSION,
          id: "u",
          method: "unknown/method",
        },
      ]),
    ) as Array<{
      id: string | number | null;
      result?: Record<string, unknown>;
      error?: { code: number };
    }>;

    expect(Array.isArray(mixedBatch)).toBe(true);
    expect(mixedBatch).toHaveLength(4);
    expect(mixedBatch[0]).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: 1,
      result: {},
    });
    expect(mixedBatch[1].id).toBeNull();
    expect(mixedBatch[1].error?.code).toBe(JSON_RPC_ERROR_INVALID_REQUEST);
    expect(mixedBatch[2].id).toBeNull();
    expect(mixedBatch[2].error?.code).toBe(JSON_RPC_ERROR_INVALID_REQUEST);
    expect(mixedBatch[3].id).toBe("u");
    expect(mixedBatch[3].error?.code).toBe(JSON_RPC_ERROR_METHOD_NOT_FOUND);

    // 3. 纯通知批次：返回 null，不向 stdout 写出任何字节
    const notificationOnlyBatch = dispatch(
      JSON.stringify([
        {
          jsonrpc: JSON_RPC_VERSION,
          method: MCP_METHOD_INITIALIZED_NOTIFICATION,
        },
        {
          jsonrpc: JSON_RPC_VERSION,
          method: MCP_METHOD_CANCELLED_NOTIFICATION,
          params: {
            requestId: 1,
          },
        },
      ]),
    );
    expect(notificationOnlyBatch).toBeNull();

    // 4. 空数组与超上限批次均返回单条 -32600 错误
    const emptyBatch = dispatch("[]") as {
      id: null;
      error: { code: number };
    };
    expect(Array.isArray(emptyBatch)).toBe(false);
    expect(emptyBatch.id).toBeNull();
    expect(emptyBatch.error.code).toBe(JSON_RPC_ERROR_INVALID_REQUEST);

    const oversizedItems: Array<Record<string, unknown>> = [];
    for (let index = 0; index <= MCP_MAX_BATCH_SIZE; index += 1) {
      oversizedItems.push({
        jsonrpc: JSON_RPC_VERSION,
        id: index,
        method: MCP_METHOD_PING,
      });
    }
    const oversizedBatch = dispatch(JSON.stringify(oversizedItems)) as {
      id: null;
      error: { code: number; data?: { maxBatchSize: number } };
    };
    expect(Array.isArray(oversizedBatch)).toBe(false);
    expect(oversizedBatch.error.code).toBe(JSON_RPC_ERROR_INVALID_REQUEST);
    expect(oversizedBatch.error.data?.maxBatchSize).toBe(MCP_MAX_BATCH_SIZE);
  });

  it("enforces additionalProperties=false on all 4 tools and restricts MCP request ids to string or integer", () => {
    const fixture = seedIsolatedWorkspace(tempDirs);
    const dispatch = createServeMcpDispatcher();

    // 1. 四个工具传入未声明额外参数均返回 -32602 并明确指出未知字段名
    const unknownToolArgCases: Array<{
      tool: string;
      args: Record<string, unknown>;
      badKey: string;
    }> = [
      {
        tool: MCP_TOOL_SEARCH_PROMPTS,
        args: {
          tag: "review",
        },
        badKey: "tag",
      },
      {
        tool: MCP_TOOL_GET_PROMPT,
        args: {
          id_or_title: fixture.publicPromptId,
          extraField: true,
        },
        badKey: "extraField",
      },
      {
        tool: MCP_TOOL_RENDER_PROMPT,
        args: {
          id_or_title: fixture.renderPromptId,
          vars: {
            module: "cli",
          },
        },
        badKey: "vars",
      },
      {
        tool: MCP_TOOL_LIST_FOLDERS,
        args: {
          includeHidden: true,
        },
        badKey: "includeHidden",
      },
    ];

    for (const testCase of unknownToolArgCases) {
      const response = dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: `unknown-${testCase.tool}`,
          method: MCP_METHOD_TOOLS_CALL,
          params: {
            name: testCase.tool,
            arguments: testCase.args,
          },
        }),
      ) as {
        id: string;
        error: {
          code: number;
          message: string;
          data?: {
            unknownArguments: string[];
          };
        };
      };

      expect(response.id).toBe(`unknown-${testCase.tool}`);
      expect(response.error.code).toBe(JSON_RPC_ERROR_INVALID_PARAMS);
      expect(response.error.message).toContain(testCase.badKey);
      expect(response.error.data?.unknownArguments).toEqual([
        testCase.badKey,
      ]);
    }

    // 2. 非法 MCP 请求 ID（null、小数、布尔、数组、对象）一律拒绝并返回 -32600
    const invalidIds: unknown[] = [
      null,
      1.5,
      true,
      [],
      {},
    ];
    for (const invalidId of invalidIds) {
      const response = dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: invalidId,
          method: MCP_METHOD_PING,
        }),
      ) as {
        id: null;
        error: { code: number };
      };
      expect(response.id).toBeNull();
      expect(response.error.code).toBe(JSON_RPC_ERROR_INVALID_REQUEST);
    }

    // 合法整数（含 0 与负数）与字符串 ID 正常返回
    const validIds: Array<string | number> = [
      0,
      -7,
      "req-valid",
    ];
    for (const validId of validIds) {
      const response = dispatch(
        JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: validId,
          method: MCP_METHOD_PING,
        }),
      );
      expect(response).toEqual({
        jsonrpc: JSON_RPC_VERSION,
        id: validId,
        result: {},
      });
    }
  });

  it("counts exact 1 MiB line content identically under LF and CRLF (including chunk-split CR/LF)", async () => {
    const buildSizedPingLine = (id: string, targetBytes: number): string => {
      const prefix = `{"jsonrpc":"2.0","id":"${id}","method":"ping","params":{"pad":"`;
      const suffix = `"}}`;
      const padLength = targetBytes - Buffer.byteLength(prefix + suffix, "utf8");
      return `${prefix}${"p".repeat(padLength)}${suffix}`;
    };

    const exactLf = buildSizedPingLine("exact-lf", MCP_MAX_LINE_BYTES);
    const exactCrlf = buildSizedPingLine("exact-crlf", MCP_MAX_LINE_BYTES);
    const exactSplit = buildSizedPingLine("exact-split", MCP_MAX_LINE_BYTES);
    const overLf = buildSizedPingLine("over-lf", MCP_MAX_LINE_BYTES + 1);
    const overCrlf = buildSizedPingLine("over-crlf", MCP_MAX_LINE_BYTES + 1);

    expect(Buffer.byteLength(exactLf, "utf8")).toBe(MCP_MAX_LINE_BYTES);
    expect(Buffer.byteLength(exactCrlf, "utf8")).toBe(MCP_MAX_LINE_BYTES);
    expect(Buffer.byteLength(overLf, "utf8")).toBe(MCP_MAX_LINE_BYTES + 1);

    const stdin = new PassThrough();
    const { context, stdoutChunks } = createCapturedCliContext(stdin);
    const dispatch = createServeMcpDispatcher();
    const loopPromise = runServeMcpStdioLoop(stdin, context, dispatch, false);

    stdin.write(`${exactLf}\n`);
    stdin.write(`${exactCrlf}\r\n`);
    // 刻意在 \r 与 \n 之间切分 chunk，验证跨块 CRLF 边界正确剥离
    stdin.write(`${exactSplit}\r`);
    stdin.write("\n");
    stdin.write(`${overLf}\n`);
    stdin.write(`${overCrlf}\r\n`);
    stdin.end();

    await loopPromise;

    const responses = stdoutChunks
      .join("")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(responses).toHaveLength(5);
    expect(responses[0]).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: "exact-lf",
      result: {},
    });
    expect(responses[1]).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: "exact-crlf",
      result: {},
    });
    expect(responses[2]).toEqual({
      jsonrpc: JSON_RPC_VERSION,
      id: "exact-split",
      result: {},
    });
    expect((responses[3].error as { code: number }).code).toBe(
      JSON_RPC_ERROR_INVALID_REQUEST,
    );
    expect((responses[4].error as { code: number }).code).toBe(
      JSON_RPC_ERROR_INVALID_REQUEST,
    );
  });
});
