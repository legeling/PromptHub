import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RegistrySkill, Skill } from "@prompthub/shared/types";
import { SKILL_PACKAGE_FINGERPRINT_ALGORITHM } from "@prompthub/shared/utils/skill-source-update";
import {
  SKILL_REMOTE_UPDATE_CACHE_TTL_MS,
  checkInstalledSkillsRemoteUpdatesBatch,
  invalidateSkillRemoteUpdateCache,
  isSkillTrackableForRemoteUpdate,
  markSkillUpToDateInRemoteUpdateCache,
  mergeSkillsWithUpdates,
  resetSkillRemoteUpdateCacheForTests,
  type SkillBatchRegistryState,
} from "../../../src/renderer/services/skill-library-batch-update";
import { computeSingleFileSkillPackageFingerprint } from "../../../src/renderer/services/skill-source-resolver";
import { computeSkillContentHash } from "../../../src/renderer/services/skill-store-update";
import { createSkillFixture } from "../../fixtures/skills";
import { installWindowMocks } from "../../helpers/window";

const EMPTY_REGISTRY_STATE: SkillBatchRegistryState = {
  registrySkills: [],
  remoteStoreEntries: {},
};

function createGitHubSkill(overrides: Partial<Skill> = {}): Skill {
  return createSkillFixture({
    id: "skill-gh-1",
    name: "gh-skill",
    source_id: "git:owner/repo/skills/gh-skill",
    source_url: "https://github.com/owner/repo/tree/main/skills/gh-skill",
    source_branch: "main",
    source_directory: "skills/gh-skill",
    local_repo_path: "/managed/skills/skill-gh-1",
    directory_fingerprint: "fp-v1",
    installed_directory_fingerprint: "fp-v1",
    fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
    installed_version: "1.0.0",
    version: "1.0.0",
    source_binding_state: "bound",
    ...overrides,
  });
}

describe("skill-library-batch-update", () => {
  beforeEach(() => {
    resetSkillRemoteUpdateCacheForTests();
  });

  afterEach(() => {
    resetSkillRemoteUpdateCacheForTests();
    vi.restoreAllMocks();
  });

  it("skips pure local, detached, and local-linked skills without calling syncFromRepo or update", async () => {
    const syncFromRepo = vi.fn();
    const update = vi.fn();
    const getRemoteGitPackageFingerprint = vi.fn().mockResolvedValue("fp-v2");
    installWindowMocks({
      api: {
        skill: {
          syncFromRepo,
          update,
          getRemoteGitPackageFingerprint,
        },
      },
    });

    const pureLocal = createSkillFixture({
      id: "local-only",
      name: "local-only",
      local_repo_path: "/managed/skills/local-only",
    });
    const localLinked = createSkillFixture({
      id: "local-linked",
      name: "local-linked",
      local_repo_path: "/tmp/mock-skills/my-skill",
      source_url: "/tmp/mock-skills/my-skill",
    });
    const localCopied = createSkillFixture({
      id: "local-copied",
      name: "local-copied",
      local_repo_path: "/managed/skills/local-copied",
      source_url: "/tmp/mock-skills/origin-skill",
    });
    const detachedGitHub = createGitHubSkill({
      id: "detached-gh",
      source_binding_state: "detached",
    });
    const trackedGitHub = createGitHubSkill({ id: "tracked-gh" });

    expect(isSkillTrackableForRemoteUpdate(pureLocal, EMPTY_REGISTRY_STATE)).toBe(false);
    expect(isSkillTrackableForRemoteUpdate(localLinked, EMPTY_REGISTRY_STATE)).toBe(false);
    expect(isSkillTrackableForRemoteUpdate(localCopied, EMPTY_REGISTRY_STATE)).toBe(false);
    expect(isSkillTrackableForRemoteUpdate(detachedGitHub, EMPTY_REGISTRY_STATE)).toBe(false);
    expect(isSkillTrackableForRemoteUpdate(trackedGitHub, EMPTY_REGISTRY_STATE)).toBe(true);

    const summary = await checkInstalledSkillsRemoteUpdatesBatch(
      [pureLocal, localLinked, localCopied, detachedGitHub, trackedGitHub],
      EMPTY_REGISTRY_STATE,
    );

    expect(summary.skippedCount).toBe(4);
    expect(summary.checkedCount).toBe(1);
    expect(summary.updatableIds).toEqual(["tracked-gh"]);
    expect(getRemoteGitPackageFingerprint).toHaveBeenCalledTimes(1);
    expect(syncFromRepo).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("enforces bounded concurrency (<= 3) across multiple remote skills", async () => {
    let active = 0;
    let peakActive = 0;
    const getRemoteGitPackageFingerprint = vi.fn(async () => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      await new Promise((resolve) => setTimeout(resolve, 15));
      active -= 1;
      return "fp-v2";
    });
    installWindowMocks({
      api: { skill: { getRemoteGitPackageFingerprint } },
    });

    const skills = Array.from({ length: 7 }, (_, index) =>
      createGitHubSkill({
        id: `gh-${index}`,
        name: `gh-${index}`,
        source_url: `https://github.com/owner/repo/tree/main/skills/gh-${index}`,
        source_directory: `skills/gh-${index}`,
      }),
    );

    const summary = await checkInstalledSkillsRemoteUpdatesBatch(
      skills,
      EMPTY_REGISTRY_STATE,
      { concurrency: 10 },
    );

    expect(peakActive).toBeLessThanOrEqual(3);
    expect(peakActive).toBe(3);
    expect(summary.checkedCount).toBe(7);
    expect(summary.updatableIds).toHaveLength(7);
  });

  it("uses session TTL cache, deduplicates in-flight checks, and supports forced refresh", async () => {
    let now = 1_000_000;
    let resolveProbe: ((value: string) => void) | null = null;
    const getRemoteGitPackageFingerprint = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    installWindowMocks({
      api: { skill: { getRemoteGitPackageFingerprint } },
    });

    const skill = createGitHubSkill({ id: "gh-dedupe" });

    // Two concurrent checks share a single in-flight probe.
    const firstPromise = checkInstalledSkillsRemoteUpdatesBatch(
      [skill],
      EMPTY_REGISTRY_STATE,
      { now: () => now },
    );
    const secondPromise = checkInstalledSkillsRemoteUpdatesBatch(
      [skill],
      EMPTY_REGISTRY_STATE,
      { now: () => now },
    );
    await Promise.resolve();
    expect(getRemoteGitPackageFingerprint).toHaveBeenCalledTimes(1);
    resolveProbe?.("fp-v2");

    const [firstSummary, secondSummary] = await Promise.all([
      firstPromise,
      secondPromise,
    ]);
    expect(firstSummary.updatableIds).toEqual(["gh-dedupe"]);
    expect(secondSummary.updatableIds).toEqual(["gh-dedupe"]);

    // Within TTL: hits cache with zero extra network calls.
    now += 5 * 60 * 1000;
    const cachedSummary = await checkInstalledSkillsRemoteUpdatesBatch(
      [skill],
      EMPTY_REGISTRY_STATE,
      { now: () => now },
    );
    expect(cachedSummary.cachedCount).toBe(1);
    expect(cachedSummary.checkedCount).toBe(0);
    expect(getRemoteGitPackageFingerprint).toHaveBeenCalledTimes(1);

    // Force refresh bypasses TTL cache.
    getRemoteGitPackageFingerprint.mockResolvedValueOnce("fp-v1");
    const forcedSummary = await checkInstalledSkillsRemoteUpdatesBatch(
      [skill],
      EMPTY_REGISTRY_STATE,
      { force: true, now: () => now },
    );
    expect(forcedSummary.checkedCount).toBe(1);
    expect(forcedSummary.updatableIds).toEqual([]);
    expect(getRemoteGitPackageFingerprint).toHaveBeenCalledTimes(2);

    // Expired TTL triggers fresh probe.
    now += SKILL_REMOTE_UPDATE_CACHE_TTL_MS + 1;
    getRemoteGitPackageFingerprint.mockResolvedValueOnce("fp-v3");
    const expiredSummary = await checkInstalledSkillsRemoteUpdatesBatch(
      [skill],
      EMPTY_REGISTRY_STATE,
      { now: () => now },
    );
    expect(expiredSummary.checkedCount).toBe(1);
    expect(expiredSummary.updatableIds).toEqual(["gh-dedupe"]);
    expect(getRemoteGitPackageFingerprint).toHaveBeenCalledTimes(3);
  });

  it("isolates failing and timed-out sources without blocking other skills", async () => {
    const getRemoteGitPackageFingerprint = vi.fn(
      async (pkg: { directory?: string }) => {
        if (pkg.directory === "skills/error-403") {
          throw new Error("HTTP 403 rate limit exceeded");
        }
        if (pkg.directory === "skills/hanging") {
          return await new Promise<string>(() => {
            // Never resolves; guarded by timeoutMs.
          });
        }
        return "fp-v2";
      },
    );
    installWindowMocks({
      api: { skill: { getRemoteGitPackageFingerprint } },
    });

    const skills = [
      createGitHubSkill({
        id: "ok-skill",
        source_directory: "skills/ok",
        source_url: "https://github.com/owner/repo/tree/main/skills/ok",
      }),
      createGitHubSkill({
        id: "err-skill",
        source_directory: "skills/error-403",
        source_url: "https://github.com/owner/repo/tree/main/skills/error-403",
      }),
      createGitHubSkill({
        id: "timeout-skill",
        source_directory: "skills/hanging",
        source_url: "https://github.com/owner/repo/tree/main/skills/hanging",
      }),
    ];

    const summary = await checkInstalledSkillsRemoteUpdatesBatch(
      skills,
      EMPTY_REGISTRY_STATE,
      { timeoutMs: 30 },
    );

    expect(summary.updatableIds).toEqual(["ok-skill"]);
    expect(summary.unavailableCount).toBe(2);
    expect(mergeSkillsWithUpdates(skills, new Set())).toEqual(
      new Set(["ok-skill"]),
    );
  });

  it("counts update-available and conflict, while excluding local-modified and baseline-missing", async () => {
    const getRemoteGitPackageFingerprint = vi.fn(
      async (pkg: { directory?: string }) => {
        if (pkg.directory === "skills/update-only") return "fp-v2";
        if (pkg.directory === "skills/conflict") return "fp-v2";
        if (pkg.directory === "skills/local-mod-only") return "fp-v1";
        return "fp-v1";
      },
    );
    const fetchRemoteContent = vi.fn().mockResolvedValue("# Remote content");
    installWindowMocks({
      api: {
        skill: {
          getRemoteGitPackageFingerprint,
          fetchRemoteContent,
        },
      },
    });

    const updateOnly = createGitHubSkill({
      id: "update-only",
      source_directory: "skills/update-only",
      source_url: "https://github.com/owner/repo/tree/main/skills/update-only",
      directory_fingerprint: "fp-v1",
      installed_directory_fingerprint: "fp-v1",
    });
    const conflict = createGitHubSkill({
      id: "conflict",
      source_directory: "skills/conflict",
      source_url: "https://github.com/owner/repo/tree/main/skills/conflict",
      directory_fingerprint: "fp-local-edit",
      installed_directory_fingerprint: "fp-v1",
    });
    const localModifiedOnly = createGitHubSkill({
      id: "local-mod-only",
      source_directory: "skills/local-mod-only",
      source_url: "https://github.com/owner/repo/tree/main/skills/local-mod-only",
      directory_fingerprint: "fp-local-edit",
      installed_directory_fingerprint: "fp-v1",
    });
    const baselineMissing = createSkillFixture({
      id: "baseline-missing",
      name: "baseline-missing",
      content_url: "https://example.com/skills/demo/SKILL.md",
      content: "# Different local text",
      instructions: "# Different local text",
      installed_content_hash: undefined,
      installed_directory_fingerprint: undefined,
    });

    const skills = [
      updateOnly,
      conflict,
      localModifiedOnly,
      baselineMissing,
    ];
    const summary = await checkInstalledSkillsRemoteUpdatesBatch(
      skills,
      EMPTY_REGISTRY_STATE,
    );

    expect(new Set(summary.updatableIds)).toEqual(
      new Set(["update-only", "conflict"]),
    );
    expect(mergeSkillsWithUpdates(skills, new Set())).toEqual(
      new Set(["update-only", "conflict"]),
    );
  });

  it("checks community share packages read-only and merges with catalog updates", async () => {
    const fetchPackageShareDetail = vi.fn(async (_kind: string, shareId: string) => ({
      shareId,
      kind: "skill" as const,
      version: shareId === "shareUpdated1" ? 3 : 1,
      title: "Shared Skill",
      description: "Desc",
      author: "Alice",
      license: "MIT" as const,
      visibility: "public" as const,
      tags: [],
      trust: "unreviewed" as const,
      shareUrl: `https://share.prompthub.example/s/${shareId}`,
      deepLinkUrl: `prompthub://share/skill/${shareId}`,
      payload: {
        kind: "skill" as const,
        sourceMode: "zip" as const,
        name: "shared",
        tags: [],
        fileCount: 2,
        totalBytes: 120,
      },
      uses: 10,
      likes: 2,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-02T00:00:00Z",
      existingImport: {
        assetId: shareId === "shareUpdated1" ? "cs-updated" : "cs-current",
        importedVersion: 1,
        hasUpdate: shareId === "shareUpdated1",
      },
    }));
    installWindowMocks({
      api: {
        communityShare: {
          fetchPackageShareDetail,
        },
      },
    });

    const communityUpdated = createSkillFixture({
      id: "cs-updated",
      name: "cs-updated",
      source_id: "community-share:skill:shareUpdated1",
      installed_version: "v1",
    });
    const communityCurrent = createSkillFixture({
      id: "cs-current",
      name: "cs-current",
      source_id: "community-share:skill:shareCurrent1",
      installed_version: "v1",
    });
    const catalogOnly = createSkillFixture({
      id: "catalog-only",
      name: "catalog-only",
      source_id: "builtin:catalog-only",
      installed_version: "1.0.0",
    });

    const summary = await checkInstalledSkillsRemoteUpdatesBatch(
      [communityUpdated, communityCurrent, catalogOnly],
      EMPTY_REGISTRY_STATE,
    );

    expect(summary.updatableIds).toEqual(["cs-updated"]);
    expect(
      mergeSkillsWithUpdates(
        [communityUpdated, communityCurrent, catalogOnly],
        new Set(["catalog-only"]),
      ),
    ).toEqual(new Set(["cs-updated", "catalog-only"]));
  });

  it("drops cached update immediately on markUpToDate, invalidate, detach, or baseline change", async () => {
    const remoteHash = await computeSkillContentHash("# Upstream v2");
    const fetchRemoteContent = vi.fn().mockResolvedValue("# Upstream v2");
    installWindowMocks({
      api: {
        skill: { fetchRemoteContent },
      },
    });

    const originalHash = await computeSkillContentHash("# Upstream v1");
    const skill = createSkillFixture({
      id: "url-skill",
      name: "url-skill",
      content_url: "https://example.com/url-skill/SKILL.md",
      content: "# Upstream v1",
      instructions: "# Upstream v1",
      installed_content_hash: originalHash,
    });

    const registryState: SkillBatchRegistryState = {
      registrySkills: [] as RegistrySkill[],
      remoteStoreEntries: {},
    };
    await checkInstalledSkillsRemoteUpdatesBatch([skill], registryState);
    expect(mergeSkillsWithUpdates([skill], new Set())).toEqual(
      new Set(["url-skill"]),
    );

    // Updating the baseline signature drops the stale updatable entry immediately.
    const updatedSkill: Skill = {
      ...skill,
      content: "# Upstream v2",
      instructions: "# Upstream v2",
      installed_content_hash: remoteHash,
    };
    expect(mergeSkillsWithUpdates([updatedSkill], new Set())).toEqual(new Set());

    // Mark up-to-date explicitly clears badge even before object replacement.
    markSkillUpToDateInRemoteUpdateCache(skill);
    expect(mergeSkillsWithUpdates([skill], new Set())).toEqual(new Set());

    // Re-populate and verify invalidate + detach.
    await checkInstalledSkillsRemoteUpdatesBatch([skill], registryState, {
      force: true,
    });
    expect(mergeSkillsWithUpdates([skill], new Set())).toEqual(
      new Set(["url-skill"]),
    );
    expect(
      mergeSkillsWithUpdates(
        [{ ...skill, source_binding_state: "detached" }],
        new Set(),
      ),
    ).toEqual(new Set());
    invalidateSkillRemoteUpdateCache(skill.id);
    expect(mergeSkillsWithUpdates([skill], new Set())).toEqual(new Set());
  });

  it("keeps true concurrency <= 3 when slow sources time out before settling", async () => {
    let active = 0;
    let peakActive = 0;
    const getRemoteGitPackageFingerprint = vi.fn(
      async (pkg: { directory?: string }) => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        try {
          if (pkg.directory?.startsWith("skills/slow-")) {
            await new Promise((resolve) => setTimeout(resolve, 90));
            return "fp-v2";
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (pkg.directory === "skills/err-403") {
            throw new Error("HTTP 403 rate limit exceeded");
          }
          return "fp-v2";
        } finally {
          active -= 1;
        }
      },
    );
    installWindowMocks({
      api: { skill: { getRemoteGitPackageFingerprint } },
    });

    const skills = [
      createGitHubSkill({
        id: "slow-1",
        source_directory: "skills/slow-1",
        source_url: "https://github.com/owner/repo/tree/main/skills/slow-1",
      }),
      createGitHubSkill({
        id: "slow-2",
        source_directory: "skills/slow-2",
        source_url: "https://github.com/owner/repo/tree/main/skills/slow-2",
      }),
      createGitHubSkill({
        id: "slow-3",
        source_directory: "skills/slow-3",
        source_url: "https://github.com/owner/repo/tree/main/skills/slow-3",
      }),
      createGitHubSkill({
        id: "fast-ok-1",
        source_directory: "skills/fast-ok-1",
        source_url: "https://github.com/owner/repo/tree/main/skills/fast-ok-1",
      }),
      createGitHubSkill({
        id: "fast-ok-2",
        source_directory: "skills/fast-ok-2",
        source_url: "https://github.com/owner/repo/tree/main/skills/fast-ok-2",
      }),
      createGitHubSkill({
        id: "err-403",
        source_directory: "skills/err-403",
        source_url: "https://github.com/owner/repo/tree/main/skills/err-403",
      }),
    ];

    const summary = await checkInstalledSkillsRemoteUpdatesBatch(
      skills,
      EMPTY_REGISTRY_STATE,
      { timeoutMs: 40 },
    );

    expect(peakActive).toBeLessThanOrEqual(3);
    expect(active).toBe(0);
    expect(new Set(summary.updatableIds)).toEqual(
      new Set(["fast-ok-1", "fast-ok-2"]),
    );
    expect(summary.unavailableCount).toBe(4);
  });

  it("shares the global concurrency semaphore (<= 3) across parallel non-overlapping batches", async () => {
    let active = 0;
    let peakActive = 0;
    const getRemoteGitPackageFingerprint = vi.fn(async () => {
      active += 1;
      peakActive = Math.max(peakActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return "fp-v2";
      } finally {
        active -= 1;
      }
    });
    installWindowMocks({
      api: { skill: { getRemoteGitPackageFingerprint } },
    });

    const batchA = Array.from({ length: 4 }, (_, index) =>
      createGitHubSkill({
        id: `batch-a-${index}`,
        source_directory: `skills/batch-a-${index}`,
        source_url: `https://github.com/owner/repo/tree/main/skills/batch-a-${index}`,
      }),
    );
    const batchB = Array.from({ length: 4 }, (_, index) =>
      createGitHubSkill({
        id: `batch-b-${index}`,
        source_directory: `skills/batch-b-${index}`,
        source_url: `https://github.com/owner/repo/tree/main/skills/batch-b-${index}`,
      }),
    );

    const [summaryA, summaryB] = await Promise.all([
      checkInstalledSkillsRemoteUpdatesBatch(batchA, EMPTY_REGISTRY_STATE),
      checkInstalledSkillsRemoteUpdatesBatch(batchB, EMPTY_REGISTRY_STATE),
    ]);

    expect(peakActive).toBeLessThanOrEqual(3);
    expect(active).toBe(0);
    expect(summaryA.updatableIds).toHaveLength(4);
    expect(summaryB.updatableIds).toHaveLength(4);
  });

  it("deduplicates concurrent remote fetches for different skills sharing the same normalized source", async () => {
    const getRemoteGitPackageFingerprint = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return "fp-v2";
    });
    const fetchPackageShareDetail = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        shareId: "shareSame0001",
        kind: "skill" as const,
        version: 2,
        title: "Shared Skill",
        description: "Desc",
        author: "Alice",
        license: "MIT" as const,
        visibility: "public" as const,
        tags: [],
        trust: "unreviewed" as const,
        shareUrl: "https://share.prompthub.example/s/shareSame0001",
        deepLinkUrl: "prompthub://share/skill/shareSame0001",
        payload: {
          kind: "skill" as const,
          sourceMode: "zip" as const,
          name: "shared",
          tags: [],
          fileCount: 1,
          totalBytes: 50,
        },
        uses: 1,
        likes: 1,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-02T00:00:00Z",
      };
    });
    installWindowMocks({
      api: {
        skill: { getRemoteGitPackageFingerprint },
        communityShare: { fetchPackageShareDetail },
      },
    });

    const ghOld = createGitHubSkill({
      id: "gh-copy-old",
      source_url: "https://github.com/owner/repo/tree/main/skills/shared",
      source_branch: "main",
      source_directory: "skills/shared",
      directory_fingerprint: "fp-v1",
      installed_directory_fingerprint: "fp-v1",
    });
    const ghLatest = createGitHubSkill({
      id: "gh-copy-latest",
      source_url: "https://github.com/owner/repo.git",
      source_branch: "main",
      source_directory: "/skills/shared/",
      directory_fingerprint: "fp-v2",
      installed_directory_fingerprint: "fp-v2",
    });
    const csOld = createSkillFixture({
      id: "cs-copy-old",
      name: "cs-copy-old",
      source_id: "community-share:skill:shareSame0001",
      installed_version: "v1",
    });
    const csLatest = createSkillFixture({
      id: "cs-copy-latest",
      name: "cs-copy-latest",
      source_id: "community-share:skill:shareSame0001",
      installed_version: "v2",
    });

    const summary = await checkInstalledSkillsRemoteUpdatesBatch(
      [ghOld, ghLatest, csOld, csLatest],
      EMPTY_REGISTRY_STATE,
    );

    expect(getRemoteGitPackageFingerprint).toHaveBeenCalledTimes(1);
    expect(fetchPackageShareDetail).toHaveBeenCalledTimes(1);
    expect(new Set(summary.updatableIds)).toEqual(
      new Set(["gh-copy-old", "cs-copy-old"]),
    );
  });

  it("counts baseline-missing entries separately in batch summary", async () => {
    const fetchRemoteContent = vi.fn().mockResolvedValue("# Remote content");
    installWindowMocks({
      api: { skill: { fetchRemoteContent } },
    });

    const missingBaselineSkill = createSkillFixture({
      id: "missing-baseline-url",
      name: "missing-baseline-url",
      content_url: "https://example.com/missing/SKILL.md",
      content: "# Local divergent content",
      instructions: "# Local divergent content",
      installed_content_hash: undefined,
      installed_directory_fingerprint: undefined,
    });

    const summary = await checkInstalledSkillsRemoteUpdatesBatch(
      [missingBaselineSkill],
      EMPTY_REGISTRY_STATE,
    );

    expect(summary.updatableIds).toEqual([]);
    expect(summary.unavailableCount).toBe(0);
    expect(summary.baselineMissingCount).toBe(1);
  });

  it("accurately classifies 4 content-url skills installed with package-fingerprint-v1 and supports legacy content-hash baselines", async () => {
    const v1Bodies: Record<string, string> = {
      "https://example.com/skills/nebula/SKILL.md":
        "---\nname: nebula-release-notes\n---\n\n# Nebula v1\n",
      "https://example.com/skills/aurora/SKILL.md":
        "---\nname: aurora-design-lint\n---\n\n# Aurora v1\n",
      "https://example.com/skills/orbit/SKILL.md":
        "---\nname: orbit-api-helper\n---\n\n# Orbit v1\n",
      "https://example.com/skills/comet/SKILL.md":
        "---\nname: comet-sql-review\n---\n\n# Comet v1\n",
      "https://example.com/skills/legacy/SKILL.md":
        "---\nname: legacy-content-only\n---\n\n# Legacy v1\n",
    };
    const remoteBodies: Record<string, string> = {
      "https://example.com/skills/nebula/SKILL.md":
        "---\nname: nebula-release-notes\n---\n\n# Nebula v2\n",
      "https://example.com/skills/aurora/SKILL.md":
        "---\nname: aurora-design-lint\n---\n\n# Aurora v2\n",
      "https://example.com/skills/orbit/SKILL.md":
        "---\nname: orbit-api-helper\n---\n\n# Orbit v1\n",
      "https://example.com/skills/comet/SKILL.md":
        "---\nname: comet-sql-review\n---\n\n# Comet v1\n",
      "https://example.com/skills/legacy/SKILL.md":
        "---\nname: legacy-content-only\n---\n\n# Legacy v1\n",
    };
    const localOrbitBody =
      "---\nname: orbit-api-helper\n---\n\n# Orbit local edit\n";

    const fetchRemoteContent = vi.fn(async (url: string) => remoteBodies[url]);
    installWindowMocks({
      api: { skill: { fetchRemoteContent } },
    });

    const makeModernContentUrlSkill = async (
      id: string,
      url: string,
      localContent: string,
    ): Promise<Skill> => {
      const v1 = v1Bodies[url];
      return createSkillFixture({
        id,
        name: id,
        source_url: "",
        content_url: url,
        content: localContent,
        instructions: localContent,
        installed_content_hash: await computeSkillContentHash(v1),
        installed_directory_fingerprint:
          computeSingleFileSkillPackageFingerprint(v1),
        directory_fingerprint:
          computeSingleFileSkillPackageFingerprint(localContent),
        fingerprint_algorithm: SKILL_PACKAGE_FINGERPRINT_ALGORITHM,
        source_binding_state: "bound",
      });
    };

    const nebula = await makeModernContentUrlSkill(
      "nebula-release-notes",
      "https://example.com/skills/nebula/SKILL.md",
      v1Bodies["https://example.com/skills/nebula/SKILL.md"],
    );
    const aurora = await makeModernContentUrlSkill(
      "aurora-design-lint",
      "https://example.com/skills/aurora/SKILL.md",
      v1Bodies["https://example.com/skills/aurora/SKILL.md"],
    );
    const orbit = await makeModernContentUrlSkill(
      "orbit-api-helper",
      "https://example.com/skills/orbit/SKILL.md",
      localOrbitBody,
    );
    const comet = await makeModernContentUrlSkill(
      "comet-sql-review",
      "https://example.com/skills/comet/SKILL.md",
      v1Bodies["https://example.com/skills/comet/SKILL.md"],
    );
    const legacy = createSkillFixture({
      id: "legacy-content-only",
      name: "legacy-content-only",
      source_url: "",
      content_url: "https://example.com/skills/legacy/SKILL.md",
      content: v1Bodies["https://example.com/skills/legacy/SKILL.md"],
      instructions: v1Bodies["https://example.com/skills/legacy/SKILL.md"],
      installed_content_hash: await computeSkillContentHash(
        v1Bodies["https://example.com/skills/legacy/SKILL.md"],
      ),
      installed_directory_fingerprint: undefined,
      directory_fingerprint: undefined,
      source_binding_state: "bound",
    });

    const skills = [nebula, aurora, orbit, comet, legacy];
    const summary = await checkInstalledSkillsRemoteUpdatesBatch(
      skills,
      EMPTY_REGISTRY_STATE,
    );

    expect(new Set(summary.updatableIds)).toEqual(
      new Set(["nebula-release-notes", "aurora-design-lint"]),
    );
    expect(mergeSkillsWithUpdates(skills, new Set())).toEqual(
      new Set(["nebula-release-notes", "aurora-design-lint"]),
    );
    expect(summary.unavailableCount).toBe(0);
    expect(summary.baselineMissingCount).toBe(0);
  });
});
