import { spawn } from "node:child_process";
import process from "node:process";

const DEFAULT_GIT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_GIT_OUTPUT_BYTES = 10 * 1024 * 1024;
const MAX_STDERR_CHARS = 4_096;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/u;
const SINGLE_PATH_STATUS_PATTERN = /^[ADMTUXB]$/;
const PAIR_PATH_STATUS_PATTERN = /^[RC](?:100|0?\d{1,2})?$/;
const BENIGN_DIFF_STDERR_PATTERNS = [
  /^warning:\s+inexact rename detection was skipped/i,
  /^warning:\s+you may want to set your diff\.renameLimit/i,
];

export const READ_ERROR_POLICIES = Object.freeze(["fail", "expand"]);

/**
 * 校验用于 `git diff` 的引用名，阻断空值、控制字符及以 `-` 开头导致的选项注入。
 *
 * @param ref - 待校验的 Git 引用或提交哈希
 * @param optionName - 参数名（用于错误提示）
 * @returns 去除首尾空白后的合法引用名
 * @throws {Error} 当引用为空、包含控制字符或以 `-` 开头时抛出
 */
export function validateGitRef(ref, optionName) {
  if (typeof ref !== "string") {
    throw new Error(`Invalid git ref for ${optionName}: expected a string`);
  }

  const trimmed = ref.trim();
  if (trimmed.length === 0) {
    throw new Error(`Invalid git ref for ${optionName}: ref cannot be empty`);
  }

  if (trimmed.startsWith("-")) {
    throw new Error(
      `Invalid git ref for ${optionName}: ref cannot start with '-'`,
    );
  }

  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid git ref for ${optionName}: ref contains control characters`,
    );
  }

  return trimmed;
}

/**
 * 解析 `git diff --name-status -z -M` 的 NUL 分隔输出。
 *
 * 完整保留新增（`A`）、修改（`M`）、删除（`D`）、类型变更（`T`）、未合并（`U`）
 * 以及改名/复制（`R`/`C`）的源路径与目标路径；对截断或畸形记录直接抛错，避免误判为空差异。
 *
 * @param rawOutput - `git diff --name-status -z` 原始输出
 * @returns 去重且保序的变更文件路径数组
 * @throws {Error} 当输入类型非法、缺少结尾 NUL 分隔符或记录结构不完整时抛出
 */
export function parseGitNameStatusZ(rawOutput) {
  let text = "";
  if (Buffer.isBuffer(rawOutput)) {
    text = rawOutput.toString("utf8");
  } else if (typeof rawOutput === "string") {
    text = rawOutput;
  } else {
    throw new Error("Expected string or Buffer for git --name-status -z output");
  }

  if (text.length === 0) {
    return [];
  }

  if (!text.endsWith("\0")) {
    throw new Error(
      "Malformed git diff --name-status -z output: missing trailing NUL",
    );
  }

  const tokens = text.slice(0, -1).split("\0");
  const seen = new Set();
  const paths = [];
  let index = 0;

  while (index < tokens.length) {
    const status = tokens[index];
    if (PAIR_PATH_STATUS_PATTERN.test(status)) {
      if (index + 2 >= tokens.length) {
        throw new Error(
          `Malformed git diff --name-status -z rename/copy record for ${status}`,
        );
      }

      const oldPath = tokens[index + 1];
      const newPath = tokens[index + 2];
      if (oldPath.length === 0 || newPath.length === 0) {
        throw new Error(
          `Malformed git diff --name-status -z rename/copy path for ${status}`,
        );
      }

      if (!seen.has(oldPath)) {
        seen.add(oldPath);
        paths.push(oldPath);
      }
      if (!seen.has(newPath)) {
        seen.add(newPath);
        paths.push(newPath);
      }

      index += 3;
      continue;
    }

    if (SINGLE_PATH_STATUS_PATTERN.test(status)) {
      if (index + 1 >= tokens.length) {
        throw new Error(
          `Malformed git diff --name-status -z record for ${status}`,
        );
      }

      const filePath = tokens[index + 1];
      if (filePath.length === 0) {
        throw new Error(
          `Malformed git diff --name-status -z empty path for ${status}`,
        );
      }

      if (!seen.has(filePath)) {
        seen.add(filePath);
        paths.push(filePath);
      }

      index += 2;
      continue;
    }

    throw new Error(
      `Unsupported git diff --name-status -z status token: ${status}`,
    );
  }

  return paths;
}

/**
 * 解析 `git ls-files --others --exclude-standard -z` 的 NUL 分隔路径输出。
 *
 * @param rawOutput - `git ls-files -z` 原始输出
 * @returns 去重且保序的未跟踪文件路径数组
 * @throws {Error} 当输入类型非法或非空输出缺少结尾 NUL 分隔符时抛出
 */
export function parseGitNulPathList(rawOutput) {
  let text = "";
  if (Buffer.isBuffer(rawOutput)) {
    text = rawOutput.toString("utf8");
  } else if (typeof rawOutput === "string") {
    text = rawOutput;
  } else {
    throw new Error("Expected string or Buffer for git -z path output");
  }

  if (text.length === 0) {
    return [];
  }

  if (!text.endsWith("\0")) {
    throw new Error("Malformed git -z path list: missing trailing NUL");
  }

  const tokens = text.slice(0, -1).split("\0");
  const seen = new Set();
  const paths = [];
  for (const token of tokens) {
    if (token.length === 0) {
      throw new Error("Malformed git -z path list: empty path entry");
    }
    if (!seen.has(token)) {
      seen.add(token);
      paths.push(token);
    }
  }

  return paths;
}

/**
 * 检查退出码为 0 的 Git 命令 stderr，识别导致扫描不全的告警（如 `Permission denied`）。
 *
 * @param stderr - 命令标准错误输出
 * @param allowRenameLimitWarning - 是否允许 `git diff` 仅提示跳过非精确改名检测的无害告警
 * @returns 阻断性的诊断文本；若无阻断告警则返回 `null`
 * @throws {never} 本函数仅做字符串匹配，不抛出异常
 */
function findBlockingGitStderr(stderr, allowRenameLimitWarning) {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return null;
  }

  const blockingLines = [];
  for (const line of lines) {
    let benign = false;
    if (allowRenameLimitWarning) {
      for (const pattern of BENIGN_DIFF_STDERR_PATTERNS) {
        if (pattern.test(line)) {
          benign = true;
          break;
        }
      }
    }
    if (!benign) {
      blockingLines.push(line);
    }
  }

  if (blockingLines.length === 0) {
    return null;
  }

  return blockingLines.join("; ");
}

/**
 * 以禁用 shell 与输出上限保护的方式执行只读 Git 命令。
 *
 * 除检查非零退出码、超时与输出上限外，还会拦截退出码为 0 但 stderr 报出权限或扫描不全告警的场景，
 * 防止不可读目录被静默误判为无变化。
 *
 * @param args - 传递给 `git` 的参数数组
 * @param options - 执行目录、超时、最大输出字节限制与 stderr 校验策略
 * @returns 原始 stdout Buffer
 * @throws {Error} 当命令启动失败、超时、超出输出上限、返回非零退出码或产生不完整扫描告警时抛出
 */
function runGitRawCommand(args, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_GIT_OUTPUT_BYTES;
  const allowRenameLimitWarning = options.allowRenameLimitWarning === true;

  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = [];
    let byteCount = 0;
    let stderr = "";
    let timedOut = false;
    let exceededLimit = false;

    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    timeout.unref();

    child.stdout.on("data", (chunk) => {
      byteCount += chunk.length;
      if (byteCount > maxBytes) {
        exceededLimit = true;
        child.kill("SIGTERM");
        return;
      }
      chunks.push(chunk);
    });

    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${chunk.toString("utf8")}`.slice(-MAX_STDERR_CHARS);
    });

    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });

    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (exceededLimit) {
        reject(new Error(`Git changed-path output exceeded ${maxBytes} bytes`));
        return;
      }
      if (timedOut) {
        reject(new Error(`Git changed-path command timed out after ${timeoutMs}ms`));
        return;
      }
      if (code !== 0) {
        const trimmedStderr = stderr.trim();
        if (trimmedStderr.length > 0) {
          reject(new Error(trimmedStderr));
          return;
        }
        if (signal) {
          reject(new Error(`git terminated by signal ${signal}`));
          return;
        }
        reject(new Error(`git exited with code ${String(code)}`));
        return;
      }

      const blockingStderr = findBlockingGitStderr(
        stderr,
        allowRenameLimitWarning,
      );
      if (blockingStderr !== null) {
        reject(new Error(`Incomplete git scan: ${blockingStderr}`));
        return;
      }

      resolve(Buffer.concat(chunks));
    });
  });
}

/**
 * 合并多组变更路径并保持首次出现顺序去重。
 *
 * @param groups - 路径数组列表
 * @returns 去重后的路径数组
 * @throws {never} 本函数仅执行内存集合去重，不抛出异常
 */
function mergeUniquePaths(groups) {
  const seen = new Set();
  const merged = [];
  for (const group of groups) {
    for (const entry of group) {
      if (!seen.has(entry)) {
        seen.add(entry);
        merged.push(entry);
      }
    }
  }
  return merged;
}

/**
 * 解析当前目录所属 Git 仓库根目录，避免依赖 `:/` 魔法 pathspec。
 *
 * 仅剥离末尾单个换行符，不裁剪路径首尾空格；若不在工作树或结果为空则抛错。
 *
 * @param options - 执行目录、超时与输出上限配置
 * @returns Git 仓库根目录绝对路径
 * @throws {Error} 当目录不在 Git 工作树中、命令失败或输出为空时抛出
 */
async function resolveGitRepoRoot(options) {
  const rootBuffer = await runGitRawCommand(
    [
      "-c",
      "core.quotepath=false",
      "rev-parse",
      "--show-toplevel",
    ],
    {
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
      allowRenameLimitWarning: false,
    },
  );
  const repoRoot = rootBuffer.toString("utf8").replace(/\r?\n$/, "");
  if (repoRoot.length === 0) {
    throw new Error("Failed to resolve git repository root");
  }
  return repoRoot;
}

/**
 * 按显式基线到候选或工作树模式采集 Git 变更路径，并将读取失败与真实空差异严格分离。
 *
 * 先定位 Git 仓库根目录并在根目录执行 `-- .` 采集，确保子目录启动与 `GIT_LITERAL_PATHSPECS=1`
 * 环境下均可完整覆盖全仓变更，同时不修改宿主机任何 Git 配置。
 *
 * @param options - 采集配置（`cwd`、`baseRef`、`headRef`、`timeoutMs`、`maxBytes`）
 * @returns 结构化采集结果（成功时 `ok: true`，读取失败时 `ok: false` 并附 `error`）
 * @throws {Error} 当参数组合非法（如仅传 `headRef` 未传 `baseRef` 或引用非法）时同步抛出
 */
export async function collectGitChangedPaths(options = {}) {
  const hasBase = typeof options.baseRef === "string";
  const hasHead = typeof options.headRef === "string";

  if (hasHead && !hasBase) {
    throw new Error("--head requires --base");
  }

  let mode = "working-tree";
  let baseRef = "HEAD";
  let headRef = null;

  if (hasBase && hasHead) {
    mode = "ref-range";
    baseRef = validateGitRef(options.baseRef, "--base");
    headRef = validateGitRef(options.headRef, "--head");
  } else if (hasBase) {
    mode = "base-to-working-tree";
    baseRef = validateGitRef(options.baseRef, "--base");
  }

  try {
    const repoRoot = await resolveGitRepoRoot(options);
    const diffRunOptions = {
      cwd: repoRoot,
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
      allowRenameLimitWarning: true,
    };
    const lsFilesRunOptions = {
      cwd: repoRoot,
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
      allowRenameLimitWarning: false,
    };

    if (mode === "ref-range") {
      const diffBuffer = await runGitRawCommand(
        [
          "-c",
          "core.quotepath=false",
          "-c",
          "diff.relative=false",
          "diff",
          "--no-ext-diff",
          "--name-status",
          "-z",
          "-M",
          baseRef,
          headRef,
          "--",
          ".",
        ],
        diffRunOptions,
      );
      const paths = parseGitNameStatusZ(diffBuffer);
      return {
        ok: true,
        mode,
        baseRef,
        headRef,
        paths,
      };
    }

    const [diffBuffer, untrackedBuffer] = await Promise.all([
      runGitRawCommand(
        [
          "-c",
          "core.quotepath=false",
          "-c",
          "diff.relative=false",
          "diff",
          "--no-ext-diff",
          "--name-status",
          "-z",
          "-M",
          baseRef,
          "--",
          ".",
        ],
        diffRunOptions,
      ),
      runGitRawCommand(
        [
          "-c",
          "core.quotepath=false",
          "ls-files",
          "--full-name",
          "--others",
          "--exclude-standard",
          "-z",
          "--",
          ".",
        ],
        lsFilesRunOptions,
      ),
    ]);

    const trackedPaths = parseGitNameStatusZ(diffBuffer);
    const untrackedPaths = parseGitNulPathList(untrackedBuffer);
    return {
      ok: true,
      mode,
      baseRef,
      headRef,
      paths: mergeUniquePaths([trackedPaths, untrackedPaths]),
    };
  } catch (error) {
    let message = String(error);
    if (error instanceof Error) {
      message = error.message;
    }
    return {
      ok: false,
      mode,
      baseRef,
      headRef,
      paths: [],
      error: message,
    };
  }
}
