import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDatabase } from '@prompthub/db';

const PRIVATE_VISIBILITY = 'private';
const SHARED_VISIBILITY = 'shared';

const ENV_KEYS = [
  'PORT',
  'HOST',
  'JWT_SECRET',
  'DATA_ROOT',
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

describe('PromptService', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.PORT = '3999';
    process.env.HOST = '127.0.0.1';
    process.env.JWT_SECRET = 'test-secret-for-web-prompt-service-1234567890';
    process.env.DATA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'prompthub-web-prompt-service-test-'));
  });

  afterEach(() => {
    closeDatabase();
    if (process.env.DATA_ROOT) {
      fs.rmSync(process.env.DATA_ROOT, {
        recursive: true,
        force: true,
      });
    }
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('lists visible prompts without per-prompt detail queries', async () => {
    const [{ PromptService }, { getServerDatabase }] = await Promise.all([
      import('./prompt.service'),
      import('../database'),
    ]);
    const service = new PromptService();
    const db = getServerDatabase();
    const adminActor = {
      userId: 'prompt-service-admin',
      role: 'admin' as const,
    };
    const userActor = {
      userId: 'prompt-service-user',
      role: 'user' as const,
    };
    const otherActor = {
      userId: 'other-prompt-user',
      role: 'user' as const,
    };
    const now = Date.now();

    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      adminActor.userId,
      'prompt-service-admin',
      'test-password-hash',
      adminActor.role,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      userActor.userId,
      'prompt-service-user',
      'test-password-hash',
      userActor.role,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      otherActor.userId,
      'other-prompt-user',
      'test-password-hash',
      otherActor.role,
      now,
      now,
    );

    const privatePrompt = service.create(userActor, {
      title: 'Private Prompt',
      userPrompt: 'Say hello privately',
      tags: ['local'],
      variables: [{
        name: 'name',
        type: 'text',
        label: 'User name',
        required: true,
      }],
      visibility: PRIVATE_VISIBILITY,
    });
    const sharedPrompt = service.create(adminActor, {
      title: 'Shared Prompt',
      description: 'Shared prompt description',
      systemPrompt: 'Be concise',
      userPrompt: 'Say hello to everyone',
      tags: ['team'],
      images: ['shared.png'],
      videos: ['shared.mp4'],
      visibility: SHARED_VISIBILITY,
    });
    service.create(otherActor, {
      title: 'Hidden Prompt',
      userPrompt: 'Do not show',
      visibility: PRIVATE_VISIBILITY,
    });

    const prepareSpy = vi.spyOn(db, 'prepare');
    const listed = service.list(userActor, { scope: 'all' });

    expect(listed.total).toBe(2);
    expect(listed.items.map((prompt) => prompt.id)).toEqual([sharedPrompt.id, privatePrompt.id]);
    expect(listed.items[0]).toEqual(expect.objectContaining({
      id: sharedPrompt.id,
      ownerUserId: adminActor.userId,
      visibility: SHARED_VISIBILITY,
      title: 'Shared Prompt',
      description: 'Shared prompt description',
      systemPrompt: 'Be concise',
      userPrompt: 'Say hello to everyone',
      tags: ['team'],
      images: ['shared.png'],
      videos: ['shared.mp4'],
    }));
    expect(listed.items[1]).toEqual(expect.objectContaining({
      id: privatePrompt.id,
      ownerUserId: userActor.userId,
      visibility: PRIVATE_VISIBILITY,
      title: 'Private Prompt',
      tags: ['local'],
      variables: [{
        name: 'name',
        type: 'text',
        label: 'User name',
        required: true,
      }],
    }));
    expect(prepareSpy).toHaveBeenCalledTimes(1);
  });

  it('applies prompt list pagination in SQL while preserving filtered totals', async () => {
    const [{ PromptService }, { getServerDatabase }] = await Promise.all([
      import('./prompt.service'),
      import('../database'),
    ]);
    const service = new PromptService();
    const db = getServerDatabase();
    const userActor = {
      userId: 'prompt-pagination-user',
      role: 'user' as const,
    };
    const now = Date.now();

    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      userActor.userId,
      'prompt-pagination-user',
      'test-password-hash',
      userActor.role,
      now,
      now,
    );

    for (let index = 0; index < 5; index += 1) {
      service.create(userActor, {
        title: `Paged Prompt ${index}`,
        userPrompt: `Page me ${index}`,
        tags: ['paged'],
        visibility: PRIVATE_VISIBILITY,
      });
    }

    const prepareSpy = vi.spyOn(db, 'prepare');
    const listed = service.list(userActor, {
      scope: PRIVATE_VISIBILITY,
      tags: ['paged'],
      limit: 2,
      offset: 1,
    });
    const preparedSql = prepareSpy.mock.calls.map(([sql]) => sql);

    expect(listed.total).toBe(5);
    expect(listed.items).toHaveLength(2);
    expect(listed.items.map((prompt) => prompt.title)).toEqual(['Paged Prompt 3', 'Paged Prompt 2']);
    expect(preparedSql.some((sql) => /COUNT\(\*\)/i.test(sql))).toBe(true);
    expect(preparedSql.some((sql) => /LIMIT \? OFFSET \?/i.test(sql))).toBe(true);
    expect(prepareSpy).toHaveBeenCalledTimes(2);
  });

  describe('folder visibility inference (upstream #219)', () => {
    /** 为服务测试建立独立工作区与用户上下文。 @throws {Error} 初始化失败。 */
    async function setup() {
      const [{ PromptService }, { getServerDatabase }, { FolderDB }] = await Promise.all([
        import('./prompt.service'),
        import('../database'),
        import('@prompthub/db'),
      ]);
      const db = getServerDatabase();
      const service = new PromptService();
      const now = Date.now();
      const insertUser = (userId: string, role: 'admin' | 'user') =>
        db.prepare(
          `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          userId,
          userId,
          'test-password-hash',
          role,
          now,
          now,
        );
      insertUser('vis-admin', 'admin');
      insertUser('vis-member', 'user');
      const adminActor = {
        userId: 'vis-admin',
        role: 'admin' as const,
      };
      const memberActor = {
        userId: 'vis-member',
        role: 'user' as const,
      };
      // Same persistence shape as the web folder service: FolderDB stores the
      // base row and the server layer writes the visibility column explicitly.
      const sharedFolderId = new FolderDB(db).create({
        name: 'shared-category',
      }).id;
      db.prepare('UPDATE folders SET visibility = ? WHERE id = ?').run(
        SHARED_VISIBILITY,
        sharedFolderId,
      );
      return {
        db,
        service,
        adminActor,
        memberActor,
        sharedFolderId,
      };
    }

    it("derives 'shared' from the target folder on create when visibility is omitted", async () => {
      const { service, adminActor, sharedFolderId } = await setup();

      const prompt = service.create(adminActor, {
        title: 'assigned-to-shared',
        userPrompt: 'body',
        folderId: sharedFolderId,
      });

      expect(prompt.visibility).toBe(SHARED_VISIBILITY);
    });

    it("keeps the 'private' default on create when no folder is provided", async () => {
      const { service, adminActor } = await setup();

      const prompt = service.create(adminActor, {
        title: 'no-folder',
        userPrompt: 'body',
      });

      expect(prompt.visibility).toBe(PRIVATE_VISIBILITY);
    });

    it('still rejects an explicit create visibility that mismatches the folder', async () => {
      const { service, adminActor, sharedFolderId } = await setup();

      expect(() =>
        service.create(adminActor, {
          title: 'explicit-mismatch',
          userPrompt: 'body',
          folderId: sharedFolderId,
          visibility: PRIVATE_VISIBILITY,
        }),
      ).toThrow(/visibility must match/i);
    });

    it('keeps the original 422 when folder inference would exceed a non-admin create boundary', async () => {
      const { service, memberActor, sharedFolderId } = await setup();

      expect(() =>
        service.create(memberActor, {
          title: 'member-into-shared',
          userPrompt: 'body',
          folderId: sharedFolderId,
        }),
      ).toThrow(/visibility must match/i);
    });

    it("moves a private prompt into a shared folder on update when visibility is omitted", async () => {
      const { service, adminActor, sharedFolderId } = await setup();
      const prompt = service.create(adminActor, {
        title: 'move-to-shared',
        userPrompt: 'body',
      });
      expect(prompt.visibility).toBe(PRIVATE_VISIBILITY);

      const updated = service.update(adminActor, prompt.id, {
        folderId: sharedFolderId,
      });

      expect(updated.folderId).toBe(sharedFolderId);
      expect(updated.visibility).toBe(SHARED_VISIBILITY);
    });

    it('persists the derived shared visibility in the stored row', async () => {
      const { db, service, adminActor, sharedFolderId } = await setup();
      const prompt = service.create(adminActor, {
        title: 'move-durable',
        userPrompt: 'body',
      });

      service.update(adminActor, prompt.id, { folderId: sharedFolderId });

      const stored = db
        .prepare('SELECT visibility FROM prompts WHERE id = ?')
        .get(prompt.id) as { visibility: string };
      expect(stored.visibility).toBe(SHARED_VISIBILITY);
    });

    it('does not touch visibility when an update keeps the folder unchanged', async () => {
      const { service, adminActor } = await setup();
      const prompt = service.create(adminActor, {
        title: 'title-only',
        userPrompt: 'body',
      });

      const updated = service.update(adminActor, prompt.id, {
        title: 'renamed',
      });

      expect(updated.title).toBe('renamed');
      expect(updated.visibility).toBe(PRIVATE_VISIBILITY);
    });

    it('still rejects an explicit update visibility that mismatches the new folder', async () => {
      const { service, adminActor, sharedFolderId } = await setup();
      const prompt = service.create(adminActor, {
        title: 'explicit-update',
        userPrompt: 'body',
      });

      expect(() =>
        service.update(adminActor, prompt.id, {
          folderId: sharedFolderId,
          visibility: PRIVATE_VISIBILITY,
        }),
      ).toThrow(/visibility must match/i);
    });

    it('keeps the original 422 when update inference would exceed a non-admin boundary', async () => {
      const { service, memberActor, sharedFolderId } = await setup();
      const prompt = service.create(memberActor, {
        title: 'member-private',
        userPrompt: 'body',
      });
      expect(prompt.visibility).toBe(PRIVATE_VISIBILITY);

      expect(() =>
        service.update(memberActor, prompt.id, { folderId: sharedFolderId }),
      ).toThrow(/visibility must match/i);
    });
  });

  describe('listSummaries SQL column projection', () => {
    const EXCLUDED_SUMMARY_COLUMNS = [
      'user_prompt',
      'user_prompt_en',
      'system_prompt',
      'system_prompt_en',
      'variables',
      'notes',
      'last_ai_response',
    ] as const;

    const EXCLUDED_SUMMARY_KEYS = [
      'userPrompt',
      'userPromptEn',
      'systemPrompt',
      'systemPromptEn',
      'variables',
      'notes',
      'lastAiResponse',
      'examples',
      'modelConfig',
    ] as const;

    it('projects only PromptSummary columns in SQL while keeping body keyword recall and parity with full list', async () => {
      const [{ PromptService }, { getServerDatabase }, { FolderDB }] = await Promise.all([
        import('./prompt.service'),
        import('../database'),
        import('@prompthub/db'),
      ]);
      const db = getServerDatabase();
      const service = new PromptService();
      const now = Date.now();
      const adminActor = {
        userId: 'proj-admin',
        role: 'admin' as const,
      };
      const userActor = {
        userId: 'proj-user',
        role: 'user' as const,
      };
      const otherActor = {
        userId: 'proj-other',
        role: 'user' as const,
      };

      for (const actor of [adminActor, userActor, otherActor]) {
        db.prepare(
          `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          actor.userId,
          actor.userId,
          'test-password-hash',
          actor.role,
          now,
          now,
        );
      }

      const folder = new FolderDB(db).create({ name: 'Projection Folder' });
      db.prepare('UPDATE folders SET owner_user_id = ?, visibility = ? WHERE id = ?').run(
        userActor.userId,
        PRIVATE_VISIBILITY,
        folder.id,
      );

      const parentPrompt = service.create(userActor, {
        title: 'Beta Parent',
        description: 'Parent summary description',
        systemPrompt: 'System secret token ALPHA_SYS_NEEDLE',
        userPrompt: 'Body secret token BETA_USER_NEEDLE',
        userPromptEn: 'English user prompt body',
        systemPromptEn: 'English system prompt body',
        variables: [{
          name: 'topic',
          type: 'text',
          required: true,
        }],
        tags: ['ops', 'release'],
        folderId: folder.id,
        images: ['cover.png'],
        videos: ['demo.mp4'],
        source: 'https://example.com/prompt',
        notes: 'Long private notes',
        visibility: PRIVATE_VISIBILITY,
      });
      service.update(userActor, parentPrompt.id, {
        isFavorite: true,
        isPinned: true,
        lastAiResponse: 'Cached AI output payload',
      });

      const childPrompt = service.create(userActor, {
        title: 'Alpha Child',
        userPrompt: 'Child prompt body',
        tags: ['ops'],
        folderId: folder.id,
        visibility: PRIVATE_VISIBILITY,
      });
      service.move(
        userActor,
        childPrompt.id,
        parentPrompt.id,
        0,
      );
      db.prepare('UPDATE prompts SET sort_order = ? WHERE id = ?').run(2, childPrompt.id);

      const sharedPrompt = service.create(adminActor, {
        title: 'Gamma Shared',
        userPrompt: 'Shared body with BETA_USER_NEEDLE',
        tags: ['team'],
        visibility: SHARED_VISIBILITY,
      });

      service.create(otherActor, {
        title: 'Other Private',
        userPrompt: 'Other user secret with BETA_USER_NEEDLE',
        visibility: PRIVATE_VISIBILITY,
      });

      const prepareSpy = vi.spyOn(db, 'prepare');
      const allSummary = service.listSummaries(userActor, { scope: 'all' });
      const selectClause = prepareSpy.mock.calls[0]?.[0]?.split(/\bFROM\s+prompts\b/i)[0] ?? '';

      expect(prepareSpy).toHaveBeenCalledTimes(1);
      expect(selectClause).not.toContain('*');
      for (const excludedColumn of EXCLUDED_SUMMARY_COLUMNS) {
        expect(selectClause).not.toContain(excludedColumn);
      }

      expect(allSummary.total).toBe(3);
      expect(allSummary.items.map((item) => item.id).sort()).toEqual(
        [parentPrompt.id, childPrompt.id, sharedPrompt.id].sort(),
      );

      const parentSummary = allSummary.items.find((item) => item.id === parentPrompt.id);
      const childSummary = allSummary.items.find((item) => item.id === childPrompt.id);
      expect(parentSummary).toEqual(
        expect.objectContaining({
          id: parentPrompt.id,
          ownerUserId: userActor.userId,
          visibility: PRIVATE_VISIBILITY,
          title: 'Beta Parent',
          description: 'Parent summary description',
          promptType: 'text',
          tags: ['ops', 'release'],
          folderId: folder.id,
          parentId: null,
          order: 0,
          images: ['cover.png'],
          videos: ['demo.mp4'],
          isFavorite: true,
          isPinned: true,
          source: 'https://example.com/prompt',
        }),
      );
      expect(childSummary).toEqual(
        expect.objectContaining({
          id: childPrompt.id,
          parentId: parentPrompt.id,
          order: 2,
        }),
      );

      for (const item of allSummary.items) {
        for (const excludedKey of EXCLUDED_SUMMARY_KEYS) {
          expect(Object.prototype.hasOwnProperty.call(item, excludedKey)).toBe(false);
        }
      }

      prepareSpy.mockClear();
      const keywordSummary = service.listSummaries(userActor, {
        scope: 'all',
        keyword: 'BETA_USER_NEEDLE',
      });
      const keywordSelectClause =
        prepareSpy.mock.calls[0]?.[0]?.split(/\bFROM\s+prompts\b/i)[0] ?? '';

      expect(keywordSelectClause).not.toContain('user_prompt');
      expect(keywordSelectClause).not.toContain('system_prompt');
      expect(keywordSummary.total).toBe(2);
      expect(keywordSummary.items.map((item) => item.id).sort()).toEqual(
        [parentPrompt.id, sharedPrompt.id].sort(),
      );

      const titleSortedSummary = service.listSummaries(userActor, {
        scope: 'all',
        sortBy: 'title',
        sortOrder: 'asc',
        limit: 2,
        offset: 1,
      });
      const titleSortedFull = service.list(userActor, {
        scope: 'all',
        sortBy: 'title',
        sortOrder: 'asc',
        limit: 2,
        offset: 1,
      });

      expect(titleSortedSummary.total).toBe(titleSortedFull.total);
      expect(titleSortedSummary.items.map((item) => item.id)).toEqual(
        titleSortedFull.items.map((item) => item.id),
      );

      const privateOnly = service.listSummaries(userActor, { scope: PRIVATE_VISIBILITY });
      const sharedOnly = service.listSummaries(userActor, { scope: SHARED_VISIBILITY });
      expect(privateOnly.total).toBe(2);
      expect(sharedOnly.total).toBe(1);
      expect(sharedOnly.items[0]?.id).toBe(sharedPrompt.id);
    });

    it('supports whitespace multi-term AND, notes matching, LIKE wildcard escaping, and strict tenant isolation', async () => {
      const [{ PromptService }, { getServerDatabase }] = await Promise.all([
        import('./prompt.service'),
        import('../database'),
      ]);
      const db = getServerDatabase();
      const service = new PromptService();
      const now = Date.now();
      const adminActor = {
        userId: 'search-admin',
        role: 'admin' as const,
      };
      const userActor = {
        userId: 'search-user',
        role: 'user' as const,
      };
      const otherActor = {
        userId: 'search-other',
        role: 'user' as const,
      };

      for (const actor of [adminActor, userActor, otherActor]) {
        db.prepare(
          `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          actor.userId,
          actor.userId,
          'test-password-hash',
          actor.role,
          now,
          now,
        );
      }

      const ownPrompt = service.create(userActor, {
        title: '赛博朋克摄影模板',
        userPrompt: 'neon alley --ar 16:9 100% literal_match C:\\demo',
        notes: '包含专属备注关键词：夜雨霓虹',
        tags: ['画图'],
        visibility: PRIVATE_VISIBILITY,
      });
      const sharedPrompt = service.create(adminActor, {
        title: '团队共享模板',
        userPrompt: 'plain body',
        notes: '共享备注：夜雨霓虹 --ar 16:9',
        tags: ['团队'],
        visibility: SHARED_VISIBILITY,
      });
      service.create(userActor, {
        title: '通配符干扰项',
        userPrompt: 'neon alley 1000 literalXmatch C:demo',
        notes: '无匹配备注',
        visibility: PRIVATE_VISIBILITY,
      });
      service.create(otherActor, {
        title: '他人私密模板',
        userPrompt: 'neon alley --ar 16:9',
        notes: '夜雨霓虹',
        visibility: PRIVATE_VISIBILITY,
      });

      const notesMatch = service.listSummaries(userActor, {
        scope: 'all',
        keyword: '夜雨霓虹',
      });
      expect(notesMatch.total).toBe(2);
      expect(notesMatch.items.map((item) => item.id).sort()).toEqual(
        [ownPrompt.id, sharedPrompt.id].sort(),
      );

      const multiTermAnd = service.listSummaries(userActor, {
        scope: 'all',
        keyword: '朋克 --ar 16:9 夜雨霓虹 画图',
      });
      expect(multiTermAnd.total).toBe(1);
      expect(multiTermAnd.items.map((item) => item.id)).toEqual([ownPrompt.id]);

      const escapedWildcards = service.listSummaries(userActor, {
        scope: 'all',
        keyword: '100% literal_match C:\\demo',
      });
      expect(escapedWildcards.total).toBe(1);
      expect(escapedWildcards.items.map((item) => item.id)).toEqual([ownPrompt.id]);

      // 他人私密记录即使命中正文与备注也绝不能出现在当前用户结果中
      const privateScope = service.listSummaries(userActor, {
        scope: PRIVATE_VISIBILITY,
        keyword: '夜雨霓虹 --ar 16:9',
      });
      expect(privateScope.items.map((item) => item.id)).toEqual([ownPrompt.id]);
    });

    it('matches real tag elements without false-matching JSON syntax punctuation [, ], quote, or comma', async () => {
      const [{ PromptService }, { getServerDatabase }] = await Promise.all([
        import('./prompt.service'),
        import('../database'),
      ]);
      const db = getServerDatabase();
      const service = new PromptService();
      const now = Date.now();
      const userActor = {
        userId: 'tags-json-user',
        role: 'user' as const,
      };
      const otherActor = {
        userId: 'tags-json-other',
        role: 'user' as const,
      };

      for (const actor of [userActor, otherActor]) {
        db.prepare(
          `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          actor.userId,
          actor.userId,
          'test-password-hash',
          actor.role,
          now,
          now,
        );
      }

      service.create(userActor, {
        title: 'No Tags',
        userPrompt: 'plain text',
        tags: [],
        visibility: PRIVATE_VISIBILITY,
      });
      const multiTagPrompt = service.create(userActor, {
        title: 'Two Tags',
        userPrompt: 'plain text',
        tags: ['first', 'second'],
        visibility: PRIVATE_VISIBILITY,
      });
      const punctPrompt = service.create(userActor, {
        title: 'Punctuation Tags',
        userPrompt: 'plain text',
        tags: ['[draft]', 'docs,shared', 'say "yes"'],
        visibility: PRIVATE_VISIBILITY,
      });
      service.create(otherActor, {
        title: 'Other Punctuation Tags',
        userPrompt: 'plain text',
        tags: ['[draft]', 'docs,shared', 'say "yes"'],
        visibility: PRIVATE_VISIBILITY,
      });

      for (const punctuation of ['[', ']', '"', ',']) {
        const summaryRes = service.listSummaries(userActor, {
          scope: 'all',
          keyword: punctuation,
        });
        expect(summaryRes.items.map((item) => item.id)).toEqual([punctPrompt.id]);
      }

      const multiWordTagRes = service.listSummaries(userActor, {
        scope: 'all',
        keyword: 'first second',
      });
      expect(multiWordTagRes.items.map((item) => item.id)).toEqual([multiTagPrompt.id]);

      const punctMultiWordRes = service.listSummaries(userActor, {
        scope: 'all',
        keyword: '[draft] docs,shared "yes"',
      });
      expect(punctMultiWordRes.items.map((item) => item.id)).toEqual([punctPrompt.id]);
    });

    it('reclaims zero-referenced media on delete and update while protecting shared, background, and unsaved draft files', async () => {
      const [{ PromptService }, { FolderService }, { getServerDatabase }, { ensureMediaDir }] =
        await Promise.all([
          import('./prompt.service'),
          import('./folder.service'),
          import('../database'),
          import('./media-workspace'),
        ]);
      const service = new PromptService();
      const folderService = new FolderService();
      const db = getServerDatabase();
      const userActor = {
        userId: 'media-web-user',
        role: 'user' as const,
      };
      const now = Date.now();

      db.prepare(
        `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        userActor.userId,
        'media-web-user',
        'hash',
        userActor.role,
        now,
        now,
      );

      const imagesDir = ensureMediaDir(userActor.userId, 'images');
      const videosDir = ensureMediaDir(userActor.userId, 'videos');
      const soloImg = path.join(imagesDir, 'web-solo.png');
      const replacedImg = path.join(imagesDir, 'web-replaced.png');
      const keptImg = path.join(imagesDir, 'web-kept.png');
      const sharedImg = path.join(imagesDir, 'web-shared.png');
      const bgImg = path.join(imagesDir, 'web-bg.png');
      const draftImg = path.join(imagesDir, 'web-draft.png');
      const soloVid = path.join(videosDir, 'web-solo.mp4');

      for (const filePath of [
        soloImg,
        replacedImg,
        keptImg,
        sharedImg,
        bgImg,
        draftImg,
        soloVid,
      ]) {
        fs.writeFileSync(filePath, 'web-media');
      }

      db.prepare(
        'INSERT INTO user_settings (user_id, key, value, updated_at) VALUES (?, ?, ?, ?)',
      ).run(
        userActor.userId,
        'backgroundImageFileName',
        JSON.stringify('web-bg.png'),
        now,
      );

      const folder = folderService.create(userActor, { name: 'Web Folder' });
      const survivor = service.create(userActor, {
        title: 'Survivor',
        userPrompt: 'Keeps shared image',
        folderId: folder.id,
        images: ['web-shared.png'],
      });
      const editable = service.create(userActor, {
        title: 'Editable',
        userPrompt: 'Replaces and deletes media',
        images: ['web-replaced.png', 'web-shared.png', 'web-bg.png', 'web-solo.png'],
        videos: ['web-solo.mp4'],
      });

      service.update(userActor, editable.id, {
        images: ['web-kept.png', 'web-shared.png', 'web-bg.png', 'web-solo.png'],
      });
      expect(fs.existsSync(replacedImg)).toBe(false);
      expect(fs.existsSync(keptImg)).toBe(true);
      expect(fs.existsSync(draftImg)).toBe(true);

      service.delete(userActor, editable.id);
      expect(fs.existsSync(soloImg)).toBe(false);
      expect(fs.existsSync(soloVid)).toBe(false);
      expect(fs.existsSync(keptImg)).toBe(false);
      expect(fs.existsSync(sharedImg)).toBe(true);
      expect(fs.existsSync(bgImg)).toBe(true);
      expect(fs.existsSync(draftImg)).toBe(true);

      // 删除文件夹仅解除 folder_id（保留 Prompt），不得回收媒体
      folderService.delete(userActor, folder.id);
      expect(service.getById(userActor, survivor.id).folderId).toBeNull();
      expect(fs.existsSync(sharedImg)).toBe(true);
    });

    it('reclaims same-named per-user media copies cleanly across multiple users without inferring deletion from free-text or external URLs', async () => {
      const [{ PromptService }, { getServerDatabase }, { ensureMediaDir }] =
        await Promise.all([
          import('./prompt.service'),
          import('../database'),
          import('./media-workspace'),
        ]);
      const service = new PromptService();
      const db = getServerDatabase();
      const actorA = {
        userId: 'multi-user-a',
        role: 'user' as const,
      };
      const actorB = {
        userId: 'multi-user-b',
        role: 'user' as const,
      };
      const now = Date.now();

      for (const actor of [actorA, actorB]) {
        db.prepare(
          `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(
          actor.userId,
          actor.userId,
          'hash',
          actor.role,
          now,
          now,
        );
      }

      const imgDirA = ensureMediaDir(actorA.userId, 'images');
      const vidDirA = ensureMediaDir(actorA.userId, 'videos');
      const imgDirB = ensureMediaDir(actorB.userId, 'images');
      const vidDirB = ensureMediaDir(actorB.userId, 'videos');

      const sameImgA = path.join(imgDirA, 'same.png');
      const sameVidA = path.join(vidDirA, 'same.mp4');
      const versionImgA = path.join(imgDirA, 'version-only.png');
      const posterLongA = path.join(imgDirA, 'poster.png 副本.png');
      const posterShortA = path.join(imgDirA, 'poster.png');
      const externalLogoA = path.join(imgDirA, 'logo.png');
      const sameImgB = path.join(imgDirB, 'same.png');
      const sameVidB = path.join(vidDirB, 'same.mp4');

      fs.writeFileSync(sameImgA, 'bytes-a-img');
      fs.writeFileSync(sameVidA, 'bytes-a-vid');
      fs.writeFileSync(versionImgA, 'bytes-a-version');
      fs.writeFileSync(posterLongA, 'bytes-a-poster-long');
      fs.writeFileSync(posterShortA, 'bytes-a-poster-short');
      fs.writeFileSync(externalLogoA, 'bytes-a-logo');
      fs.writeFileSync(sameImgB, 'bytes-b-img');
      fs.writeFileSync(sameVidB, 'bytes-b-vid');

      const promptA = service.create(actorA, {
        title: 'User A media',
        userPrompt: '![ver](/api/media/images/version-only.png)',
        images: ['same.png', 'version-only.png'],
        videos: ['same.mp4'],
        visibility: PRIVATE_VISIBILITY,
      });
      const promptB = service.create(actorB, {
        title: 'User B media',
        userPrompt: 'User B body',
        images: ['same.png'],
        videos: ['same.mp4'],
        visibility: PRIVATE_VISIBILITY,
      });
      const freeTextOnlyA = service.create(actorA, {
        title: 'User A free text links only',
        userPrompt:
          '![稿件](<local-image://poster.png 副本.png>) ![官网](https://example.org/api/media/images/logo.png)',
        images: [],
        videos: [],
        visibility: PRIVATE_VISIBILITY,
      });

      // A 编辑清空媒体与正文：same.png / same.mp4 立即回收（不受 B 同名副本阻塞），version-only.png 由历史版本保护
      service.update(actorA, promptA.id, {
        userPrompt: 'Cleared body',
        images: [],
        videos: [],
      });
      expect(fs.existsSync(sameImgA)).toBe(false);
      expect(fs.existsSync(sameVidA)).toBe(false);
      expect(fs.existsSync(versionImgA)).toBe(true);
      expect(fs.readFileSync(sameImgB, 'utf8')).toBe('bytes-b-img');
      expect(fs.readFileSync(sameVidB, 'utf8')).toBe('bytes-b-vid');

      // A 删除仅正文历史残留引用的 Prompt 与无附件自由文本 Prompt：均绝不从自由文本推断自动删除
      service.delete(actorA, promptA.id);
      service.delete(actorA, freeTextOnlyA.id);
      expect(fs.existsSync(versionImgA)).toBe(true);
      expect(fs.existsSync(posterLongA)).toBe(true);
      expect(fs.existsSync(posterShortA)).toBe(true);
      expect(fs.existsSync(externalLogoA)).toBe(true);
      expect(fs.readFileSync(sameImgB, 'utf8')).toBe('bytes-b-img');
      expect(fs.readFileSync(sameVidB, 'utf8')).toBe('bytes-b-vid');

      // 甲已回收的同名键不能阻断乙的私有复制，也不能靠乙的文件解除。
      const copy = service.duplicate(actorB, promptB.id);
      expect(copy.ownerUserId).toBe(actorB.userId);
      expect(copy.images).toEqual(['same.png']);
      expect(copy.videos).toEqual(['same.mp4']);
      service.delete(actorB, copy.id);
      expect(fs.readFileSync(sameImgB, 'utf8')).toBe('bytes-b-img');
      const adminB = {
        userId: actorB.userId,
        role: 'admin' as const,
      };
      // 共享会扩大引用范围。甲的同名副本未重新发布时，不能借乙的实物提交共享。
      expect(() => service.update(adminB, promptB.id, { visibility: SHARED_VISIBILITY })).toThrow(/reclaimed/u);
      expect(service.getById(actorB, promptB.id).visibility).toBe(PRIVATE_VISIBILITY);
      const attempt = () => service.create(actorA, {
        title: '甲重新发布',
        userPrompt: '正文',
        images: ['same.png'],
        videos: ['same.mp4'],
      });
      expect(attempt).toThrow(/reclaimed/u);
      fs.writeFileSync(sameImgA, 'new-a-image');
      expect(attempt).toThrow(/reclaimed/u);
      fs.writeFileSync(sameVidA, 'new-a-video');
      expect(attempt().ownerUserId).toBe(actorA.userId);
      expect(fs.readFileSync(sameImgA, 'utf8')).toBe('new-a-image');
      expect(fs.readFileSync(sameVidA, 'utf8')).toBe('new-a-video');

      // 复制的属主绑定失败时，不能遗留无归属的 Prompt 或初始版本。
      const count = () => db.get(
        `SELECT (SELECT count(*) FROM prompts) AS prompts,
                (SELECT count(*) FROM prompt_versions) AS versions,
                (SELECT count(*) FROM prompts WHERE owner_user_id IS NULL) AS unowned`,
      );
      const before = count();
      db.exec(`CREATE TRIGGER fail_owner BEFORE UPDATE OF owner_user_id ON prompts
        BEGIN SELECT RAISE(ABORT, 'owner not bound'); END`);
      expect(() => service.duplicate(actorB, promptB.id)).toThrow(/owner not bound/u);
      expect(count()).toEqual(before);
      expect(db.inTransaction).toBe(false);
      db.exec('DROP TRIGGER fail_owner');

      // B 删除 Prompt：B 的同名文件也彻底回收，双用户私有同名副本均零残留
      service.delete(actorB, promptB.id);
      expect(fs.existsSync(sameImgB)).toBe(false);
      expect(fs.existsSync(sameVidB)).toBe(false);
    });

    it('共享与空归属保护同名文件，删除空归属记录不推断管理员目录', async () => {
      const [{ PromptService }, { getServerDatabase }, { ensureMediaDir }] =
        await Promise.all([
          import('./prompt.service'),
          import('../database'),
          import('./media-workspace'),
        ]);
      const service = new PromptService();
      const db = getServerDatabase();
      const admin = {
        userId: 'media-admin',
        role: 'admin' as const,
      };
      const user = {
        userId: 'media-other',
        role: 'user' as const,
      };
      for (const actor of [admin, user]) {
        db.run(
          `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          actor.userId,
          actor.userId,
          'hash',
          actor.role,
          Date.now(),
          Date.now(),
        );
      }

      const adminDir = ensureMediaDir(admin.userId, 'images');
      const userDir = ensureMediaDir(user.userId, 'images');
      const sharedName = 'visible.png';
      const orphanOwner = 'unbound.png';
      const both = [sharedName, orphanOwner];
      for (const name of both) {
        fs.writeFileSync(path.join(userDir, name), 'user-' + name);
        fs.writeFileSync(path.join(adminDir, name), 'admin-' + name);
      }
      service.create(admin, {
        title: '共享',
        userPrompt: '正文',
        visibility: SHARED_VISIBILITY,
        images: [sharedName],
      });
      const unowned = service.create(admin, {
        title: '迁移记录',
        userPrompt: '正文',
        visibility: SHARED_VISIBILITY,
        images: [orphanOwner],
      });
      db.run('UPDATE prompts SET owner_user_id = NULL WHERE id = ?', unowned.id);
      const privateRow = service.create(user, {
        title: '私有',
        userPrompt: '正文',
        images: both,
      });
      service.delete(user, privateRow.id);
      service.delete(admin, unowned.id);
      for (const name of both) {
        expect(fs.readFileSync(path.join(userDir, name), 'utf8')).toBe('user-' + name);
        expect(fs.readFileSync(path.join(adminDir, name), 'utf8')).toBe('admin-' + name);
      }
      expect(db.pragma('foreign_key_check')).toEqual([]);
    });

    it('protects Markdown reference definitions without space while skipping external reference definitions', async () => {
      const [{ PromptService }, { getServerDatabase }, { ensureMediaDir }] =
        await Promise.all([
          import('./prompt.service'),
          import('../database'),
          import('./media-workspace'),
        ]);
      const service = new PromptService();
      const db = getServerDatabase();
      const actor = {
        userId: 'ref-def-user',
        role: 'user' as const,
      };
      const now = Date.now();

      db.prepare(
        `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        actor.userId,
        actor.userId,
        'hash',
        actor.role,
        now,
        now,
      );

      const imagesDir = ensureMediaDir(actor.userId, 'images');
      const videosDir = ensureMediaDir(actor.userId, 'videos');
      const refNoSpaceImg = path.join(imagesDir, 'ref.png');
      const refSpacedLabelImg = path.join(imagesDir, 'ref-label.png');
      const refAngleImg = path.join(imagesDir, 'ref-angle.png');
      const refProtoImg = path.join(imagesDir, 'ref-proto.png');
      const refSpacedImg = path.join(imagesDir, 'ref-spaced.png');
      const refVid = path.join(videosDir, 'clip.mp4');
      const externalLogoImg = path.join(imagesDir, 'logo.png');
      const soloImg = path.join(imagesDir, 'solo.png');

      for (const filePath of [
        refNoSpaceImg,
        refSpacedLabelImg,
        refAngleImg,
        refProtoImg,
        refSpacedImg,
        refVid,
        externalLogoImg,
        soloImg,
      ]) {
        fs.writeFileSync(filePath, 'web-ref-def-media');
      }

      service.create(actor, {
        title: 'Ref-def local survivor',
        userPrompt: [
          '![图][asset] ![标签][my asset] ![尖括号][angle] ![协议][proto] ![空格][spaced] [视频][vid]',
          '',
          '[asset]:/api/media/images/ref.png',
          '[my asset]:/api/media/images/ref-label.png',
          '[angle]:</api/media/images/ref-angle.png>',
          '[proto]:local-image://ref-proto.png',
          '[spaced]: /api/media/images/ref-spaced.png',
          '[vid]:/api/media/videos/clip.mp4',
        ].join('\n'),
        images: [],
        videos: [],
        visibility: PRIVATE_VISIBILITY,
      });

      service.create(actor, {
        title: 'Ref-def external only',
        userPrompt: [
          '![官网][ext]',
          '',
          '[ext]:https://example.org/api/media/images/logo.png',
        ].join('\n'),
        images: [],
        videos: [],
        visibility: PRIVATE_VISIBILITY,
      });

      const doomed = service.create(actor, {
        title: 'Ref-def owner',
        userPrompt: 'Owner',
        images: [
          'ref.png',
          'ref-label.png',
          'ref-angle.png',
          'ref-proto.png',
          'ref-spaced.png',
          'logo.png',
          'solo.png',
        ],
        videos: ['clip.mp4'],
        visibility: PRIVATE_VISIBILITY,
      });

      service.delete(actor, doomed.id);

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
  });
});
