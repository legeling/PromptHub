import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  acquireCanonicalPublicationLock,
  canonicalPublicationLockPath,
  publishCanonicalEntries,
  recoverCanonicalEntryPublication,
} from "../src/canonical-entry-publication";

const PUBLICATION_MODULE_URL = pathToFileURL(
  path.resolve("src/canonical-entry-publication.ts"),
).href;
const CHILD_TIMEOUT_MS = 15_000;

let tempRoots: string[] = [];
let activeChildren: ChildProcess[] = [];

beforeEach(() => {
  tempRoots = [];
  activeChildren = [];
});

afterEach(() => {
  for (const child of activeChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createRoot(): string {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "prompthub-pub-multiprocess-"),
  );
  tempRoots.push(root);
  return root;
}

function journalsDir(root: string): string {
  return path.join(root, "data", "operations", "journals");
}

function spawnNodeModule(script: string): ChildProcess {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  activeChildren.push(child);
  return child;
}

function runNodeModuleSync(script: string): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script],
    {
      timeout: CHILD_TIMEOUT_MS,
      encoding: "utf8",
    },
  );
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

async function waitForFile(
  filePath: string,
  child?: ChildProcess,
  timeoutMs = CHILD_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let stderr = "";
  const onStderr = (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  };
  child?.stderr?.on("data", onStderr);
  try {
    while (Date.now() < deadline) {
      if (fs.existsSync(filePath)) return;
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        throw new Error(
          `Child exited before creating ${filePath} (code=${child.exitCode}, signal=${child.signalCode}): ${stderr}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`Timed out waiting for ${filePath}: ${stderr}`);
  } finally {
    child?.stderr?.off("data", onStderr);
  }
}

async function waitForChildExit(
  child: ChildProcess,
  timeoutMs = CHILD_TIMEOUT_MS,
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  if (child.exitCode !== null || child.signalCode !== null) {
    return {
      code: child.exitCode,
      signal: child.signalCode,
      stdout,
      stderr,
    };
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Timed out waiting for child exit: ${stderr}`));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function buildWaitHelperSnippet(): string {
  return `
    const shared = new Int32Array(new SharedArrayBuffer(4));
    function waitForFlag(flagPath, timeoutMs = 15000) {
      const deadline = Date.now() + timeoutMs;
      while (!fs.existsSync(flagPath)) {
        if (Date.now() > deadline) throw new Error("Timed out waiting for " + flagPath);
        Atomics.wait(shared, 0, 0, 10);
      }
    }
  `;
}

describe("canonical entry publication multiprocess lock and recovery", () => {
  it("enforces cross-process mutual exclusion while holding lock and allows subsequent publish after release", async () => {
    const root = createRoot();
    const first = path.join(root, "first.txt");
    const second = path.join(root, "second.txt");
    const readyFlag = path.join(root, ".ready-a");
    const releaseFlag = path.join(root, ".release-a");
    fs.writeFileSync(first, "v0-first");
    fs.writeFileSync(second, "v0-second");

    const scriptA = `
      import fs from "node:fs";
      import { publishCanonicalEntries } from ${JSON.stringify(PUBLICATION_MODULE_URL)};
      ${buildWaitHelperSnippet()}
      publishCanonicalEntries({
        rootPath: ${JSON.stringify(root)},
        operationKey: "shared-op",
        entries: [
          { targetPath: ${JSON.stringify(first)}, prepare(p) { fs.writeFileSync(p, "v1-first"); } },
          { targetPath: ${JSON.stringify(second)}, prepare(p) { fs.writeFileSync(p, "v1-second"); } },
        ],
        beforePublish() {
          fs.writeFileSync(${JSON.stringify(readyFlag)}, String(process.pid));
          waitForFlag(${JSON.stringify(releaseFlag)});
        },
      });
    `;

    const childA = spawnNodeModule(scriptA);
    const childAExitPromise = waitForChildExit(childA);
    await waitForFile(readyFlag, childA);

    const lockFile = canonicalPublicationLockPath(root, "shared-op");
    expect(fs.existsSync(lockFile)).toBe(true);
    const lockPayload = JSON.parse(fs.readFileSync(lockFile, "utf8")) as {
      kind: string;
      version: number;
      operationKey: string;
      rootPath: string;
      pid: number;
      leaseId: string;
      hostname: string;
      acquiredAt: string;
    };
    expect(lockPayload).toMatchObject({
      kind: "prompthub-canonical-entry-publication-lock",
      version: 1,
      operationKey: "shared-op",
      rootPath: path.resolve(root),
      pid: childA.pid,
      hostname: os.hostname(),
    });
    expect(lockPayload.leaseId).toMatch(/^[a-f0-9-]{36}$/u);

    // Concurrent publish from another process must fail closed without touching lock, journal, or targets.
    const publishB = runNodeModuleSync(`
      import fs from "node:fs";
      import { publishCanonicalEntries } from ${JSON.stringify(PUBLICATION_MODULE_URL)};
      publishCanonicalEntries({
        rootPath: ${JSON.stringify(root)},
        operationKey: "shared-op",
        entries: [
          { targetPath: ${JSON.stringify(first)}, prepare(p) { fs.writeFileSync(p, "conflict"); } },
        ],
      });
    `);
    expect(publishB.status).not.toBe(0);
    expect(publishB.stderr).toMatch(/live owner/i);

    // Concurrent recovery from another process must also fail closed.
    const recoverB = runNodeModuleSync(`
      import { recoverCanonicalEntryPublication } from ${JSON.stringify(PUBLICATION_MODULE_URL)};
      recoverCanonicalEntryPublication(${JSON.stringify(root)}, "shared-op");
    `);
    expect(recoverB.status).not.toBe(0);
    expect(recoverB.stderr).toMatch(/live owner/i);

    expect(fs.readFileSync(first, "utf8")).toBe("v0-first");
    expect(fs.readFileSync(second, "utf8")).toBe("v0-second");
    expect(fs.existsSync(lockFile)).toBe(true);

    // Release A and verify clean completion.
    fs.writeFileSync(releaseFlag, "go");
    const exitA = await childAExitPromise;
    expect(exitA.code, exitA.stderr).toBe(0);
    expect(fs.readFileSync(first, "utf8")).toBe("v1-first");
    expect(fs.readFileSync(second, "utf8")).toBe("v1-second");
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(fs.readdirSync(journalsDir(root))).toEqual([]);

    // Now B can publish cleanly.
    const publishB2 = runNodeModuleSync(`
      import fs from "node:fs";
      import { publishCanonicalEntries } from ${JSON.stringify(PUBLICATION_MODULE_URL)};
      publishCanonicalEntries({
        rootPath: ${JSON.stringify(root)},
        operationKey: "shared-op",
        entries: [
          { targetPath: ${JSON.stringify(first)}, prepare(p) { fs.writeFileSync(p, "v2-first"); } },
          { targetPath: ${JSON.stringify(second)}, prepare(p) { fs.writeFileSync(p, "v2-second"); } },
        ],
      });
    `);
    expect(publishB2.status, publishB2.stderr).toBe(0);
    expect(fs.readFileSync(first, "utf8")).toBe("v2-first");
    expect(fs.readFileSync(second, "utf8")).toBe("v2-second");
    expect(fs.readdirSync(journalsDir(root))).toEqual([]);
  });

  it("reclaims stale lock and recovers byte-for-byte after hard SIGKILL in preparing, prepared, and committed cleanup windows", async () => {
    const oldFirstBytes = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x41, 0x42]);
    const oldSecondBytes = Buffer.from("old-second-\u0000-utf8-中文", "utf8");
    const newFirstBytes = Buffer.from([0x10, 0x20, 0x30, 0x40, 0x50, 0x60]);
    const newSecondBytes = Buffer.from("new-second-\u0000-utf8-新版", "utf8");

    const runCrashCase = async (
      stage: "preparing" | "prepared" | "committed",
    ): Promise<void> => {
      const root = createRoot();
      const first = path.join(root, "first.bin");
      const second = path.join(root, "second.bin");
      const readyFlag = path.join(root, `.ready-${stage}`);
      const holdFlag = path.join(root, `.never-created-${stage}`);
      fs.writeFileSync(first, oldFirstBytes);
      fs.writeFileSync(second, oldSecondBytes);

      const operationKey = `crash-${stage}`;
      const hookCode =
        stage === "preparing"
          ? `
            beforePublish() {
              fs.writeFileSync(${JSON.stringify(readyFlag)}, "ready");
              waitForFlag(${JSON.stringify(holdFlag)});
            },
          `
          : stage === "prepared"
            ? `
            injectFailure(targetPath) {
              if (targetPath === ${JSON.stringify(second)}) {
                fs.writeFileSync(${JSON.stringify(readyFlag)}, "ready");
                waitForFlag(${JSON.stringify(holdFlag)});
              }
            },
          `
            : `
            afterCommit() {
              fs.writeFileSync(${JSON.stringify(readyFlag)}, "ready");
              waitForFlag(${JSON.stringify(holdFlag)});
            },
          `;

      const crashChild = spawnNodeModule(`
        import fs from "node:fs";
        import { publishCanonicalEntries } from ${JSON.stringify(PUBLICATION_MODULE_URL)};
        ${buildWaitHelperSnippet()}
        publishCanonicalEntries({
          rootPath: ${JSON.stringify(root)},
          operationKey: ${JSON.stringify(operationKey)},
          entries: [
            {
              targetPath: ${JSON.stringify(first)},
              prepare(p) { fs.writeFileSync(p, Buffer.from(${JSON.stringify(newFirstBytes.toString("base64"))}, "base64")); },
            },
            {
              targetPath: ${JSON.stringify(second)},
              prepare(p) { fs.writeFileSync(p, Buffer.from(${JSON.stringify(newSecondBytes.toString("base64"))}, "base64")); },
            },
          ],
          ${hookCode}
        });
      `);
      const exitPromise = waitForChildExit(crashChild);
      await waitForFile(readyFlag, crashChild);
      crashChild.kill("SIGKILL");
      const killed = await exitPromise;
      expect(killed.signal).toBe("SIGKILL");

      // Stale lock and journal must both be present on disk after SIGKILL.
      const lockFile = canonicalPublicationLockPath(root, operationKey);
      const journalFile = path.join(
        journalsDir(root),
        `${operationKey}-publication.json`,
      );
      expect(fs.existsSync(lockFile)).toBe(true);
      expect(fs.existsSync(journalFile)).toBe(true);
      const journalState = (
        JSON.parse(fs.readFileSync(journalFile, "utf8")) as { state: string }
      ).state;
      expect(journalState).toBe(stage);
      if (stage === "committed") {
        expect(
          fs.readdirSync(root).some((name) => name.includes(".prior-")),
        ).toBe(true);
      }

      // A separate process reclaims the stale lock and completes recovery.
      const recoveryRun = runNodeModuleSync(`
        import { recoverCanonicalEntryPublication } from ${JSON.stringify(PUBLICATION_MODULE_URL)};
        const outcome = recoverCanonicalEntryPublication(${JSON.stringify(root)}, ${JSON.stringify(operationKey)});
        process.stdout.write(outcome);
      `);
      expect(recoveryRun.status, recoveryRun.stderr).toBe(0);
      expect(recoveryRun.stdout.trim()).toBe(
        stage === "committed" ? "committed" : "rolled-back",
      );

      expect(
        fs.readFileSync(first).equals(
          stage === "committed" ? newFirstBytes : oldFirstBytes,
        ),
      ).toBe(true);
      expect(
        fs.readFileSync(second).equals(
          stage === "committed" ? newSecondBytes : oldSecondBytes,
        ),
      ).toBe(true);
      expect(fs.readdirSync(journalsDir(root))).toEqual([]);
      expect(
        fs
          .readdirSync(root)
          .some((name) => name.includes(".stage-") || name.includes(".prior-")),
      ).toBe(false);
    };

    await runCrashCase("preparing");
    await runCrashCase("prepared");
    await runCrashCase("committed");
  });

  it.each(["prepared", "committed"] as const)(
    "serializes two competing processes recovering the same %s crash with zero file tearing",
    async (crashStage) => {
      const root = createRoot();
      const first = path.join(root, "first.bin");
      const second = path.join(root, "second.bin");
      const oldA = Buffer.from("race-old-A-payload-1234567890", "utf8");
      const oldB = Buffer.from("race-old-B-payload-0987654321", "utf8");
      const newA = Buffer.from("race-new-A-payload-abcdefghij", "utf8");
      const newB = Buffer.from("race-new-B-payload-jihgfedcba", "utf8");
      fs.writeFileSync(first, oldA);
      fs.writeFileSync(second, oldB);

      const operationKey = `race-${crashStage}`;
      const readyFlag = path.join(root, ".crash-ready");
      const neverFlag = path.join(root, ".never");
      const hookCode =
        crashStage === "prepared"
          ? `injectFailure(t) { if (t === ${JSON.stringify(second)}) { fs.writeFileSync(${JSON.stringify(readyFlag)}, "1"); waitForFlag(${JSON.stringify(neverFlag)}); } }`
          : `afterCommit() { fs.writeFileSync(${JSON.stringify(readyFlag)}, "1"); waitForFlag(${JSON.stringify(neverFlag)}); }`;

      const crasher = spawnNodeModule(`
        import fs from "node:fs";
        import { publishCanonicalEntries } from ${JSON.stringify(PUBLICATION_MODULE_URL)};
        ${buildWaitHelperSnippet()}
        publishCanonicalEntries({
          rootPath: ${JSON.stringify(root)},
          operationKey: ${JSON.stringify(operationKey)},
          entries: [
            { targetPath: ${JSON.stringify(first)}, prepare(p) { fs.writeFileSync(p, ${JSON.stringify(newA.toString("utf8"))}); } },
            { targetPath: ${JSON.stringify(second)}, prepare(p) { fs.writeFileSync(p, ${JSON.stringify(newB.toString("utf8"))}); } },
          ],
          ${hookCode}
        });
      `);
      const crashExit = waitForChildExit(crasher);
      await waitForFile(readyFlag, crasher);
      crasher.kill("SIGKILL");
      await crashExit;

      // Synchronize two competing recovery processes at a shared barrier.
      const r1Ready = path.join(root, ".r1-ready");
      const r2Ready = path.join(root, ".r2-ready");
      const goFlag = path.join(root, ".go");
      const buildRecoverWorker = (workerReadyFlag: string) => `
        import fs from "node:fs";
        import { recoverCanonicalEntryPublication } from ${JSON.stringify(PUBLICATION_MODULE_URL)};
        ${buildWaitHelperSnippet()}
        fs.writeFileSync(${JSON.stringify(workerReadyFlag)}, "ready");
        waitForFlag(${JSON.stringify(goFlag)});
        try {
          const outcome = recoverCanonicalEntryPublication(${JSON.stringify(root)}, ${JSON.stringify(operationKey)});
          process.stdout.write(JSON.stringify({ ok: true, outcome }));
        } catch (error) {
          process.stdout.write(JSON.stringify({ ok: false, message: error instanceof Error ? error.message : String(error) }));
        }
      `;

      const worker1 = spawnNodeModule(buildRecoverWorker(r1Ready));
      const worker2 = spawnNodeModule(buildRecoverWorker(r2Ready));
      const exit1Promise = waitForChildExit(worker1);
      const exit2Promise = waitForChildExit(worker2);
      await Promise.all([
        waitForFile(r1Ready, worker1),
        waitForFile(r2Ready, worker2),
      ]);
      fs.writeFileSync(goFlag, "go");

      const [res1, res2] = await Promise.all([exit1Promise, exit2Promise]);
      expect(res1.code, res1.stderr).toBe(0);
      expect(res2.code, res2.stderr).toBe(0);

      const parsed = [
        JSON.parse(res1.stdout) as {
          ok: boolean;
          outcome?: string;
          message?: string;
        },
        JSON.parse(res2.stdout) as {
          ok: boolean;
          outcome?: string;
          message?: string;
        },
      ];

      const expectedRecovery =
        crashStage === "committed" ? "committed" : "rolled-back";
      const winners = parsed.filter(
        (item) => item.ok && item.outcome === expectedRecovery,
      );
      expect(winners).toHaveLength(1);

      const loser = parsed.find((item) => item !== winners[0])!;
      if (loser.ok) {
        expect(loser.outcome).toBe("none");
      } else {
        expect(loser.message).toMatch(/live owner/i);
      }

      // Data must be 100% intact with zero residual artifacts.
      expect(
        fs.readFileSync(first).equals(crashStage === "committed" ? newA : oldA),
      ).toBe(true);
      expect(
        fs
          .readFileSync(second)
          .equals(crashStage === "committed" ? newB : oldB),
      ).toBe(true);
      expect(fs.readdirSync(journalsDir(root))).toEqual([]);
      expect(
        fs
          .readdirSync(root)
          .some((name) => name.includes(".stage-") || name.includes(".prior-")),
      ).toBe(false);
      expect(recoverCanonicalEntryPublication(root, operationKey)).toBe("none");
    },
  );

  it("allows concurrent publications with distinct operation keys without blocking each other", async () => {
    const root = createRoot();
    const alpha = path.join(root, "alpha.txt");
    const beta = path.join(root, "beta.txt");
    const alphaReady = path.join(root, ".alpha-ready");
    const alphaRelease = path.join(root, ".alpha-release");
    fs.writeFileSync(alpha, "old-alpha");
    fs.writeFileSync(beta, "old-beta");

    const childAlpha = spawnNodeModule(`
      import fs from "node:fs";
      import { publishCanonicalEntries } from ${JSON.stringify(PUBLICATION_MODULE_URL)};
      ${buildWaitHelperSnippet()}
      publishCanonicalEntries({
        rootPath: ${JSON.stringify(root)},
        operationKey: "op-alpha",
        entries: [{ targetPath: ${JSON.stringify(alpha)}, prepare(p) { fs.writeFileSync(p, "new-alpha"); } }],
        beforePublish() {
          fs.writeFileSync(${JSON.stringify(alphaReady)}, "ready");
          waitForFlag(${JSON.stringify(alphaRelease)});
        },
      });
    `);
    const alphaExitPromise = waitForChildExit(childAlpha);
    await waitForFile(alphaReady, childAlpha);

    const childBeta = runNodeModuleSync(`
      import fs from "node:fs";
      import { publishCanonicalEntries } from ${JSON.stringify(PUBLICATION_MODULE_URL)};
      publishCanonicalEntries({
        rootPath: ${JSON.stringify(root)},
        operationKey: "op-beta",
        entries: [{ targetPath: ${JSON.stringify(beta)}, prepare(p) { fs.writeFileSync(p, "new-beta"); } }],
      });
    `);
    expect(childBeta.status, childBeta.stderr).toBe(0);
    expect(fs.readFileSync(beta, "utf8")).toBe("new-beta");

    fs.writeFileSync(alphaRelease, "go");
    const alphaExit = await alphaExitPromise;
    expect(alphaExit.code, alphaExit.stderr).toBe(0);
    expect(fs.readFileSync(alpha, "utf8")).toBe("new-alpha");
    expect(fs.readdirSync(journalsDir(root))).toEqual([]);
  });

  it("fails closed on symlink, malformed, oversized, and cross-host lock files and protects lease ownership on release", () => {
    const root = createRoot();
    const target = path.join(root, "asset.txt");
    fs.writeFileSync(target, "intact");
    const dir = journalsDir(root);
    fs.mkdirSync(dir, { recursive: true });

    // 1. Symlink lock (including dangling symlink) must fail closed without touching target.
    const symlinkLock = canonicalPublicationLockPath(root, "sym-op");
    const outsideTarget = path.join(root, "outside-secret.txt");
    fs.writeFileSync(outsideTarget, "secret");
    fs.symlinkSync(outsideTarget, symlinkLock);
    expect(() =>
      publishCanonicalEntries({
        rootPath: root,
        operationKey: "sym-op",
        entries: [
          { targetPath: target, prepare: (p) => fs.writeFileSync(p, "new") },
        ],
      }),
    ).toThrow(/unsafe/u);
    expect(() => recoverCanonicalEntryPublication(root, "sym-op")).toThrow(
      /unsafe/u,
    );
    expect(fs.lstatSync(symlinkLock).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(outsideTarget, "utf8")).toBe("secret");

    const danglingLock = canonicalPublicationLockPath(root, "dangling-op");
    fs.symlinkSync(path.join(root, "does-not-exist"), danglingLock);
    expect(() => recoverCanonicalEntryPublication(root, "dangling-op")).toThrow(
      /unsafe/u,
    );

    // 2. Malformed JSON / invalid fields lock must fail closed and stay preserved.
    const malformedLock = canonicalPublicationLockPath(root, "bad-lock");
    for (const rawBody of [
      "{not-json",
      JSON.stringify({ kind: "other", version: 1 }),
      JSON.stringify({
        kind: "prompthub-canonical-entry-publication-lock",
        version: 1,
        operationKey: "wrong-key",
        rootPath: path.resolve(root),
        pid: 999999,
        leaseId: "11111111-1111-1111-1111-111111111111",
        hostname: os.hostname(),
        acquiredAt: "2026-12-17T00:00:00.000Z",
      }),
    ]) {
      fs.writeFileSync(malformedLock, rawBody);
      expect(() =>
        publishCanonicalEntries({
          rootPath: root,
          operationKey: "bad-lock",
          entries: [
            { targetPath: target, prepare: (p) => fs.writeFileSync(p, "new") },
          ],
        }),
      ).toThrow(/invalid/u);
      expect(() => recoverCanonicalEntryPublication(root, "bad-lock")).toThrow(
        /invalid/u,
      );
      expect(fs.readFileSync(malformedLock, "utf8")).toBe(rawBody);
    }

    // 3. Oversized lock file must fail closed.
    const oversizedLock = canonicalPublicationLockPath(root, "huge-lock");
    fs.writeFileSync(oversizedLock, "x".repeat(16 * 1024 + 10));
    expect(() =>
      recoverCanonicalEntryPublication(root, "huge-lock"),
    ).toThrow(/limit/u);

    // 4. Cross-host lock file must fail closed even when PID is not locally alive.
    const remoteLock = canonicalPublicationLockPath(root, "remote-op");
    fs.writeFileSync(
      remoteLock,
      JSON.stringify({
        kind: "prompthub-canonical-entry-publication-lock",
        version: 1,
        operationKey: "remote-op",
        rootPath: path.resolve(root),
        pid: 999_999_999,
        leaseId: "22222222-2222-2222-2222-222222222222",
        hostname: `${os.hostname()}-other-host`,
        acquiredAt: "2026-12-17T00:00:00.000Z",
      }),
    );
    expect(() =>
      publishCanonicalEntries({
        rootPath: root,
        operationKey: "remote-op",
        entries: [
          { targetPath: target, prepare: (p) => fs.writeFileSync(p, "new") },
        ],
      }),
    ).toThrow(/live owner/u);
    expect(fs.existsSync(remoteLock)).toBe(true);

    // 5. Release must never unlink a lock whose leaseId now belongs to another owner.
    const lock1 = acquireCanonicalPublicationLock({
      rootPath: root,
      operationKey: "lease-guard",
    });
    const replacedRecord = {
      kind: "prompthub-canonical-entry-publication-lock",
      version: 1,
      operationKey: "lease-guard",
      rootPath: path.resolve(root),
      pid: process.pid,
      leaseId: "33333333-3333-3333-3333-333333333333",
      hostname: os.hostname(),
      acquiredAt: "2026-12-17T00:00:00.000Z",
    };
    fs.writeFileSync(lock1.lockPath, JSON.stringify(replacedRecord));
    lock1.release();
    expect(fs.existsSync(lock1.lockPath)).toBe(true);
    expect(
      (JSON.parse(fs.readFileSync(lock1.lockPath, "utf8")) as { leaseId: string })
        .leaseId,
    ).toBe("33333333-3333-3333-3333-333333333333");
    expect(fs.readFileSync(target, "utf8")).toBe("intact");
  });
});
