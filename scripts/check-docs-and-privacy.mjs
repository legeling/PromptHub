import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Phase 3 过渡期仅排除即将清退的旧 spec/ 目录；Phase 4 删除旧 spec/ 后清空本数组即升级为全树 100% 扫描。
export const EXCLUDED_LEGACY_PREFIXES = [
  "spec/",
];

const IGNORED_DIRECTORIES = new Set([
  ".astro",
  ".git",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "dist-stats",
  "node_modules",
  "out",
  "output",
  "playwright-report",
  "test-results",
]);

const BINARY_EXTENSIONS = new Set([
  ".asar",
  ".dmg",
  ".eot",
  ".exe",
  ".gif",
  ".icns",
  ".ico",
  ".jpeg",
  ".jpg",
  ".mov",
  ".mp4",
  ".otf",
  ".pdf",
  ".png",
  ".sqlite",
  ".svg",
  ".tar",
  ".ttf",
  ".wasm",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);

const PRIVACY_SELF_ALLOWLIST = new Set([
  "scripts/check-docs-and-privacy.mjs",
  "scripts/check-docs-and-privacy.test.mjs",
]);

const FROZEN_HISTORICAL_FIXTURE_PREFIXES = [
  "packages/core/tests/fixtures/historical-runtime/",
];

const SYNTHETIC_USERS_NAMES = new Set([
  "$CURRENT_USER",
  "TestUser",
  "alice",
  "demo",
  "example",
  "legacy",
  "me",
  "source",
  "target",
  "test",
  "tester",
]);

const KNOWN_SECURITY_TEST_SECRET_FILES = new Set([
  ".github/workflows/release.yml",
  "apps/cli/tests/skill-package-policy.test.ts",
  "apps/desktop/tests/unit/stores/settings-github-token.test.ts",
]);

const PUBLIC_AND_ENGINEERING_DOC_ROOTS = [
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  "LESSONS.md",
  "README.md",
];

const SOURCE_PATH_CHECK_DOCS = new Set([
  "AGENTS.md",
  "LESSONS.md",
  "docs/code-standards.md",
  "docs/testing-standards.md",
]);

const STRICT_CLOUD_NAME_DOCS_PREFIXES = [
  "docs/adr/",
  "docs/subsystems/",
];

const STRICT_CLOUD_NAME_DOCS = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  "CONTRIBUTING.md",
  "LESSONS.md",
  "README.md",
  "docs/code-standards.md",
  "docs/testing-standards.md",
]);

const HISTORY_SPEC_EXAMPLE_FILE = "docs/subsystems/README.md";
const HISTORY_SPEC_EXAMPLE_PREFIX = "git show <pre-retire-sha>:spec/";

const MARKDOWN_LINK_PATTERN = /\[[^\]]+\]\(([^)]+)\)/g;
const BACKTICK_REPO_PATH_PATTERN =
  /`((?:packages|apps|scripts|website|\.github|\.agents|\.codex|docs)\/[A-Za-z0-9._/\-*{}]+|(?:release-channels\.json|CHANGELOG\.md|README\.md|CONTRIBUTING\.md|LESSONS\.md|AGENTS\.md|CLAUDE\.md|package\.json))`/g;
const LEGACY_SPEC_REF_PATTERN = /\bspec\/[A-Za-z0-9._/\-*<>]*/;
const USERS_PATH_PATTERN = /\/Users\/([A-Za-z0-9_.$<-]+)/g;
const OPENBOT_PATTERN = /\bOpenBot\b|Shared\/Transfers/i;
const INTERNAL_REPO_PATTERN =
  /prompthub-internal|(?:legeling|Personal|personal)\/prompthub-cloud/i;
const CLOUD_NAME_PATTERN = /prompthub-cloud/i;
const INTERNAL_BOT_TERM_PATTERN =
  /项目经理|原开发|原测试|体验员|测试（GPT）|Shadowrocket|小火箭/;
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9]{20,}/,
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /AIza[0-9A-Za-z\-_]{30,}/,
  /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/,
];
const HTML_ANCHOR_PATTERN = /<(?:div|a|span|h[1-6])\s+[^>]*(?:id|name)=["']([^"']+)["']/gi;
const HEADING_PATTERN = /^#{1,6}\s+(.+?)\s*$/;
const CODE_FENCE_PREFIX = "```";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/**
 * 判断相对路径是否命中给定前缀列表。
 *
 * @param {string} relativePath 使用 `/` 分隔的相对路径
 * @param {string[]} prefixes 前缀列表
 * @returns {boolean} 是否命中任一前缀
 * @throws {Error} 本函数不主动抛出异常
 */
function hasAnyPrefix(relativePath, prefixes) {
  for (const prefix of prefixes) {
    if (relativePath.startsWith(prefix)) {
      return true;
    }
  }

  return false;
}

/**
 * 递归收集仓库内所有受检文本文件。
 *
 * 在 Git 仓库中优先通过 `git ls-files --cached --others --exclude-standard` 获取全部
 * 已追踪与未忽略的新增文件（不依赖浅克隆提交历史，同时自动跳过 `.gitignore` 本地文件）；
 * 在非 Git 临时测试目录中回退为文件系统遍历。
 *
 * @param {string} rootDir 仓库根目录
 * @param {string[]} excludedPrefixes 排除的顶层相对路径前缀
 * @returns {string[]} 排序后的相对路径列表
 * @throws {Error} 当目录无法读取时抛出异常
 */
function collectRepositoryFiles(rootDir, excludedPrefixes) {
  if (fs.existsSync(path.join(rootDir, ".git"))) {
    const rawList = execFileSync(
      "git",
      [
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      {
        cwd: rootDir,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    const results = [];

    for (const entry of rawList.split("\0")) {
      if (entry.length === 0) {
        continue;
      }

      if (hasAnyPrefix(entry, excludedPrefixes)) {
        continue;
      }

      const extension = path.extname(entry).toLowerCase();
      if (BINARY_EXTENSIONS.has(extension)) {
        continue;
      }

      const absolutePath = path.join(rootDir, entry);
      if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) {
        continue;
      }

      results.push(entry);
    }

    results.sort();
    return results;
  }

  const results = [];

  function walk(currentDir, relativeDir) {
    const entries = fs.readdirSync(currentDir, {
      withFileTypes: true,
    });

    for (const entry of entries) {
      let nextRelative = entry.name;
      if (relativeDir.length > 0) {
        nextRelative = `${relativeDir}/${entry.name}`;
      }

      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) {
          continue;
        }

        if (hasAnyPrefix(`${nextRelative}/`, excludedPrefixes)) {
          continue;
        }

        walk(path.join(currentDir, entry.name), nextRelative);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (hasAnyPrefix(nextRelative, excludedPrefixes)) {
        continue;
      }

      const extension = path.extname(entry.name).toLowerCase();
      if (BINARY_EXTENSIONS.has(extension)) {
        continue;
      }

      results.push(nextRelative);
    }
  }

  walk(rootDir, "");
  results.sort();
  return results;
}

/**
 * 将 Markdown 标题转换为 GitHub 风格的锚点 slug（保留连续连字符以匹配 `github-slugger`）。
 *
 * @param {string} headingText 原始标题文本
 * @returns {string} 规范化后的锚点字符串
 * @throws {Error} 本函数不主动抛出异常
 */
function slugifyHeading(headingText) {
  const withoutLinks = headingText
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]/g, "");

  return withoutLinks
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/ /g, "-");
}

/**
 * 提取 Markdown 文件中所有可跳转的标题与 HTML 锚点集合。
 *
 * @param {string} markdownText Markdown 全文
 * @returns {Set<string>} 锚点集合
 * @throws {Error} 本函数不主动抛出异常
 */
function collectMarkdownAnchors(markdownText) {
  const anchors = new Set();
  const slugCounts = new Map();
  let inCodeFence = false;

  for (const line of markdownText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(CODE_FENCE_PREFIX)) {
      inCodeFence = !inCodeFence;
      continue;
    }

    if (inCodeFence) {
      continue;
    }

    for (const match of line.matchAll(HTML_ANCHOR_PATTERN)) {
      anchors.add(match[1].toLowerCase());
    }

    const headingMatch = line.match(HEADING_PATTERN);
    if (!headingMatch) {
      continue;
    }

    const baseSlug = slugifyHeading(headingMatch[1]);
    if (baseSlug.length === 0) {
      continue;
    }

    const seenCount = slugCounts.get(baseSlug) ?? 0;
    slugCounts.set(baseSlug, seenCount + 1);
    if (seenCount === 0) {
      anchors.add(baseSlug);
    } else {
      anchors.add(`${baseSlug}-${seenCount}`);
    }
  }

  return anchors;
}

/**
 * 判断文件是否属于公开或工程文档范围。
 *
 * @param {string} relativePath 仓库相对路径
 * @returns {boolean} 是否需要执行文档链接校验
 * @throws {Error} 本函数不主动抛出异常
 */
function isCheckedDocFile(relativePath) {
  if (PUBLIC_AND_ENGINEERING_DOC_ROOTS.includes(relativePath)) {
    return true;
  }

  return relativePath.startsWith("docs/") && relativePath.endsWith(".md");
}

/**
 * 判断文档是否需要严格校验反引号中的源码路径是否存在。
 *
 * @param {string} relativePath 仓库相对路径
 * @returns {boolean} 是否需要校验源码路径
 * @throws {Error} 本函数不主动抛出异常
 */
function requiresStrictSourcePathCheck(relativePath) {
  if (SOURCE_PATH_CHECK_DOCS.has(relativePath)) {
    return true;
  }

  return (
    relativePath.startsWith("docs/subsystems/") ||
    relativePath.startsWith("docs/adr/")
  );
}

/**
 * 校验单份 Markdown 文档的相对链接、锚点、源码路径与旧 `spec/` 引用。
 *
 * @param {string} rootDir 仓库根目录
 * @param {string} relativePath 文档相对路径
 * @param {string} content 文档内容
 * @param {Map<string, Set<string>>} anchorCache 锚点缓存表
 * @returns {string[]} 检出的错误消息列表
 * @throws {Error} 当读取目标链接文档失败时抛出异常
 */
function validateDocumentFile(rootDir, relativePath, content, anchorCache) {
  const errors = [];
  const docDir = path.dirname(relativePath);
  const lines = content.split(/\r?\n/);
  let inCodeFence = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNumber = index + 1;
    const trimmed = line.trim();

    if (trimmed.startsWith(CODE_FENCE_PREFIX)) {
      inCodeFence = !inCodeFence;
      continue;
    }

    const isAllowedHistoryExample =
      relativePath === HISTORY_SPEC_EXAMPLE_FILE &&
      trimmed.startsWith(HISTORY_SPEC_EXAMPLE_PREFIX);

    if (!isAllowedHistoryExample && LEGACY_SPEC_REF_PATTERN.test(line)) {
      errors.push(
        `${relativePath}:${lineNumber}: disallowed legacy spec/ reference`,
      );
    }

    if (inCodeFence) {
      continue;
    }

    for (const match of line.matchAll(MARKDOWN_LINK_PATTERN)) {
      let target = match[1].trim();
      if (target.startsWith("<") && target.endsWith(">")) {
        target = target.slice(1, -1).trim();
      }

      if (
        target.startsWith("http://") ||
        target.startsWith("https://") ||
        target.startsWith("mailto:") ||
        target.startsWith("tel:")
      ) {
        continue;
      }

      const hashIndex = target.indexOf("#");
      let filePart = target;
      let anchorPart = "";
      if (hashIndex !== -1) {
        filePart = target.slice(0, hashIndex);
        anchorPart = target.slice(hashIndex + 1);
      }

      let resolvedRelative = relativePath;
      if (filePart.length > 0) {
        resolvedRelative = path.posix.normalize(
          path.posix.join(docDir, filePart),
        );
      }

      if (resolvedRelative.startsWith("spec/")) {
        errors.push(
          `${relativePath}:${lineNumber}: link points into retired spec/ (${target})`,
        );
        continue;
      }

      const resolvedAbsolute = path.join(rootDir, resolvedRelative);
      if (!fs.existsSync(resolvedAbsolute)) {
        errors.push(
          `${relativePath}:${lineNumber}: broken relative link (${target})`,
        );
        continue;
      }

      if (anchorPart.length > 0 && resolvedRelative.endsWith(".md")) {
        let anchors = anchorCache.get(resolvedRelative);
        if (!anchors) {
          const targetContent = fs.readFileSync(resolvedAbsolute, "utf8");
          anchors = collectMarkdownAnchors(targetContent);
          anchorCache.set(resolvedRelative, anchors);
        }

        const decodedAnchor = decodeURIComponent(anchorPart).toLowerCase();
        if (!anchors.has(decodedAnchor)) {
          errors.push(
            `${relativePath}:${lineNumber}: broken markdown anchor #${anchorPart} in ${resolvedRelative}`,
          );
        }
      }
    }

    if (requiresStrictSourcePathCheck(relativePath)) {
      for (const match of line.matchAll(BACKTICK_REPO_PATH_PATTERN)) {
        const repoPath = match[1];
        if (
          repoPath.includes("*") ||
          repoPath.includes("{") ||
          repoPath.includes("<") ||
          repoPath.includes("$")
        ) {
          continue;
        }

        const targetAbsolute = path.join(rootDir, repoPath);
        if (!fs.existsSync(targetAbsolute)) {
          errors.push(
            `${relativePath}:${lineNumber}: missing referenced source path \`${repoPath}\``,
          );
        }
      }
    }
  }

  return errors;
}

/**
 * 扫描单个文件的隐私路径、内部协作术语、私有仓名称与密钥模式。
 *
 * @param {string} relativePath 仓库相对路径
 * @param {string} content 文件全文
 * @returns {string[]} 检出的违规消息列表
 * @throws {Error} 本函数不主动抛出异常
 */
function validatePrivacyInFile(relativePath, content) {
  if (PRIVACY_SELF_ALLOWLIST.has(relativePath)) {
    return [];
  }

  const errors = [];
  const lines = content.split(/\r?\n/);
  const isFrozenHistoricalFixture = hasAnyPrefix(
    relativePath,
    FROZEN_HISTORICAL_FIXTURE_PREFIXES,
  );
  const isStrictCloudDoc =
    STRICT_CLOUD_NAME_DOCS.has(relativePath) ||
    hasAnyPrefix(relativePath, STRICT_CLOUD_NAME_DOCS_PREFIXES);
  const allowKnownSecretTest = KNOWN_SECURITY_TEST_SECRET_FILES.has(
    relativePath,
  );

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNumber = index + 1;

    if (!isFrozenHistoricalFixture) {
      for (const match of line.matchAll(USERS_PATH_PATTERN)) {
        const userName = match[1];
        if (!SYNTHETIC_USERS_NAMES.has(userName)) {
          errors.push(
            `${relativePath}:${lineNumber}: local /Users/${userName} path is forbidden`,
          );
        }
      }
    }

    if (OPENBOT_PATTERN.test(line)) {
      errors.push(
        `${relativePath}:${lineNumber}: internal OpenBot reference is forbidden`,
      );
    }

    if (INTERNAL_REPO_PATTERN.test(line)) {
      errors.push(
        `${relativePath}:${lineNumber}: private repository reference is forbidden`,
      );
    }

    if (isStrictCloudDoc && CLOUD_NAME_PATTERN.test(line)) {
      errors.push(
        `${relativePath}:${lineNumber}: private repository name is forbidden in public governance docs`,
      );
    }

    if (INTERNAL_BOT_TERM_PATTERN.test(line)) {
      errors.push(
        `${relativePath}:${lineNumber}: internal collaboration or proxy term is forbidden`,
      );
    }

    if (!allowKnownSecretTest) {
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.test(line)) {
          errors.push(
            `${relativePath}:${lineNumber}: potential secret pattern matched (${pattern.source})`,
          );
        }
      }
    }
  }

  return errors;
}

/**
 * 在指定仓库根目录执行完整的文档链接、源码路径与隐私防泄露检查。
 *
 * @param {string} rootDir 待检查仓库根目录
 * @param {string[]} excludedPrefixes 过渡期排除前缀列表
 * @returns {{ scannedFiles: number, checkedDocs: number, errors: string[] }} 扫描统计与违规明细
 * @throws {Error} 当目录或文件读取发生不可恢复 I/O 错误时抛出异常
 */
export function runDocsAndPrivacyGuard(
  rootDir = REPO_ROOT,
  excludedPrefixes = EXCLUDED_LEGACY_PREFIXES,
) {
  const files = collectRepositoryFiles(rootDir, excludedPrefixes);
  const anchorCache = new Map();
  const errors = [];
  let checkedDocs = 0;

  for (const relativePath of files) {
    const absolutePath = path.join(rootDir, relativePath);
    const content = fs.readFileSync(absolutePath, "utf8");

    if (isCheckedDocFile(relativePath)) {
      checkedDocs += 1;
      const docErrors = validateDocumentFile(
        rootDir,
        relativePath,
        content,
        anchorCache,
      );
      for (const error of docErrors) {
        errors.push(error);
      }
    }

    const privacyErrors = validatePrivacyInFile(relativePath, content);
    for (const error of privacyErrors) {
      errors.push(error);
    }
  }

  return {
    scannedFiles: files.length,
    checkedDocs,
    errors,
  };
}

/**
 * CLI 入口：执行检查并在存在违规时返回非零退出码。
 *
 * @returns {void}
 * @throws {Error} 当底层扫描抛出异常时向上传播
 */
function main() {
  const report = runDocsAndPrivacyGuard(REPO_ROOT, EXCLUDED_LEGACY_PREFIXES);

  if (report.errors.length > 0) {
    console.error(
      `Docs and privacy guard failed with ${report.errors.length} violation(s):`,
    );
    for (const violation of report.errors) {
      console.error(`  - ${violation}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `Docs and privacy guard passed (${report.checkedDocs} docs checked, ${report.scannedFiles} files scanned).`,
  );
}

const executedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (executedDirectly) {
  main();
}
