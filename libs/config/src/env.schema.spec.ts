import { envSchema, validateEnv } from './env.schema';

const production = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://localhost/validation',
  DATABASE_SSL_MODE: 'verify-full',
  DATABASE_SSL_CA_PATH: 'test-ca.pem',
  AWS_REGION: 'eu-north-1',
};

describe('Redis and proxy settings', () => {
  it('keeps Redis optional by default and preserves the existing proxy default', () => {
    expect(validateEnv(production)).toMatchObject({
      REDIS_URL: '', REDIS_REQUIRED: false, TRUST_PROXY: 1,
    });
    expect(validateEnv({ ...production, NODE_ENV: 'test', REDIS_URL: '', REDIS_REQUIRED: 'false' })
      .REDIS_REQUIRED).toBe(false);
  });

  it('rejects a missing or empty URL when the service requires Redis', () => {
    for (const REDIS_URL of [undefined, '']) {
      const result = envSchema.safeParse({ ...production, REDIS_REQUIRED: 'true', REDIS_URL });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0].path).toEqual(['REDIS_URL']);
    }
    expect(envSchema.safeParse({ ...production, REDIS_REQUIRED: 'typo' }).success).toBe(false);
  });

  it('allows Redis and TLS URL forms, encoded credentials, IPv6 and a database index', () => {
    for (const REDIS_URL of [
      'redis://127.0.0.1:6379',
      'redis://[::1]:6379/0',
      'rediss://default:p%40ss@cache.example.invalid:6380/2',
    ]) {
      expect(validateEnv({ ...production, REDIS_REQUIRED: 'true', REDIS_URL }))
        .toMatchObject({ REDIS_URL, REDIS_REQUIRED: true });
    }
  });

  it('rejects malformed, unsupported and ambiguous URLs even in optional mode', () => {
    for (const REDIS_URL of [
      '  ', 'invalid', 'https://cache', 'redis://', 'redis:///1',
      'redis://cache:0', 'redis://cache:65536', 'redis://cache/not-a-db',
      'redis://cache/1/2', 'redis://cache#frag', 'redis://bad host',
      'rediss://user:bad%ZZ@cache',
    ]) {
      expect(envSchema.safeParse({ ...production, REDIS_URL }).success).toBe(false);
    }
  });

  it('does not echo credentials in validation errors', () => {
    const result = envSchema.safeParse({
      ...production, REDIS_URL: 'https://user:test-only-password@invalid.example',
    });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).not.toContain('test-only-password');
  });

  it('accepts explicit nonnegative proxy hop counts', () => {
    for (const TRUST_PROXY of [0, '0', '1', '2']) {
      expect(validateEnv({ ...production, TRUST_PROXY }).TRUST_PROXY).toBe(Number(TRUST_PROXY));
    }
  });

  it('rejects empty, nondecimal and fractional proxy settings', () => {
    for (const TRUST_PROXY of ['', ' ', '-1', '1.5', '0x10', '1e2', 'true', false, null]) {
      expect(envSchema.safeParse({ ...production, TRUST_PROXY }).success).toBe(false);
    }
  });
});
