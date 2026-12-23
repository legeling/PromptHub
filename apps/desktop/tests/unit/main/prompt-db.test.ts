import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { PromptDB } from "../../../src/main/database/prompt";
import {
  SCHEMA_TABLES,
  SCHEMA_INDEXES,
} from "../../../src/main/database/schema";
import DatabaseAdapter from "../../../src/main/database/sqlite";

/**
 * Integration tests for PromptDB using real in-memory SQLite.
 * These tests exercise actual SQL, triggers, and transactions.
 */
describe("PromptDB (in-memory SQLite)", () => {
  let rawDb: DatabaseAdapter.Database;
  let db: PromptDB;

  beforeEach(() => {
    rawDb = new DatabaseAdapter(":memory:");
    rawDb.pragma("journal_mode = WAL");
    rawDb.pragma("foreign_keys = ON");
    rawDb.exec(SCHEMA_TABLES);
    rawDb.exec(SCHEMA_INDEXES);
    db = new PromptDB(rawDb);
  });

  afterEach(() => {
    rawDb.close();
  });

  // ─────────────────────────────────────────────
  // create
  // ─────────────────────────────────────────────
  describe("create", () => {
    it("creates a prompt and returns it with generated id", () => {
      const prompt = db.create({
        title: "Test Prompt",
        userPrompt: "Hello {{name}}",
      });

      expect(prompt.id).toBeDefined();
      expect(prompt.id.length).toBeGreaterThan(0);
      expect(prompt.title).toBe("Test Prompt");
      expect(prompt.userPrompt).toBe("Hello {{name}}");
      expect(prompt.isFavorite).toBe(false);
      expect(prompt.isPinned).toBe(false);
      expect(prompt.usageCount).toBe(0);
      expect(prompt.promptType).toBe("text");
    });

    it("creates an initial version automatically", () => {
      const prompt = db.create({
        title: "Versioned",
        userPrompt: "content",
      });

      const versions = db.getVersions(prompt.id);
      expect(versions.length).toBe(1);
      expect(versions[0].version).toBe(1);
      expect(versions[0].note).toBe("Initial version");
    });

    it("stores optional fields correctly", () => {
      const prompt = db.create({
        title: "Full",
        userPrompt: "user",
        systemPrompt: "system",
        description: "desc",
        promptType: "image",
        variables: [{ name: "v1", type: "text", required: true }],
        tags: ["tag1", "tag2"],
        source: "https://example.com",
        notes: "some notes",
        images: ["img1.png"],
      });

      expect(prompt.systemPrompt).toBe("system");
      expect(prompt.description).toBe("desc");
      expect(prompt.promptType).toBe("image");
      expect(prompt.variables).toEqual([
        { name: "v1", type: "text", required: true },
      ]);
      expect(prompt.tags).toEqual(["tag1", "tag2"]);
      expect(prompt.source).toBe("https://example.com");
      expect(prompt.notes).toBe("some notes");
      expect(prompt.images).toEqual(["img1.png"]);
    });

    it("defaults empty arrays for variables, tags, images", () => {
      const prompt = db.create({ title: "Min", userPrompt: "p" });
      expect(prompt.variables).toEqual([]);
      expect(prompt.tags).toEqual([]);
      expect(prompt.images).toEqual([]);
    });
  });

  // ─────────────────────────────────────────────
  // getById
  // ─────────────────────────────────────────────
  describe("getById", () => {
    it("returns null for non-existent id", () => {
      expect(db.getById("non-existent")).toBeNull();
    });

    it("returns the correct prompt", () => {
      const created = db.create({ title: "Find Me", userPrompt: "content" });
      const found = db.getById(created.id);
      expect(found).not.toBeNull();
      expect(found!.title).toBe("Find Me");
    });
  });

  // ─────────────────────────────────────────────
  // getAll
  // ─────────────────────────────────────────────
  describe("getAll", () => {
    it("returns empty array when no prompts exist", () => {
      expect(db.getAll()).toEqual([]);
    });

    it("returns all prompts sorted by updated_at DESC", () => {
      // Insert with explicit timestamps to guarantee ordering
      const now = Date.now();
      rawDb
        .prepare(
          `INSERT INTO prompts (id, title, user_prompt, variables, tags, images, is_favorite, current_version, usage_count, prompt_type, created_at, updated_at)
           VALUES (?, ?, ?, '[]', '[]', '[]', 0, 1, 0, 'text', ?, ?)`,
        )
        .run("id-first", "First", "a", now - 2000, now - 2000);
      rawDb
        .prepare(
          `INSERT INTO prompts (id, title, user_prompt, variables, tags, images, is_favorite, current_version, usage_count, prompt_type, created_at, updated_at)
           VALUES (?, ?, ?, '[]', '[]', '[]', 0, 1, 0, 'text', ?, ?)`,
        )
        .run("id-second", "Second", "b", now - 1000, now - 1000);
      rawDb
        .prepare(
          `INSERT INTO prompts (id, title, user_prompt, variables, tags, images, is_favorite, current_version, usage_count, prompt_type, created_at, updated_at)
           VALUES (?, ?, ?, '[]', ?, '[]', 0, 1, 0, 'text', ?, ?)`,
        )
        .run(
          "s-gamma",
          "Gamma Prompt",
          "content gamma",
          '["coding","writing"]',
          now,
          now,
        );
    });
  });

  // ─────────────────────────────────────────────
  // update
  // ─────────────────────────────────────────────
  describe("update", () => {
    it("returns null for non-existent id", () => {
      expect(db.update("bad-id", { title: "New" })).toBeNull();
    });

    it("updates title", () => {
      const p = db.create({ title: "Old", userPrompt: "p" });
      const updated = db.update(p.id, { title: "New" });
      expect(updated!.title).toBe("New");

      // Verify persisted
      const fetched = db.getById(p.id);
      expect(fetched!.title).toBe("New");
    });

    it("creates a new version when content changes", () => {
      const p = db.create({ title: "V", userPrompt: "original" });
      expect(db.getVersions(p.id).length).toBe(1);

      const updated = db.update(p.id, { userPrompt: "modified" });
      const versions = db.getVersions(p.id);
      expect(versions.length).toBe(2);
      expect(updated?.currentVersion).toBe(2);
      expect(updated?.version).toBe(2);
    });

    it("does NOT create version for non-content changes (title only)", () => {
      const p = db.create({ title: "V", userPrompt: "p" });
      db.update(p.id, { title: "Renamed" });
      expect(db.getVersions(p.id).length).toBe(1); // Only the initial version
    });

    it("updates isFavorite boolean correctly", () => {
      const p = db.create({ title: "Fav", userPrompt: "p" });
      expect(p.isFavorite).toBe(false);

      db.update(p.id, { isFavorite: true });
      expect(db.getById(p.id)!.isFavorite).toBe(true);

      db.update(p.id, { isFavorite: false });
      expect(db.getById(p.id)!.isFavorite).toBe(false);
    });

    it("updates isPinned boolean correctly", () => {
      const p = db.create({ title: "Pin", userPrompt: "p" });
      db.update(p.id, { isPinned: true });
      expect(db.getById(p.id)!.isPinned).toBe(true);
    });

    it("updates multiple fields in one call", () => {
      const p = db.create({ title: "Multi", userPrompt: "p", tags: ["old"] });
      const updated = db.update(p.id, {
        title: "Multi Updated",
        tags: ["new1", "new2"],
        description: "added desc",
      });

      expect(updated!.title).toBe("Multi Updated");
      expect(updated!.tags).toEqual(["new1", "new2"]);
      expect(updated!.description).toBe("added desc");
    });
  });

  // ─────────────────────────────────────────────
  // delete
  // ─────────────────────────────────────────────
  describe("delete", () => {
    it("deletes an existing prompt and returns true", () => {
      const p = db.create({ title: "Del", userPrompt: "p" });
      expect(db.delete(p.id)).toBe(true);
      expect(db.getById(p.id)).toBeNull();
    });

    it("returns false when deleting non-existent id", () => {
      expect(db.delete("no-such-id")).toBe(false);
    });

    it("cascade-deletes associated versions", () => {
      const p = db.create({ title: "CasDel", userPrompt: "p" });
      db.update(p.id, { userPrompt: "v2" });
      expect(db.getVersions(p.id).length).toBe(2);

      db.delete(p.id);
      // Versions should be gone too (ON DELETE CASCADE)
      expect(db.getVersions(p.id)).toEqual([]);
    });
  });

  // ─────────────────────────────────────────────
  // hierarchical grouping
  // ─────────────────────────────────────────────
  describe("hierarchical grouping", () => {
    it("moves prompts under a logical parent and keeps sibling order contiguous", () => {
      const parent = db.create({ title: "Parent", userPrompt: "p" });
      const first = db.create({ title: "First", userPrompt: "p" });
      const second = db.create({ title: "Second", userPrompt: "p" });
      const third = db.create({ title: "Third", userPrompt: "p" });

      db.movePrompt(first.id, parent.id, 0);
      db.movePrompt(second.id, parent.id, 1);
      db.movePrompt(third.id, parent.id, 2);
      db.movePrompt(third.id, parent.id, 0);

      expect(db.getChildren(parent.id).map((prompt) => prompt.id)).toEqual([
        third.id,
        first.id,
        second.id,
      ]);
      expect(db.getChildren(parent.id).map((prompt) => prompt.order)).toEqual([
        0, 1, 2,
      ]);
    });

    it("rejects moving a prompt under itself", () => {
      const prompt = db.create({ title: "Self", userPrompt: "p" });

      expect(() => db.movePrompt(prompt.id, prompt.id, 0)).toThrow(
        "Cannot move a prompt under itself",
      );
      expect(db.getById(prompt.id)?.parentId).toBeNull();
    });

    it("rejects invalid parent and order inputs", () => {
      const prompt = db.create({ title: "Invalid Move", userPrompt: "p" });

      expect(() => db.movePrompt(prompt.id, "", 0)).toThrow(
        "Parent prompt id must be null or a non-empty string",
      );
      expect(() => db.movePrompt(prompt.id, null, -1)).toThrow(
        "Prompt order must be a non-negative number",
      );
      expect(() => db.movePrompt(prompt.id, "missing-parent", 0)).toThrow(
        "Parent prompt does not exist",
      );
      expect(db.getById(prompt.id)?.parentId).toBeNull();
    });

    it("rejects moving a prompt under one of its descendants", () => {
      const root = db.create({ title: "Root", userPrompt: "p" });
      const child = db.create({ title: "Child", userPrompt: "p" });
      const grandchild = db.create({ title: "Grandchild", userPrompt: "p" });

      db.movePrompt(child.id, root.id, 0);
      db.movePrompt(grandchild.id, child.id, 0);

      expect(() => db.movePrompt(root.id, grandchild.id, 0)).toThrow(
        "Cannot move a prompt under its descendant",
      );
      expect(db.getById(root.id)?.parentId).toBeNull();
      expect(db.getById(child.id)?.parentId).toBe(root.id);
      expect(db.getById(grandchild.id)?.parentId).toBe(child.id);
    });

    it("rolls back hierarchy and folder changes when a descendant folder write fails", () => {
      const folderId = "move-target-folder";
      rawDb.prepare("INSERT INTO folders (id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(folderId, "Target", 0, 1, 1);
      const parent = db.create({ title: "Target", userPrompt: "target", folderId });
      const root = db.create({ title: "Moved root", userPrompt: "root" });
      const child = db.create({ title: "Descendant", userPrompt: "child", parentId: root.id });
      rawDb.exec("CREATE TEMP TRIGGER reject_descendant_folder BEFORE UPDATE OF folder_id ON prompts WHEN OLD.title = 'Descendant' BEGIN SELECT RAISE(ABORT, 'Injected folder update failure'); END");
      const before = db.getAll();
      expect(() => db.movePrompt(root.id, parent.id, 0)).toThrow("Injected folder update failure");
      expect(db.getAll()).toEqual(before);
      rawDb.exec("DROP TRIGGER reject_descendant_folder");
      db.movePrompt(root.id, parent.id, 0);
      expect(db.getById(root.id)).toMatchObject({ parentId: parent.id, folderId });
      expect(db.getById(child.id)).toMatchObject({ parentId: root.id, folderId });
    });

    it("adopts the parent folder and cascades to the whole subtree when moving under a node in another folder", () => {
      const seedFolder = (id: string) => {
        rawDb
          .prepare(
            "INSERT INTO folders (id, name, created_at) VALUES (?, ?, ?)"
          )
          .run(id, id, 1_700_000_000_000);
      };
      seedFolder("folder-Y-test");
      seedFolder("folder-X-test");
      const parentY = db.create({
        title: "ParentY",
        userPrompt: "p",
        folderId: "folder-Y-test",
      });
      const childX = db.create({
        title: "ChildX",
        userPrompt: "p",
        folderId: "folder-X-test",
      });
      const grandX = db.create({
        title: "GrandX",
        userPrompt: "p",
        folderId: "folder-X-test",
      });

      // Build A(fX) -> grand(fX) subtree first.
      db.movePrompt(grandX.id, childX.id, 0);

      // Now move the whole subtree under a different-folder parent.
      db.movePrompt(childX.id, parentY.id, 0);

      expect(db.getById(childX.id)?.folderId).toBe("folder-Y-test");
      expect(db.getById(grandX.id)?.folderId).toBe("folder-Y-test");
    });

    it("adopts a null folder when the target parent itself has no folder", () => {
      rawDb
        .prepare(
          "INSERT INTO folders (id, name, created_at) VALUES (?, ?, ?)"
        )
        .run("folder-adopt-null", "adopt-null", 1_700_000_000_000);
      const rootlessParent = db.create({
        title: "Rootless",
        userPrompt: "p",
      });
      const folderChild = db.create({
        title: "FolderChild",
        userPrompt: "p",
        folderId: "folder-adopt-null",
      });

      db.movePrompt(folderChild.id, rootlessParent.id, 0);

      expect(db.getById(folderChild.id)?.folderId).toBeNull();
    });

    it("keeps the moved prompt's own folder when moving it to the root level", () => {
      rawDb
        .prepare(
          "INSERT INTO folders (id, name, created_at) VALUES (?, ?, ?)"
        )
        .run("keep-folder", "keep", 1_700_000_000_000);
      const node = db.create({
        title: "KeepFolder",
        userPrompt: "p",
        folderId: "keep-folder",
      });

      db.movePrompt(node.id, null, 0);

      expect(db.getById(node.id)?.folderId).toBe("keep-folder");
    });

    it("clears child parentId instead of deleting children when a parent prompt is deleted", () => {
      const parent = db.create({ title: "Parent", userPrompt: "p" });
      const child = db.create({ title: "Child", userPrompt: "p" });

      db.movePrompt(child.id, parent.id, 0);
      expect(db.getById(child.id)?.parentId).toBe(parent.id);

      expect(db.delete(parent.id)).toBe(true);

      const remainingChild = db.getById(child.id);
      expect(remainingChild).not.toBeNull();
      expect(remainingChild?.parentId).toBeNull();
    });
  });

  // ─────────────────────────────────────────────
  // search
  // ─────────────────────────────────────────────
  describe("search", () => {
    beforeEach(() => {
      // Use explicit timestamps to guarantee deterministic ordering
      const now = Date.now();
      rawDb
        .prepare(
          `INSERT INTO prompts (id, title, user_prompt, variables, tags, images, is_favorite, current_version, usage_count, prompt_type, created_at, updated_at)
           VALUES (?, ?, ?, '[]', ?, '[]', 0, 1, 0, 'text', ?, ?)`,
        )
        .run(
          "s-alpha",
          "Alpha Prompt",
          "content alpha",
          '["coding"]',
          now - 2000,
          now - 2000,
        );
      rawDb
        .prepare(
          `INSERT INTO prompts (id, title, user_prompt, variables, tags, images, is_favorite, current_version, usage_count, prompt_type, created_at, updated_at)
           VALUES (?, ?, ?, '[]', ?, '[]', 0, 1, 0, 'text', ?, ?)`,
        )
        .run(
          "s-beta",
          "Beta Prompt",
          "content beta",
          '["writing"]',
          now - 1000,
          now - 1000,
        );
      rawDb
        .prepare(
          `INSERT INTO prompts (id, title, user_prompt, variables, tags, images, is_favorite, current_version, usage_count, prompt_type, created_at, updated_at)
           VALUES (?, ?, ?, '[]', ?, '[]', 0, 1, 0, 'text', ?, ?)`,
        )
        .run(
          "s-gamma",
          "Gamma Prompt",
          "content gamma",
          '["coding","writing"]',
          now,
          now,
        );

      // Populate FTS index
      rawDb.exec(`
        INSERT INTO prompts_fts (rowid, title, description, user_prompt, system_prompt, tags)
        SELECT rowid, title, description, user_prompt, system_prompt, tags FROM prompts
      `);
    });

    it("returns all prompts when no filters", () => {
      const results = db.search({});
      expect(results.length).toBe(3);
    });

    it("filters by keyword via FTS", () => {
      const results = db.search({ keyword: "alpha" });
      expect(results.length).toBe(1);
      expect(results[0].title).toBe("Alpha Prompt");
    });

    it("filters by tags", () => {
      const results = db.search({ tags: ["coding"] });
      expect(results.length).toBe(2);
    });

    it("supports pagination with limit and offset", () => {
      const page1 = db.search({ limit: 2 });
      expect(page1.length).toBe(2);

      const page2 = db.search({ limit: 2, offset: 2 });
      expect(page2.length).toBe(1);
    });

    it("sorts by title ASC", () => {
      const results = db.search({ sortBy: "title", sortOrder: "asc" });
      expect(results[0].title).toBe("Alpha Prompt");
      expect(results[2].title).toBe("Gamma Prompt");
    });

    it("sorts by updatedAt DESC by default", () => {
      const results = db.search({});
      // Most recently created (Gamma) should be first
      expect(results[0].title).toBe("Gamma Prompt");
    });

    it("escapes FTS special characters in keyword", () => {
      // This should not throw even with special FTS chars
      const results = db.search({ keyword: 'test"OR"hack' });
      expect(results.length).toBe(0);
    });

    // ─── v0.6.2 db-prompt-fts-tokenized-search (FR-FTS-001..003) ───

    it("matches prompts when multi-word terms are non-adjacent", () => {
      // "alpha" only exists in the title and "content" only in user_prompt;
      // the legacy whole-keyword phrase query returned nothing here.
      const results = db.search({ keyword: "alpha content" });
      expect(results.map((r) => r.title)).toEqual(["Alpha Prompt"]);
    });

    it("requires all terms present (AND semantics, no cross-row mixing)", () => {
      // no single prompt contains both "alpha" and "beta"
      expect(db.search({ keyword: "alpha beta" })).toEqual([]);
    });

    it("treats whitespace-only keywords as no keyword filter", () => {
      expect(db.search({ keyword: "   " }).length).toBe(3);
      expect(db.search({ keyword: "\t " }).length).toBe(3);
    });

    it("keeps single-word keyword behavior unchanged", () => {
      expect(db.search({ keyword: "gamma" }).map((r) => r.title)).toEqual([
        "Gamma Prompt",
      ]);
    });

    it("survives FTS operator terms and unbalanced quotes without corrupting data", () => {
      const hostile = [
        "a AND b",
        "OR",
        "(alpha)",
        "alpha*",
        "^beta",
        "NEAR alpha",
        'alpha " " beta',
        '"',
        '""',
        `"alpha" "beta"`,
      ];
      for (const keyword of hostile) {
        const results = db.search({ keyword });
        expect(Array.isArray(results)).toBe(true);
      }
      const count = rawDb
        .prepare("SELECT COUNT(*) AS c FROM prompts")
        .get() as { c: number };
      expect(count.c).toBe(3);
    });

    it("aligns PromptDB.search with buildPromptKeywordFilterSql for CJK mid/tail substrings, English body/notes, JSON tags safety, LIKE escaping, null bytes, and multi-word AND", () => {
      const cjkTitle = db.create({
        title: "赛博朋克视觉规范",
        userPrompt: "基础中文正文",
        tags: ["视觉"],
      });
      const cjkBodyAndNotes = db.create({
        title: "普通归档模板",
        description: "日常文档",
        systemPrompt: "遵循严苛审核条款",
        systemPromptEn: "Enforce strict compliance rules",
        userPrompt: "请核对灯具盘点备用清单",
        userPromptEn: "Generate cinematic portrait --ar 16:9",
        notes: "季度复盘备注：100% 覆盖 snake_case 命名",
        tags: ["alpha", "beta"],
      });
      const jsonPunctuationTags = db.create({
        title: "符号标签条目",
        userPrompt: "plain body",
        tags: ["[wip]", "docs,shared", 'say "hi"'],
      });
      db.create({
        title: "通配误报样本",
        userPrompt: "1000 snakeXcase",
        tags: [],
      });

      // 中文标题句中/结尾子串与正文/系统提示词/英文正文/备注任意子串
      expect(db.search({ keyword: "朋克" }).map((r) => r.id)).toEqual([
        cjkTitle.id,
      ]);
      expect(db.search({ keyword: "视觉规范" }).map((r) => r.id)).toEqual([
        cjkTitle.id,
      ]);
      expect(db.search({ keyword: "盘点备用" }).map((r) => r.id)).toEqual([
        cjkBodyAndNotes.id,
      ]);
      expect(db.search({ keyword: "严苛审核" }).map((r) => r.id)).toEqual([
        cjkBodyAndNotes.id,
      ]);
      expect(db.search({ keyword: "STRICT COMPLIANCE" }).map((r) => r.id)).toEqual([
        cjkBodyAndNotes.id,
      ]);
      expect(db.search({ keyword: "--AR 16:9" }).map((r) => r.id)).toEqual([
        cjkBodyAndNotes.id,
      ]);
      expect(db.search({ keyword: "季度复盘" }).map((r) => r.id)).toEqual([
        cjkBodyAndNotes.id,
      ]);

      // LIKE 通配符安全转义（% / _）
      expect(db.search({ keyword: "100%" }).map((r) => r.id)).toEqual([
        cjkBodyAndNotes.id,
      ]);
      expect(db.search({ keyword: "snake_case" }).map((r) => r.id)).toEqual([
        cjkBodyAndNotes.id,
      ]);

      // JSON tags 语法字符不误命中普通记录
      expect(db.search({ keyword: "[" }).map((r) => r.id)).toEqual([
        jsonPunctuationTags.id,
      ]);
      expect(db.search({ keyword: "," }).map((r) => r.id)).toEqual([
        jsonPunctuationTags.id,
      ]);
      expect(db.search({ keyword: '"' }).map((r) => r.id)).toEqual([
        jsonPunctuationTags.id,
      ]);

      // 空格多词跨字段严格 AND（标题/系统/正文/备注/标签跨列）且兼容历史 matchHanTitlePrefix 参数
      expect(
        db
          .search({ keyword: "盘点备用 季度复盘 alpha", matchHanTitlePrefix: true })
          .map((r) => r.id),
      ).toEqual([cjkBodyAndNotes.id]);
      expect(db.search({ keyword: "朋克 季度复盘" })).toEqual([]);

      // 空字节直接拦截止损返回空数组且不执行 SQL
      const prepareSpy = vi.spyOn(rawDb, "prepare");
      expect(db.search({ keyword: "朋克\0注入" })).toEqual([]);
      expect(prepareSpy).not.toHaveBeenCalled();
    });

    it("matches non-ASCII Unicode case variants and NFC/NFD forms in PromptDB.search and safely handles NULL/non-string SQL values", () => {
      const cafeTitle = db.create({
        title: "CAFÉ 夏季菜单",
        userPrompt: "冷萃新品",
        tags: ["CAFÉ"],
      });
      const cafeBody = db.create({
        title: "法文校对",
        userPrompt: "保留品牌 CAFÉ 原文",
        notes: "Über 德语批注",
        tags: ["ÑOÑO"],
      });
      const nfdRow = db.create({
        title: "CAFE\u0301 归档",
        description: "МОСКВА 俄语摘要",
        userPrompt: "U\u0308BER 与 N\u0303OÑO 对照",
        tags: ["МОСКВА"],
      });
      db.create({
        title: "纯 ASCII 对照",
        userPrompt: "plain cafe without diacritic",
        tags: ["ascii"],
      });

      const expectedCafe = [cafeTitle.id, cafeBody.id, nfdRow.id].sort();
      expect(
        db
          .search({ keyword: "CAFÉ" })
          .map((row) => row.id)
          .sort(),
      ).toEqual(expectedCafe);
      expect(
        db
          .search({ keyword: "café" })
          .map((row) => row.id)
          .sort(),
      ).toEqual(expectedCafe);
      expect(
        db
          .search({ keyword: "CAFE\u0301" })
          .map((row) => row.id)
          .sort(),
      ).toEqual(expectedCafe);
      expect(
        db.search({ keyword: "CAFÉ 原文" }).map((row) => row.id),
      ).toEqual([cafeBody.id]);
      expect(
        db.search({ keyword: "café 原文" }).map((row) => row.id),
      ).toEqual([cafeBody.id]);
      expect(
        db
          .search({ keyword: "über" })
          .map((row) => row.id)
          .sort(),
      ).toEqual([cafeBody.id, nfdRow.id].sort());
      expect(
        db
          .search({ keyword: "ñoño" })
          .map((row) => row.id)
          .sort(),
      ).toEqual([cafeBody.id, nfdRow.id].sort());
      expect(
        db.search({ keyword: "москва" }).map((row) => row.id),
      ).toEqual([nfdRow.id]);

      // 直接核验自定义 SQL 标量函数对 NULL、数字、空串与 NFD 的安全兜底，绝不在 SQL 执行期抛错
      const probe = rawDb
        .prepare(
          "SELECT prompthub_search_norm(NULL) AS nilVal, prompthub_search_norm(42) AS numVal, prompthub_search_norm('') AS emptyVal, prompthub_search_norm(?) AS nfdVal",
        )
        .get("CAFE\u0301") as {
        nilVal: string;
        numVal: string;
        emptyVal: string;
        nfdVal: string;
      };
      expect(probe).toEqual({
        nilVal: "",
        numVal: "42",
        emptyVal: "",
        nfdVal: "café",
      });
    });

    it("folds Greek final sigma consistently in PromptDB.search and prompthub_search_norm while preserving diacritics", () => {
      const greekTitle = db.create({
        title: "ΚΟΣΜΟΣ 标题",
        userPrompt: "普通希腊正文",
        notes: "标题专属备注",
        tags: ["希腊标题"],
      });
      const greekBody = db.create({
        title: "希腊正文样本",
        userPrompt: "正文包含 ΚΟΣΜΟΣ 词条",
        notes: "正文专属备注",
        tags: ["希腊正文"],
      });
      const greekTag = db.create({
        title: "希腊标签样本",
        userPrompt: "普通标签测试正文",
        notes: "标签专属备注",
        tags: ["ΚΟΣΜΟΣ"],
      });
      db.create({
        title: "CAFÉ 重音保留对照",
        userPrompt: "仅包含带重音 CAFÉ",
        tags: ["CAFÉ"],
      });

      const expectedGreek = [greekTitle.id, greekBody.id, greekTag.id].sort();
      const sigmaQueries = [
        "ΚΟΣΜΟΣ",
        "κοσμος",
        "ΚΟΣ",
        "κοσ",
        "κος",
        "ΚοΣ",
        "κοΣ",
        "ΟΣ",
        "Σ",
        "ς",
        "σ",
      ];
      for (const keyword of sigmaQueries) {
        expect(
          db
            .search({ keyword })
            .map((row) => row.id)
            .sort(),
        ).toEqual(expectedGreek);
      }

      expect(
        db.search({ keyword: "ΚΟΣ 标题专属备注" }).map((row) => row.id),
      ).toEqual([greekTitle.id]);
      expect(
        db.search({ keyword: "κος 正文专属备注" }).map((row) => row.id),
      ).toEqual([greekBody.id]);
      expect(
        db.search({ keyword: "ΚοΣ 标签专属备注" }).map((row) => row.id),
      ).toEqual([greekTag.id]);
      expect(
        db.search({ keyword: "κοΣ 标签专属备注" }).map((row) => row.id),
      ).toEqual([greekTag.id]);
      expect(db.search({ keyword: "cafe" })).toEqual([]);

      const sigmaProbe = rawDb
        .prepare(
          "SELECT prompthub_search_norm(?) AS fullWord, prompthub_search_norm(?) AS upperPrefix, prompthub_search_norm(?) AS lowerFinal, prompthub_search_norm(?) AS mixedOne, prompthub_search_norm(?) AS mixedTwo, prompthub_search_norm(?) AS finalOnly",
        )
        .get("ΚΟΣΜΟΣ", "ΚΟΣ", "κος", "ΚοΣ", "κοΣ", "ς") as {
        fullWord: string;
        upperPrefix: string;
        lowerFinal: string;
        mixedOne: string;
        mixedTwo: string;
        finalOnly: string;
      };
      expect(sigmaProbe).toEqual({
        fullWord: "κοσμοσ",
        upperPrefix: "κοσ",
        lowerFinal: "κοσ",
        mixedOne: "κοσ",
        mixedTwo: "κοσ",
        finalOnly: "σ",
      });
    });
  });

  // ─────────────────────────────────────────────
  // incrementUsage
  // ─────────────────────────────────────────────
  describe("incrementUsage", () => {
    it("increments usage count by 1", () => {
      const p = db.create({ title: "Usage", userPrompt: "p" });
      expect(p.usageCount).toBe(0);

      db.incrementUsage(p.id);
      expect(db.getById(p.id)!.usageCount).toBe(1);

      db.incrementUsage(p.id);
      db.incrementUsage(p.id);
      expect(db.getById(p.id)!.usageCount).toBe(3);
    });

    it("incrementUsageAndReturn increments usageCount atomically without modifying updatedAt", () => {
      const created = db.create({ title: "Stable Timestamp", userPrompt: "p" });
      const originalUpdatedAt = created.updatedAt;
      const originalCreatedAt = created.createdAt;

      // Force an older stored updated_at so any unintended Date.now() refresh is immediately caught.
      const fixedPastTimestampMs = Date.UTC(2025, 0, 15, 8, 30, 45, 123);
      rawDb
        .prepare("UPDATE prompts SET updated_at = ? WHERE id = ?")
        .run(fixedPastTimestampMs, created.id);
      const expectedUpdatedAt = new Date(fixedPastTimestampMs).toISOString();

      const afterFirst = db.incrementUsageAndReturn(created.id);
      expect(afterFirst).not.toBeNull();
      expect(afterFirst!.usageCount).toBe(1);
      expect(afterFirst!.updatedAt).toBe(expectedUpdatedAt);
      expect(afterFirst!.createdAt).toBe(originalCreatedAt);

      const afterSecond = db.incrementUsageAndReturn(created.id);
      expect(afterSecond).not.toBeNull();
      expect(afterSecond!.usageCount).toBe(2);
      expect(afterSecond!.updatedAt).toBe(expectedUpdatedAt);
      expect(afterSecond!.updatedAt).not.toBe(originalUpdatedAt);

      const persisted = db.getById(created.id);
      expect(persisted).toMatchObject({
        usageCount: 2,
        updatedAt: expectedUpdatedAt,
      });

      expect(db.incrementUsageAndReturn("missing-prompt-id")).toBeNull();
    });
  });

  // ─────────────────────────────────────────────
  // createVersion / getVersions
  // ─────────────────────────────────────────────
  describe("versioning", () => {
    it("creates sequential versions", () => {
      const p = db.create({ title: "V", userPrompt: "v1" });
      db.update(p.id, { userPrompt: "v2" });
      db.update(p.id, { systemPrompt: "sys" });

      const versions = db.getVersions(p.id);
      expect(versions.length).toBe(3);
      // Ordered DESC
      expect(versions[0].version).toBeGreaterThan(versions[1].version);
    });

    it("returns null when creating version for non-existent prompt", () => {
      expect(db.createVersion("bad-id")).toBeNull();
    });

    it("captures current prompt content in version snapshot", () => {
      const p = db.create({
        title: "Snap",
        userPrompt: "original",
        systemPrompt: "sys",
      });
      db.update(p.id, { userPrompt: "updated" });

      const versions = db.getVersions(p.id);
      // The first version (oldest) should have 'original'
      const oldest = versions[versions.length - 1];
      expect(oldest.userPrompt).toBe("original");
      expect(oldest.systemPrompt).toBe("sys");
    });

    it("continues versioning after direct import stores the latest version number", () => {
      db.insertPromptDirect({
        id: "imported-prompt",
        title: "Imported",
        description: null,
        promptType: "text",
        systemPrompt: null,
        systemPromptEn: null,
        userPrompt: "v2",
        userPromptEn: null,
        variables: [],
        tags: [],
        folderId: null,
        images: [],
        videos: [],
        isFavorite: false,
        isPinned: false,
        version: 2,
        currentVersion: 2,
        usageCount: 0,
        source: null,
        notes: null,
        lastAiResponse: null,
        createdAt: "2026-04-20T00:00:00.000Z",
        updatedAt: "2026-04-20T00:00:00.000Z",
      });
      db.insertVersionDirect({
        id: "imported-v1",
        promptId: "imported-prompt",
        version: 1,
        systemPrompt: null,
        systemPromptEn: null,
        userPrompt: "v1",
        userPromptEn: null,
        variables: [],
        note: "Initial version",
        aiResponse: null,
        createdAt: "2026-04-20T00:00:00.000Z",
      });
      db.insertVersionDirect({
        id: "imported-v2",
        promptId: "imported-prompt",
        version: 2,
        systemPrompt: null,
        systemPromptEn: null,
        userPrompt: "v2",
        userPromptEn: null,
        variables: [],
        note: null,
        aiResponse: null,
        createdAt: "2026-04-20T00:01:00.000Z",
      });

      const updated = db.update("imported-prompt", { userPrompt: "v3" });

      expect(updated?.currentVersion).toBe(3);
      expect(updated?.version).toBe(3);
      const versions = db.getVersions("imported-prompt");
      expect(versions).toHaveLength(3);
      expect(versions[0]?.version).toBe(3);
      expect(versions[1]?.version).toBe(2);
      expect(versions[2]?.version).toBe(1);
    });

    it("preserves ownership and visibility during direct restore", () => {
      rawDb
        .prepare(
          "INSERT INTO users (id, username, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("user-1", "owner", "hash", 1, 1);
      db.insertPromptDirect({
        id: "shared-import",
        ownerUserId: "user-1",
        visibility: "shared",
        title: "Shared import",
        userPrompt: "content",
        variables: [],
        tags: [],
        images: [],
        videos: [],
        isFavorite: false,
        isPinned: false,
        version: 1,
        currentVersion: 1,
        usageCount: 0,
        createdAt: "2026-08-11T00:00:00.000Z",
        updatedAt: "2026-08-11T00:00:00.000Z",
      });

      expect(db.getById("shared-import")).toMatchObject({
        ownerUserId: "user-1",
        visibility: "shared",
      });
    });

    it("does not delete the initial v1 snapshot", () => {
      const p = db.create({ title: "Protected baseline", userPrompt: "v1" });
      db.update(p.id, { userPrompt: "v2" });
      const versions = db.getVersions(p.id);
      const initial = versions.find((version) => version.version === 1)!;
      const second = versions.find((version) => version.version === 2)!;

      expect(db.deleteVersion(initial.id)).toBe(false);
      expect(
        db.getVersions(p.id).some((version) => version.version === 1),
      ).toBe(true);

      expect(db.deleteVersion(second.id)).toBe(true);
      expect(db.getVersions(p.id).map((version) => version.version)).toEqual([
        1,
      ]);
    });
  });

  // ─────────────────────────────────────────────
  // rollback
  // ─────────────────────────────────────────────
  describe("rollback", () => {
    it("restores prompt content from a specific version", () => {
      const p = db.create({
        title: "Roll",
        userPrompt: "v1-content",
        systemPrompt: "v1-sys",
      });
      db.update(p.id, { userPrompt: "v2-content", systemPrompt: "v2-sys" });

      // Rollback to version 1
      const rolled = db.rollback(p.id, 1);
      expect(rolled).not.toBeNull();
      expect(rolled!.userPrompt).toBe("v1-content");
      expect(rolled!.systemPrompt).toBe("v1-sys");

      // Verify persisted
      const fetched = db.getById(p.id);
      expect(fetched!.userPrompt).toBe("v1-content");
    });

    it("returns null for non-existent version", () => {
      const p = db.create({ title: "No", userPrompt: "p" });
      expect(db.rollback(p.id, 999)).toBeNull();
    });

    it("returns null for non-existent prompt", () => {
      expect(db.rollback("bad-id", 1)).toBeNull();
    });
  });

  // ─────────────────────────────────────────────
  // folder association
  // ─────────────────────────────────────────────
  describe("folder association", () => {
    it("supports creating prompt with folderId", () => {
      // Create a folder first
      rawDb
        .prepare(
          "INSERT INTO folders (id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("f1", "Folder 1", 0, Date.now(), Date.now());

      const p = db.create({
        title: "In Folder",
        userPrompt: "p",
        folderId: "f1",
      });
      expect(p.folderId).toBe("f1");
    });

    it("can search by folderId", () => {
      rawDb
        .prepare(
          "INSERT INTO folders (id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("f1", "Folder 1", 0, Date.now(), Date.now());

      db.create({ title: "In F1", userPrompt: "p", folderId: "f1" });
      db.create({ title: "No Folder", userPrompt: "p" });

      const results = db.search({ folderId: "f1" });
      expect(results.length).toBe(1);
      expect(results[0].title).toBe("In F1");
    });

    it("can search by isFavorite", () => {
      const p = db.create({ title: "Fav", userPrompt: "p" });
      db.update(p.id, { isFavorite: true });
      db.create({ title: "Not Fav", userPrompt: "p" });

      const results = db.search({ isFavorite: true });
      expect(results.length).toBe(1);
      expect(results[0].title).toBe("Fav");
    });
  });

  // ─────────────────────────────────────────────
  // Adversarial / fuzz-style boundary tests
  // ─────────────────────────────────────────────
  describe("adversarial inputs", () => {
    it.each([
      "title", "description", "systemPrompt", "systemPromptEn",
      "userPrompt", "userPromptEn", "source", "notes",
    ])("rejects null bytes in %s before create or update writes", (field) => {
      const original = db.create({ title: "Safe", userPrompt: "intact suffix" });
      const versions = db.getVersions(original.id);
      expect(() => db.create({
        title: "Rejected", userPrompt: "body", [field]: "before\0after",
      })).toThrow(/null bytes/u);
      expect(() => db.update(original.id, { [field]: "before\0after" }))
        .toThrow(/null bytes/u);
      expect(db.getAll()).toEqual([original]);
      expect(db.getVersions(original.id)).toEqual(versions);
    });

    it("rejects truncated AI responses, version notes and direct restore rows atomically", () => {
      const original = db.create({ title: "Safe", userPrompt: "intact suffix" });
      const versions = db.getVersions(original.id);
      expect(() => db.update(original.id, { lastAiResponse: "before\0after" }))
        .toThrow(/null bytes/u);
      expect(() => db.createVersion(original.id, "before\0after"))
        .toThrow(/null bytes/u);
      expect(() => db.insertPromptDirect({ ...original, userPrompt: "before\0after" }))
        .toThrow(/null bytes/u);
      expect(() => db.insertVersionDirect({ ...versions[0], id: "restored", aiResponse: "before\0after" }))
        .toThrow(/null bytes/u);
      expect(db.getAll()).toEqual([original]);
      expect(db.getVersions(original.id)).toEqual(versions);
    });

    // SQL injection attempts — the search method uses parameterized queries
    // but the tag filter uses LIKE with string interpolation (`%"${tag}"%`)
    it("keyword with SQL injection attempt does not corrupt results", () => {
      db.create({ title: "Safe", userPrompt: "content" });
      // Classic SQL injection attempts
      const injections = [
        "'; DROP TABLE prompts; --",
        '" OR 1=1 --',
        "UNION SELECT * FROM settings",
        "1; DELETE FROM prompts WHERE 1=1",
        "Robert'); DROP TABLE prompts;--",
      ];
      for (const injection of injections) {
        expect(() => db.search({ keyword: injection })).not.toThrow();
      }
      // Table should still be intact
      expect(db.getAll().length).toBe(1);
    });

    it("tag filter with SQL injection attempt does not corrupt data", () => {
      db.create({ title: "Tagged", userPrompt: "p", tags: ["safe"] });
      // Tag filter uses: tags LIKE '%"${tag}"%' — test for escaping
      const maliciousTags = [
        '%" OR 1=1 --',
        "tag'; DROP TABLE prompts;--",
        '%"]; DELETE FROM prompts; --',
      ];
      for (const tag of maliciousTags) {
        expect(() => db.search({ tags: [tag] })).not.toThrow();
      }
      expect(db.getAll().length).toBe(1);
    });

    // FTS special characters
    it("FTS search handles all FTS5 special operators", () => {
      db.create({ title: "Normal", userPrompt: "hello world" });
      const specials = [
        "hello AND world",
        "hello OR world",
        "hello NOT world",
        "hello NEAR world",
        "hello*",
        '"hello world"',
        "col:hello",
        "{col1 col2}:hello",
        "^hello",
      ];
      for (const kw of specials) {
        expect(() => db.search({ keyword: kw })).not.toThrow();
      }
    });

    // Unicode / CJK / emoji in all fields
    it("stores and retrieves CJK/emoji content correctly", () => {
      const p = db.create({
        title: "日本語テスト 🎌",
        userPrompt: "请输入{{变量名}}的值",
        systemPrompt: "Вы — помощник 🤖",
        description: "Ελληνικά κείμενο",
        tags: ["标签", "タグ", "тег"],
        notes: "🏳️‍🌈🏴‍☠️",
      });

      const fetched = db.getById(p.id)!;
      expect(fetched.title).toBe("日本語テスト 🎌");
      expect(fetched.userPrompt).toBe("请输入{{变量名}}的值");
      expect(fetched.systemPrompt).toBe("Вы — помощник 🤖");
      expect(fetched.tags).toEqual(["标签", "タグ", "тег"]);
    });

    // Very large JSON in variables
    it("handles large nested variables array", () => {
      const bigVars = Array.from({ length: 100 }, (_, i) => ({
        name: `var_${i}`,
        type: "text" as const,
        required: i % 2 === 0,
        defaultValue: "x".repeat(1000),
      }));

      const p = db.create({
        title: "BigVars",
        userPrompt: "p",
        variables: bigVars,
      });

      const fetched = db.getById(p.id)!;
      expect(fetched.variables.length).toBe(100);
      expect(fetched.variables[99].name).toBe("var_99");
      expect(fetched.variables[0].defaultValue).toBe("x".repeat(1000));
    });

    // Empty string vs null distinction
    it("distinguishes empty string from null in optional fields", () => {
      const p = db.create({
        title: "EmptyVsNull",
        userPrompt: "p",
        description: "",
        systemPrompt: "",
        source: "",
        notes: "",
      });

      // Due to `data.description || null`, empty string becomes null
      // This tests the ACTUAL behavior (which may be a design decision or bug)
      const fetched = db.getById(p.id)!;
      // `|| null` converts empty string to null — verify actual behavior
      expect(fetched.description).toBeNull();
      expect(fetched.systemPrompt).toBeNull();
    });

    // Version number accuracy across many updates
    it("version numbers increment exactly by 1 across 20 content updates", () => {
      const p = db.create({ title: "ManyVersions", userPrompt: "v0" });
      for (let i = 1; i <= 20; i++) {
        db.update(p.id, { userPrompt: `v${i}` });
      }

      const versions = db.getVersions(p.id);
      // 1 initial + 20 content updates = 21 versions
      expect(versions.length).toBe(21);
      // Versions are ordered DESC, so first is highest
      expect(versions[0].version).toBe(21);
      expect(versions[20].version).toBe(1);

      // Every consecutive pair should differ by exactly 1
      for (let i = 0; i < versions.length - 1; i++) {
        expect(versions[i].version - versions[i + 1].version).toBe(1);
      }
    });

    // Rollback to version then continue updating
    it("can rollback and then continue creating new versions from rollback point", () => {
      const p = db.create({ title: "Rollback", userPrompt: "v1-content" });
      db.update(p.id, { userPrompt: "v2-content" });
      db.update(p.id, { userPrompt: "v3-content" });

      // Rollback to v1
      const rolled = db.rollback(p.id, 1);
      expect(rolled!.userPrompt).toBe("v1-content");

      // Continue updating — should create v4
      db.update(p.id, { userPrompt: "v4-after-rollback" });
      const versions = db.getVersions(p.id);
      // Initial(v1) + update(v2) + update(v3) + rollback-creates-v4 + post-rollback-update(v5) = 5
      expect(versions.length).toBe(5);
    });

    // Concurrent-like rapid updates in same tick (synchronous, but tests transaction safety)
    it("handles rapid sequential updates without data corruption", () => {
      const p = db.create({ title: "Rapid", userPrompt: "start" });
      for (let i = 0; i < 50; i++) {
        db.update(p.id, {
          title: `Rapid-${i}`,
          userPrompt: `content-${i}`,
          tags: [`tag-${i}`],
        });
      }
      const final = db.getById(p.id)!;
      expect(final.title).toBe("Rapid-49");
      expect(final.userPrompt).toBe("content-49");
      expect(final.tags).toEqual(["tag-49"]);
    });

    // Batch create + delete stress test
    it("handles 100 creates followed by deletes", () => {
      const ids: string[] = [];
      for (let i = 0; i < 100; i++) {
        ids.push(db.create({ title: `Prompt ${i}`, userPrompt: "p" }).id);
      }
      expect(db.getAll().length).toBe(100);

      // Delete all
      for (const id of ids) {
        expect(db.delete(id)).toBe(true);
      }
      expect(db.getAll().length).toBe(0);
    });

    // Search with multiple filters combined
    it("combines keyword + tag + folder + favorite filters", () => {
      rawDb
        .prepare(
          "INSERT INTO folders (id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("combo-folder", "Combo", 0, Date.now(), Date.now());

      const target = db.create({
        title: "Target Alpha",
        userPrompt: "matching content alpha",
        tags: ["special"],
        folderId: "combo-folder",
      });
      db.update(target.id, { isFavorite: true });

      // Create decoys that match some but not all filters
      db.create({
        title: "Decoy Alpha",
        userPrompt: "matching content alpha",
        tags: ["special"],
      }); // no folder
      db.create({
        title: "Decoy Beta",
        userPrompt: "no match",
        tags: ["special"],
        folderId: "combo-folder",
      }); // wrong keyword

      const results = db.search({
        keyword: "alpha",
        tags: ["special"],
        folderId: "combo-folder",
        isFavorite: true,
      });
      expect(results.length).toBe(1);
      expect(results[0].id).toBe(target.id);
    });

    // Sort order injection attempt
    it("rejects invalid sortBy gracefully (falls back to updated_at)", () => {
      db.create({ title: "A", userPrompt: "p" });
      db.create({ title: "B", userPrompt: "p" });

      // Invalid sortBy — should fall back to updated_at without SQL error
      const results = db.search({
        sortBy: "nonexistent_column" as unknown as "title",
      });
      expect(results.length).toBe(2);
    });

    // incrementUsage on non-existent ID (should not throw)
    it("incrementUsage silently ignores non-existent prompt", () => {
      expect(() => db.incrementUsage("no-such-id")).not.toThrow();
    });

    // Update with all fields set to explicit null/undefined
    it("handles update with null folderId (unassign from folder)", () => {
      rawDb
        .prepare(
          "INSERT INTO folders (id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run("tmp-folder", "Tmp", 0, Date.now(), Date.now());

      const p = db.create({
        title: "InFolder",
        userPrompt: "p",
        folderId: "tmp-folder",
      });
      expect(p.folderId).toBe("tmp-folder");

      db.update(p.id, { folderId: null as unknown as string });
      const updated = db.getById(p.id)!;
      expect(updated.folderId).toBeNull();
    });

    // Variables with special JSON characters
    it("round-trips variables containing JSON-special characters", () => {
      const tricky = [
        { name: 'var"with"quotes', type: "text" as const, required: true },
        {
          name: "var\\with\\backslash",
          type: "text" as const,
          required: false,
        },
        { name: "var\nwith\nnewlines", type: "text" as const, required: true },
      ];
      const p = db.create({
        title: "JSONSpecial",
        userPrompt: "p",
        variables: tricky,
      });
      const fetched = db.getById(p.id)!;
      expect(fetched.variables).toEqual(tricky);
    });
  });

  // ─────────────────────────────────────────────
  // getAllMeta (list projection)
  // ─────────────────────────────────────────────
  describe("getAllMeta", () => {
    it("returns the same prompt set as getAll, ordered by updated_at DESC", () => {
      // Use explicit timestamps so ordering does not depend on wall-clock
      // resolution (two creates in the same ms would tie on updated_at).
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const first = db.create({ title: "Meta A", userPrompt: "a" });
      vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
      const second = db.create({ title: "Meta B", userPrompt: "b" });
      vi.useRealTimers();

      const meta = db.getAllMeta();
      const all = db.getAll();

      expect(meta.map((m) => m.id).sort()).toEqual(all.map((p) => p.id).sort());
      expect(meta.map((m) => m.id)).toEqual([
        second.id,
        first.id, // updated_at DESC
      ]);
    });

    it("projects list fields onto the summary", () => {
      // f1 must exist as a folder because prompts.folder_id has an FK.
      rawDb
        .prepare(
          `INSERT INTO folders (id, name, sort_order, created_at, updated_at)
           VALUES (?, ?, 0, ?, ?)`,
        )
        .run("f1", "Folder", 1700000000000, 1700000000000);

      const p = db.create({
        title: "Projected",
        userPrompt: "user body",
        systemPrompt: "system body",
        description: "desc text",
        promptType: "image",
        tags: ["t1", "t2"],
        folderId: "f1",
        images: ["img.png"],
        videos: ["vid.mp4"],
        source: "https://example.com",
      });
      // isFavorite is only mutable via update (create always seeds 0).
      db.update(p.id, { isFavorite: true });

      const meta = db.getAllMeta();
      expect(meta).toHaveLength(1);
      const m = meta[0];
      expect(m.id).toBe(p.id);
      expect(m.title).toBe("Projected");
      expect(m.description).toBe("desc text");
      expect(m.promptType).toBe("image");
      expect(m.tags).toEqual(["t1", "t2"]);
      expect(m.folderId).toBe("f1");
      expect(m.images).toEqual(["img.png"]);
      expect(m.videos).toEqual(["vid.mp4"]);
      expect(m.isFavorite).toBe(true);
      expect(m.isPinned).toBe(false);
      expect(m.source).toBe("https://example.com");
      expect(m.usageCount).toBe(0);
      expect(m.currentVersion).toBe(1);
      expect(m.createdAt).toBeDefined();
      expect(m.updatedAt).toBeDefined();
    });

    it("does NOT leak large text fields into the summary", () => {
      const prompt = db.create({
        title: "Secret",
        userPrompt: "A very long user prompt body ".repeat(200),
        systemPrompt: "system body".repeat(100),
        notes: "private notes".repeat(50),
        variables: [{ name: "v", type: "text", required: true }],
      });
      db.update(prompt.id, { lastAiResponse: "ai output".repeat(80) });

      const meta = db.getAllMeta()[0];
      const serialized = JSON.stringify(meta);

      expect(meta).not.toHaveProperty("userPrompt");
      expect(meta).not.toHaveProperty("userPromptEn");
      expect(meta).not.toHaveProperty("systemPrompt");
      expect(meta).not.toHaveProperty("systemPromptEn");
      expect(meta).not.toHaveProperty("notes");
      expect(meta).not.toHaveProperty("lastAiResponse");
      expect(meta).not.toHaveProperty("variables");
      // The repeated bodies must not appear anywhere in the projection
      expect(serialized).not.toContain("user prompt body");
      expect(serialized).not.toContain("system body");
      expect(serialized).not.toContain("private notes");
      expect(serialized).not.toContain("ai output");
    });

    it("handles null-byte-laden titles without silent data loss", () => {
      const title = "Null\u0000byte title";
      expect(() => db.create({ title, userPrompt: "p" })).toThrow(/null bytes/u);
      expect(db.getAllMeta()).toEqual([]);
    });

    it("returns an empty array when there are no prompts", () => {
      expect(db.getAllMeta()).toEqual([]);
    });
  });
});
