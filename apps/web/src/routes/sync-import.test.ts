import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "@prompthub/shared";
import { buildRemotePayload } from "./sync.test-fixtures";
import {
  SYNC_ROUTE_TEST_TIMEOUT,
  authHeaders,
  createFolder,
  createPrompt,
  createSkill,
  createTestApp,
  ensureTestMediaDir,
  registerUser,
  setupSyncRouteTestLifecycle,
} from "./sync.test-helpers";

describe("web sync import merge and settings", () => {
  setupSyncRouteTestLifecycle();

  it(
    "keeps newer remote items while merging incoming desktop payload additions",
    async () => {
      const dataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "prompthub-web-sync-merge-"),
      );

      try {
        const app = await createTestApp(dataDir);
        const { payload: registerPayload } = await registerUser(
          app,
          "mergeowner",
          "debugpass001",
        );
        const token = registerPayload.data.accessToken;

        const folderResponse = await createFolder(app, token, {
          name: "Remote Folder",
        });
        const folderBody = (await folderResponse.json()) as {
          data: { id: string };
        };
        const remoteFolderId = folderBody.data.id;

        const promptResponse = await createPrompt(app, token, {
          title: "Remote Newer Prompt",
          userPrompt: "remote newer",
          folderId: remoteFolderId,
        });
        expect(promptResponse.status).toBe(201);
        const promptBody = (await promptResponse.json()) as {
          data: { id: string };
        };

        const skillResponse = await createSkill(app, token, {
          name: "remote-newer-skill",
          content: "echo remote newer",
        });
        expect(skillResponse.status).toBe(201);
        const skillBody = (await skillResponse.json()) as {
          data: { id: string };
        };

        const importResponse = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(token),
            body: JSON.stringify({
              payload: {
                version: "desktop-backup-v1",
                exportedAt: "2026-04-16T02:00:00.000Z",
                prompts: [
                  {
                    id: promptBody.data.id,
                    title: "Remote Older Prompt",
                    userPrompt: "desktop older",
                    variables: [],
                    tags: ["desktop"],
                    folderId: remoteFolderId,
                    isFavorite: false,
                    isPinned: false,
                    version: 1,
                    currentVersion: 1,
                    usageCount: 0,
                    createdAt: "2026-04-16T01:00:00.000Z",
                    updatedAt: "2026-04-16T01:00:00.000Z",
                  },
                  {
                    id: "desktop-added-prompt",
                    title: "Desktop Added Prompt",
                    userPrompt: "desktop new",
                    variables: [],
                    tags: ["desktop"],
                    folderId: remoteFolderId,
                    isFavorite: false,
                    isPinned: false,
                    version: 1,
                    currentVersion: 1,
                    usageCount: 0,
                    createdAt: "2026-04-16T02:00:00.000Z",
                    updatedAt: "2026-04-16T02:00:00.000Z",
                  },
                ],
                promptVersions: [],
                folders: [
                  {
                    id: remoteFolderId,
                    name: "Remote Folder Older Copy",
                    order: 0,
                    createdAt: "2026-04-16T01:00:00.000Z",
                    updatedAt: "2026-04-16T01:00:00.000Z",
                  },
                ],
                skills: [
                  {
                    id: skillBody.data.id,
                    name: "remote-newer-skill",
                    content: "echo desktop older",
                    instructions: "echo desktop older",
                    protocol_type: "skill",
                    is_favorite: false,
                    created_at: 1,
                    updated_at: 1,
                  },
                  {
                    id: "desktop-added-skill",
                    name: "desktop-added-skill",
                    content: "echo desktop new",
                    instructions: "echo desktop new",
                    protocol_type: "skill",
                    is_favorite: false,
                    created_at: 2,
                    updated_at: 2,
                  },
                ],
                skillVersions: [],
                settings: {
                  theme: "dark",
                  language: "en",
                  autoSave: true,
                  customPlatformRootPaths: {},
                  customSkillPlatformPaths: {},
                  sync: {
                    enabled: false,
                    provider: "manual",
                    autoSync: false,
                  },
                },
                settingsUpdatedAt: "2026-04-16T02:00:00.000Z",
              },
            }),
          }),
        );
        expect(importResponse.status).toBe(200);

        const dataResponse = await app.request(
          new Request("http://local/api/sync/data", {
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        expect(dataResponse.status).toBe(200);
        const dataBody = (await dataResponse.json()) as {
          data: {
            prompts: Array<{ id: string; title: string; userPrompt: string }>;
            folders: Array<{ id: string; name: string }>;
            skills: Array<{ id: string; name: string; content?: string }>;
          };
        };

        expect(dataBody.data.prompts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: promptBody.data.id,
              title: "Remote Newer Prompt",
              userPrompt: "remote newer",
            }),
            expect.objectContaining({
              id: "desktop-added-prompt",
              title: "Desktop Added Prompt",
            }),
          ]),
        );
        expect(dataBody.data.folders).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: remoteFolderId,
              name: "Remote Folder",
            }),
          ]),
        );
        expect(dataBody.data.skills).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: skillBody.data.id,
              name: "remote-newer-skill",
              content: "echo remote newer",
            }),
            expect.objectContaining({
              id: "desktop-added-skill",
              name: "desktop-added-skill",
            }),
          ]),
        );
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
    SYNC_ROUTE_TEST_TIMEOUT,
  );

  it(
    "accepts PromptHub envelopes on sync data import and normalizes desktop settings snapshots",
    async () => {
      const dataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "prompthub-web-sync-envelope-"),
      );

      try {
        const app = await createTestApp(dataDir);
        const { payload: registerPayload } = await registerUser(
          app,
          "envelopesync",
          "debugpass001",
        );
        const token = registerPayload.data.accessToken;

        const importResponse = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(token),
            body: JSON.stringify({
              payload: {
                kind: "prompthub-export",
                exportedAt: "2099-01-01T00:00:00.000Z",
                payload: {
                  ...buildRemotePayload(),
                  version: 1,
                  settings: {
                    state: {
                      themeMode: "dark",
                      language: "fr",
                      autoSave: false,
                      customPlatformRootPaths: {
                        claude: "/tmp/envelope-sync-root",
                      },
                    },
                  },
                  settingsUpdatedAt: "2099-01-01T00:00:00.000Z",
                  images: {
                    "remote-image.png": Buffer.from(
                      "envelope-sync-image",
                    ).toString("base64"),
                  },
                  videos: {
                    "remote-video.mp4": Buffer.from(
                      "envelope-sync-video",
                    ).toString("base64"),
                  },
                },
              },
            }),
          }),
        );

        expect(importResponse.status).toBe(200);
        const importBody = (await importResponse.json()) as {
          data: {
            ok: boolean;
            promptsImported: number;
            foldersImported: number;
            skillsImported: number;
            settingsUpdated: boolean;
          };
        };
        expect(importBody.data.ok).toBe(true);
        expect(importBody.data.promptsImported).toBe(1);
        expect(importBody.data.foldersImported).toBe(2);
        expect(importBody.data.skillsImported).toBe(1);
        expect(importBody.data.settingsUpdated).toBe(true);

        const dataResponse = await app.request(
          new Request("http://local/api/sync/data", {
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        expect(dataResponse.status).toBe(200);

        const dataBody = (await dataResponse.json()) as {
          data: {
            prompts: Array<{
              title: string;
              images?: string[];
              videos?: string[];
            }>;
            settings: {
              theme: string;
              language: string;
              autoSave: boolean;
              customPlatformRootPaths?: Record<string, string>;
            };
          };
        };

        expect(dataBody.data.prompts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              title: "Remote Prompt",
              images: ["remote-image.png"],
              videos: ["remote-video.mp4"],
            }),
          ]),
        );
        expect(dataBody.data.settings).toEqual(
          expect.objectContaining({
            theme: "dark",
            language: "fr",
            autoSave: false,
            customPlatformRootPaths: {
              claude: "/tmp/envelope-sync-root",
            },
          }),
        );
        expect(
          fs.existsSync(
            path.join(
              ensureTestMediaDir(
                dataDir,
                registerPayload.data.user.id,
                "images",
              ),
              "remote-image.png",
            ),
          ),
        ).toBe(true);
        expect(
          fs.existsSync(
            path.join(
              ensureTestMediaDir(
                dataDir,
                registerPayload.data.user.id,
                "videos",
              ),
              "remote-video.mp4",
            ),
          ),
        ).toBe(true);
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
    SYNC_ROUTE_TEST_TIMEOUT,
  );

  it(
    "fills missing settings with shared defaults during sync import",
    async () => {
      const dataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "prompthub-web-sync-default-settings-"),
      );

      try {
        const app = await createTestApp(dataDir);
        const { payload: registerPayload } = await registerUser(
          app,
          "syncdefaultowner",
          "debugpass001",
        );
        const token = registerPayload.data.accessToken;

        const importResponse = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(token),
            body: JSON.stringify({
              payload: {
                version: "web-backup-v2",
                exportedAt: "2026-04-21T00:00:00.000Z",
                prompts: [],
                promptVersions: [],
                folders: [],
                skills: [],
                skillVersions: [],
              },
            }),
          }),
        );

        expect(importResponse.status).toBe(200);

        const dataResponse = await app.request(
          new Request("http://local/api/sync/data", {
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        expect(dataResponse.status).toBe(200);

        const dataBody = (await dataResponse.json()) as {
          data: {
            settings: {
              theme: string;
              language: string;
              autoSave: boolean;
            };
          };
        };

        expect(dataBody.data.settings).toEqual(
          expect.objectContaining({
            theme: DEFAULT_SETTINGS.theme,
            language: DEFAULT_SETTINGS.language,
            autoSave: DEFAULT_SETTINGS.autoSave,
          }),
        );
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
    SYNC_ROUTE_TEST_TIMEOUT,
  );

  it(
    "rejects sync imports with insecure WebDAV settings endpoints",
    async () => {
      const dataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "prompthub-web-sync-settings-boundary-"),
      );

      try {
        const app = await createTestApp(dataDir);
        const { payload: registerPayload } = await registerUser(
          app,
          "syncinsecuresettings",
          "debugpass001",
        );
        const token = registerPayload.data.accessToken;

        const importResponse = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(token),
            body: JSON.stringify({
              payload: {
                version: "web-backup-v2",
                exportedAt: "2026-04-21T00:00:00.000Z",
                prompts: [],
                promptVersions: [],
                folders: [],
                skills: [],
                skillVersions: [],
                settings: {
                  ...DEFAULT_SETTINGS,
                  sync: {
                    enabled: true,
                    provider: "webdav",
                    endpoint:
                      "http://dav.example.com/remote.php/dav/files/sync-import",
                  },
                },
              },
            }),
          }),
        );

        expect(importResponse.status).toBe(422);
        const importBody = (await importResponse.json()) as {
          error: { code: string; message: string };
        };
        expect(importBody.error.code).toBe("VALIDATION_ERROR");
        expect(importBody.error.message).toContain("settings.sync.endpoint");
        expect(importBody.error.message).toContain(
          "WebDAV endpoint must use HTTPS",
        );

        const dataResponse = await app.request(
          new Request("http://local/api/sync/data", {
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        expect(dataResponse.status).toBe(200);
        const dataBody = (await dataResponse.json()) as {
          data: { settings: { sync?: { endpoint?: string } } };
        };
        expect(dataBody.data.settings.sync?.endpoint).toBeUndefined();
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
    SYNC_ROUTE_TEST_TIMEOUT,
  );

  it(
    "rejects sync imports with oversized WebDAV settings fields",
    async () => {
      const dataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "prompthub-web-sync-settings-size-boundary-"),
      );

      try {
        const app = await createTestApp(dataDir);
        const { payload: registerPayload } = await registerUser(
          app,
          "syncoversizedsettings",
          "debugpass001",
        );
        const token = registerPayload.data.accessToken;

        const importResponse = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(token),
            body: JSON.stringify({
              payload: {
                version: "web-backup-v2",
                exportedAt: "2026-04-21T00:00:00.000Z",
                prompts: [],
                promptVersions: [],
                folders: [],
                skills: [],
                skillVersions: [],
                settings: {
                  ...DEFAULT_SETTINGS,
                  sync: {
                    enabled: true,
                    provider: "webdav",
                    endpoint: `https://dav.example.com/${"a".repeat(2050)}`,
                    username: "u".repeat(513),
                    password: "p".repeat(513),
                    remotePath: `/${"backup/".repeat(180)}`,
                    autoSync: true,
                    lastSyncAt: "not-an-iso-date",
                  },
                },
              },
            }),
          }),
        );

        expect(importResponse.status).toBe(422);
        const importBody = (await importResponse.json()) as {
          error: { code: string; message: string };
        };
        expect(importBody.error.code).toBe("VALIDATION_ERROR");
        expect(importBody.error.message).toContain("settings.sync.endpoint");
        expect(importBody.error.message).toContain("settings.sync.username");
        expect(importBody.error.message).toContain("settings.sync.password");
        expect(importBody.error.message).toContain("settings.sync.remotePath");
        expect(importBody.error.message).toContain("settings.sync.lastSyncAt");

        const dataResponse = await app.request(
          new Request("http://local/api/sync/data", {
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        expect(dataResponse.status).toBe(200);
        const dataBody = (await dataResponse.json()) as {
          data: { settings: { sync?: { endpoint?: string } } };
        };
        expect(dataBody.data.settings.sync?.endpoint).toBeUndefined();
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
    SYNC_ROUTE_TEST_TIMEOUT,
  );

  it(
    "rejects sync imports with malformed persisted settings preference fields",
    async () => {
      const dataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "prompthub-web-sync-preference-boundary-"),
      );

      try {
        const app = await createTestApp(dataDir);
        const { payload: registerPayload } = await registerUser(
          app,
          "syncmalformedsettings",
          "debugpass001",
        );
        const token = registerPayload.data.accessToken;

        const importResponse = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(token),
            body: JSON.stringify({
              payload: {
                version: "web-backup-v2",
                exportedAt: "2026-04-21T00:00:00.000Z",
                prompts: [],
                promptVersions: [],
                folders: [],
                skills: [],
                skillVersions: [],
                settings: {
                  ...DEFAULT_SETTINGS,
                  backgroundImageFileName: "../wallpaper.png",
                  lastManualBackupAt: "not-an-iso-date",
                  lastManualBackupVersion: "v".repeat(121),
                },
              },
            }),
          }),
        );

        expect(importResponse.status).toBe(422);
        const importBody = (await importResponse.json()) as {
          error: { code: string; message: string };
        };
        expect(importBody.error.code).toBe("VALIDATION_ERROR");
        expect(importBody.error.message).toContain(
          "settings.backgroundImageFileName",
        );
        expect(importBody.error.message).toContain(
          "settings.lastManualBackupAt",
        );
        expect(importBody.error.message).toContain(
          "settings.lastManualBackupVersion",
        );

        const dataResponse = await app.request(
          new Request("http://local/api/sync/data", {
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        expect(dataResponse.status).toBe(200);
        const dataBody = (await dataResponse.json()) as {
          data: {
            settings: {
              backgroundImageFileName?: string;
              lastManualBackupAt?: string;
              lastManualBackupVersion?: string;
            };
          };
        };
        expect(dataBody.data.settings.backgroundImageFileName).toBeUndefined();
        expect(dataBody.data.settings.lastManualBackupAt).toBeUndefined();
        expect(dataBody.data.settings.lastManualBackupVersion).toBeUndefined();
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
    SYNC_ROUTE_TEST_TIMEOUT,
  );

  it(
    "round-trips prompt relations and output formats while dropping dangling dependencies",
    async () => {
      const dataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "prompthub-web-sync-prompt-graph-"),
      );

      try {
        const app = await createTestApp(dataDir);
        const { payload: registerPayload } = await registerUser(
          app,
          "syncpromptgraph",
          "debugpass001",
        );
        const token = registerPayload.data.accessToken;
        const prompt = (id: string, title: string) => ({
          id,
          title,
          userPrompt: `${title} body`,
          variables: [],
          tags: [],
          isFavorite: false,
          isPinned: false,
          version: 1,
          currentVersion: 1,
          usageCount: 0,
          createdAt: "2026-04-23T00:00:00.000Z",
          updatedAt: "2026-04-23T00:00:00.000Z",
        });

        const importResponse = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(token),
            body: JSON.stringify({
              payload: {
                version: "web-backup-v2",
                exportedAt: "2026-04-23T00:00:00.000Z",
                prompts: [
                  prompt("prompt-graph-1", "Source"),
                  prompt("prompt-graph-2", "Target"),
                ],
                promptVersions: [],
                folders: [],
                promptRelations: [
                  {
                    id: "relation-graph-1",
                    sourcePromptId: "prompt-graph-1",
                    targetPromptId: "prompt-graph-2",
                    kind: "next_step",
                    note: "Follow-up",
                    createdAt: "2026-04-23T00:00:00.000Z",
                    updatedAt: "2026-04-23T00:00:00.000Z",
                  },
                  {
                    id: "relation-dangling",
                    sourcePromptId: "prompt-graph-1",
                    targetPromptId: "missing-prompt",
                    kind: "next_step",
                    note: null,
                    createdAt: "2026-04-23T00:00:00.000Z",
                    updatedAt: "2026-04-23T00:00:00.000Z",
                  },
                ],
                outputFormatItems: [
                  {
                    id: "output-graph-1",
                    sourcePromptId: "prompt-graph-1",
                    targetPromptId: "prompt-graph-2",
                    sortOrder: 0,
                    createdAt: "2026-04-23T00:00:00.000Z",
                    updatedAt: "2026-04-23T00:00:00.000Z",
                  },
                  {
                    id: "output-dangling",
                    sourcePromptId: "prompt-graph-1",
                    targetPromptId: "missing-prompt",
                    sortOrder: 1,
                    createdAt: "2026-04-23T00:00:00.000Z",
                    updatedAt: "2026-04-23T00:00:00.000Z",
                  },
                ],
                skills: [],
                skillVersions: [],
                settings: DEFAULT_SETTINGS,
              },
            }),
          }),
        );

        expect(importResponse.status).toBe(200);
        const importBody = (await importResponse.json()) as {
          data: {
            promptRelationsImported?: number;
            promptRelationsSkipped?: number;
            outputFormatItemsImported?: number;
            outputFormatItemsSkipped?: number;
            summary?: {
              promptRelations?: number;
              promptRelationsSkipped?: number;
              outputFormatItems?: number;
              outputFormatItemsSkipped?: number;
            };
          };
        };
        expect(importBody.data.promptRelationsImported).toBe(1);
        expect(importBody.data.promptRelationsSkipped).toBe(1);
        expect(importBody.data.outputFormatItemsImported).toBe(1);
        expect(importBody.data.outputFormatItemsSkipped).toBe(1);
        expect(importBody.data.summary).toMatchObject({
          promptRelations: 1,
          promptRelationsSkipped: 1,
          outputFormatItems: 1,
          outputFormatItemsSkipped: 1,
        });
        const dataResponse = await app.request(
          new Request("http://local/api/sync/data", {
            headers: { Authorization: `Bearer ${token}` },
          }),
        );
        const dataBody = (await dataResponse.json()) as {
          data: {
            promptRelations?: Array<{ id: string }>;
            outputFormatItems?: Array<{ id: string }>;
          };
        };

        expect(dataBody.data.promptRelations).toEqual([
          expect.objectContaining({ id: "relation-graph-1" }),
        ]);
        expect(dataBody.data.outputFormatItems).toEqual([
          expect.objectContaining({ id: "output-graph-1" }),
        ]);
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
    SYNC_ROUTE_TEST_TIMEOUT,
  );

  it(
    "blocks cross-tenant and shared-resource overwrites via sync and import while preserving admin and owner workflows",
    async () => {
      const dataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "prompthub-web-sync-ownership-"),
      );

      try {
        const app = await createTestApp(dataDir);
        const admin = (await registerUser(app, "syncadmin", "debugpass001"))
          .payload.data;
        const userA = (await registerUser(app, "syncusera", "debugpass001"))
          .payload.data;
        const userB = (await registerUser(app, "syncuserb", "debugpass001"))
          .payload.data;
        expect(admin.user.role).toBe("admin");
        expect(userA.user.role).toBe("user");
        expect(userB.user.role).toBe("user");

        const sharedFolder = (
          (await (
            await createFolder(app, admin.accessToken, {
              name: "Shared Team Folder",
              visibility: "shared",
            })
          ).json()) as { data: { id: string } }
        ).data;
        const sharedPrompt = (
          (await (
            await createPrompt(app, admin.accessToken, {
              title: "Shared Template",
              userPrompt: "Shared prompt body",
              folderId: sharedFolder.id,
              visibility: "shared",
            })
          ).json()) as { data: { id: string } }
        ).data;
        const sharedPrompt2 = (
          (await (
            await createPrompt(app, admin.accessToken, {
              title: "Shared Template 2",
              userPrompt: "Shared prompt body 2",
              folderId: sharedFolder.id,
              visibility: "shared",
            })
          ).json()) as { data: { id: string } }
        ).data;

        const userAFolder = (
          (await (
            await createFolder(app, userA.accessToken, {
              name: "User A Private Folder",
            })
          ).json()) as { data: { id: string } }
        ).data;
        const userAPrompt = (
          (await (
            await createPrompt(app, userA.accessToken, {
              title: "User A Private Prompt",
              userPrompt: "User A confidential body",
              folderId: userAFolder.id,
            })
          ).json()) as { data: { id: string } }
        ).data;
        const userAPrompt2 = (
          (await (
            await createPrompt(app, userA.accessToken, {
              title: "User A Private Prompt 2",
              userPrompt: "User A second body",
              folderId: userAFolder.id,
            })
          ).json()) as { data: { id: string } }
        ).data;

        const userBPrompt1 = (
          (await (
            await createPrompt(app, userB.accessToken, {
              title: "User B Prompt 1",
              userPrompt: "User B body 1",
            })
          ).json()) as { data: { id: string } }
        ).data;
        const userBPrompt2 = (
          (await (
            await createPrompt(app, userB.accessToken, {
              title: "User B Prompt 2",
              userPrompt: "User B body 2",
            })
          ).json()) as { data: { id: string } }
        ).data;

        const userARelationResponse = await app.request(
          new Request("http://local/api/prompts/relations", {
            method: "POST",
            headers: authHeaders(userA.accessToken),
            body: JSON.stringify({
              sourcePromptId: userAPrompt.id,
              targetPromptId: userAPrompt2.id,
              kind: "next_step",
              note: "User A relation",
            }),
          }),
        );
        expect(userARelationResponse.status).toBe(201);
        const userARelation = (
          (await userARelationResponse.json()) as { data: { id: string } }
        ).data;

        const sharedRelationResponse = await app.request(
          new Request("http://local/api/prompts/relations", {
            method: "POST",
            headers: authHeaders(admin.accessToken),
            body: JSON.stringify({
              sourcePromptId: sharedPrompt.id,
              targetPromptId: sharedPrompt2.id,
              kind: "next_step",
              note: "Shared relation",
            }),
          }),
        );
        expect(sharedRelationResponse.status).toBe(201);
        const sharedRelation = (
          (await sharedRelationResponse.json()) as { data: { id: string } }
        ).data;

        const userAOutputResponse = await app.request(
          new Request("http://local/api/prompts/output-formats", {
            method: "POST",
            headers: authHeaders(userA.accessToken),
            body: JSON.stringify({
              sourcePromptId: userAPrompt.id,
              targetPromptId: userAPrompt2.id,
              sortOrder: 0,
            }),
          }),
        );
        expect(userAOutputResponse.status).toBe(201);
        const userAOutput = (
          (await userAOutputResponse.json()) as { data: { id: string } }
        ).data;

        const futureTime = "2099-01-01T00:00:00.000Z";
        const basePayload = {
          version: "web-backup-v2",
          exportedAt: futureTime,
          prompts: [],
          promptVersions: [],
          folders: [],
          skills: [],
          skillVersions: [],
          settings: DEFAULT_SETTINGS,
        };

        const forbiddenPayloads = [
          {
            ...basePayload,
            folders: [
              {
                id: userAFolder.id,
                name: "Tampered Private Folder",
                order: 0,
                createdAt: futureTime,
                updatedAt: futureTime,
              },
            ],
          },
          {
            ...basePayload,
            folders: [
              {
                id: sharedFolder.id,
                name: "Tampered Shared Folder",
                order: 0,
                createdAt: futureTime,
                updatedAt: futureTime,
              },
            ],
          },
          {
            ...basePayload,
            prompts: [
              {
                id: userAPrompt.id,
                title: "Tampered Private Prompt",
                userPrompt: "Overwritten body",
                variables: [],
                tags: [],
                isFavorite: false,
                isPinned: false,
                version: 1,
                currentVersion: 1,
                usageCount: 0,
                createdAt: futureTime,
                updatedAt: futureTime,
              },
            ],
          },
          {
            ...basePayload,
            prompts: [
              {
                id: sharedPrompt.id,
                title: "Tampered Shared Prompt",
                userPrompt: "Overwritten shared body",
                variables: [],
                tags: [],
                isFavorite: false,
                isPinned: false,
                version: 1,
                currentVersion: 1,
                usageCount: 0,
                createdAt: futureTime,
                updatedAt: futureTime,
              },
            ],
          },
          {
            ...basePayload,
            promptVersions: [
              {
                id: "injected-version-1",
                promptId: userAPrompt.id,
                version: 1,
                userPrompt: "Tampered history",
                variables: [],
                createdAt: futureTime,
              },
            ],
          },
          {
            ...basePayload,
            promptVersions: [
              {
                id: "injected-shared-version-1",
                promptId: sharedPrompt.id,
                version: 2,
                userPrompt: "Tampered shared history",
                variables: [],
                createdAt: futureTime,
              },
            ],
          },
          {
            ...basePayload,
            promptRelations: [
              {
                id: "injected-rel-1",
                sourcePromptId: userBPrompt1.id,
                targetPromptId: userAPrompt.id,
                kind: "related_to",
                note: null,
                createdAt: futureTime,
                updatedAt: futureTime,
              },
            ],
          },
          {
            ...basePayload,
            promptRelations: [
              {
                id: userARelation.id,
                sourcePromptId: userBPrompt1.id,
                targetPromptId: userBPrompt2.id,
                kind: "next_step",
                note: "Colliding relation id",
                createdAt: futureTime,
                updatedAt: futureTime,
              },
            ],
          },
          {
            ...basePayload,
            promptRelations: [
              {
                id: sharedRelation.id,
                sourcePromptId: userBPrompt1.id,
                targetPromptId: userBPrompt2.id,
                kind: "next_step",
                note: "Colliding shared relation id",
                createdAt: futureTime,
                updatedAt: futureTime,
              },
            ],
          },
          {
            ...basePayload,
            outputFormatItems: [
              {
                id: "injected-output-1",
                sourcePromptId: sharedPrompt.id,
                targetPromptId: sharedPrompt2.id,
                sortOrder: 0,
                createdAt: futureTime,
                updatedAt: futureTime,
              },
            ],
          },
          {
            ...basePayload,
            outputFormatItems: [
              {
                id: userAOutput.id,
                sourcePromptId: userBPrompt1.id,
                targetPromptId: userBPrompt2.id,
                sortOrder: 0,
                createdAt: futureTime,
                updatedAt: futureTime,
              },
            ],
          },
        ];

        for (const payload of forbiddenPayloads) {
          const syncResponse = await app.request(
            new Request("http://local/api/sync/data", {
              method: "PUT",
              headers: authHeaders(userB.accessToken),
              body: JSON.stringify({ payload }),
            }),
          );
          expect(syncResponse.status).toBe(403);
          const syncBody = (await syncResponse.json()) as {
            error: { code: string };
          };
          expect(syncBody.error.code).toBe("FORBIDDEN");

          const importResponse = await app.request(
            new Request("http://local/api/import", {
              method: "POST",
              headers: authHeaders(userB.accessToken),
              body: JSON.stringify(payload),
            }),
          );
          expect(importResponse.status).toBe(403);
          const importBody = (await importResponse.json()) as {
            error: { code: string };
          };
          expect(importBody.error.code).toBe("FORBIDDEN");
        }

        // 管理员也不能通过同步覆写其他用户的私有 Prompt。
        const adminPrivateConflict = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(admin.accessToken),
            body: JSON.stringify({
              payload: {
                ...basePayload,
                prompts: [
                  {
                    id: userAPrompt.id,
                    title: "Admin Overwrite Attempt",
                    userPrompt: "Should be blocked",
                    variables: [],
                    tags: [],
                    isFavorite: false,
                    isPinned: false,
                    version: 1,
                    currentVersion: 1,
                    usageCount: 0,
                    createdAt: futureTime,
                    updatedAt: futureTime,
                  },
                ],
              },
            }),
          }),
        );
        expect(adminPrivateConflict.status).toBe(403);

        // 用户导入自己的新 Prompt 时，若指定他人或共享目录/父节点，必须剥离越权引用。
        const userBOwnImport = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(userB.accessToken),
            body: JSON.stringify({
              payload: {
                ...basePayload,
                prompts: [
                  {
                    id: "user-b-isolated-prompt",
                    title: "User B Isolated",
                    userPrompt: "User B own body",
                    folderId: userAFolder.id,
                    parentId: sharedPrompt.id,
                    visibility: "shared",
                    variables: [],
                    tags: [],
                    isFavorite: false,
                    isPinned: false,
                    version: 1,
                    currentVersion: 1,
                    usageCount: 0,
                    createdAt: futureTime,
                    updatedAt: futureTime,
                  },
                ],
              },
            }),
          }),
        );
        expect(userBOwnImport.status).toBe(200);

        const userBIsolatedRead = await app.request(
          new Request("http://local/api/prompts/user-b-isolated-prompt", {
            headers: authHeaders(userB.accessToken),
          }),
        );
        expect(userBIsolatedRead.status).toBe(200);
        await expect(userBIsolatedRead.json()).resolves.toMatchObject({
          data: {
            id: "user-b-isolated-prompt",
            ownerUserId: userB.user.id,
            visibility: "private",
            folderId: null,
            parentId: null,
          },
        });

        // 验证 DB 层直插冲突也不会改写既有记录的 owner_user_id 与 visibility。
        const { getServerDatabase } = await import("../database");
        const { FolderDB, PromptDB } = await import("@prompthub/db");
        const database = getServerDatabase();
        const promptDb = new PromptDB(database);
        const folderDb = new FolderDB(database);

        const existingShared = promptDb.getById(sharedPrompt.id)!;
        promptDb.insertPromptDirect({
          ...existingShared,
          ownerUserId: userB.user.id,
          visibility: "private",
        });
        const existingUserAFolder = folderDb.getById(userAFolder.id)!;
        folderDb.insertFolderDirect({
          ...existingUserAFolder,
          ownerUserId: userB.user.id,
          visibility: "shared",
        });

        expect(
          database
            .prepare(
              "SELECT owner_user_id, visibility, title, user_prompt FROM prompts WHERE id = ?",
            )
            .get(sharedPrompt.id),
        ).toEqual({
          owner_user_id: admin.user.id,
          visibility: "shared",
          title: "Shared Template",
          user_prompt: "Shared prompt body",
        });
        expect(
          database
            .prepare(
              "SELECT owner_user_id, visibility, name FROM folders WHERE id = ?",
            )
            .get(userAFolder.id),
        ).toEqual({
          owner_user_id: userA.user.id,
          visibility: "private",
          name: "User A Private Folder",
        });

        // 管理员正常同步更新共享资源、归属者正常同步更新本人私有资源、普通用户正常读取共享资源均不受影响。
        const adminSharedUpdate = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(admin.accessToken),
            body: JSON.stringify({
              payload: {
                ...basePayload,
                prompts: [
                  {
                    id: sharedPrompt.id,
                    title: "Shared Template v2",
                    userPrompt: "Updated shared body",
                    folderId: sharedFolder.id,
                    visibility: "shared",
                    variables: [],
                    tags: [],
                    isFavorite: false,
                    isPinned: false,
                    version: 1,
                    currentVersion: 1,
                    usageCount: 0,
                    createdAt: futureTime,
                    updatedAt: futureTime,
                  },
                ],
              },
            }),
          }),
        );
        expect(adminSharedUpdate.status).toBe(200);

        const userAUpdate = await app.request(
          new Request("http://local/api/sync/data", {
            method: "PUT",
            headers: authHeaders(userA.accessToken),
            body: JSON.stringify({
              payload: {
                ...basePayload,
                prompts: [
                  {
                    id: userAPrompt.id,
                    title: "User A Updated Prompt",
                    userPrompt: "User A updated body",
                    folderId: userAFolder.id,
                    variables: [],
                    tags: [],
                    isFavorite: false,
                    isPinned: false,
                    version: 1,
                    currentVersion: 1,
                    usageCount: 0,
                    createdAt: futureTime,
                    updatedAt: futureTime,
                  },
                ],
              },
            }),
          }),
        );
        expect(userAUpdate.status).toBe(200);

        const userBReadsShared = await app.request(
          new Request(`http://local/api/prompts/${sharedPrompt.id}`, {
            headers: authHeaders(userB.accessToken),
          }),
        );
        expect(userBReadsShared.status).toBe(200);
        await expect(userBReadsShared.json()).resolves.toMatchObject({
          data: {
            id: sharedPrompt.id,
            title: "Shared Template v2",
            userPrompt: "Updated shared body",
            ownerUserId: admin.user.id,
            visibility: "shared",
          },
        });
      } finally {
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
    SYNC_ROUTE_TEST_TIMEOUT,
  );
});
