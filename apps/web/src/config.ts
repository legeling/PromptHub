import { config as loadEnv } from 'dotenv';
import { z } from 'zod';
import path from 'node:path';

loadEnv();

const ALLOWED_MEDIA_ORIGIN_PROTOCOLS = new Set(['http:', 'https:']);
const MEDIA_ORIGIN_LIST_ERROR =
  'Use comma-separated exact HTTP(S) origins without credentials, paths, or wildcards';

/**
 * 解析并校验 `MEDIA_DOWNLOAD_ALLOWED_ORIGINS` 环境变量中的精确源白名单。
 *
 * 仅接受精确的 `scheme://host[:port]`（禁止路径、通配符与内嵌凭据），
 * 供自托管 Docker 管理员在保持默认 SSRF 防护不变的前提下显式放行受信任局域网图床。
 *
 * @param rawValue - 原始环境变量值
 * @returns 去重后的合法精确源数组；留空时返回空数组
 * @throws {Error} 当任一条目不是合法精确 HTTP(S) 源时抛出校验错误
 */
export function parseMediaDownloadAllowedOrigins(rawValue: unknown): string[] {
  if (rawValue === undefined || rawValue === null) {
    return [];
  }

  if (typeof rawValue !== 'string') {
    throw new Error(MEDIA_ORIGIN_LIST_ERROR);
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const origins = new Set<string>();
  const entries = trimmed.split(',');

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (entry.length === 0) {
      continue;
    }

    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error(`${MEDIA_ORIGIN_LIST_ERROR}: ${entry}`);
    }

    const hasValidProtocol = ALLOWED_MEDIA_ORIGIN_PROTOCOLS.has(parsed.protocol);
    const hasCredentials = parsed.username.length > 0 || parsed.password.length > 0;
    const isExactOrigin = parsed.origin === entry;

    if (!hasValidProtocol || hasCredentials || !isExactOrigin) {
      throw new Error(`${MEDIA_ORIGIN_LIST_ERROR}: ${entry}`);
    }

    origins.add(parsed.origin);
  }

  return Array.from(origins);
}

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  DESKTOP_DEV_ORIGIN: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().url().refine((value) => {
      try {
        const url = new URL(value);
        return url.origin === value && ['http:', 'https:'].includes(url.protocol)
          && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
      } catch {
        return false;
      }
    }, 'Use an exact loopback HTTP(S) origin without a path').optional(),
  ),
  MEDIA_DOWNLOAD_ALLOWED_ORIGINS: z
    .string()
    .optional()
    .transform((value, ctx) => {
      try {
        return parseMediaDownloadAllowedOrigins(value);
      } catch (parseError) {
        let message = MEDIA_ORIGIN_LIST_ERROR;
        if (parseError instanceof Error) {
          message = parseError.message;
        }
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message,
        });
        return z.NEVER;
      }
    }),

  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ACCESS_TTL: z.coerce.number().int().positive().default(900),
  JWT_REFRESH_TTL: z.coerce.number().int().positive().default(604800),
  AUTH_LOGIN_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  AUTH_LOGIN_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
  AUTH_REGISTER_WINDOW_MS: z.coerce.number().int().positive().default(60 * 60 * 1000),
  AUTH_REGISTER_MAX_ATTEMPTS: z.coerce.number().int().positive().default(10),
  AUTH_REFRESH_WINDOW_MS: z.coerce.number().int().positive().default(5 * 60 * 1000),
  AUTH_REFRESH_MAX_ATTEMPTS: z.coerce.number().int().positive().default(12),

  DATA_ROOT: z.string().default('./'),

  ALLOW_REGISTRATION: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  TRUST_PROXY_HEADERS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  AUTH_CAPTCHA_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),

  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
});

function loadConfig(): Config {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((i) => `  - ${i.path.join('.')}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${formatted}`);
  }

  const env = parsed.data;

  const rootDir = path.resolve(env.DATA_ROOT);

  return {
    port: env.PORT,
    host: env.HOST,
    desktopDevOrigin: env.DESKTOP_DEV_ORIGIN,
    mediaDownloadAllowedOrigins: env.MEDIA_DOWNLOAD_ALLOWED_ORIGINS,

    jwt: {
      secret: env.JWT_SECRET,
      accessTtl: env.JWT_ACCESS_TTL,
      refreshTtl: env.JWT_REFRESH_TTL,
    },
    authRateLimit: {
      login: {
        windowMs: env.AUTH_LOGIN_WINDOW_MS,
        maxAttempts: env.AUTH_LOGIN_MAX_ATTEMPTS,
      },
      register: {
        windowMs: env.AUTH_REGISTER_WINDOW_MS,
        maxAttempts: env.AUTH_REGISTER_MAX_ATTEMPTS,
      },
      refresh: {
        windowMs: env.AUTH_REFRESH_WINDOW_MS,
        maxAttempts: env.AUTH_REFRESH_MAX_ATTEMPTS,
      },
    },

    rootDir,
    dataDir: path.join(rootDir, 'data'),

    allowRegistration: env.ALLOW_REGISTRATION,
    trustProxyHeaders: env.TRUST_PROXY_HEADERS,
    authCaptchaEnabled: env.AUTH_CAPTCHA_ENABLED,
    logLevel: env.LOG_LEVEL,
  };
}

export interface Config {
  port: number;
  host: string;
  desktopDevOrigin?: string;
  mediaDownloadAllowedOrigins: readonly string[];

  jwt: {
    secret: string;
    accessTtl: number;
    refreshTtl: number;
  };

  authRateLimit: {
    login: {
      windowMs: number;
      maxAttempts: number;
    };
    register: {
      windowMs: number;
      maxAttempts: number;
    };
    refresh: {
      windowMs: number;
      maxAttempts: number;
    };
  };

  rootDir: string;
  dataDir: string;

  allowRegistration: boolean;
  trustProxyHeaders: boolean;
  authCaptchaEnabled: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export const config = loadConfig();
