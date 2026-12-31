import { describe, expect, it } from "vitest";
import type { SkillPackageSnapshot } from "@prompthub/shared/types";
import {
  buildSkillPackageDiff,
  getSkippedPreviewReferences,
} from "../../../src/renderer/services/skill-package-diff";

function snapshot(
  files: Array<Record<string, unknown>>,
  scope: "package" | "skill-md" = "package",
): SkillPackageSnapshot {
  return {
    content: "# Skill\n",
    directoryFingerprint: `${scope}-fingerprint`,
    scope,
    files,
  } as unknown as SkillPackageSnapshot;
}

describe("Skill package diff", () => {
  it("reports every added, modified, removed, and binary package file", () => {
    const result = buildSkillPackageDiff(
      snapshot([
        {
          path: "SKILL.md",
          kind: "text",
          sizeBytes: 8,
          contentHash: "skill-same",
          content: "# Skill\n",
        },
        {
          path: "references/guide.md",
          kind: "text",
          sizeBytes: 4,
          contentHash: "guide-old",
          content: "old\n",
        },
        {
          path: "templates/removed.txt",
          kind: "text",
          sizeBytes: 8,
          contentHash: "removed",
          content: "removed\n",
        },
        {
          path: "assets/icon.png",
          kind: "binary",
          sizeBytes: 2,
          contentHash: "binary-old",
        },
      ]),
      snapshot([
        {
          path: "SKILL.md",
          kind: "text",
          sizeBytes: 8,
          contentHash: "skill-same",
          content: "# Skill\n",
        },
        {
          path: "references/guide.md",
          kind: "text",
          sizeBytes: 4,
          contentHash: "guide-new",
          content: "new\n",
        },
        {
          path: "scripts/new.sh",
          kind: "text",
          sizeBytes: 8,
          contentHash: "added",
          content: "echo hi\n",
        },
        {
          path: "assets/icon.png",
          kind: "binary",
          sizeBytes: 3,
          contentHash: "binary-new",
        },
      ]),
    );

    expect(
      result.map(({ path, status, previewKind }) => ({
        path,
        status,
        previewKind,
      })),
    ).toEqual([
      { path: "assets/icon.png", status: "modified", previewKind: "binary" },
      {
        path: "references/guide.md",
        status: "modified",
        previewKind: "text",
      },
      { path: "scripts/new.sh", status: "added", previewKind: "text" },
      {
        path: "templates/removed.txt",
        status: "removed",
        previewKind: "text",
      },
    ]);
  });

  it("does not present unrelated local files as removed for SKILL.md-only sources", () => {
    const result = buildSkillPackageDiff(
      snapshot([
        {
          path: "SKILL.md",
          kind: "text",
          sizeBytes: 4,
          contentHash: "old",
          content: "old\n",
        },
        {
          path: "references/local.md",
          kind: "text",
          sizeBytes: 6,
          contentHash: "local",
          content: "local\n",
        },
      ]),
      snapshot(
        [
          {
            path: "SKILL.md",
            kind: "text",
            sizeBytes: 4,
            contentHash: "new",
            content: "new\n",
          },
        ],
        "skill-md",
      ),
    );

    expect(result.map((file) => file.path)).toEqual(["SKILL.md"]);
  });

  it("marks unavailable text payloads without losing the changed file", () => {
    const result = buildSkillPackageDiff(
      snapshot([
        {
          path: "large.txt",
          kind: "text",
          sizeBytes: 3_000_000,
          contentHash: "old",
          contentTruncated: true,
        },
      ]),
      snapshot([
        {
          path: "large.txt",
          kind: "text",
          sizeBytes: 4_000_000,
          contentHash: "new",
          contentTruncated: true,
        },
      ]),
    );

    expect(result[0]).toMatchObject({
      path: "large.txt",
      status: "modified",
      previewKind: "truncated",
    });
  });
});

describe("skipped update preview references", () => {
  it("reports a directly invoked omitted script without its input asset", () => {
    const remote = snapshot([
      {
        path: "scripts/a.sh",
        kind: "text",
        contentTruncated: true,
      },
      {
        path: "cover.png",
        kind: "binary",
      },
    ]);
    remote.content = "./scripts/a.sh cover.png";
    expect(getSkippedPreviewReferences(remote)).toEqual(["scripts/a.sh"]);
  });

  it("skips missing snapshots and unreferenced binary assets", () => {
    expect(getSkippedPreviewReferences(null)).toEqual([]);
    expect(getSkippedPreviewReferences(snapshot([]))).toEqual([]);
    expect(
      getSkippedPreviewReferences(
        snapshot([
          {
            path: "cover.png",
            kind: "binary",
          },
        ]),
      ),
    ).toEqual([]);
  });

  it("uses the complete entry point and skips only explicitly referenced omitted files", () => {
    const remote = snapshot([
      {
        path: "skill.md",
        kind: "text",
        contentTruncated: true,
      },
      {
        path: "assets/tool.bin",
        kind: "binary",
      },
      {
        path: "docs/steps.md",
        kind: "text",
        content: "bash ../assets/tool.bin",
      },
      {
        path: "manual.pdf",
        kind: "text",
        contentTruncated: true,
      },
      {
        path: "cover.png",
        kind: "binary",
      },
    ]);
    remote.content =
      "[Me](skill.md) [Read](manual.pdf?raw=1) ./resize.py cover.png";
    expect(getSkippedPreviewReferences(remote)).toEqual([
      "manual.pdf",
      "assets/tool.bin",
    ]);
  });
});
