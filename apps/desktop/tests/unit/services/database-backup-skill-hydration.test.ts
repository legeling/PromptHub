import { afterEach, describe, expect, it, vi } from "vitest";
import { exportDatabase } from "../../../src/renderer/services/database-backup";
import { installWindowMocks } from "../../helpers/window";

describe("database-backup skill content hydration failures", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fails export when on-demand skill.get(id) rejects instead of writing a body-less skill", async () => {
    installWindowMocks({
      api: {
        prompt: {
          getAll: vi.fn().mockResolvedValue([]),
        },
        folder: {
          getAll: vi.fn().mockResolvedValue([]),
        },
        skill: {
          getAll: vi.fn().mockResolvedValue([
            {
              id: "skill-light-1",
              name: "writer",
              protocol_type: "skill",
              local_repo_path: "/Users/test/skills/skill-light-1/files",
              tags: [],
              is_favorite: false,
              created_at: 1,
              updated_at: 1,
            },
          ]),
          get: vi.fn().mockRejectedValue(new Error("EACCES reading SKILL.md")),
          versionGetAll: vi.fn().mockResolvedValue([]),
          readFilesSnapshot: vi.fn().mockResolvedValue([]),
        },
      },
    });

    await expect(exportDatabase()).rejects.toThrow(
      "Backup export failed to read 1 skill records: skill content writer",
    );
  });

  it("fails export when on-demand skill.get(id) returns a skill without body content", async () => {
    installWindowMocks({
      api: {
        prompt: {
          getAll: vi.fn().mockResolvedValue([]),
        },
        folder: {
          getAll: vi.fn().mockResolvedValue([]),
        },
        skill: {
          getAll: vi.fn().mockResolvedValue([
            {
              id: "skill-light-2",
              name: "missing-body",
              protocol_type: "skill",
              local_repo_path: "/Users/test/skills/skill-light-2/files",
              tags: [],
              is_favorite: false,
              created_at: 1,
              updated_at: 1,
            },
          ]),
          get: vi.fn().mockResolvedValue({
            id: "skill-light-2",
            name: "missing-body",
            protocol_type: "skill",
            local_repo_path: "/Users/test/skills/skill-light-2/files",
            tags: [],
            is_favorite: false,
            created_at: 1,
            updated_at: 1,
          }),
          versionGetAll: vi.fn().mockResolvedValue([]),
          readFilesSnapshot: vi.fn().mockResolvedValue([]),
        },
      },
    });

    await expect(exportDatabase()).rejects.toThrow(
      "Backup export failed to read 1 skill records: skill content missing-body",
    );
  });
});
