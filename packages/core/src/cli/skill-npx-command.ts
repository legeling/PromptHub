/**
 * CLI `skill import-npx` 与 `skill export-npx` 子命令处理器。
 *
 * 复用 `@prompthub/core/skills/npx-skills-*` 核心引擎，确保与 Desktop 主进程共享同一套
 * 锁文件解析、安全边界、增量冲突策略与反向导出 SHA-256 口径。
 */

import fs from "node:fs/promises";
import path from "node:path";

import type { SkillDB } from "../database";
import type {
  ExportNpxSkillsLockRequest,
  ImportNpxSkillsRequest,
} from "@prompthub/shared/types";
import {
  DEFAULT_NPX_SKILL_CONFLICT_STRATEGY,
  isValidNpxSkillConflictStrategy,
} from "@prompthub/shared/utils/npx-skills";
import { hasUnsafeEnvironmentRootSymlink } from "../platform-paths";
import { NPX_PROJECT_LOCK_FILENAME } from "../skills/npx-skills-fs";
import { NpxSkillsLockError } from "../skills/npx-skills-import";
import {
  ensureNoUnknownOptions,
  parseCsv,
  parseRepeatedOption,
  takeFlag,
  takeOption,
} from "./args";
import { emitSuccess } from "./io";
import { CliError, EXIT_CODES, type CliContext } from "./types";

const CLI_USAGE_ERROR_CODE = "USAGE_ERROR";
const CLI_CONFLICT_ERROR_CODE = "CONFLICT";
const CLI_NOT_FOUND_ERROR_CODE = "NOT_FOUND";
const NPX_LOCK_ERROR_NOT_FOUND = "NOT_FOUND";
const NPX_LOCK_ERROR_OUTPUT_EXISTS = "OUTPUT_EXISTS";

/**
 * 将 `NpxSkillsLockError` 映射为对应退出码的 `CliError`。
 *
 * @param error - `NpxSkillsLockError` 实例
 * @returns 标准化 `CliError`
 * @throws {never} 本函数不主动抛出异常
 */
export function mapNpxSkillsLockErrorToCliError(
  error: NpxSkillsLockError,
): CliError {
  if (error.code === NPX_LOCK_ERROR_NOT_FOUND) {
    return new CliError(
      CLI_NOT_FOUND_ERROR_CODE,
      error.message,
      EXIT_CODES.NOT_FOUND,
    );
  }

  if (error.code === NPX_LOCK_ERROR_OUTPUT_EXISTS) {
    return new CliError(
      CLI_CONFLICT_ERROR_CODE,
      error.message,
      EXIT_CODES.CONFLICT,
    );
  }

  return new CliError(
    CLI_USAGE_ERROR_CODE,
    error.message,
    EXIT_CODES.USAGE,
  );
}

/**
 * 解析多个重复或逗号分隔的字符串选项值（例如 `--skills a,b --skills c`）。
 *
 * @param rawValues - 原始参数数组
 * @returns 展平去空后的字符串数组；无值时返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
function flattenCsvOptions(rawValues: readonly string[]): string[] | undefined {
  const collected: string[] = [];
  for (const rawValue of rawValues) {
    const items = parseCsv(rawValue);
    if (items !== undefined) {
      collected.push(...items);
    }
  }

  if (collected.length === 0) {
    return undefined;
  }

  return collected;
}

/**
 * 校验剩余参数列表不包含多余位置参数，避免误把拼错的参数静默忽略。
 *
 * @param remainingArgs - 消耗全部已知选项后的剩余参数列表
 * @param commandName - 子命令名称
 * @returns 无返回值
 * @throws {CliError} 存在未识别位置参数时抛出用法错误
 */
function ensureNoExtraPositionals(
  remainingArgs: readonly string[],
  commandName: string,
): void {
  if (remainingArgs.length > 0) {
    throw new CliError(
      CLI_USAGE_ERROR_CODE,
      `${commandName} 不支持多余参数: ${remainingArgs.join(", ")}`,
      EXIT_CODES.USAGE,
    );
  }
}

/**
 * 构造输出上下文：当子命令显式传入 `--json` 时强制使用 JSON 输出格式。
 *
 * @param context - 原始 CLI 上下文
 * @param forceJson - 是否传入 `--json`
 * @returns 生效的 CLI 上下文
 * @throws {never} 本函数不主动抛出异常
 */
function resolveEffectiveOutputContext(
  context: CliContext,
  forceJson: boolean,
): CliContext {
  if (!forceJson || context.output === "json") {
    return context;
  }

  return {
    ...context,
    output: "json",
  };
}

/**
 * 当 CLI `import-npx` 未显式传 `--lock` 与 `--project` 时，检查当前工作目录是否存在
 * 非软链普通文件 `skills-lock.json`；仅在路径及全部非系统祖先均无软链时返回当前项目目录。
 *
 * @returns 命中安全项目锁文件时返回 `process.cwd()`，否则返回 `undefined`
 * @throws {never} 本函数不主动抛出异常
 */
async function detectSafeCwdProjectDirForCli(): Promise<string | undefined> {
  const cwdDir = process.cwd();
  const cwdLockPath = path.join(cwdDir, NPX_PROJECT_LOCK_FILENAME);
  if (hasUnsafeEnvironmentRootSymlink(cwdLockPath)) {
    return undefined;
  }

  try {
    const stat = await fs.lstat(cwdLockPath);
    if (!stat.isSymbolicLink() && stat.isFile()) {
      return cwdDir;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

/**
 * 处理 `prompthub skill import-npx` 子命令。
 *
 * 支持 `--lock <path>`、`--project <dir>`、`--strategy skip|overwrite|rename`、
 * `--skills <names>`、`--include-remote`、`--dry-run` 与 `--json`。
 * 当存在失败条目时先按当前格式输出完整结构化结果，再返回非零退出码（`EXIT_CODES.CONFLICT`）。
 *
 * @param args - 紧随 `import-npx` 后的子命令参数数组
 * @param skillDb - SQLite Skill 数据访问对象
 * @param context - CLI 执行上下文
 * @returns 进程退出码（全部成功返回 `0`，含失败条目返回 `EXIT_CODES.CONFLICT`）
 * @throws {CliError} 参数非法、锁文件损坏或路径越界时抛出
 */
export async function handleSkillImportNpx(
  args: string[],
  skillDb: SkillDB,
  context: CliContext,
): Promise<number> {
  const commandArgs = [...args];
  const lockPath = takeOption(commandArgs, "--lock");
  const projectDir = takeOption(commandArgs, "--project");
  const rawStrategy = takeOption(commandArgs, "--strategy");
  const rawSkillsValues = parseRepeatedOption(commandArgs, "--skills");
  const includeRemote = takeFlag(commandArgs, "--include-remote");
  const dryRun = takeFlag(commandArgs, "--dry-run");
  const forceJson = takeFlag(commandArgs, "--json");

  ensureNoUnknownOptions(commandArgs);
  ensureNoExtraPositionals(commandArgs, "skill import-npx");

  let strategy = DEFAULT_NPX_SKILL_CONFLICT_STRATEGY;
  if (rawStrategy !== undefined) {
    if (!isValidNpxSkillConflictStrategy(rawStrategy)) {
      throw new CliError(
        CLI_USAGE_ERROR_CODE,
        "skill import-npx 的 --strategy 必须是 skip、overwrite 或 rename",
        EXIT_CODES.USAGE,
      );
    }
    strategy = rawStrategy;
  }

  let skillNames: string[] | undefined;
  if (rawSkillsValues.length > 0) {
    skillNames = flattenCsvOptions(rawSkillsValues);
    if (skillNames === undefined || skillNames.length === 0) {
      throw new CliError(
        CLI_USAGE_ERROR_CODE,
        "skill import-npx 的 --skills 必须包含至少一个有效的 Skill 名称",
        EXIT_CODES.USAGE,
      );
    }
  }

  let resolvedProjectDir = projectDir;
  let includeGlobal: boolean | undefined;
  if (lockPath === undefined && resolvedProjectDir === undefined) {
    const detectedCwdProject = await detectSafeCwdProjectDirForCli();
    if (detectedCwdProject !== undefined) {
      resolvedProjectDir = detectedCwdProject;
      includeGlobal = true;
    }
  }

  const request: ImportNpxSkillsRequest = {
    lockPath,
    projectDir: resolvedProjectDir,
    includeGlobal,
    strategy,
    skillNames,
    includeRemote,
    dryRun,
  };

  try {
    const result = await context.skills.importNpxSkills(skillDb, request);
    const effectiveContext = resolveEffectiveOutputContext(context, forceJson);
    const tableRows = result.items.map((item) => ({
      name: item.finalName ?? item.name,
      action: item.action,
      conflictStatus: item.conflictStatus,
      availability: item.availability,
      sourceUrl: item.sourceUrl ?? "",
      error: item.error ?? "",
    }));

    emitSuccess(effectiveContext, result, tableRows);

    if (result.summary.failed > 0) {
      return EXIT_CODES.CONFLICT;
    }

    return EXIT_CODES.OK;
  } catch (error) {
    if (error instanceof NpxSkillsLockError) {
      throw mapNpxSkillsLockErrorToCliError(error);
    }
    throw error;
  }
}

/**
 * 处理 `prompthub skill export-npx` 子命令。
 *
 * 支持 `--out <path>`、`--skill <name>`、`--overwrite` 与 `--json`。
 *
 * @param args - 紧随 `export-npx` 后的子命令参数数组
 * @param skillDb - SQLite Skill 数据访问对象
 * @param context - CLI 执行上下文
 * @returns 无返回值（通过 `emitSuccess` 输出结构化结果）
 * @throws {CliError} 参数非法、指定 Skill 不存在或输出路径不安全/冲突时抛出
 */
export async function handleSkillExportNpx(
  args: string[],
  skillDb: SkillDB,
  context: CliContext,
): Promise<void> {
  const commandArgs = [...args];
  const outputPath = takeOption(commandArgs, "--out");
  const rawSkillValues = parseRepeatedOption(commandArgs, "--skill");
  const overwrite = takeFlag(commandArgs, "--overwrite");
  const forceJson = takeFlag(commandArgs, "--json");

  ensureNoUnknownOptions(commandArgs);
  ensureNoExtraPositionals(commandArgs, "skill export-npx");

  let skillNames: string[] | undefined;
  if (rawSkillValues.length > 0) {
    skillNames = flattenCsvOptions(rawSkillValues);
    if (skillNames === undefined || skillNames.length === 0) {
      throw new CliError(
        CLI_USAGE_ERROR_CODE,
        "skill export-npx 的 --skill 必须包含至少一个有效的 Skill 名称",
        EXIT_CODES.USAGE,
      );
    }
  }

  const request: ExportNpxSkillsLockRequest = {
    skillNames,
    outputPath,
    overwrite,
  };

  try {
    const result = await context.skills.exportNpxSkillsLock(skillDb, request);
    const effectiveContext = resolveEffectiveOutputContext(context, forceJson);
    const tableRows = Object.entries(result.document.skills).map(
      ([name, entry]) => ({
        name,
        sourceType: entry.sourceType ?? "",
        source: entry.source ?? "",
        computedHash: entry.computedHash ?? "",
      }),
    );

    emitSuccess(effectiveContext, result, tableRows);
  } catch (error) {
    if (error instanceof NpxSkillsLockError) {
      throw mapNpxSkillsLockErrorToCliError(error);
    }
    throw error;
  }
}
