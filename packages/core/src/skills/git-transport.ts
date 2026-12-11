import * as childProcess from "node:child_process";
import * as fs from "node:fs/promises";
import path from "node:path";
import { gitPackageDirectoryPattern } from "../git-package-directory";
import { parseGitRepo } from "@prompthub/shared/utils/git-repo";
import { getSkillPackageReadErrorCode } from "@prompthub/shared/utils/skill-package-read-error";
import {
  sanitizeSkillPackageDiagnostic,
  sanitizeSkillPackageSourceUrl,
} from "./package-operation";
import { validateSkillGitDirectory } from "./git-source";
import { stopNativeCommand } from "../native-process";

const GIT_ACQUISITION_TIMEOUT_MS = 60_000;
const GIT_DIAGNOSTIC_MAX_CHARS = 32_768;
const GIT_COMMIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/iu;
const NON_FALLBACK_COMMIT_FETCH_CODES: ReadonlySet<string> = new Set([
  "github-authentication",
  "gitlab-authentication",
  "ssh-authentication",
  "ssh-host-key",
  "proxy-unavailable",
  "network-timeout",
  "tls-error",
  "storage-full",
  "git-unavailable",
]);

interface GitRunContext {
  source: string;
  environment?: NodeJS.ProcessEnv;
  deadline: number;
  cwd?: string;
  isGitLabTarget?: boolean;
}

/**
 * 判断检出目标引用是否为十六进制 Git commit SHA（7~40 位）。
 *
 * @param ref - 已裁剪的 Git 引用字符串
 * @returns 符合十六进制提交 SHA 格式时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function isGitCommitSha(ref: string): boolean {
  return GIT_COMMIT_SHA_PATTERN.test(ref);
}

/**
 * 判断按 commit SHA 浅拉失败时是否应立即中止而不回落全量 `git fetch origin`
 * （认证失败、超时、代理/TLS 异常、磁盘满或 Git 不可用均不应重复拉取）。
 *
 * @param error - 浅拉抛出的异常
 * @param context - 当前 Git 执行上下文
 * @returns 应直接中止并向上抛错时返回 `true`
 * @throws {never} 本函数不主动抛出异常
 */
function shouldAbortCommitFetchFallback(
  error: unknown,
  context: GitRunContext,
): boolean {
  if (error instanceof GitExecutableUnavailableError) {
    return true;
  }
  if (context.deadline - Date.now() <= 0) {
    return true;
  }
  const code = getSkillPackageReadErrorCode(error);
  return NON_FALLBACK_COMMIT_FETCH_CODES.has(code);
}

/**
 * 通过标准 Git `init` + `remote add` + 可选 `sparse-checkout` + `fetch` + `checkout --detach`
 * 精确检出指定 commit SHA；若远端不支持浅拉单 SHA，则自动回落 `git fetch origin` 后再检出。
 *
 * @param normalizedUrl - 经安全校验的远端仓库 URL
 * @param destination - 目标检出目录
 * @param commitRef - 经校验的十六进制 commit SHA
 * @param selected - 规范化后的仓库内相对目录（根级为 `.`）
 * @param context - Git 执行上下文（超时、环境变量与 GitLab 标记）
 * @returns 检出完成后正常返回
 * @throws {Error} 任意 Git 子进程失败时清理目标目录并抛出脱敏错误
 */
async function cloneRepositoryAtCommit(
  normalizedUrl: string,
  destination: string,
  commitRef: string,
  selected: string,
  context: GitRunContext,
): Promise<void> {
  await fs.mkdir(destination, { recursive: true });
  const checkoutContext: GitRunContext = {
    ...context,
    cwd: destination,
  };

  try {
    await runGit(["init"], checkoutContext);
    await runGit(["remote", "add", "origin", normalizedUrl], checkoutContext);

    if (selected !== ".") {
      await runGit(
        ["sparse-checkout", "set", "--no-cone", "--stdin"],
        checkoutContext,
        `${gitPackageDirectoryPattern(selected)}\n`,
      );
    }

    try {
      await runGit(
        ["fetch", "--depth", "1", "origin", commitRef],
        checkoutContext,
      );
    } catch (fetchError) {
      if (shouldAbortCommitFetchFallback(fetchError, checkoutContext)) {
        throw fetchError;
      }
      await runGit(["fetch", "origin"], checkoutContext);
    }

    await runGit(["checkout", "--detach", commitRef], checkoutContext);
  } catch (error) {
    await fs
      .rm(destination, { recursive: true, force: true })
      .catch(() => undefined);
    throw error;
  }
}

export class GitExecutableUnavailableError extends Error {
  constructor() {
    super(
      "GIT_EXECUTABLE_UNAVAILABLE: Git is not installed or is not available in PATH",
    );
    this.name = "GitExecutableUnavailableError";
  }
}

export function createGitLaunchError(error: unknown, operation: string): Error {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? error.code
      : undefined;
  return code === "ENOENT" || code === "EACCES"
    ? new GitExecutableUnavailableError()
    : new Error(`${operation}: ${sanitizeSkillPackageDiagnostic(error)}`);
}

const GITLAB_AUTH_FAILURE_PATTERN =
  /http (?:401|403)|authentication failed|could not read username|access denied|invalid token|the requested url returned error: 40[13]/i;

/**
 * 构造 Git 子进程退出错误并附加稳定的 `SKILL_PACKAGE_READ:*` 错误码标记。
 * 当目标为已识别的 GitLab 主机且 stderr 属于认证拒绝时，归类为 `gitlab-authentication`。
 *
 * @param operation - Git 操作描述（如 `Git clone`）
 * @param code - 进程退出码
 * @param stderr - 子进程标准错误输出
 * @param options - 可选上下文（标记是否为 GitLab 仓库目标）
 * @returns 脱敏后的错误对象
 * @throws {never} 本函数仅构造错误对象，不主动抛出异常
 */
export function createGitProcessError(
  operation: string,
  code: number | null,
  stderr: string,
  options?: { isGitLabTarget?: boolean },
): Error {
  let reason = getSkillPackageReadErrorCode(stderr);
  if (
    options?.isGitLabTarget === true &&
    reason !== "ssh-authentication" &&
    reason !== "ssh-host-key" &&
    GITLAB_AUTH_FAILURE_PATTERN.test(stderr)
  ) {
    reason = "gitlab-authentication";
  }
  let marker = "";
  if (reason !== "read-failed") {
    marker = `SKILL_PACKAGE_READ:${reason}; `;
  }
  return new Error(
    `${marker}${operation} failed with code ${code}: ${sanitizeSkillPackageDiagnostic(stderr)}`,
  );
}

function validateRemote(url: string): void {
  const repo = parseGitRepo(url);
  if (repo?.protocol === "ssh") return;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:")
    throw new Error("Only HTTPS or git@<host> SSH clone URLs are allowed");
}

/** Shared process boundary. A native adapter may additionally allow validated LAN HTTP. */
export async function cloneSkillRepository(
  url: string,
  destination: string,
  branch?: string,
  directory?: string,
  validateUrl: (url: string) => void | Promise<void> = validateRemote,
  environment?: NodeJS.ProcessEnv,
  options?: { isGitLabTarget?: boolean },
): Promise<void> {
  const source = url.trim();
  if (!source || source.startsWith("-") || /[\u0000\r\n]/u.test(source)) {
    throw new Error("Invalid Git clone URL");
  }
  const ref = branch?.trim();
  if (ref && (ref.startsWith("-") || /[\u0000\r\n]/u.test(ref)))
    throw new Error("Invalid Git branch");
  if (directory !== undefined) validateSkillGitDirectory(directory);
  const selected =
    directory === undefined ? "." : path.posix.normalize(directory);
  const normalized = parseGitRepo(source)?.cloneUrl ?? source;
  await validateUrl(normalized);
  const context: GitRunContext = {
    source,
    environment,
    deadline: Date.now() + GIT_ACQUISITION_TIMEOUT_MS,
    isGitLabTarget: options?.isGitLabTarget === true,
  };
  if (ref && isGitCommitSha(ref)) {
    await cloneRepositoryAtCommit(normalized, destination, ref, selected, context);
    return;
  }
  const args = [
    "clone",
    "--depth",
    "1",
    ...(selected === "." ? [] : ["--filter=blob:none", "--no-checkout"]),
    ...(ref ? ["--branch", ref] : []),
    "--",
    normalized,
    destination,
  ];
  await runGit(args, context);
  if (selected === ".") return;
  const checkoutContext = { ...context, cwd: destination };
  await runGit(
    ["sparse-checkout", "set", "--no-cone", "--stdin"],
    checkoutContext,
    `${gitPackageDirectoryPattern(selected)}\n`,
  );
  await runGit(["checkout"], checkoutContext);
}

function runGit(
  args: string[],
  context: GitRunContext,
  input?: string,
): Promise<void> {
  const remainingMs = context.deadline - Date.now();
  const timeoutError = (): Error =>
    new Error(
      `Git acquisition timed out after ${GIT_ACQUISITION_TIMEOUT_MS / 1000}s for URL: ${sanitizeSkillPackageSourceUrl(context.source)}`,
    );
  if (remainingMs <= 0) return Promise.reject(timeoutError());
  return new Promise((resolve, reject) => {
    const proc = childProcess.spawn("git", args, {
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: context.environment,
      cwd: context.cwd,
      windowsHide: true,
      // Git may spawn SSH/helpers that inherit stdio; own their POSIX process group.
      detached: process.platform !== "win32",
    });
    let diagnostic = "";
    let failure: Error | undefined;
    let stopping = false;
    const stop = (error: Error): void => {
      failure ??= error;
      if (stopping) return;
      stopping = true;
      stopGitProcess(proc);
    };
    const timeout = setTimeout(() => stop(timeoutError()), remainingMs);
    proc.stdout?.on("data", () => undefined);
    proc.stderr?.on("data", (data: Buffer | string) => {
      diagnostic = (diagnostic + data.toString()).slice(
        -GIT_DIAGNOSTIC_MAX_CHARS,
      );
    });
    proc.on("close", (code) => {
      clearTimeout(timeout);
      if (failure) reject(failure);
      else if (code !== 0)
        reject(
          createGitProcessError(`Git ${args[0]}`, code, diagnostic, {
            isGitLabTarget: context.isGitLabTarget,
          }),
        );
      else {
        if (/warning:/iu.test(diagnostic))
          console.warn(sanitizeSkillPackageDiagnostic(diagnostic));
        resolve();
      }
    });
    proc.on("error", (error) => {
      failure ??= createGitLaunchError(error, `Git ${args[0]} error`);
      // Failed spawn has no running child to await; launched processes await close.
      if (!proc.pid) {
        clearTimeout(timeout);
        reject(failure);
      }
    });
    proc.stdin?.on("error", (error) =>
      stop(createGitLaunchError(error, "Git input error")),
    );
    proc.stdin?.end(input);
  });
}

function stopGitProcess(proc: childProcess.ChildProcess): void {
  if (process.platform === "win32" || !proc.pid) return stopNativeCommand(proc);
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH")
      return;
    console.error(
      "Failed to terminate Git process group:",
      sanitizeSkillPackageDiagnostic(error),
    );
    stopNativeCommand(proc);
  }
}
