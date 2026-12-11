import assert from "node:assert/strict";
import test from "node:test";

import {
  computeRenamedSkillName,
  isValidNpxSkillConflictStrategy,
  normalizeNpxSkillName,
  normalizeNpxSkillRelativeDirectory,
  parseNpxSkillLockJson,
  serializeNpxSkillLockDocument,
  validateOptionalNpxBranch,
  validateOptionalNpxCommit,
  validateSafeNpxRemoteUrl,
} from "@prompthub/shared/utils/npx-skills";

test("parseNpxSkillLockJson parses v1, v2, and v3 lockfile schemas accurately", () => {
  const v1 = parseNpxSkillLockJson(
    JSON.stringify({
      version: 1,
      skills: {
        "react-best-practices": {
          source: "vercel-labs/agent-skills",
          sourceType: "github",
          computedHash: "a".repeat(64),
        },
      },
    }),
  );
  assert.equal(v1.ok, true);
  if (v1.ok) {
    assert.equal(v1.version, 1);
    assert.equal(v1.entries.length, 1);
    assert.equal(v1.entries[0].valid, true);
    assert.equal(v1.entries[0].sourceType, "github");
    assert.equal(
      v1.entries[0].sourceUrl,
      "https://github.com/vercel-labs/agent-skills",
    );
  }

  const v2 = parseNpxSkillLockJson(
    JSON.stringify({
      version: 2,
      skills: {
        "team-linter": {
          source: "group/sub/team-skills",
          sourceType: "gitlab",
          sourceUrl: "https://gitlab.example.com/group/sub/team-skills.git",
          skillPath: "skills/team-linter/SKILL.md",
          skillFolderHash: "b".repeat(64),
          commit: "deadbeef",
          installedAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-10T00:00:00.000Z",
        },
      },
    }),
  );
  assert.equal(v2.ok, true);
  if (v2.ok) {
    assert.equal(v2.version, 2);
    assert.equal(v2.entries[0].valid, true);
    assert.equal(v2.entries[0].sourceDirectory, "skills/team-linter");
    assert.equal(
      v2.entries[0].sourceUrl,
      "https://gitlab.example.com/group/sub/team-skills.git",
    );
  }

  const v3 = parseNpxSkillLockJson(
    JSON.stringify({
      version: 3,
      skills: {
        "local-helper": {
          source: "local-helper",
          sourceType: "local",
          computedHash: "c".repeat(64),
        },
      },
    }),
  );
  assert.equal(v3.ok, true);
  if (v3.ok) {
    assert.equal(v3.version, 3);
    assert.equal(v3.entries[0].valid, true);
    assert.equal(v3.entries[0].sourceType, "local");
    assert.equal(v3.entries[0].sourceUrl, undefined);
  }
});

test("parseNpxSkillLockJson fails closed on malformed JSON without echoing file contents, and rejects bad root/version/skills", () => {
  const secretSnippet = "SECRET_PRIVATE_SNIPPET_XYZ";
  const malformed = parseNpxSkillLockJson(`{ ${secretSnippet}`);
  assert.equal(malformed.ok, false);
  if (malformed.ok === false) {
    assert.equal(malformed.error, "Invalid lockfile JSON syntax");
    assert.equal(malformed.error.includes(secretSnippet), false);
  }

  const arrayRoot = parseNpxSkillLockJson("[]");
  assert.equal(arrayRoot.ok, false);

  const unsupportedVersion = parseNpxSkillLockJson(
    JSON.stringify({
      version: 99,
      skills: {},
    }),
  );
  assert.equal(unsupportedVersion.ok, false);

  const missingSkills = parseNpxSkillLockJson(
    JSON.stringify({
      version: 1,
    }),
  );
  assert.equal(missingSkills.ok, false);
});

test("parseNpxSkillLockJson flags invalid entries individually without silently dropping them", () => {
  const result = parseNpxSkillLockJson(
    JSON.stringify({
      version: 2,
      skills: {
        "valid-skill": {
          source: "acme/skills",
          sourceType: "github",
          skillPath: "skills/valid-skill/SKILL.md",
        },
        "../escape": {
          source: "acme/skills",
          sourceType: "github",
        },
        "bad-proto": {
          sourceType: "git",
          sourceUrl: "javascript:alert(1)",
        },
        "file-proto": {
          sourceType: "git",
          sourceUrl: "file:///etc/passwd",
        },
        "cred-url": {
          sourceType: "git",
          sourceUrl: "https://user:secret@github.com/acme/private.git",
        },
        "traversal-path": {
          source: "acme/skills",
          sourceType: "github",
          skillPath: "../../etc/passwd",
        },
        "wrong-type": "not-an-object",
      },
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) {
    return;
  }

  const byKey = new Map(result.entries.map((entry) => [entry.key, entry]));
  assert.equal(byKey.get("valid-skill")?.valid, true);
  assert.equal(byKey.get("../escape")?.valid, false);
  assert.equal(byKey.get("bad-proto")?.valid, false);
  assert.equal(byKey.get("file-proto")?.valid, false);
  assert.equal(byKey.get("cred-url")?.valid, false);
  assert.equal(byKey.get("traversal-path")?.valid, false);
  assert.equal(byKey.get("wrong-type")?.valid, false);
});

test("validateSafeNpxRemoteUrl, normalizeNpxSkillRelativeDirectory, and rename helpers enforce strict contracts", () => {
  assert.equal(isValidNpxSkillConflictStrategy("skip"), true);
  assert.equal(isValidNpxSkillConflictStrategy("overwrite"), true);
  assert.equal(isValidNpxSkillConflictStrategy("rename"), true);
  assert.equal(isValidNpxSkillConflictStrategy("delete"), false);

  const safeHttps = validateSafeNpxRemoteUrl(
    "https://github.com/acme/repo.git?token=leak#frag",
  );
  assert.equal(safeHttps.ok, true);
  if (safeHttps.ok) {
    assert.equal(safeHttps.url, "https://github.com/acme/repo.git");
  }

  assert.equal(validateSafeNpxRemoteUrl("file:///tmp/repo").ok, false);
  assert.equal(validateSafeNpxRemoteUrl("javascript:void(0)").ok, false);
  assert.equal(
    validateSafeNpxRemoteUrl("https://alice:hunter2@github.com/acme/repo.git")
      .ok,
    false,
  );

  assert.equal(normalizeNpxSkillName("My_Cool Skill"), "my-cool-skill");
  assert.equal(normalizeNpxSkillName("../bad"), "");

  const relDir = normalizeNpxSkillRelativeDirectory(
    "packages/skills/demo/SKILL.md",
  );
  assert.equal(relDir.ok, true);
  if (relDir.ok) {
    assert.equal(relDir.directory, "packages/skills/demo");
  }
  assert.equal(normalizeNpxSkillRelativeDirectory("../escape/SKILL.md").ok, false);
  assert.equal(normalizeNpxSkillRelativeDirectory("/abs/path/SKILL.md").ok, false);

  const existing = new Set(["demo", "demo-2"]);
  assert.equal(computeRenamedSkillName("demo", existing), "demo-3");

  const longBase = "a".repeat(64);
  const renamedLong = computeRenamedSkillName(longBase, new Set([longBase]));
  assert.ok(renamedLong.length <= 64);
  assert.ok(renamedLong.endsWith("-2"));

  const serialized = serializeNpxSkillLockDocument({
    version: 1,
    skills: {
      zeta: {
        source: "zeta",
        sourceType: "local",
      },
      alpha: {
        source: "alpha",
        sourceType: "local",
      },
    },
  });
  assert.ok(serialized.indexOf('"alpha"') < serialized.indexOf('"zeta"'));
});

test("validateOptionalNpxBranch and validateOptionalNpxCommit reject absolute paths, drive letters, and unsafe refs", () => {
  assert.equal(validateOptionalNpxBranch("main").ok, true);
  assert.equal(validateOptionalNpxBranch("release/v1.0").ok, true);
  assert.equal(validateOptionalNpxBranch("/etc/passwd").ok, false);
  assert.equal(validateOptionalNpxBranch("\\windows\\path").ok, false);
  assert.equal(validateOptionalNpxBranch("C:\\branch").ok, false);
  assert.equal(validateOptionalNpxBranch("main/").ok, false);
  assert.equal(validateOptionalNpxBranch("feature//test").ok, false);
  assert.equal(validateOptionalNpxBranch("feature/.hidden").ok, false);
  assert.equal(validateOptionalNpxBranch("branch.lock").ok, false);
  assert.equal(validateOptionalNpxBranch("--upload-pack=sh").ok, false);

  const validCommit = validateOptionalNpxCommit("DeadBeef1234");
  assert.equal(validCommit.ok, true);
  if (validCommit.ok) {
    assert.equal(validCommit.commit, "deadbeef1234");
  }
  assert.equal(validateOptionalNpxCommit("abc").ok, false);
  assert.equal(validateOptionalNpxCommit("--upload-pack").ok, false);
  assert.equal(validateOptionalNpxCommit("zzzzzzzz").ok, false);
});
