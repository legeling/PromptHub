import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  detectCiSurfaces,
  evaluateCiSurfaces,
  runDetectCiSurfacesCli,
} from "./detect-ci-surfaces.mjs";

const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const scriptPath = path.join(rootDir, "scripts", "detect-ci-surfaces.mjs");

function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-detect-ci-"));
  const git = (args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  return { dir, git };
}

test("maps direct app changes to their owning surface", () => {
  assert.deepEqual(detectCiSurfaces(["apps/cli/src/run.ts"]), {
    shared: false,
    desktop: false,
    cli: true,
    mobile: false,
  });
});

test("fans shared and core changes out to their consumers", () => {
  assert.deepEqual(detectCiSurfaces(["packages/shared/types/agent.ts"]), {
    shared: true,
    desktop: true,
    cli: true,
    mobile: true,
  });
  assert.deepEqual(detectCiSurfaces(["packages/core/src/database.ts"]), {
    shared: true,
    desktop: true,
    cli: true,
    mobile: false,
  });
});

test("fans root build changes out but leaves documentation to governance", () => {
  assert.deepEqual(detectCiSurfaces(["pnpm-lock.yaml"]), {
    shared: true,
    desktop: true,
    cli: true,
    mobile: true,
  });
  assert.deepEqual(detectCiSurfaces(["docs/README.md"]), {
    shared: false,
    desktop: false,
    cli: false,
    mobile: false,
  });
});

test("fails safe for unknown paths and uses the shared graph for web consumers", () => {
  assert.deepEqual(detectCiSurfaces(["future/product/file.ts"]), {
    shared: true,
    desktop: true,
    cli: true,
    mobile: true,
  });
  assert.deepEqual(detectCiSurfaces(["apps/web/src/index.ts"]), {
    shared: false,
    desktop: false,
    cli: false,
    mobile: false,
  });
});

test("quality workflow preserves unconditional governance and surface gates", () => {
  const workflow = fs.readFileSync(
    path.join(rootDir, ".github/workflows/quality.yml"),
    "utf8",
  );

  assert.match(workflow, /scripts\/detect-ci-surfaces\.mjs/);
  assert.doesNotMatch(workflow, /--diff-filter=ACMR/);
  assert.match(workflow, /set -euo pipefail/);
  assert.match(workflow, /--base "\$BASE_SHA"/);
  assert.match(workflow, /--head "\$GITHUB_SHA"/);
  assert.match(workflow, /governance:/);
  assert.match(workflow, /--profile quick --surface governance/);
  assert.match(workflow, /shared-verify:/);
  assert.match(workflow, /--surface shared --surface database --surface core/);
  assert.match(workflow, /cli-verify:/);
  assert.match(workflow, /--profile release --surface cli/);
  assert.match(workflow, /mobile-verify:/);
  assert.match(workflow, /--profile quick --surface mobile/);
  assert.match(workflow, /desktop-verify:/);
  assert.match(workflow, /--profile release --surface desktop/);
});

test("distinguishes confirmed empty diff from invalid input and read failures", async () => {
  const emptyEval = evaluateCiSurfaces([]);
  assert.equal(emptyEval.status, "no-changes");
  assert.equal(emptyEval.fallbackToAll, false);
  assert.deepEqual(emptyEval.surfaces, {
    shared: false,
    desktop: false,
    cli: false,
    mobile: false,
  });

  const invalidEval = evaluateCiSurfaces(null);
  assert.equal(invalidEval.status, "invalid-input");
  assert.equal(invalidEval.fallbackToAll, true);
  assert.deepEqual(invalidEval.surfaces, {
    shared: true,
    desktop: true,
    cli: true,
    mobile: true,
  });

  // Whitespace-only filename must conservatively expand to all surfaces (matching local graph)
  const whitespaceEval = evaluateCiSurfaces(["   "]);
  assert.equal(whitespaceEval.status, "unknown-paths");
  assert.equal(whitespaceEval.fallbackToAll, true);
  assert.deepEqual(whitespaceEval.unknownPaths, ["   "]);
  assert.deepEqual(whitespaceEval.surfaces, {
    shared: true,
    desktop: true,
    cli: true,
    mobile: true,
  });

  // Malformed --name-status-z input fails closed by default
  let stdout = "";
  let stderr = "";
  const badCode = await runDetectCiSurfacesCli(["--stdin", "--name-status-z"], {
    stdinBuffer: Buffer.from("R100\0apps/desktop/src/a.ts\0", "utf8"),
    stdinIsTty: false,
    writeStdout: (chunk) => {
      stdout += chunk;
    },
    writeStderr: (chunk) => {
      stderr += chunk;
    },
  });
  assert.equal(badCode, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /failed to read changed paths/i);

  // Explicit --on-read-error expand conservatively expands on malformed input
  let expandStdout = "";
  let expandStderr = "";
  const expandCode = await runDetectCiSurfacesCli(
    ["--stdin", "--name-status-z", "--on-read-error", "expand"],
    {
      stdinBuffer: Buffer.from("R100\0apps/desktop/src/a.ts\0", "utf8"),
      stdinIsTty: false,
      writeStdout: (chunk) => {
        expandStdout += chunk;
      },
      writeStderr: (chunk) => {
        expandStderr += chunk;
      },
    },
  );
  assert.equal(expandCode, 0);
  assert.equal(
    expandStdout,
    "shared=true\ndesktop=true\ncli=true\nmobile=true\n",
  );
  assert.match(expandStderr, /conservatively expanding/i);
});

test("CLI --base/--head captures deletions, cross-module renames, true empty diffs, working-tree untracked files, and blocks on git read failures", () => {
  const { dir, git } = createTempGitRepo();
  try {
    fs.mkdirSync(path.join(dir, "apps/desktop/src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "apps/cli/src"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/only-deleted.ts"),
      "export const deleted = true;\n",
    );
    fs.writeFileSync(
      path.join(dir, "apps/desktop/src/moved.ts"),
      "export const moved = 'from-desktop-to-cli';\n",
    );
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    const baseSha = git(["rev-parse", "HEAD"]);

    // 1) Delete-only commit on desktop must enable desktop=true
    fs.unlinkSync(path.join(dir, "apps/desktop/src/only-deleted.ts"));
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "delete desktop file"]);
    const deleteSha = git(["rev-parse", "HEAD"]);

    const delRes = spawnSync(
      process.execPath,
      [scriptPath, "--base", baseSha, "--head", deleteSha],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(delRes.status, 0, delRes.stderr);
    assert.equal(
      delRes.stdout,
      "shared=false\ndesktop=true\ncli=false\nmobile=false\n",
    );

    // 2) Cross-module rename (desktop -> cli) must enable BOTH desktop=true and cli=true
    fs.renameSync(
      path.join(dir, "apps/desktop/src/moved.ts"),
      path.join(dir, "apps/cli/src/moved.ts"),
    );
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "rename desktop file to cli"]);
    const renameSha = git(["rev-parse", "HEAD"]);

    const renameRes = spawnSync(
      process.execPath,
      [scriptPath, "--base", deleteSha, "--head", renameSha, "--format", "json"],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(renameRes.status, 0, renameRes.stderr);
    const renameJson = JSON.parse(renameRes.stdout);
    assert.equal(renameJson.status, "matched");
    assert.equal(renameJson.fallbackToAll, false);
    assert.deepEqual(renameJson.surfaces, {
      shared: false,
      desktop: true,
      cli: true,
      mobile: false,
    });
    assert.equal(
      renameJson.changedPaths.includes("apps/desktop/src/moved.ts"),
      true,
    );
    assert.equal(
      renameJson.changedPaths.includes("apps/cli/src/moved.ts"),
      true,
    );

    // 3) Confirmed empty range produces all false (status=no-changes)
    const emptyRes = spawnSync(
      process.execPath,
      [scriptPath, "--base", renameSha, "--head", renameSha, "--format", "json"],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(emptyRes.status, 0, emptyRes.stderr);
    const emptyJson = JSON.parse(emptyRes.stdout);
    assert.equal(emptyJson.status, "no-changes");
    assert.deepEqual(emptyJson.surfaces, {
      shared: false,
      desktop: false,
      cli: false,
      mobile: false,
    });

    // 4) Working-tree mode includes untracked files
    fs.mkdirSync(path.join(dir, "apps/mobile/src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "apps/mobile/src/new.ts"), "export {};\n");
    const wtRes = spawnSync(
      process.execPath,
      [scriptPath, "--working-tree"],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(wtRes.status, 0, wtRes.stderr);
    assert.equal(
      wtRes.stdout,
      "shared=false\ndesktop=false\ncli=false\nmobile=true\n",
    );

    // 5) Bad base SHA blocks by default (exit 1, empty stdout) and expands only with --on-read-error expand
    const failRes = spawnSync(
      process.execPath,
      [scriptPath, "--base", "deadbeefdeadbeef", "--head", renameSha],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(failRes.status, 1);
    assert.equal(failRes.stdout, "");
    assert.match(failRes.stderr, /failed to read changed paths/i);

    const expandRes = spawnSync(
      process.execPath,
      [
        scriptPath,
        "--base",
        "deadbeefdeadbeef",
        "--head",
        renameSha,
        "--on-read-error",
        "expand",
      ],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(expandRes.status, 0);
    assert.equal(
      expandRes.stdout,
      "shared=true\ndesktop=true\ncli=true\nmobile=true\n",
    );
    assert.match(expandRes.stderr, /conservatively expanding/i);

    // 6) Subdirectory working-tree scan finds sibling untracked files under apps/mobile
    const subWtRes = spawnSync(
      process.execPath,
      [scriptPath, "--working-tree"],
      { cwd: path.join(dir, "apps/desktop"), encoding: "utf8" },
    );
    assert.equal(subWtRes.status, 0, subWtRes.stderr);
    assert.equal(
      subWtRes.stdout,
      "shared=false\ndesktop=false\ncli=false\nmobile=true\n",
    );

    // 6b) GIT_LITERAL_PATHSPECS=1 produces identical results from both repo root and subdirectories
    const literalEnv = {
      ...process.env,
      GIT_LITERAL_PATHSPECS: "1",
    };
    for (const runCwd of [dir, path.join(dir, "apps/desktop")]) {
      const litRenameRes = spawnSync(
        process.execPath,
        [scriptPath, "--base", deleteSha, "--head", renameSha, "--format", "json"],
        { cwd: runCwd, env: literalEnv, encoding: "utf8" },
      );
      assert.equal(litRenameRes.status, 0, litRenameRes.stderr);
      const litRenameJson = JSON.parse(litRenameRes.stdout);
      assert.equal(litRenameJson.status, "matched");
      assert.deepEqual(litRenameJson.surfaces, {
        shared: false,
        desktop: true,
        cli: true,
        mobile: false,
      });

      const litWtRes = spawnSync(
        process.execPath,
        [scriptPath, "--working-tree"],
        { cwd: runCwd, env: literalEnv, encoding: "utf8" },
      );
      assert.equal(litWtRes.status, 0, litWtRes.stderr);
      assert.equal(
        litWtRes.stdout,
        "shared=false\ndesktop=false\ncli=false\nmobile=true\n",
      );

      const litFailRes = spawnSync(
        process.execPath,
        [scriptPath, "--base", "deadbeefdeadbeef", "--head", renameSha],
        { cwd: runCwd, env: literalEnv, encoding: "utf8" },
      );
      assert.equal(litFailRes.status, 1);
      assert.equal(litFailRes.stdout, "");
      assert.match(litFailRes.stderr, /failed to read changed paths/i);
    }

    // 7) Invoking script through a symlinked directory path still runs CLI entrypoint and fails closed on bad base
    const symlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-detect-link-"));
    try {
      const linkPath = path.join(symlinkDir, "detect-link.mjs");
      fs.symlinkSync(scriptPath, linkPath);
      const viaSymlink = spawnSync(
        process.execPath,
        [linkPath, "--base", "deadbeefdeadbeef", "--head", renameSha],
        { cwd: dir, encoding: "utf8" },
      );
      assert.equal(viaSymlink.status, 1);
      assert.equal(viaSymlink.stdout, "");
      assert.match(viaSymlink.stderr, /failed to read changed paths/i);
    } finally {
      fs.rmSync(symlinkDir, { recursive: true, force: true });
    }

    // 8) Unreadable directory blocks working-tree scan by default and expands with --on-read-error expand
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const lockedDir = path.join(dir, "apps/cli/unreadable");
      fs.mkdirSync(lockedDir, { recursive: true });
      fs.chmodSync(lockedDir, 0o000);
      try {
        const permFail = spawnSync(
          process.execPath,
          [scriptPath, "--working-tree"],
          { cwd: dir, encoding: "utf8" },
        );
        assert.equal(permFail.status, 1);
        assert.equal(permFail.stdout, "");
        assert.match(permFail.stderr, /Incomplete git scan/i);

        const permExpand = spawnSync(
          process.execPath,
          [scriptPath, "--working-tree", "--on-read-error", "expand"],
          { cwd: dir, encoding: "utf8" },
        );
        assert.equal(permExpand.status, 0);
        assert.equal(
          permExpand.stdout,
          "shared=true\ndesktop=true\ncli=true\nmobile=true\n",
        );
        assert.match(permExpand.stderr, /conservatively expanding/i);
      } finally {
        fs.chmodSync(lockedDir, 0o755);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Cloudflare Worker workflow has an independent bounded gate", () => {
  const workflow = fs.readFileSync(
    path.join(rootDir, ".github/workflows/web-cloudflare.yml"),
    "utf8",
  );

  assert.match(workflow, /apps\/web-cloudflare\/\*\*/);
  assert.doesNotMatch(workflow, /docker/);
  assert.match(
    workflow,
    /--profile quick --surface web-cloudflare --exclude-layer governance/,
  );
});

test("quality gates provision the same history and credentials as release checks", () => {
  const workflow = fs.readFileSync(
    path.join(rootDir, ".github/workflows/quality.yml"),
    "utf8",
  );
  const shared = workflow
    .split("  shared-verify:")[1]
    .split("  cli-verify:")[0];
  const desktop = workflow.split("  desktop-verify:")[1];
  assert.match(shared, /fetch-depth: 0/);
  assert.match(shared, /dbus-run-session --/);
  assert.match(shared, /gnome-keyring-daemon --unlock --components=secrets/);
  assert.match(desktop, /fetch-depth: 0/);
  assert.match(
    desktop,
    /apt-get install --no-install-recommends -y gnome-keyring/,
  );
  assert.match(desktop, /dbus-run-session --/);
  assert.match(desktop, /gnome-keyring-daemon --unlock --components=secrets/);
});

test("draft version tags cannot publish the self-hosted image", () => {
  const workflow = fs.readFileSync(
    path.join(rootDir, ".github/workflows/web-self-hosted.yml"),
    "utf8",
  );
  assert.doesNotMatch(workflow, /^  push:/m);
  assert.match(workflow, /^  release:\r?\n    types: \[published\]/m);
  assert.match(workflow, /^  pull_request:/m);
  assert.match(workflow, /^  workflow_dispatch:/m);
});

test("release verification provisions historical sources and Linux credential storage", () => {
  const workflow = fs.readFileSync(
    path.join(rootDir, ".github/workflows/release.yml"),
    "utf8",
  );
  const verification = workflow.split("  build:")[0];
  assert.match(verification, /fetch-depth: 0/);
  assert.match(
    verification,
    /apt-get install --no-install-recommends -y gnome-keyring/,
  );
  assert.match(verification, /dbus-run-session --/);
  assert.match(
    verification,
    /gnome-keyring-daemon --unlock --components=secrets/,
  );
  assert.match(verification, /xvfb-run -a node scripts\/verification\/ci\.mts group/);
  assert.match(verification, /PROMPTHUB_E2E_HEADED: "1"/);
  assert.doesNotMatch(
    verification,
    /PROMPTHUB_CLI_TEST_MAX_MS|--exclude-layer/,
  );
});
