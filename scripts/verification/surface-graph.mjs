import path from "node:path";

export const ALL_PRODUCT_SURFACES = Object.freeze([
  "shared",
  "database",
  "core",
  "cli",
  "desktop",
  "web-self-hosted",
  "web-cloudflare",
  "mobile",
]);

const ALL_SURFACES = new Set(ALL_PRODUCT_SURFACES);
const ROOT_WIDE_FILES = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "AGENTS.md",
]);

const RULES = [
  ["packages/shared/", ALL_PRODUCT_SURFACES],
  ["packages/db/", ["database", "core", "cli", "desktop", "web-self-hosted"]],
  ["packages/core/", ["core", "cli", "desktop", "web-self-hosted", "web-cloudflare"]],
  ["apps/cli/", ["cli"]],
  ["apps/desktop/", ["desktop"]],
  ["apps/web/", ["web-self-hosted"]],
  ["apps/web-cloudflare/", ["web-cloudflare"]],
  ["apps/mobile/", ["mobile"]],
];

function normalizedRepositoryPath(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    return null;
  }

  const posixValue = value.replaceAll("\\", "/");
  if (path.posix.isAbsolute(posixValue)) {
    return null;
  }

  const normalized = path.posix.normalize(posixValue);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return null;
  }

  return normalized.replace(/^\.\//, "");
}

const GOVERNANCE_ROOT_FILES = new Set([
  "CLAUDE.md",
  "CONTRIBUTING.md",
  "LESSONS.md",
  "release-channels.json",
  "scripts/check-docs-and-privacy.mjs",
  "scripts/check-docs-and-privacy.test.mjs",
  "scripts/check-public-links.mjs",
  "scripts/check-public-links.test.mjs",
  "scripts/detect-ci-surfaces.test.mjs",
]);

/**
 * 将单个仓库相对路径映射到受影响的验证面列表；无法识别或非安全路径返回 `null`。
 *
 * @param changedPath - 变更文件路径
 * @returns 命中的验证面数组；未知或非法路径返回 `null`
 * @throws {never} 本函数仅执行纯路径规范化与前缀匹配，不抛出异常
 */
function routePath(changedPath) {
  const normalized = normalizedRepositoryPath(changedPath);
  if (!normalized) {
    return null;
  }

  if (
    normalized.startsWith(".github/") ||
    normalized.startsWith("scripts/verification/") ||
    normalized === "scripts/verify-release.mts" ||
    normalized === "scripts/detect-ci-surfaces.mjs" ||
    ROOT_WIDE_FILES.has(normalized)
  ) {
    return ALL_PRODUCT_SURFACES;
  }

  if (
    normalized.startsWith("docs/") ||
    GOVERNANCE_ROOT_FILES.has(normalized) ||
    /^README(?:\.[^.]+)?\.md$/.test(normalized)
  ) {
    return ["governance"];
  }

  for (const [prefix, surfaces] of RULES) {
    if (normalized.startsWith(prefix)) {
      return surfaces;
    }
  }

  return null;
}

/**
 * 按受影响图谱计算变更路径对应的验证面，明确区分无变化、命中已知面、未知路径与非法输入。
 *
 * - 非数组输入（`invalid-input`）：保守扩大到全部产品面（`fallbackToAll: true`）；
 * - 确认空数组（`no-changes`）：返回空验证面集合（`fallbackToAll: false`），不再误触全量；
 * - 含任意未知或越界路径（`unknown-paths`）：保守扩大到全部产品面（`fallbackToAll: true`）；
 * - 全部命中已知路径（`matched`）：仅返回对应受影响面集合（`fallbackToAll: false`）。
 *
 * @param changedPaths - 已核实的变更文件路径数组
 * @returns 包含 `status`、`surfaces`、`fallbackToAll` 与 `unknownPaths` 的判定结果
 * @throws {never} 本函数仅执行纯集合映射，不抛出异常
 */
export function selectAffectedSurfaces(changedPaths) {
  const surfaces = new Set();
  const unknownPaths = [];

  if (!Array.isArray(changedPaths)) {
    return {
      status: "invalid-input",
      surfaces: new Set(ALL_SURFACES),
      fallbackToAll: true,
      unknownPaths: [],
    };
  }

  if (changedPaths.length === 0) {
    return {
      status: "no-changes",
      surfaces,
      fallbackToAll: false,
      unknownPaths: [],
    };
  }

  for (const changedPath of changedPaths) {
    const routed = routePath(changedPath);
    if (!routed) {
      unknownPaths.push(String(changedPath));
      continue;
    }
    for (const surface of routed) {
      surfaces.add(surface);
    }
  }

  if (unknownPaths.length > 0) {
    return {
      status: "unknown-paths",
      surfaces: new Set(ALL_SURFACES),
      fallbackToAll: true,
      unknownPaths,
    };
  }

  return {
    status: "matched",
    surfaces,
    fallbackToAll: false,
    unknownPaths,
  };
}
