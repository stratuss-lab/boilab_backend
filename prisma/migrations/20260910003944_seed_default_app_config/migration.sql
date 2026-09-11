-- Seed the platform-wide fallback configuration used by GET /api/v1/app-config.
--
-- Resolution can fall back to:
--   platform_scope = 'ALL'
--   locale         = '*'
--
-- All other values intentionally use database defaults.
-- This migration is safe if the row was already provisioned manually.

INSERT INTO app_database.app_config (
    platform_scope,
    locale
)
VALUES (
    'ALL',
    '*'
)
ON CONFLICT (platform_scope, locale)
DO NOTHING;
