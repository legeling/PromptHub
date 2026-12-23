import assert from "node:assert/strict";
import test from "node:test";

import { VERIFICATION_CHECKS } from "../checks.mts";
import {
  parseGitNameStatusZ,
  parseGitNulPathList,
  validateGitRef,
} from "../git-diff.mjs";
import {
  ALL_PRODUCT_SURFACES,
  selectAffectedSurfaces,
} from "../surface-graph.mjs";
import { selectChecks, validateRegistry } from "../select.mts";
import type { VerificationCheck } from "../types.mts";

function check(
  id: string,
  overrides: Partial<VerificationCheck> = {},
): VerificationCheck {
  return {
    id,
    label: id,
    surfaces: ["shared"],
    layers: ["unit"],
    profiles: ["quick", "release"],
    command: { executable: "node", args: ["-e", `console.log("${id}")`] },
    timeoutMs: 1_000,
    ...overrides,
  };
}

test("the maintained registry is valid and includes previously omitted gates", () => {
  assert.doesNotThrow(() =>
    validateRegistry(VERIFICATION_CHECKS, { requireCompleteInventory: true }),
  );

  const ids = new Set(VERIFICATION_CHECKS.map((item) => item.id));
  for (const required of [
    "docs-and-privacy-guard",
    "shared-test",
    "core-test",
    "core-performance",
    "desktop-unit-1",
    "desktop-unit-2",
    "desktop-unit-3",
    "desktop-unit-4",
    "desktop-unit-5",
    "desktop-unit-6",
    "desktop-unit-7",
    "desktop-unit-8",
    "desktop-integration",
    "desktop-test-typecheck",
    "mobile-test",
    "web-smoke",
    "web-cloudflare-build",
    "cli-package",
    "desktop-package",
  ]) {
    assert.equal(ids.has(required), true, `missing ${required}`);
  }
});

test("core storage performance remains an isolated release gate", () => {
  const performanceCheck = VERIFICATION_CHECKS.find(
    (item) => item.id === "core-performance",
  );

  assert.ok(performanceCheck);
  assert.deepEqual(performanceCheck.profiles, ["release", "package"]);
  assert.deepEqual(performanceCheck.dependsOn, ["core-test"]);
  assert.equal(performanceCheck.resourceGroup, "test-heavy");
  assert.deepEqual(performanceCheck.command.args, [
    "--filter",
    "@prompthub/core",
    "test:performance",
  ]);
});

test("CLI package gate executes the extracted tarball proof after building", () => {
  const gate = VERIFICATION_CHECKS.find((item) => item.id === "cli-package");
  assert.ok(gate);
  assert.deepEqual(gate.dependsOn, ["cli-build"]);
  assert.deepEqual(gate.command.args, [
    "--filter",
    "prompthub-cli",
    "verify:package",
  ]);
});

test("CLI build cannot clear process fixtures while CLI tests are running", () => {
  const cliTest = VERIFICATION_CHECKS.find((item) => item.id === "cli-test");
  const cliBuild = VERIFICATION_CHECKS.find((item) => item.id === "cli-build");
  assert.ok(cliTest?.resourceGroup);
  assert.equal(cliBuild?.resourceGroup, cliTest.resourceGroup);
});

test("desktop unit coverage uses bounded serial shards", () => {
  const shards = VERIFICATION_CHECKS.filter((item) =>
    item.id.startsWith("desktop-unit-"),
  );

  assert.deepEqual(
    shards.map((item) => item.id),
    [
      "desktop-unit-1",
      "desktop-unit-2",
      "desktop-unit-3",
      "desktop-unit-4",
      "desktop-unit-5",
      "desktop-unit-6",
      "desktop-unit-7",
      "desktop-unit-8",
    ],
  );
  for (const [index, shard] of shards.entries()) {
    assert.equal(shard.resourceGroup, "test-heavy");
    assert.equal(shard.command.args.includes(`${index + 1}/8`), true);
    assert.equal(shard.command.args.at(-1), "2");
  }
});

test("every desktop profile selects real integration and test typechecking", () => {
  for (const profile of ["changed", "quick", "release", "package"] as const) {
    const selected = selectChecks(VERIFICATION_CHECKS, {
      profile,
      surfaces: new Set(["desktop"]),
    });
    const integration = selected.filter(
      (item) => item.id === "desktop-integration",
    );
    assert.equal(integration.length, 1, profile);
    assert.equal(
      selected.filter((item) => item.id === "desktop-test-typecheck").length,
      1,
      profile,
    );
    assert.deepEqual(integration[0].command.args, [
      "--filter",
      "@prompthub/desktop",
      "test:integration",
    ]);
    assert.equal(integration[0].resourceGroup, "test-heavy");
    assert.equal(
      selected.filter((item) => item.id.startsWith("desktop-integration-"))
        .length,
      0,
      "retired shards must not duplicate or hide the functional baseline",
    );
    for (const unit of selected.filter((item) =>
      item.id.startsWith("desktop-unit-"),
    )) {
      assert.ok(unit.dependsOn?.includes("desktop-integration"));
    }
    assert.equal(
      selected.some((item) => item.id === "desktop-e2e-smoke"),
      profile === "release" || profile === "package",
    );
  }
});

test("Cloudflare dry-run disables nonessential Wrangler telemetry and depends on web-build", () => {
  const build = VERIFICATION_CHECKS.find(
    (item) => item.id === "web-cloudflare-build",
  );

  assert.deepEqual(build?.dependsOn, ["web-build"]);
  assert.deepEqual(build?.command.environment, {
    CI: "true",
    WRANGLER_SEND_METRICS: "false",
  });
});

test("self-hosted Web tests receive a deterministic release-only JWT secret", () => {
  const webTest = VERIFICATION_CHECKS.find((item) => item.id === "web-test");

  assert.deepEqual(webTest?.command.environment, {
    JWT_SECRET: "test-secret-for-web-release-verification-1234567890",
  });
});

test("complete registry validation rejects a missing required risk layer", () => {
  assert.throws(
    () =>
      validateRegistry(
        VERIFICATION_CHECKS.filter((item) => item.id !== "mobile-test"),
        { requireCompleteInventory: true },
      ),
    /mobile.*unit/i,
  );
});

test("registry validation rejects duplicate commands, unknown dependencies, and cycles", () => {
  assert.throws(
    () =>
      validateRegistry([
        check("a"),
        check("b", {
          command: {
            executable: "node",
            args: ["-e", 'console.log("a")'],
          },
        }),
      ]),
    /Duplicate verification command/,
  );
  assert.throws(
    () => validateRegistry([check("a", { dependsOn: ["missing"] })]),
    /Unknown verification dependency/,
  );
  assert.throws(
    () =>
      validateRegistry([
        check("a", {
          command: { executable: "node", args: ["-e", "1"] },
          dependsOn: ["b"],
        }),
        check("b", {
          command: { executable: "node", args: ["-e", "2"] },
          dependsOn: ["a"],
        }),
      ]),
    /cycle/i,
  );
  assert.throws(
    () => validateRegistry([check("a", { timeoutMs: 0 })]),
    /metadata/i,
  );
  assert.throws(
    () =>
      validateRegistry([
        check("a", {
          profiles: ["future" as never],
        }),
      ]),
    /profile/i,
  );
  assert.throws(
    () =>
      validateRegistry([
        check("a", {
          resourceGroup: "../shared",
        }),
      ]),
    /resource group/i,
  );
});

test("surface selection stays bounded for a large changed inventory", () => {
  const paths = Array.from(
    { length: 10_000 },
    (_, index) => `apps/desktop/src/generated-${index}.ts`,
  );
  const startedAt = performance.now();
  const selection = selectAffectedSurfaces(paths);
  const durationMs = performance.now() - startedAt;

  assert.equal(selection.fallbackToAll, false);
  assert.deepEqual([...selection.surfaces], ["desktop"]);
  assert.ok(durationMs < 1_000, `selection took ${durationMs.toFixed(1)}ms`);
});

test("shared changes fan out to every product surface", () => {
  const selection = selectAffectedSurfaces(["packages/shared/types/skill.ts"]);
  assert.equal(selection.fallbackToAll, false);
  assert.deepEqual(
    [...selection.surfaces].sort(),
    [...ALL_PRODUCT_SURFACES].sort(),
  );
});

test("governance docs, LESSONS.md, and release-channels.json route to governance", () => {
  for (const changedPath of [
    "docs/subsystems/release-ci.md",
    "docs/code-standards.md",
    "docs/testing-standards.md",
    "LESSONS.md",
    "release-channels.json",
  ]) {
    const selection = selectAffectedSurfaces([changedPath]);
    assert.equal(selection.fallbackToAll, false, changedPath);
    assert.deepEqual([...selection.surfaces], ["governance"], changedPath);
  }

  const agentsSelection = selectAffectedSurfaces(["AGENTS.md"]);
  assert.equal(agentsSelection.fallbackToAll, false);
  assert.deepEqual(
    [...agentsSelection.surfaces].sort(),
    [...ALL_PRODUCT_SURFACES].sort(),
  );
});

test("unknown and malformed paths fail safe to every surface", () => {
  for (const changedPath of [
    "future/product/file.ts",
    "../outside.ts",
    "bad\0path",
  ]) {
    const selection = selectAffectedSurfaces([changedPath]);
    assert.equal(selection.fallbackToAll, true);
    assert.deepEqual(
      [...selection.surfaces].sort(),
      [...ALL_PRODUCT_SURFACES].sort(),
    );
  }
});

test("quick omits build and E2E while release includes dependency closure", () => {
  const checks = [
    check("unit", { profiles: ["changed", "quick", "release"] }),
    check("build", {
      layers: ["build"],
      profiles: ["release"],
      command: { executable: "node", args: ["-e", "build"] },
    }),
    check("e2e", {
      layers: ["e2e"],
      profiles: ["release"],
      dependsOn: ["build"],
      command: { executable: "node", args: ["-e", "e2e"] },
    }),
  ];

  assert.deepEqual(
    selectChecks(checks, { profile: "quick" }).map((item) => item.id),
    ["unit"],
  );
  assert.deepEqual(
    selectChecks(checks, { profile: "release" }).map((item) => item.id),
    ["unit", "build", "e2e"],
  );
  assert.deepEqual(
    selectChecks(checks, {
      profile: "release",
      excludeLayers: new Set(["e2e"]),
    }).map((item) => item.id),
    ["unit", "build"],
  );
  assert.deepEqual(
    selectChecks(checks, {
      profile: "changed",
      surfaces: new Set(),
    }),
    [],
  );
});

test("selectAffectedSurfaces distinguishes confirmed empty diffs from invalid inputs and unknown paths", () => {
  const empty = selectAffectedSurfaces([]);
  assert.equal(empty.status, "no-changes");
  assert.equal(empty.fallbackToAll, false);
  assert.deepEqual([...empty.surfaces], []);
  assert.deepEqual(empty.unknownPaths, []);

  const invalid = selectAffectedSurfaces(null as unknown as string[]);
  assert.equal(invalid.status, "invalid-input");
  assert.equal(invalid.fallbackToAll, true);
  assert.deepEqual(
    [...invalid.surfaces].sort(),
    [...ALL_PRODUCT_SURFACES].sort(),
  );

  const matched = selectAffectedSurfaces(["apps/cli/src/run.ts"]);
  assert.equal(matched.status, "matched");
  assert.equal(matched.fallbackToAll, false);
  assert.deepEqual([...matched.surfaces], ["cli"]);

  const unknown = selectAffectedSurfaces(["unmapped/file.ts"]);
  assert.equal(unknown.status, "unknown-paths");
  assert.equal(unknown.fallbackToAll, true);
  assert.deepEqual(unknown.unknownPaths, ["unmapped/file.ts"]);
});

test("git diff -z parsers capture deletes, renames, copies, and reject malformed streams or unsafe refs", () => {
  assert.deepEqual(parseGitNameStatusZ(""), []);
  assert.deepEqual(
    parseGitNameStatusZ(
      "D\0apps/desktop/src/old.ts\0R100\0apps/desktop/src/a.ts\0apps/cli/src/a.ts\0C090\0packages/core/src/x.ts\0apps/web/src/x.ts\0M\0apps/mobile/src/中文 空格.ts\0",
    ),
    [
      "apps/desktop/src/old.ts",
      "apps/desktop/src/a.ts",
      "apps/cli/src/a.ts",
      "packages/core/src/x.ts",
      "apps/web/src/x.ts",
      "apps/mobile/src/中文 空格.ts",
    ],
  );
  assert.throws(
    () => parseGitNameStatusZ("M\0apps/cli/src/a.ts"),
    /missing trailing NUL/,
  );
  assert.throws(
    () => parseGitNameStatusZ("R100\0apps/desktop/src/a.ts\0"),
    /Malformed git diff --name-status -z rename\/copy record/,
  );
  assert.throws(
    () => parseGitNameStatusZ("Z\0apps/cli/src/a.ts\0"),
    /Unsupported git diff --name-status -z status token/,
  );
  assert.throws(
    () => parseGitNameStatusZ("R999\0apps/desktop/src/a.ts\0apps/cli/src/a.ts\0"),
    /Unsupported git diff --name-status -z status token/,
  );
  assert.throws(
    () => parseGitNameStatusZ("C101\0apps/desktop/src/a.ts\0apps/cli/src/a.ts\0"),
    /Unsupported git diff --name-status -z status token/,
  );

  assert.deepEqual(parseGitNulPathList(""), []);
  assert.deepEqual(
    parseGitNulPathList("apps/cli/src/new.ts\0apps/cli/src/new.ts\0"),
    ["apps/cli/src/new.ts"],
  );
  assert.throws(
    () => parseGitNulPathList("apps/cli/src/new.ts"),
    /missing trailing NUL/,
  );

  assert.equal(validateGitRef("origin/main", "--base"), "origin/main");
  assert.throws(() => validateGitRef("", "--base"), /empty/i);
  assert.throws(() => validateGitRef("--output=x", "--base"), /start with '-'/);
  assert.throws(() => validateGitRef("HEAD\nfoo", "--base"), /control/);
});
