import fs from "fs";
import path from "path";
import { parseGitRepo } from "@prompthub/shared/utils/git-repo";
import { normalizeMarketplaceSource } from "./marketplace-source";

import type {
  PluginInventorySummary,
  PluginMarketEntry,
  PluginMarketPreview,
  PluginMarketSource,
} from "@prompthub/shared/types/plugin";

import {
  CorePluginError,
  type GitHubRepositoryRef,
  PLUGIN_MARKETPLACE_FILE,
  type PluginMarketPreviewCacheEntry,
  type RawRecord,
  createPluginId,
  emptyPluginInventory,
  hasExplicitUrlProtocol,
  isAbsoluteHttpUrl,
  normalizeRelativePosixPath,
  nowIso,
  safePluginBrandColor,
  safeString,
  safeStringArray,
} from "./shared";
import {
  classifyPluginInventory,
  normalizeAuthor,
  normalizeInventory,
  normalizeMarketPolicy,
} from "./normalization";

export const BUILTIN_PLUGIN_MARKET_SOURCES: PluginMarketSource[] = [
  {
    id: "prompthub-official",
    displayName: "PromptHub Official",
    repository: "https://github.com/legeling/PromptHub",
    marketplaceFile: PLUGIN_MARKETPLACE_FILE,
    rawJsonUrl:
      "https://raw.githubusercontent.com/legeling/PromptHub/main/.agents/plugins/marketplace.json",
    trustLevel: "official",
    description: "PromptHub official plugin marketplace.",
  },
  {
    id: "openai-curated",
    displayName: "Codex official",
    repository: "https://github.com/openai/plugins",
    marketplaceFile: PLUGIN_MARKETPLACE_FILE,
    rawJsonUrl:
      "https://raw.githubusercontent.com/openai/plugins/main/.agents/plugins/marketplace.json",
    trustLevel: "official",
    description: "OpenAI curated Codex plugin marketplace.",
  },
];

export function buildPreviewCacheEntry(
  preview: PluginMarketPreview,
): PluginMarketPreviewCacheEntry {
  return {
    id: preview.entry.id,
    marketplaceId: preview.entry.marketplaceId,
    name: preview.entry.name,
    displayName: preview.displayName,
    description: preview.description,
    longDescription: preview.longDescription,
    iconUrl: preview.iconUrl,
    logoUrl: preview.logoUrl,
    brandColor: safePluginBrandColor(preview.brandColor),
    version: preview.version,
    author: normalizeAuthor(preview.author),
    category: preview.category,
    inventory: preview.inventory,
    classification: preview.classification,
    tags: preview.tags,
    homepage: preview.homepage,
    repository: preview.repository,
    codexDetailUrl: preview.codexDetailUrl,
    manifestUrl: preview.manifestUrl,
    canInstall: preview.canInstall,
    unsupportedReason: preview.unsupportedReason,
    cachedAt: nowIso(),
  };
}

export function applyPreviewCacheToEntry(
  entry: PluginMarketEntry,
  cached: PluginMarketPreviewCacheEntry | undefined,
): PluginMarketEntry {
  if (
    !cached ||
    cached.marketplaceId !== entry.marketplaceId ||
    cached.name !== entry.name
  ) {
    return entry;
  }
  return {
    ...entry,
    displayName: cached.displayName || entry.displayName,
    description: cached.description ?? entry.description,
    iconUrl: cached.iconUrl ?? entry.iconUrl,
    logoUrl: cached.logoUrl ?? entry.logoUrl,
    brandColor: cached.brandColor ?? entry.brandColor,
    version: cached.version ?? entry.version,
    author: cached.author ?? entry.author,
    category: entry.category ?? cached.category,
    inventory: cached.inventory,
    classification: cached.classification,
    codexDetailUrl: cached.codexDetailUrl ?? entry.codexDetailUrl,
  };
}

function countManifestField(value: unknown): number {
  if (typeof value === "string") {
    return value.trim() ? 1 : 0;
  }
  if (Array.isArray(value)) {
    return value.length;
  }
  if (value && typeof value === "object") {
    return Object.keys(value).length;
  }
  return 0;
}

export function manifestFieldStrings(value: unknown): string[] {
  if (typeof value === "string") {
    return value.trim() ? [value.trim()] : [];
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter((item) => item.length > 0);
  }
  if (value && typeof value === "object") {
    return Object.values(value as RawRecord)
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter((item) => item.length > 0);
  }
  return [];
}

export function looksLikeDirectoryManifestPath(value: string): boolean {
  const normalized = value.trim().replace(/\\/g, "/");
  if (!normalized) {
    return false;
  }
  if (normalized.endsWith("/")) {
    return true;
  }
  return !path.posix.basename(normalized).includes(".");
}

export interface ParsedRawManifestRepositoryRef {
  provider: "github" | "gitlab";
  host: string;
  owner: string;
  repo: string;
  branch: string;
}

export interface ResolvedMarketPluginGitTarget {
  provider: "github" | "gitlab" | "other";
  host?: string;
  owner?: string;
  repo?: string;
  branch?: string;
  revision?: string;
}

const KNOWN_MARKETPLACE_FILES = [
  PLUGIN_MARKETPLACE_FILE,
  ".claude-plugin/marketplace.json",
  "marketplace.json",
];

function safeDecodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeGitRef(value: string | undefined): string | undefined {
  const trimmed = value?.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) {
    return undefined;
  }
  let normalized = trimmed;
  if (normalized.startsWith("refs/heads/")) {
    normalized = normalized.slice("refs/heads/".length);
  } else if (normalized.startsWith("refs/tags/")) {
    normalized = normalized.slice("refs/tags/".length);
  }
  normalized = normalized.replace(/^\/+|\/+$/g, "");
  if (
    !normalized ||
    normalized === "refs/heads" ||
    normalized === "refs/tags" ||
    normalized.includes("..") ||
    /[\u0000-\u001f\u007f\\]/u.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

function candidateMarketplaceSuffixes(marketplaceFile?: string): string[][] {
  const candidates: string[] = [];
  if (marketplaceFile) {
    try {
      candidates.push(normalizeRelativePosixPath(marketplaceFile));
    } catch {
      const fallback = marketplaceFile.trim().replace(/^\/+|\/+$/g, "");
      if (fallback) candidates.push(fallback);
    }
  }
  for (const file of KNOWN_MARKETPLACE_FILES) {
    if (!candidates.includes(file)) {
      candidates.push(file);
    }
  }
  return candidates
    .map((file) => file.split("/").filter(Boolean))
    .filter((segments) => segments.length > 0);
}

function extractRefFromRawTailSegments(
  tailSegments: string[],
  marketplaceFile?: string,
): string | null {
  if (tailSegments.length === 0) {
    return null;
  }
  const decoded = tailSegments.map(safeDecodePathSegment);
  for (const suffix of candidateMarketplaceSuffixes(marketplaceFile)) {
    if (decoded.length <= suffix.length) {
      continue;
    }
    const offset = decoded.length - suffix.length;
    if (suffix.every((segment, index) => decoded[offset + index] === segment)) {
      return normalizeGitRef(decoded.slice(0, offset).join("/")) ?? null;
    }
  }
  if (
    decoded.length >= 3 &&
    decoded[0] === "refs" &&
    (decoded[1] === "heads" || decoded[1] === "tags")
  ) {
    return normalizeGitRef(decoded[2]) ?? null;
  }
  return normalizeGitRef(decoded[0]) ?? null;
}

function isSameRepositoryIdentity(
  left: { host: string; owner: string; repo: string },
  right: { host: string; owner: string; repo: string },
): boolean {
  return (
    left.host.toLowerCase() === right.host.toLowerCase() &&
    left.owner.toLowerCase() === right.owner.toLowerCase() &&
    left.repo.toLowerCase() === right.repo.toLowerCase()
  );
}

/**
 * 解析商店索引 `rawJsonUrl` 中包含的仓库坐标与分支引用，
 * 同时支持 GitHub（`raw.githubusercontent.com/<owner>/<repo>/<ref>/<file>`）
 * 与 GitLab（`<host>/<owner...>/<repo>/-/raw/<ref>/<file>`，含多级子群组）。
 * 优先按已知 `marketplaceFile` 完整后缀剥离文件路径以完整保留含斜杠分支，并统一归一化 `refs/heads/` 与 `refs/tags/`。
 *
 * @param {string | undefined} rawJsonUrl 商店索引原始文件 URL
 * @param {string} [marketplaceFile] 可选商店清单相对路径，用于精确剥离路径后缀
 * @returns {ParsedRawManifestRepositoryRef | null} 解析出的仓库与分支信息；不匹配时返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function parseRawManifestRepositoryRef(
  rawJsonUrl: string | undefined,
  marketplaceFile?: string,
): ParsedRawManifestRepositoryRef | null {
  if (!rawJsonUrl) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawJsonUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === "raw.githubusercontent.com") {
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length < 3) {
      return null;
    }
    const branch = extractRefFromRawTailSegments(
      parts.slice(2),
      marketplaceFile,
    );
    if (!branch) {
      return null;
    }
    return {
      provider: "github",
      host: "github.com",
      owner: safeDecodePathSegment(parts[0]),
      repo: safeDecodePathSegment(parts[1]),
      branch,
    };
  }
  const rawMarker = "/-/raw/";
  const markerIndex = parsed.pathname.indexOf(rawMarker);
  if (markerIndex <= 0) {
    return null;
  }
  const repoPath = parsed.pathname.slice(0, markerIndex);
  const afterRaw = parsed.pathname.slice(markerIndex + rawMarker.length);
  const refParts = afterRaw.split("/").filter(Boolean);
  if (refParts.length < 2) {
    return null;
  }
  const parsedRepo = parseGitRepo(
    `${parsed.protocol}//${parsed.host}${repoPath}`,
  );
  if (!parsedRepo) {
    return null;
  }
  const branch = extractRefFromRawTailSegments(refParts, marketplaceFile);
  if (!branch) {
    return null;
  }
  return {
    provider: "gitlab",
    host: parsedRepo.host,
    owner: parsedRepo.owner,
    repo: parsedRepo.repo,
    branch,
  };
}

/**
 * 统一解析商店 Plugin 条目的目标仓库与版本引用（供预览、安装下载与更新检查三处共用）：
 * 优先级为 `revision` > `entry.source.branch` > 同仓 `rawJsonUrl` 分支 > GitHub/GitLab 默认 `"main"`；
 * 严格禁止跨仓库继承商店自身 `rawJsonUrl` 的分支。
 *
 * @param {PluginMarketEntry} entry 商店 Plugin 条目
 * @param {string} [marketplaceFile] 可选商店清单相对路径（缺省时取 `entry.source.marketplaceFile`）
 * @returns {ResolvedMarketPluginGitTarget} 解析后的目标提供方、仓库坐标与有效引用
 * @throws {never} 本函数不主动抛出异常
 */
export function resolveMarketPluginGitTarget(
  entry: PluginMarketEntry,
  marketplaceFile?: string,
): ResolvedMarketPluginGitTarget {
  const repository = entry.source.repository?.trim();
  const revision = safeString(entry.source.revision);
  const explicitBranch = normalizeGitRef(safeString(entry.source.branch));
  const rawRef = parseRawManifestRepositoryRef(
    entry.source.rawJsonUrl,
    marketplaceFile ?? entry.source.marketplaceFile,
  );
  const parsedRepo = repository ? parseGitRepo(repository) : null;

  if (!parsedRepo) {
    return {
      provider: "other",
      branch: explicitBranch,
      revision,
    };
  }

  const sameRepoRawRef =
    rawRef && isSameRepositoryIdentity(parsedRepo, rawRef) ? rawRef : null;
  let provider: "github" | "gitlab" | "other" = "other";
  if (parsedRepo.host === "github.com") {
    provider = "github";
  } else if (
    parsedRepo.host === "gitlab.com" ||
    sameRepoRawRef?.provider === "gitlab"
  ) {
    provider = "gitlab";
  }

  const branch = revision
    ? explicitBranch
    : (explicitBranch ??
      sameRepoRawRef?.branch ??
      (provider === "github" || provider === "gitlab" ? "main" : undefined));

  return {
    provider,
    host: parsedRepo.host,
    owner: parsedRepo.owner,
    repo: parsedRepo.repo,
    branch,
    revision,
  };
}

/**
 * 根据已解析的商店目标仓库与引用构造原始清单基础 URL（支持 GitHub 与 GitLab 多级子群组）。
 *
 * @param {ResolvedMarketPluginGitTarget} target 已解析的商店仓库目标
 * @param {string} marketplaceFile 商店清单相对路径
 * @returns {string | null} 对应的原始清单 URL；不支持的仓库类型返回 `null`
 * @throws {never} 本函数不主动抛出异常
 */
export function buildMarketRawJsonUrl(
  target: ResolvedMarketPluginGitTarget,
  marketplaceFile: string,
): string | null {
  const effectiveRef = target.revision ?? target.branch;
  if (!effectiveRef || !target.owner || !target.repo) {
    return null;
  }
  const encodedRef = encodeURIComponent(effectiveRef);
  if (target.provider === "github") {
    return `https://raw.githubusercontent.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/${encodedRef}/${marketplaceFile}`;
  }
  if (target.provider === "gitlab" && target.host) {
    const encodedOwner = target.owner
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return `https://${target.host}/${encodedOwner}/${encodeURIComponent(target.repo)}/-/raw/${encodedRef}/${marketplaceFile}`;
  }
  return null;
}

export function parseGitHubRepositoryRef(
  repository: string | undefined,
  rawJsonUrl?: string,
  marketplaceFile?: string,
): GitHubRepositoryRef | null {
  const parsedRaw = parseRawManifestRepositoryRef(rawJsonUrl, marketplaceFile);
  const rawRepositoryRef =
    parsedRaw?.provider === "github"
      ? {
          owner: parsedRaw.owner,
          repo: parsedRaw.repo,
          branch: parsedRaw.branch,
        }
      : null;
  if (!repository) {
    return rawRepositoryRef;
  }

  const trimmed = repository.trim();
  const sshMatch = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(
    trimmed,
  );
  if (sshMatch) {
    const owner = sshMatch[1];
    const repo = sshMatch[2];
    const branch =
      rawRepositoryRef &&
      rawRepositoryRef.owner.toLowerCase() === owner.toLowerCase() &&
      rawRepositoryRef.repo.toLowerCase() === repo.toLowerCase()
        ? rawRepositoryRef.branch
        : "main";
    return { owner, repo, branch };
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.hostname.toLowerCase() !== "github.com") {
      return null;
    }
    const parts = parsed.pathname
      .replace(/\/+$/g, "")
      .split("/")
      .filter(Boolean);
    if (parts.length < 2) {
      return null;
    }
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, "");
    const branch =
      rawRepositoryRef &&
      rawRepositoryRef.owner.toLowerCase() === owner.toLowerCase() &&
      rawRepositoryRef.repo.toLowerCase() === repo.toLowerCase()
        ? rawRepositoryRef.branch
        : "main";
    return { owner, repo, branch };
  } catch {
    return null;
  }
}

export function buildGitHubTreeUrl(ref: GitHubRepositoryRef): string {
  return `https://api.github.com/repos/${encodeURIComponent(
    ref.owner,
  )}/${encodeURIComponent(ref.repo)}/git/trees/${encodeURIComponent(
    ref.branch,
  )}?recursive=1`;
}

export function extractGitHubTreePaths(tree: RawRecord): string[] {
  const entries = Array.isArray(tree.tree) ? tree.tree : [];
  return entries
    .map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return undefined;
      }
      const record = entry as RawRecord;
      if (record.type !== "blob") {
        return undefined;
      }
      return safeString(record.path);
    })
    .filter((entry): entry is string => Boolean(entry));
}

function withoutTrailingPosixSlash(value: string): string {
  return value.replace(/\/+$/g, "");
}

export function isSkillFileUnderDirectory(
  filePath: string,
  skillDirectory: string,
): boolean {
  const safeFilePath = normalizeRelativePosixPath(filePath);
  const safeSkillDirectory = withoutTrailingPosixSlash(
    normalizeRelativePosixPath(skillDirectory),
  );
  return (
    safeFilePath.startsWith(`${safeSkillDirectory}/`) &&
    path.posix.basename(safeFilePath) === "SKILL.md"
  );
}

export function extractPluginInventoryFromManifest(
  manifest: RawRecord,
): PluginInventorySummary {
  const inventory = emptyPluginInventory();
  inventory.skills = countManifestField(manifest.skills);
  inventory.mcpServers = countManifestField(
    manifest.mcpServers ?? manifest.mcp_servers ?? manifest.mcp,
  );
  inventory.apps = countManifestField(manifest.apps ?? manifest.app);
  inventory.commands = countManifestField(manifest.commands);
  inventory.hooks = countManifestField(manifest.hooks);
  inventory.agents = countManifestField(manifest.agents);
  inventory.assets = countManifestField(manifest.assets);
  inventory.docs = countManifestField(manifest.docs ?? manifest.documentation);
  inventory.lspServers = countManifestField(
    manifest.lspServers ?? manifest.lsp_servers,
  );
  inventory.scripts = countManifestField(manifest.scripts);
  return inventory;
}

function parseJsonObject(content: string, label: string): RawRecord {
  const parsed = JSON.parse(content) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CorePluginError("INVALID_JSON", `${label} 不是 JSON 对象`);
  }
  return parsed as RawRecord;
}

export function getMarketplaceDisplayName(
  marketplace: RawRecord,
  source: PluginMarketSource,
): string {
  const rawInterface = marketplace.interface;
  if (rawInterface && typeof rawInterface === "object") {
    const displayName = safeString((rawInterface as RawRecord).displayName);
    if (displayName) {
      return displayName;
    }
  }
  return source.displayName;
}

export function buildRawPluginFileUrl(
  source: PluginMarketSource,
  relativePath: string,
): string {
  const safeRelativePath = normalizeRelativePosixPath(relativePath);
  const safeMarketplacePath = normalizeRelativePosixPath(
    source.marketplaceFile,
  );
  if (!source.rawJsonUrl.endsWith(safeMarketplacePath)) {
    throw new CorePluginError(
      "INVALID_SOURCE",
      `无法从 ${source.rawJsonUrl} 推导插件文件地址`,
    );
  }
  const baseUrl = source.rawJsonUrl.slice(0, -safeMarketplacePath.length);
  return new URL(safeRelativePath, baseUrl).toString();
}

export function resolveManifestAssetUrl(
  source: PluginMarketSource,
  entry: PluginMarketEntry,
  value: unknown,
): string | undefined {
  const assetPath = safeString(value);
  if (!assetPath) {
    return undefined;
  }
  if (isAbsoluteHttpUrl(assetPath)) {
    return assetPath;
  }
  if (hasExplicitUrlProtocol(assetPath)) {
    return undefined;
  }

  try {
    const packagePath = entry.source.packagePath
      ? normalizeRelativePosixPath(entry.source.packagePath)
      : entry.source.manifestPath
        ? normalizeRelativePosixPath(
            path.posix.dirname(entry.source.manifestPath),
          )
        : undefined;
    if (!packagePath) {
      return undefined;
    }

    const safeAssetPath = normalizeRelativePosixPath(assetPath);
    const resolvedPath = normalizeRelativePosixPath(
      path.posix.join(packagePath, safeAssetPath),
    );
    if (
      resolvedPath !== packagePath &&
      !resolvedPath.startsWith(`${packagePath}/`)
    ) {
      return undefined;
    }
    return buildRawPluginFileUrl(source, resolvedPath);
  } catch {
    return undefined;
  }
}

function buildCodexPluginDetailUrl(
  name: string,
  marketplaceId: string,
): string {
  return `codex://plugins/${encodeURIComponent(name)}@${encodeURIComponent(
    marketplaceId,
  )}`;
}

export function normalizeMarketEntry(
  raw: unknown,
  source: PluginMarketSource,
  marketplaceDisplayName: string,
): PluginMarketEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as RawRecord;
  const name = safeString(record.name);
  if (!name) {
    return null;
  }

  const rawInterface =
    record.interface && typeof record.interface === "object"
      ? (record.interface as RawRecord)
      : {};
  const displayName =
    safeString(rawInterface.displayName) ||
    safeString(record.displayName) ||
    name;
  const iconUrl =
    safeString(rawInterface.composerIcon) || safeString(rawInterface.icon);
  const logoUrl = safeString(rawInterface.logo);

  return {
    id: createPluginId(source.id, name),
    marketplaceId: source.id,
    name,
    displayName,
    description:
      safeString(rawInterface.shortDescription) ||
      safeString(record.description),
    iconUrl: iconUrl && isAbsoluteHttpUrl(iconUrl) ? iconUrl : undefined,
    logoUrl: logoUrl && isAbsoluteHttpUrl(logoUrl) ? logoUrl : undefined,
    brandColor: safePluginBrandColor(rawInterface.brandColor),
    category: safeString(record.category) || safeString(rawInterface.category),
    trustLevel: source.trustLevel,
    source: normalizeMarketplaceSource(record, source, marketplaceDisplayName),
    policy: normalizeMarketPolicy(record.policy),
    codexDetailUrl: buildCodexPluginDetailUrl(name, source.id),
  };
}

export function readLocalPromptHubMarketplace(
  source: PluginMarketSource,
): string | null {
  if (source.id !== "prompthub-official") {
    return null;
  }
  const localPath = path.resolve(process.cwd(), PLUGIN_MARKETPLACE_FILE);
  if (!fs.existsSync(localPath)) {
    return null;
  }
  return fs.readFileSync(localPath, "utf8");
}
