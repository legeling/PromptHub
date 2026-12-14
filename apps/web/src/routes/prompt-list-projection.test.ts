import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDatabase } from '@prompthub/db';
import { issueSolvedCaptcha } from '../test-helpers/auth-captcha';

const ENV_KEYS = [
  'PORT',
  'HOST',
  'JWT_SECRET',
  'JWT_ACCESS_TTL',
  'JWT_REFRESH_TTL',
  'DATA_ROOT',
  'ALLOW_REGISTRATION',
  'LOG_LEVEL',
] as const;

const TEST_TIMEOUT_MS = 30_000;
const BENCHMARK_RECORD_COUNT = 200;
const BENCHMARK_MIN_REDUCTION_RATIO = 0.85;
const LARGE_TEXT_REPEAT_COUNT = 64;

const EXCLUDED_SUMMARY_FIELDS = [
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

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

async function createTestApp(dataDir: string) {
  process.env.PORT = '3994';
  process.env.HOST = '127.0.0.1';
  process.env.JWT_SECRET = 'test-secret-for-web-prompt-projection-1234567890';
  process.env.JWT_ACCESS_TTL = '900';
  process.env.JWT_REFRESH_TTL = '604800';
  process.env.DATA_ROOT = dataDir;
  process.env.ALLOW_REGISTRATION = 'true';
  process.env.LOG_LEVEL = 'debug';

  const { createApp } = await import('../app');
  return createApp();
}

function authHeaders(token: string): HeadersInit {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

async function registerUser(
  app: Awaited<ReturnType<typeof createTestApp>>,
  username: string,
) {
  const captcha = await issueSolvedCaptcha(app);
  const response = await app.request(
    new Request('http://local/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        password: 'debugpass001',
        ...captcha,
      }),
    }),
  );

  expect(response.status).toBe(201);
  const payload = (await response.json()) as {
    data: {
      user: { id: string; username: string; role: 'admin' | 'user' };
      accessToken: string;
    };
  };
  return payload.data;
}

async function createPromptRecord(
  app: Awaited<ReturnType<typeof createTestApp>>,
  token: string,
  body: Record<string, unknown>,
) {
  const response = await app.request(
    new Request('http://local/api/prompts', {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify(body),
    }),
  );

  expect(response.status).toBe(201);
  const payload = (await response.json()) as {
    data: Record<string, unknown> & { id: string };
  };
  return payload.data;
}

function assertStrictlySummaryObject(item: Record<string, unknown>): void {
  expect(typeof item.id).toBe('string');
  expect(typeof item.title).toBe('string');
  expect(Array.isArray(item.tags)).toBe(true);
  expect(typeof item.isFavorite).toBe('boolean');
  expect(typeof item.isPinned).toBe('boolean');
  expect(typeof item.usageCount).toBe('number');
  expect(typeof item.version).toBe('number');
  expect(typeof item.currentVersion).toBe('number');
  expect(typeof item.createdAt).toBe('string');
  expect(typeof item.updatedAt).toBe('string');

  for (const field of EXCLUDED_SUMMARY_FIELDS) {
    expect(Object.prototype.hasOwnProperty.call(item, field)).toBe(false);
  }
}

describe('web prompt list SQL projection (view=summary)', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    closeDatabase();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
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

  it(
    'enforces summary field pruning, scope isolation, body keyword recall, sorting/pagination parity, and 422 view validation',
    async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompthub-web-proj-route-'));
      tempDirs.push(dataDir);

      const app = await createTestApp(dataDir);
      const admin = await registerUser(app, 'projadmin');
      const member = await registerUser(app, 'projmember');

      const sharedPrompt = await createPromptRecord(app, admin.accessToken, {
        visibility: 'shared',
        title: 'Zeta Shared Guide',
        description: 'Shared guideline',
        systemPrompt: 'Shared system rule SHARED_SYS_KEY',
        userPrompt: 'Shared user body BODY_MATCH_TOKEN',
        variables: [{ name: 'audience', type: 'text', required: true }],
        tags: ['team', 'docs,shared'],
        notes: 'Shared internal notes',
      });

      const adminPrivate = await createPromptRecord(app, admin.accessToken, {
        visibility: 'private',
        title: 'Admin Secret',
        userPrompt: 'Admin only BODY_MATCH_TOKEN',
        tags: ['secret'],
        notes: 'Admin private notes',
      });

      const memberPrivateOne = await createPromptRecord(app, member.accessToken, {
        visibility: 'private',
        title: 'Alpha Member Prompt',
        description: 'Member primary',
        systemPrompt: 'Member system prompt',
        userPrompt: 'Hello {{name}}, body keyword BODY_MATCH_TOKEN',
        variables: [{ name: 'name', type: 'text', defaultValue: 'World', required: true }],
        tags: ['personal', 'docs,shared'],
        notes: 'Member private notes',
      });

      const memberPrivateTwo = await createPromptRecord(app, member.accessToken, {
        visibility: 'private',
        title: 'Middle Member Prompt',
        userPrompt: 'Plain body without token',
        tags: ['personal'],
      });

      await app.request(
        new Request(`http://local/api/prompts/${memberPrivateOne.id}`, {
          method: 'PUT',
          headers: authHeaders(member.accessToken),
          body: JSON.stringify({
            isFavorite: true,
            lastAiResponse: 'Stored AI response text',
          }),
        }),
      );

      // 1. view=summary returns strictly projected PromptSummary and enforces scope isolation.
      const summaryAllRes = await app.request(
        new Request('http://local/api/prompts?scope=all&view=summary', {
          headers: { Authorization: `Bearer ${member.accessToken}` },
        }),
      );
      expect(summaryAllRes.status).toBe(200);
      const summaryAllPayload = (await summaryAllRes.json()) as {
        data: Array<Record<string, unknown>>;
        pagination: { total: number; limit: number; offset: number };
      };
      expect(summaryAllPayload.pagination.total).toBe(3);
      expect(summaryAllPayload.data.map((item) => item.id).sort()).toEqual(
        [sharedPrompt.id, memberPrivateOne.id, memberPrivateTwo.id].sort(),
      );
      expect(summaryAllPayload.data.some((item) => item.id === adminPrivate.id)).toBe(false);
      for (const item of summaryAllPayload.data) {
        assertStrictlySummaryObject(item);
      }

      const summaryPrivateRes = await app.request(
        new Request('http://local/api/prompts?scope=private&view=summary', {
          headers: { Authorization: `Bearer ${member.accessToken}` },
        }),
      );
      expect(summaryPrivateRes.status).toBe(200);
      const summaryPrivatePayload = (await summaryPrivateRes.json()) as {
        data: Array<Record<string, unknown>>;
      };
      expect(summaryPrivatePayload.data.map((item) => item.id).sort()).toEqual(
        [memberPrivateOne.id, memberPrivateTwo.id].sort(),
      );

      const summarySharedRes = await app.request(
        new Request('http://local/api/prompts?scope=shared&view=summary', {
          headers: { Authorization: `Bearer ${member.accessToken}` },
        }),
      );
      expect(summarySharedRes.status).toBe(200);
      const summarySharedPayload = (await summarySharedRes.json()) as {
        data: Array<Record<string, unknown>>;
      };
      expect(summarySharedPayload.data.map((item) => item.id)).toEqual([sharedPrompt.id]);

      // 2. Default GET /api/prompts and explicit view=full still return full Prompt records.
      for (const url of [
        'http://local/api/prompts?scope=all',
        'http://local/api/prompts?scope=all&view=full',
      ]) {
        const fullRes = await app.request(
          new Request(url, {
            headers: { Authorization: `Bearer ${member.accessToken}` },
          }),
        );
        expect(fullRes.status).toBe(200);
        const fullPayload = (await fullRes.json()) as {
          data: Array<Record<string, unknown>>;
        };
        const memberRecord = fullPayload.data.find((item) => item.id === memberPrivateOne.id);
        expect(memberRecord?.userPrompt).toBe('Hello {{name}}, body keyword BODY_MATCH_TOKEN');
        expect(memberRecord?.notes).toBe('Member private notes');
        expect(memberRecord?.lastAiResponse).toBe('Stored AI response text');
      }

      // 3. Keyword search hitting only user_prompt or system_prompt still recalls summaries without leaking body.
      const bodyKeywordRes = await app.request(
        new Request('http://local/api/prompts?scope=all&view=summary&keyword=BODY_MATCH_TOKEN', {
          headers: { Authorization: `Bearer ${member.accessToken}` },
        }),
      );
      expect(bodyKeywordRes.status).toBe(200);
      const bodyKeywordText = await bodyKeywordRes.clone().text();
      expect(bodyKeywordText).not.toContain('BODY_MATCH_TOKEN');
      const bodyKeywordPayload = (await bodyKeywordRes.json()) as {
        data: Array<Record<string, unknown>>;
      };
      expect(bodyKeywordPayload.data.map((item) => item.id).sort()).toEqual(
        [sharedPrompt.id, memberPrivateOne.id].sort(),
      );

      const sysKeywordRes = await app.request(
        new Request('http://local/api/prompts?scope=all&view=summary&keyword=SHARED_SYS_KEY', {
          headers: { Authorization: `Bearer ${member.accessToken}` },
        }),
      );
      expect(sysKeywordRes.status).toBe(200);
      const sysKeywordPayload = (await sysKeywordRes.json()) as {
        data: Array<Record<string, unknown>>;
      };
      expect(sysKeywordPayload.data.map((item) => item.id)).toEqual([sharedPrompt.id]);

      // 4. Sorting, literal tag filter, favorite filter, and pagination match full list identically.
      for (const queryString of [
        'scope=all&sortBy=title&sortOrder=asc&limit=2&offset=1',
        'scope=all&sortBy=createdAt&sortOrder=desc&limit=2&offset=0',
        'scope=all&sortBy=updatedAt&sortOrder=desc&limit=2&offset=1',
        'scope=all&tag=docs%2Cshared&sortBy=title&sortOrder=asc',
        'scope=private&isFavorite=true',
      ]) {
        const [summaryRes, fullRes] = await Promise.all([
          app.request(
            new Request(`http://local/api/prompts?${queryString}&view=summary`, {
              headers: { Authorization: `Bearer ${member.accessToken}` },
            }),
          ),
          app.request(
            new Request(`http://local/api/prompts?${queryString}`, {
              headers: { Authorization: `Bearer ${member.accessToken}` },
            }),
          ),
        ]);
        expect(summaryRes.status).toBe(200);
        expect(fullRes.status).toBe(200);

        const summaryBody = (await summaryRes.json()) as {
          data: Array<{ id: string }>;
          pagination: { total: number; limit: number; offset: number };
        };
        const fullBody = (await fullRes.json()) as {
          data: Array<{ id: string }>;
          pagination: { total: number; limit: number; offset: number };
        };

        expect(summaryBody.data.map((item) => item.id)).toEqual(
          fullBody.data.map((item) => item.id),
        );
        expect(summaryBody.pagination).toEqual(fullBody.pagination);
      }

      // 5. Invalid view values return 422 VALIDATION_ERROR.
      for (const invalidUrl of [
        'http://local/api/prompts?view=invalid',
        'http://local/api/prompts?view=',
        'http://local/api/prompts?view=SUMMARY',
        'http://local/api/prompts?view=summary&view=full',
      ]) {
        const invalidRes = await app.request(
          new Request(invalidUrl, {
            headers: { Authorization: `Bearer ${member.accessToken}` },
          }),
        );
        expect(invalidRes.status).toBe(422);
        const invalidPayload = (await invalidRes.json()) as {
          error: { code: string; message: string };
        };
        expect(invalidPayload.error.code).toBe('VALIDATION_ERROR');
        expect(invalidPayload.error.message).toContain('view');
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'preserves full prompt bodies across detail, edit, variable copy/usage, duplicate, versions, and export after summary listing',
    async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompthub-web-proj-ondemand-'));
      tempDirs.push(dataDir);

      const app = await createTestApp(dataDir);
      const owner = await registerUser(app, 'ondemanduser');
      const token = owner.accessToken;

      const created = await createPromptRecord(app, token, {
        title: 'Variable Template',
        description: 'On-demand verification',
        systemPrompt: 'You are an expert reviewer.',
        userPrompt: 'Review {{repo}} for {{goal}}.',
        variables: [
          { name: 'repo', type: 'text', defaultValue: 'PromptHub', required: true },
          { name: 'goal', type: 'text', defaultValue: 'latency', required: true },
        ],
        tags: ['review'],
        notes: 'Keep notes intact',
      });

      // List via summary projection (no body on wire).
      const summaryRes = await app.request(
        new Request('http://local/api/prompts?scope=all&view=summary', {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      expect(summaryRes.status).toBe(200);
      const summaryList = (await summaryRes.json()) as { data: Array<Record<string, unknown>> };
      expect(summaryList.data).toHaveLength(1);
      assertStrictlySummaryObject(summaryList.data[0]);

      // On-demand detail load before edit / variable fill.
      const detailRes = await app.request(
        new Request(`http://local/api/prompts/${created.id}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      expect(detailRes.status).toBe(200);
      const detailPayload = (await detailRes.json()) as {
        data: {
          id: string;
          systemPrompt: string;
          userPrompt: string;
          variables: Array<{ name: string }>;
          notes: string;
        };
      };
      expect(detailPayload.data.systemPrompt).toBe('You are an expert reviewer.');
      expect(detailPayload.data.userPrompt).toBe('Review {{repo}} for {{goal}}.');
      expect(detailPayload.data.variables.map((variable) => variable.name)).toEqual(['repo', 'goal']);
      expect(detailPayload.data.notes).toBe('Keep notes intact');

      // Edit loaded record without losing body.
      const editRes = await app.request(
        new Request(`http://local/api/prompts/${created.id}`, {
          method: 'PUT',
          headers: authHeaders(token),
          body: JSON.stringify({
            title: 'Variable Template v2',
            userPrompt: `${detailPayload.data.userPrompt} Include metrics.`,
          }),
        }),
      );
      expect(editRes.status).toBe(200);
      const edited = (await editRes.json()) as {
        data: { title: string; userPrompt: string; currentVersion: number };
      };
      expect(edited.data.title).toBe('Variable Template v2');
      expect(edited.data.userPrompt).toBe('Review {{repo}} for {{goal}}. Include metrics.');
      expect(edited.data.currentVersion).toBeGreaterThan(1);

      // Copy & usage increment.
      const usageRes = await app.request(
        new Request(`http://local/api/prompts/${created.id}/usage`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      expect(usageRes.status).toBe(200);
      expect((await usageRes.json()).data).toMatchObject({
        usageCount: 1,
        userPrompt: 'Review {{repo}} for {{goal}}. Include metrics.',
      });

      const copyRes = await app.request(
        new Request(`http://local/api/prompts/${created.id}/copy`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      expect(copyRes.status).toBe(201);
      expect((await copyRes.json()).data).toMatchObject({
        title: 'Variable Template v2 (Copy)',
        userPrompt: 'Review {{repo}} for {{goal}}. Include metrics.',
      });

      // Version history retains full body snapshots.
      const versionsRes = await app.request(
        new Request(`http://local/api/prompts/${created.id}/versions`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      expect(versionsRes.status).toBe(200);
      const versionsPayload = (await versionsRes.json()) as {
        data: Array<{ userPrompt: string }>;
      };
      expect(versionsPayload.data.length).toBeGreaterThanOrEqual(2);
      expect(versionsPayload.data.every((version) => version.userPrompt.length > 0)).toBe(true);

      // Export returns full bodies.
      const exportRes = await app.request(
        new Request('http://local/api/export', {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      expect(exportRes.status).toBe(200);
      const exportPayload = (await exportRes.json()) as {
        prompts: Array<{ id: string; userPrompt: string }>;
      };
      const exportedOriginal = exportPayload.prompts.find((prompt) => prompt.id === created.id);
      expect(exportedOriginal?.userPrompt).toBe('Review {{repo}} for {{goal}}. Include metrics.');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'cuts HTTP JSON response payload dramatically for a 200-record large prompt corpus',
    async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompthub-web-proj-bench-'));
      tempDirs.push(dataDir);

      const app = await createTestApp(dataDir);
      const owner = await registerUser(app, 'benchuser');
      const token = owner.accessToken;

      const { getServerDatabase } = await import('../database');
      const db = getServerDatabase();
      const now = Date.now();
      const userPromptBody = 'Analyze architecture constraints and edge cases carefully. '.repeat(
        LARGE_TEXT_REPEAT_COUNT,
      );
      const systemPromptBody = 'Follow engineering standards and verify every assumption. '.repeat(
        LARGE_TEXT_REPEAT_COUNT,
      );
      const notesBody = 'Detailed benchmark notes for regression tracking. '.repeat(
        LARGE_TEXT_REPEAT_COUNT / 2,
      );
      const aiResponseBody = 'Structured AI evaluation output with verification evidence. '.repeat(
        LARGE_TEXT_REPEAT_COUNT,
      );
      const variablesJson = JSON.stringify([
        {
          name: 'context',
          type: 'textarea',
          label: 'Context',
          defaultValue: 'Default context block',
          required: true,
        },
        {
          name: 'format',
          type: 'select',
          label: 'Output format',
          options: ['markdown', 'json', 'checklist'],
          required: false,
        },
      ]);

      const insertStmt = db.prepare(`
        INSERT INTO prompts (
          id, owner_user_id, visibility, title, description, prompt_type,
          system_prompt, system_prompt_en, user_prompt, user_prompt_en,
          variables, tags, folder_id, parent_id, sort_order, images, videos,
          is_favorite, is_pinned, current_version, usage_count, source,
          notes, last_ai_response, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?
        )
      `);

      db.transaction(() => {
        for (let index = 0; index < BENCHMARK_RECORD_COUNT; index += 1) {
          insertStmt.run(
            `bench-prompt-${index}`,
            owner.user.id,
            'private',
            `Benchmark Prompt #${index}`,
            `Concise summary description for benchmark entry ${index}`,
            'text',
            `${systemPromptBody}#${index}`,
            null,
            `${userPromptBody}#${index}`,
            null,
            variablesJson,
            JSON.stringify(['benchmark', 'performance']),
            null,
            null,
            index,
            '[]',
            '[]',
            0,
            0,
            1,
            index % 10,
            'https://example.com/bench',
            `${notesBody}#${index}`,
            `${aiResponseBody}#${index}`,
            now + index,
            now + index,
          );
        }
      })();

      const fullRes = await app.request(
        new Request('http://local/api/prompts?scope=all', {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );
      const summaryRes = await app.request(
        new Request('http://local/api/prompts?scope=all&view=summary', {
          headers: { Authorization: `Bearer ${token}` },
        }),
      );

      expect(fullRes.status).toBe(200);
      expect(summaryRes.status).toBe(200);

      const fullRawText = await fullRes.text();
      const summaryRawText = await summaryRes.text();
      const fullBytes = Buffer.byteLength(fullRawText, 'utf8');
      const summaryBytes = Buffer.byteLength(summaryRawText, 'utf8');
      const reductionRatio = (fullBytes - summaryBytes) / fullBytes;

      const fullPayload = JSON.parse(fullRawText) as { data: Array<{ id: string }> };
      const summaryPayload = JSON.parse(summaryRawText) as {
        data: Array<Record<string, unknown>>;
      };

      expect(fullPayload.data).toHaveLength(BENCHMARK_RECORD_COUNT);
      expect(summaryPayload.data).toHaveLength(BENCHMARK_RECORD_COUNT);
      expect(summaryBytes).toBeLessThan(fullBytes);
      expect(reductionRatio).toBeGreaterThan(BENCHMARK_MIN_REDUCTION_RATIO);
      assertStrictlySummaryObject(summaryPayload.data[0]);
    },
    TEST_TIMEOUT_MS,
  );
});
