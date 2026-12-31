// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SKILL_PLATFORMS } from "@prompthub/shared/constants/platforms";
import { resolveSkillSameNameConflict } from "@prompthub/core/skills/distribution-self-heal";
import { describe, expect, it, vi } from "vitest";
import type { ResolveSkillSameNameConflictRequest } from "@prompthub/shared/types";
import {
  planSkillConflicts,
  resolveSkillConflicts,
  type ConflictProgress,
} from "../../../src/renderer/services/skill-conflict-batch";

const targets = ["claude", "cursor", "codex"].map((platformId) => ({
  platformId,
  skillId: "review",
}));
const all = new Set(targets.map((item) => item.platformId));

describe("same-name Skill batches", () => {
  it("takes only the checked IDs, deduplicates and rejects unrelated skills", () => {
    const plan = planSkillConflicts(
      [
        ...targets,
        targets[0],
        {
          skillId: "other",
          platformId: "another",
        },
      ],
      new Set(["claude", "codex", "another"]),
      new Map(),
      "use_library",
    );
    expect(plan.map((item) => item.platformId)).toEqual(["claude", "codex"]);
    expect(plan.every((item) => item.decision === "use_library")).toBe(true);
  });

  it("continues after a rejected write and retries only failed selected targets with their own decisions", async () => {
    const progress = new Map<string, ConflictProgress>();
    const resolve = vi.fn(
      async (request: ResolveSkillSameNameConflictRequest) => {
        if (request.platformId === "cursor") {
          throw new Error("Busy");
        }
        return request;
      },
    );
    const plan = planSkillConflicts(targets, all, progress, "use_library");
    const successes = await resolveSkillConflicts(
      plan,
      (id, state) => progress.set(id, state),
      resolve,
    );
    expect(successes.map((item) => item.platformId)).toEqual([
      "claude",
      "codex",
    ]);
    expect(progress.get("cursor")).toMatchObject({
      status: "failed",
      decision: "use_library",
    });
    expect(planSkillConflicts(targets, new Set(), progress, "retry")).toEqual(
      [],
    );
    expect(planSkillConflicts(targets, all, progress, "retry")).toEqual([
      plan[1],
    ]);
    expect(planSkillConflicts(targets, all, progress, "keep_agent")).toEqual([
      {
        ...targets[1],
        decision: "keep_agent",
      },
    ]);
  });

  it("retries mixed failures with the original decision for each Agent", async () => {
    const progress = new Map<string, ConflictProgress>();
    const failed = [
      {
        ...targets[0],
        decision: "keep_agent",
      },
      {
        ...targets[1],
        decision: "use_library",
      },
    ] as const;

    for (const { platformId, decision } of failed) {
      await resolveSkillConflicts(
        planSkillConflicts(targets, new Set([platformId]), progress, decision),
        (id, state) => progress.set(id, state),
        async () => {
          throw new Error("SKILL_PLATFORM:target-busy");
        },
      );
    }

    const retry = planSkillConflicts(targets, all, progress, "retry");
    expect(retry).toEqual(failed);
    const results = await resolveSkillConflicts(
      retry,
      (id, state) => progress.set(id, state),
      async (request) => request,
    );
    expect(results).toEqual(failed);
    expect(planSkillConflicts(targets, all, progress, "retry")).toEqual([]);
  });

  it("stops dispatching when the dialog no longer owns the batch", async () => {
    let active = true;
    const resolve = vi.fn(
      async (request: ResolveSkillSameNameConflictRequest) => {
        active = false;
        return request;
      },
    );
    await resolveSkillConflicts(
      planSkillConflicts(targets, all, new Map(), "keep_agent"),
      vi.fn(),
      resolve,
      () => active,
    );
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});

it("backs up and replaces only the two checked directories on disk", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ph-conflicts-"));
  const skill = {
    id: "review",
    name: "review",
  };
  const directory = (id: string) => path.join(root, id, skill.name);
  const file = (id: string) => path.join(directory(id), "SKILL.md");

  try {
    for (const target of targets) {
      await fs.mkdir(directory(target.platformId), { recursive: true });
      await fs.writeFile(file(target.platformId), target.platformId);
    }
    const plan = planSkillConflicts(
      targets,
      new Set(["claude", "codex"]),
      new Map(),
      "use_library",
    );
    const results = await resolveSkillConflicts(
      plan,
      vi.fn(),
      async ({ platformId, decision }) => {
        const platform = SKILL_PLATFORMS.find((item) => item.id === platformId);
        if (!platform) {
          throw new Error(platformId);
        }
        return resolveSkillSameNameConflict({
          skill,
          platform,
          decision,
          platformSkillsDir: path.join(root, platformId),
          backupsDir: path.join(root, "backups"),
          installLibrarySkill: async () => {
            await fs.mkdir(directory(platformId));
            await fs.writeFile(file(platformId), "library");
          },
        });
      },
    );
    expect(results.map((item) => item.platformId)).toEqual(["claude", "codex"]);
    for (const { platformId, backupPath } of results) {
      expect(backupPath).toBeTruthy();
      expect(
        await fs.readFile(path.join(backupPath ?? "", "SKILL.md"), "utf8"),
      ).toBe(platformId);
      expect(await fs.readFile(file(platformId), "utf8")).toBe("library");
    }
    expect(await fs.readFile(file("cursor"), "utf8")).toBe("cursor");
  } finally {
    await fs.rm(root, {
      recursive: true,
      force: true,
    });
  }
});
