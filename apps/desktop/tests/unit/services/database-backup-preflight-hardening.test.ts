import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";

import type { Prompt } from "@prompthub/shared/types";
import {
  BACKUP_ERROR_CANCELED,
  BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
  BackupExportError,
  RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
  formatBackupExportError,
} from "../../../src/renderer/services/backup-export-errors";
import {
  downloadBackup,
  downloadSelectiveExport,
} from "../../../src/renderer/services/database-backup";
import {
  getAllFolders,
  getAllPrompts,
  listOutputFormatItems,
  listPromptRelations,
} from "../../../src/renderer/services/database";
import { installWindowMocks } from "../../helpers/window";

const BYTES_PER_MIB = 1024 * 1024;
const ONE_BYTE = 1;
const THREE_HUNDRED_MIB = 300 * BYTES_PER_MIB;
const NEGATIVE_SIZE = -10;

vi.mock("../../../src/renderer/services/database", () => ({
  getAllPrompts: vi.fn(),
  getAllFolders: vi.fn(),
  listPromptRelations: vi.fn(),
  listOutputFormatItems: vi.fn(),
  getDatabaseInfo: vi.fn(),
}));

function buildPrompt(id: string, images: string[]): Prompt {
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
    videos: [],
    isFavorite: false,
    isPinned: false,
    usageCount: 0,
    version: 1,
    currentVersion: 1,
    promptType: "text",
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
  };
}

describe("Renderer backup preflight fail-closed hardening and cancel semantics", () => {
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

  it("blocks base64 read when first probe returns 1 B and pre-read re-probe grows to 300 MiB", async () => {
    const readImageBase64 = vi.fn().mockResolvedValue("base64-payload");
    const getImageSize = vi
      .fn()
      .mockResolvedValueOnce(ONE_BYTE)
      .mockResolvedValueOnce(THREE_HUNDRED_MIB);

    vi.mocked(getAllPrompts).mockResolvedValue([
      buildPrompt("p1", ["growing.png"]),
    ]);
    installWindowMocks({
      electron: {
        getImageSize,
        readImageBase64,
      },
    });

    await expect(downloadBackup()).rejects.toMatchObject({
      name: "BackupExportError",
      code: BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
      mediaBytes: THREE_HUNDRED_MIB,
      maxBytes: RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
    });
    expect(getImageSize).toHaveBeenCalledTimes(2);
    expect(readImageBase64).not.toHaveBeenCalled();
  });

  it("fails closed when size probe returns invalid/negative values, throws, or is unavailable", async () => {
    const readImageBase64 = vi.fn().mockResolvedValue("base64-payload");
    vi.mocked(getAllPrompts).mockResolvedValue([
      buildPrompt("p1", ["probe-bad.png"]),
    ]);

    installWindowMocks({
      electron: {
        getImageSize: vi.fn().mockResolvedValue(NEGATIVE_SIZE),
        readImageBase64,
      },
    });
    await expect(downloadBackup()).rejects.toThrow(
      /Failed to determine valid image size/i,
    );
    expect(readImageBase64).not.toHaveBeenCalled();

    installWindowMocks({
      electron: {
        getImageSize: vi.fn().mockResolvedValue(null),
        readImageBase64,
      },
    });
    await expect(downloadBackup()).rejects.toThrow(
      /Failed to determine valid image size/i,
    );
    expect(readImageBase64).not.toHaveBeenCalled();

    installWindowMocks({
      electron: {
        getImageSize: vi.fn().mockRejectedValue(new Error("stat failed")),
        readImageBase64,
      },
    });
    await expect(downloadBackup()).rejects.toThrow("stat failed");
    expect(readImageBase64).not.toHaveBeenCalled();

    installWindowMocks({
      electron: {
        getImageSize: undefined,
        readImageBase64,
      },
    });
    await expect(downloadBackup()).rejects.toThrow(
      /Media size probe API is unavailable/i,
    );
    expect(readImageBase64).not.toHaveBeenCalled();
  });

  it("throws BACKUP_EXPORT_CANCELED when selective ZIP export save dialog is canceled", async () => {
    vi.mocked(getAllPrompts).mockResolvedValue([]);
    installWindowMocks({
      electron: {
        exportZip: vi.fn().mockResolvedValue({ canceled: true }),
      },
    });

    await expect(
      downloadSelectiveExport({
        prompts: true,
        folders: true,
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
      name: "BackupExportError",
      code: BACKUP_ERROR_CANCELED,
    });
  });

  it("uses Web-specific guidance when workspaceSnapshot is unavailable", () => {
    const fakeT = ((key: string, params?: Record<string, unknown>) => {
      if (params) {
        return `${key}:${JSON.stringify(params)}`;
      }
      return key;
    }) as unknown as TFunction;

    const limitError = new BackupExportError("too large", {
      code: BACKUP_ERROR_RENDERER_MEDIA_LIMIT,
      mediaBytes: THREE_HUNDRED_MIB,
      maxBytes: RENDERER_BASE64_EXPORT_MAX_MEDIA_BYTES,
    });

    installWindowMocks({
      electron: {
        workspaceSnapshot: undefined,
      },
    });
    const webResult = formatBackupExportError(limitError, fakeT);
    expect(webResult.detail).toContain("settings.backupErrorMediaTooLargeWebDesc");

    installWindowMocks({
      electron: {
        workspaceSnapshot: vi.fn(),
      },
    });
    const desktopResult = formatBackupExportError(limitError, fakeT);
    expect(desktopResult.detail).toContain("settings.backupErrorMediaTooLargeDesc");
  });
});
