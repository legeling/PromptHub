import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_ATTEMPTS = 2;
const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);
const DISALLOWED_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^0\.0\.0\.0$/,
  /(?:^|\.)example\.(?:com|org|net|test)$/i,
  /(?:^|\.)invalid$/i,
  /(?:^|\.)local$/i,
  /(?:^|\.)ghproxy\./i,
  /(?:^|\.)gh-proxy\./i,
  /^ghp\.ci$/i,
];

const USER_AGENT = "PromptHub-Public-Link-Guard/1.0";

/**
 * 读取仓库内必需源文件，文件缺失时返回 null 并记录结构化错误。
 *
 * @param {string} repoRoot 仓库根目录
 * @param {string} relativePath 相对路径
 * @param {string[]} errors 错误收集数组
 * @returns {string | null} 文件内容或 null
 */
function readRepoSourceFile(repoRoot, relativePath, errors) {
  const absolutePath = path.join(repoRoot, relativePath);
  if (!fs.existsSync(absolutePath)) {
    errors.push(`Missing required source file for public link audit: ${relativePath}`);
    return null;
  }
  return fs.readFileSync(absolutePath, "utf8");
}

/**
 * 按正则从源码文本提取首个字符串常量捕获组。
 *
 * @param {string} content 源文件内容
 * @param {RegExp} pattern 含 1 个捕获组的正则表达式
 * @param {string} label 字段标识
 * @param {string[]} errors 错误收集数组
 * @returns {string | null} 提取值或 null
 */
function extractSingleConstant(content, pattern, label, errors) {
  const match = pattern.exec(content);
  if (match === null || typeof match[1] !== "string" || match[1].trim().length === 0) {
    errors.push(`Failed to extract constant ${label} from source`);
    return null;
  }
  return match[1].trim();
}

/**
 * 校验单个公开 URL 的静态合法性（必须为 `https:` 且非占位域名/内网地址/不可信代理）。
 *
 * @param {string} rawUrl 待校验 URL
 * @param {string} label 上下文标签
 * @param {string[]} errors 错误收集数组
 * @returns {URL | null} 解析后的 URL 或 null
 */
function validateStaticPublicUrl(rawUrl, label, errors) {
  if (rawUrl.includes("<") || rawUrl.includes(">") || rawUrl.includes("${")) {
    errors.push(`${label}: contains unexpanded placeholder (${rawUrl})`);
    return null;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    errors.push(`${label}: invalid URL syntax (${rawUrl})`);
    return null;
  }

  if (parsed.protocol !== "https:") {
    errors.push(`${label}: public URL must use https (${rawUrl})`);
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  for (const pattern of DISALLOWED_HOST_PATTERNS) {
    if (pattern.test(host)) {
      errors.push(`${label}: disallowed placeholder/local/proxy host (${rawUrl})`);
      return null;
    }
  }

  return parsed;
}

/**
 * 从源码与配置静态抽取所有面向用户的公开 URL、健康探针、索引非空检查与锚点检查目标。
 *
 * @param {string} repoRoot 仓库根目录绝对路径
 * @returns {{ targets: Array<{ id: string; url: string; source: string; checkType: "http200" | "edge-health" | "prompt-index" | "community-shares" | "json" | "html-anchor"; anchor?: string; mediaBaseUrl?: string }>; errors: string[] }} 提取结果与静态错误
 */
export function collectPublicLinkTargets(repoRoot) {
  const errors = [];
  const targets = [];
  const seenKeys = new Set();

  const addTarget = (target) => {
    const validated = validateStaticPublicUrl(target.url, `${target.id} (${target.source})`, errors);
    if (validated === null) {
      return;
    }
    const dedupeKey = `${target.checkType}|${target.url}|${target.anchor ?? ""}`;
    if (seenKeys.has(dedupeKey)) {
      return;
    }
    seenKeys.add(dedupeKey);
    targets.push(target);
  };

  // 1. Default Market Edge & Static Dist Fallback (packages/shared/types/market.ts)
  const marketTypesPath = "packages/shared/types/market.ts";
  const marketTypes = readRepoSourceFile(repoRoot, marketTypesPath, errors);
  if (marketTypes !== null) {
    const edgeBaseUrl = extractSingleConstant(
      marketTypes,
      /DEFAULT_EDGE_BASE_URL:\s*["'`]([^"'`]+)["'`]/,
      "MARKET_DEFAULTS.DEFAULT_EDGE_BASE_URL",
      errors,
    );
    const staticDistBaseUrl = extractSingleConstant(
      marketTypes,
      /DEFAULT_STATIC_DIST_RAW_BASE_URL:\s*["'`]([^"'`]+)["'`]/,
      "MARKET_DEFAULTS.DEFAULT_STATIC_DIST_RAW_BASE_URL",
      errors,
    );

    if (edgeBaseUrl !== null) {
      const cleanEdge = edgeBaseUrl.replace(/\/+$/, "");
      addTarget({
        id: "market-edge-health",
        url: `${cleanEdge}/health`,
        source: marketTypesPath,
        checkType: "edge-health",
      });
      addTarget({
        id: "market-edge-prompts-index",
        url: `${cleanEdge}/v1/index/prompts`,
        source: marketTypesPath,
        checkType: "prompt-index",
        mediaBaseUrl: `${cleanEdge}/v1/media`,
      });
      addTarget({
        id: "market-edge-community-shares",
        url: `${cleanEdge}/v1/community/shares/prompt`,
        source: marketTypesPath,
        checkType: "community-shares",
      });
    }

    if (staticDistBaseUrl !== null) {
      const cleanStatic = staticDistBaseUrl.replace(/\/+$/, "");
      addTarget({
        id: "market-static-prompts-index",
        url: `${cleanStatic}/prompts-index.json`,
        source: marketTypesPath,
        checkType: "prompt-index",
        mediaBaseUrl: `${cleanStatic}/media`,
      });
      addTarget({
        id: "market-static-prompts-subpath-index",
        url: `${cleanStatic}/prompts/index.json`,
        source: marketTypesPath,
        checkType: "prompt-index",
      });
    }
  }

  // 2. Community Market Repository & Contributing Anchor (community-share.ts + package-share.ts)
  const shareTypesPath = "packages/shared/types/community-share.ts";
  const shareTypes = readRepoSourceFile(repoRoot, shareTypesPath, errors);
  const packageSharePath = "packages/core/src/community-share/package-share.ts";
  const packageShare = readRepoSourceFile(repoRoot, packageSharePath, errors);
  if (shareTypes !== null) {
    const marketRepo = extractSingleConstant(
      shareTypes,
      /COMMUNITY_MARKET_REPOSITORY\s*=\s*["'`]([^"'`]+)["'`]/,
      "COMMUNITY_MARKET_REPOSITORY",
      errors,
    );
    if (marketRepo !== null) {
      let guideAnchor = "contributing";
      if (packageShare !== null) {
        const anchorMatch = /submissionGuideUrl:\s*`https:\/\/github\.com\/\$\{COMMUNITY_MARKET_REPOSITORY\}#([a-z0-9-]+)`/i.exec(
          packageShare,
        );
        if (anchorMatch !== null) {
          guideAnchor = anchorMatch[1];
        }
      }
      addTarget({
        id: "community-market-contributing",
        url: `https://github.com/${marketRepo}#${guideAnchor}`,
        source: `${shareTypesPath} + ${packageSharePath}`,
        checkType: "html-anchor",
        anchor: guideAnchor,
      });
      addTarget({
        id: "community-market-issues-new",
        url: `https://github.com/${marketRepo}/issues/new`,
        source: `${shareTypesPath} + ${packageSharePath}`,
        checkType: "http200",
      });
    }
  }

  // 3. Feedback Links & Issue Templates (apps/desktop/src/renderer/utils/feedback-links.ts)
  const feedbackPath = "apps/desktop/src/renderer/utils/feedback-links.ts";
  const feedbackContent = readRepoSourceFile(repoRoot, feedbackPath, errors);
  if (feedbackContent !== null) {
    const repoUrl = extractSingleConstant(
      feedbackContent,
      /PROMPTHUB_GITHUB_REPO_URL\s*=\s*["'`]([^"'`]+)["'`]/,
      "PROMPTHUB_GITHUB_REPO_URL",
      errors,
    );
    const issuesNewUrl = extractSingleConstant(
      feedbackContent,
      /PROMPTHUB_ISSUES_NEW_URL\s*=\s*["'`]([^"'`]+)["'`]/,
      "PROMPTHUB_ISSUES_NEW_URL",
      errors,
    );
    const discordUrl = extractSingleConstant(
      feedbackContent,
      /PROMPTHUB_DISCORD_URL\s*=\s*["'`]([^"'`]+)["'`]/,
      "PROMPTHUB_DISCORD_URL",
      errors,
    );

    if (repoUrl !== null) {
      addTarget({
        id: "feedback-github-repo",
        url: repoUrl,
        source: feedbackPath,
        checkType: "http200",
      });
    }
    if (discordUrl !== null) {
      addTarget({
        id: "feedback-discord",
        url: discordUrl,
        source: feedbackPath,
        checkType: "http200",
      });
    }

    const templateMatches = Array.from(
      feedbackContent.matchAll(/["']([a-z0-9-]+\.ya?ml)["']/gi),
    );
    const templates = Array.from(new Set(templateMatches.map((m) => m[1])));
    if (templates.length === 0) {
      errors.push(`No GitHub issue templates found in ${feedbackPath}`);
    }
    for (const templateFile of templates) {
      const localTemplatePath = path.join(repoRoot, ".github", "ISSUE_TEMPLATE", templateFile);
      if (!fs.existsSync(localTemplatePath)) {
        errors.push(`Referenced issue template missing on disk: .github/ISSUE_TEMPLATE/${templateFile}`);
      }
      if (issuesNewUrl !== null) {
        addTarget({
          id: `feedback-issue-template-${templateFile}`,
          url: `${issuesNewUrl}?template=${encodeURIComponent(templateFile)}`,
          source: feedbackPath,
          checkType: "http200",
        });
      }
    }
  }

  // 4. Resources Modal External Guide Links (apps/desktop/src/renderer/components/resources/ResourcesModal.tsx)
  const resourcesPath = "apps/desktop/src/renderer/components/resources/ResourcesModal.tsx";
  const resourcesContent = readRepoSourceFile(repoRoot, resourcesPath, errors);
  if (resourcesContent !== null) {
    const urlMatches = Array.from(
      resourcesContent.matchAll(/url:\s*["'](https?:\/\/[^"']+)["']/g),
    );
    if (urlMatches.length === 0) {
      errors.push(`No external resource URLs extracted from ${resourcesPath}`);
    }
    urlMatches.forEach((match, index) => {
      addTarget({
        id: `resources-modal-link-${index + 1}`,
        url: match[1],
        source: resourcesPath,
        checkType: "http200",
      });
    });
  }

  // 5. Releases & About Links (apps/desktop/src/renderer/components/settings/AboutSettings.tsx)
  const aboutPath = "apps/desktop/src/renderer/components/settings/AboutSettings.tsx";
  const aboutContent = readRepoSourceFile(repoRoot, aboutPath, errors);
  if (aboutContent !== null) {
    const hrefMatches = Array.from(
      aboutContent.matchAll(/href=["'](https?:\/\/[^"']+)["']/g),
    );
    hrefMatches.forEach((match, index) => {
      addTarget({
        id: `about-settings-link-${index + 1}`,
        url: match[1],
        source: aboutPath,
        checkType: "http200",
      });
    });
  }

  // 6. Built-in Plugin Marketplace JSON Sources (packages/core/src/plugin-library/marketplace.ts)
  const pluginMarketplacePath = "packages/core/src/plugin-library/marketplace.ts";
  const pluginMarketplaceContent = readRepoSourceFile(
    repoRoot,
    pluginMarketplacePath,
    errors,
  );
  if (pluginMarketplaceContent !== null) {
    const rawJsonMatches = Array.from(
      pluginMarketplaceContent.matchAll(/rawJsonUrl:\s*(?:\r?\n\s*)?["'](https?:\/\/[^"']+)["']/g),
    );
    rawJsonMatches.forEach((match, index) => {
      addTarget({
        id: `plugin-marketplace-source-${index + 1}`,
        url: match[1],
        source: pluginMarketplacePath,
        checkType: "json",
      });
    });
  }

  return { targets, errors };
}

/**
 * 释放或消费 HTTP 响应体，避免 Node 26 / undici 未消费流长期挂起事件循环。
 *
 * @param {Response} response 待释放的响应对象
 * @returns {Promise<void>}
 */
async function releaseResponseBody(response) {
  try {
    if (typeof response.arrayBuffer === "function") {
      await response.arrayBuffer();
      return;
    }
    if (response.body && typeof response.body.cancel === "function") {
      await response.body.cancel();
      return;
    }
    if (typeof response.text === "function") {
      await response.text();
    }
  } catch {
    try {
      if (response.body && typeof response.body.cancel === "function") {
        await response.body.cancel();
      }
    } catch {
      // Ignore secondary cleanup failure
    }
  }
}

/**
 * 发起带全阶段超时（含响应体读取/释放）与有限瞬态重试的 HTTP GET 请求（绝不对 404/410 做静默降级）。
 *
 * @param {string} url 目标 URL
 * @param {"discard" | "text" | "json"} readMode 响应体读取模式
 * @param {typeof fetch} fetchFn HTTP 请求实现
 * @param {number} timeoutMs 单次总超时毫秒数（覆盖建连与响应体读取）
 * @param {number} maxAttempts 最大尝试次数
 * @returns {Promise<{ status: number; contentType: string; text?: string; json?: unknown; jsonError?: boolean }>} 读取完成的响应摘要
 */
async function fetchTargetPayload(url, readMode, fetchFn, timeoutMs, maxAttempts) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response = null;
    try {
      response = await fetchFn(url, {
        method: "GET",
        redirect: "follow",
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "application/json, text/html, image/*;q=0.9, */*;q=0.8",
        },
        signal: controller.signal,
      });

      const status = response.status;
      const contentType = response.headers?.get("content-type") ?? "";

      if (RETRYABLE_STATUS_CODES.has(status) && attempt < maxAttempts) {
        await releaseResponseBody(response);
        continue;
      }

      if (status !== 200 || readMode === "discard") {
        await releaseResponseBody(response);
        return { status, contentType };
      }

      if (readMode === "text") {
        const text = await response.text();
        return { status, contentType, text };
      }

      const rawText = await response.text();
      try {
        return { status, contentType, json: JSON.parse(rawText) };
      } catch {
        return { status, contentType, jsonError: true };
      }
    } catch (error) {
      if (response !== null) {
        await releaseResponseBody(response);
      }
      lastError = error;
      if (attempt === maxAttempts) {
        throw error;
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error(`Failed to fetch ${url}`);
}

/**
 * 检查 HTML 文本中是否包含真实目标锚点元素（兼容 GitHub Markdown `id="user-content-<anchor>"`、标准 `id` 与 `name`，
 * 拒绝仅有 `<a href="#<anchor>">` 指向链接却缺少真实目标锚点的页面）。
 *
 * @param {string} html HTML 正文
 * @param {string} anchor 锚点名（不含 `#`）
 * @returns {boolean} 是否命中真实目标锚点
 */
function hasHtmlAnchor(html, anchor) {
  const escaped = anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`\\bid=["']user-content-${escaped}["']`, "i"),
    new RegExp(`\\bid=["']${escaped}["']`, "i"),
    new RegExp(`\\bname=["']${escaped}["']`, "i"),
  ];
  return patterns.some((pattern) => pattern.test(html));
}

/**
 * 对抽取出的全部公开目标执行真网活检：验证 HTTP 200、锚点存在、Prompt 商店索引非空及封面媒体可访问。
 *
 * @param {string} repoRoot 仓库根目录
 * @param {{ live?: boolean; fetchFn?: typeof fetch; timeoutMs?: number; maxAttempts?: number }} options 运行选项
 * @returns {Promise<{ targets: Array<Record<string, unknown>>; checkedCount: number; mediaCheckedCount: number; errors: string[] }>} 核验结果
 */
export async function runPublicLinkGuard(repoRoot, options = {}) {
  const { targets, errors } = collectPublicLinkTargets(repoRoot);
  const live = options.live === true;
  if (!live || errors.length > 0) {
    return {
      targets,
      checkedCount: live ? 0 : targets.length,
      mediaCheckedCount: 0,
      errors,
    };
  }

  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  let checkedCount = 0;
  let mediaCheckedCount = 0;

  for (const target of targets) {
    const requestUrl = target.url.split("#")[0];
    let readMode = "discard";
    if (target.checkType === "html-anchor") {
      readMode = "text";
    } else if (
      target.checkType === "edge-health" ||
      target.checkType === "community-shares" ||
      target.checkType === "json" ||
      target.checkType === "prompt-index"
    ) {
      readMode = "json";
    }

    let payload;
    try {
      payload = await fetchTargetPayload(
        requestUrl,
        readMode,
        fetchFn,
        timeoutMs,
        maxAttempts,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      errors.push(`[${target.id}] Network failure for ${target.url}: ${detail}`);
      continue;
    }

    checkedCount += 1;
    if (payload.status !== 200) {
      errors.push(
        `[${target.id}] Expected HTTP 200 for ${target.url}, got HTTP ${payload.status}`,
      );
      continue;
    }

    if (target.checkType === "html-anchor" && target.anchor) {
      if (!hasHtmlAnchor(payload.text ?? "", target.anchor)) {
        errors.push(
          `[${target.id}] Missing expected anchor #${target.anchor} in ${target.url}`,
        );
      }
      continue;
    }

    if (target.checkType === "edge-health") {
      if (payload.jsonError) {
        errors.push(`[${target.id}] Health endpoint returned invalid JSON: ${target.url}`);
      } else if (!payload.json || payload.json.ok !== true) {
        errors.push(`[${target.id}] Health endpoint did not return { ok: true }: ${target.url}`);
      }
      continue;
    }

    if (target.checkType === "community-shares") {
      if (payload.jsonError) {
        errors.push(`[${target.id}] Community shares endpoint returned invalid JSON: ${target.url}`);
      } else if (
        !payload.json ||
        payload.json.kind !== "prompt" ||
        !Array.isArray(payload.json.items)
      ) {
        errors.push(
          `[${target.id}] Community shares endpoint returned unexpected payload: ${target.url}`,
        );
      }
      continue;
    }

    if (target.checkType === "json") {
      if (payload.jsonError) {
        errors.push(`[${target.id}] Expected valid JSON from ${target.url}`);
      }
      continue;
    }

    if (target.checkType === "prompt-index") {
      if (payload.jsonError) {
        errors.push(`[${target.id}] Prompt index returned invalid JSON: ${target.url}`);
        continue;
      }

      const body = payload.json;
      if (!body || body.schemaVersion !== 1 || !Array.isArray(body.items) || body.items.length === 0) {
        errors.push(
          `[${target.id}] Default prompt store index must be non-empty (schemaVersion=1, items.length > 0): ${target.url}`,
        );
        continue;
      }

      if (target.mediaBaseUrl) {
        const cleanMediaBase = target.mediaBaseUrl.replace(/\/+$/, "");
        for (const item of body.items) {
          const coverPath =
            typeof item?.coverUrl === "string" && item.coverUrl.trim().length > 0
              ? item.coverUrl.trim()
              : undefined;
          if (!coverPath || coverPath.startsWith("data:")) {
            continue;
          }
          const mediaUrl = coverPath.startsWith("https://")
            ? coverPath
            : `${cleanMediaBase}/${coverPath.replace(/^\/+/, "")}`;
          try {
            const mediaPayload = await fetchTargetPayload(
              mediaUrl,
              "discard",
              fetchFn,
              timeoutMs,
              maxAttempts,
            );
            mediaCheckedCount += 1;
            if (mediaPayload.status !== 200) {
              errors.push(
                `[${target.id}:media:${item.id}] Expected HTTP 200 for cover ${mediaUrl}, got HTTP ${mediaPayload.status}`,
              );
            } else if (!/^(?:image|video)\//i.test(mediaPayload.contentType)) {
              errors.push(
                `[${target.id}:media:${item.id}] Unexpected Content-Type "${mediaPayload.contentType}" for cover ${mediaUrl}`,
              );
            }
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            errors.push(
              `[${target.id}:media:${item.id}] Failed to fetch cover ${mediaUrl}: ${detail}`,
            );
          }
        }
      }
    }
  }

  return {
    targets,
    checkedCount,
    mediaCheckedCount,
    errors,
  };
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const args = new Set(process.argv.slice(2));
  const liveMode =
    args.has("--live") || process.env.PROMPTHUB_CHECK_PUBLIC_LINKS_LIVE === "1";
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );

  const report = await runPublicLinkGuard(repoRoot, { live: liveMode });
  if (report.errors.length > 0) {
    console.error(
      `Public link guard FAILED (${liveMode ? "live" : "static"} mode, ${report.errors.length} error(s)):`,
    );
    for (const issue of report.errors) {
      console.error(`  - ${issue}`);
    }
    process.exitCode = 1;
  } else if (liveMode) {
    console.log(
      `Public link guard PASSED (live mode): ${report.checkedCount} public URLs + ${report.mediaCheckedCount} cover assets verified HTTP 200.`,
    );
  } else {
    console.log(
      `Public link guard PASSED (static mode): ${report.targets.length} user-facing public URLs and templates validated.`,
    );
  }
}
