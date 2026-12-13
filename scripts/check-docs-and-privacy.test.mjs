import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runDocsAndPrivacyGuard } from "./check-docs-and-privacy.mjs";

const TEMP_DIR_PREFIX = "prompthub-docs-guard-test-";
const NO_EXCLUSIONS = [];
const LEGACY_EXCLUSIONS = [
  "spec/",
];

/**
 * 创建隔离的临时测试仓库并写入指定文件集。
 *
 * @param {Record<string, string>} files 相对路径到文件内容的映射
 * @returns {string} 临时仓库根目录路径
 * @throws {Error} 当临时目录或文件写入失败时抛出异常
 */
function createTempRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_DIR_PREFIX));

  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(fullPath), {
      recursive: true,
    });
    fs.writeFileSync(fullPath, content, "utf8");
  }

  return root;
}

/**
 * 清理临时测试仓库目录。
 *
 * @param {string} rootDir 待删除目录路径
 * @returns {void}
 * @throws {Error} 本函数在 force 模式下不主动抛出异常
 */
function cleanupTempRepo(rootDir) {
  fs.rmSync(rootDir, {
    recursive: true,
    force: true,
  });
}

test("passes a compliant repository with valid links, anchors, source paths, and synthetic fixtures", () => {
  const root = createTempRepo({
    "AGENTS.md": "# Guide\n\nSee [Index](docs/subsystems/README.md#overview) and `packages/core/src/index.ts`.\n",
    "docs/subsystems/README.md":
      "# Overview\n\nHistory command:\n```bash\ngit show <pre-retire-sha>:spec/<relative-path>\n```\n",
    "packages/core/src/index.ts": "export const ok = true;\n",
    "apps/desktop/tests/sample.test.ts":
      'const fakeHome = "/Users/test/.codex";\nexport { fakeHome };\n',
  });

  try {
    const report = runDocsAndPrivacyGuard(root, NO_EXCLUSIONS);
    assert.deepEqual(report.errors, []);
    assert.equal(report.checkedDocs, 2);
  } finally {
    cleanupTempRepo(root);
  }
});

test("rejects broken relative links, broken anchors, missing source paths, and spec/ links", () => {
  const root = createTempRepo({
    "docs/subsystems/sample.md": [
      "# Sample",
      "",
      "- Broken file: [missing](missing.md)",
      "- Broken anchor: [bad anchor](sample.md#non-existent-anchor)",
      "- Missing source: `packages/core/src/does-not-exist.ts`",
      "- Legacy link: [old spec](../../spec/README.md)",
      "",
    ].join("\n"),
  });

  try {
    const report = runDocsAndPrivacyGuard(root, NO_EXCLUSIONS);
    assert.equal(report.errors.length >= 4, true);
    assert.ok(
      report.errors.some((item) => {
        return item.includes("broken relative link");
      }),
    );
    assert.ok(
      report.errors.some((item) => {
        return item.includes("broken markdown anchor");
      }),
    );
    assert.ok(
      report.errors.some((item) => {
        return item.includes("missing referenced source path");
      }),
    );
    assert.ok(
      report.errors.some((item) => {
        return item.includes("legacy spec/ reference");
      }),
    );
  } finally {
    cleanupTempRepo(root);
  }
});

test("rejects local user paths, internal terms, private repo names, and secret patterns", () => {
  const sampleSecret = ["sk", "-", "1234567890abcdef1234567890"].join("");
  const sampleLocalPath = ["/Users", "realdev", "Projects"].join("/");
  const sampleInternalTool = ["Open", "Bot"].join("");
  const samplePrivateRepo = ["prompthub", "internal"].join("-");
  const sampleBotRole = ["项目", "经理"].join("");

  const root = createTempRepo({
    "README.md": [
      "# Demo",
      `Local path: ${sampleLocalPath}`,
      `Tool: ${sampleInternalTool}`,
      `Repo: ${samplePrivateRepo}`,
      `Role: ${sampleBotRole}`,
      `Key: ${sampleSecret}`,
      "",
    ].join("\n"),
  });

  const expectedUsersPrefix = ["/Users", "realdev"].join("/");

  try {
    const report = runDocsAndPrivacyGuard(root, NO_EXCLUSIONS);
    assert.equal(report.errors.length >= 5, true);
    assert.ok(
      report.errors.some((item) => {
        return item.includes(`local ${expectedUsersPrefix} path is forbidden`);
      }),
    );
    assert.ok(
      report.errors.some((item) => {
        return item.includes(
          `internal ${sampleInternalTool} reference is forbidden`,
        );
      }),
    );
    assert.ok(
      report.errors.some((item) => {
        return item.includes("private repository reference is forbidden");
      }),
    );
    assert.ok(
      report.errors.some((item) => {
        return item.includes("internal collaboration or proxy term is forbidden");
      }),
    );
    assert.ok(
      report.errors.some((item) => {
        return item.includes("potential secret pattern matched");
      }),
    );
  } finally {
    cleanupTempRepo(root);
  }
});

test("scans the full tree by default with no legacy spec exclusion", () => {
  const sampleLocalPath = ["/Users", "realdev", "old"].join("/");
  const root = createTempRepo({
    "README.md": "# Clean\n",
    "spec/legacy-note.md": `Legacy path: ${sampleLocalPath}\n`,
  });

  try {
    const defaultReport = runDocsAndPrivacyGuard(root);
    assert.equal(defaultReport.errors.length, 1);

    const customExcludedReport = runDocsAndPrivacyGuard(root, LEGACY_EXCLUSIONS);
    assert.deepEqual(customExcludedReport.errors, []);
  } finally {
    cleanupTempRepo(root);
  }
});

test("enforces line-level secret allowlists on workflows, scans guard files themselves, and scans SVG files", () => {
  const allowedReleaseCheck = [
    "if (!keyContent.includes(\"",
    "-----BEGIN ",
    "PRIVATE KEY-----\")) { process.exit(1); }",
  ].join("");
  const allowedDispatchTarget = [
    "legeling/",
    ["prompthub", "internal"].join("-"),
  ].join("");
  const allowedDispatchLine = `          DISPATCH_REPO="\${INTERNAL_WEBSITE_DISPATCH_REPO:-${allowedDispatchTarget}}"`;
  const leakedWorkflowToken = ["ghp", "_", "RealWorkflowLeak12345678"].join("");
  const leakedGuardPath = ["/Users", "realdev", "guard-leak"].join("/");
  const leakedSvgPath = ["/Users", "realdev", "svg-leak"].join("/");

  const cleanRoot = createTempRepo({
    ".github/workflows/release.yml": `${allowedReleaseCheck}\n${allowedDispatchLine}\n`,
    "apps/desktop/src/renderer/assets/icon.svg":
      '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h10v10H0z"/></svg>\n',
  });

  try {
    const cleanReport = runDocsAndPrivacyGuard(cleanRoot, NO_EXCLUSIONS);
    assert.deepEqual(cleanReport.errors, []);
  } finally {
    cleanupTempRepo(cleanRoot);
  }

  const leakyRoot = createTempRepo({
    ".github/workflows/release.yml": `${allowedReleaseCheck}\nTOKEN=${leakedWorkflowToken}\n# leaked ${allowedDispatchTarget}\n`,
    "scripts/check-docs-and-privacy.mjs": `const accidental = "${leakedGuardPath}";\n`,
    "apps/desktop/src/renderer/assets/icon.svg": `<svg><!-- ${leakedSvgPath} --></svg>\n`,
  });

  try {
    const leakyReport = runDocsAndPrivacyGuard(leakyRoot, NO_EXCLUSIONS);
    assert.equal(leakyReport.errors.length, 4);
    assert.ok(
      leakyReport.errors.some((item) => {
        return item.startsWith(".github/workflows/release.yml:2:");
      }),
    );
    assert.ok(
      leakyReport.errors.some((item) => {
        return item.startsWith(".github/workflows/release.yml:3:");
      }),
    );
    assert.ok(
      leakyReport.errors.some((item) => {
        return item.startsWith("scripts/check-docs-and-privacy.mjs:1:");
      }),
    );
    assert.ok(
      leakyReport.errors.some((item) => {
        return item.startsWith("apps/desktop/src/renderer/assets/icon.svg:1:");
      }),
    );
  } finally {
    cleanupTempRepo(leakyRoot);
  }
});
