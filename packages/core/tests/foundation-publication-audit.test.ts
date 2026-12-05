import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishCanonicalEntries } from "../src/canonical-entry-publication";

const TEMP_ROOT_PREFIX = "prompthub-foundation-publication-";
const OPERATION_KEY = "audit";
const TARGET_FILE_NAMES = [
  "first",
  "second",
] as const;
const OLD_GENERATION_CONTENT = "old";
const NEW_GENERATION_CONTENT = "new";
const SECOND_PRIOR_MARKER = ".second.prior-";
const INJECTED_CLEANUP_ERROR = "injected cleanup I/O failure";
const COMMITTED_STATUS = "committed";
const EXPECTED_UNIQUE_GENERATIONS = 1;

const temporaryRoots: string[] = [];

/**
 * 创建隔离的临时数据根目录并登记自动清理。
 *
 * @returns 新建的临时目录绝对路径
 * @throws {Error} 当底层文件系统无法创建临时目录时抛出异常
 */
function createTemporaryRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_ROOT_PREFIX));
  temporaryRoots.push(root);
  return root;
}

afterEach(() => {
  vi.restoreAllMocks();

  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  }
});

describe("foundation publication audit (A01)", () => {
  it("A01: keeps all entries on the committed generation when post-commit cleanup fails", () => {
    const root = createTemporaryRoot();
    const targetPaths = TARGET_FILE_NAMES.map((name) => {
      return path.join(root, name);
    });

    for (const targetPath of targetPaths) {
      fs.writeFileSync(targetPath, OLD_GENERATION_CONTENT, "utf8");
    }

    const originalRemove = fs.rmSync.bind(fs);
    let failureInjected = false;

    // 仅在提交完成后的第二个 .prior 临时备份清理阶段注入 I/O 故障，
    // 验证发布器已跨过 committed 边界后不会误回滚出新旧混合代。
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      const targetText = String(target);
      if (!failureInjected && targetText.includes(SECOND_PRIOR_MARKER)) {
        failureInjected = true;
        throw new Error(INJECTED_CLEANUP_ERROR);
      }

      return originalRemove(target, options);
    });

    const outcome = publishCanonicalEntries({
      rootPath: root,
      operationKey: OPERATION_KEY,
      entries: targetPaths.map((targetPath) => {
        return {
          targetPath,
          prepare: (stagePath: string) => {
            fs.writeFileSync(stagePath, NEW_GENERATION_CONTENT, "utf8");
          },
        };
      }),
    });

    expect(failureInjected).toBe(true);
    expect(outcome.status).toBe(COMMITTED_STATUS);
    expect(outcome.cleanupPending).toBe(true);

    const observedValues = targetPaths.map((targetPath) => {
      return fs.readFileSync(targetPath, "utf8");
    });

    expect(new Set(observedValues).size).toBe(EXPECTED_UNIQUE_GENERATIONS);
    expect(observedValues).toEqual([
      NEW_GENERATION_CONTENT,
      NEW_GENERATION_CONTENT,
    ]);
  });
});
