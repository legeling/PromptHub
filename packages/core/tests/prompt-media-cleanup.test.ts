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
  normalizeMediaComparisonKey,
  readPromptDeleteMediaCandidates,
  readPromptMediaReferencesById,
  resolveReclaimablePromptMedia,
} from "@prompthub/db";
import {
  PROMPT_MEDIA_CLEANUP_OPERATION_KEY,
  SkillStorageDB,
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

  it("protects media referenced in Skill disk files (SKILL.md / docs) and historical version snapshots even when SQL content is NULL", async () => {
    const fixture = createMediaFixture();
    const skillsDir = path.join(fixture.root, "data", "skills");
    fs.mkdirSync(skillsDir, { recursive: true });

    const currentSkillImg = writeMediaFile(fixture.imagesDir, "skill-disk-current.png");
    const historySkillImg = writeMediaFile(fixture.imagesDir, "skill-disk-history.png");
    const historySkillVid = writeMediaFile(fixture.videosDir, "skill-disk-history.mp4");
    const unreferencedImg = writeMediaFile(fixture.imagesDir, "skill-disk-free.png");

    const skillDb = new SkillStorageDB(fixture.db, {
      rootPath: fixture.root,
      skillsRoot: skillsDir,
      allowLinkedPackages: true,
    });

    const created = skillDb.create({
      name: "media-doc-skill",
      protocol_type: "mcp",
      is_favorite: false,
      content:
        "# Skill v1\n![curr](local-image://skill-disk-current.png)\n![hist](local-image://skill-disk-history.png)\n[vid](/api/media/videos/skill-disk-history.mp4)",
    });

    // 保存历史版本快照，再移除当前正文中的历史媒体链接，同时确认 SQL skills.content 为 NULL
    skillDb.createVersion(created.id, "v1 with history media");
    skillDb.update(created.id, {
      content: "# Skill v2\n![curr](local-image://skill-disk-current.png)",
    });
    fixture.db
      .prepare("UPDATE skills SET content = NULL WHERE id = ?")
      .run(created.id);
    fixture.db
      .prepare("UPDATE skill_versions SET content = NULL WHERE skill_id = ?")
      .run(created.id);

    const result = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: {
        images: [
          "skill-disk-current.png",
          "skill-disk-history.png",
          "skill-disk-free.png",
        ],
        videos: ["skill-disk-history.mp4"],
      },
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
      skillsDir,
    });

    expect(result.skippedDueToIncompleteInventory).toBe(false);
    expect(result.reclaimed).toEqual({
      images: ["skill-disk-free.png"],
      videos: [],
    });
    expect(fs.existsSync(currentSkillImg)).toBe(true);
    expect(fs.existsSync(historySkillImg)).toBe(true);
    expect(fs.existsSync(historySkillVid)).toBe(true);
    expect(fs.existsSync(unreferencedImg)).toBe(false);
  });

  it("protects embedded media links containing balanced parentheses or trailing CJK/English punctuation and preserves literal bare filename semantics", async () => {
    const fixture = createMediaFixture();
    const parenImg = writeMediaFile(fixture.imagesDir, "a(b).png");
    const parenVid = writeMediaFile(fixture.videosDir, "vid(1).mp4");
    const cjkPeriodImg = writeMediaFile(fixture.imagesDir, "foo.png");
    const cjkInlineImg = writeMediaFile(fixture.imagesDir, "bar.png");
    const unreferencedImg = writeMediaFile(fixture.imagesDir, "free-item.png");

    fixture.promptDb.create({
      title: "Survivor with punctuation and parens",
      userPrompt:
        "![样例](/api/media/images/a(b).png) 与 [clip](/api/media/videos/vid(1).mp4)",
      notes: "引用 local-image://foo.png。以及 local-image://bar.png，后续无空格说明",
    });

    const doomed = fixture.promptDb.create({
      title: "Doomed attachments",
      userPrompt: "Attachment owner",
      images: ["a(b).png", "foo.png", "bar.png", "free-item.png"],
      videos: ["vid(1).mp4"],
    });

    const beforeMedia = readPromptDeleteMediaCandidates(fixture.db, doomed.id);
    expect(fixture.promptDb.delete(doomed.id)).toBe(true);

    const result = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: computeUnboundPromptMediaCandidates(beforeMedia),
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
    });

    expect(result.reclaimed).toEqual({
      images: ["free-item.png"],
      videos: [],
    });
    expect(fs.existsSync(parenImg)).toBe(true);
    expect(fs.existsSync(parenVid)).toBe(true);
    expect(fs.existsSync(cjkPeriodImg)).toBe(true);
    expect(fs.existsSync(cjkInlineImg)).toBe(true);
    expect(fs.existsSync(unreferencedImg)).toBe(false);

    // 明确裸数组值与渲染层一致按字面处理（不剥离查询串、不执行百分号解码）
    expect(normalizeLocalMediaFileName("bare.png?v=1", "images")).toBe("bare.png?v=1");
    expect(normalizeLocalMediaFileName("plain%20space.png", "images")).toBe(
      "plain%20space.png",
    );
  });

  it("matches NFC and NFD Unicode filename equivalents across attachments and embedded links while preserving physical filenames", async () => {
    const fixture = createMediaFixture();
    const nfcName = "café.png".normalize("NFC");
    const nfdName = "café.png".normalize("NFD");
    expect(nfcName).not.toBe(nfdName);
    expect(normalizeMediaComparisonKey(nfcName)).toBe(
      normalizeMediaComparisonKey(nfdName),
    );

    const mediaPath = writeMediaFile(fixture.imagesDir, nfcName, "unicode-img");

    const survivor = fixture.promptDb.create({
      title: "NFD embedded survivor",
      userPrompt: `图：local-image://${nfdName}`,
    });
    const doomed = fixture.promptDb.create({
      title: "NFC attachment doomed",
      userPrompt: "Delete me",
      images: [nfcName],
    });

    const beforeDoomed = readPromptDeleteMediaCandidates(fixture.db, doomed.id);
    expect(fixture.promptDb.delete(doomed.id)).toBe(true);

    const protectedResult = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: computeUnboundPromptMediaCandidates(beforeDoomed),
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
    });
    expect(protectedResult.reclaimed.images).toEqual([]);
    expect(fs.existsSync(mediaPath)).toBe(true);

    // 再删除绑定 NFD 附件的最后一条结构化引用，物理文件应正确释放
    const nfdAttached = fixture.promptDb.create({
      title: "NFD structured attachment",
      userPrompt: "Last structured owner",
      images: [nfdName],
    });
    expect(fixture.promptDb.delete(survivor.id)).toBe(true);
    const beforeFinal = readPromptDeleteMediaCandidates(fixture.db, nfdAttached.id);
    expect(fixture.promptDb.delete(nfdAttached.id)).toBe(true);
    const freedResult = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: computeUnboundPromptMediaCandidates(beforeFinal),
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
    });
    expect(freedResult.reclaimed.images.length).toBe(1);
    expect(fs.existsSync(mediaPath)).toBe(false);
  });

  it("fails closed when legacy settings.json or Skill disk scan exceeds safety limits", async () => {
    const fixture = createMediaFixture();
    const legacyImg = writeMediaFile(fixture.imagesDir, "legacy.png");
    const unrelatedVid = writeMediaFile(fixture.videosDir, "vid-ok.mp4");

    // 构造超过 2 MiB 的有效 settings.json（含 backgroundImageFileName）
    const padding = "x".repeat(2 * 1024 * 1024 + 512);
    fs.writeFileSync(
      path.join(fixture.root, "settings.json"),
      JSON.stringify({
        backgroundImageFileName: "legacy.png",
        padding,
      }),
    );

    const { logger, warnings } = createSilentLogger();
    const settingsOverflowResult = reclaimUnreferencedPromptMediaSync({
      database: fixture.db,
      candidates: {
        images: ["legacy.png"],
        videos: ["vid-ok.mp4"],
      },
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
      logger,
    });

    expect(settingsOverflowResult.skippedDueToIncompleteInventory).toBe(true);
    expect(settingsOverflowResult.reclaimed.images).toEqual([]);
    expect(settingsOverflowResult.reclaimed.videos).toEqual(["vid-ok.mp4"]);
    expect(fs.existsSync(legacyImg)).toBe(true);
    expect(fs.existsSync(unrelatedVid)).toBe(false);
    expect(
      settingsOverflowResult.entries.some(
        (entry) =>
          entry.fileName === "legacy.png" &&
          entry.disposition === "skipped-incomplete",
      ),
    ).toBe(true);
    expect(warnings.some((line) => line.includes("settings.json"))).toBe(true);

    // 删除超大 settings.json 后，构造超大 Skill 文本文件：同时保护 images 与 videos
    fs.unlinkSync(path.join(fixture.root, "settings.json"));
    const skillVid = writeMediaFile(fixture.videosDir, "skill-guard.mp4");
    const oversizedSkillDir = path.join(fixture.root, "data", "skills", "big-skill", "files");
    fs.mkdirSync(oversizedSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(oversizedSkillDir, "SKILL.md"),
      `# Huge\n${"a".repeat(2 * 1024 * 1024 + 256)}\nlocal-image://legacy.png\nlocal-video://skill-guard.mp4`,
    );

    const skillOverflowResult = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: {
        images: ["legacy.png"],
        videos: ["skill-guard.mp4"],
      },
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
      logger,
    });

    expect(skillOverflowResult.skippedDueToIncompleteInventory).toBe(true);
    expect(skillOverflowResult.reclaimed).toEqual({ images: [], videos: [] });
    expect(fs.existsSync(legacyImg)).toBe(true);
    expect(fs.existsSync(skillVid)).toBe(true);
  });

  it("scopes multi-user Web references by ownerUserId so users with same-named copies reclaim cleanly with zero residue", () => {
    const fixture = createMediaFixture();
    const nowMs = Date.now();
    for (const userId of ["user-a", "user-b"]) {
      fixture.db
        .prepare(
          "INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(userId, userId, "hash", "user", nowMs, nowMs);
    }

    const userAImages = path.join(fixture.root, "data", "assets", "user-a", "images");
    const userAVideos = path.join(fixture.root, "data", "assets", "user-a", "videos");
    const userBImages = path.join(fixture.root, "data", "assets", "user-b", "images");
    const userBVideos = path.join(fixture.root, "data", "assets", "user-b", "videos");
    for (const dir of [userAImages, userAVideos, userBImages, userBVideos]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const imgA = writeMediaFile(userAImages, "same.png", "user-a-image-bytes");
    const vidA = writeMediaFile(userAVideos, "same.mp4", "user-a-video-bytes");
    const imgB = writeMediaFile(userBImages, "same.png", "user-b-image-bytes");
    const vidB = writeMediaFile(userBVideos, "same.mp4", "user-b-video-bytes");

    const promptA = fixture.promptDb.create({
      title: "A prompt",
      userPrompt: "A body",
      images: ["same.png"],
      videos: ["same.mp4"],
    });
    const promptB = fixture.promptDb.create({
      title: "B prompt",
      userPrompt: "B body",
      images: ["same.png"],
      videos: ["same.mp4"],
    });
    fixture.db
      .prepare("UPDATE prompts SET owner_user_id = ?, visibility = 'private' WHERE id = ?")
      .run("user-a", promptA.id);
    fixture.db
      .prepare("UPDATE prompts SET owner_user_id = ?, visibility = 'private' WHERE id = ?")
      .run("user-b", promptB.id);

    const beforeA = readPromptDeleteMediaCandidates(fixture.db, promptA.id);
    expect(fixture.promptDb.delete(promptA.id)).toBe(true);
    const resA = reclaimUnreferencedPromptMediaSync({
      database: fixture.db,
      candidates: computeUnboundPromptMediaCandidates(beforeA),
      imagesDir: userAImages,
      videosDir: userAVideos,
      rootPath: fixture.root,
      ownerUserId: "user-a",
    });

    expect(resA.reclaimed).toEqual({ images: ["same.png"], videos: ["same.mp4"] });
    expect(fs.existsSync(imgA)).toBe(false);
    expect(fs.existsSync(vidA)).toBe(false);
    expect(fs.readFileSync(imgB, "utf8")).toBe("user-b-image-bytes");
    expect(fs.readFileSync(vidB, "utf8")).toBe("user-b-video-bytes");

    const beforeB = readPromptDeleteMediaCandidates(fixture.db, promptB.id);
    expect(fixture.promptDb.delete(promptB.id)).toBe(true);
    const resB = reclaimUnreferencedPromptMediaSync({
      database: fixture.db,
      candidates: computeUnboundPromptMediaCandidates(beforeB),
      imagesDir: userBImages,
      videosDir: userBVideos,
      rootPath: fixture.root,
      ownerUserId: "user-b",
    });

    expect(resB.reclaimed).toEqual({ images: ["same.png"], videos: ["same.mp4"] });
    expect(fs.existsSync(imgB)).toBe(false);
    expect(fs.existsSync(vidB)).toBe(false);
  });

  it("reclaims structured prompt_versions media on cascade delete while never inferring delete candidates from free text or external URLs", async () => {
    const fixture = createMediaFixture();
    const keepImg = writeMediaFile(fixture.imagesDir, "keep.png");
    const keepVid = writeMediaFile(fixture.videosDir, "keep.mp4");
    const posterLong = writeMediaFile(fixture.imagesDir, "poster.png 副本.png", "long-img");
    const posterShort = writeMediaFile(fixture.imagesDir, "poster.png", "short-img");
    const clipLong = writeMediaFile(fixture.videosDir, "clip.mp4 副本.mp4", "long-vid");
    const clipShort = writeMediaFile(fixture.videosDir, "clip.mp4", "short-vid");
    const cjkLong = writeMediaFile(fixture.imagesDir, "春天.png，终稿.png", "cjk-long");
    const cjkShort = writeMediaFile(fixture.imagesDir, "春天.png", "cjk-short");
    const localLogo = writeMediaFile(fixture.imagesDir, "logo.png", "local-logo");

    // 1) 无附件 Prompt 正文包含尖括号/引号/中文逗号长文件名与外站 URL：删除时绝不推断任何本地删除候选
    const bodyOnlyPrompt = fixture.promptDb.create({
      title: "Body-only free text links",
      userPrompt: [
        "![稿件](<local-image://poster.png 副本.png>)",
        '"local-video://clip.mp4 副本.mp4"',
        "![花](local-image://春天.png，终稿.png)",
        "![官网](https://example.org/api/media/images/logo.png)",
      ].join("\n"),
      images: [],
      videos: [],
    });
    const bodyOnlyCandidates = readPromptDeleteMediaCandidates(
      fixture.db,
      bodyOnlyPrompt.id,
    );
    expect(bodyOnlyCandidates).toEqual({ images: [], videos: [] });
    expect(fixture.promptDb.delete(bodyOnlyPrompt.id)).toBe(true);
    const bodyOnlyRes = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: computeUnboundPromptMediaCandidates(bodyOnlyCandidates),
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
    });
    expect(bodyOnlyRes.reclaimed).toEqual({ images: [], videos: [] });
    for (const untouched of [
      posterLong,
      posterShort,
      clipLong,
      clipShort,
      cjkLong,
      cjkShort,
      localLogo,
    ]) {
      expect(fs.existsSync(untouched)).toBe(true);
    }

    // 2) 结构化数组中误存外站 URL 也不产生本地删除候选
    const externalArrayPrompt = fixture.promptDb.create({
      title: "External URL in images array",
      userPrompt: "External only",
      images: ["https://example.org/api/media/images/logo.png"],
    });
    expect(
      readPromptDeleteMediaCandidates(fixture.db, externalArrayPrompt.id),
    ).toEqual({ images: [], videos: [] });
    expect(fixture.promptDb.delete(externalArrayPrompt.id)).toBe(true);
    expect(fs.existsSync(localLogo)).toBe(true);

    // 3) 扩展 schema 下若 prompt_versions 具备结构化 images/videos 列，删除 Prompt 级联清版本后可准确释放
    fixture.db.exec("ALTER TABLE prompt_versions ADD COLUMN images TEXT");
    fixture.db.exec("ALTER TABLE prompt_versions ADD COLUMN videos TEXT");
    const prompt = fixture.promptDb.create({
      title: "Version cascade prompt",
      userPrompt: "Has structured version media",
      images: ["keep.png"],
      videos: ["keep.mp4"],
    });
    const updated = fixture.promptDb.update(prompt.id, {
      userPrompt: "Cleared current attachments",
      images: [],
      videos: [],
    });
    expect(updated).not.toBeNull();
    fixture.db
      .prepare(
        "UPDATE prompt_versions SET images = ?, videos = ? WHERE prompt_id = ?",
      )
      .run(JSON.stringify(["keep.png"]), JSON.stringify(["keep.mp4"]), prompt.id);

    const beforeDelete = readPromptDeleteMediaCandidates(fixture.db, prompt.id);
    expect(beforeDelete).toEqual({ images: ["keep.png"], videos: ["keep.mp4"] });
    expect(fixture.promptDb.delete(prompt.id)).toBe(true);

    const deleteRes = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: computeUnboundPromptMediaCandidates(beforeDelete),
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
    });
    expect(deleteRes.reclaimed).toEqual({
      images: ["keep.png"],
      videos: ["keep.mp4"],
    });
    expect(fs.existsSync(keepImg)).toBe(false);
    expect(fs.existsSync(keepVid)).toBe(false);
  });

  it("enforces prefix boundary in conservative raw-text fallback so sunflower.png does not protect flower.png while adjacent CJK prose remains protected", async () => {
    const fixture = createMediaFixture();
    const flowerPath = writeMediaFile(fixture.imagesDir, "flower.png");
    const sunflowerPath = writeMediaFile(fixture.imagesDir, "sunflower.png");
    const adjacentPath = writeMediaFile(fixture.imagesDir, "adjacent.png");

    fixture.promptDb.create({
      title: "Sunflower and adjacent CJK survivor",
      userPrompt: "![s](local-image://sunflower.png) 以及 local-image://adjacent.png请看这里",
    });

    const doomed = fixture.promptDb.create({
      title: "Doomed attachments",
      userPrompt: "Delete me",
      images: ["flower.png", "sunflower.png", "adjacent.png"],
    });

    const beforeDelete = readPromptDeleteMediaCandidates(fixture.db, doomed.id);
    expect(fixture.promptDb.delete(doomed.id)).toBe(true);

    const result = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: computeUnboundPromptMediaCandidates(beforeDelete),
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
    });

    expect(result.reclaimed).toEqual({
      images: ["flower.png"],
      videos: [],
    });
    expect(fs.existsSync(flowerPath)).toBe(false);
    expect(fs.existsSync(sunflowerPath)).toBe(true);
    expect(fs.existsSync(adjacentPath)).toBe(true);
  });

  it("protects Markdown reference definitions without space while keeping external reference definitions excluded", async () => {
    const fixture = createMediaFixture();
    const refNoSpaceImg = writeMediaFile(fixture.imagesDir, "ref.png");
    const refSpacedLabelImg = writeMediaFile(fixture.imagesDir, "ref-label.png");
    const refAngleImg = writeMediaFile(fixture.imagesDir, "ref-angle.png");
    const refProtoImg = writeMediaFile(fixture.imagesDir, "ref-proto.png");
    const refSpacedImg = writeMediaFile(fixture.imagesDir, "ref-spaced.png");
    const refVid = writeMediaFile(fixture.videosDir, "clip.mp4");
    const externalLogoImg = writeMediaFile(fixture.imagesDir, "logo.png");
    const soloImg = writeMediaFile(fixture.imagesDir, "solo.png");

    // 存活 Prompt 1：覆盖无空格、含空格标签、尖括号、local-image 协议、视频及有空格对照
    fixture.promptDb.create({
      title: "Markdown ref-def local survivor",
      userPrompt: [
        "![图][asset] ![标签][my asset] ![尖括号][angle] ![协议][proto] ![空格][spaced] [视频][vid]",
        "",
        "[asset]:/api/media/images/ref.png",
        "[my asset]:/api/media/images/ref-label.png",
        "[angle]:</api/media/images/ref-angle.png>",
        "[proto]:local-image://ref-proto.png",
        "[spaced]: /api/media/images/ref-spaced.png",
        "[vid]:/api/media/videos/clip.mp4",
      ].join("\n"),
    });

    // 存活 Prompt 2：仅含外站引用定义（无空格/协议相对），不应阻塞同名本地独占文件回收
    fixture.promptDb.create({
      title: "Markdown ref-def external only",
      userPrompt: [
        "![官网][ext] ![镜像][proto-rel]",
        "",
        "[ext]:https://example.org/api/media/images/logo.png",
        "[proto-rel]://example.org/api/media/images/logo.png",
      ].join("\n"),
    });

    const doomed = fixture.promptDb.create({
      title: "Doomed owner",
      userPrompt: "Owner",
      images: [
        "ref.png",
        "ref-label.png",
        "ref-angle.png",
        "ref-proto.png",
        "ref-spaced.png",
        "logo.png",
        "solo.png",
      ],
      videos: ["clip.mp4"],
    });

    const beforeDelete = readPromptDeleteMediaCandidates(fixture.db, doomed.id);
    expect(fixture.promptDb.delete(doomed.id)).toBe(true);

    const result = await reclaimUnreferencedPromptMedia({
      database: fixture.db,
      candidates: computeUnboundPromptMediaCandidates(beforeDelete),
      imagesDir: fixture.imagesDir,
      videosDir: fixture.videosDir,
      rootPath: fixture.root,
    });

    expect(result.reclaimed).toEqual({
      images: ["logo.png", "solo.png"],
      videos: [],
    });
    for (const protectedPath of [
      refNoSpaceImg,
      refSpacedLabelImg,
      refAngleImg,
      refProtoImg,
      refSpacedImg,
      refVid,
    ]) {
      expect(fs.existsSync(protectedPath)).toBe(true);
    }
    expect(fs.existsSync(externalLogoImg)).toBe(false);
    expect(fs.existsSync(soloImg)).toBe(false);
  });

  it("refuses symlinked base directory, symlinked ancestor directory, and directory targets without touching outside files", async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ph-media-sec-out-"));
    tempRoots.push(outsideDir);
    const outsideBaseSecret = writeMediaFile(outsideDir, "base-secret.png", "keep-base");

    // 1) 基目录本身为软链（data/assets/images -> outsideDir）
    const baseSymlinkFixture = createMediaFixture();
    fs.rmSync(baseSymlinkFixture.imagesDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, baseSymlinkFixture.imagesDir);
    const { logger: logger1 } = createSilentLogger();
    const baseSymlinkRes = await reclaimUnreferencedPromptMedia({
      database: baseSymlinkFixture.db,
      candidates: { images: ["base-secret.png"], videos: [] },
      imagesDir: baseSymlinkFixture.imagesDir,
      videosDir: baseSymlinkFixture.videosDir,
      rootPath: baseSymlinkFixture.root,
      logger: logger1,
    });
    expect(baseSymlinkRes.reclaimed.images).toEqual([]);
    expect(baseSymlinkRes.entries).toEqual([
      {
        kind: "images",
        fileName: "base-secret.png",
        disposition: "skipped-unsafe",
        reason: "unsafe-base-dir",
      },
    ]);
    expect(fs.existsSync(outsideBaseSecret)).toBe(true);

    // 2) 祖先目录为软链（data/assets -> outsideAssets，而 outsideAssets/images 是普通目录）
    const outsideAssets = fs.mkdtempSync(path.join(os.tmpdir(), "ph-media-sec-anc-"));
    tempRoots.push(outsideAssets);
    const outsideAssetsImages = path.join(outsideAssets, "images");
    fs.mkdirSync(outsideAssetsImages, { recursive: true });
    const outsideAncestorSecret = writeMediaFile(
      outsideAssetsImages,
      "ancestor-secret.png",
      "keep-ancestor",
    );

    const ancestorSymlinkFixture = createMediaFixture();
    const assetsDir = path.join(ancestorSymlinkFixture.root, "data", "assets");
    fs.rmSync(assetsDir, { recursive: true, force: true });
    fs.symlinkSync(outsideAssets, assetsDir);
    const { logger: logger2 } = createSilentLogger();
    const ancestorSymlinkRes = await reclaimUnreferencedPromptMedia({
      database: ancestorSymlinkFixture.db,
      candidates: { images: ["ancestor-secret.png"], videos: [] },
      imagesDir: path.join(assetsDir, "images"),
      videosDir: path.join(assetsDir, "videos"),
      rootPath: ancestorSymlinkFixture.root,
      logger: logger2,
    });
    expect(ancestorSymlinkRes.reclaimed.images).toEqual([]);
    expect(ancestorSymlinkRes.entries).toEqual([
      {
        kind: "images",
        fileName: "ancestor-secret.png",
        disposition: "skipped-unsafe",
        reason: "unsafe-storage-ancestor",
      },
    ]);
    expect(fs.existsSync(outsideAncestorSecret)).toBe(true);

    // 3) 目标为目录而非普通文件
    const dirTargetFixture = createMediaFixture();
    const dirAsImage = path.join(dirTargetFixture.imagesDir, "dir-target.png");
    fs.mkdirSync(dirAsImage);
    const { logger: logger3 } = createSilentLogger();
    const dirTargetRes = reclaimUnreferencedPromptMediaSync({
      database: dirTargetFixture.db,
      candidates: { images: ["dir-target.png"], videos: [] },
      imagesDir: dirTargetFixture.imagesDir,
      videosDir: dirTargetFixture.videosDir,
      rootPath: dirTargetFixture.root,
      logger: logger3,
    });
    expect(dirTargetRes.reclaimed.images).toEqual([]);
    expect(dirTargetRes.entries).toEqual([
      {
        kind: "images",
        fileName: "dir-target.png",
        disposition: "skipped-unsafe",
        reason: "non-regular-file",
      },
    ]);
    expect(fs.statSync(dirAsImage).isDirectory()).toBe(true);
  });
});
