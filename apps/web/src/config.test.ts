import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'dotenv';

const TEST_JWT_SECRET = 'test-secret-for-web-config-validation-1234567890';
const SYNTHETIC_USER_MARKER = 'synthetic-user-marker';
const SYNTHETIC_SECRET_MARKER = 'synthetic-pass-marker-987654';

/**
 * 在隔离模块与环境变量下重新加载服务端配置模块。
 *
 * @param mediaDownloadAllowedOrigins - 注入给 `MEDIA_DOWNLOAD_ALLOWED_ORIGINS` 的测试值
 * @returns 动态导入的配置模块导出对象
 * @throws {Error} 当配置校验失败时抛出服务端启动错误
 */
async function loadFreshConfigWithOrigins(
  mediaDownloadAllowedOrigins: string | undefined,
) {
  vi.resetModules();
  vi.stubEnv('JWT_SECRET', TEST_JWT_SECRET);
  if (mediaDownloadAllowedOrigins === undefined) {
    vi.stubEnv('MEDIA_DOWNLOAD_ALLOWED_ORIGINS', '');
  } else {
    vi.stubEnv('MEDIA_DOWNLOAD_ALLOWED_ORIGINS', mediaDownloadAllowedOrigins);
  }

  return import('./config');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('web environment examples', () => {
  it('documents the supported DATA_ROOT key instead of the ignored DATA_DIR key', () => {
    const examplePath = path.resolve(__dirname, '../.env.example');
    const parsed = parse(fs.readFileSync(examplePath, 'utf8'));

    expect(parsed.DATA_ROOT).toBe('./');
    expect(parsed.DATA_DIR).toBeUndefined();
    expect(parsed.MEDIA_DOWNLOAD_ALLOWED_ORIGINS).toBe('');
  });
});

describe('MEDIA_DOWNLOAD_ALLOWED_ORIGINS startup validation', () => {
  it('accepts empty configuration and deduplicated exact HTTP(S) origins', async () => {
    const emptyModule = await loadFreshConfigWithOrigins(undefined);
    expect(emptyModule.config.mediaDownloadAllowedOrigins).toEqual([]);

    const validModule = await loadFreshConfigWithOrigins(
      'http://192.168.1.20:8080, https://img.lan.example:8443, http://192.168.1.20:8080',
    );
    expect(validModule.config.mediaDownloadAllowedOrigins).toEqual([
      'http://192.168.1.20:8080',
      'https://img.lan.example:8443',
    ]);
  });

  it('rejects entries containing credentials without echoing the credentials or raw entry', async () => {
    const credentialEntry =
      `http://${SYNTHETIC_USER_MARKER}:${SYNTHETIC_SECRET_MARKER}@192.168.1.20:8080`;

    let startupError: unknown;
    try {
      await loadFreshConfigWithOrigins(credentialEntry);
    } catch (error) {
      startupError = error;
    }

    expect(startupError).toBeInstanceOf(Error);
    const startupMessage = (startupError as Error).message;
    expect(startupMessage).toContain('MEDIA_DOWNLOAD_ALLOWED_ORIGINS');
    expect(startupMessage).toContain('entry #1');
    expect(startupMessage).toContain('embedded credentials not allowed');
    expect(startupMessage).not.toContain(SYNTHETIC_USER_MARKER);
    expect(startupMessage).not.toContain(SYNTHETIC_SECRET_MARKER);
    expect(startupMessage).not.toContain('192.168.1.20');

    const malformedCredentialEntry =
      `http://${SYNTHETIC_USER_MARKER}:${SYNTHETIC_SECRET_MARKER}@bad host`;

    let malformedError: unknown;
    try {
      await loadFreshConfigWithOrigins(malformedCredentialEntry);
    } catch (error) {
      malformedError = error;
    }

    expect(malformedError).toBeInstanceOf(Error);
    const malformedMessage = (malformedError as Error).message;
    expect(malformedMessage).toContain('MEDIA_DOWNLOAD_ALLOWED_ORIGINS');
    expect(malformedMessage).toContain('entry #1');
    expect(malformedMessage).toContain('invalid URL');
    expect(malformedMessage).not.toContain(SYNTHETIC_USER_MARKER);
    expect(malformedMessage).not.toContain(SYNTHETIC_SECRET_MARKER);
  });

  it('explicitly rejects wildcard host entries including https://*.example.test at startup', async () => {
    let wildcardHostError: unknown;
    try {
      await loadFreshConfigWithOrigins('https://*.example.test');
    } catch (error) {
      wildcardHostError = error;
    }

    expect(wildcardHostError).toBeInstanceOf(Error);
    const wildcardHostMessage = (wildcardHostError as Error).message;
    expect(wildcardHostMessage).toContain('MEDIA_DOWNLOAD_ALLOWED_ORIGINS');
    expect(wildcardHostMessage).toContain('entry #1');
    expect(wildcardHostMessage).toContain('wildcard host not allowed');
    expect(wildcardHostMessage).not.toContain('example.test');

    let secondEntryError: unknown;
    try {
      await loadFreshConfigWithOrigins(
        'http://192.168.1.20:8080, https://*.example.test',
      );
    } catch (error) {
      secondEntryError = error;
    }

    expect(secondEntryError).toBeInstanceOf(Error);
    const secondEntryMessage = (secondEntryError as Error).message;
    expect(secondEntryMessage).toContain('entry #2');
    expect(secondEntryMessage).toContain('wildcard host not allowed');

    let bareWildcardError: unknown;
    try {
      await loadFreshConfigWithOrigins('*');
    } catch (error) {
      bareWildcardError = error;
    }

    expect(bareWildcardError).toBeInstanceOf(Error);
    expect((bareWildcardError as Error).message).toContain(
      'wildcard host not allowed',
    );
  });

  it('rejects unsupported protocols and path-bearing entries without echoing raw values', async () => {
    let protocolError: unknown;
    try {
      await loadFreshConfigWithOrigins('ftp://192.168.1.20:21');
    } catch (error) {
      protocolError = error;
    }

    expect(protocolError).toBeInstanceOf(Error);
    const protocolMessage = (protocolError as Error).message;
    expect(protocolMessage).toContain('unsupported protocol');
    expect(protocolMessage).not.toContain('192.168.1.20');

    let pathError: unknown;
    try {
      await loadFreshConfigWithOrigins('http://192.168.1.20:8080/uploads');
    } catch (error) {
      pathError = error;
    }

    expect(pathError).toBeInstanceOf(Error);
    const pathMessage = (pathError as Error).message;
    expect(pathMessage).toContain('must be an exact origin without path or query');
    expect(pathMessage).not.toContain('/uploads');
  });
});
