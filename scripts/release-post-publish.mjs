import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STABLE_RELEASE_TAG_PATTERN = /^v(\d+\.\d+\.\d+)$/;
const EXPECTED_CLI_PACKAGE_NAME = "prompthub-cli";
const EXPECTED_CLI_ACCESS = "public";
const EXPECTED_DISPATCH_EVENT_TYPE = "prompthub-release-published";
const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
const GITHUB_API_BASE_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";
const EXPECTED_DISPATCH_HTTP_STATUS = 204;
const NPMRC_FILE_MODE = 0o600;
const CHILD_MAX_BUFFER_BYTES = 10 * 1024 * 1024;
const CHILD_TIMEOUT_MS = 120_000;
const DISPATCH_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NPM_ERROR_CODE_LINE_PATTERN = /^npm\s+(?:ERR!|error)\s+code\s+([A-Z0-9_]+)\s*$/i;
const NPM_NOT_FOUND_ERROR_CODE = "E404";

/**
 * 解析纯稳定版发布标签并返回对应 SemVer 版本号。
 *
 * 仅接受 `v<major>.<minor>.<patch>` 形式的纯稳定标签，拒绝草稿占位符、
 * 预发布后缀（`-alpha` / `-beta` / `-rc`）与非 SemVer 标签。
 *
 * @param {string} tag 待校验的发布标签
 * @returns {{ tag: string, version: string } | null} 合法稳定标签及其版本号，否则返回 null
 * @throws {Error} 本函数不主动抛出异常
 */
export function parseStableReleaseTag(tag) {
  if (typeof tag !== "string") {
    return null;
  }

  const trimmed = tag.trim();
  const match = trimmed.match(STABLE_RELEASE_TAG_PATTERN);
  if (!match) {
    return null;
  }

  return {
    tag: trimmed,
    version: match[1],
  };
}

/**
 * 规范化传给 `npm publish` 的本地 tarball 路径参数。
 *
 * npm 11 会把不含 `./`、`../` 或绝对路径前缀的 `dir/file.tgz` 误识别为
 * GitHub `owner/repo` 简写并发起 `git ls-remote`。本函数强制为相对路径
 * 补齐 `./` 前缀，同时保留绝对路径原貌。
 *
 * @param {string} tarballPath 原始 tarball 文件路径
 * @returns {string} 可安全传给 `npm publish` 的本地文件路径参数
 * @throws {Error} 当路径为空时抛出异常
 */
export function normalizeLocalTarballArg(tarballPath) {
  if (typeof tarballPath !== "string" || tarballPath.trim().length === 0) {
    throw new Error("CLI tarball path is required");
  }

  const trimmed = tarballPath.trim();
  if (
    path.isAbsolute(trimmed) ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../")
  ) {
    return trimmed;
  }

  return `./${trimmed}`;
}

/**
 * 校验已发布的 GitHub Release 元数据是否满足稳定版正式发布门槛。
 *
 * @param {string} expectedTag 期望的稳定发布标签
 * @param {Record<string, unknown>} releaseMeta `gh release view --json` 解析后的对象
 * @returns {{ eligible: boolean, skipReason: string, tag: string, version: string, cliAssetName: string }} 校验结果
 * @throws {Error} 当元数据缺失必需字段或正式发布缺少目标 CLI 附件时抛出异常
 */
export function evaluatePublishedRelease(expectedTag, releaseMeta) {
  const parsedTag = parseStableReleaseTag(expectedTag);
  if (!parsedTag) {
    return {
      eligible: false,
      skipReason: `non-stable tag (${String(expectedTag)})`,
      tag: String(expectedTag),
      version: "",
      cliAssetName: "",
    };
  }

  if (typeof releaseMeta !== "object" || releaseMeta === null) {
    throw new Error("Invalid GitHub release metadata payload");
  }

  if (typeof releaseMeta.isDraft !== "boolean") {
    throw new Error("GitHub release metadata is missing boolean isDraft");
  }

  if (typeof releaseMeta.isPrerelease !== "boolean") {
    throw new Error("GitHub release metadata is missing boolean isPrerelease");
  }

  if (releaseMeta.isDraft) {
    return {
      eligible: false,
      skipReason: "draft release",
      tag: parsedTag.tag,
      version: parsedTag.version,
      cliAssetName: "",
    };
  }

  if (releaseMeta.isPrerelease) {
    return {
      eligible: false,
      skipReason: "prerelease",
      tag: parsedTag.tag,
      version: parsedTag.version,
      cliAssetName: "",
    };
  }

  if (releaseMeta.tagName !== parsedTag.tag) {
    throw new Error(
      `GitHub release tagName mismatch: expected ${parsedTag.tag}, got ${String(releaseMeta.tagName)}`,
    );
  }

  const expectedAssetName = `${EXPECTED_CLI_PACKAGE_NAME}-${parsedTag.version}.tgz`;
  const assets = releaseMeta.assets;
  if (!Array.isArray(assets)) {
    throw new Error("GitHub release metadata is missing assets array");
  }

  const hasExpectedAsset = assets.some((asset) => {
    return (
      typeof asset === "object" &&
      asset !== null &&
      asset.name === expectedAssetName
    );
  });

  if (!hasExpectedAsset) {
    throw new Error(
      `Published release ${parsedTag.tag} is missing required CLI asset ${expectedAssetName}`,
    );
  }

  return {
    eligible: true,
    skipReason: "",
    tag: parsedTag.tag,
    version: parsedTag.version,
    cliAssetName: expectedAssetName,
  };
}

/**
 * 校验 CLI tarball 解包后的 `package.json` 元数据与目标稳定版严格一致。
 *
 * @param {string} tarballPath 本地 CLI tarball 文件路径
 * @param {string} expectedVersion 期望版本号（与稳定标签去除 `v` 前缀一致）
 * @returns {Record<string, unknown>} 校验通过的 manifest 对象
 * @throws {Error} 当文件不存在、包名/版本/公开配置/可执行入口不匹配时抛出异常
 */
export function verifyCliTarballManifest(tarballPath, expectedVersion) {
  const resolvedPath = path.resolve(tarballPath);
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new Error(`Expected verified CLI tarball not found: ${tarballPath}`);
  }

  const manifestText = execFileSync(
    "tar",
    ["-xOf", resolvedPath, "package/package.json"],
    {
      encoding: "utf8",
      maxBuffer: CHILD_MAX_BUFFER_BYTES,
      timeout: CHILD_TIMEOUT_MS,
    },
  );

  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    let reason = String(error);
    if (error instanceof Error) {
      reason = error.message;
    }

    throw new Error(`Failed to parse package/package.json in tarball: ${reason}`);
  }

  if (manifest.name !== EXPECTED_CLI_PACKAGE_NAME) {
    throw new Error(
      `Unexpected CLI package name in tarball: expected ${EXPECTED_CLI_PACKAGE_NAME}, got ${String(manifest.name)}`,
    );
  }

  if (manifest.version !== expectedVersion) {
    throw new Error(
      `CLI tarball version mismatch: expected ${expectedVersion}, got ${String(manifest.version)}`,
    );
  }

  const publishAccess = manifest.publishConfig?.access;
  if (publishAccess !== EXPECTED_CLI_ACCESS) {
    throw new Error(
      `CLI tarball publishConfig.access must be ${EXPECTED_CLI_ACCESS}, got ${String(publishAccess)}`,
    );
  }

  const binEntry = manifest.bin?.prompthub;
  if (typeof binEntry !== "string" || binEntry.trim().length === 0) {
    throw new Error("CLI tarball is missing bin.prompthub entry");
  }

  return manifest;
}

/**
 * 默认子进程执行器（返回退出码与标准输出/错误，不吞异常）。
 *
 * @param {string} command 可执行命令名
 * @param {string[]} args 参数列表
 * @param {{ env?: NodeJS.ProcessEnv, cwd?: string }} [options] 执行选项
 * @returns {{ status: number, stdout: string, stderr: string }} 执行结果
 * @throws {Error} 当进程无法启动时抛出异常
 */
function defaultRunCommand(command, args, options = {}) {
  try {
    const stdout = execFileSync(command, args, {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
      maxBuffer: CHILD_MAX_BUFFER_BYTES,
      timeout: CHILD_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      status: 0,
      stdout,
      stderr: "",
    };
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      typeof error.status === "number"
    ) {
      return {
        status: error.status,
        stdout: String(error.stdout ?? ""),
        stderr: String(error.stderr ?? ""),
      };
    }

    throw error;
  }
}

/**
 * 严格判定 `npm view --json` 的失败输出是否明确为 `E404`（目标版本不存在）。
 *
 * 优先解析 stdout 中的结构化 JSON `error.code`：一旦存在结构化错误码，
 * 仅当 `error.code === "E404"` 才放行，绝不被 `E503` 等错误的描述文本中
 * 偶然包含的 `"404 Not Found"` 或 `"E404"` 字样误导；缺少结构化错误时，
 * 仅认可 stderr 中明确的 `npm error code E404` 错误码行且不得与其它错误码冲突。
 *
 * @param {string} stdout 子进程标准输出
 * @param {string} stderr 子进程标准错误
 * @returns {boolean} 是否明确为 npm `E404`
 * @throws {Error} 本函数不主动抛出异常
 */
function isExplicitNpmNotFound(stdout, stderr) {
  const trimmedStdout = stdout.trim();
  if (trimmedStdout.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmedStdout);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        typeof parsed.error === "object" &&
        parsed.error !== null
      ) {
        if (typeof parsed.error.code === "string") {
          return parsed.error.code.toUpperCase() === NPM_NOT_FOUND_ERROR_CODE;
        }
        return false;
      }
    } catch {
      // Fall through to strict stderr code line inspection only when stdout is not JSON.
    }
  }

  const matchedCodes = [];
  for (const line of stderr.split(/\r?\n/)) {
    const codeMatch = line.trim().match(NPM_ERROR_CODE_LINE_PATTERN);
    if (codeMatch) {
      matchedCodes.push(codeMatch[1].toUpperCase());
    }
  }

  if (matchedCodes.length === 0) {
    return false;
  }

  return matchedCodes.every((code) => {
    return code === NPM_NOT_FOUND_ERROR_CODE;
  });
}

/**
 * 查询 npm registry 中指定包版本是否已存在，并严格区分 E404 与网络/鉴权/服务异常。
 *
 * 仅当 registry 明确返回结构化 `error.code === "E404"` 或唯一明确的
 * `npm error code E404` 行时判定为未发布；任何超时、5xx（即使错误文案提及 404）
 * 或冲突错误码直接抛出异常中断发布，避免在未知状态下盲目重复推送。
 *
 * @param {string} packageName npm 包名
 * @param {string} version 目标版本号
 * @param {{ registryUrl?: string, runCommand?: typeof defaultRunCommand, env?: NodeJS.ProcessEnv }} [options] 查询选项
 * @returns {"exists" | "not_found"} 版本存在状态
 * @throws {Error} 当查询返回意外输出或发生非 E404 错误时抛出异常
 */
export function queryNpmPackageVersionStatus(
  packageName,
  version,
  options = {},
) {
  const registryUrl = options.registryUrl ?? DEFAULT_NPM_REGISTRY;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const result = runCommand(
    "npm",
    [
      "view",
      `${packageName}@${version}`,
      "version",
      `--registry=${registryUrl}`,
      "--json",
    ],
    { env: options.env },
  );

  if (result.status === 0) {
    const rawOutput = result.stdout.trim();
    if (rawOutput.length === 0) {
      throw new Error(
        `Unexpected empty output from npm view for ${packageName}@${version}`,
      );
    }

    let parsedVersion = rawOutput;
    try {
      const jsonValue = JSON.parse(rawOutput);
      if (typeof jsonValue === "string") {
        parsedVersion = jsonValue.trim();
      }
    } catch {
      parsedVersion = rawOutput;
    }

    if (parsedVersion === version) {
      return "exists";
    }

    throw new Error(
      `Unexpected npm view version output for ${packageName}@${version}: ${rawOutput}`,
    );
  }

  if (isExplicitNpmNotFound(result.stdout, result.stderr)) {
    return "not_found";
  }

  const combinedOutput = `${result.stdout}\n${result.stderr}`;
  throw new Error(
    `npm registry check failed for ${packageName}@${version} (exit ${result.status}); aborting publish to avoid blind retry. Output: ${combinedOutput.trim()}`,
  );
}

/**
 * 写入 GitHub Actions step outputs 文件。
 *
 * @param {string | undefined} outputPath `GITHUB_OUTPUT` 文件路径
 * @param {Record<string, string>} values 键值对输出
 * @returns {void}
 * @throws {Error} 当文件不可写时抛出异常
 */
function appendGithubOutputs(outputPath, values) {
  if (!outputPath) {
    return;
  }

  const lines = [];
  for (const [key, value] of Object.entries(values)) {
    lines.push(`${key}=${value}`);
  }

  fs.appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

/**
 * 统一前置校验已发布稳定版 Release 并下载其原始 CLI 附件到本地目录。
 *
 * @param {{
 *   tag: string,
 *   assetsDir: string,
 *   githubOutput?: string,
 *   runCommand?: typeof defaultRunCommand,
 *   env?: NodeJS.ProcessEnv,
 * }} options 参数配置
 * @returns {{ eligible: boolean, skipReason: string, tag: string, version: string, cliTarball: string }} 准备结果
 * @throws {Error} 当 Release 状态异常、附件缺失或包内版本不匹配时抛出异常
 */
export function preparePostReleaseDistribution(options) {
  const runCommand = options.runCommand ?? defaultRunCommand;
  const parsedTag = parseStableReleaseTag(options.tag);
  if (!parsedTag) {
    const skipReason = `non-stable tag (${String(options.tag)})`;
    appendGithubOutputs(options.githubOutput, {
      eligible: "false",
      skip_reason: skipReason,
      tag: String(options.tag),
      version: "",
      cli_tarball: "",
    });
    console.log(
      `Tag ${String(options.tag)} is not a plain stable semver tag; skipping post-release distribution.`,
    );
    return {
      eligible: false,
      skipReason,
      tag: String(options.tag),
      version: "",
      cliTarball: "",
    };
  }

  const viewResult = runCommand(
    "gh",
    [
      "release",
      "view",
      parsedTag.tag,
      "--json",
      "tagName,isDraft,isPrerelease,assets",
    ],
    { env: options.env },
  );

  if (viewResult.status !== 0) {
    throw new Error(
      `Failed to query GitHub release ${parsedTag.tag} (exit ${viewResult.status}): ${viewResult.stderr.trim()}`,
    );
  }

  const releaseMeta = JSON.parse(viewResult.stdout);
  const evaluation = evaluatePublishedRelease(parsedTag.tag, releaseMeta);
  if (!evaluation.eligible) {
    appendGithubOutputs(options.githubOutput, {
      eligible: "false",
      skip_reason: evaluation.skipReason,
      tag: evaluation.tag,
      version: evaluation.version,
      cli_tarball: "",
    });
    console.log(
      `Release ${evaluation.tag} is not eligible (${evaluation.skipReason}); skipping post-release distribution.`,
    );
    return {
      eligible: false,
      skipReason: evaluation.skipReason,
      tag: evaluation.tag,
      version: evaluation.version,
      cliTarball: "",
    };
  }

  fs.mkdirSync(options.assetsDir, { recursive: true });
  const downloadResult = runCommand(
    "gh",
    [
      "release",
      "download",
      evaluation.tag,
      "--pattern",
      evaluation.cliAssetName,
      "--dir",
      options.assetsDir,
      "--clobber",
    ],
    { env: options.env },
  );

  if (downloadResult.status !== 0) {
    throw new Error(
      `Failed to download ${evaluation.cliAssetName} from release ${evaluation.tag}: ${downloadResult.stderr.trim()}`,
    );
  }

  const joinedTarballPath = path.posix.join(
    options.assetsDir.replaceAll("\\", "/"),
    evaluation.cliAssetName,
  );
  const normalizedTarballArg = normalizeLocalTarballArg(joinedTarballPath);
  verifyCliTarballManifest(normalizedTarballArg, evaluation.version);

  appendGithubOutputs(options.githubOutput, {
    eligible: "true",
    skip_reason: "",
    tag: evaluation.tag,
    version: evaluation.version,
    cli_tarball: normalizedTarballArg,
  });

  console.log(
    `Verified published stable release ${evaluation.tag} and staged ${normalizedTarballArg}.`,
  );

  return {
    eligible: true,
    skipReason: "",
    tag: evaluation.tag,
    version: evaluation.version,
    cliTarball: normalizedTarballArg,
  };
}

/**
 * 幂等发布经校验的 `prompthub-cli` 本地 tarball 至 npm 公开源。
 *
 * @param {{
 *   version: string,
 *   tarballPath: string,
 *   registryUrl?: string,
 *   provenance?: boolean,
 *   dryRun?: boolean,
 *   runCommand?: typeof defaultRunCommand,
 *   env?: NodeJS.ProcessEnv,
 * }} options 发布参数
 * @returns {{ published: boolean, skippedAlreadyPublished: boolean, tarballArg: string }} 发布结果
 * @throws {Error} 当 manifest 校验失败、npm 查询异常或 publish 失败时抛出异常
 */
export function publishVerifiedCliTarball(options) {
  const registryUrl = options.registryUrl ?? DEFAULT_NPM_REGISTRY;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const env = options.env ?? process.env;
  const provenance = options.provenance ?? true;
  const dryRun = options.dryRun ?? false;

  const parsedTag = parseStableReleaseTag(`v${options.version}`);
  if (!parsedTag) {
    throw new Error(
      `Refusing to publish non-stable CLI version: ${String(options.version)}`,
    );
  }

  if (!dryRun && (!env.NODE_AUTH_TOKEN || env.NODE_AUTH_TOKEN.trim().length === 0)) {
    throw new Error("NODE_AUTH_TOKEN is required for live npm publish");
  }

  const tarballArg = normalizeLocalTarballArg(options.tarballPath);
  verifyCliTarballManifest(tarballArg, parsedTag.version);

  const versionStatus = queryNpmPackageVersionStatus(
    EXPECTED_CLI_PACKAGE_NAME,
    parsedTag.version,
    { registryUrl, runCommand, env },
  );

  if (versionStatus === "exists") {
    console.log(
      `${EXPECTED_CLI_PACKAGE_NAME}@${parsedTag.version} is already published on npm; skipping idempotently.`,
    );
    return {
      published: false,
      skippedAlreadyPublished: true,
      tarballArg,
    };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "prompthub-npmrc-"));
  const npmrcPath = path.join(tempDir, ".npmrc");
  const registryHost = registryUrl.replace(/^https?:/, "").replace(/\/+$/, "");

  try {
    const npmrcLines = [
      `registry=${registryUrl.replace(/\/+$/, "")}/`,
      `${registryHost}/:_authToken=\${NODE_AUTH_TOKEN}`,
    ];
    fs.writeFileSync(npmrcPath, `${npmrcLines.join("\n")}\n`, {
      encoding: "utf8",
      mode: NPMRC_FILE_MODE,
    });
    fs.chmodSync(npmrcPath, NPMRC_FILE_MODE);

    const publishArgs = ["publish", tarballArg];
    if (provenance) {
      publishArgs.push("--provenance");
    }
    publishArgs.push("--access", EXPECTED_CLI_ACCESS);
    if (dryRun) {
      publishArgs.push("--dry-run");
    }

    const publishResult = runCommand("npm", publishArgs, {
      env: {
        ...env,
        NPM_CONFIG_USERCONFIG: npmrcPath,
      },
    });

    if (publishResult.status !== 0) {
      throw new Error(
        `npm publish failed for ${EXPECTED_CLI_PACKAGE_NAME}@${parsedTag.version} (exit ${publishResult.status}): ${publishResult.stderr.trim() || publishResult.stdout.trim()}`,
      );
    }

    console.log(
      `Published ${EXPECTED_CLI_PACKAGE_NAME}@${parsedTag.version} to npm from ${tarballArg}.`,
    );
    return {
      published: true,
      skippedAlreadyPublished: false,
      tarballArg,
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * 向目标官网仓库发送 `repository_dispatch` 通知触发稳定版重建。
 *
 * @param {{
 *   repo: string,
 *   tag: string,
 *   version: string,
 *   token: string,
 *   fetchImpl?: typeof fetch,
 * }} options 发送参数
 * @returns {Promise<{ repo: string, tag: string, version: string, status: number }>} 发送结果
 * @throws {Error} 当参数不合规或 GitHub API 未返回 HTTP 204 时抛出异常
 */
export async function dispatchWebsiteRebuild(options) {
  if (typeof options.repo !== "string" || !DISPATCH_REPO_PATTERN.test(options.repo)) {
    throw new Error(`Invalid dispatch repository slug: ${String(options.repo)}`);
  }

  const parsedTag = parseStableReleaseTag(options.tag);
  if (!parsedTag) {
    throw new Error(`Refusing to dispatch non-stable tag: ${String(options.tag)}`);
  }

  if (parsedTag.version !== options.version) {
    throw new Error(
      `Dispatch tag/version mismatch: tag ${parsedTag.tag} does not match version ${String(options.version)}`,
    );
  }

  if (typeof options.token !== "string" || options.token.trim().length === 0) {
    throw new Error("INTERNAL_WEBSITE_DISPATCH_TOKEN is required");
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = `${GITHUB_API_BASE_URL}/repos/${options.repo}/dispatches`;
  const payload = {
    event_type: EXPECTED_DISPATCH_EVENT_TYPE,
    client_payload: {
      tag: parsedTag.tag,
      version: parsedTag.version,
    },
  };

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${options.token}`,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (response.status !== EXPECTED_DISPATCH_HTTP_STATUS) {
    const errorBody = await response.text();
    throw new Error(
      `Failed to dispatch website rebuild (HTTP ${response.status}): ${errorBody}`,
    );
  }

  console.log(
    `Triggered website rebuild dispatch (${EXPECTED_DISPATCH_EVENT_TYPE}) for ${parsedTag.tag} (${parsedTag.version}).`,
  );

  return {
    repo: options.repo,
    tag: parsedTag.tag,
    version: parsedTag.version,
    status: response.status,
  };
}

/**
 * 解析简单命令行选项 `--key value`。
 *
 * @param {string[]} args 命令行参数数组
 * @returns {Map<string, string>} 选项键值表
 * @throws {Error} 当参数缺少取值或格式非法时抛出异常
 */
function parseCliOptions(args) {
  const options = new Map();
  let index = 0;

  while (index < args.length) {
    const token = args[index];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }

    const nextValue = args[index + 1];
    if (nextValue === undefined || nextValue.startsWith("--")) {
      throw new Error(`Missing value for option: ${token}`);
    }

    options.set(token.slice(2), nextValue);
    index += 2;
  }

  return options;
}

/**
 * CLI 入口：根据子命令执行 `prepare`、`publish-npm` 或 `dispatch-website`。
 *
 * @param {string[]} argv 命令行参数
 * @returns {Promise<void>}
 * @throws {Error} 当子命令未知或执行失败时抛出异常
 */
async function runCli(argv) {
  const [command, ...rest] = argv;
  const options = parseCliOptions(rest);

  if (command === "prepare") {
    preparePostReleaseDistribution({
      tag: options.get("tag") ?? "",
      assetsDir: options.get("assets-dir") ?? "./release_assets",
      githubOutput: options.get("github-output"),
    });
    return;
  }

  if (command === "publish-npm") {
    publishVerifiedCliTarball({
      version: options.get("version") ?? "",
      tarballPath: options.get("tarball") ?? "",
      registryUrl: options.get("registry") ?? DEFAULT_NPM_REGISTRY,
    });
    return;
  }

  if (command === "dispatch-website") {
    await dispatchWebsiteRebuild({
      repo: options.get("repo") ?? "",
      tag: options.get("tag") ?? "",
      version: options.get("version") ?? "",
      token: process.env.INTERNAL_WEBSITE_DISPATCH_TOKEN ?? "",
    });
    return;
  }

  throw new Error(
    `Unknown command: ${String(command)}. Expected prepare, publish-npm, or dispatch-website.`,
  );
}

const executedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (executedDirectly) {
  runCli(process.argv.slice(2)).catch((error) => {
    let message = String(error);
    if (error instanceof Error) {
      message = error.message;
    }

    console.error(message);
    process.exitCode = 1;
  });
}
