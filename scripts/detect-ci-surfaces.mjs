#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  READ_ERROR_POLICIES,
  collectGitChangedPaths,
  parseGitNameStatusZ,
  validateGitRef,
} from "./verification/git-diff.mjs";
import { selectAffectedSurfaces } from "./verification/surface-graph.mjs";

const ALL_SURFACES = Object.freeze(["shared", "desktop", "cli", "mobile"]);
const READ_ERROR_SET = new Set(READ_ERROR_POLICIES);
const OUTPUT_FORMATS = new Set(["github-output", "json"]);
const VALUE_OPTIONS = new Set([
  "--base",
  "--head",
  "--on-read-error",
  "--format",
]);

function createSurfaceFlags(value) {
  return {
    shared: value,
    desktop: value,
    cli: value,
    mobile: value,
  };
}

function mapSelectedSurfaces(selected) {
  return {
    shared:
      selected.has("shared") ||
      selected.has("database") ||
      selected.has("core"),
    desktop: selected.has("desktop"),
    cli: selected.has("cli"),
    mobile: selected.has("mobile"),
  };
}

/**
 * 评估变更文件路径列表对 CI 验证面的影响，返回包含状态与未知路径的完整结构化结果。
 *
 * - 非数组输入（`invalid-input`）：保守扩大为全部 CI 面 `true`；
 * - 确认空数组（`no-changes`）：返回全部 CI 面 `false`；
 * - 含未知或非法路径（`unknown-paths`）：保守扩大为全部 CI 面 `true`；
 * - 全部命中已知路径（`matched`）：仅启用受影响 CI 面。
 *
 * @param files - 变更文件路径列表
 * @returns 结构化评估结果
 * @throws {never} 本函数不抛出异常
 */
export function evaluateCiSurfaces(files) {
  if (!Array.isArray(files)) {
    return {
      status: "invalid-input",
      fallbackToAll: true,
      unknownPaths: [],
      changedPaths: [],
      surfaces: createSurfaceFlags(true),
    };
  }

  // 保留包含空白字符（含全空格文件名）的原始路径，交由统一图谱按未知路径保守扩大，与本地行为保持一致。
  const changedPaths = [];
  for (const entry of files) {
    if (entry === "") {
      continue;
    }
    changedPaths.push(entry);
  }

  const selection = selectAffectedSurfaces(changedPaths);
  return {
    status: selection.status,
    fallbackToAll: selection.fallbackToAll,
    unknownPaths: selection.unknownPaths,
    changedPaths,
    surfaces: mapSelectedSurfaces(selection.surfaces),
  };
}

/**
 * 兼容旧契约的纯函数入口：按变更路径数组返回 4 个 CI 验证面的布尔开关。
 *
 * @param files - 变更文件路径数组
 * @returns `{ shared, desktop, cli, mobile }` 布尔映射
 * @throws {never} 本函数不抛出异常
 */
export function detectCiSurfaces(files) {
  return evaluateCiSurfaces(files).surfaces;
}

function parseOptionValue(args, index, name) {
  const current = args[index];
  if (current.startsWith(`${name}=`)) {
    const inline = current.slice(name.length + 1);
    if (inline.length === 0) {
      throw new Error(`Missing value for ${name}`);
    }
    return { value: inline, nextIndex: index };
  }

  const next = args[index + 1];
  if (!next || next.startsWith("--")) {
    throw new Error(`Missing value for ${name}`);
  }
  return { value: next, nextIndex: index + 1 };
}

/**
 * 解析 `detect-ci-surfaces.mjs` 命令行参数并校验冲突组合。
 *
 * @param argv - 命令行参数数组（不含 node 与脚本路径）
 * @returns 解析后的选项对象
 * @throws {Error} 当参数未知、缺值或模式冲突时抛出
 */
export function parseDetectCiArgs(argv) {
  const options = {
    all: false,
    workingTree: false,
    stdin: false,
    nameStatusZ: false,
    baseRef: undefined,
    headRef: undefined,
    onReadError: "fail",
    format: "github-output",
  };
  const seenOptions = new Set();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--all") {
      options.all = true;
      continue;
    }
    if (argument === "--working-tree") {
      options.workingTree = true;
      continue;
    }
    if (argument === "--stdin") {
      options.stdin = true;
      continue;
    }
    if (argument === "--name-status-z") {
      options.nameStatusZ = true;
      continue;
    }

    const name = argument.split("=", 1)[0];
    if (!VALUE_OPTIONS.has(name)) {
      throw new Error(`Unsupported detect-ci-surfaces argument: ${argument}`);
    }
    if (seenOptions.has(name)) {
      throw new Error(`Duplicate detect-ci-surfaces option: ${name}`);
    }
    seenOptions.add(name);

    const parsed = parseOptionValue(argv, index, name);
    index = parsed.nextIndex;
    if (name === "--base") {
      options.baseRef = validateGitRef(parsed.value, "--base");
      continue;
    }
    if (name === "--head") {
      options.headRef = validateGitRef(parsed.value, "--head");
      continue;
    }
    if (name === "--on-read-error") {
      if (!READ_ERROR_SET.has(parsed.value)) {
        throw new Error(`Unsupported --on-read-error policy: ${parsed.value}`);
      }
      options.onReadError = parsed.value;
      continue;
    }
    if (name === "--format") {
      if (!OUTPUT_FORMATS.has(parsed.value)) {
        throw new Error(`Unsupported --format value: ${parsed.value}`);
      }
      options.format = parsed.value;
    }
  }

  if (options.headRef !== undefined && options.baseRef === undefined) {
    throw new Error("--head requires --base");
  }

  let modeCount = 0;
  if (options.all) {
    modeCount += 1;
  }
  if (options.baseRef !== undefined) {
    modeCount += 1;
  }
  if (options.workingTree) {
    modeCount += 1;
  }
  if (options.stdin) {
    modeCount += 1;
  }

  if (modeCount > 1) {
    throw new Error(
      "Conflicting modes: specify at most one of --all, --base, --working-tree, or --stdin",
    );
  }

  if (
    options.nameStatusZ &&
    (options.all || options.baseRef !== undefined || options.workingTree)
  ) {
    throw new Error("--name-status-z can only be used when reading stdin");
  }

  return options;
}

function formatOutputs(payload, format) {
  if (format === "json") {
    return `${JSON.stringify(payload)}\n`;
  }

  const lines = [];
  for (const surface of ALL_SURFACES) {
    lines.push(`${surface}=${String(payload.surfaces[surface])}`);
  }
  return `${lines.join("\n")}\n`;
}

function handleReadFailure(options, mode, baseRef, headRef, errorMessage, writeStdout, writeStderr) {
  if (options.onReadError === "fail") {
    writeStderr(
      `[detect-ci-surfaces] failed to read changed paths (${mode}): ${errorMessage}\n`,
    );
    return 1;
  }

  writeStderr(
    `[detect-ci-surfaces] read failed (${mode}); conservatively expanding all surfaces: ${errorMessage}\n`,
  );
  const payload = {
    mode,
    status: "read-error",
    fallbackToAll: true,
    changedPaths: [],
    unknownPaths: [],
    surfaces: createSurfaceFlags(true),
    error: errorMessage,
  };
  if (baseRef !== undefined) {
    payload.baseRef = baseRef;
  }
  if (headRef !== undefined && headRef !== null) {
    payload.headRef = headRef;
  }

  writeStdout(formatOutputs(payload, options.format));
  return 0;
}

/**
 * 执行 CI 变更面探测命令行流程，支持显式基线范围、工作树、全量与标准输入模式。
 *
 * 读取失败默认阻断返回退出码 `1` 且不写 stdout，避免管道静默吞错导致跳过全部校验任务；
 * 指定 `--on-read-error expand` 时保守扩大为全部验证面 `true` 并在 stderr 记录告警。
 *
 * @param argv - 命令行参数数组
 * @param runtime - 可选运行时注入（`cwd`、`stdinBuffer`、`stdinIsTty`、`writeStdout`、`writeStderr`）
 * @returns 退出码（`0` 成功，`1` 失败）
 * @throws {Error} 仅当参数解析失败时由调用方捕获处理
 */
export async function runDetectCiSurfacesCli(argv, runtime = {}) {
  const writeStdout =
    runtime.writeStdout ?? ((chunk) => process.stdout.write(chunk));
  const writeStderr =
    runtime.writeStderr ?? ((chunk) => process.stderr.write(chunk));
  const cwd = runtime.cwd ?? process.cwd();

  const options = parseDetectCiArgs(argv);

  if (options.all) {
    const payload = {
      mode: "all",
      status: "all-surfaces",
      fallbackToAll: false,
      changedPaths: [],
      unknownPaths: [],
      surfaces: createSurfaceFlags(true),
    };
    writeStdout(formatOutputs(payload, options.format));
    return 0;
  }

  if (options.baseRef !== undefined || options.workingTree) {
    const gitResult = await collectGitChangedPaths({
      cwd,
      baseRef: options.baseRef,
      headRef: options.headRef,
    });

    if (!gitResult.ok) {
      return handleReadFailure(
        options,
        gitResult.mode,
        gitResult.baseRef,
        gitResult.headRef,
        gitResult.error,
        writeStdout,
        writeStderr,
      );
    }

    const evaluation = evaluateCiSurfaces(gitResult.paths);
    if (evaluation.status === "unknown-paths") {
      writeStderr(
        `[detect-ci-surfaces] unknown paths detected (${evaluation.unknownPaths.join(", ")}); conservatively expanding all surfaces\n`,
      );
    }

    const payload = {
      mode: gitResult.mode,
      status: evaluation.status,
      baseRef: gitResult.baseRef,
      fallbackToAll: evaluation.fallbackToAll,
      changedPaths: evaluation.changedPaths,
      unknownPaths: evaluation.unknownPaths,
      surfaces: evaluation.surfaces,
    };
    if (gitResult.headRef !== null) {
      payload.headRef = gitResult.headRef;
    }

    writeStdout(formatOutputs(payload, options.format));
    return 0;
  }

  const stdinIsTty = runtime.stdinIsTty ?? Boolean(process.stdin.isTTY);
  if (runtime.stdinBuffer === undefined && stdinIsTty) {
    writeStderr(
      "[detect-ci-surfaces] no diff source provided; pass --base <ref> [--head <ref>], --working-tree, --all, or pipe paths via stdin\n",
    );
    return 1;
  }

  let rawBuffer;
  try {
    if (runtime.stdinBuffer !== undefined) {
      if (Buffer.isBuffer(runtime.stdinBuffer)) {
        rawBuffer = runtime.stdinBuffer;
      } else {
        rawBuffer = Buffer.from(String(runtime.stdinBuffer), "utf8");
      }
    } else {
      rawBuffer = fs.readFileSync(0);
    }
  } catch (error) {
    let message = String(error);
    if (error instanceof Error) {
      message = error.message;
    }
    return handleReadFailure(
      options,
      "stdin",
      undefined,
      undefined,
      message,
      writeStdout,
      writeStderr,
    );
  }

  let parsedPaths;
  try {
    if (options.nameStatusZ) {
      parsedPaths = parseGitNameStatusZ(rawBuffer);
    } else {
      parsedPaths = rawBuffer.toString("utf8").split(/\r?\n/);
    }
  } catch (error) {
    let message = String(error);
    if (error instanceof Error) {
      message = error.message;
    }
    return handleReadFailure(
      options,
      "stdin",
      undefined,
      undefined,
      message,
      writeStdout,
      writeStderr,
    );
  }

  const evaluation = evaluateCiSurfaces(parsedPaths);
  const payload = {
    mode: "stdin",
    status: evaluation.status,
    fallbackToAll: evaluation.fallbackToAll,
    changedPaths: evaluation.changedPaths,
    unknownPaths: evaluation.unknownPaths,
    surfaces: evaluation.surfaces,
  };
  writeStdout(formatOutputs(payload, options.format));
  return 0;
}

/**
 * 判断当前模块是否作为 CLI 入口直接启动；通过 `realpathSync` 兼容 macOS `/tmp` 等软链别名路径。
 *
 * @returns 直接作为主脚本启动时返回 `true`
 * @throws {never} 路径解析失败时安全返回 `false`
 */
function isDirectCliInvocation() {
  if (!process.argv[1]) {
    return false;
  }

  const entryPath = path.resolve(process.argv[1]);
  const modulePath = fileURLToPath(import.meta.url);
  if (entryPath === modulePath) {
    return true;
  }

  try {
    return fs.realpathSync(entryPath) === fs.realpathSync(modulePath);
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  runDetectCiSurfacesCli(process.argv.slice(2))
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      let message = String(error);
      if (error instanceof Error) {
        message = error.message;
      }
      process.stderr.write(`[detect-ci-surfaces] ${message}\n`);
      process.exitCode = 1;
    });
}
