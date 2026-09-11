import { z } from 'zod';

const booleanFromString = z.preprocess(
  (value) =>
    typeof value === 'string'
      ? value.toLowerCase() === 'true'
      : value,
  z.boolean(),
);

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
    .coerce
    .number()
    .int()
    .min(0)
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

  // Deferred infrastructure
  REDIS_URL: z
    .string()
    .optional()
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
