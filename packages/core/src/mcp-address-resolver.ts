import type {
  McpAddressResolveResult,
  McpAddressSourceKind,
  McpResolvedEnvVariable,
  McpResolvedSafetySummary,
  McpServerDraft,
} from "@prompthub/shared/types/mcp";
import { assertSafeRedirectTargetUrl } from "@prompthub/shared/utils/market-security";
import {
  fetchWithMirrorRace,
  type MarketFetchFn,
} from "./market/market-fetcher";

const DEFAULT_RESOLVE_TIMEOUT_MS = 10_000;
const MAX_METADATA_BYTES = 512 * 1024;
const MAX_EXTERNAL_DOMAINS = 12;
const MAX_ENV_VARIABLES = 24;
const GITHUB_DEFAULT_BRANCHES = ["main", "master"] as const;
const SENSITIVE_ENV_NAME_PATTERN =
  /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|PRIVATE|CERT|BEARER)/u;
const ENV_NAME_CANDIDATE_PATTERN = /^[A-Z][A-Z0-9_]{2,63}$/u;
const IGNORED_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "TERM",
  "LANG",
  "NODE_ENV",
  "PWD",
  "TMPDIR",
  "HTTPS",
  "HTTP",
  "JSON",
  "README",
  "LICENSE",
  "TODO",
  "NOTE",
  "IMPORTANT",
  "WARNING",
  "TIP",
  "CAUTION",
  "MCP",
  "URL",
  "URI",
  "API",
  "CLI",
  "SDK",
  "EOF",
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
  "TRUE",
  "FALSE",
  "NULL",
]);
const IGNORED_EXTERNAL_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "example.com",
  "www.example.com",
  "api.example.com",
]);

export interface ResolveMcpAddressOptions {
  fetchFn?: MarketFetchFn;
  timeoutMs?: number;
}

interface ParsedGithubAddress {
  kind: "github";
  owner: string;
  repo: string;
  branch?: string;
  subdirectory?: string;
  sourceUrl: string;
}

interface ParsedNpmAddress {
  kind: "npm";
  packageName: string;
  sourceUrl: string;
}

interface ParsedPypiAddress {
  kind: "pypi";
  packageName: string;
  sourceUrl: string;
}

type ParsedMcpAddress =
  | ParsedGithubAddress
  | ParsedNpmAddress
  | ParsedPypiAddress;

interface ReadmeMcpSnippet {
  command?: string;
  args?: string[];
  envKeys: string[];
  url?: string;
}

interface PackageJsonMetadata {
  name?: string;
  description?: string;
  version?: string;
  homepage?: string;
  readme?: string;
  bin?: string | Record<string, string>;
}

interface PyprojectMetadata {
  name?: string;
  description?: string;
  firstScript?: string;
}

/**
 * 校验并规范化仓库子目录路径，拦截路径穿越、绝对路径与控制字符。
 *
 * @param {string | undefined} rawSubdirectory 原始子目录字符串
 * @returns {string | undefined} 清洗后的相对子目录路径，空值时返回 undefined
 * @throws {Error} 当子目录包含路径穿越、绝对路径或非法字符时抛出异常
 */
function sanitizeSubdirectory(
  rawSubdirectory: string | undefined,
): string | undefined {
  if (rawSubdirectory === undefined) {
    return undefined;
  }
  const trimmed = rawSubdirectory.trim().replace(/^\/+|\/+$/gu, "");
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/[\u0000-\u001f\u007f\\]/u.test(trimmed)) {
    throw new Error("MCP 地址子目录包含非法字符");
  }
  const segments = trimmed.split("/").filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new Error("MCP 地址子目录不允许路径穿越");
    }
  }
  return segments.join("/");
}

/**
 * 校验 GitHub 仓库 owner / repo 或分支名称段。
 *
 * @param {string} value 待校验段值
 * @param {string} label 字段描述
 * @returns {string} 校验通过的字符串
 * @throws {Error} 当名称段为空或包含非法字符时抛出异常
 */
function assertSafeGithubSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || !/^[A-Za-z0-9._-]+$/u.test(trimmed)) {
    throw new Error(`GitHub ${label} 格式无效: ${value}`);
  }
  if (trimmed === "." || trimmed === "..") {
    throw new Error(`GitHub ${label} 不允许路径穿越`);
  }
  return trimmed;
}

/**
 * 校验 npm 包名（支持 `@scope/name` 与普通包名）。
 *
 * @param {string} rawPackage 原始包名
 * @returns {string} 规范化包名
 * @throws {Error} 当包名格式非法时抛出异常
 */
function assertSafeNpmPackageName(rawPackage: string): string {
  const trimmed = rawPackage.trim();
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/iu.test(trimmed)) {
    throw new Error(`npm 包名格式无效: ${rawPackage}`);
  }
  if (trimmed.includes("..")) {
    throw new Error(`npm 包名包含非法路径段: ${rawPackage}`);
  }
  return trimmed;
}

/**
 * 校验 PyPI 包名。
 *
 * @param {string} rawPackage 原始包名
 * @returns {string} 规范化包名
 * @throws {Error} 当包名格式非法时抛出异常
 */
function assertSafePypiPackageName(rawPackage: string): string {
  const trimmed = rawPackage.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(trimmed)) {
    throw new Error(`PyPI 包名格式无效: ${rawPackage}`);
  }
  return trimmed;
}

/**
 * 将地址片段转换为符合 PromptHub MCP 标识规范的小写连字符名称。
 *
 * @param {string} raw 原始包名或目录名
 * @returns {string} 规范化的服务名
 * @throws {Error} 本函数不主动抛出异常
 */
function toMcpServerSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^@/u, "")
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (cleaned.length > 0) {
    return cleaned;
  }
  return "mcp-server";
}

/**
 * 从 URL hash 片段提取 `#subdirectory=...` 参数值。
 *
 * @param {string} hash 原始 URL hash 字符串（含或不含 `#`）
 * @returns {string | undefined} 提取出的子目录字符串
 * @throws {Error} 当子目录参数格式非法时抛出异常
 */
function extractHashSubdirectory(hash: string): string | undefined {
  const normalized = hash.replace(/^#/u, "").trim();
  if (normalized.length === 0) {
    return undefined;
  }
  const params = new URLSearchParams(normalized);
  const directValue = params.get("subdirectory");
  if (directValue !== null) {
    return sanitizeSubdirectory(directValue);
  }
  return undefined;
}

/**
 * 解析并校验用户粘贴的 GitHub / npm / PyPI 地址。
 *
 * @param {string} rawInput 用户输入地址或简写前缀（`github:` / `npm:` / `pypi:`）
 * @returns {ParsedMcpAddress} 结构化来源解析结果
 * @throws {Error} 当输入为空、协议不安全、目标为私网或来源不受支持时抛出异常
 */
function parseMcpAddressInput(rawInput: string): ParsedMcpAddress {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    throw new Error("请输入 GitHub、npm 或 PyPI MCP 地址");
  }

  if (/^npm:/iu.test(trimmed)) {
    const pkg = assertSafeNpmPackageName(trimmed.slice(4));
    return {
      kind: "npm",
      packageName: pkg,
      sourceUrl: `https://www.npmjs.com/package/${pkg}`,
    };
  }

  if (/^pypi:/iu.test(trimmed)) {
    const pkg = assertSafePypiPackageName(trimmed.slice(5));
    return {
      kind: "pypi",
      packageName: pkg,
      sourceUrl: `https://pypi.org/project/${encodeURIComponent(pkg)}/`,
    };
  }

  if (/^github:/iu.test(trimmed)) {
    const rest = trimmed.slice(7).trim();
    const hashIndex = rest.indexOf("#");
    let pathPart = rest;
    let hashPart = "";
    if (hashIndex >= 0) {
      pathPart = rest.slice(0, hashIndex);
      hashPart = rest.slice(hashIndex);
    }
    const segments = pathPart.split("/").filter((seg) => seg.length > 0);
    if (segments.length < 2) {
      throw new Error("GitHub 简写格式需为 github:<owner>/<repo>");
    }
    const owner = assertSafeGithubSegment(segments[0], "owner");
    const repo = assertSafeGithubSegment(
      segments[1].replace(/\.git$/iu, ""),
      "repo",
    );
    const hashSubdir = extractHashSubdirectory(hashPart);
    let pathSubdir: string | undefined;
    if (segments.length > 2) {
      pathSubdir = sanitizeSubdirectory(segments.slice(2).join("/"));
    }
    const subdirectory = hashSubdir ?? pathSubdir;
    let sourceUrl = `https://github.com/${owner}/${repo}`;
    if (subdirectory !== undefined) {
      sourceUrl = `${sourceUrl}#subdirectory=${subdirectory}`;
    }
    return {
      kind: "github",
      owner,
      repo,
      subdirectory,
      sourceUrl,
    };
  }

  const safeHref = assertSafeRedirectTargetUrl(trimmed);
  const parsed = new URL(safeHref);
  const hostname = parsed.hostname.toLowerCase();
  const pathSegments = parsed.pathname
    .split("/")
    .map((segment) => decodeURIComponent(segment))
    .filter((segment) => segment.length > 0);

  if (hostname === "github.com" || hostname === "www.github.com") {
    if (pathSegments.length < 2) {
      throw new Error("GitHub 仓库地址缺少 owner 或 repo 路径段");
    }
    const owner = assertSafeGithubSegment(pathSegments[0], "owner");
    const repo = assertSafeGithubSegment(
      pathSegments[1].replace(/\.git$/iu, ""),
      "repo",
    );
    let branch: string | undefined;
    let treeSubdir: string | undefined;
    if (pathSegments[2] === "tree" && pathSegments.length >= 4) {
      branch = assertSafeGithubSegment(pathSegments[3], "branch");
      if (pathSegments.length > 4) {
        treeSubdir = sanitizeSubdirectory(pathSegments.slice(4).join("/"));
      }
    }
    const hashSubdir = extractHashSubdirectory(parsed.hash);
    const subdirectory = hashSubdir ?? treeSubdir;
    return {
      kind: "github",
      owner,
      repo,
      branch,
      subdirectory,
      sourceUrl: safeHref,
    };
  }

  if (hostname === "npmjs.com" || hostname === "www.npmjs.com") {
    if (pathSegments[0] !== "package" || pathSegments.length < 2) {
      throw new Error("npm 地址需为 https://www.npmjs.com/package/<name>");
    }
    let rawPkg = pathSegments[1];
    if (rawPkg.startsWith("@")) {
      if (pathSegments.length < 3) {
        throw new Error("npm scoped 包地址缺少包名段");
      }
      rawPkg = `${pathSegments[1]}/${pathSegments[2]}`;
    }
    const packageName = assertSafeNpmPackageName(rawPkg);
    return {
      kind: "npm",
      packageName,
      sourceUrl: `https://www.npmjs.com/package/${packageName}`,
    };
  }

  if (hostname === "pypi.org" || hostname === "www.pypi.org") {
    if (pathSegments[0] !== "project" || pathSegments.length < 2) {
      throw new Error("PyPI 地址需为 https://pypi.org/project/<name>/");
    }
    const packageName = assertSafePypiPackageName(pathSegments[1]);
    return {
      kind: "pypi",
      packageName,
      sourceUrl: `https://pypi.org/project/${encodeURIComponent(packageName)}/`,
    };
  }

  throw new Error(
    `暂不支持该地址来源 (${hostname})，当前支持 GitHub、npm 与 PyPI`,
  );
}

/**
 * 通过安全 HTTPS 通道拉取远端文本元数据（受 `maxBytes` 与超时保护）。
 *
 * @param {string} url 目标 HTTPS 地址
 * @param {ResolveMcpAddressOptions} options 可选自定义 fetch 与超时配置
 * @returns {Promise<string | null>} 成功返回 UTF-8 文本，404/不可达时返回 null
 * @throws {Error} 当目标 URL 违反安全策略时抛出异常
 */
async function tryFetchPublicText(
  url: string,
  options: ResolveMcpAddressOptions,
): Promise<string | null> {
  const safeUrl = assertSafeRedirectTargetUrl(url);
  try {
    const result = await fetchWithMirrorRace({
      officialUrl: safeUrl,
      mirrorMode: "official",
      timeoutMs: options.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS,
      maxBytes: MAX_METADATA_BYTES,
      fetchFn: options.fetchFn,
    });
    return result.buffer.toString("utf8");
  } catch {
    return null;
  }
}

/**
 * 解析 `package.json` 文本为结构化元数据。
 *
 * @param {string | null} rawText 原始 JSON 文本
 * @returns {PackageJsonMetadata | null} 解析结果
 * @throws {Error} 本函数不主动抛出异常
 */
function parsePackageJson(rawText: string | null): PackageJsonMetadata | null {
  if (rawText === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const result: PackageJsonMetadata = {};
    if (typeof record.name === "string" && record.name.trim().length > 0) {
      result.name = record.name.trim();
    }
    if (typeof record.description === "string") {
      result.description = record.description.trim();
    }
    if (typeof record.version === "string") {
      result.version = record.version.trim();
    }
    if (typeof record.homepage === "string") {
      result.homepage = record.homepage.trim();
    }
    if (typeof record.readme === "string") {
      result.readme = record.readme;
    }
    if (typeof record.bin === "string") {
      result.bin = record.bin;
    } else if (
      typeof record.bin === "object" &&
      record.bin !== null &&
      !Array.isArray(record.bin)
    ) {
      const binMap: Record<string, string> = {};
      for (const [key, value] of Object.entries(
        record.bin as Record<string, unknown>,
      )) {
        if (typeof value === "string") {
          binMap[key] = value;
        }
      }
      result.bin = binMap;
    }
    return result;
  } catch {
    return null;
  }
}

/**
 * 从 `pyproject.toml` 文本中提取 `[project]` 名称、简介与 `[project.scripts]` 入口命令。
 *
 * @param {string | null} rawText 原始 TOML 文本
 * @returns {PyprojectMetadata | null} 解析结果
 * @throws {Error} 本函数不主动抛出异常
 */
function parsePyprojectToml(rawText: string | null): PyprojectMetadata | null {
  if (rawText === null) {
    return null;
  }
  const lines = rawText.split(/\r?\n/u);
  let currentSection = "";
  const metadata: PyprojectMetadata = {};

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const sectionMatch = /^\[([^\]]+)\]$/u.exec(line);
    if (sectionMatch !== null) {
      currentSection = sectionMatch[1].trim();
      continue;
    }
    const kvMatch = /^([A-Za-z0-9._-]+)\s*=\s*"([^"]*)"/u.exec(line);
    if (kvMatch === null) {
      continue;
    }
    const key = kvMatch[1].trim();
    const value = kvMatch[2].trim();
    if (currentSection === "project") {
      if (key === "name" && metadata.name === undefined) {
        metadata.name = value;
      } else if (key === "description" && metadata.description === undefined) {
        metadata.description = value;
      }
    } else if (
      currentSection === "project.scripts" &&
      metadata.firstScript === undefined
    ) {
      metadata.firstScript = key;
    }
  }

  if (
    metadata.name === undefined &&
    metadata.description === undefined &&
    metadata.firstScript === undefined
  ) {
    return null;
  }
  return metadata;
}

/**
 * 尝试从 README Markdown 中的 JSON 代码块提取 `mcpServers` 配置示例（命令、参数与 env 键）。
 *
 * @param {string} readmeText README 全文
 * @returns {ReadmeMcpSnippet | null} 解析到的首个有效示例
 * @throws {Error} 本函数不主动抛出异常
 */
function extractReadmeMcpSnippet(readmeText: string): ReadmeMcpSnippet | null {
  const codeBlockPattern = /```(?:json|jsonc)?\s*\n([\s\S]*?)```/giu;
  let match = codeBlockPattern.exec(readmeText);
  while (match !== null) {
    const rawBlock = match[1].trim();
    match = codeBlockPattern.exec(readmeText);
    if (!rawBlock.includes("mcpServers") && !rawBlock.includes("command")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(rawBlock);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        continue;
      }
      const record = parsed as Record<string, unknown>;
      let entryCandidate: Record<string, unknown> | null = null;
      if (
        typeof record.mcpServers === "object" &&
        record.mcpServers !== null &&
        !Array.isArray(record.mcpServers)
      ) {
        const entries = Object.values(
          record.mcpServers as Record<string, unknown>,
        );
        for (const item of entries) {
          if (typeof item === "object" && item !== null && !Array.isArray(item)) {
            entryCandidate = item as Record<string, unknown>;
            break;
          }
        }
      } else if (typeof record.command === "string" || typeof record.url === "string") {
        entryCandidate = record;
      }

      if (entryCandidate === null) {
        continue;
      }

      const snippet: ReadmeMcpSnippet = { envKeys: [] };
      if (typeof entryCandidate.command === "string") {
        snippet.command = entryCandidate.command.trim();
      }
      if (Array.isArray(entryCandidate.args)) {
        const stringArgs: string[] = [];
        for (const arg of entryCandidate.args) {
          if (typeof arg === "string") {
            stringArgs.push(arg);
          }
        }
        snippet.args = stringArgs;
      }
      if (typeof entryCandidate.url === "string") {
        snippet.url = entryCandidate.url.trim();
      }
      if (
        typeof entryCandidate.env === "object" &&
        entryCandidate.env !== null &&
        !Array.isArray(entryCandidate.env)
      ) {
        for (const envKey of Object.keys(
          entryCandidate.env as Record<string, unknown>,
        )) {
          if (ENV_NAME_CANDIDATE_PATTERN.test(envKey)) {
            snippet.envKeys.push(envKey);
          }
        }
      }
      return snippet;
    } catch {
      // 忽略含注释或截断的示例 JSON 块
    }
  }
  return null;
}

/**
 * 从文档文本与示例配置中提取环境变量清单，并对敏感键自动标记 `sensitive: true`。
 *
 * @param {string[]} sources 待扫描的文本片段（README、描述等）
 * @param {string[]} explicitKeys 从配置示例显式发现的环境变量名
 * @returns {McpResolvedEnvVariable[]} 去重后的环境变量声明列表
 * @throws {Error} 本函数不主动抛出异常
 */
function extractEnvVariables(
  sources: string[],
  explicitKeys: string[],
): McpResolvedEnvVariable[] {
  const discovered = new Map<string, McpResolvedEnvVariable>();

  const registerKey = (name: string, required: boolean): void => {
    if (!ENV_NAME_CANDIDATE_PATTERN.test(name)) {
      return;
    }
    if (IGNORED_ENV_NAMES.has(name)) {
      return;
    }
    if (discovered.size >= MAX_ENV_VARIABLES && !discovered.has(name)) {
      return;
    }
    const existing = discovered.get(name);
    if (existing !== undefined) {
      if (required) {
        existing.required = true;
      }
      return;
    }
    const sensitive = SENSITIVE_ENV_NAME_PATTERN.test(name);
    let placeholder: string | undefined;
    if (!sensitive) {
      placeholder = `<${name}>`;
    }
    discovered.set(name, {
      name,
      required,
      sensitive,
      placeholder,
    });
  };

  for (const key of explicitKeys) {
    registerKey(key, true);
  }

  const patterns: RegExp[] = [
    /process\.env\.([A-Z][A-Z0-9_]{2,63})/gu,
    /os\.environ(?:\.get)?\s*\[\s*["']([A-Z][A-Z0-9_]{2,63})["']\s*\]/gu,
    /os\.getenv\(\s*["']([A-Z][A-Z0-9_]{2,63})["']/gu,
    /\$\{([A-Z][A-Z0-9_]{2,63})\}/gu,
    /`([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|URL|HOST|PORT|ENDPOINT|PROJECT|ORG|ACCOUNT|REGION|DATABASE|DB|DIR|PATH|ID))`/gu,
    /["']([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|URL|ENDPOINT))["']\s*:/gu,
  ];

  for (const text of sources) {
    if (text.length === 0) {
      continue;
    }
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      let match = pattern.exec(text);
      while (match !== null) {
        const candidate = match[1];
        registerKey(candidate, SENSITIVE_ENV_NAME_PATTERN.test(candidate));
        match = pattern.exec(text);
      }
    }
  }

  return Array.from(discovered.values());
}

/**
 * 提取文本中出现的外联域名列表，供前端安全摘要展示。
 *
 * @param {string[]} texts 待扫描文本集合
 * @returns {string[]} 排序去重后的外联域名列表
 * @throws {Error} 本函数不主动抛出异常
 */
function extractExternalDomains(texts: string[]): string[] {
  const domains = new Set<string>();
  const urlPattern = /https?:\/\/([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?:[:/?#]|$)/gu;
  for (const text of texts) {
    urlPattern.lastIndex = 0;
    let match = urlPattern.exec(text);
    while (match !== null) {
      const host = match[1].toLowerCase();
      if (!IGNORED_EXTERNAL_HOSTS.has(host)) {
        domains.add(host);
      }
      if (domains.size >= MAX_EXTERNAL_DOMAINS) {
        break;
      }
      match = urlPattern.exec(text);
    }
  }
  return Array.from(domains).sort();
}

/**
 * 构建贴址即装的静态安全摘要。
 *
 * @param {McpServerDraft} draft 推断出的 MCP 服务草稿
 * @param {McpResolvedEnvVariable[]} envVariables 提取到的环境变量列表
 * @param {string[]} textSources 相关说明文本
 * @param {string[]} extraWarnings 附加风险提示
 * @returns {McpResolvedSafetySummary} 静态安全摘要
 * @throws {Error} 本函数不主动抛出异常
 */
function buildSafetySummary(
  draft: McpServerDraft,
  envVariables: McpResolvedEnvVariable[],
  textSources: string[],
  extraWarnings: string[],
): McpResolvedSafetySummary {
  let commandSummary = "";
  if (draft.transport === "stdio") {
    const parts: string[] = [];
    if (draft.command !== undefined && draft.command.length > 0) {
      parts.push(draft.command);
    }
    if (draft.args !== undefined && draft.args.length > 0) {
      parts.push(...draft.args);
    }
    commandSummary = parts.join(" ");
  } else if (draft.url !== undefined) {
    commandSummary = `${draft.transport} ${draft.url}`;
  }

  const warnings: string[] = [...extraWarnings];
  const sensitiveVars = envVariables.filter((item) => item.sensitive);
  if (sensitiveVars.length > 0) {
    warnings.push(
      `需要配置敏感凭据环境变量: ${sensitiveVars.map((item) => item.name).join(", ")}`,
    );
  }
  if (draft.command === "npx" || draft.command === "uvx") {
    warnings.push(
      `安装后将通过 ${draft.command} 动态拉取并执行远端包，请确认来源可信`,
    );
  }

  const externalDomains = extractExternalDomains(textSources);
  return {
    commandSummary,
    externalDomains,
    warnings,
  };
}

/**
 * 拼接 GitHub raw 文件地址。
 *
 * @param {string} owner 仓库所有者
 * @param {string} repo 仓库名
 * @param {string} branch 分支名
 * @param {string | undefined} subdirectory 可选子目录
 * @param {string} fileName 目标文件名
 * @returns {string} 规范化 raw.githubusercontent.com 地址
 * @throws {Error} 本函数不主动抛出异常
 */
function buildGithubRawUrl(
  owner: string,
  repo: string,
  branch: string,
  subdirectory: string | undefined,
  fileName: string,
): string {
  const pathParts: string[] = [];
  if (subdirectory !== undefined) {
    for (const seg of subdirectory.split("/")) {
      pathParts.push(encodeURIComponent(seg));
    }
  }
  pathParts.push(encodeURIComponent(fileName));
  return `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(branch)}/${pathParts.join("/")}`;
}

/**
 * 解析 GitHub 仓库或子目录 MCP 地址。
 *
 * @param {ParsedGithubAddress} parsed 已校验的 GitHub 地址结构
 * @param {ResolveMcpAddressOptions} options 网络抓取选项
 * @returns {Promise<McpAddressResolveResult>} 解析结果
 * @throws {Error} 当目标 URL 违反安全规则时抛出异常
 */
async function resolveGithubAddress(
  parsed: ParsedGithubAddress,
  options: ResolveMcpAddressOptions,
): Promise<McpAddressResolveResult> {
  const candidateBranches: string[] = [];
  if (parsed.branch !== undefined) {
    candidateBranches.push(parsed.branch);
  } else {
    candidateBranches.push(...GITHUB_DEFAULT_BRANCHES);
  }

  let resolvedBranch = candidateBranches[0];
  let packageJson: PackageJsonMetadata | null = null;
  let pyproject: PyprojectMetadata | null = null;
  let readmeText: string | null = null;

  for (const branch of candidateBranches) {
    const [pkgRaw, pyRaw, readmeRaw] = await Promise.all([
      tryFetchPublicText(
        buildGithubRawUrl(
          parsed.owner,
          parsed.repo,
          branch,
          parsed.subdirectory,
          "package.json",
        ),
        options,
      ),
      tryFetchPublicText(
        buildGithubRawUrl(
          parsed.owner,
          parsed.repo,
          branch,
          parsed.subdirectory,
          "pyproject.toml",
        ),
        options,
      ),
      tryFetchPublicText(
        buildGithubRawUrl(
          parsed.owner,
          parsed.repo,
          branch,
          parsed.subdirectory,
          "README.md",
        ),
        options,
      ),
    ]);

    const parsedPkg = parsePackageJson(pkgRaw);
    const parsedPy = parsePyprojectToml(pyRaw);
    if (parsedPkg !== null || parsedPy !== null || readmeRaw !== null) {
      resolvedBranch = branch;
      packageJson = parsedPkg;
      pyproject = parsedPy;
      readmeText = readmeRaw;
      break;
    }
  }

  const warnings: string[] = [];
  let readmeSnippet: ReadmeMcpSnippet | null = null;
  if (readmeText !== null) {
    readmeSnippet = extractReadmeMcpSnippet(readmeText);
  }

  let fallbackLabel = parsed.repo;
  if (parsed.subdirectory !== undefined) {
    fallbackLabel = parsed.subdirectory.split("/").slice(-1)[0];
  }
  let command = "npx";
  let args: string[] = ["-y", `github:${parsed.owner}/${parsed.repo}`];
  let normalizedPackage = `${parsed.owner}/${parsed.repo}`;
  if (parsed.subdirectory !== undefined) {
    normalizedPackage = `${normalizedPackage}#subdirectory=${parsed.subdirectory}`;
  }
  let displayName = fallbackLabel;
  let description: string | undefined;

  if (packageJson !== null && packageJson.name !== undefined) {
    normalizedPackage = packageJson.name;
    displayName = packageJson.name;
    description = packageJson.description;
    command = "npx";
    args = ["-y", packageJson.name];
  } else if (pyproject !== null) {
    const pythonName = pyproject.name ?? fallbackLabel;
    normalizedPackage = pythonName;
    displayName = pythonName;
    description = pyproject.description;
    command = "uvx";
    if (parsed.subdirectory !== undefined) {
      const gitRef = `git+https://github.com/${parsed.owner}/${parsed.repo}.git@${resolvedBranch}#subdirectory=${parsed.subdirectory}`;
      args = ["--from", gitRef, pyproject.firstScript ?? pythonName];
    } else {
      args = [pythonName];
    }
  } else if (
    readmeSnippet !== null &&
    readmeSnippet.command !== undefined &&
    readmeSnippet.command.length > 0
  ) {
    command = readmeSnippet.command;
    args = readmeSnippet.args ?? [];
    warnings.push("未发现 package.json 或 pyproject.toml，已根据 README 示例推断启动命令");
  } else {
    warnings.push("未能读取仓库包清单，已生成默认 GitHub npx 启动草稿，请安装前核对命令");
  }

  const envSources: string[] = [];
  if (readmeText !== null) {
    envSources.push(readmeText);
  }
  if (description !== undefined) {
    envSources.push(description);
  }
  const explicitEnvKeys = readmeSnippet?.envKeys ?? [];
  const envVariables = extractEnvVariables(envSources, explicitEnvKeys);

  const envMap: Record<string, string> = {};
  for (const envVar of envVariables) {
    envMap[envVar.name] = envVar.defaultValue ?? "";
  }

  let draftEnv: Record<string, string> | undefined;
  if (Object.keys(envMap).length > 0) {
    draftEnv = envMap;
  }

  const draft: McpServerDraft = {
    name: toMcpServerSlug(displayName),
    displayName,
    description,
    transport: "stdio",
    command,
    args,
    env: draftEnv,
    enabled: true,
    source: {
      type: "market",
      label: `GitHub: ${parsed.owner}/${parsed.repo}`,
      url: parsed.sourceUrl,
    },
  };

  const domainSources = [parsed.sourceUrl, ...envSources];
  if (packageJson?.homepage !== undefined) {
    domainSources.push(packageJson.homepage);
  }

  return {
    sourceKind: "github",
    sourceUrl: parsed.sourceUrl,
    normalizedPackage,
    subdirectory: parsed.subdirectory,
    branch: resolvedBranch,
    draft,
    envVariables,
    safetySummary: buildSafetySummary(draft, envVariables, domainSources, warnings),
  };
}

/**
 * 解析 npm 包地址并从 registry.npmjs.org 提取启动草稿与环境变量。
 *
 * @param {ParsedNpmAddress} parsed 已校验的 npm 地址结构
 * @param {ResolveMcpAddressOptions} options 网络抓取选项
 * @returns {Promise<McpAddressResolveResult>} 解析结果
 * @throws {Error} 当 npm registry 无法返回有效包信息时抛出异常
 */
async function resolveNpmAddress(
  parsed: ParsedNpmAddress,
  options: ResolveMcpAddressOptions,
): Promise<McpAddressResolveResult> {
  const encodedPkg = encodeURIComponent(parsed.packageName);
  const registryUrl = `https://registry.npmjs.org/${encodedPkg}`;
  const rawBody = await tryFetchPublicText(registryUrl, options);
  const warnings: string[] = [];

  let description: string | undefined;
  let readmeText = "";
  let homepage: string | undefined;

  if (rawBody !== null) {
    try {
      const payload: unknown = JSON.parse(rawBody);
      if (
        typeof payload === "object" &&
        payload !== null &&
        !Array.isArray(payload)
      ) {
        const record = payload as Record<string, unknown>;
        if (typeof record.description === "string") {
          description = record.description.trim();
        }
        if (typeof record.readme === "string") {
          readmeText = record.readme;
        }
        if (typeof record.homepage === "string") {
          homepage = record.homepage;
        }
        const distTags = record["dist-tags"];
        const versions = record.versions;
        if (
          typeof distTags === "object" &&
          distTags !== null &&
          !Array.isArray(distTags) &&
          typeof versions === "object" &&
          versions !== null &&
          !Array.isArray(versions)
        ) {
          const latestVersion = (distTags as Record<string, unknown>).latest;
          if (typeof latestVersion === "string") {
            const latestMeta = (versions as Record<string, unknown>)[
              latestVersion
            ];
            if (
              typeof latestMeta === "object" &&
              latestMeta !== null &&
              !Array.isArray(latestMeta)
            ) {
              const latestRecord = latestMeta as Record<string, unknown>;
              if (
                description === undefined &&
                typeof latestRecord.description === "string"
              ) {
                description = latestRecord.description.trim();
              }
              if (
                homepage === undefined &&
                typeof latestRecord.homepage === "string"
              ) {
                homepage = latestRecord.homepage;
              }
            }
          }
        }
      }
    } catch {
      warnings.push("npm 元数据解析失败，已回退为标准 npx 启动草稿");
    }
  } else {
    warnings.push("未能从 npm registry 获取包详情，已生成标准 npx 启动草稿");
  }

  const readmeSnippet = extractReadmeMcpSnippet(readmeText);
  const envSources = [readmeText];
  if (description !== undefined) {
    envSources.push(description);
  }
  const envVariables = extractEnvVariables(
    envSources,
    readmeSnippet?.envKeys ?? [],
  );

  const envMap: Record<string, string> = {};
  for (const envVar of envVariables) {
    envMap[envVar.name] = envVar.defaultValue ?? "";
  }

  let npmDraftEnv: Record<string, string> | undefined;
  if (Object.keys(envMap).length > 0) {
    npmDraftEnv = envMap;
  }

  const draft: McpServerDraft = {
    name: toMcpServerSlug(parsed.packageName),
    displayName: parsed.packageName,
    description,
    transport: "stdio",
    command: "npx",
    args: ["-y", parsed.packageName],
    env: npmDraftEnv,
    enabled: true,
    source: {
      type: "market",
      label: `npm: ${parsed.packageName}`,
      url: parsed.sourceUrl,
    },
  };

  const domainSources = [parsed.sourceUrl, ...envSources];
  if (homepage !== undefined) {
    domainSources.push(homepage);
  }

  return {
    sourceKind: "npm",
    sourceUrl: parsed.sourceUrl,
    normalizedPackage: parsed.packageName,
    draft,
    envVariables,
    safetySummary: buildSafetySummary(draft, envVariables, domainSources, warnings),
  };
}

/**
 * 解析 PyPI 包地址并从 pypi.org JSON API 提取启动草稿与环境变量。
 *
 * @param {ParsedPypiAddress} parsed 已校验的 PyPI 地址结构
 * @param {ResolveMcpAddressOptions} options 网络抓取选项
 * @returns {Promise<McpAddressResolveResult>} 解析结果
 * @throws {Error} 当目标 URL 违反安全规则时抛出异常
 */
async function resolvePypiAddress(
  parsed: ParsedPypiAddress,
  options: ResolveMcpAddressOptions,
): Promise<McpAddressResolveResult> {
  const apiUrl = `https://pypi.org/pypi/${encodeURIComponent(parsed.packageName)}/json`;
  const rawBody = await tryFetchPublicText(apiUrl, options);
  const warnings: string[] = [];

  let displayName = parsed.packageName;
  let description: string | undefined;
  let readmeText = "";
  const extraUrls: string[] = [];

  if (rawBody !== null) {
    try {
      const payload: unknown = JSON.parse(rawBody);
      if (
        typeof payload === "object" &&
        payload !== null &&
        !Array.isArray(payload)
      ) {
        const info = (payload as Record<string, unknown>).info;
        if (typeof info === "object" && info !== null && !Array.isArray(info)) {
          const infoRecord = info as Record<string, unknown>;
          if (
            typeof infoRecord.name === "string" &&
            infoRecord.name.trim().length > 0
          ) {
            displayName = infoRecord.name.trim();
          }
          if (
            typeof infoRecord.summary === "string" &&
            infoRecord.summary.trim().length > 0
          ) {
            description = infoRecord.summary.trim();
          }
          if (typeof infoRecord.description === "string") {
            readmeText = infoRecord.description;
          }
          if (typeof infoRecord.home_page === "string") {
            extraUrls.push(infoRecord.home_page);
          }
          if (
            typeof infoRecord.project_urls === "object" &&
            infoRecord.project_urls !== null &&
            !Array.isArray(infoRecord.project_urls)
          ) {
            for (const value of Object.values(
              infoRecord.project_urls as Record<string, unknown>,
            )) {
              if (typeof value === "string") {
                extraUrls.push(value);
              }
            }
          }
        }
      }
    } catch {
      warnings.push("PyPI 元数据解析失败，已回退为标准 uvx 启动草稿");
    }
  } else {
    warnings.push("未能从 PyPI 获取包详情，已生成标准 uvx 启动草稿");
  }

  const readmeSnippet = extractReadmeMcpSnippet(readmeText);
  const envSources = [readmeText];
  if (description !== undefined) {
    envSources.push(description);
  }
  const envVariables = extractEnvVariables(
    envSources,
    readmeSnippet?.envKeys ?? [],
  );

  const envMap: Record<string, string> = {};
  for (const envVar of envVariables) {
    envMap[envVar.name] = envVar.defaultValue ?? "";
  }

  let pypiDraftEnv: Record<string, string> | undefined;
  if (Object.keys(envMap).length > 0) {
    pypiDraftEnv = envMap;
  }

  const draft: McpServerDraft = {
    name: toMcpServerSlug(displayName),
    displayName,
    description,
    transport: "stdio",
    command: "uvx",
    args: [displayName],
    env: pypiDraftEnv,
    enabled: true,
    source: {
      type: "market",
      label: `PyPI: ${displayName}`,
      url: parsed.sourceUrl,
    },
  };

  const domainSources = [parsed.sourceUrl, ...extraUrls, ...envSources];

  return {
    sourceKind: "pypi",
    sourceUrl: parsed.sourceUrl,
    normalizedPackage: displayName,
    draft,
    envVariables,
    safetySummary: buildSafetySummary(draft, envVariables, domainSources, warnings),
  };
}

/**
 * 解析任意公开 GitHub（支持 `/tree/` 与 `#subdirectory=`）、npm 或 PyPI 地址，
 * 自动推断 MCP 启动草稿、环境变量清单（含敏感标注）与静态安全摘要。
 *
 * @param {string} input 用户粘贴的地址或简写标识
 * @param {ResolveMcpAddressOptions} options 可选网络抓取器与超时毫秒配置
 * @returns {Promise<McpAddressResolveResult>} 结构化安装草稿与静态安全摘要
 * @throws {Error} 当输入为空、协议不安全、目标地址非法或来源类型不支持时抛出异常
 */
export async function resolveMcpAddress(
  input: string,
  options: ResolveMcpAddressOptions = {},
): Promise<McpAddressResolveResult> {
  const parsed = parseMcpAddressInput(input);
  const sourceKind: McpAddressSourceKind = parsed.kind;
  if (sourceKind === "github") {
    return resolveGithubAddress(parsed as ParsedGithubAddress, options);
  }
  if (sourceKind === "npm") {
    return resolveNpmAddress(parsed as ParsedNpmAddress, options);
  }
  return resolvePypiAddress(parsed as ParsedPypiAddress, options);
}
