import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDatabase } from '@prompthub/db';

const PRIVATE_VISIBILITY = 'private';
const SHARED_VISIBILITY = 'shared';
const WEB_TEST_PORT = '3998';
const WEB_TEST_HOST = '127.0.0.1';
const WEB_TEST_JWT_SECRET = 'test-secret-for-web-unicode-search-1234567890';
const TEMP_DIR_PREFIX = 'prompthub-web-unicode-search-test-';

const ENV_KEYS = [
  'PORT',
  'HOST',
  'JWT_SECRET',
  'DATA_ROOT',
] as const;

const originalEnv = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

describe('PromptService Unicode case-insensitive & NFC/NFD search (#31)', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.PORT = WEB_TEST_PORT;
    process.env.HOST = WEB_TEST_HOST;
    process.env.JWT_SECRET = WEB_TEST_JWT_SECRET;
    process.env.DATA_ROOT = fs.mkdtempSync(
      path.join(os.tmpdir(), TEMP_DIR_PREFIX),
    );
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

  it('matches non-ASCII case variants, NFC/NFD forms, JSON tags, LIKE escaping, null bytes, and multi-word AND while keeping tenant isolation', async () => {
    const [{ PromptService }, { getServerDatabase }] = await Promise.all([
      import('./prompt.service'),
      import('../database'),
    ]);
    const service = new PromptService();
    const db = getServerDatabase();

    const admin = {
      userId: 'unicode-search-admin',
      role: 'admin' as const,
    };
    const alice = {
      userId: 'unicode-search-alice',
      role: 'user' as const,
    };
    const bob = {
      userId: 'unicode-search-bob',
      role: 'user' as const,
    };
    const now = Date.now();

    for (const actor of [admin, alice, bob]) {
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

    const cafeTitle = service.create(alice, {
      title: 'CAFÉ 夏季菜单',
      userPrompt: '冷萃新品',
      tags: ['FAÇADE'],
      visibility: PRIVATE_VISIBILITY,
    });
    const cafeBody = service.create(alice, {
      title: '法文校对',
      userPrompt: '保留品牌 CAFÉ 原文',
      notes: '复核 Über 德语段落',
      tags: ['ÑOÑO'],
      visibility: PRIVATE_VISIBILITY,
    });
    const nfdEntry = service.create(admin, {
      title: 'CAFE\u0301 NFD 档案',
      description: 'U\u0308BER 描述',
      systemPrompt: 'МОСКВА 系统提示',
      userPrompt: '含 50% 与 snake_case 和 D:\\Archive',
      tags: ['МОСКВА', 'N\u0303OÑO'],
      visibility: SHARED_VISIBILITY,
    });
    const asciiControl = service.create(alice, {
      title: 'Plain Cafe',
      userPrompt: 'plain cafe without accent',
      tags: ['plain'],
      visibility: PRIVATE_VISIBILITY,
    });
    // 其他用户的私密 CAFÉ 记录绝不可泄露给 alice
    service.create(bob, {
      title: 'CAFÉ Bob Private',
      userPrompt: '保留品牌 CAFÉ 原文',
      tags: ['CAFÉ'],
      visibility: PRIVATE_VISIBILITY,
    });

    const searchIds = (
      actor: typeof alice,
      keyword: string,
    ): string[] => {
      const page = service.listSummaries(actor, {
        keyword,
        scope: 'all',
        limit: 50,
      });
      return page.items.map((item) => item.id).sort();
    };

    const expectedAliceCafe = [cafeTitle.id, cafeBody.id, nfdEntry.id].sort();
    expect(searchIds(alice, 'CAFÉ')).toEqual(expectedAliceCafe);
    expect(searchIds(alice, 'café')).toEqual(expectedAliceCafe);
    expect(searchIds(alice, 'Café')).toEqual(expectedAliceCafe);
    expect(searchIds(alice, 'CAFE\u0301')).toEqual(expectedAliceCafe);
    expect(searchIds(alice, 'cafe\u0301')).toEqual(expectedAliceCafe);

    // 大小写混合多词跨字段 AND（accent.log 场景）
    expect(searchIds(alice, 'CAFÉ 原文')).toEqual([cafeBody.id]);
    expect(searchIds(alice, 'café 原文')).toEqual([cafeBody.id]);

    // 德/法/西/俄及 JSON tags 逐元素匹配（不误命中 JSON 语法字符）
    expect(searchIds(alice, 'façade')).toEqual([cafeTitle.id]);
    expect(searchIds(alice, 'über')).toEqual(
      [cafeBody.id, nfdEntry.id].sort(),
    );
    expect(searchIds(alice, 'ñoño')).toEqual(
      [cafeBody.id, nfdEntry.id].sort(),
    );
    expect(searchIds(alice, 'москва')).toEqual([nfdEntry.id]);
    expect(searchIds(alice, '[')).toEqual([]);
    expect(searchIds(alice, ',')).toEqual([]);

    // 通配符字面转义、空字节拦截、防无重音误召及租户隔离
    expect(searchIds(alice, '50%')).toEqual([nfdEntry.id]);
    expect(searchIds(alice, 'snake_case')).toEqual([nfdEntry.id]);
    expect(searchIds(alice, '\\')).toEqual([nfdEntry.id]);
    expect(searchIds(alice, 'CAFÉ\0原文')).toEqual([]);
    expect(searchIds(alice, 'cafe')).toEqual([asciiControl.id]);

    // Bob 可见共享 NFD 记录与自己的私密记录，绝不可见 Alice 私密记录
    expect(searchIds(bob, 'CAFÉ')).toHaveLength(2);
    expect(searchIds(bob, 'CAFÉ')).toContain(nfdEntry.id);
    expect(searchIds(bob, 'CAFÉ')).not.toContain(cafeTitle.id);
    expect(searchIds(bob, 'CAFÉ')).not.toContain(cafeBody.id);
  });

  it('folds Greek final sigma consistently across title, body, tags, and multi-field AND while preserving diacritics and tenant isolation', async () => {
    const [{ PromptService }, { getServerDatabase }] = await Promise.all([
      import('./prompt.service'),
      import('../database'),
    ]);
    const service = new PromptService();
    const db = getServerDatabase();

    const alice = {
      userId: 'greek-sigma-alice',
      role: 'user' as const,
    };
    const bob = {
      userId: 'greek-sigma-bob',
      role: 'user' as const,
    };
    const now = Date.now();

    for (const actor of [alice, bob]) {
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

    const greekTitle = service.create(alice, {
      title: 'ΚΟΣΜΟΣ 标题',
      userPrompt: '普通希腊正文',
      notes: '标题专属备注',
      tags: ['希腊标题'],
      visibility: PRIVATE_VISIBILITY,
    });
    const greekBody = service.create(alice, {
      title: '希腊正文样本',
      userPrompt: '正文包含 ΚΟΣΜΟΣ 词条',
      notes: '正文专属备注',
      tags: ['希腊正文'],
      visibility: PRIVATE_VISIBILITY,
    });
    const greekTag = service.create(alice, {
      title: '希腊标签样本',
      userPrompt: '普通标签测试正文',
      notes: '标签专属备注',
      tags: ['ΚΟΣΜΟΣ'],
      visibility: PRIVATE_VISIBILITY,
    });
    service.create(alice, {
      title: 'CAFÉ 重音保留对照',
      userPrompt: '仅包含带重音 CAFÉ',
      tags: ['CAFÉ'],
      visibility: PRIVATE_VISIBILITY,
    });
    service.create(bob, {
      title: 'ΚΟΣΜΟΣ Bob Private',
      userPrompt: 'Bob 私密希腊记录',
      tags: ['ΚΟΣΜΟΣ'],
      visibility: PRIVATE_VISIBILITY,
    });

    const searchIds = (
      actor: typeof alice,
      keyword: string,
    ): string[] => {
      const page = service.listSummaries(actor, {
        keyword,
        scope: 'all',
        limit: 50,
      });
      return page.items.map((item) => item.id).sort();
    };

    const expectedAliceGreek = [greekTitle.id, greekBody.id, greekTag.id].sort();
    const sigmaQueries = [
      'ΚΟΣΜΟΣ',
      'κοσμος',
      'ΚΟΣ',
      'κοσ',
      'κος',
      'ΚοΣ',
      'κοΣ',
      'ΟΣ',
      'Σ',
      'ς',
      'σ',
    ];
    for (const query of sigmaQueries) {
      expect(searchIds(alice, query)).toEqual(expectedAliceGreek);
    }

    // 多词跨字段 AND、重音区分保留与多租户隔离
    expect(searchIds(alice, 'ΚΟΣ 标题专属备注')).toEqual([greekTitle.id]);
    expect(searchIds(alice, 'κος 正文专属备注')).toEqual([greekBody.id]);
    expect(searchIds(alice, 'ΚοΣ 标签专属备注')).toEqual([greekTag.id]);
    expect(searchIds(alice, 'κοΣ 标签专属备注')).toEqual([greekTag.id]);
    expect(searchIds(alice, 'cafe')).toEqual([]);
    expect(searchIds(bob, 'ΚΟΣ')).toHaveLength(1);
  });
});
