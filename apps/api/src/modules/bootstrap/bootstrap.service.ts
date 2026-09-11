import {
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  type QueryResultRow,
} from 'pg';
import { DatabaseService } from '@app/database/database.service';
import { GetAppConfigQueryDto } from './dto/get-app-config-query.dto';

interface AppConfigRow extends QueryResultRow {
  platform_scope: string;
  locale: string;
  minimum_supported_version: string | null;
  maintenance_mode: boolean;
  guest_policy: unknown;
  legal_urls: unknown;
}

interface FeatureFlagRow extends QueryResultRow {
  key: string;
  enabled: boolean;
  rollout_percentage: string | null;
  targeting: unknown;
}

export interface AppConfigResult {
  minimumSupportedVersion: string | null;
  maintenanceMode: boolean;
  featureFlags: Record<string, boolean>;
  legalUrls: Record<string, unknown>;
  guestPolicy: Record<string, unknown>;
}

@Injectable()
export class BootstrapService {
  constructor(
    private readonly database: DatabaseService,
  ) {}

  async getAppConfig(
    query: GetAppConfigQueryDto,
  ): Promise<AppConfigResult> {
    const platform = query.platform ?? 'ALL';
    const locale = query.locale ?? '*';

    const [configResult, featureFlagResult] =
      await Promise.all([
        this.database.query<AppConfigRow>(
          `
            SELECT
              platform_scope,
              locale,
              minimum_supported_version,
              maintenance_mode,
              guest_policy,
              legal_urls
            FROM app_database.app_config
            WHERE platform_scope IN ($1, 'ALL')
              AND locale IN ($2, '*')
            ORDER BY
              CASE
                WHEN platform_scope = $1
                  AND locale = $2
                  THEN 1
                WHEN platform_scope = $1
                  AND locale = '*'
                  THEN 2
                WHEN platform_scope = 'ALL'
                  AND locale = $2
                  THEN 3
                WHEN platform_scope = 'ALL'
                  AND locale = '*'
                  THEN 4
                ELSE 5
              END
            LIMIT 1
          `,
          [platform, locale],
        ),
        this.database.query<FeatureFlagRow>(
          `
            SELECT
              key,
              enabled,
              rollout_percentage,
              targeting
            FROM app_database.feature_flags
            ORDER BY key
          `,
        ),
      ]);

    const config = configResult.rows[0];

    if (!config) {
      throw new ServiceUnavailableException(
        'Application configuration unavailable.',
      );
    }

    const featureFlags =
      featureFlagResult.rows.reduce<
        Record<string, boolean>
      >((flags, flag) => {
        flags[flag.key] =
          this.resolveFeatureFlag(flag);

        return flags;
      }, {});

    return {
      minimumSupportedVersion:
        config.minimum_supported_version,
      maintenanceMode:
        config.maintenance_mode,
      featureFlags,
      legalUrls: this.asConfigObject(
        config.legal_urls,
      ),
      guestPolicy: this.asConfigObject(
        config.guest_policy,
      ),
    };
  }

  private resolveFeatureFlag(
    flag: FeatureFlagRow,
  ): boolean {
    if (!flag.enabled) {
      return false;
    }

    if (flag.rollout_percentage !== null) {
      return false;
    }

    if (
      this.hasTargetingRules(flag.targeting)
    ) {
      return false;
    }

    return true;
  }

  private hasTargetingRules(
    targeting: unknown,
  ): boolean {
    if (
      targeting === null ||
      typeof targeting !== 'object' ||
      Array.isArray(targeting)
    ) {
      return true;
    }

    return Object.keys(targeting).length > 0;
  }

  private asConfigObject(
    value: unknown,
  ): Record<string, unknown> {
    if (
      value === null ||
      typeof value !== 'object' ||
      Array.isArray(value)
    ) {
      throw new ServiceUnavailableException(
        'Application configuration unavailable.',
      );
    }

    return value as Record<string, unknown>;
  }
}
