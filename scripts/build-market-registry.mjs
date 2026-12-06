import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCHEMA_VERSION = 1;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_VIDEO_COVER_BYTES = 1 * 1024 * 1024;
const MAX_VIDEO_PREVIEW_BYTES = 8 * 1024 * 1024;
const DEFAULT_INDEX_VERSION = "1.0.0";
const DEFAULT_LICENSE = "CC-BY-4.0";
const MAX_SLUG_LENGTH = 64;
const MIN_SLUG_LENGTH = 2;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,63}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const ALLOWED_PROMPT_TYPES = new Set(["text", "image", "video"]);
const ALLOWED_TRUST_LEVELS = new Set(["curated", "upstream", "unreviewed"]);
const IMAGE_EXTENSIONS = new Set([".png", ".webp", ".jpg", ".jpeg", ".gif"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm"]);
const HIDDEN_UNICODE_PATTERN =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/u;
const DANGEROUS_SHELL_PATTERN =
  /(?:curl|wget)\s+[^\n|]+\|\s*(?:sh|bash|zsh)|~\/\.ssh|id_rsa|\/etc\/passwd/i;

/**
 * 读取可选字符串并去除首尾空白；非字符串时返回空串。
 *
 * @param {unknown} value 待读取的原始值
 * @returns {string} 规范化字符串
 * @throws {Error} 本函数不主动抛出异常
 */
function readTrimmedString(value) {
  if (typeof value === "string") {
    return value.trim();
  }

  return "";
}

/**
 * 读取可选非空字符串；非字符串或全空白时返回 undefined。
 *
 * @param {unknown} value 待读取的原始值
 * @returns {string | undefined} 非空字符串或 undefined
 * @throws {Error} 本函数不主动抛出异常
 */
function readOptionalString(value) {
  const trimmed = readTrimmedString(value);
  if (trimmed.length === 0) {
    return undefined;
  }

  return trimmed;
}

/**
 * 读取可选字符串数组并过滤非字符串与空白项。
 *
 * @param {unknown} value 待读取的原始值
 * @returns {string[]} 清洗后的字符串数组
 * @throws {Error} 本函数不主动抛出异常
 */
function readStringArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  const results = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim().length > 0) {
      results.push(item.trim());
    }
  }

  return results;
}

/**
 * 将上游名称或仓库名规范化为合法公开 slug。
 *
 * @param {string} rawText 原始名称
 * @returns {string} 小写连字符 slug
 * @throws {Error} 本函数不主动抛出异常
 */
function normalizeSlug(rawText) {
  return rawText
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH);
}

/**
 * 计算文件内容的 SHA-256 十六进制小写摘要。
 *
 * @param {Buffer} buffer 文件字节缓冲区
 * @returns {string} 64 位小写十六进制 SHA-256 字符串
 * @throws {Error} 本函数不主动抛出异常
 */
export function computeBufferSha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/**
 * 读取并校验可选的 HTTP/HTTPS URL，拒绝 `javascript:`、`file:`、`data:` 等非白名单协议。
 *
 * @param {unknown} value 待校验的原始 URL 值
 * @returns {string | undefined} 规范化的 `http:` 或 `https:` URL；非法或为空时返回 undefined
 * @throws {Error} 本函数不主动抛出异常
 */
function readSafeHttpUrl(value) {
  const raw = readOptionalString(value);
  if (raw === undefined) {
    return undefined;
  }

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }

    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * 断言目标路径经 `fs.realpathSync` 解析后的真实物理路径严格位于指定根目录真实路径内。
 *
 * @param {string} rootRealPath 已解析的允许根目录真实路径
 * @param {string} candidatePath 待检查的目标文件或目录路径
 * @param {string} label 报错上下文标识
 * @returns {string} 目标路径的真实物理路径
 * @throws {Error} 当真实路径逃逸出根目录时抛出异常
 */
function assertRealpathWithin(rootRealPath, candidatePath, label) {
  const resolvedReal = fs.realpathSync(candidatePath);
  const relative = path.relative(rootRealPath, resolvedReal);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Realpath escapes allowed root (${label}): ${candidatePath}`);
  }

  return resolvedReal;
}

/**
 * 校验相对路径位于指定根目录之内且不含路径穿越、绝对路径、符号链接父目录逃逸或非法字符。
 *
 * @param {string} baseDir 允许的根目录绝对路径
 * @param {string} relativePath 媒体相对路径
 * @returns {string} 解析后的安全绝对路径
 * @throws {Error} 当路径越界、父目录为软链逃逸或包含非法片段时抛出异常
 */
function resolveSafeChildPath(baseDir, relativePath) {
  if (
    typeof relativePath !== "string" ||
    relativePath.trim().length === 0 ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    relativePath.includes(":") ||
    relativePath.startsWith("/")
  ) {
    throw new Error(`Unsafe relative media path: ${String(relativePath)}`);
  }

  const segments = relativePath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`Path traversal detected: ${relativePath}`);
    }
  }

  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relativePath);
  const relativeBack = path.relative(resolvedBase, resolvedTarget);
  if (relativeBack.startsWith("..") || path.isAbsolute(relativeBack)) {
    throw new Error(`Media path escapes prompt directory: ${relativePath}`);
  }

  const baseRealPath = fs.realpathSync(resolvedBase);
  let walkPath = resolvedBase;
  for (let index = 0; index < segments.length - 1; index += 1) {
    walkPath = path.join(walkPath, segments[index]);
    if (!fs.existsSync(walkPath)) {
      throw new Error(`Missing media directory: ${relativePath}`);
    }
    const dirStat = fs.lstatSync(walkPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(
        `Media parent directory must not be a symlink: ${relativePath}`,
      );
    }
    assertRealpathWithin(baseRealPath, walkPath, relativePath);
  }

  const parentDir = path.dirname(resolvedTarget);
  assertRealpathWithin(baseRealPath, parentDir, relativePath);

  return resolvedTarget;
}

/**
 * 校验并读取多模态媒体文件，检查扩展名、体积上限与可选预填 SHA-256。
 *
 * @param {string} promptDir 单个 Prompt 目录路径
 * @param {string} relativePath 相对媒体路径
 * @param {"cover" | "image" | "video"} role 媒体用途类别
 * @param {string | undefined} expectedSha256 可选预设摘要
 * @returns {{ sha256: string; bytes: number; extension: string }} 校验结果与摘要
 * @throws {Error} 当文件缺失、超限、扩展名非法或摘要不匹配时抛出异常
 */
function verifyPromptMediaFile(promptDir, relativePath, role, expectedSha256) {
  const absolutePath = resolveSafeChildPath(promptDir, relativePath);
  if (!fs.existsSync(absolutePath)) {
    throw new Error(`Missing media file: ${relativePath}`);
  }

  const stat = fs.lstatSync(absolutePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(
      `Media entry must be a regular file (no symlinks): ${relativePath}`,
    );
  }

  const extension = path.extname(absolutePath).toLowerCase();
  let maxBytes = MAX_IMAGE_BYTES;
  if (role === "cover") {
    if (!IMAGE_EXTENSIONS.has(extension)) {
      throw new Error(`Invalid cover extension: ${extension}`);
    }
    maxBytes = MAX_VIDEO_COVER_BYTES;
  } else if (role === "image") {
    if (!IMAGE_EXTENSIONS.has(extension)) {
      throw new Error(`Invalid image extension: ${extension}`);
    }
    maxBytes = MAX_IMAGE_BYTES;
  } else {
    if (!VIDEO_EXTENSIONS.has(extension)) {
      throw new Error(`Invalid video extension: ${extension}`);
    }
    maxBytes = MAX_VIDEO_PREVIEW_BYTES;
  }

  if (stat.size > maxBytes) {
    throw new Error(
      `Media file ${relativePath} exceeds ${maxBytes} bytes limit (${stat.size} bytes)`,
    );
  }

  const content = fs.readFileSync(absolutePath);
  const actualSha256 = computeBufferSha256(content);

  if (expectedSha256 !== undefined) {
    const normalizedExpected = String(expectedSha256).trim().toLowerCase();
    if (!SHA256_HEX_PATTERN.test(normalizedExpected)) {
      throw new Error(`Invalid declared sha256 for ${relativePath}`);
    }
    if (actualSha256 !== normalizedExpected) {
      throw new Error(
        `SHA-256 mismatch for ${relativePath}: declared ${normalizedExpected}, actual ${actualSha256}`,
      );
    }
  }

  return {
    sha256: actualSha256,
    bytes: stat.size,
    extension,
    absolutePath,
    content,
  };
}

/**
 * 校验双语文案字段是否包含有效 `zh` 与 `en` 文本，并执行高危隐藏字符/Shell 预检。
 *
 * @param {unknown} value 待校验对象
 * @param {string} label 字段名称
 * @param {boolean} requireNonEmpty 是否要求至少一种语言非空
 * @returns {{ zh: string; en: string }} 规范化双语对象
 * @throws {Error} 当结构非法、命中高危注入或必填字段为空时抛出异常
 */
function validateLocalizedText(value, label, requireNonEmpty) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Field ${label} must be a { zh, en } object`);
  }

  let zh = "";
  if (typeof value.zh === "string") {
    zh = value.zh;
  }

  let en = "";
  if (typeof value.en === "string") {
    en = value.en;
  }

  if (requireNonEmpty && zh.trim().length === 0 && en.trim().length === 0) {
    throw new Error(`Field ${label} must have non-empty zh or en text`);
  }

  for (const text of [zh, en]) {
    if (HIDDEN_UNICODE_PATTERN.test(text)) {
      throw new Error(
        `Field ${label} contains forbidden hidden Unicode control chars`,
      );
    }
    if (DANGEROUS_SHELL_PATTERN.test(text)) {
      throw new Error(
        `Field ${label} contains forbidden shell pipe or secret path`,
      );
    }
  }

  return {
    zh,
    en,
  };
}

/**
 * 校验单个社区 Prompt 目录（`prompts/<slug>/prompt.json` + `media/`）并产出标准化索引条目与待发布媒体清单。
 *
 * @param {string} promptDir 单个 Prompt 目录绝对路径
 * @param {string} slug 目录名称（必须与 `prompt.json` 的 `id` 一致）
 * @param {string | undefined} registryRoot 可选仓库根目录，用于校验父目录 `realpath` 不逃逸
 * @param {Array<{ distRelativePath: string; sourcePath: string; content: Buffer }> | undefined} collectedMedia 可选收集器，用于将校验通过的媒体复制到 `dist/media/`
 * @returns {Record<string, unknown>} 校验并补齐真实 SHA-256 后的条目对象
 * @throws {Error} 当 Schema、媒体体积、SHA-256、软链父目录或安全预检不通过时抛出异常
 */
export function validatePromptPackageDirectory(
  promptDir,
  slug,
  registryRoot = undefined,
  collectedMedia = undefined,
) {
  if (!SLUG_PATTERN.test(slug)) {
    throw new Error(`Invalid prompt slug directory: ${slug}`);
  }

  const promptDirStat = fs.lstatSync(promptDir);
  if (promptDirStat.isSymbolicLink() || !promptDirStat.isDirectory()) {
    throw new Error(`Prompt directory must not be a symlink: ${slug}`);
  }

  const promptRealPath = fs.realpathSync(promptDir);
  if (registryRoot !== undefined) {
    const registryRealPath = fs.realpathSync(registryRoot);
    assertRealpathWithin(registryRealPath, promptDir, `prompt:${slug}`);
  }

  const manifestPath = path.join(promptDir, "prompt.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing prompt.json in ${slug}`);
  }

  const manifestStat = fs.lstatSync(manifestPath);
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error(`prompt.json must be a regular file (no symlinks): ${slug}`);
  }
  assertRealpathWithin(promptRealPath, manifestPath, `${slug}/prompt.json`);

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`Invalid prompt.json object in ${slug}`);
  }

  if (manifest.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`Unsupported schemaVersion in ${slug}`);
  }

  if (manifest.id !== slug) {
    throw new Error(
      `Manifest id (${manifest.id}) must match folder slug (${slug})`,
    );
  }

  if (!ALLOWED_PROMPT_TYPES.has(manifest.promptType)) {
    throw new Error(`Invalid promptType in ${slug}: ${manifest.promptType}`);
  }

  let trust = "curated";
  if (manifest.trust !== undefined) {
    if (!ALLOWED_TRUST_LEVELS.has(manifest.trust)) {
      throw new Error(`Invalid trust level in ${slug}: ${manifest.trust}`);
    }
    trust = manifest.trust;
  }

  const title = validateLocalizedText(manifest.title, `${slug}.title`, true);
  const description = validateLocalizedText(
    manifest.description,
    `${slug}.description`,
    true,
  );
  const systemPrompt = validateLocalizedText(
    manifest.systemPrompt ?? {
      zh: "",
      en: "",
    },
    `${slug}.systemPrompt`,
    false,
  );
  const userPrompt = validateLocalizedText(
    manifest.userPrompt,
    `${slug}.userPrompt`,
    true,
  );

  let variables = [];
  if (Array.isArray(manifest.variables)) {
    variables = manifest.variables;
  }

  const tags = readStringArray(manifest.tags);
  const recommendedModels = readStringArray(manifest.recommendedModels);
  const rawMedia = manifest.media ?? {};
  const verifiedMedia = {
    examples: [],
  };

  if (manifest.promptType === "video" && !rawMedia.cover) {
    throw new Error(`Video prompt ${slug} must declare media.cover`);
  }

  const recordDistMedia = (relativePath, checkResult) => {
    const distRelativePath = `prompts/${slug}/${relativePath}`;
    if (Array.isArray(collectedMedia)) {
      collectedMedia.push({
        distRelativePath,
        sourcePath: checkResult.absolutePath,
        content: checkResult.content,
      });
    }
    return distRelativePath;
  };

  if (typeof rawMedia.cover === "string" && rawMedia.cover.trim().length > 0) {
    const coverCheck = verifyPromptMediaFile(
      promptDir,
      rawMedia.cover,
      "cover",
      rawMedia.coverSha256,
    );
    verifiedMedia.cover = recordDistMedia(rawMedia.cover, coverCheck);
    verifiedMedia.coverSha256 = coverCheck.sha256;
  }

  if (Array.isArray(rawMedia.examples)) {
    for (const example of rawMedia.examples) {
      if (!example || typeof example !== "object") {
        throw new Error(`Invalid media example in ${slug}`);
      }
      if (example.kind !== "image" && example.kind !== "video") {
        throw new Error(
          `Unsupported media example kind in ${slug}: ${example.kind}`,
        );
      }

      const exampleCheck = verifyPromptMediaFile(
        promptDir,
        example.path,
        example.kind,
        example.sha256,
      );
      const normalizedExample = {
        kind: example.kind,
        path: recordDistMedia(example.path, exampleCheck),
        sha256: exampleCheck.sha256,
      };

      if (
        typeof example.poster === "string" &&
        example.poster.trim().length > 0
      ) {
        const posterCheck = verifyPromptMediaFile(
          promptDir,
          example.poster,
          "cover",
          example.posterSha256,
        );
        normalizedExample.poster = recordDistMedia(example.poster, posterCheck);
        normalizedExample.posterSha256 = posterCheck.sha256;
      }

      if (typeof example.durationSec === "number") {
        normalizedExample.durationSec = example.durationSec;
      }

      if (typeof example.caption === "string") {
        normalizedExample.caption = example.caption;
      }

      verifiedMedia.examples.push(normalizedExample);
    }
  }

  const authorName = readTrimmedString(manifest.author?.name);
  if (authorName.length === 0) {
    throw new Error(`Missing author.name in ${slug}`);
  }

  const author = {
    name: authorName,
  };
  if (manifest.author && typeof manifest.author.url === "string") {
    const parsedAuthorUrl = new URL(manifest.author.url);
    if (
      parsedAuthorUrl.protocol !== "https:" &&
      parsedAuthorUrl.protocol !== "http:"
    ) {
      throw new Error(`Unsafe author.url protocol in ${slug}`);
    }
    author.url = parsedAuthorUrl.toString();
  }

  const version = readOptionalString(manifest.version) ?? DEFAULT_INDEX_VERSION;
  const license = readOptionalString(manifest.license) ?? DEFAULT_LICENSE;

  return {
    schemaVersion: SCHEMA_VERSION,
    id: slug,
    version,
    promptType: manifest.promptType,
    title,
    description,
    systemPrompt,
    userPrompt,
    variables,
    variableCount: variables.length,
    tags,
    recommendedModels,
    aspectRatio: manifest.aspectRatio,
    cameraMotion: manifest.cameraMotion,
    durationSec: manifest.durationSec,
    coverUrl: verifiedMedia.cover,
    coverSha256: verifiedMedia.coverSha256,
    media: verifiedMedia,
    author,
    license,
    trust,
    safetyWarnings: [],
  };
}

/**
 * 将上游 MCP Registry 原始响应适配为四合一统一聚合条目（信任级别：`upstream`）。
 *
 * @param {unknown} rawPayload 上游 MCP Registry JSON 响应
 * @returns {Array<Record<string, unknown>>} 标准化聚合条目列表
 * @throws {Error} 本函数对畸形单项跳过而不中断整体聚合
 */
export function adaptMcpRegistryPayload(rawPayload) {
  if (!rawPayload || typeof rawPayload !== "object") {
    return [];
  }

  if (!Array.isArray(rawPayload.servers)) {
    return [];
  }

  const items = [];
  for (const entry of rawPayload.servers) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const name = readTrimmedString(entry.name);
    if (name.length === 0) {
      continue;
    }

    const id = normalizeSlug(name);
    if (id.length < MIN_SLUG_LENGTH) {
      continue;
    }

    items.push({
      id,
      domain: "mcp",
      name,
      description: readTrimmedString(entry.description),
      trust: "upstream",
      upstreamSource: "registry.modelcontextprotocol.io",
      homepageUrl: readSafeHttpUrl(entry.repository?.url),
      tags: readStringArray(entry.tags),
      updatedAt: readOptionalString(entry.updatedAt),
    });
  }

  return items;
}

/**
 * 将 `skills.sh` 清单适配为四合一统一聚合条目（信任级别：`upstream`）。
 *
 * @param {unknown} rawPayload `skills.sh` 清单 JSON
 * @returns {Array<Record<string, unknown>>} 标准化聚合条目列表
 * @throws {Error} 本函数对畸形单项跳过而不中断整体聚合
 */
export function adaptSkillsShPayload(rawPayload) {
  let skills = [];
  if (Array.isArray(rawPayload)) {
    skills = rawPayload;
  } else if (
    rawPayload &&
    typeof rawPayload === "object" &&
    Array.isArray(rawPayload.skills)
  ) {
    skills = rawPayload.skills;
  }

  const items = [];
  for (const entry of skills) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const rawId =
      readOptionalString(entry.slug) ?? readOptionalString(entry.id) ?? "";
    const id = normalizeSlug(rawId);
    if (id.length < MIN_SLUG_LENGTH) {
      continue;
    }

    let installCount;
    if (typeof entry.installs === "number" && Number.isFinite(entry.installs)) {
      installCount = entry.installs;
    }

    items.push({
      id,
      domain: "skill",
      name: readOptionalString(entry.name) ?? id,
      description: readTrimmedString(entry.description),
      trust: "upstream",
      upstreamSource: "skills.sh",
      homepageUrl: readSafeHttpUrl(entry.url),
      tags: readStringArray(entry.tags),
      installCount,
    });
  }

  return items;
}

/**
 * 将 Codex / Claude 官方 `marketplace.json` 适配为统一聚合条目（信任级别：`upstream`）。
 *
 * @param {unknown} rawPayload 官方 `marketplace.json` 对象
 * @param {string} sourceLabel 上游来源标识（如 `openai/codex-marketplace`）
 * @returns {Array<Record<string, unknown>>} 标准化聚合条目列表
 * @throws {Error} 本函数对畸形单项跳过而不中断整体聚合
 */
export function adaptMarketplaceJsonPayload(rawPayload, sourceLabel) {
  if (!rawPayload || typeof rawPayload !== "object") {
    return [];
  }

  if (!Array.isArray(rawPayload.plugins)) {
    return [];
  }

  const items = [];
  for (const entry of rawPayload.plugins) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const rawName = readTrimmedString(entry.name);
    const id = normalizeSlug(rawName);
    if (id.length < MIN_SLUG_LENGTH) {
      continue;
    }

    items.push({
      id,
      domain: "plugin",
      name: rawName,
      description: readTrimmedString(entry.description),
      trust: "upstream",
      upstreamSource: sourceLabel,
      homepageUrl: readSafeHttpUrl(entry.homepage),
      manifestUrl: readSafeHttpUrl(entry.source),
      tags: readStringArray(entry.keywords),
    });
  }

  return items;
}

/**
 * 将 GitHub Topic 搜索结果适配为社区免审发现列表（强制排除 `archived` 与 `fork`，信任级别：`unreviewed`）。
 *
 * @param {unknown} rawPayload GitHub Search Repositories API 响应
 * @param {"prompt" | "skill" | "mcp" | "plugin"} domain 目标市场领域
 * @returns {Array<Record<string, unknown>>} 社区未审条目列表
 * @throws {Error} 本函数对非法或已归档/Fork 仓库自动过滤
 */
export function adaptGithubTopicDiscoveryPayload(rawPayload, domain) {
  if (!rawPayload || typeof rawPayload !== "object") {
    return [];
  }

  if (!Array.isArray(rawPayload.items)) {
    return [];
  }

  const items = [];
  for (const repo of rawPayload.items) {
    if (!repo || typeof repo !== "object") {
      continue;
    }

    if (repo.archived === true || repo.fork === true) {
      continue;
    }

    const fullName = readTrimmedString(repo.full_name);
    if (fullName.length === 0) {
      continue;
    }

    const id = normalizeSlug(fullName);
    if (id.length < MIN_SLUG_LENGTH) {
      continue;
    }

    items.push({
      id,
      domain,
      name: fullName,
      description: readTrimmedString(repo.description),
      trust: "unreviewed",
      upstreamSource: "github-topic",
      homepageUrl: readSafeHttpUrl(repo.html_url),
      tags: readStringArray(repo.topics),
      updatedAt: readOptionalString(repo.pushed_at),
    });
  }

  return items;
}

/**
 * 扫描社区静态仓根目录，校验全部 `prompts/<slug>/prompt.json` 并生成 `dist/prompts-index.json`。
 *
 * @param {string} registryRoot 社区静态注册表根目录
 * @param {{ outputDir?: string; version?: string; aggregateItems?: Array<Record<string, unknown>> }} options 输出与版本选项
 * @returns {{ promptsIndexPath: string; aggregateIndexPath?: string; promptCount: number }} 生成产物路径与统计
 * @throws {Error} 当任意 Prompt 包校验失败或写盘失败时抛出异常
 */
export function buildMarketRegistryDist(registryRoot, options = {}) {
  const resolvedRoot = path.resolve(registryRoot);
  const rootRealPath = fs.realpathSync(resolvedRoot);
  const promptsDir = path.join(resolvedRoot, "prompts");
  const outputDir = options.outputDir ?? path.join(resolvedRoot, "dist");
  const version = options.version ?? DEFAULT_INDEX_VERSION;
  const items = [];
  const collectedMedia = [];

  if (fs.existsSync(promptsDir)) {
    const promptsDirStat = fs.lstatSync(promptsDir);
    if (promptsDirStat.isSymbolicLink() || !promptsDirStat.isDirectory()) {
      throw new Error("prompts directory must not be a symlink");
    }
    assertRealpathWithin(rootRealPath, promptsDir, "prompts");

    const entries = fs.readdirSync(promptsDir, {
      withFileTypes: true,
    });
    const slugs = entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort();

    for (const slug of slugs) {
      const promptDir = path.join(promptsDir, slug);
      items.push(
        validatePromptPackageDirectory(
          promptDir,
          slug,
          resolvedRoot,
          collectedMedia,
        ),
      );
    }
  }

  fs.mkdirSync(outputDir, {
    recursive: true,
  });

  const distMediaRoot = path.join(outputDir, "media");
  const writtenMediaPaths = new Set();
  for (const mediaEntry of collectedMedia) {
    if (writtenMediaPaths.has(mediaEntry.distRelativePath)) {
      continue;
    }
    const targetPath = path.join(distMediaRoot, mediaEntry.distRelativePath);
    fs.mkdirSync(path.dirname(targetPath), {
      recursive: true,
    });
    fs.writeFileSync(targetPath, mediaEntry.content);
    writtenMediaPaths.add(mediaEntry.distRelativePath);
  }

  const generatedAt = new Date().toISOString();
  const promptsIndexPath = path.join(outputDir, "prompts-index.json");
  fs.writeFileSync(
    promptsIndexPath,
    JSON.stringify(
      {
        schemaVersion: SCHEMA_VERSION,
        generatedAt,
        version,
        items,
      },
      null,
      2,
    ),
    "utf8",
  );

  let aggregateIndexPath;
  if (Array.isArray(options.aggregateItems)) {
    aggregateIndexPath = path.join(outputDir, "aggregate-index.json");
    fs.writeFileSync(
      aggregateIndexPath,
      JSON.stringify(
        {
          schemaVersion: SCHEMA_VERSION,
          generatedAt,
          items: options.aggregateItems,
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  return {
    promptsIndexPath,
    aggregateIndexPath,
    mediaDir: distMediaRoot,
    copiedMediaCount: writtenMediaPaths.size,
    promptCount: items.length,
  };
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const targetDir = process.argv[2];
  if (!targetDir) {
    console.error(
      "Usage: node scripts/build-market-registry.mjs <registry-root> [output-dir]",
    );
    process.exitCode = 1;
  } else {
    let customOutputDir;
    if (process.argv[3]) {
      customOutputDir = path.resolve(process.argv[3]);
    }
    const result = buildMarketRegistryDist(path.resolve(targetDir), {
      outputDir: customOutputDir,
    });
    console.log(
      `Built market registry index (${result.promptCount} prompts) -> ${result.promptsIndexPath}`,
    );
  }
}
