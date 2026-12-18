import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DatabaseAdapter,
  FolderDB,
  GenerationDB,
  PromptDB,
  SCHEMA_INDEXES,
  SCHEMA_TABLES,
  SettingsDB,
  computeUnboundPromptMediaCandidates,
  extractPromptMediaReferences,
  normalizeLocalMediaFileName,
  readPromptMediaReferencesById,
  resolveReclaimablePromptMedia,
} from "@prompthub/db";
import {
  PROMPT_MEDIA_CLEANUP_OPERATION_KEY,
  acquireCanonicalPublicationLock,
  acquireStorageMaintenanceIntent,
  reclaimUnreferencedPromptMedia,
  reclaimUnreferencedPromptMediaSync,
  type PromptMediaCleanupLogger,
} from "../src";

interface MediaTestFixture {
  root: string;
  imagesDir: string;
  videosDir: string;
  db: DatabaseAdapter.Database;
  promptDb: PromptDB;
  folderDb: FolderDB;
  settingsDb: SettingsDB;
  generationDb: GenerationDB;
}

const tempRoots: string[] = [];
const openDatabases: DatabaseAdapter.Database[] = [];

function createMediaFixture(): MediaTestFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ph-media-cleanup-core-"));
  tempRoots.push(root);

  const dataDir = path.join(root, "data");
  const imagesDir = path.join(dataDir, "assets", "images");
  const videosDir = path.join(dataDir, "assets", "videos");
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(videosDir, { recursive: true });

  const db = new DatabaseAdapter(path.join(dataDir, "prompthub.db"));
  openDatabases.push(db);
  db.pragma("foreign_keys = ON");
  db.exec(SCHEMA_TABLES);
  db.exec(SCHEMA_INDEXES);

  return {
    root,
    imagesDir,
    videosDir,
    db,
    promptDb: new PromptDB(db),
    folderDb: new FolderDB(db),
    settingsDb: new SettingsDB(db),
    generationDb: new GenerationDB(db),
  };
}

function writeMediaFile(dirPath: string, fileName: string, content = "media"): string {
  const targetPath = path.join(dirPath, fileName);
  fs.writeFileSync(targetPath, content);
  return targetPath;
}

function createSilentLogger(): {
  logger: PromptMediaCleanupLogger;
  warnings: string[];
} {
  const warnings: string[] = [];
  return {
    warnings,
    logger: {
      warn(message: string): void {
        warnings.push(message);
      },
    },
  };
}

describe("prompt media reference analysis and orphan cleanup", () => {
  afterEach(() => {
    for (const db of openDatabases.splice(0)) {
      db.close();
    }
    for (const dir of tempRoots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it("normalizes local protocol/API media references and rejects external or traversal paths", () => {
    expect(normalizeLocalMediaFileName("hero.png", "images")).toBe("hero.png");
    expect(
      normalizeLocalMediaFileName("local-image://hero%20shot.png?v=1", "images"),
    ).toBe("hero shot.png");
    expect(
      normalizeLocalMediaFileName("/api/media/images/cover.webp#top", "images"),
    ).toBe("cover.webp");
    expect(
      normalizeLocalMediaFileName("local-video://clip%201.mp4", "videos"),
    ).toBe("clip 1.mp4");
    expect(
      normalizeLocalMediaFileName("/api/media/videos/demo.webm", "videos"),
    ).toBe("demo.webm");

    expect(
      normalizeLocalMediaFileName("https://example.com/hero.png", "images"),
    ).toBeNull();
    expect(
      normalizeLocalMediaFileName("data:image/png;base64,AAAA", "images"),
    ).toBeNull();
    expect(
      normalizeLocalMediaFileName("local-video://clip.mp4", "images"),
    ).toBeNull();
    expect(normalizeLocalMediaFileName("../secret.png", "images")).toBeNull();
    expect(normalizeLocalMediaFileName("/etc/passwd", "images")).toBeNull();
    expect(normalizeLocalMediaFileName("nested/a.png", "images")).toBeNull();
    expect(normalizeLocalMediaFileName("stream:data.png", "images")).toBeNull();
    expect(normalizeLocalMediaFileName("bad\u0000.png", "images")).toBeNull();
  });

  it("reclaims unbound zero-referenced images and videos while preserving unsaved draft media", async () => {
    const fixture = createMediaFixture();
    const removedImg = writeMediaFile(fixture.imagesDir, "removed.png");
    const keptImg = writeMediaFile(fixture.imagesDir, "kept.png");
    const draftImg = writeMediaFile(fixture.imagesDir, "unsaved-draft.png");
    const removedVid = writeMediaFile(fixture.videosDir, "removed.mp4");
    const keptVid = writeMediaFile(fixture.videosDir, "kept.mp4");

    const prompt = fixture.promptDb.create({
      title: "Editable media prompt",
      userPrompt: "Describe the scene",
      images: ["removed.png", "kept.png"],
      videos: ["removed.mp4", "kept.mp4"],
    });

    const beforeMedia = readPromptMediaReferencesById(fixture.db, prompt.id);
    const updated = fixture.promptDb.update(prompt.id, {
      images: ["kept.png"],
      videos: ["kept.mp4"],
    });
    expect(updated).not.toBeNull();

    const candidates = computeUnboundPromptMediaCandidates(
      beforeMedia,
      extractPromptMediaReferences(updated),
    );
    expect(candidates).toEqual({
      images: ["removed.png"],
      videos: ["removed.mp4"],
    });

    const result = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates,
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
    });

    expect(result.skippedDueToLock).toBe(false);
    expect(result.reclaimed).toEqual({
      images: ["removed.png"],
      videos: ["removed.mp4"],
    });
    expect(fs.existsSync(removedImg)).toBe(false);
    expect(fs.existsSync(removedVid)).toBe(false);
    expect(fs.existsSync(keptImg)).toBe(true);
    expect(fs.existsSync(keptVid)).toBe(true);
    expect(fs.existsSync(draftImg)).toBe(true);
  });

  it("protects media referenced by private/hidden prompts, versions, generations, settings, legacy disk settings, skills, and test runs", async () => {
    const fixture = createMediaFixture();
    const privateSharedPath = writeMediaFile(fixture.imagesDir, "private-shared.png");
    const caseCollisionPath = writeMediaFile(fixture.imagesDir, "CaseShared.PNG");
    const versionEmbedPath = writeMediaFile(fixture.imagesDir, "version-embed.png");
    const genRefPromptPath = writeMediaFile(fixture.imagesDir, "gen-ref-prompt.png");
    const genRefLocalPath = writeMediaFile(fixture.imagesDir, "gen-ref-local.png");
    const bgSettingPath = writeMediaFile(fixture.imagesDir, "bg-setting.png");
    const userBgSettingPath = writeMediaFile(fixture.imagesDir, "user-bg.png");
    const diskLegacyBgPath = writeMediaFile(fixture.imagesDir, "legacy-disk-bg.png");
    const skillEmbedPath = writeMediaFile(fixture.imagesDir, "skill-embed.png");
    const sharedVideoPath = writeMediaFile(fixture.videosDir, "shared-vid.mp4");
    const reclaimableOnlyPath = writeMediaFile(fixture.imagesDir, "only-here.png");

    const privateFolder = fixture.folderDb.create({
      name: "Vault",
      isPrivate: true,
      hideInAll: true,
    });
    fixture.promptDb.create({
      title: "Private survivor",
      userPrompt: "Has shared media in hidden private folder",
      folderId: privateFolder.id,
      images: ["private-shared.png", "caseshared.png"],
      videos: ["shared-vid.mp4"],
    });

    const versionedPrompt = fixture.promptDb.create({
      title: "Versioned survivor",
      userPrompt: "See ![old](local-image://version-embed.png)",
    });
    fixture.promptDb.update(versionedPrompt.id, {
      userPrompt: "Updated body without image link",
    });

    const nowIso = new Date().toISOString();
    fixture.generationDb.upsert({
      kind: "prompthub-generation-batch",
      version: 1,
      id: "11111111-1111-4111-8111-111111111111",
      title: "Batch referencing prompt images",
      status: "succeeded",
      resolvedPrompt: "A mountain sunrise",
      model: {
        id: "m1",
        provider: "openai",
        model: "gpt-image-1",
      },
      parameters: {},
      referenceImages: [
        {
          source: "prompt",
          fileName: "gen-ref-prompt.png",
        },
        {
          source: "local",
          fileName: "gen-ref-local.png",
        },
        {
          source: "generation",
          fileName: "only-here.png",
          batchId: "22222222-2222-4222-8222-222222222222",
          outputId: "out-1",
        },
      ],
      targetCount: 1,
      slots: [
        {
          index: 0,
          status: "succeeded",
          output: {
            id: "out-0",
            slotIndex: 0,
            fileName: "generated-output.png",
            mimeType: "image/png",
            byteSize: 128,
            sha256: "a".repeat(64),
            favorite: false,
            createdAt: nowIso,
          },
        },
      ],
      counts: {
        total: 1,
        pending: 0,
        running: 0,
        succeeded: 1,
        failed: 0,
        cancelled: 0,
        interrupted: 0,
      },
      createdAt: nowIso,
      updatedAt: nowIso,
      completedAt: nowIso,
    });

    fixture.settingsDb.set({
      backgroundImageFileName: "local-image://bg-setting.png",
    });

    const nowMs = Date.now();
    fixture.db
      .prepare(
        "INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("u1", "alice", "hash", "user", nowMs, nowMs);
    fixture.db
      .prepare(
        "INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run("u1", "backgroundImageFileName", JSON.stringify("user-bg.png"), nowMs);

    fs.mkdirSync(path.join(fixture.root, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(fixture.root, "config", "app.json"),
      JSON.stringify({
        settings: {
          backgroundImageFileName: "legacy-disk-bg.png",
        },
      }),
    );

    fixture.db
      .prepare(
        "INSERT INTO skills (id, name, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        "skill-1",
        "Media skill",
        "Reference: ![s](local-image://skill-embed.png)",
        nowMs,
        nowMs,
      );

    const doomedPrompt = fixture.promptDb.create({
      title: "Prompt to delete",
      userPrompt: "Will be deleted",
      images: [
        "private-shared.png",
        "CaseShared.PNG",
        "version-embed.png",
        "gen-ref-prompt.png",
        "gen-ref-local.png",
        "bg-setting.png",
        "user-bg.png",
        "legacy-disk-bg.png",
        "skill-embed.png",
        "only-here.png",
      ],
      videos: ["shared-vid.mp4"],
    });

    const beforeMedia = readPromptMediaReferencesById(fixture.db, doomedPrompt.id);
    expect(fixture.promptDb.delete(doomedPrompt.id)).toBe(true);

    const result = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: computeUnboundPromptMediaCandidates(beforeMedia),
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
    });

    expect(result.reclaimed).toEqual({
      images: ["only-here.png"],
      videos: [],
    });
    expect(fs.existsSync(reclaimableOnlyPath)).toBe(false);
    expect(fs.existsSync(privateSharedPath)).toBe(true);
    expect(fs.existsSync(caseCollisionPath)).toBe(true);
    expect(fs.existsSync(versionEmbedPath)).toBe(true);
    expect(fs.existsSync(genRefPromptPath)).toBe(true);
    expect(fs.existsSync(genRefLocalPath)).toBe(true);
    expect(fs.existsSync(bgSettingPath)).toBe(true);
    expect(fs.existsSync(userBgSettingPath)).toBe(true);
    expect(fs.existsSync(diskLegacyBgPath)).toBe(true);
    expect(fs.existsSync(skillEmbedPath)).toBe(true);
    expect(fs.existsSync(sharedVideoPath)).toBe(true);
  });

  it("blocks path traversal, symlinks, and symlinked media roots without deleting outside targets", async () => {
    const fixture = createMediaFixture();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-media-outside-"));
    tempRoots.push(outsideDir);
    const outsideSecret = writeMediaFile(outsideDir, "secret.png", "keep-me");
    const symlinkTarget = path.join(fixture.imagesDir, "linked.png");
    fs.symlinkSync(outsideSecret, symlinkTarget);

    const { logger, warnings } = createSilentLogger();
    const result = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: {
        images: ["../secret.png", "/etc/passwd", "sub/a.png", "linked.png"],
        videos: ["..\\evil.mp4"],
      },
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
      logger,
    });

    expect(result.reclaimed).toEqual({ images: [], videos: [] });
    expect(fs.existsSync(outsideSecret)).toBe(true);
    expect(fs.lstatSync(symlinkTarget).isSymbolicLink()).toBe(true);
    expect(warnings.length).toBeGreaterThanOrEqual(4);
    expect(
      result.entries.every((entry) => entry.disposition === "skipped-unsafe"),
    ).toBe(true);
  });

  it("handles ENOENT idempotently and isolates removal failures without throwing", () => {
    const fixture = createMediaFixture();
    const lockedPath = writeMediaFile(fixture.imagesDir, "locked.png");
    const okPath = writeMediaFile(fixture.imagesDir, "ok.png");
    const { logger, warnings } = createSilentLogger();

    const result = reclaimUnreferencedPromptMediaSync({
      database: fixture.db,
      candidates: {
        images: ["already-gone.png", "locked.png", "ok.png"],
        videos: ["already-gone.mp4"],
      },
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
      logger,
      removeFileSync(targetPath, _kind, fileName) {
        if (fileName === "locked.png") {
          const busyError = Object.assign(new Error("file is locked"), {
            code: "EBUSY",
          });
          throw busyError;
        }
        fs.unlinkSync(targetPath);
        return "reclaimed";
      },
    });

    expect(result.reclaimed).toEqual({
      images: ["ok.png"],
      videos: [],
    });
    expect(fs.existsSync(lockedPath)).toBe(true);
    expect(fs.existsSync(okPath)).toBe(false);
    expect(warnings.some((line) => line.includes("locked.png"))).toBe(true);
    expect(result.entries).toEqual([
      { kind: "images", fileName: "already-gone.png", disposition: "missing" },
      {
        kind: "images",
        fileName: "locked.png",
        disposition: "failed",
        reason: "EBUSY",
      },
      { kind: "images", fileName: "ok.png", disposition: "reclaimed" },
      { kind: "videos", fileName: "already-gone.mp4", disposition: "missing" },
    ]);
  });

  it("skips cleanup safely without deadlock when cross-process cleanup lock or maintenance intent is held", async () => {
    const fixture = createMediaFixture();
    const filePath = writeMediaFile(fixture.imagesDir, "busy.png");
    const { logger, warnings } = createSilentLogger();

    const heldLock = acquireCanonicalPublicationLock({
      rootPath: fixture.root,
      operationKey: PROMPT_MEDIA_CLEANUP_OPERATION_KEY,
    });
    try {
      const lockResult = await reclaimUnreferencedPromptMedia({
        database: fixture.db,
        candidates: { images: ["busy.png"], videos: [] },
        imagesDir: fixture.imagesDir,
        videosDir: fixture.videosDir,
        rootPath: fixture.root,
        logger,
      });
      expect(lockResult.skippedDueToLock).toBe(true);
      expect(fs.existsSync(filePath)).toBe(true);
    } finally {
      heldLock.release();
    }

    const maintenance = acquireStorageMaintenanceIntent(fixture.root, {
      operationId: "backup-run-1",
      operationKind: "workspace-snapshot",
    });
    try {
      const maintResult = reclaimUnreferencedPromptMediaSync({
        database: fixture.db,
        candidates: { images: ["busy.png"], videos: [] },
        imagesDir: fixture.imagesDir,
        videosDir: fixture.videosDir,
        rootPath: fixture.root,
        logger,
      });
      expect(maintResult.skippedDueToLock).toBe(true);
      expect(fs.existsSync(filePath)).toBe(true);
    } finally {
      maintenance.release();
    }

    expect(warnings.length).toBeGreaterThanOrEqual(2);

    const afterRelease = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: { images: ["busy.png"], videos: [] },
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
      logger,
    });
    expect(afterRelease.skippedDueToLock).toBe(false);
    expect(afterRelease.reclaimed.images).toEqual(["busy.png"]);
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it("short-circuits with zero DB queries when candidates are empty and protects candidates mentioned in corrupt JSON", () => {
    const fixture = createMediaFixture();
    const prepareSpy = vi.spyOn(fixture.db, "prepare");
    const empty = resolveReclaimablePromptMedia(fixture.db, {
      images: [],
      videos: [],
    });
    expect(empty).toEqual({ images: [], videos: [] });
    expect(prepareSpy).not.toHaveBeenCalled();

    const nowMs = Date.now();
    fixture.db
      .prepare(
        "INSERT INTO prompts (id, title, user_prompt, images, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("corrupt-1", "Corrupt row", "Body", '["corrupt-keep.png"', nowMs, nowMs);

    const resolved = resolveReclaimablePromptMedia(fixture.db, {
      images: ["corrupt-keep.png", "safe-reclaim.png"],
      videos: [],
    });
    expect(resolved).toEqual({
      images: ["safe-reclaim.png"],
      videos: [],
    });
  });
});
