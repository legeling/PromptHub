import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { getManagedSkillPackagePath } from "@prompthub/core/skill-storage-files";
import { ensureSkillPayloadGuards } from "@prompthub/db/init";
import { createUpgradeDataSnapshot } from "../../../src/main/services/upgrade-backup";
import { DatabaseAdapter, SCHEMA } from "@prompthub/db";
import {
  checkUpgradeRows,
  waitForPackagedLaunch,
  requireSnapshot,
} from "../../../scripts/smoke-windows-packaged-startup.mts";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const workflowPath = path.resolve(
  process.cwd(),
  "../..",
  ".github/workflows/release.yml",
);

const workflowSource = readFileSync(workflowPath, "utf8").replaceAll(
  "\r\n",
  "\n",
);
const packagedStartupSmokePath = path.resolve(
  process.cwd(),
  "scripts/smoke-windows-packaged-startup.mts",
);
const packagedStartupSmokeSource = readFileSync(
  packagedStartupSmokePath,
  "utf8",
);
const desktopMainSource = readFileSync(
  path.resolve(process.cwd(), "src/main/index.ts"),
  "utf8",
);

function getIfLines(source: string): string[] {
  return source
    .split("\n")
    .map((line, index) => ({ line, lineNumber: index + 1 }))
    .filter(({ line }) => /^\s*if:/.test(line))
    .map(({ line, lineNumber }) => `${lineNumber}: ${line.trim()}`);
}

describe("release workflow secret guards", () => {
  it("publishes curated version notes without appending generated commit summaries", () => {
    expect(workflowSource).toContain("releaseInfo.releaseNotes");
    expect(workflowSource).toContain("--notes-file release_notes.md");
    expect(workflowSource).not.toContain("--generate-notes");
  });

  it("requires the full release gate before publishing parallel platform builds", () => {
    expect(workflowSource).toContain("  verify:\n");
    expect(workflowSource).toContain("scripts/verification/ci.mts group");
    expect(workflowSource).toContain("scripts/verification/ci.mts merge");
    expect(workflowSource).toContain(
      "  release:\n    needs: [verify, build]\n",
    );
    expect(workflowSource).not.toContain("  build:\n    needs: verify\n");
  });

  it("does not read secret values from if expressions", () => {
    const unsafeIfLines = getIfLines(workflowSource).filter((line) =>
      /\b(?:env|secrets)\.(CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|HOMEBREW_TAP_TOKEN)\b/.test(
        line,
      ),
    );

    expect(unsafeIfLines).toEqual([]);
  });

  it("blocks Windows release artifacts on a packaged x64 two-launch upgrade smoke", () => {
    expect(workflowSource).toContain(
      "Run packaged Windows x64 two-launch upgrade startup smoke",
    );
    expect(workflowSource).toContain(
      "node --experimental-strip-types scripts/smoke-windows-packaged-startup.mts",
    );
    expect(workflowSource).toContain(
      "matrix.platform == 'win' && matrix.arch == 'x64'",
    );
    expect(packagedStartupSmokeSource).toContain(
      'expectedCanonicalStatus: "waiting-renderer-migration"',
    );
    expect(packagedStartupSmokeSource).toContain(
      'expectedCanonicalStatus: "already-canonical"',
    );
    expect(packagedStartupSmokeSource).toContain(
      'expectedMigrationStatus: "migrated"',
    );
    expect(packagedStartupSmokeSource).toContain(
      'expectedMigrationStatus: "already-complete"',
    );
    expect(
      packagedStartupSmokeSource.match(/await launchPackagedApp\(/g) ?? [],
    ).toHaveLength(3);
  });

  it("loads the packaged startup smoke with Node strip-types", () => {
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        packagedStartupSmokePath,
        path.join(
          tmpdir(),
          `prompthub-missing-${randomUUID()}`,
          "PromptHub.exe",
        ),
      ],
      { encoding: "utf8" },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      process.platform === "win32"
        ? "Packaged PromptHub executable not found:"
        : "The packaged Windows startup smoke must run on Windows",
    );
    expect(result.stderr).not.toContain("ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX");
  });

  it("routes the packaged smoke through an isolated Electron AppData root", () => {
    const environmentKey = "PROMPTHUB_PACKAGED_STARTUP_SMOKE_APP_DATA";

    expect(packagedStartupSmokeSource).toContain(environmentKey);
    expect(desktopMainSource).toContain("resolvePackagedStartupSmokeSetup");
    expect(desktopMainSource).toContain('app.setPath("appData"');
  });

  it("retries only known transient Apple packaging failures", () => {
    expect(workflowSource).toContain("MAC_PACKAGE_RETRY_LIMIT=3");
    expect(workflowSource).toContain("The timestamp service is not available");
    expect(workflowSource).toContain("Could not find base64 encoded ticket");
    expect(workflowSource).toContain(
      "Failed to staple your application with code: 65",
    );
    expect(workflowSource).toContain("MAC_PACKAGE_RETRY_DELAY_SECONDS=60");
    expect(workflowSource).toContain(
      'if [ "$package_attempt" -ge "$MAC_PACKAGE_RETRY_LIMIT" ] || [ -z "$retry_reason" ]; then',
    );
    expect(workflowSource).toContain('exit "$package_status"');
  });

  it("gates optional publishers through non-secret readiness outputs", () => {
    expect(workflowSource).toContain("id: publish_secrets");
    expect(workflowSource).toContain(
      "homebrew_ready=${HOMEBREW_TAP_TOKEN:+true}",
    );
    expect(workflowSource).toContain(
      'r2_ready=$([ -n "${CLOUDFLARE_API_TOKEN:-}" ] && [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] && echo true || echo false)',
    );

    const ifLines = getIfLines(workflowSource).join("\n");
    expect(ifLines).toContain("steps.publish_secrets.outputs.homebrew_ready");
    expect(ifLines).toContain("steps.publish_secrets.outputs.r2_ready");
  });

  it("replaces an existing same-tag release in place while preserving draft state", () => {
    expect(workflowSource).toContain(
      'if gh release view "${GITHUB_REF_NAME}" >/dev/null 2>&1; then',
    );
    expect(workflowSource).toContain(
      'EXISTING_IS_DRAFT=$(gh release view "${GITHUB_REF_NAME}" --json isDraft -q .isDraft)',
    );
    expect(workflowSource).toContain("--draft=${EXISTING_IS_DRAFT}");
    expect(workflowSource).toContain('gh release upload "${GITHUB_REF_NAME}"');
    expect(workflowSource).toContain("--clobber");
    expect(workflowSource).toContain("--draft=true");
    expect(workflowSource).not.toContain(
      "gh release edit ${GITHUB_REF_NAME} --draft=false",
    );
  });
});

describe("Windows installer branch and release acceptance", () => {
  const source = readFileSync(
    path.resolve(
      process.cwd(),
      "../../.github/workflows/windows-installer-acceptance.yml",
    ),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const [release, branch] = source.split("\n  branch-upgrade:");

  it("retains the exact source guard only for candidate tags", () => {
    expect(release).toContain("if: inputs.baseline_tag == ''");
    expect(release).toContain(
      "git diff --exit-code $env:RELEASE_TAG HEAD -- apps/desktop/src apps/desktop/resources/installer.nsh apps/desktop/resources/upgrade-data.nsh",
    );
    expect(release).toContain("gh release download $env:RELEASE_TAG");
    expect(branch).toContain("if: inputs.baseline_tag != ''");
    expect(branch).toContain(
      "$env:RELEASE_TAG -or $env:BASELINE_TAG -cne 'v0.7.2'",
    );
    expect(branch).toContain("contents: read");
    expect(branch).not.toMatch(
      /contents: write|gh release (create|upload)|git diff --exit-code/,
    );
  });

  it("uses a pinned official baseline and the Windows runner build before clean relocation", () => {
    expect(branch).toContain("ref: ${{ github.sha }}");
    expect(branch).toContain(
      "electron-builder --config electron-builder.config.cjs --win nsis --x64 --publish never",
    );
    expect(branch).toContain("better-sqlite3@12.4.1");
    expect(branch).toContain("Get-FileHash");
    expect(branch).toMatch(
      /Install-PromptHubCandidate \$baseline \$origin[\s\S]*--verify-installer \$candidate[\s\S]*Install-PromptHubCandidate \$candidate \$alternate/,
    );
    expect(branch).toContain(
      "if: always() && runner.environment == 'github-hosted'",
    );
    expect(packagedStartupSmokeSource).toContain("runInstaller(alternate)");
    expect(packagedStartupSmokeSource).toContain(
      "applicationDigest(fixture.installation) !== applicationDigest(unpacked)",
    );
  });

  it("rejects same-version retries, wrong versions and missing or invalid safety points", () => {
    const event = {
      event: "startup:upgrade_backup",
      previousVersion: "0.7.2",
      currentVersion: "0.7.3",
      snapshotBackupId: "v0.7.2-2026-12-30T12-00-00-000Z",
      status: "snapshot-created",
    };
    expect(requireSnapshot([event], "0.7.2", "0.7.3")).toBe(
      event.snapshotBackupId,
    );
    expect(() => requireSnapshot([], "0.7.2", "0.7.3")).toThrow();
    expect(() => requireSnapshot([event], "0.7.1", "0.7.3")).toThrow();
    expect(() =>
      requireSnapshot(
        [{ ...event, previousVersion: "0.7.3" }],
        "0.7.3",
        "0.7.3",
      ),
    ).toThrow();
    expect(() =>
      requireSnapshot(
        [{ ...event, snapshotBackupId: "../invalid" }],
        "0.7.2",
        "0.7.3",
      ),
    ).toThrow();
    expect(() =>
      requireSnapshot(
        [{ ...event, status: "snapshot-failed" }],
        "0.7.2",
        "0.7.3",
      ),
    ).toThrow();
  });

  it("requires fresh, complete events from the installed data root and the launched PID, even on exit zero", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "ph-installed-startup-"));
    const userDataPath = path.join(root, "installation", "data");
    const logs = path.join(userDataPath, "logs");
    const other = path.join(root, "AppData", "Roaming", "PromptHub");
    const pid = process.pid;
    const child = { pid, exitCode: 0, signalCode: null };
    const options = {
      userDataPath,
      eventOffset: 1,
      expectedCanonicalStatus: "already-canonical",
      expectedMigrationStatus: "already-complete",
      requireUpgradeProof: true,
    } as const;
    const events = [
      { event: "startup:upgrade_backup", status: "snapshot-created" },
      {
        event: "startup:canonical_storage_authority",
        status: "already-canonical",
      },
      { event: "startup:db_initialized", userDataPath, dbEmpty: false },
      { event: "startup:window_ready" },
      {
        event: "startup:renderer_persistence_migration",
        status: "already-complete",
      },
      { event: "startup:smoke_ready" },
    ].map((event) => ({ ...event, pid }));
    const write = (records: object[]) =>
      writeFileSync(
        path.join(logs, "startup.log"),
        [events.at(-1), ...records]
          .map((record) => JSON.stringify(record))
          .join("\n") + "\n",
      );
    try {
      mkdirSync(logs, { recursive: true });
      mkdirSync(path.join(other, "logs"), { recursive: true });
      write(events);
      await expect(waitForPackagedLaunch(child, options)).resolves.toEqual(
        events,
      );
      await expect(
        waitForPackagedLaunch(child, { ...options, userDataPath: other }),
      ).rejects.toThrow("Incomplete");
      await expect(
        waitForPackagedLaunch({ ...child, pid: pid + 1 }, options),
      ).rejects.toThrow("Incomplete");
      await expect(
        waitForPackagedLaunch({ ...child, exitCode: 1 }, options),
      ).rejects.toThrow("cleanly");
      await expect(
        waitForPackagedLaunch(
          { ...child, signalCode: "SIGTERM", exitCode: null },
          options,
        ),
      ).rejects.toThrow("cleanly");
      write(events.slice(0, -1));
      await expect(waitForPackagedLaunch(child, options)).rejects.toThrow(
        "Incomplete",
      );
      write(
        events.map((event) => {
          if (event.event === "startup:db_initialized") {
            return { ...event, userDataPath: other };
          }
          return event;
        }),
      );
      await expect(waitForPackagedLaunch(child, options)).rejects.toThrow(
        "Incomplete",
      );
      write([
        ...events,
        {
          pid,
          event: "startup:canonical_storage_authority",
          status: "recovery-required",
          error: "invalid prompt version",
        },
      ]);
      await expect(waitForPackagedLaunch(child, options)).rejects.toThrow(
        "invalid prompt version",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves guarded Skill metadata and independently verifies the live and snapshot files", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "ph-upgrade-rows-"));
    const data = path.join(directory, "data");
    const file = path.join(data, "prompthub.db");
    const id = "windows-upgrade-roundtrip";
    const managed = getManagedSkillPackagePath(id, path.join(data, "skills"));
    const entry = path.join(managed, "SKILL.md");
    try {
      mkdirSync(data);
      const database = new DatabaseAdapter(file);
      try {
        database.exec("BEGIN");
        database.exec(SCHEMA);
        ensureSkillPayloadGuards(database);
        database.exec("COMMIT");
        checkUpgradeRows(database, directory, { seed: true });
        expect(() =>
          checkUpgradeRows(database, directory, { seed: true }),
        ).toThrow("EEXIST");
        checkUpgradeRows(database, directory);
        expect(
          database
            .prepare(
              "SELECT name, local_repo_path, content FROM skills WHERE id=?",
            )
            .get(id),
        ).toEqual({
          name: id,
          local_repo_path: managed,
          content: null,
        });
        expect(() =>
          database.exec("UPDATE skills SET content='inline'"),
        ).toThrow("Skill content must be stored in files");
      } finally {
        database.close();
      }
      const { backupPath } = await createUpgradeDataSnapshot(directory, {
        fromVersion: "0.7.2",
        toVersion: "0.7.3",
      });
      const copy = path.join(backupPath, path.relative(directory, entry));
      const snapshot = new DatabaseAdapter(
        path.join(backupPath, "data", "prompthub.db"),
      );
      try {
        const verifyCopy = () =>
          checkUpgradeRows(snapshot, backupPath, { liveRoot: directory });
        verifyCopy();
        const bytes = readFileSync(entry);
        expect(readFileSync(copy)).toEqual(bytes);
        // 只改快照最后一个字节，避免通过长度检查或误读活动路径漏报。
        bytes[bytes.length - 1] ^= 1;
        writeFileSync(copy, bytes);
        expect(verifyCopy).toThrow("SKILL.md SHA-256");
      } finally {
        snapshot.close();
      }
      const reopened = new DatabaseAdapter(file);
      try {
        checkUpgradeRows(reopened, directory);
        reopened.exec("UPDATE skills SET local_repo_path = NULL");
        expect(() => checkUpgradeRows(reopened, directory)).toThrow(
          "metadata mismatch",
        );
        reopened.prepare("UPDATE skills SET local_repo_path=?").run(managed);
        rmSync(entry);
        expect(() => checkUpgradeRows(reopened, directory)).toThrow("SKILL.md");
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(directory, {
        recursive: true,
        force: true,
      });
    }
  });
});
