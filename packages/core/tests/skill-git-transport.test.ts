import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { cloneSkillRepository } from "../src/skills/git-transport";

it("checks out a selected branch with real Git and reports a missing branch", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-git-transport-"));
  try {
    const source = path.join(root, "repository");
    await fs.mkdir(source);
    const git = (...args: string[]): void => {
      execFileSync("git", ["-C", source, ...args], {
        stdio: "pipe",
        windowsHide: true,
      });
    };
    git("init", "--initial-branch=main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "core.autocrlf", "false");
    git("config", "core.hooksPath", path.join(source, ".git", "empty-hooks"));
    await fs.writeFile(path.join(source, ".gitattributes"), "* -text\n");
    await fs.writeFile(path.join(source, "SKILL.md"), "# Main\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "fixture");
    git("checkout", "-b", "selected");
    await fs.writeFile(path.join(source, "SKILL.md"), "# Selected\n");
    git("-c", "commit.gpgsign=false", "commit", "-am", "selected");
    const destination = path.join(root, "checkout");
    const url = pathToFileURL(source).href;
    // Only the URL policy is replaced to permit this isolated local protocol fixture.
    const validateFixture = (candidate: string): void => {
      expect(candidate).toBe(url);
    };
    await cloneSkillRepository(
      url,
      destination,
      "selected",
      undefined,
      validateFixture,
    );
    expect(await fs.readFile(path.join(destination, "SKILL.md"), "utf8")).toBe(
      "# Selected\n",
    );
    await expect(
      cloneSkillRepository(
        url,
        path.join(root, "missing"),
        "absent",
        undefined,
        validateFixture,
      ),
    ).rejects.toThrow(/Git clone failed/);
    expect(await fs.readFile(path.join(destination, "SKILL.md"), "utf8")).toBe(
      "# Selected\n",
    );
    await expect(
      cloneSkillRepository(url, path.join(root, "rejected")),
    ).rejects.toThrow(/Only HTTPS/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);

it("checks out historical commit SHAs (full and short) with sparse directory fallback via standard Git", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "skill-git-commit-"));
  try {
    const source = path.join(root, "repository");
    await fs.mkdir(source);
    const git = (...args: string[]): string => {
      return execFileSync("git", ["-C", source, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      }).trim();
    };
    git("init", "--initial-branch=main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "core.autocrlf", "false");
    git("config", "core.hooksPath", path.join(source, ".git", "empty-hooks"));
    git("config", "uploadpack.allowReachableSHA1InWant", "false");
    git("config", "uploadpack.allowAnySHA1InWant", "false");

    await fs.writeFile(path.join(source, ".gitattributes"), "* -text\n");
    await fs.mkdir(path.join(source, "skills", "demo"), { recursive: true });
    await fs.writeFile(
      path.join(source, "skills", "demo", "SKILL.md"),
      "# Commit V1\n",
    );
    await fs.writeFile(path.join(source, "unrelated.txt"), "ignore me\n");
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "-m", "v1");
    const firstCommitSha = git("rev-parse", "HEAD");
    const shortFirstCommitSha = firstCommitSha.slice(0, 10);

    await fs.writeFile(
      path.join(source, "skills", "demo", "SKILL.md"),
      "# Commit V2\n",
    );
    git("-c", "commit.gpgsign=false", "commit", "-am", "v2");

    const url = pathToFileURL(source).href;
    const validateFixture = (candidate: string): void => {
      expect(candidate).toBe(url);
    };

    // 1) 40 位历史 commit SHA 整仓检出（非 HEAD，验证精确回到 v1）
    const fullCommitCheckout = path.join(root, "commit-full");
    await cloneSkillRepository(
      url,
      fullCommitCheckout,
      firstCommitSha,
      undefined,
      validateFixture,
    );
    expect(
      await fs.readFile(
        path.join(fullCommitCheckout, "skills", "demo", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# Commit V1\n");

    // 2) 历史 commit SHA + 子目录 sparse-checkout（远端禁止单 SHA 浅拉时自动回落 git fetch origin）
    const sparseCommitCheckout = path.join(root, "commit-sparse");
    await cloneSkillRepository(
      url,
      sparseCommitCheckout,
      shortFirstCommitSha,
      "skills/demo",
      validateFixture,
    );
    expect(
      await fs.readFile(
        path.join(sparseCommitCheckout, "skills", "demo", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# Commit V1\n");
    await expect(
      fs.stat(path.join(sparseCommitCheckout, "unrelated.txt")),
    ).rejects.toThrow(/ENOENT/);

    // 3) 不存在的 40 位 SHA 失败并清理半成品目录
    const missingCommitCheckout = path.join(root, "commit-missing");
    await expect(
      cloneSkillRepository(
        url,
        missingCommitCheckout,
        "0".repeat(40),
        undefined,
        validateFixture,
      ),
    ).rejects.toThrow(/Git checkout failed/);
    await expect(fs.stat(missingCommitCheckout)).rejects.toThrow(/ENOENT/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);
