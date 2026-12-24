import path from "path";
import { McpConfigError } from "@prompthub/shared/utils/mcp-config";
import { PromptContentValidationError } from "@prompthub/shared/utils/prompt-content";

import { closeDatabase, initDatabase } from "../database";
import { configureRuntimePaths, resetRuntimePaths } from "../runtime-paths";
import { CoreMcpError } from "../mcp-library";
import { coreCliSkillService, type CliSkillService } from "./skill";
import { handleAIConfigCommand } from "./ai-config-command";
import { handleAgentCommand } from "./agent-command";
import { handlePluginCommand } from "./plugin-command";
import { handlePromptCommand } from "./prompt-command";
import { handleFolderCommand } from "./folder-command";
import { handleDoctorCommand } from "./doctor-command";
import { handleWorkspaceCommand, handleSyncCommand } from "./workspace-command";
import { handleRulesCommand } from "./rules-command";
import { handleShareCommand } from "./share-command";
import { handleSkillCommand } from "./skill-command";
import { mapNpxSkillsLockErrorToCliError } from "./skill-npx-command";
import { normalizeSkillCommandError } from "./skill/errors";
import { NpxSkillsLockError } from "../skills/npx-skills-import";
import { handleMcpCommand } from "./mcp-command";
import { handleServeMcpCommand } from "./serve-mcp-command";
import { CliRemoteSyncError } from "./sync-command";
import {
  SkillPackageEntryLimitError,
  SkillPackageScanLimitError,
  SkillPackageSecretsError,
} from "../skills/package-policy";
import { ROOT_HELP } from "./help";
import {
  CLI_VERSION,
  CliError,
  EXIT_CODES,
  defaultIO,
  type CliContext,
  type CliDatabaseHooks,
  type CliIO,
  type CliRuntimeHooks,
  type OutputDetail,
  type OutputFormat,
} from "./types";
import {
  cloneArgs,
  emitError,
  mapCoreMcpError,
  mapMcpConfigError,
  suppressConsoleNoise,
} from "./io";
import {
  requirePositional,
  splitArgsAtTerminator,
  takeOption,
} from "./args";

// Re-export public types used by tests and consumers
export type {
  CliIO,
  CliRuntimeHooks,
  CliDatabaseHooks,
  OutputFormat,
} from "./types";
export { CliError, EXIT_CODES, CLI_VERSION } from "./types";

function configureCliRuntime(
  args: string[],
  runtimeHooks: CliRuntimeHooks,
): {
  args: string[];
  detail: OutputDetail;
  output: OutputFormat;
} {
  const { optionArgs, literalArgs, hasTerminator } = splitArgsAtTerminator(
    cloneArgs(args),
  );
  const dataDir = takeOption(optionArgs, "--data-dir");
  const appDataDir = takeOption(optionArgs, "--app-data-dir");
  const outputOption =
    takeOption(optionArgs, "--output") ??
    takeOption(optionArgs, "-o") ??
    "json";
  const detailFlags = optionArgs.filter((arg) =>
    ["--summary", "--full", "--quiet"].includes(arg),
  );
  for (let index = optionArgs.length - 1; index >= 0; index -= 1) {
    if (["--summary", "--full", "--quiet"].includes(optionArgs[index])) {
      optionArgs.splice(index, 1);
    }
  }
  const nextArgs = hasTerminator
    ? [...optionArgs, "--", ...literalArgs]
    : optionArgs;

  if (detailFlags.length > 1) {
    throw new CliError(
      "USAGE_ERROR",
      "--summary、--full 和 --quiet 只能选择一个",
      EXIT_CODES.USAGE,
    );
  }

  if (outputOption !== "json" && outputOption !== "table") {
    throw new CliError(
      "USAGE_ERROR",
      `不支持的输出格式: ${outputOption}`,
      EXIT_CODES.USAGE,
    );
  }

  runtimeHooks.configureRuntimePaths({
    ...(dataDir && { userDataPath: path.resolve(dataDir) }),
    ...(appDataDir && { appDataPath: path.resolve(appDataDir) }),
    exePath: process.execPath,
    isPackaged: false,
    platform: process.platform,
  });

  return {
    args: nextArgs,
    detail:
      detailFlags[0] === "--full"
        ? "full"
        : detailFlags[0] === "--quiet"
          ? "quiet"
          : "summary",
    output: outputOption,
  };
}

const HTTP_STATUS_CONFLICT = 409;
const CLI_ERROR_CODE_USAGE = "USAGE_ERROR";
const CLI_ERROR_CODE_CONFLICT = "CONFLICT";
const CLI_ERROR_CODE_SYNC = "SYNC_ERROR";
const CLI_ERROR_CODE_SECRETS = "SKILL_PACKAGE_SECRETS_DETECTED";
const CLI_ERROR_CODE_SCAN_LIMIT = "SKILL_PACKAGE_SCAN_LIMIT_EXCEEDED";
const CLI_ERROR_CODE_ENTRY_LIMIT = "SKILL_PACKAGE_ENTRY_LIMIT_EXCEEDED";
const CLI_ERROR_CODE_DATABASE_BUSY = "DATABASE_BUSY";
const CLI_ERROR_CODE_INTERNAL = "INTERNAL_ERROR";
const RESOURCE_SERVE_MCP = "serve-mcp";

/**
 * 将 CLI 命令执行期间抛出的领域异常或系统异常统一转换为带标准退出码的 `CliError`。
 * 显式识别 `McpConfigError` 与 `CoreMcpError`，避免 `mcp import` 等入口把非法配置/非法 UTF-8 误降级为 `INTERNAL_ERROR`。
 *
 * @param error - 命令执行捕获到的原始异常
 * @returns 标准化 `CliError` 实例
 * @throws {never} 本函数不主动抛出异常
 */
function normalizeCliCommandError(error: unknown): CliError {
  if (error instanceof PromptContentValidationError) {
    return new CliError(
      CLI_ERROR_CODE_USAGE,
      error.message,
      EXIT_CODES.USAGE,
    );
  }

  if (error instanceof CliError) {
    return error;
  }

  if (error instanceof NpxSkillsLockError) {
    return mapNpxSkillsLockErrorToCliError(error);
  }

  if (error instanceof CoreMcpError) {
    return mapCoreMcpError(error);
  }

  if (error instanceof McpConfigError) {
    return mapMcpConfigError(error);
  }

  if (error instanceof CliRemoteSyncError) {
    if (error.status === HTTP_STATUS_CONFLICT) {
      return new CliError(
        CLI_ERROR_CODE_CONFLICT,
        error.message,
        EXIT_CODES.CONFLICT,
      );
    }

    return new CliError(
      CLI_ERROR_CODE_SYNC,
      error.message,
      EXIT_CODES.IO,
    );
  }

  if (error instanceof SkillPackageSecretsError) {
    return new CliError(
      CLI_ERROR_CODE_SECRETS,
      "Skill package 包含疑似私钥、访问令牌或密码，已阻止写入；请移除敏感信息或使用 .prompthubignore 排除本地凭据文件",
      EXIT_CODES.CONFLICT,
      {
        findings: error.findings,
        findingsTruncated: error.findingsTruncated,
      },
    );
  }

  if (error instanceof SkillPackageScanLimitError) {
    return new CliError(
      CLI_ERROR_CODE_SCAN_LIMIT,
      "Skill package 文本文件过大，无法在受限内存中完成敏感信息扫描；请拆分文件或使用 .prompthubignore 排除无需打包的内容",
      EXIT_CODES.CONFLICT,
      {
        path: error.path,
        limitKind: error.limitKind,
        observedBytes: error.observedBytes,
        limitBytes: error.limitBytes,
      },
    );
  }

  if (error instanceof SkillPackageEntryLimitError) {
    return new CliError(
      CLI_ERROR_CODE_ENTRY_LIMIT,
      "Skill package 文件数量超过安全扫描上限；请拆分 package 或使用 .prompthubignore 排除依赖、缓存和构建产物",
      EXIT_CODES.CONFLICT,
      {
        path: error.path,
        observedEntries: error.observedEntries,
        limitEntries: error.limitEntries,
      },
    );
  }

  if (isDatabaseBusyError(error)) {
    return new CliError(
      CLI_ERROR_CODE_DATABASE_BUSY,
      "数据库正在被另一个 PromptHub 进程写入，请稍后重试；如持续出现，请关闭其他 PromptHub 进程后重试",
      EXIT_CODES.CONFLICT,
    );
  }

  let fallbackMessage = String(error);
  if (error instanceof Error) {
    fallbackMessage = error.message;
  }

  return new CliError(
    CLI_ERROR_CODE_INTERNAL,
    fallbackMessage,
    EXIT_CODES.INTERNAL,
  );
}

function isDatabaseBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const normalized = message.toLowerCase();
  return (
    normalized.includes("database is locked") ||
    normalized.includes("database table is locked") ||
    normalized.includes("sqlite_busy")
  );
}

let cliProcessGlobalsTail: Promise<void> = Promise.resolve();

async function withCliProcessGlobals<T>(
  operation: () => Promise<T>,
): Promise<T> {
  let release!: () => void;
  const previousOperation = cliProcessGlobalsTail;
  cliProcessGlobalsTail = new Promise<void>((resolve) => {
    release = resolve;
  });

  await previousOperation.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
  }
}

export async function runCli(
  argv: string[],
  io: CliIO = defaultIO(),
  runtimeHooks: CliRuntimeHooks = {
    configureRuntimePaths,
    resetRuntimePaths,
  },
  databaseHooks: CliDatabaseHooks = {
    closeDatabase,
    initDatabase,
  },
  skillService: CliSkillService = coreCliSkillService,
): Promise<number> {
  return withCliProcessGlobals(() =>
    runCliOperation(argv, io, runtimeHooks, databaseHooks, skillService),
  );
}

async function runCliOperation(
  argv: string[],
  io: CliIO,
  runtimeHooks: CliRuntimeHooks,
  databaseHooks: CliDatabaseHooks,
  skillService: CliSkillService,
): Promise<number> {
  // Runtime paths, the database adapter, and console suppression are process-global.
  const restoreConsole = suppressConsoleNoise();

  try {
    const configured = configureCliRuntime(argv, runtimeHooks);
    let commandIo: CliIO = io;
    if (configured.detail === "quiet") {
      commandIo = {
        ...io,
        stdout: () => undefined,
        stdoutRaw: () => undefined,
      };
    }
    const context: CliContext = {
      io: commandIo,
      output: configured.output,
      detail: configured.detail,
      skills: skillService,
    };
    const args = configured.args;

    if (args[0] === "--version" || args[0] === "-v") {
      commandIo.stdout(CLI_VERSION);
      return EXIT_CODES.OK;
    }

    if (args.length === 0 || args[0] === "--help" || args[0] === "-h") {
      commandIo.stdout(ROOT_HELP);
      return EXIT_CODES.OK;
    }

    const resource = requirePositional(args, 0, "资源类型");
    const commandArgs = args.slice(1);

    if (resource === "prompt") {
      await handlePromptCommand(commandArgs, context, databaseHooks);
      return EXIT_CODES.OK;
    }
    if (resource === "folder") {
      await handleFolderCommand(commandArgs, context, databaseHooks);
      return EXIT_CODES.OK;
    }
    if (resource === "doctor") {
      await handleDoctorCommand(commandArgs, context);
      return EXIT_CODES.OK;
    }
    if (resource === "agent") {
      await handleAgentCommand(commandArgs, context, databaseHooks);
      return EXIT_CODES.OK;
    }
    if (resource === "rules") {
      await handleRulesCommand(commandArgs, context);
      return EXIT_CODES.OK;
    }
    if (resource === "share") {
      await handleShareCommand(commandArgs, context, databaseHooks);
      return EXIT_CODES.OK;
    }
    if (resource === "workspace") {
      await handleWorkspaceCommand(commandArgs, context, databaseHooks);
      return EXIT_CODES.OK;
    }
    if (resource === "sync") {
      await handleSyncCommand(commandArgs, context, databaseHooks);
      return EXIT_CODES.OK;
    }
    if (resource === "skill") {
      const skillExitCode = await handleSkillCommand(
        commandArgs,
        context,
        databaseHooks,
      ).catch((error: unknown) => {
        throw normalizeSkillCommandError(error);
      });
      if (typeof skillExitCode === "number") {
        return skillExitCode;
      }
      return EXIT_CODES.OK;
    }
    if (resource === "mcp") {
      await handleMcpCommand(commandArgs, context, databaseHooks);
      return EXIT_CODES.OK;
    }
    if (resource === RESOURCE_SERVE_MCP) {
      await handleServeMcpCommand(commandArgs, context);
      return EXIT_CODES.OK;
    }
    if (resource === "plugin") {
      return await handlePluginCommand(
        commandArgs,
        commandIo,
        configured.output,
        databaseHooks,
      );
    }
    if (resource === "ai") {
      return await handleAIConfigCommand(
        commandArgs,
        commandIo,
        configured.output,
        databaseHooks,
      );
    }

    throw new CliError(
      "USAGE_ERROR",
      `不支持的资源类型: ${resource}`,
      EXIT_CODES.USAGE,
    );
  } catch (error) {
    const cliError = normalizeCliCommandError(error);
    emitError(
      { io, output: "json", detail: "summary", skills: skillService },
      cliError,
    );
    return cliError.exitCode;
  } finally {
    restoreConsole();
    databaseHooks.closeDatabase();
    runtimeHooks.resetRuntimePaths();
  }
}
