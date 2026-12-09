import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Prompt } from "@prompthub/shared/types";
import {
  BACKUP_ERROR_INSUFFICIENT_DISK_SPACE,
  BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
  BackupExportError,
  RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
} from "../../../src/renderer/services/backup-export-errors";
import {
  downloadBackup,
  downloadCompressedBackup,
  downloadSelectiveExport,
  exportDatabase,
} from "../../../src/renderer/services/database-backup";
import { runFullExportBackup } from "../../../src/renderer/services/backup-orchestrator";
import {
  getAllFolders,
  getAllPrompts,
  listOutputFormatItems,
  listPromptRelations,
} from "../../../src/renderer/services/database";
import { installWindowMocks } from "../../helpers/window";

const BYTES_PER_MIB = 1024 * 1024;
const ONE_HUNDRED_FORTY_MIB = 140 * BYTES_PER_MIB;
const ONE_HUNDRED_TWENTY_MIB = 120 * BYTES_PER_MIB;
const ONE_HUNDRED_MIB = 100 * BYTES_PER_MIB;

vi.mock("../../../src/renderer/services/database", () => ({
  getAllPrompts: vi.fn(),
  getAllFolders: vi.fn().mockResolvedValue([]),
  listPromptRelations: vi.fn().mockResolvedValue([]),
  listOutputFormatItems: vi.fn().mockResolvedValue([]),
  getDatabaseInfo: vi.fn(),
}));

vi.mock("../../../src/renderer/services/backup-status", () => ({
  recordManualBackup: vi.fn().mockResolvedValue({
    lastManualBackupAt: "2026-12-09T00:00:00.000Z",
    lastManualBackupVersion: "0.6.5",
  }),
}));

function buildPromptWithMedia(
  id: string,
  images: string[],
  videos: string[] = [],
): Prompt {
  return {
    id,
    title: `Prompt ${id}`,
    description: "",
    systemPrompt: "",
    userPrompt: "Body",
    variables: [],
    folderId: null,
    tags: [],
    images,
    videos,
    isFavorite: false,
    isPinned: false,
    usageCount: 0,
    version: 1,
    currentVersion: 1,
    promptType: "text",
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
  };
}

describe("Renderer backup media preflight and full export orchestrator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAllFolders).mockResolvedValue([]);
    vi.mocked(listPromptRelations).mockResolvedValue([]);
    vi.mocked(listOutputFormatItems).mockResolvedValue([]);
    installWindowMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks JSON and PHUB export before reading base64 when total media exceeds 256 MiB", async () => {
    const readImageBase64 = vi.fn().mockResolvedValue("base64-data");
    const readVideoBase64 = vi.fn().mockResolvedValue("base64-video");
    const getImageSize = vi.fn(async (name: string) => {
      if (name === "large-a.png") {
        return ONE_HUNDRED_FORTY_MIB;
      }
      if (name === "large-b.png") {
        return ONE_HUNDRED_TWENTY_MIB;
      }
      return 0;
    });

    vi.mocked(getAllPrompts).mockResolvedValue([
      buildPromptWithMedia("p1", ["large-a.png"]),
      buildPromptWithMedia("p2", ["large-b.png"]),
    ]);

    installWindowMocks({
      electron: {
        getImageSize,
        readImageBase64,
        readVideoBase64,
        exportZip: undefined,
      },
    });

    await expect(downloadBackup()).rejects.toMatchObject({
      name: "BackupExportError",
      code: BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
      mediaBytes: ONE_HUNDRED_FORTY_MIB + ONE_HUNDRED_TWENTY_MIB,
      maxBytes: RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
    });
    expect(readImageBase64).not.toHaveBeenCalled();

    await expect(downloadCompressedBackup()).rejects.toMatchObject({
      code: BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
    });
    expect(readImageBase64).not.toHaveBeenCalled();

    await expect(
      downloadSelectiveExport({
        prompts: true,
        folders: false,
        versions: false,
        images: true,
        videos: false,
        aiConfig: false,
        settings: false,
        rules: false,
        skills: false,
        mcp: false,
        plugins: false,
        agents: false,
      }),
    ).rejects.toMatchObject({
      code: BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
    });
    expect(readImageBase64).not.toHaveBeenCalled();
    expect(readVideoBase64).not.toHaveBeenCalled();
  });

  it("deduplicates repeated image references and allows export when total stays within 256 MiB", async () => {
    const readImageBase64 = vi.fn().mockResolvedValue("aW1hZ2U=");
    const getImageSize = vi.fn().mockResolvedValue(ONE_HUNDRED_FORTY_MIB);

    vi.mocked(getAllPrompts).mockResolvedValue([
      buildPromptWithMedia("p1", ["shared.png"]),
      buildPromptWithMedia("p2", ["shared.png"]),
    ]);

    installWindowMocks({
      electron: {
        getImageSize,
        readImageBase64,
      },
    });

    const backup = await exportDatabase({
      enforceRendererMediaLimit: true,
      skipVideoContent: true,
      skipSkillFileContent: true,
      skipPluginAssetFileContent: true,
      skipPluginPackageContent: true,
      skipAgentManagement: true,
    });

    expect(readImageBase64).toHaveBeenCalledTimes(1);
    expect(backup.images).toEqual({ "shared.png": "aW1hZ2U=" });
  });

  it("accounts for combined image and video size during renderer preflight", async () => {
    const readImageBase64 = vi.fn().mockResolvedValue("aW1hZ2U=");
    const readVideoBase64 = vi.fn().mockResolvedValue("dmlkZW8=");
    const getImageSize = vi.fn().mockResolvedValue(ONE_HUNDRED_FORTY_MIB);
    const getVideoSize = vi.fn().mockResolvedValue(ONE_HUNDRED_TWENTY_MIB);

    vi.mocked(getAllPrompts).mockResolvedValue([
      buildPromptWithMedia("p1", ["cover.png"], ["clip.mp4"]),
    ]);

    installWindowMocks({
      electron: {
        getImageSize,
        getVideoSize,
        readImageBase64,
        readVideoBase64,
      },
    });

    await expect(
      exportDatabase({ enforceRendererMediaLimit: true }),
    ).rejects.toBeInstanceOf(BackupExportError);
    expect(readImageBase64).not.toHaveBeenCalled();
    expect(readVideoBase64).not.toHaveBeenCalled();
  });

  it("skips media preflight when media content collection is disabled", async () => {
    const getImageSize = vi.fn().mockResolvedValue(ONE_HUNDRED_MIB * 4);
    vi.mocked(getAllPrompts).mockResolvedValue([
      buildPromptWithMedia("p1", ["huge.png"]),
    ]);

    installWindowMocks({
      electron: {
        getImageSize,
      },
    });

    const backup = await exportDatabase({
      enforceRendererMediaLimit: true,
      skipImageContent: true,
      skipVideoContent: true,
      skipSkillFileContent: true,
      skipPluginAssetFileContent: true,
      skipPluginPackageContent: true,
      skipAgentManagement: true,
    });

    expect(getImageSize).not.toHaveBeenCalled();
    expect(backup.images).toBeUndefined();
  });

  it("forwards includeMedia: false and propagates snapshot errorCode from main process", async () => {
    const workspaceSnapshot = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        filePath: "/tmp/prompthub-backup-no-media.zip",
        includeMedia: false,
      })
      .mockResolvedValueOnce({
        success: false,
        error:
          "Insufficient disk space for backup (destination): requires 4.00 GiB, available 1.00 GiB (short by 3.00 GiB).",
        errorCode: BACKUP_ERROR_INSUFFICIENT_DISK_SPACE,
      });

    installWindowMocks({
      electron: {
        workspaceSnapshot,
      },
    });

    await runFullExportBackup({
      currentVersion: "0.6.5",
      recordManualBackup: true,
      includeMedia: false,
    });
    expect(workspaceSnapshot).toHaveBeenNthCalledWith(1, {
      action: "export",
      includeMedia: false,
    });

    await expect(
      runFullExportBackup({
        currentVersion: "0.6.5",
        recordManualBackup: true,
        includeMedia: true,
      }),
    ).rejects.toMatchObject({
      name: "BackupExportError",
      code: BACKUP_ERROR_INSUFFICIENT_DISK_SPACE,
    });
  });
});
