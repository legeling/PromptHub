import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseArguments } from "../cli.mts";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
);
const verifyEntry = path.join(repoRoot, "scripts", "verify-release.mts");

function createTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-verify-cli-"));
  const git = (args: string[]): string =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  return { dir, git };
}

function invokeVerify(
  cwd: string,
  args: string[],
  envOverrides?: Record<string, string>,
) {
  let env: NodeJS.ProcessEnv = process.env;
  if (envOverrides !== undefined) {
    env = {
      ...process.env,
      ...envOverrides,
    };
  }
  return spawnSync(
    process.execPath,
    ["--experimental-strip-types", verifyEntry, ...args],
    {
      cwd,
      env,
      encoding: "utf8",
    },
  );
}

test("CLI preserves release defaults and legacy quick spelling", () => {
  assert.deepEqual(parseArguments([]), {
    profile: "release",
    surfaces: [],
    excludeLayers: [],
    concurrency: 2,
    format: "human",
    list: false,
    quiet: false,
    verbose: false,
  });
  assert.equal(parseArguments(["--quick"]).profile, "quick");
  assert.equal(parseArguments(["--profile=changed"]).profile, "changed");
});

test("CLI parses bounded selection, diff scope, and report options without shell input", () => {
  assert.deepEqual(
    parseArguments([
      "--profile",
      "quick",
      "--surface",
      "desktop",
      "--exclude-layer=e2e",
      "--concurrency",
      "3",
      "--format",
      "json",
      "--report",
      "tmp/report.json",
      "--list",
      "--quiet",
    ]),
    {
      profile: "quick",
      surfaces: ["desktop"],
      excludeLayers: ["e2e"],
      concurrency: 3,
      format: "json",
      reportPath: "tmp/report.json",
      list: true,
      quiet: true,
      verbose: false,
    },
  );

  assert.deepEqual(
    parseArguments([
      "--profile",
      "changed",
      "--base",
      "origin/main",
      "--head=HEAD",
      "--on-read-error",
      "expand",
    ]),
    {
      profile: "changed",
      surfaces: [],
      excludeLayers: [],
      concurrency: 2,
      format: "human",
      baseRef: "origin/main",
      headRef: "HEAD",
      onReadError: "expand",
      list: false,
      quiet: false,
      verbose: false,
    },
  );
});

test("CLI rejects unknown values, invalid ref scopes, and attempts to narrow release gates", () => {
  assert.throws(() => parseArguments(["--profile", "fast"]), /profile/i);
  assert.throws(() => parseArguments(["--surface", "future"]), /surface/i);
  assert.throws(() => parseArguments(["--concurrency", "0"]), /concurrency/i);
  assert.throws(() => parseArguments(["--wat"]), /argument/i);
  assert.throws(
    () => parseArguments(["--profile", "changed", "--head", "HEAD"]),
    /--head requires --base/,
  );
  assert.throws(
    () => parseArguments(["--profile", "release", "--base", "origin/main"]),
    /only supported with --profile changed/,
  );
  assert.throws(
    () => parseArguments(["--profile", "quick", "--on-read-error", "expand"]),
    /only supported with --profile changed/,
  );
  assert.throws(
    () =>
      parseArguments([
        "--profile",
        "changed",
        "--surface",
        "cli",
        "--base",
        "origin/main",
      ]),
    /cannot be combined with explicit --surface/,
  );
  assert.throws(
    () => parseArguments(["--profile", "changed", "--base=-evil"]),
    /cannot start with '-'/i,
  );
  assert.throws(
    () =>
      parseArguments(["--profile", "changed", "--on-read-error", "ignore"]),
    /Unsupported --on-read-error policy/,
  );
  assert.throws(
    () => parseArguments(["--profile", "release", "--profile", "changed"]),
    /Duplicate verification profile option/,
  );
  assert.throws(
    () => parseArguments(["--quick", "--profile", "changed"]),
    /Duplicate verification profile option/,
  );
  assert.throws(
    () =>
      parseArguments([
        "--profile",
        "changed",
        "--base",
        "HEAD~1",
        "--base",
        "HEAD",
      ]),
    /Duplicate verification option: --base/,
  );
});

test("changed profile distinguishes clean tree, explicit base..head, deletes, cross-module renames, untracked, unknown paths, and read failures", () => {
  const { dir, git } = createTempRepo();
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-verify-nongit-"));
  try {
    fs.mkdirSync(path.join(dir, "apps/desktop/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps/cli/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/delete-me.ts"),
      "export const a = 1;\n",
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/move-me.ts"),
      "export const moveMe = 'desktop-to-cli';\n",
    );
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    const baseSha = git(["rev-parse", "HEAD"]);

    // 1) Clean repo with no --base: confirmed no-changes (0 checks, NOT fallbackToAll)
    const cleanRes = invokeVerify(dir, [
      "--profile",
      "changed",
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(cleanRes.status, 0, cleanRes.stderr);
    const cleanJson = JSON.parse(cleanRes.stdout);
    assert.equal(cleanJson.fallbackToAll, false);
    assert.deepEqual(cleanJson.surfaces, []);
    assert.deepEqual(cleanJson.checks, []);
    assert.equal(cleanJson.scope.mode, "working-tree");
    assert.equal(cleanJson.scope.status, "no-changes");

    // 2) Committed delete + cross-module rename (desktop -> cli)
    fs.unlinkSync(path.join(dir, "apps/desktop/src/delete-me.ts"));
    fs.renameSync(
      path.join(dir, "apps/desktop/src/move-me.ts"),
      path.join(dir, "apps/cli/src/move-me.ts"),
    );
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "delete and cross-module rename"]);
    const candidateSha = git(["rev-parse", "HEAD"]);

    const rangeRes = invokeVerify(dir, [
      "--profile",
      "changed",
      "--base",
      baseSha,
      "--head",
      candidateSha,
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(rangeRes.status, 0, rangeRes.stderr);
    const rangeJson = JSON.parse(rangeRes.stdout);
    assert.equal(rangeJson.fallbackToAll, false);
    assert.equal(rangeJson.scope.mode, "ref-range");
    assert.equal(rangeJson.scope.status, "matched");
    assert.deepEqual(rangeJson.surfaces, ["cli", "desktop"]);
    assert.equal(
      rangeJson.scope.changedPaths.includes("apps/desktop/src/delete-me.ts"),
      true,
    );
    assert.equal(
      rangeJson.scope.changedPaths.includes("apps/desktop/src/move-me.ts"),
      true,
    );
    assert.equal(
      rangeJson.scope.changedPaths.includes("apps/cli/src/move-me.ts"),
      true,
    );

    // 3) True empty explicit ref range (--base candidate --head candidate)
    const emptyRangeRes = invokeVerify(dir, [
      "--profile",
      "changed",
      "--base",
      candidateSha,
      "--head",
      candidateSha,
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(emptyRangeRes.status, 0, emptyRangeRes.stderr);
    const emptyRangeJson = JSON.parse(emptyRangeRes.stdout);
    assert.equal(emptyRangeJson.fallbackToAll, false);
    assert.equal(emptyRangeJson.scope.status, "no-changes");
    assert.deepEqual(emptyRangeJson.surfaces, []);
    assert.deepEqual(emptyRangeJson.checks, []);

    // 4) Working tree with untracked Unicode file + --base without --head (base-to-working-tree)
    fs.mkdirSync(path.join(dir, "apps/mobile/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/mobile/src/新建 页面.ts"),
      "export const mobile = true;\n",
    );

    const wtRes = invokeVerify(dir, [
      "--profile",
      "changed",
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(wtRes.status, 0, wtRes.stderr);
    const wtJson = JSON.parse(wtRes.stdout);
    assert.equal(wtJson.scope.mode, "working-tree");
    assert.equal(wtJson.scope.status, "matched");
    assert.deepEqual(wtJson.surfaces, ["mobile"]);
    assert.deepEqual(wtJson.scope.changedPaths, [
      "apps/mobile/src/新建 页面.ts",
    ]);

    const baseToWtRes = invokeVerify(dir, [
      "--profile",
      "changed",
      "--base",
      baseSha,
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(baseToWtRes.status, 0, baseToWtRes.stderr);
    const baseToWtJson = JSON.parse(baseToWtRes.stdout);
    assert.equal(baseToWtJson.scope.mode, "base-to-working-tree");
    assert.equal(baseToWtJson.scope.status, "matched");
    assert.deepEqual(baseToWtJson.surfaces, ["cli", "desktop", "mobile"]);

    // 5) Explicit ref-range ignores unrelated uncommitted working tree edits
    const isolatedRangeRes = invokeVerify(dir, [
      "--profile",
      "changed",
      "--base",
      baseSha,
      "--head",
      candidateSha,
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(isolatedRangeRes.status, 0, isolatedRangeRes.stderr);
    const isolatedRangeJson = JSON.parse(isolatedRangeRes.stdout);
    assert.deepEqual(isolatedRangeJson.surfaces, ["cli", "desktop"]);

    // 6) Unknown untracked path conservatively expands to all product surfaces
    fs.mkdirSync(path.join(dir, "mystery-pkg"), { recursive: true });
    fs.writeFileSync(path.join(dir, "mystery-pkg/index.ts"), "export {};\n");
    const unknownRes = invokeVerify(dir, [
      "--profile",
      "changed",
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(unknownRes.status, 0, unknownRes.stderr);
    const unknownJson = JSON.parse(unknownRes.stdout);
    assert.equal(unknownJson.fallbackToAll, true);
    assert.equal(unknownJson.scope.status, "unknown-paths");
    assert.deepEqual(unknownJson.scope.unknownPaths, ["mystery-pkg/index.ts"]);

    // 7) Git read failure (bad base ref & non-git directory): blocks by default
    const badBaseFail = invokeVerify(dir, [
      "--profile",
      "changed",
      "--base",
      "nonexistent-base-ref",
      "--head",
      candidateSha,
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(badBaseFail.status, 1);
    assert.match(badBaseFail.stderr, /Failed to read git changed paths/i);

    const nonGitFail = invokeVerify(nonGitDir, [
      "--profile",
      "changed",
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(nonGitFail.status, 1);
    assert.match(nonGitFail.stderr, /Failed to read git changed paths/i);

    // 8) Explicit --on-read-error expand conservatively expands with status=read-error
    const nonGitExpand = invokeVerify(nonGitDir, [
      "--profile",
      "changed",
      "--on-read-error",
      "expand",
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(nonGitExpand.status, 0, nonGitExpand.stderr);
    const nonGitExpandJson = JSON.parse(nonGitExpand.stdout);
    assert.equal(nonGitExpandJson.fallbackToAll, true);
    assert.equal(nonGitExpandJson.scope.status, "read-error");
    assert.ok(nonGitExpandJson.scope.error.length > 0);
    assert.equal(nonGitExpandJson.surfaces.length, 8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test("changed profile scans repo-wide from subdirectories and fails closed on unreadable directories", () => {
  const { dir, git } = createTempRepo();
  const lockedDir = path.join(dir, "apps/cli/locked");
  try {
    fs.mkdirSync(path.join(dir, "apps/desktop/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps/cli/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/origin.ts"),
      "export const origin = 1;\n",
    );
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);

    // 1) Unstaged cross-module move + untracked non-ASCII file under apps/cli, invoked from apps/desktop
    fs.unlinkSync(path.join(dir, "apps/desktop/src/origin.ts"));
    fs.writeFileSync(
      path.join(dir, "apps/cli/src/中文 名称.ts"),
      "export const cli = true;\n",
    );

    const desktopSubdir = path.join(dir, "apps/desktop");
    const subWtRes = invokeVerify(desktopSubdir, [
      "--profile",
      "changed",
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(subWtRes.status, 0, subWtRes.stderr);
    const subWtJson = JSON.parse(subWtRes.stdout);
    assert.equal(subWtJson.scope.status, "matched");
    assert.deepEqual(subWtJson.surfaces, ["cli", "desktop"]);
    assert.equal(
      subWtJson.scope.changedPaths.includes("apps/desktop/src/origin.ts"),
      true,
    );
    assert.equal(
      subWtJson.scope.changedPaths.includes("apps/cli/src/中文 名称.ts"),
      true,
    );

    const subBaseRes = invokeVerify(desktopSubdir, [
      "--profile",
      "changed",
      "--base",
      "HEAD",
      "--list",
      "--format",
      "json",
    ]);
    assert.equal(subBaseRes.status, 0, subBaseRes.stderr);
    const subBaseJson = JSON.parse(subBaseRes.stdout);
    assert.equal(subBaseJson.scope.status, "matched");
    assert.deepEqual(subBaseJson.surfaces, ["cli", "desktop"]);

    // 2) Unreadable directory causes git ls-files exit 0 + Permission denied warning: must NOT report no-changes
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      fs.mkdirSync(lockedDir, { recursive: true });
      fs.chmodSync(lockedDir, 0o000);

      const blockedRes = invokeVerify(dir, [
        "--profile",
        "changed",
        "--list",
        "--format",
        "json",
      ]);
      assert.equal(blockedRes.status, 1);
      assert.match(blockedRes.stderr, /Incomplete git scan/i);

      const expandedRes = invokeVerify(dir, [
        "--profile",
        "changed",
        "--on-read-error",
        "expand",
        "--list",
        "--format",
        "json",
      ]);
      assert.equal(expandedRes.status, 0, expandedRes.stderr);
      const expandedJson = JSON.parse(expandedRes.stdout);
      assert.equal(expandedJson.scope.status, "read-error");
      assert.equal(expandedJson.fallbackToAll, true);
      assert.equal(expandedJson.surfaces.length, 8);
      assert.match(expandedJson.scope.error, /Incomplete git scan/i);
    }
  } finally {
    try {
      fs.chmodSync(lockedDir, 0o755);
    } catch {
      // Directory may not have been created on non-POSIX environments
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("changed profile matches identically under GIT_LITERAL_PATHSPECS=1 from repo root and subdirectories", () => {
  const { dir, git } = createTempRepo();
  try {
    fs.mkdirSync(path.join(dir, "apps/desktop/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps/cli/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/keep.ts"),
      "export const keep = 1;\n",
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/move-target.ts"),
      "export const moved = 'desktop-to-cli';\n",
    );
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    const baseSha = git(["rev-parse", "HEAD"]);

    fs.renameSync(
      path.join(dir, "apps/desktop/src/move-target.ts"),
      path.join(dir, "apps/cli/src/move-target.ts"),
    );
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "rename desktop to cli"]);
    const headSha = git(["rev-parse", "HEAD"]);

    // Add an untracked file in apps/cli and test from both repo root and apps/desktop subdirectory
    fs.writeFileSync(
      path.join(dir, "apps/cli/src/字面 路径.ts"),
      "export const literal = true;\n",
    );
    const desktopSubdir = path.join(dir, "apps/desktop");
    const literalEnv = { GIT_LITERAL_PATHSPECS: "1" };

    for (const runCwd of [dir, desktopSubdir]) {
      const rangeDefault = invokeVerify(runCwd, [
        "--profile",
        "changed",
        "--base",
        baseSha,
        "--head",
        headSha,
        "--list",
        "--format",
        "json",
      ]);
      const rangeLiteral = invokeVerify(
        runCwd,
        [
          "--profile",
          "changed",
          "--base",
          baseSha,
          "--head",
          headSha,
          "--list",
          "--format",
          "json",
        ],
        literalEnv,
      );
      assert.equal(rangeDefault.status, 0, rangeDefault.stderr);
      assert.equal(rangeLiteral.status, 0, rangeLiteral.stderr);
      const defaultJson = JSON.parse(rangeDefault.stdout);
      const literalJson = JSON.parse(rangeLiteral.stdout);
      assert.equal(literalJson.scope.status, "matched");
      assert.deepEqual(literalJson.surfaces, ["cli", "desktop"]);
      assert.deepEqual(
        literalJson.scope.changedPaths,
        defaultJson.scope.changedPaths,
      );
      assert.equal(literalJson.checks.length, defaultJson.checks.length);

      const wtLiteral = invokeVerify(
        runCwd,
        ["--profile", "changed", "--list", "--format", "json"],
        literalEnv,
      );
      assert.equal(wtLiteral.status, 0, wtLiteral.stderr);
      const wtJson = JSON.parse(wtLiteral.stdout);
      assert.equal(wtJson.scope.status, "matched");
      assert.deepEqual(wtJson.surfaces, ["cli"]);
      assert.deepEqual(wtJson.scope.changedPaths, [
        "apps/cli/src/字面 路径.ts",
      ]);

      const emptyLiteral = invokeVerify(
        runCwd,
        [
          "--profile",
          "changed",
          "--base",
          headSha,
          "--head",
          headSha,
          "--list",
          "--format",
          "json",
        ],
        literalEnv,
      );
      assert.equal(emptyLiteral.status, 0, emptyLiteral.stderr);
      const emptyJson = JSON.parse(emptyLiteral.stdout);
      assert.equal(emptyJson.scope.status, "no-changes");
      assert.deepEqual(emptyJson.surfaces, []);
      assert.deepEqual(emptyJson.checks, []);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
