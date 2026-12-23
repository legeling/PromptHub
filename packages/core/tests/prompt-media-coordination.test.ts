import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DatabaseAdapter,
  PromptDB,
  PromptMediaReclaimConflictError,
  SCHEMA_INDEXES,
  SCHEMA_TABLES,
  collectReferencedPromptMedia,
  computeUnboundPromptMediaCandidates,
  extractPromptMediaReferences,
  extractPromptWriteMediaRefs,
  hasWaitingPromptMediaWriter,
  normalizeLocalMediaFileName,
  readPromptDeleteMediaCandidates,
  republishReclaimedPromptMedia,
  resolvePromptMediaLockScope,
  runPromptMediaTransactionAsync,
  tryAcquirePromptMediaReclaimLock,
  validateSafeMediaBaseFileName,
  withPromptMediaWriteLocks,
} from "@prompthub/db";
import {
  acquireStorageMaintenanceIntent,
  reclaimUnreferencedPromptMedia,
  reclaimUnreferencedPromptMediaSync,
  type PromptMediaCleanupLogger,
} from "../src";
import { MARKDOWN_FORMS } from "./helpers/prompt-media-markdown-cases";

interface CoordinationFixture {
  root: string;
  imagesDir: string;
  videosDir: string;
  db: DatabaseAdapter.Database;
  promptDb: PromptDB;
}

const tempRoots: string[] = [];
const openDatabases: DatabaseAdapter.Database[] = [];

/**
 * 建立带媒体表和独立受管目录的测试库。
 * @throws {Error} 初始化文件或表失败。
 */
function createFixture(memory = false): CoordinationFixture {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "ph-media-coord-core-")),
  );
  tempRoots.push(root);

  const dataDir = path.join(root, "data");
  const imagesDir = path.join(dataDir, "assets", "images");
  const videosDir = path.join(dataDir, "assets", "videos");
  fs.mkdirSync(imagesDir, { recursive: true });
  fs.mkdirSync(videosDir, { recursive: true });

  let databasePath = path.join(dataDir, "prompthub.db");
  if (memory) {
    databasePath = ":memory:";
  }
  const db = new DatabaseAdapter(databasePath);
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
  };
}

/**
 * 在测试工作区建立可比对字节的原图。
 * @throws {Error} 图片写入失败。
 */
function seedImage(dirPath: string, fileName: string, content: string): string {
  const targetPath = path.join(dirPath, fileName);
  fs.writeFileSync(targetPath, content);
  return targetPath;
}

/**
 * 收集测试期间的回收告警。
 * @throws {never} 仅组装日志替身。
 */
function createSilentLogger(): PromptMediaCleanupLogger {
  return {
    warn: vi.fn(),
  };
}

const RESERVED = "reserved";
const STAGED = "staged";
const DISPATCHED = "dispatched";
const FALLBACK = "fallback";
const GONE = "gone";
const REFERENCED = "skipped-referenced";
const INCOMPLETE = "skipped-incomplete";
const LOCKED = "skipped-locked";
const IN_USE = "still-referenced";
const RECHECK_FAILED = "reverify-failed";
const MAINTENANCE = "storage-maintenance-active";
const CROSS_DEVICE = "EXDEV";
const ACCESS_DENIED = "EACCES";
const OVERSIZED_SETTINGS_BYTES = 2 * 1024 * 1024 + 128;
const TABLE = "storage_publication_receipts";
const MARKER_PREFIX = "prompt-media/v1/";
const TIMED_OUT = "lock-wait-timeout";
const FAILED = "failed";
const REMOVED = "reclaimed";
const WAIT_LIMIT_MS = 60;
const CLOCK_JUMP_MS = 60_000;
const IMAGE = "images";
const ORIGINAL = "isolated bytes";
const REISSUED = "fresh publication";
const SHARP = "Straße.png";
const EXPANDED = "STRASSE.png";
const UNSAFE = "skipped-unsafe";
const NAME_PROBE_PREFIX = ".prompt-name-";
// 同一个重音字符分解后多占一个 UTF-8 字节。固定原始字节数，不能先归一化再挑回收对象。
const RECLAIM_LIMIT_BYTES = 240;
const EDGE_PREFIX = "图".repeat(78);
const CONTROL_PREFIX = "图".repeat(77) + "01";
const FOLDED_PREFIX = "图".repeat(75) + "aa";
const EDGE_NFC = EDGE_PREFIX + "é.png";
const EDGE_NFD = EDGE_NFC.normalize("NFD");
const CONTROL_NFC = CONTROL_PREFIX + "é.png";
const CONTROL_NFD = CONTROL_NFC.normalize("NFD");
const FOLDED_NFC = FOLDED_PREFIX + "Straßeé.png";
const FOLDED_NFD = (FOLDED_PREFIX + "STRASSEé.png").normalize("NFD");
const LONG_VIDEO = EDGE_PREFIX + "e\u0301.mp4";
const HASH_EDGE_NFC = "图".repeat(77) + "é#01.png";
const HASH_EDGE_NFD = HASH_EDGE_NFC.normalize("NFD");
const HASH_EDGE_URI = "local-image://" + HASH_EDGE_NFD;
const UNRELATED_IMAGE = "unrelated.png";
const PROTECTED_FORMS = [
  ["route.png", "./api/media/images/route.png"],
  ["route-id.png", "/api/./media/sub/../images/route&#45;id.png"],
  ["relative.png", "../assets/images/relative.png"],
  ["folder.png", "/foo/%2e%2e/api/media/images/folder.png"],
  ["full#01.png", "local-image://full#01.png"],
  ["full?02.png", "local-image://full?02.png"],
  ["short.png", "local-image://short.png#01.png"],
  ["part.png", "/api/media/images/part.png?cache=1"],
  ["part.png?cache=1", "/api/media/images/part.png?cache=1"],
  ["trim.png", "local-image://trim.png "],
  ["trim.png ", "local-image://trim.png "],
  [" lead.png", "local-image:// lead.png"],
  ["lead.png", " local-image:// lead.png "],
  ["edge.png", "edge.png/"],
  ["edge.png", "local-image://edge.png//\\"],
  ["edge.png", "local-image://edge.png%5C"],
  ["raw#01.png", "local-image://raw%2301.png"],
  ["raw%2301.png", "local-image://raw%2301.png"],
  ["raw%2301.png", "raw%2301.png"],
  ["raw#01.png", "raw%2301.png"],
  ["bad%zz.png", "local-image://bad%zz.png"],
  ["bad%zz#.png", "/api/media/images/bad%zz%23.png"],
  ["raw%FF%E5%9B%BE.png", "/api/media/images/raw%FF图.png"],
] as const;
const DISK_CASES = [
  ["disk-after-stage.png", "disk-after-stage.png"],
  [SHARP, EXPANDED],
  [EDGE_NFC, EDGE_NFD],
  [FOLDED_NFC, FOLDED_NFD],
] as const;
const WAIT_CASES = [
  [RESERVED, SHARP, EXPANDED],
  [STAGED, SHARP, EXPANDED],
  [RESERVED, EDGE_NFC, EDGE_NFD],
  [STAGED, EDGE_NFC, EDGE_NFD],
  [STAGED, FOLDED_NFC, FOLDED_NFD],
] as const;
const NAME_PAIRS = [
  [CONTROL_NFC, CONTROL_NFD],
  [EDGE_NFC, EDGE_NFD],
  [FOLDED_NFC, FOLDED_NFD],
  [SHARP, EXPANDED],
  [EXPANDED, SHARP],
  ["Photo.png", "PHOTO.png"],
  ["ﬃ.png", "FFI.png"],
  ["ς.png", "Σ.png"],
  ["ı.png", "i.png"],
  ["café.png", "cafe\u0301.png"],
] as const;
const INSERT_DENIED = `CREATE TRIGGER fail_reservation
  BEFORE INSERT ON storage_publication_receipts
  BEGIN SELECT RAISE(ABORT, 'injected reservation failure'); END`;
const UPDATE_DENIED = `CREATE TRIGGER fail_terminal
  BEFORE UPDATE ON storage_publication_receipts
  WHEN instr(NEW.operation_id, '"phase":"removed"') > 0
  BEGIN SELECT RAISE(ABORT, 'injected terminal failure'); END`;

interface StoredReservation {
  operation_key: string;
  operation_id: string;
}

/**
 * 只读媒体专用键，确保常规发布回执不受影响。
 * @throws {Error} 无法读取则用例失败。
 */
function states(db: DatabaseAdapter.Database): StoredReservation[] {
  return db.all(
    `SELECT operation_key, operation_id FROM ${TABLE} WHERE operation_key LIKE ?`,
    MARKER_PREFIX + "%",
  ) as StoredReservation[];
}

/**
 * 单独关闭重开测试所用连接，避免清理阶段重复关闭。
 * @throws {Error} 关闭失败直接暴露。
 */
function closeFixture(fixture: CoordinationFixture): void {
  openDatabases.splice(openDatabases.indexOf(fixture.db), 1);
  fixture.db.close();
}

/**
 * 同名附件的确定性输入。
 * @throws {never} 只组装输入。
 */
function payload(...images: string[]) {
  return {
    title: "同一笔写入",
    userPrompt: "正文",
    images,
  };
}

/**
 * 创建存量文件并登记，不通过时间或伪造回执驱动状态机。
 * @throws {Error} 未取得独立登记时用例失败。
 */
function reserve(
  fixture: CoordinationFixture,
  fileName: string,
  pid = process.pid,
) {
  const original = seedImage(fixture.imagesDir, fileName, ORIGINAL);
  const item = {
    kind: IMAGE,
    fileName,
  } as const;
  const handle = tryAcquirePromptMediaReclaimLock(
    fixture.db,
    item,
    fs.realpathSync(original),
    { pid },
  );
  if (!handle) {
    throw new Error("无法登记隔离测试候选");
  }
  // 拦截路径只用操作号，避免测试自身拼出的长名超出目标卷限制。
  const stored = path.join(fixture.root, handle.leaseId);
  return {
    item,
    handle,
    original,
    stored,
  };
}

/**
 * 把模拟处置的实物另存，用字节核对替代危险系统操作。
 * @throws {Error} 证明所有调用都只收到暂存路径。
 */
function intercept(fixture: CoordinationFixture, fileName: string) {
  const operation = reserve(fixture, fileName);
  const { handle, stored, original } = operation;
  handle.stage();
  handle.enterRemoving();
  expect(handle.stagedPath).not.toBe(original);
  expect(path.basename(handle.stagedPath)).toBe(fileName);
  expect(fs.existsSync(original)).toBe(false);
  fs.renameSync(handle.stagedPath, stored);
  handle.release(REMOVED);
  expect(fs.readFileSync(stored, "utf8")).toBe(ORIGINAL);
  return operation;
}

/**
 * 只读实库核对外键、完整性和保存后的标题。内存测试只查原连接。
 * @throws {Error} 打开失败或部分提交直接使断言失败。
 */
function readPersisted(dbPath: string): string[][] {
  const reader = new DatabaseAdapter(dbPath, { readOnly: true });
  try {
    expect(reader.pragma("foreign_key_check")).toEqual([]);
    expect(reader.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
    return new PromptDB(reader).getAll().map((row) => row.images ?? []);
  } finally {
    reader.close();
  }
}

/**
 * 由当前测试卷给出预期结果，不根据平台名假定是否折叠大小写或合并 Unicode。
 * @throws {Error} 原件无法读取或别名指向意外的已有文件。
 */
function isVolumeAlias(original: string, other: string): boolean {
  const left = fs.lstatSync(original, { bigint: true });
  const right = fs.lstatSync(other, {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (!right) {
    return false;
  }
  expect(right.dev).toBe(left.dev);
  expect(right.ino).toBe(left.ino);
  expect(left.nlink).toBe(1n);
  return true;
}

/**
 * 只接收测试工作区的候选。模拟移除时留存整个暂存文件，便于核对字节。
 * @throws {Error} 受管工作区初始化或回收验证失败。
 */
function checkAliasCleanup(fixture: CoordinationFixture, name: string) {
  const remove = vi.fn((): typeof REMOVED => REMOVED);
  const result = reclaimUnreferencedPromptMediaSync({
    database: fixture.db,
    candidates: {
      images: [name],
      videos: [],
    },
    rootPath: fixture.root,
    imagesDir: fixture.imagesDir,
    videosDir: fixture.videosDir,
    removeFileSync: remove,
    logger: createSilentLogger(),
  });
  return {
    remove,
    result,
  };
}

describe("cross-process prompt media coordination", () => {
  afterEach(() => {
    for (const db of openDatabases.splice(0)) {
      db.close();
    }
    for (const dir of tempRoots.splice(0)) {
      fs.rmSync(dir, {
        recursive: true,
        force: true,
      });
    }
    vi.restoreAllMocks();
  });

  it("跨 240 字节的单层附件仍受保护，不能被选作回收对象", () => {
    expect(Buffer.byteLength(CONTROL_NFC)).toBe(RECLAIM_LIMIT_BYTES - 1);
    expect(Buffer.byteLength(CONTROL_NFD)).toBe(RECLAIM_LIMIT_BYTES);
    expect(Buffer.byteLength(EDGE_NFC)).toBe(RECLAIM_LIMIT_BYTES);
    expect(Buffer.byteLength(EDGE_NFD)).toBe(RECLAIM_LIMIT_BYTES + 1);
    expect(Buffer.byteLength(FOLDED_NFC)).toBe(RECLAIM_LIMIT_BYTES);
    expect(Buffer.byteLength(FOLDED_NFD)).toBe(RECLAIM_LIMIT_BYTES + 1);
    expect(validateSafeMediaBaseFileName(CONTROL_NFD)).toBe(CONTROL_NFD);
    expect(validateSafeMediaBaseFileName(EDGE_NFC)).toBe(EDGE_NFC);
    expect(validateSafeMediaBaseFileName(EDGE_NFD)).toBeNull();

    const encoded = encodeURIComponent(EDGE_NFD);
    const files = {
      images: [EDGE_NFD, `local-image://${encoded}`],
      videos: [LONG_VIDEO],
    };
    const empty = {
      images: [],
      videos: [],
    };
    const { db, promptDb } = createFixture();
    const saved = promptDb.create({
      ...payload(),
      ...files,
    });

    const refs = collectReferencedPromptMedia(db);
    expect(refs.images.has(EDGE_NFC)).toBe(true);
    expect(refs.videos.has(LONG_VIDEO.normalize("NFC"))).toBe(true);
    expect(extractPromptWriteMediaRefs(files).map((ref) => ref.fileName))
      .toEqual([EDGE_NFD, encoded, LONG_VIDEO]);
    expect(extractPromptWriteMediaRefs({
      userPrompt: `![图](local-image://${encoded})`,
      notes: `local-video://${encodeURIComponent(LONG_VIDEO)}`,
    }).map((ref) => ref.fileName)).toEqual([
      encoded,
      EDGE_NFD,
      encodeURIComponent(LONG_VIDEO),
      LONG_VIDEO,
    ]);
    expect(readPromptDeleteMediaCandidates(db, saved.id)).toEqual(empty);
    expect(extractPromptMediaReferences(files)).toEqual(empty);
    expect(computeUnboundPromptMediaCandidates(files)).toEqual(empty);
    expect(extractPromptMediaReferences(payload(EDGE_NFD, EDGE_NFC)).images)
      .toEqual([EDGE_NFC]);
    expect(readPersisted(db.filePath)).toEqual([files.images]);
  });

  it("长名保护仍拒绝危险路径段，不以更大的字节数替代上限", () => {
    const longName = EDGE_PREFIX + EDGE_NFD;
    const unsafe = [
      ".",
      "..",
      `../${longName}`,
      `sub\\${longName}`,
      `stream:${longName}`,
      `bad\u0000${longName}`,
      `local-image://%2E%2E%2F${longName}`,
      `/api/media/images/%5C${longName}`,
    ];
    expect(extractPromptWriteMediaRefs(payload(...unsafe))).toEqual([]);
    expect(normalizeLocalMediaFileName(longName, IMAGE)).toBe(longName);
    expect(normalizeLocalMediaFileName(`/api/media/images/${encodeURIComponent(longName)}`, IMAGE))
      .toBe(longName);
    const spaced = " " + EDGE_NFC;
    expect(normalizeLocalMediaFileName(spaced, IMAGE)).toBe(spaced);
    expect(extractPromptMediaReferences(payload(spaced)).images).toEqual([]);
    expect(normalizeLocalMediaFileName("a..b.png", IMAGE)).toBe("a..b.png");
    expect(extractPromptMediaReferences(payload("a..b.png", longName)).images).toEqual([]);
  });

  it.each(PROTECTED_FORMS)("保护 %s 在 %s 中的完整写入、暂存及重发周期", async (name, spelling) => {
    const fixture = createFixture(true);
    const { db, promptDb } = fixture;
    const { handle, original } = reserve(fixture, name);
    const group = payload(UNRELATED_IMAGE, spelling);
    handle.stage();

    const pending = runPromptMediaTransactionAsync(db, () => promptDb.create(group));
    expect(handle.hasWaitingWriter()).toBe(true);
    expect(promptDb.getAll()).toEqual([]);
    expect(() => handle.enterRemoving()).toThrow(PromptMediaReclaimConflictError);
    handle.release(FAILED);
    expect((await pending).images).toEqual(group.images);
    const { result, remove } = checkAliasCleanup(fixture, name);
    expect(result.entries[0].disposition).toBe(REFERENCED);
    expect(remove).not.toHaveBeenCalled();
    expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);

    const fresh = createFixture(true);
    const removed = intercept(fresh, name);
    expect(() => fresh.promptDb.create(group)).toThrow(PromptMediaReclaimConflictError);
    expect(fresh.promptDb.getAll()).toEqual([]);
    fs.writeFileSync(removed.original, REISSUED, { flag: "wx" });
    expect(fresh.promptDb.create(group).images).toEqual(group.images);
    expect(states(fresh.db)).toEqual([]);
  });

  it.each(MARKDOWN_FORMS)("正文与历史版本的 %s 以 %s 引用时同样保护并协调", async (name, link) => {
    const fixture = createFixture(true);
    const { db, promptDb } = fixture;
    const base = promptDb.create(payload());
    const before = promptDb.getVersions(base.id);
    const { handle, original } = reserve(fixture, name);
    handle.stage();
    const pending = runPromptMediaTransactionAsync(db, () => promptDb.createVersion(base.id, link));
    expect(handle.hasWaitingWriter()).toBe(true);
    expect(promptDb.getVersions(base.id)).toEqual(before);
    expect(() => handle.enterRemoving()).toThrow(PromptMediaReclaimConflictError);
    handle.release(FAILED);
    expect((await pending)?.note).toBe(link);
    expect(checkAliasCleanup(fixture, name).result.entries[0].disposition).toBe(REFERENCED);
    expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);

    const body = createFixture(true);
    const reservation = reserve(body, name);
    reservation.handle.stage();
    const bodyWrite = runPromptMediaTransactionAsync(body.db, () => body.promptDb.create({
      ...payload(),
      userPrompt: link,
    }));
    expect(reservation.handle.hasWaitingWriter()).toBe(true);
    expect(body.promptDb.getAll()).toEqual([]);
    reservation.handle.release(FAILED);
    expect((await bodyWrite).userPrompt).toBe(link);
    expect(fs.readFileSync(reservation.original, "utf8")).toBe(ORIGINAL);
    expect(checkAliasCleanup(body, name).result.entries[0].disposition).toBe(REFERENCED);

    const fresh = createFixture(true);
    const other = fresh.promptDb.create(payload());
    const initial = fresh.promptDb.getVersions(other.id);
    const removed = intercept(fresh, name);
    const createVersion = () => fresh.promptDb.createVersion(other.id, link);
    const writeBody = () => fresh.promptDb.update(other.id, { userPrompt: link });
    expect(createVersion).toThrow(PromptMediaReclaimConflictError);
    expect(writeBody).toThrow(PromptMediaReclaimConflictError);
    expect(fresh.promptDb.getVersions(other.id)).toEqual(initial);
    expect(fresh.promptDb.getById(other.id)?.userPrompt).toBe(other.userPrompt);
    fs.writeFileSync(removed.original, REISSUED, { flag: "wx" });
    expect(writeBody()?.userPrompt).toBe(link);
    expect(checkAliasCleanup(fresh, name).remove).not.toHaveBeenCalled();
    expect(createVersion()?.note).toBe(link);
  });

  it("跨 240 字节带原样井号的分解拼写同时保护已提交引用及暂存中的写入", async () => {
    const fixture = createFixture();
    const { db, imagesDir, promptDb } = fixture;
    const { handle, original } = reserve(fixture, HASH_EDGE_NFC);
    const same = isVolumeAlias(original, path.join(imagesDir, HASH_EDGE_NFD));
    const group = payload(HASH_EDGE_URI, UNRELATED_IMAGE);
    handle.stage();
    const pending = runPromptMediaTransactionAsync(db, () => promptDb.create(group));
    expect(handle.hasWaitingWriter()).toBe(same);
    handle.release(FAILED);
    expect((await pending).images).toEqual(group.images);
    expect(readPersisted(db.filePath)).toEqual([group.images]);
    expect(checkAliasCleanup(fixture, HASH_EDGE_NFC).remove).not.toHaveBeenCalled();
    expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);

    const fresh = createFixture();
    const removed = intercept(fresh, HASH_EDGE_NFC);
    if (same) {
      expect(() => fresh.promptDb.create(group)).toThrow(PromptMediaReclaimConflictError);
      expect(readPersisted(fresh.db.filePath)).toEqual([]);
    }
    fs.writeFileSync(path.join(fresh.imagesDir, HASH_EDGE_NFD), REISSUED, { flag: "wx" });
    expect(fresh.promptDb.create(group).images).toEqual(group.images);
    expect(fs.readFileSync(removed.stored, "utf8")).toBe(ORIGINAL);
  });

  it("视频、正文和版本快照保留原文与单次解码，候选不从多种解释扩张", () => {
    const video = "clip%23one.mp4";
    const input = {
      images: [
        "local-image://ambiguous.png#01.png",
        "local-image://second.png?02.png",
        "local-image://post.png/",
        "local-image://post.png ",
        HASH_EDGE_URI,
      ],
      videos: ["local-video://" + video, "local-video://clip?02.mp4"],
      userPrompt: "[片段](local-video://clip#03.mp4)",
      note: "[地址](/api/media/videos/preview.mp4?x=1)",
    };
    const refs = extractPromptWriteMediaRefs(input);
    const names = refs.filter((item) => item.kind === "videos").map((item) => item.fileName);
    expect(names).toEqual(expect.arrayContaining([
      video,
      "clip#one.mp4",
      "clip?02.mp4",
      "clip#03.mp4",
      "preview.mp4",
      "preview.mp4?x=1",
    ]));
    expect(extractPromptMediaReferences(input)).toEqual({
      images: [],
      videos: ["clip#one.mp4"],
    });
    expect(normalizeLocalMediaFileName(input.images[0], IMAGE)).toBe("ambiguous.png");
  });

  it("磁盘设置、Skill 正文及历史快照保留受管链接的完整拼写", () => {
    const fixture = createFixture(true);
    const skill = path.join(
      fixture.root,
      "data",
      "skills",
      "example",
    );
    const history = path.join(
      skill,
      ".prompthub",
      "versions",
      "first",
    );
    fs.mkdirSync(history, { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), "![图](local-image://skill#1.png) ![图](local\\-image://disk\\-now.png)");
    fs.writeFileSync(path.join(history, "content.md"), "![图](local-image://previous?1.png) ![图](&sol;api&sol;media&sol;images&sol;disk&#45;old.png)");
    fs.writeFileSync(path.join(fixture.root, "settings.json"), JSON.stringify({
      backgroundImageFileName: "local-image://wall#1.png",
    }));

    const spellings = [
      "wall#1.png",
      "skill#1.png",
      "previous?1.png",
      "disk-now.png",
      "disk-old.png",
    ];
    for (const name of spellings) {
      const original = seedImage(fixture.imagesDir, name, ORIGINAL);
      const { result, remove } = checkAliasCleanup(fixture, name);
      expect(result.entries[0].disposition).toBe(REFERENCED);
      expect(remove).not.toHaveBeenCalled();
      expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);
    }
  });

  it("登记回收时不能用较短的同卷路径替代超限候选名", () => {
    const { db, imagesDir } = createFixture(true);
    const original = seedImage(imagesDir, EDGE_NFC, ORIGINAL);
    const candidate = {
      kind: IMAGE,
      fileName: EDGE_NFD,
    } as const;
    const warn = vi.spyOn(console, "warn").mockImplementation(createSilentLogger().warn);
    try {
      expect(tryAcquirePromptMediaReclaimLock(db, candidate, original)).toBeNull();
    } finally {
      warn.mockRestore();
    }
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);
  });

  it("超限实物不进入回收，也不妨碍无关孤儿通过身份复核", () => {
    const fixture = createFixture();
    const { db, imagesDir, promptDb } = fixture;
    const original = seedImage(imagesDir, EDGE_NFD, ORIGINAL);
    const blocked = checkAliasCleanup(fixture, EDGE_NFD);
    expect(blocked.remove).not.toHaveBeenCalled();
    expect(blocked.result.entries[0].disposition).toBe(UNSAFE);
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);

    promptDb.create(payload(EDGE_NFD));
    const orphan = seedImage(imagesDir, "orphan.png", REISSUED);
    const { remove } = checkAliasCleanup(fixture, path.basename(orphan));
    expect(remove).toHaveBeenCalledOnce();
    expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);
    expect(readPersisted(db.filePath)).toEqual([[EDGE_NFD]]);
  });

  it.each(NAME_PAIRS)("解绑 %s 后仍保留存活引用 %s 的实物", (name, spelling) => {
    const fixture = createFixture(true);
    const { imagesDir, promptDb, db } = fixture;
    const original = seedImage(imagesDir, name, ORIGINAL);
    const other = path.join(imagesDir, spelling);
    const same = isVolumeAlias(original, other);
    let expected = ORIGINAL;
    if (!same) {
      expected = REISSUED;
      seedImage(imagesDir, spelling, expected);
    }

    const detached = promptDb.create(payload(name));
    const survivor = promptDb.create(payload(spelling));
    promptDb.update(detached.id, { images: [] });
    const { result, remove } = checkAliasCleanup(fixture, name);
    if (same) {
      expect(result.entries[0].disposition).toBe(REFERENCED);
      expect(remove).not.toHaveBeenCalled();
      expect(states(db)).toEqual([]);
      expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);
    }
    expect(promptDb.getById(survivor.id)?.images).toEqual([spelling]);
    expect(fs.readFileSync(other, "utf8")).toBe(expected);
  });

  it("同一媒体类型的正文别名也参与实物盘点", () => {
    const fixture = createFixture(true);
    const { imagesDir, promptDb } = fixture;
    const original = seedImage(imagesDir, SHARP, ORIGINAL);
    const same = isVolumeAlias(original, path.join(imagesDir, EXPANDED));
    promptDb.create({
      ...payload(),
      userPrompt: `![附图](local-image://${EXPANDED})`,
    });
    const { result, remove } = checkAliasCleanup(fixture, SHARP);
    if (same) {
      expect(result.entries[0].disposition).toBe(REFERENCED);
      expect(remove).not.toHaveBeenCalled();
      expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);
      return;
    }
    expect(remove).toHaveBeenCalledOnce();
  });

  it.each(["linked.png", EDGE_NFD])("硬链接和读取 %s 引用身份失败都不能派发", (spelling) => {
    const fixture = createFixture(true);
    const { imagesDir, promptDb, db } = fixture;
    const original = seedImage(imagesDir, SHARP, ORIGINAL);
    const link = path.join(imagesDir, spelling);
    fs.linkSync(original, link);
    promptDb.create(payload(path.basename(link)));
    const blocked = checkAliasCleanup(fixture, SHARP);
    expect(blocked.remove).not.toHaveBeenCalled();
    expect(blocked.result.entries[0].disposition).toBe(UNSAFE);
    expect(fs.readFileSync(link, "utf8")).toBe(ORIGINAL);

    const separate = seedImage(imagesDir, "separate.png", ORIGINAL);
    const lstat = fs.lstatSync;
    let attempted = false;
    const failingLstat = new Proxy(lstat, {
      apply(fn, receiver, args) {
        if (args[0] === link) {
          attempted = true;
          throw Object.assign(new Error("读取身份失败"), { code: ACCESS_DENIED });
        }
        return Reflect.apply(fn, receiver, args);
      },
    });
    const spy = vi.spyOn(fs, "lstatSync").mockImplementation(failingLstat);
    try {
      const uncertain = checkAliasCleanup(fixture, path.basename(separate));
      expect(attempted).toBe(true);
      expect(uncertain.remove).not.toHaveBeenCalled();
      expect(uncertain.result.skippedDueToIncompleteInventory).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(separate, "utf8")).toBe(ORIGINAL);
  });

  it.each(WAIT_CASES)("%s 阶段同卷别名 %s 与 %s 整笔等待，原件复原后再提交", async (phase, name, spelling) => {
    const fixture = createFixture();
    const { imagesDir, db, promptDb } = fixture;
    const { handle, original } = reserve(fixture, name);
    const alias = path.join(imagesDir, spelling);
    const same = isVolumeAlias(original, alias);
    if (phase === STAGED) {
      handle.stage();
    }
    const target = {
      kind: IMAGE,
      fileName: spelling,
    } as const;
    const pending = runPromptMediaTransactionAsync(db, () =>
      promptDb.create(payload("unrelated.png", spelling)),
    );
    expect(db.inTransaction).toBe(false);
    expect(hasWaitingPromptMediaWriter(db, target)).toBe(same);
    expect(handle.hasWaitingWriter()).toBe(same);
    if (same) {
      expect(readPersisted(db.filePath)).toEqual([]);
      const advance = () => {
        if (phase === RESERVED) {
          handle.stage();
          return;
        }
        handle.enterRemoving();
      };
      expect(advance).toThrow(PromptMediaReclaimConflictError);
    }

    handle.release(FAILED);
    const saved = await pending;
    expect(saved.images).toEqual(["unrelated.png", spelling]);
    expect(readPersisted(db.filePath)).toEqual([saved.images]);
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);
  });

  it.each(NAME_PAIRS)("处置 %s 后按卷区分 %s，禁止借其他拼写越过保护或清除回执", (name, spelling) => {
    const fixture = createFixture(true);
    const { db, imagesDir, promptDb } = fixture;
    const { handle, original, stored } = reserve(fixture, name);
    const alias = path.join(imagesDir, spelling);
    const same = isVolumeAlias(original, alias);
    const pair = payload("other.png", spelling);
    handle.stage();
    handle.enterRemoving();
    if (same) {
      expect(() => promptDb.create(pair)).toThrow(PromptMediaReclaimConflictError);
    } else {
      expect(promptDb.create(pair).images).toEqual(pair.images);
    }
    fs.renameSync(handle.stagedPath, stored);
    handle.release(REMOVED);

    if (same) {
      expect(() => promptDb.create(payload(spelling, "other.png")))
        .toThrow(PromptMediaReclaimConflictError);
      expect(() => promptDb.create({
        ...payload(),
        userPrompt: `![保留](local-image://${encodeURIComponent(spelling)})`,
      })).toThrow(PromptMediaReclaimConflictError);
      expect(promptDb.getAll()).toEqual([]);
    } else {
      expect(promptDb.create(payload(spelling)).images).toEqual([spelling]);
      expect(() => promptDb.create(payload(spelling, name))).toThrow(PromptMediaReclaimConflictError);
    }
    expect(states(db)).toHaveLength(1);
    expect(fs.readdirSync(imagesDir).some((entry) => entry.startsWith(NAME_PROBE_PREFIX))).toBe(false);
    const published = republishReclaimedPromptMedia(
      db,
      {
        kind: IMAGE,
        fileName: spelling,
      },
      imagesDir,
      () => Buffer.from(REISSUED),
    );
    expect(published).toBe(same);
    if (!same) {
      seedImage(imagesDir, name, REISSUED);
    }
    expect(promptDb.create(payload(name, spelling)).images).toEqual([name, spelling]);
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(original, "utf8")).toBe(REISSUED);
    expect(fs.readFileSync(stored, "utf8")).toBe(ORIGINAL);
  });

  it("别名核验失败时保留原回执，其他名称和视频不受影响", () => {
    const fixture = createFixture(true);
    const { db, promptDb } = fixture;
    intercept(fixture, SHARP);
    const before = states(db);
    const probe = vi.spyOn(fs, "mkdtempSync").mockImplementation(() => {
      throw Object.assign(new Error("目标卷不可探测"), { code: ACCESS_DENIED });
    });
    try {
      expect(() => promptDb.create(payload("other.png", EXPANDED)))
        .toThrow(PromptMediaReclaimConflictError);
      expect(promptDb.getAll()).toEqual([]);
      expect(probe).toHaveBeenCalledOnce();
      const saved = promptDb.create({
        ...payload("other.png"),
        videos: [EXPANDED],
      });
      expect(saved.videos).toEqual([EXPANDED]);
      expect(probe).toHaveBeenCalledOnce();
      expect(states(db)).toEqual(before);
    } finally {
      probe.mockRestore();
    }
  });

  it("旧版规范名回执也阻止未重新发布的别名写入", () => {
    const fixture = createFixture(true);
    const { db, imagesDir, promptDb } = fixture;
    const { handle, original, stored } = reserve(fixture, SHARP);
    const same = isVolumeAlias(original, path.join(imagesDir, EXPANDED));
    handle.stage();
    handle.enterRemoving();
    fs.renameSync(handle.stagedPath, stored);
    handle.release(REMOVED);

    // 使用旧版的实际键布局。保留操作号、属主和实物身份，只回到增加索引前的编码。
    const [receipt] = states(db);
    const legacy = JSON.parse(receipt.operation_id) as Record<string, unknown>;
    delete legacy.nameIndex;
    const oldName = Buffer.from(SHARP.normalize("NFC").toLowerCase()).toString("hex");
    db.run(
      `UPDATE ${TABLE} SET operation_key = ?, operation_id = ? WHERE operation_key = ?`,
      `${MARKER_PREFIX}${IMAGE}/${oldName}/`,
      JSON.stringify(legacy),
      receipt.operation_key,
    );
    if (same) {
      expect(() => promptDb.create(payload(EXPANDED))).toThrow(PromptMediaReclaimConflictError);
    } else {
      expect(promptDb.create(payload(EXPANDED)).images).toEqual([EXPANDED]);
    }
    expect(states(db)).toHaveLength(1);
    seedImage(imagesDir, SHARP, REISSUED);
    expect(promptDb.create(payload(SHARP)).images).toEqual([SHARP]);
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(stored, "utf8")).toBe(ORIGINAL);
  });

  it.each([true, false])("长拼写回执带名称索引 %s，缺件整笔拒写，重发后清除保护", (indexed) => {
    const fixture = createFixture();
    const { db, imagesDir, promptDb } = fixture;
    const { stored } = intercept(fixture, EDGE_NFC);
    const [receipt] = states(db);
    const prior = JSON.parse(receipt.operation_id) as Record<string, unknown>;
    prior.fileName = EDGE_NFD;
    const encodedKey = Buffer.from(EDGE_NFC).toString("hex");
    let key = `${MARKER_PREFIX}${IMAGE}/${encodedKey}/`;
    if (indexed) {
      // 两种拼写共享索引前缀，末段保留操作当时的原始拼写。
      const prefix = receipt.operation_key.slice(0, -encodedKey.length);
      key = prefix + Buffer.from(EDGE_NFD).toString("hex");
    } else {
      delete prior.nameIndex;
    }
    db.run(
      `UPDATE ${TABLE} SET operation_key = ?, operation_id = ? WHERE operation_key = ?`,
      key,
      JSON.stringify(prior),
      receipt.operation_key,
    );

    const pair = payload("other.png", EDGE_NFD);
    expect(() => promptDb.create(pair)).toThrow(PromptMediaReclaimConflictError);
    expect(readPersisted(db.filePath)).toEqual([]);
    expect(states(db)).toHaveLength(1);
    seedImage(imagesDir, EDGE_NFD, REISSUED);
    expect(promptDb.create(pair).images).toEqual(pair.images);
    expect(states(db)).toEqual([]);
    expect(readPersisted(db.filePath)).toEqual([pair.images]);
    expect(fs.readFileSync(stored, "utf8")).toBe(ORIGINAL);
  });

  it("首项在路径确认期间被引用则不派发，独立孤儿只交出私有路径", async () => {
    const fixture = createFixture();
    const logger = createSilentLogger();

    // 1) 首项在 realpathSync 期间被并发引用：首项同样零移除调用
    const firstPath = seedImage(fixture.imagesDir, "first-race.png", "bytes-first");
    const orphanPath = seedImage(fixture.imagesDir, "normal-orphan.png", "bytes-orphan");
    const firstCalls: string[] = [];
    const originalRealpath = fs.realpathSync;
    let firstInjected = false;
    fs.realpathSync = new Proxy(originalRealpath, {
      apply(fn, receiver, args) {
        if (!firstInjected && args[0] === firstPath) {
          firstInjected = true;
          fixture.promptDb.create({
            title: "首项并发引用",
            userPrompt: "在首项路径校验期间提交",
            images: ["first-race.png"],
          });
        }
        return Reflect.apply(fn, receiver, args);
      },
    });

    let firstRes;
    try {
      firstRes = await reclaimUnreferencedPromptMedia({
        database: fixture.db,
        candidates: {
          images: ["first-race.png", "normal-orphan.png"],
          videos: [],
        },
        imagesDir: fixture.imagesDir,
        videosDir: fixture.videosDir,
        rootPath: fixture.root,
        logger,
        removeFile: async (targetPath, _kind, fileName) => {
          expect(fs.readFileSync(targetPath, "utf8")).toBe("bytes-orphan");
          firstCalls.push(fileName);
          return REMOVED;
        },
      });
    } finally {
      fs.realpathSync = originalRealpath;
    }

    expect(firstInjected).toBe(true);
    expect(firstCalls).toEqual(["normal-orphan.png"]);
    expect(firstRes.entries).toContainEqual({
      kind: "images",
      fileName: "first-race.png",
      disposition: REFERENCED,
      reason: IN_USE,
    });
    expect(fs.readFileSync(firstPath, "utf8")).toBe("bytes-first");
    expect(fs.existsSync(orphanPath)).toBe(false);
  });

  it("登记失败不派发，终态写盘失败仍整组拒写，不依赖 30 秒或外部锁目录", () => {
    const fixture = createFixture();
    const { db, promptDb, imagesDir, videosDir } = fixture;
    const untouched = seedImage(imagesDir, "reserved.png", ORIGINAL);
    const remove = vi.fn((): typeof REMOVED => REMOVED);
    const warnings = vi.spyOn(console, "warn").mockImplementation(vi.fn());
    db.exec(INSERT_DENIED);
    const skipped = reclaimUnreferencedPromptMediaSync({
      database: db,
      candidates: {
        images: ["reserved.png"],
        videos: [],
      },
      imagesDir,
      videosDir,
      removeFileSync: remove,
    });
    expect(remove).not.toHaveBeenCalled();
    expect(skipped.reclaimed.images).toEqual([]);
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(untouched, "utf8")).toBe(ORIGINAL);
    expect(warnings).toHaveBeenCalled();
    db.exec("DROP TRIGGER fail_reservation");

    const { handle, stored, original } = reserve(fixture, "z.png");
    handle.stage();
    handle.enterRemoving();
    fs.renameSync(handle.stagedPath, stored);
    db.exec(UPDATE_DENIED);
    expect(() => handle.release(REMOVED)).toThrow();
    expect(states(db)).toHaveLength(1);
    expect(() => promptDb.create(payload("a.png", "z.png"))).toThrow();
    expect(promptDb.getAll()).toEqual([]);
    expect(db.inTransaction).toBe(false);
    db.exec("DROP TRIGGER fail_terminal");
    expect(() => promptDb.create(payload("z.png", "a.png"))).toThrow(PromptMediaReclaimConflictError);
    expect(states(db)[0].operation_id).toContain('"phase":"removed"');
    expect(fs.existsSync(original)).toBe(false);
    expect(fs.readFileSync(stored, "utf8")).toBe(ORIGINAL);
    expect(resolvePromptMediaLockScope(db).lockDir).toBeNull();
    const file = db.filePath;
    closeFixture(fixture);
    expect(readPersisted(file)).toEqual([]);
  });

  it("六个写入口在最外层提交前整笔回滚，原业务错误不被覆盖", () => {
    const fixture = createFixture(true);
    const { db, promptDb } = fixture;
    const base = promptDb.create(payload("existing.png"));
    const initial = promptDb.getVersions(base.id);
    intercept(fixture, "dead.png");
    const link = "![引用](local-image://dead.png)";
    const version = {
      ...initial[0],
      userPrompt: link,
    };
    const data = payload("fresh.png", "dead.png");
    const changes = [
      () => promptDb.create(data),
      () => promptDb.update(base.id, data),
      () => promptDb.createVersion(base.id, link),
      () => promptDb.insertVersionDirect({
        ...version,
        id: "brand-new",
        version: initial[0].version + 1,
      }),
      () => promptDb.replaceVersionsForRecovery([version]),
      () => promptDb.insertPromptDirect({
        ...base,
        id: "new-direct",
        description: link,
      }),
    ];
    for (const change of changes) {
      expect(change).toThrow(PromptMediaReclaimConflictError);
      expect(promptDb.getAll()).toEqual([base]);
      expect(promptDb.getVersions(base.id)).toEqual(initial);
    }

    let reachedEnd = false;
    const nested = db.transaction(() => {
      promptDb.create(payload("good.png"));
      promptDb.update(base.id, { userPrompt: link });
      reachedEnd = true;
    });
    expect(nested).toThrow(PromptMediaReclaimConflictError);
    expect(reachedEnd).toBe(true);
    expect(promptDb.getAll()).toEqual([base]);
    expect(promptDb.getVersions(base.id)).toEqual(initial);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.inTransaction).toBe(false);

    const abort = db.transaction(() => {
      promptDb.create(data);
      throw new Error("业务校验失败");
    });
    expect(abort).toThrow("业务校验失败");
  });

  it("长暂停和时钟回拨不清保护，无关裸名可存，双图重新发布校验与状态清除同时回滚", () => {
    const fixture = createFixture();
    const { db, promptDb } = fixture;
    const a = intercept(fixture, "a.png");
    const z = intercept(fixture, "z.png");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + CLOCK_JUMP_MS);
    promptDb.create(payload("hit.png"));
    clock.mockReturnValue(now - CLOCK_JUMP_MS);
    fs.writeFileSync(a.original, "new-first");
    for (const images of [["a.png", "z.png"], ["z.png", "a.png"]]) {
      expect(() => promptDb.create(payload(...images))).toThrow(PromptMediaReclaimConflictError);
      expect(states(db)).toHaveLength(2);
    }
    expect(() => promptDb.create(payload("local-image://z.png"))).toThrow(PromptMediaReclaimConflictError);
    expect(() => promptDb.create(payload("/api/media/images/%7A.png"))).toThrow(PromptMediaReclaimConflictError);
    fs.writeFileSync(z.original, "new-second");
    promptDb.create(payload("z.png", "a.png"));
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(a.original, "utf8")).toBe("new-first");
    expect(fs.readFileSync(z.original, "utf8")).toBe("new-second");
    expect(fs.readFileSync(a.stored, "utf8")).toBe(ORIGINAL);
    const file = db.filePath;
    closeFixture(fixture);
    expect(readPersisted(file)).toEqual([["hit.png"], ["z.png", "a.png"]]);
  });

  it("外层写事务内不处置，登记、暂存、回退前写方均可通知让步", () => {
    const fixture = createFixture(true);
    const { db, promptDb, imagesDir, videosDir } = fixture;
    const name = "before.png";
    const original = seedImage(imagesDir, name, ORIGINAL);
    const remove = vi.fn((): typeof REMOVED => REMOVED);
    db.transaction(() => {
      reclaimUnreferencedPromptMediaSync({
        database: db,
        candidates: {
          images: [name],
          videos: [],
        },
        imagesDir,
        videosDir,
        removeFileSync: remove,
      });
      promptDb.create(payload(name));
    })();
    expect(remove).not.toHaveBeenCalled();
    expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);
    for (const point of [RESERVED, STAGED, FALLBACK]) {
      const fileName = point + ".png";
      const current = reserve(fixture, fileName);
      if (point !== RESERVED) {
        current.handle.stage();
      }
      if (point === FALLBACK) {
        current.handle.enterRemoving();
      }
      expect(() => promptDb.create(payload(fileName))).toThrow(PromptMediaReclaimConflictError);
      expect(db.inTransaction).toBe(false);
      expect(current.handle.hasWaitingWriter()).toBe(true);
      if (point === STAGED) {
        expect(() => current.handle.enterRemoving()).toThrow(PromptMediaReclaimConflictError);
      }
      if (point === FALLBACK) {
        expect(() => current.handle.confirmFallback()).toThrow(PromptMediaReclaimConflictError);
      }
      current.handle.release(FAILED);
      expect(fs.readFileSync(current.original, "utf8")).toBe(ORIGINAL);
      expect(promptDb.create(payload(fileName)).images).toEqual([fileName]);
    }
  });

  it("已死进程只恢复登记过的原件和暂存，不补发删除，缺件拒写，旧操作无法解开新保护", () => {
    const fixture = createFixture();
    const { db } = fixture;
    const exited = Number(execFileSync(process.execPath, ["-p", "process.pid"]));
    for (const point of [RESERVED, STAGED, DISPATCHED, FALLBACK, GONE]) {
      const name = point + ".png";
      const { handle, stored, original } = reserve(fixture, name, exited);
      if (point !== RESERVED) {
        handle.stage();
      }
      if (point !== RESERVED && point !== STAGED) {
        handle.enterRemoving();
      }
      if (point === FALLBACK) {
        handle.confirmFallback();
      }
      if (point === GONE) {
        fs.renameSync(handle.stagedPath, stored);
      }
      const writer = new DatabaseAdapter(db.filePath);
      try {
        const save = () => new PromptDB(writer).create(payload(name));
        if (point === GONE) {
          expect(save).toThrow(PromptMediaReclaimConflictError);
          expect(fs.readFileSync(stored, "utf8")).toBe(ORIGINAL);
        } else {
          expect(save().images).toEqual([name]);
          expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);
        }
        expect(() => handle.release(REMOVED)).toThrow();
      } finally {
        writer.close();
      }
    }
    expect(states(db)).toHaveLength(1);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  it("原名已恢复但持续拒绝清理私有别名时，核对两端身份后允许保存", () => {
    const fixture = createFixture();
    const name = "persistent-denial.png";
    const { handle, original } = reserve(fixture, name);
    handle.stage();
    handle.enterRemoving();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const unlink = fs.unlinkSync;
    const denied = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (file !== handle.stagedPath) {
        expect(file).not.toBe(original);
        return unlink(file);
      }
      throw Object.assign(new Error("persistent denial"), { code: ACCESS_DENIED });
    });
    handle.release(FAILED);
    expect(denied).toHaveBeenCalledWith(handle.stagedPath);
    expect(warn).toHaveBeenCalled();
    denied.mockRestore();
    expect(fs.statSync(original).ino).toBe(fs.statSync(handle.stagedPath).ino);
    expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);
    expect(states(fixture.db)).toEqual([]);
    expect(fixture.promptDb.create(payload(name)).images).toEqual([name]);
    const file = fixture.db.filePath;
    closeFixture(fixture);
    expect(readPersisted(file)).toEqual([[name]]);
  });

  it("清理私有别名失败且原名被移走时，保留保护并拒绝悬空写入", () => {
    const fixture = createFixture();
    const name = "missing-on-restore.png";
    const { handle, original, stored } = reserve(fixture, name);
    handle.stage();
    handle.enterRemoving();
    const unlink = fs.unlinkSync;
    const denied = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (file !== handle.stagedPath) {
        expect(file).not.toBe(original);
        return unlink(file);
      }
      fs.renameSync(original, stored);
      throw Object.assign(new Error("original missing"), { code: ACCESS_DENIED });
    });
    expect(() => handle.release(FAILED)).toThrow();
    denied.mockRestore();
    expect(fs.existsSync(original)).toBe(false);
    expect(fs.readFileSync(stored, "utf8")).toBe(ORIGINAL);
    expect(states(fixture.db)).toHaveLength(1);
    expect(() => fixture.promptDb.create(payload(name))).toThrow();
    expect(fixture.promptDb.getAll()).toEqual([]);
  });

  it("发布先到则失败复原不覆盖新文件，跨盘改名失败也不发起删除", () => {
    const fixture = createFixture(true);
    const { promptDb, db, imagesDir, videosDir } = fixture;
    const { handle, original } = reserve(fixture, "replacement.png");
    handle.stage();
    handle.enterRemoving();
    fs.writeFileSync(original, "fresh");
    handle.release(FAILED);
    expect(fs.readFileSync(original, "utf8")).toBe("fresh");
    expect(fs.readFileSync(handle.stagedPath, "utf8")).toBe(ORIGINAL);
    expect(promptDb.create(payload("replacement.png")).images).toEqual(["replacement.png"]);
    expect(states(db)).toEqual([]);

    const cross = seedImage(imagesDir, "cross.png", ORIGINAL);
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (from === fs.realpathSync(cross)) {
        throw Object.assign(new Error("cannot stage across devices"), { code: CROSS_DEVICE });
      }
      rename(from, to);
    });
    const remove = vi.fn((): typeof REMOVED => REMOVED);
    const result = reclaimUnreferencedPromptMediaSync({
      database: db,
      candidates: {
        images: ["cross.png"],
        videos: [],
      },
      imagesDir,
      videosDir,
      removeFileSync: remove,
      logger: createSilentLogger(),
    });
    expect(result.skippedDueToIncompleteInventory).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(cross, "utf8")).toBe(ORIGINAL);
  });

  it.each(DISK_CASES)("暂存 %s 后发现磁盘背景引用 %s 则复原", (name, spelling) => {
    const fixture = createFixture();
    const { root, db, imagesDir } = fixture;
    const original = fs.realpathSync(seedImage(imagesDir, name, ORIGINAL));
    let background: string = name;
    if (isVolumeAlias(original, path.join(imagesDir, spelling))) {
      background = spelling;
    }
    const rename = fs.renameSync;
    let staged = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (from === original) {
        staged = true;
        fs.writeFileSync(
          path.join(root, "settings.json"),
          JSON.stringify({ backgroundImageFileName: background }),
        );
      }
    });
    const { result, remove } = checkAliasCleanup(fixture, name);
    expect(staged).toBe(true);
    expect(result.entries[0].disposition).toBe(REFERENCED);
    expect(remove).not.toHaveBeenCalled();
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(original, "utf8")).toBe(ORIGINAL);
  });

  it("限时等待只中止写入，不解禁活进程，不误拒无关图片和纯文本", () => {
    const fixture = createFixture(true);
    const { db, promptDb } = fixture;
    const { handle } = reserve(fixture, "remote.png", process.ppid);
    handle.stage();
    handle.enterRemoving();
    const refs = extractPromptWriteMediaRefs(payload("other.png", "remote.png"));
    const save = vi.fn(() => promptDb.create(payload("other.png", "remote.png")));
    const attempt = () => withPromptMediaWriteLocks(
      db,
      refs,
      save,
      {
        waitTimeoutMs: WAIT_LIMIT_MS,
        probeProcessLiveness: () => "unknown",
      },
    );
    expect(attempt).toThrow(TIMED_OUT);
    expect(db.inTransaction).toBe(false);
    expect(promptDb.getAll()).toEqual([]);
    expect(handle.hasWaitingWriter()).toBe(true);
    promptDb.create(payload());
    promptDb.create(payload("unrelated.png"));
    expect(promptDb.getAll()).toHaveLength(2);
    handle.release(FAILED);
  });

  it("CLI 工作区先发布有回收记录的同名附件，未受管裸名无需补文件", () => {
    const fixture = createFixture();
    const { db, promptDb, imagesDir } = fixture;
    const { item, original } = intercept(fixture, "bundle.png");
    const publish = () => republishReclaimedPromptMedia(
      db,
      item,
      imagesDir,
      () => Buffer.from("reimported"),
    );
    expect(publish()).toBe(true);
    expect(publish()).toBe(false);
    expect(states(db)).toHaveLength(1);
    const prompt = promptDb.create(payload("bundle.png", "legacy-bare.png"));
    expect(prompt.images).toEqual(["bundle.png", "legacy-bare.png"]);
    expect(states(db)).toEqual([]);
    expect(fs.readFileSync(original, "utf8")).toBe("reimported");
  });

  it("preserves subsequent candidates with zero removal calls when inventory becomes incomplete, maintenance activates, or re-verification throws mid-batch", async () => {
    const logger = createSilentLogger();

    // 1) 首项等待期间磁盘 settings.json 超限导致盘点不完整
    const incompleteFixture = createFixture();
    seedImage(incompleteFixture.imagesDir, "inc-first.png", "inc-1");
    const incSecondPath = seedImage(
      incompleteFixture.imagesDir,
      "inc-second.png",
      "inc-2",
    );
    const incCalls: string[] = [];
    let releaseInc!: () => void;
    const incGate = new Promise<void>((resolve) => {
      releaseInc = resolve;
    });

    const incBatch = reclaimUnreferencedPromptMedia({
      database: incompleteFixture.db,
      candidates: {
        images: ["inc-first.png", "inc-second.png"],
        videos: [],
      },
      imagesDir: incompleteFixture.imagesDir,
      videosDir: incompleteFixture.videosDir,
      rootPath: incompleteFixture.root,
      logger,
      removeFile: async (_targetPath, _kind, fileName) => {
        incCalls.push(fileName);
        if (fileName === "inc-first.png") {
          await incGate;
        }
        return REMOVED;
      },
    });

    fs.writeFileSync(
      path.join(incompleteFixture.root, "settings.json"),
      JSON.stringify({
        backgroundImageFileName: "inc-second.png",
        pad: "x".repeat(OVERSIZED_SETTINGS_BYTES),
      }),
    );
    releaseInc();

    const incRes = await incBatch;
    expect(incCalls).toEqual(["inc-first.png"]);
    expect(incRes.skippedDueToIncompleteInventory).toBe(true);
    expect(incRes.entries).toContainEqual({
      kind: "images",
      fileName: "inc-second.png",
      disposition: INCOMPLETE,
      reason: "legacy-settings-file-too-large",
    });
    expect(fs.readFileSync(incSecondPath, "utf8")).toBe("inc-2");

    // 2) 首项等待期间存储维护意图激活
    const maintFixture = createFixture();
    seedImage(maintFixture.imagesDir, "maint-first.png", "maint-1");
    const maintSecondPath = seedImage(
      maintFixture.imagesDir,
      "maint-second.png",
      "maint-2",
    );
    const maintCalls: string[] = [];
    let releaseMaint!: () => void;
    const maintGate = new Promise<void>((resolve) => {
      releaseMaint = resolve;
    });

    const maintBatch = reclaimUnreferencedPromptMedia({
      database: maintFixture.db,
      candidates: {
        images: ["maint-first.png", "maint-second.png"],
        videos: [],
      },
      imagesDir: maintFixture.imagesDir,
      videosDir: maintFixture.videosDir,
      rootPath: maintFixture.root,
      logger,
      removeFile: async (_targetPath, _kind, fileName) => {
        maintCalls.push(fileName);
        if (fileName === "maint-first.png") {
          await maintGate;
        }
        return REMOVED;
      },
    });

    const maintenance = acquireStorageMaintenanceIntent(maintFixture.root, {
      operationId: "mid-batch-restore",
      operationKind: "workspace-snapshot",
    });
    let maintRes;
    try {
      releaseMaint();
      maintRes = await maintBatch;
    } finally {
      maintenance.release();
    }
    expect(maintCalls).toEqual(["maint-first.png"]);
    expect(maintRes.skippedDueToLock).toBe(true);
    expect(maintRes.entries).toContainEqual({
      kind: "images",
      fileName: "maint-second.png",
      disposition: LOCKED,
      reason: MAINTENANCE,
    });
    expect(fs.readFileSync(maintSecondPath, "utf8")).toBe("maint-2");

    // 3) 首项等待期间数据库关闭导致复核查询报错（引用状态不确定）
    const closedFixture = createFixture();
    seedImage(closedFixture.imagesDir, "closed-first.png", "closed-1");
    const closedSecondPath = seedImage(
      closedFixture.imagesDir,
      "closed-second.png",
      "closed-2",
    );
    const closedCalls: string[] = [];
    let releaseClosed!: () => void;
    const closedGate = new Promise<void>((resolve) => {
      releaseClosed = resolve;
    });

    const closedBatch = reclaimUnreferencedPromptMedia({
      database: closedFixture.db,
      candidates: {
        images: ["closed-first.png", "closed-second.png"],
        videos: [],
      },
      imagesDir: closedFixture.imagesDir,
      videosDir: closedFixture.videosDir,
      logger,
      removeFile: async (_targetPath, _kind, fileName) => {
        closedCalls.push(fileName);
        if (fileName === "closed-first.png") {
          await closedGate;
        }
        return REMOVED;
      },
    });

    closeFixture(closedFixture);
    releaseClosed();

    const closedRes = await closedBatch;
    expect(closedCalls).toEqual(["closed-first.png"]);
    expect(closedRes.skippedDueToIncompleteInventory).toBe(true);
    expect(closedRes.entries).toContainEqual({
      kind: "images",
      fileName: "closed-second.png",
      disposition: INCOMPLETE,
      reason: RECHECK_FAILED,
    });
    expect(fs.readFileSync(closedSecondPath, "utf8")).toBe("closed-2");
  });
});
