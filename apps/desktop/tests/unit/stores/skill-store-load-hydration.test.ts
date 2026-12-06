import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Skill } from "@prompthub/shared/types";
import { useSkillStore } from "../../../src/renderer/stores/skill.store";
import { installWindowMocks } from "../../helpers/window";

function makeSkill(overrides: Partial<Skill> & { id: string; name: string }): Skill {
  return {
    protocol_type: "skill",
    tags: [],
    is_favorite: false,
    created_at: 1000,
    updated_at: 1000,
    local_repo_path: `/Users/test/skills/${overrides.id}/files`,
    ...overrides,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Skill store loadSkills fencing and post-scan search hydration", () => {
  beforeEach(() => {
    useSkillStore.setState({
      skills: [],
      selectedSkillId: null,
      isLoading: false,
      error: null,
      searchQuery: "",
      filterType: "all",
      filterTags: [],
      storeView: "my-skills",
      deployedSkillNames: new Set(),
      skillPlatformStatuses: {},
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("ignores stale out-of-order loadSkills responses so newer hydrated lists are never overwritten", async () => {
    const olderList = deferred<Skill[]>();
    const newerList = deferred<Skill[]>();
    let callCount = 0;

    const getAll = vi.fn((options?: { includeContent?: boolean }) => {
      if (options?.includeContent) {
        return Promise.resolve([
          makeSkill({
            id: "skill-new",
            name: "newer",
            content: "Hydrated body",
            instructions: "Hydrated body",
          }),
        ]);
      }
      callCount += 1;
      if (callCount === 1) {
        return olderList.promise;
      }
      return newerList.promise;
    });

    installWindowMocks({
      api: {
        skill: {
          getAll,
        },
      },
    });

    const firstLoad = useSkillStore.getState().loadSkills();
    const secondLoad = useSkillStore.getState().loadSkills();

    newerList.resolve([
      makeSkill({
        id: "skill-new",
        name: "newer",
        content: "Fresh hydrated body",
        instructions: "Fresh hydrated body",
      }),
    ]);
    await secondLoad;
    expect(useSkillStore.getState().skills.map((item) => item.id)).toEqual([
      "skill-new",
    ]);
    expect(useSkillStore.getState().skills[0].content).toBe(
      "Fresh hydrated body",
    );

    // Late resolution from the older request must not clobber newer skills or launch hydration.
    olderList.resolve([makeSkill({ id: "skill-old", name: "older" })]);
    await firstLoad;

    expect(useSkillStore.getState().skills.map((item) => item.id)).toEqual([
      "skill-new",
    ]);
    expect(useSkillStore.getState().skills[0].content).toBe(
      "Fresh hydrated body",
    );
    expect(
      getAll.mock.calls.filter((call) => call[0]?.includeContent === true),
    ).toHaveLength(0);
  });

  it("re-hydrates skill bodies after scanLocalSkills and importScannedSkills when searchQuery is non-empty", async () => {
    const lightScanned = makeSkill({
      id: "skill-scanned",
      name: "helper",
      description: "Generic summary",
      updated_at: 2000,
    });
    const hydratedScanned = makeSkill({
      id: "skill-scanned",
      name: "helper",
      description: "Generic summary",
      content: "Contains needle-keyword inside SKILL.md",
      instructions: "Contains needle-keyword inside SKILL.md",
      updated_at: 2000,
    });

    const getAll = vi.fn(async (options?: { includeContent?: boolean }) => {
      if (options?.includeContent) {
        return [hydratedScanned];
      }
      return [lightScanned];
    });
    const scanLocal = vi.fn(async () => ({ imported: 1, skipped: [] }));
    const runPackageOperation = vi.fn(async () => ({
      status: "completed" as const,
      operation: "install" as const,
      skill: lightScanned,
    }));

    installWindowMocks({
      api: {
        skill: {
          getAll,
          scanLocal,
          runPackageOperation,
        },
      },
    });

    useSkillStore.getState().setSearchQuery("needle-keyword");
    await useSkillStore.getState().scanLocalSkills();
    await vi.waitFor(() => {
      const visible = useSkillStore.getState().getFilteredSkills();
      expect(visible.map((item) => item.id)).toEqual(["skill-scanned"]);
    });

    // Also verify importScannedSkills keeps body-search matches alive.
    getAll.mockClear();
    await useSkillStore.getState().importScannedSkills(
      [
        {
          name: "helper",
          description: "Generic summary",
          author: "",
          tags: [],
          instructions: "Contains needle-keyword inside SKILL.md",
          filePath: "/Users/test/scanned/helper/SKILL.md",
          localPath: "/Users/test/scanned/helper",
          platforms: ["claude"],
        },
      ],
      undefined,
      "copy",
    );

    await vi.waitFor(() => {
      expect(
        getAll.mock.calls.some((call) => call[0]?.includeContent === true),
      ).toBe(true);
      const visible = useSkillStore.getState().getFilteredSkills();
      expect(visible.map((item) => item.id)).toEqual(["skill-scanned"]);
    });
  });
});
