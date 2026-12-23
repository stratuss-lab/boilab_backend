import { z } from 'zod';

const booleanFromString = z.preprocess(
  (value) =>
    typeof value === 'string'
      ? value.toLowerCase() === 'true'
      : value,
  z.boolean(),
);

function validRedisUrl(value: string): boolean {
  // Existing local environments use an empty string to disable Redis.
  if (value === '') return true;
  if (!/^rediss?:\/\//.test(value) || /[\s\\#]/.test(value)) return false;

  try {
    const url = new URL(value);
    if (!url.hostname || url.port === '0') return false;
    if (!/^(?:\/[0-9]*)?$/.test(url.pathname)) return false;
    // Reject malformed percent escapes without logging the credentials.
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return true;
  } catch {
    return false;
  }
}

function parseProxyHops(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return /^[0-9]+$/.test(value) ? Number(value) : value;
}

export const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),

  APP_NAME: z
    .string()
    .default('ebook-platform-api'),

  PORT: z
    .coerce
    .number()
    .int()
    .positive()
    .default(3000),

  API_PREFIX: z
    .string()
    .default('api/v1'),

  JSON_BODY_LIMIT: z
    .string()
    .default('256kb'),

  CORS_ORIGINS: z
    .string()
    .default(''),

  TRUST_PROXY: z
    .preprocess(parseProxyHops, z.number().int().min(0))
    .default(1),

  SWAGGER_ENABLED: booleanFromString
    .default(true),

  SWAGGER_PATH: z
    .string()
    .default('docs'),

  // Database
  DATABASE_SSL_MODE: z
    .enum([
      'disable',
      'require',
      'verify-full',
    ])
    .default('disable'),

  // Required for verify-full.
  // Production should use the trusted AWS RDS CA bundle.
  DATABASE_SSL_CA_PATH: z
    .string()
    .min(1)
    .optional(),

  DATABASE_URL: z
    .string()
    .min(1),

  // Operational partition policy.
  //
  // 6 means current UTC month + next 6 months
  // = 7 physical monthly partitions per parent.
  PARTITION_MAINTENANCE_MONTHS_AHEAD: z
    .coerce
    .number()
    .int()
    .min(1)
    .max(24)
    .default(6),

  // Operational safety threshold, not a schema invariant.
  PARTITION_MIN_HORIZON_MONTHS: z
    .coerce
    .number()
    .int()
    .min(1)
    .max(24)
    .default(3),

  AWS_REGION: z
    .string()
    .min(1),

  REDIS_REQUIRED: z
    .union([z.boolean(), z.enum(['true', 'false']).transform((value) => value === 'true')])
    .default(false),

  REDIS_URL: z
    .string()
    .refine(validRedisUrl, {
      message: 'Expected a redis:// or rediss:// URL with a host and optional database index.',
    })
    .default(''),

  REDIS_KEY_PREFIX: z
    .string()
    .default('ebook:'),

  S3_PRIVATE_BUCKET: z
    .string()
    .optional()
    .default(''),

  CLOUDFRONT_DOMAIN: z
    .string()
    .optional()
    .default(''),

  // CloudFront signed-URL key material. When all three CloudFront values
  // are present, protected content is delivered via CloudFront signed URLs;
  // otherwise the service falls back to short-lived S3 presigned GET URLs.
  // The private key is PEM; literal "\n" escape sequences are normalized.
  CLOUDFRONT_KEY_PAIR_ID: z
    .string()
    .optional()
    .default(''),

  CLOUDFRONT_PRIVATE_KEY: z
    .string()
    .optional()
    .default(''),

  PRESIGNED_UPLOAD_TTL_SECONDS: z
    .coerce
    .number()
    .int()
    .positive()
    .max(3600)
    .default(900),

  SIGNED_CONTENT_TTL_SECONDS: z
    .coerce
    .number()
    .int()
    .positive()
    .max(3600)
    .default(300),

  JOB_QUEUE_URL: z
    .string()
    .optional()
    .default(''),

  PUBLISHING_SCHEDULE_GROUP: z
    .string()
    .optional()
    .default(''),

  // Worker asset validation (ClamAV malware scan + EPUBCheck).
  // Scanners are gated: when their host/jar is unset the worker fails closed
  // rather than certifying an unscanned asset as clean.
  CLAMAV_HOST: z
    .string()
    .optional()
    .default(''),

  CLAMAV_PORT: z
    .coerce
    .number()
    .int()
    .positive()
    .max(65535)
    .default(3310),

  CLAMAV_TIMEOUT_MS: z
    .coerce
    .number()
    .int()
    .positive()
    .max(600000)
    .default(30000),

  EPUBCHECK_JAR_PATH: z
    .string()
    .optional()
    .default(''),

  EPUBCHECK_JAVA_BIN: z
    .string()
    .default('java'),

  EPUBCHECK_TIMEOUT_MS: z
    .coerce
    .number()
    .int()
    .positive()
    .max(600000)
    .default(120000),

  COGNITO_REGION: z
    .string()
    .optional()
    .default(''),

  COGNITO_USER_POOL_ID: z
    .string()
    .optional()
    .default(''),

  COGNITO_CLIENT_ID: z
    .string()
    .optional()
    .default(''),

  COGNITO_USER_POOL_DOMAIN: z
    .string()
    .optional()
    .default(''),

  FCM_PROJECT_ID: z
    .string()
    .optional()
    .default(''),

  LOG_LEVEL: z
    .string()
    .default('info'),
}).superRefine((env, ctx) => {
  if (env.REDIS_REQUIRED && !env.REDIS_URL) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['REDIS_URL'],
      message: 'REDIS_URL is required when REDIS_REQUIRED is true.',
    });
  }

  if (
    env.PARTITION_MIN_HORIZON_MONTHS >=
    env.PARTITION_MAINTENANCE_MONTHS_AHEAD
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['PARTITION_MIN_HORIZON_MONTHS'],
      message:
        'PARTITION_MIN_HORIZON_MONTHS must be lower than PARTITION_MAINTENANCE_MONTHS_AHEAD.',
    });
  }

  if (
    env.DATABASE_SSL_MODE === 'verify-full' &&
    !env.DATABASE_SSL_CA_PATH
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['DATABASE_SSL_CA_PATH'],
      message:
        'DATABASE_SSL_CA_PATH is required when DATABASE_SSL_MODE=verify-full.',
    });
  }

  if (
    env.NODE_ENV === 'production' &&
    env.DATABASE_SSL_MODE !== 'verify-full'
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['DATABASE_SSL_MODE'],
      message:
        'Production requires DATABASE_SSL_MODE=verify-full.',
    });
  }
});

export type AppEnv = z.infer<typeof envSchema>;

export function validateEnv(
  config: Record<string, unknown>,
) {
  return envSchema.parse(config);
}
