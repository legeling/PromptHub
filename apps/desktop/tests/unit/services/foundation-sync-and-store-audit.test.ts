// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePromptStore } from "../../../src/renderer/stores/prompt.store";
import {
  computeHash,
  downloadSyncBackup,
  incrementalUploadSyncBackup,
  type RemoteSyncAdapter,
} from "../../../src/renderer/services/sync-backup-core";

const LEGACY_BACKUP_VERSION = "4.0";
const INITIAL_TIMESTAMP = "2026-01-01T00:00:00Z";
const SECOND_TIMESTAMP = "2026-01-01T00:01:00Z";
const LEGACY_PATH = "legacy";
const MANIFEST_PATH = "manifest";
const DATA_PATH = "data";
const IMAGES_PREFIX = "images/";
const VIDEOS_PREFIX = "videos/";
const INJECTED_NETWORK_ERROR = "injected network failure";
const SAMPLE_PROMPT_ID = "p";
const OLD_PROMPT_TITLE = "old";
const OLD_PROMPT_CONTENT = "old content";
const OLD_UPDATED_AT = "2026-01-01";
const NEW_PROMPT_TITLE = "new";
const NEW_PROMPT_CONTENT = "new content";
const NEW_UPDATED_AT = "2026-01-02";
const EMPTY_EXPORT_VERSION = 1;
const ZERO_COUNT = 0;
const PREVIOUS_PROMPT_COUNT = 1;
const PREVIOUS_PROMPT_ID = "preserved-prompt";

const mocks = vi.hoisted(() => {
  return {
    exportDatabase: vi.fn(),
    restoreFromBackup: vi.fn(),
    getAllPromptSummaries: vi.fn(),
    getPromptById: vi.fn(),
    getAllPrompts: vi.fn(),
    getAllFolders: vi.fn(),
    getCanonicalSettingsStateSnapshot: vi.fn(),
  };
});

vi.mock("../../../src/renderer/services/database", () => {
  return {
    getAllPrompts: (...args: unknown[]) => {
      return mocks.getAllPrompts(...args);
    },
    getAllFolders: (...args: unknown[]) => {
      return mocks.getAllFolders(...args);
    },
    getAllPromptSummaries: (...args: unknown[]) => {
      return mocks.getAllPromptSummaries(...args);
    },
    getPromptById: (...args: unknown[]) => {
      return mocks.getPromptById(...args);
    },
    listPromptRelations: async () => {
      return [];
    },
    listOutputFormatItems: async () => {
      return [];
    },
  };
});

vi.mock("../../../src/renderer/services/database-backup", () => {
  return {
    exportDatabase: (...args: unknown[]) => {
      return mocks.exportDatabase(...args);
    },
    restoreFromBackup: (...args: unknown[]) => {
      return mocks.restoreFromBackup(...args);
    },
  };
});

vi.mock("../../../src/renderer/services/webdav-save-sync", () => {
  return {
    scheduleAllSaveSync: () => {},
  };
});

vi.mock("../../../src/renderer/services/settings-snapshot", () => {
  return {
    getCanonicalSettingsStateSnapshot: (...args: unknown[]) => {
      return mocks.getCanonicalSettingsStateSnapshot(...args);
    },
    restoreAiConfigSnapshot: async () => {},
    restoreSettingsStateSnapshot: async () => {},
    SENSITIVE_SETTINGS_FIELDS: [],
  };
});

/**
 * 为隔离同步测试构造纯内存的远端对象存储适配器。
 *
 * @param remote 内存键值表，模拟远端文本对象存储
 * @returns 符合 RemoteSyncAdapter 契约的内存适配器
 * @throws {Error} 本构造器不主动抛出异常
 */
function createMemorySyncAdapter(remote: Map<string, string>): RemoteSyncAdapter {
  return {
    paths: {
      legacy: LEGACY_PATH,
      manifest: MANIFEST_PATH,
      data: DATA_PATH,
      image: (name: string) => {
        return `${IMAGES_PREFIX}${name}`;
      },
      video: (name: string) => {
        return `${VIDEOS_PREFIX}${name}`;
      },
    },
    async uploadText(key: string, value: string) {
      remote.set(key, value);
      return {
        success: true,
      };
    },
    async downloadText(key: string) {
      if (remote.has(key)) {
        return {
          success: true,
          data: remote.get(key),
        };
      }

      return {
        success: false,
        notFound: true,
      };
    },
  };
}

/**
 * 在 jsdom 测试环境中注入稳定的内存 Web Storage 替身，避免跨用例串扰。
 *
 * @returns 无返回值
 * @throws {Error} 当全局属性无法重定义时抛出异常
 */
function installMemoryStorage(): void {
  const entries = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return entries.size;
    },
    clear: () => {
      entries.clear();
    },
    getItem: (key: string) => {
      const value = entries.get(key);
      if (value === undefined) {
        return null;
      }

      return value;
    },
    key: (index: number) => {
      const keys = Array.from(entries.keys());
      const item = keys[index];
      if (item === undefined) {
        return null;
      }

      return item;
    },
    removeItem: (key: string) => {
      entries.delete(key);
    },
    setItem: (key: string, value: string) => {
      entries.set(key, String(value));
    },
  };

  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  installMemoryStorage();

  // 确保 WebCrypto 与桌面端真实 SHA-256 哈希计算行为一致。
  Object.defineProperty(globalThis, "crypto", {
    value: webcrypto,
    configurable: true,
  });

  mocks.exportDatabase.mockResolvedValue({
    version: EMPTY_EXPORT_VERSION,
    prompts: [],
    folders: [],
    versions: [],
  });
  mocks.restoreFromBackup.mockResolvedValue({
    prompts: PREVIOUS_PROMPT_COUNT,
    folders: ZERO_COUNT,
    versions: ZERO_COUNT,
  });
  mocks.getAllPrompts.mockResolvedValue([]);
  mocks.getAllFolders.mockResolvedValue([]);
  mocks.getCanonicalSettingsStateSnapshot.mockResolvedValue({});

  usePromptStore.setState({
    prompts: [],
    promptDetailCache: {},
    relations: [],
    outputFormatItems: [],
  });
});

describe("foundation renderer sync and store audit (A04-A06)", () => {
  it("A04: preserves the last valid remote backup when manifest publication fails", async () => {
    const previousPayload = JSON.stringify({
      version: LEGACY_BACKUP_VERSION,
      exportedAt: INITIAL_TIMESTAMP,
      prompts: [
        {
          id: PREVIOUS_PROMPT_ID,
          title: OLD_PROMPT_TITLE,
          userPrompt: OLD_PROMPT_CONTENT,
          updatedAt: OLD_UPDATED_AT,
        },
      ],
      folders: [],
      versions: [],
    });
    const previousManifest = JSON.stringify({
      version: LEGACY_BACKUP_VERSION,
      createdAt: INITIAL_TIMESTAMP,
      updatedAt: INITIAL_TIMESTAMP,
      dataHash: await computeHash(previousPayload),
      images: {},
      videos: {},
      encrypted: false,
    });
    const remote = new Map<string, string>([
      [DATA_PATH, previousPayload],
      [MANIFEST_PATH, previousManifest],
    ]);
    const adapter = createMemorySyncAdapter(remote);
    const originalUpload = adapter.uploadText;
    let manifestUploadAttempted = false;

    // 返回与旧远端快照语义不同的本地备份，确保测试真实走完新数据对象上传并在 manifest 切换点注入失败。
    mocks.exportDatabase.mockResolvedValueOnce({
      version: EMPTY_EXPORT_VERSION,
      prompts: [
        {
          id: SAMPLE_PROMPT_ID,
          title: NEW_PROMPT_TITLE,
          userPrompt: NEW_PROMPT_CONTENT,
          updatedAt: NEW_UPDATED_AT,
        },
      ],
      folders: [],
      versions: [],
    });

    adapter.uploadText = async (key: string, value: string) => {
      if (key === MANIFEST_PATH) {
        manifestUploadAttempted = true;
        return {
          success: false,
          error: INJECTED_NETWORK_ERROR,
        };
      }

      return originalUpload(key, value);
    };

    const uploadOutcome = await incrementalUploadSyncBackup(adapter, {
      includeImages: false,
    });
    expect(manifestUploadAttempted).toBe(true);
    expect(uploadOutcome.success).toBe(false);

    const downloadOutcome = await downloadSyncBackup(adapter);
    expect(downloadOutcome.success).toBe(true);
    expect(mocks.restoreFromBackup).toHaveBeenCalledTimes(PREVIOUS_PROMPT_COUNT);

    const restoredBackup = mocks.restoreFromBackup.mock.calls[0]?.[0] as {
      prompts?: Array<{
        id: string;
        title: string;
        userPrompt: string;
      }>;
    };
    expect(restoredBackup.prompts).toHaveLength(PREVIOUS_PROMPT_COUNT);
    expect(restoredBackup.prompts?.[0]?.id).toBe(PREVIOUS_PROMPT_ID);
    expect(restoredBackup.prompts?.[0]?.title).toBe(OLD_PROMPT_TITLE);
    expect(restoredBackup.prompts?.[0]?.userPrompt).toBe(OLD_PROMPT_CONTENT);
  });

  it("A05: skips uploading a new data payload when local inventory is unchanged", async () => {
    const remote = new Map<string, string>();
    const adapter = createMemorySyncAdapter(remote);
    const uploadedKeys: string[] = [];
    const originalUpload = adapter.uploadText;

    adapter.uploadText = async (key: string, value: string) => {
      uploadedKeys.push(key);
      return originalUpload(key, value);
    };

    vi.useFakeTimers();

    try {
      vi.setSystemTime(new Date(INITIAL_TIMESTAMP));
      const firstUpload = await incrementalUploadSyncBackup(adapter, {
        includeImages: false,
      });
      expect(firstUpload.success).toBe(true);

      const uploadCountAfterFirst = uploadedKeys.length;
      const manifestAfterFirst = remote.get(MANIFEST_PATH);

      vi.setSystemTime(new Date(SECOND_TIMESTAMP));
      const secondUpload = await incrementalUploadSyncBackup(adapter, {
        includeImages: false,
      });
      expect(secondUpload.success).toBe(true);
      expect(uploadedKeys.length).toBe(uploadCountAfterFirst);
      expect(remote.get(MANIFEST_PATH)).toBe(manifestAfterFirst);
    } finally {
      vi.useRealTimers();
    }
  });

  it("A06: invalidates stale prompt detail cache when fetchPrompts refreshes summaries", async () => {
    mocks.getPromptById.mockResolvedValue({
      id: SAMPLE_PROMPT_ID,
      title: OLD_PROMPT_TITLE,
      userPrompt: OLD_PROMPT_CONTENT,
      updatedAt: OLD_UPDATED_AT,
    });

    await usePromptStore.getState().getPromptDetail(SAMPLE_PROMPT_ID);

    mocks.getPromptById.mockResolvedValue({
      id: SAMPLE_PROMPT_ID,
      title: NEW_PROMPT_TITLE,
      userPrompt: NEW_PROMPT_CONTENT,
      updatedAt: NEW_UPDATED_AT,
    });
    mocks.getAllPromptSummaries.mockResolvedValue([
      {
        id: SAMPLE_PROMPT_ID,
        title: NEW_PROMPT_TITLE,
        updatedAt: NEW_UPDATED_AT,
      },
    ]);

    await usePromptStore.getState().fetchPrompts();

    expect(usePromptStore.getState().prompts[0]?.title).toBe(NEW_PROMPT_TITLE);

    const refreshedDetail = await usePromptStore
      .getState()
      .getPromptDetail(SAMPLE_PROMPT_ID);
    expect(refreshedDetail?.userPrompt).toBe(NEW_PROMPT_CONTENT);
  });

  // 说明（A07 延后跟踪）：本地记录删空后防止自动同步把旧远端快照误判为新数据的删除墓碑
  // （tombstone）能力尚未落地，本文件不伪造通过断言也不保留常红用例，待同步删除墓碑专项补齐。
});
