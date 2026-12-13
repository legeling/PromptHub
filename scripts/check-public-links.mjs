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
 * 静默取消或释放非 200 / 异常分支的 HTTP 响应体，避免 Node 26 / undici 残留连接阻塞退出，且不遮蔽原始异常。
 *
 * @param {Response} response 待释放的响应对象
 * @returns {Promise<void>}
 */
async function cancelResponseBodyQuietly(response) {
  try {
    if (response.body && typeof response.body.cancel === "function") {
      await response.body.cancel();
      return;
    }
    if (typeof response.arrayBuffer === "function") {
      await response.arrayBuffer();
      return;
    }
    if (typeof response.text === "function") {
      await response.text();
    }
  } catch {
    // Ignore cleanup errors on non-200 or already-aborted responses
  }
}

/**
 * 完整读取 HTTP 200 响应体字节，绝不吞掉超时或流中断异常，并校验未压缩响应未被截断。
 *
 * @param {Response} response HTTP 200 响应对象
 * @returns {Promise<number>} 实际读取的字节数
 */
async function readResponseBytesStrict(response) {
  let byteLength = 0;
  if (typeof response.arrayBuffer === "function") {
    const buffer = await response.arrayBuffer();
    byteLength = buffer.byteLength;
  } else if (typeof response.text === "function") {
    const text = await response.text();
    byteLength = Buffer.byteLength(text, "utf8");
  }

  const contentEncoding = (response.headers?.get("content-encoding") ?? "").trim();
  const rawContentLength = (response.headers?.get("content-length") ?? "").trim();
  if (contentEncoding.length === 0 && /^\d+$/.test(rawContentLength)) {
    const declaredLength = Number.parseInt(rawContentLength, 10);
    if (Number.isSafeInteger(declaredLength) && byteLength < declaredLength) {
      throw new Error(
        `Truncated response body (expected ${declaredLength} bytes, received ${byteLength} bytes)`,
      );
    }
  }

  if (byteLength <= 0) {
    throw new Error("Empty HTTP 200 response body");
  }

  return byteLength;
}

/**
 * 发起带全阶段超时（含响应体读取与完整性验证）与有限瞬态重试的 HTTP GET 请求（绝不对 404/410 做静默降级）。
 *
 * @param {string} url 目标 URL
 * @param {"bytes" | "text" | "json"} readMode 响应体读取模式
 * @param {typeof fetch} fetchFn HTTP 请求实现
 * @param {number} timeoutMs 单次总超时毫秒数（覆盖建连与响应体读取）
 * @param {number} maxAttempts 最大尝试次数
 * @returns {Promise<{ status: number; contentType: string; byteLength?: number; text?: string; json?: unknown; jsonError?: boolean }>} 读取完成的响应摘要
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
        await cancelResponseBodyQuietly(response);
        continue;
      }

      if (status !== 200) {
        await cancelResponseBodyQuietly(response);
        return { status, contentType };
      }

      if (readMode === "bytes") {
        const byteLength = await readResponseBytesStrict(response);
        return { status, contentType, byteLength };
      }

      if (readMode === "text") {
        const text = await response.text();
        if (text.length === 0) {
          throw new Error("Empty HTTP 200 response body");
        }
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
        await cancelResponseBodyQuietly(response);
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

const RAW_TEXT_HTML_TAGS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
]);

/**
 * 判断属性值是否命中目标锚点（支持标准 `id`、`user-content-<anchor>` 与 URL 解码）。
 *
 * @param {string} attrValue 元素的属性值
 * @param {string} anchor 目标锚点（不含 `#`）
 * @param {boolean} allowGitHubUserContentPrefix 是否允许 GitHub Markdown 的 `user-content-` 前缀
 * @returns {boolean} 是否匹配目标锚点
 */
function matchesAnchorValue(attrValue, anchor, allowGitHubUserContentPrefix) {
  const normalizedExpected = anchor.trim().toLowerCase();
  if (normalizedExpected.length === 0) {
    return false;
  }
  const candidates = new Set([attrValue.trim().toLowerCase()]);
  try {
    candidates.add(decodeURIComponent(attrValue.trim()).toLowerCase());
  } catch {
    // Keep raw value when attrValue contains malformed percent sequences
  }

  for (const candidate of candidates) {
    if (candidate === normalizedExpected) {
      return true;
    }
    if (
      allowGitHubUserContentPrefix &&
      candidate === `user-content-${normalizedExpected}`
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 词法扫描 HTML 开始标签与实际属性，检查是否存在真实可跳转的锚点目标：
 * 任意真实元素的 `id`（含 GitHub `user-content-<anchor>`）或 `<a>` 元素的 `name`。
 * 跳过 HTML 注释、`<script>`/`<style>` 等原始文本块，拒绝 `data-id` 或仅 `<a href="#...">` 误判，
 * 并正确支持属性等号两侧空白（如 `id = "contributing"`）及单双引号/无引号值。
 *
 * @param {string} html HTML 正文
 * @param {string} anchor 锚点名（不含 `#`）
 * @returns {boolean} 是否命中真实目标锚点
 */
export function hasHtmlAnchor(html, anchor) {
  const len = html.length;
  let i = 0;

  const isSpace = (ch) =>
    ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
  const isAsciiAlpha = (code) =>
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      return false;
    }
    i = lt;

    if (html.startsWith("<!--", i)) {
      const commentEnd = html.indexOf("-->", i + 4);
      if (commentEnd === -1) {
        return false;
      }
      i = commentEnd + 3;
      continue;
    }

    if (html.startsWith("<![CDATA[", i)) {
      const cdataEnd = html.indexOf("]]>", i + 9);
      if (cdataEnd === -1) {
        return false;
      }
      i = cdataEnd + 3;
      continue;
    }

    if (html.startsWith("<!", i) || html.startsWith("<?", i)) {
      const declEnd = html.indexOf(">", i + 2);
      if (declEnd === -1) {
        return false;
      }
      i = declEnd + 1;
      continue;
    }

    if (html.startsWith("</", i)) {
      const closeEnd = html.indexOf(">", i + 2);
      if (closeEnd === -1) {
        return false;
      }
      i = closeEnd + 1;
      continue;
    }

    if (i + 1 >= len || !isAsciiAlpha(html.charCodeAt(i + 1))) {
      i += 1;
      continue;
    }

    // Parse start tag name
    let cursor = i + 1;
    while (
      cursor < len &&
      !isSpace(html[cursor]) &&
      html[cursor] !== ">" &&
      html[cursor] !== "/"
    ) {
      cursor += 1;
    }
    const tagName = html.slice(i + 1, cursor).toLowerCase();
    let selfClosing = false;

    // Parse attributes on start tag
    while (cursor < len) {
      while (cursor < len && isSpace(html[cursor])) {
        cursor += 1;
      }
      if (cursor >= len) {
        return false;
      }
      if (html[cursor] === ">") {
        cursor += 1;
        break;
      }
      if (html[cursor] === "/") {
        if (cursor + 1 < len && html[cursor + 1] === ">") {
          selfClosing = true;
          cursor += 2;
          break;
        }
        cursor += 1;
        continue;
      }

      const nameStart = cursor;
      while (
        cursor < len &&
        !isSpace(html[cursor]) &&
        html[cursor] !== "=" &&
        html[cursor] !== ">" &&
        html[cursor] !== "/"
      ) {
        cursor += 1;
      }
      const attrName = html.slice(nameStart, cursor).toLowerCase();

      while (cursor < len && isSpace(html[cursor])) {
        cursor += 1;
      }

      let attrValue = "";
      if (cursor < len && html[cursor] === "=") {
        cursor += 1;
        while (cursor < len && isSpace(html[cursor])) {
          cursor += 1;
        }
        if (cursor < len && (html[cursor] === '"' || html[cursor] === "'")) {
          const quote = html[cursor];
          cursor += 1;
          const valStart = cursor;
          const quoteEnd = html.indexOf(quote, cursor);
          if (quoteEnd === -1) {
            return false;
          }
          attrValue = html.slice(valStart, quoteEnd);
          cursor = quoteEnd + 1;
        } else {
          const valStart = cursor;
          while (
            cursor < len &&
            !isSpace(html[cursor]) &&
            html[cursor] !== ">"
          ) {
            cursor += 1;
          }
          attrValue = html.slice(valStart, cursor);
        }
      }

      if (attrName === "id" && matchesAnchorValue(attrValue, anchor, true)) {
        return true;
      }
      if (
        tagName === "a" &&
        attrName === "name" &&
        matchesAnchorValue(attrValue, anchor, false)
      ) {
        return true;
      }
    }

    i = cursor;

    // Skip raw text container elements (<script>, <style>, etc.) so string literals inside cannot false-match
    if (!selfClosing && RAW_TEXT_HTML_TAGS.has(tagName)) {
      const closingPattern = new RegExp(`</${tagName}(?:[\\s/>]|$)`, "i");
      const tail = html.slice(i);
      const match = closingPattern.exec(tail);
      if (match === null) {
        return false;
      }
      const closeTagEnd = html.indexOf(">", i + match.index + 2);
      if (closeTagEnd === -1) {
        return false;
      }
      i = closeTagEnd + 1;
    }
  }

  return false;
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
    let readMode = "bytes";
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
              "bytes",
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
            } else if ((mediaPayload.byteLength ?? 0) <= 0) {
              errors.push(
                `[${target.id}:media:${item.id}] Empty cover response body for ${mediaUrl}`,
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
