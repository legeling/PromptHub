// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const BROWSER_SOURCE_DIRS = [
  "apps/desktop/src/renderer",
  "apps/web/src/client",
] as const;
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);
const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?tsx?$/;
const DIRECT_RANDOM_UUID_PATTERN = /\.randomUUID\s*\(/;

/**
 * 递归收集指定目录下所有非测试 TypeScript 源码文件。
 *
 * @param dirPath - 起始绝对目录路径
 * @returns 源码文件绝对路径列表
 * @throws {Error} 当目录无法读取时抛出文件系统异常
 */
function collectSourceFiles(dirPath: string): string[] {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const collected: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collected.push(...collectSourceFiles(fullPath));
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    const extension = path.extname(entry.name);
    if (!SOURCE_EXTENSIONS.has(extension) || TEST_FILE_PATTERN.test(entry.name)) {
      continue;
    }

    collected.push(fullPath);
  }

  return collected;
}

describe("browser non-secure context UUID guard (#107)", () => {
  it("forbids direct crypto.randomUUID calls in desktop renderer and web client sources", () => {
    const violations: string[] = [];

    for (const relativeDir of BROWSER_SOURCE_DIRS) {
      const absoluteDir = path.join(REPO_ROOT, relativeDir);
      const files = collectSourceFiles(absoluteDir);

      for (const filePath of files) {
        const content = fs.readFileSync(filePath, "utf8");
        const lines = content.split("\n");

        for (let index = 0; index < lines.length; index += 1) {
          if (DIRECT_RANDOM_UUID_PATTERN.test(lines[index])) {
            const relativeFile = path.relative(REPO_ROOT, filePath);
            violations.push(`${relativeFile}:${index + 1}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
