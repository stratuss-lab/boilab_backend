import { ServiceUnavailableException } from '@nestjs/common';
import type { QueryResult } from 'pg';
import type { DatabaseService } from '@app/database/database.service';
import { BootstrapService } from './bootstrap.service';

function queryResult<T extends Record<string, unknown>>(
  rows: T[],
): QueryResult<T> {
  return {
    command: 'SELECT',
    rowCount: rows.length,
    oid: 0,
    fields: [],
    rows,
  };
}

describe('BootstrapService', () => {
  let query: jest.Mock;
  let service: BootstrapService;

  beforeEach(() => {
    query = jest.fn();

    const database = {
      query,
    } as unknown as DatabaseService;

    service = new BootstrapService(database);
  });

  it('uses ALL and * when platform and locale are omitted', async () => {
    query
      .mockResolvedValueOnce(
        queryResult([
          {
            platform_scope: 'ALL',
            locale: '*',
            minimum_supported_version: null,
            maintenance_mode: false,
            guest_policy: {},
            legal_urls: {},
          },
        ]),
      )
      .mockResolvedValueOnce(queryResult([]));

    await service.getAppConfig({});

    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      ['ALL', '*'],
    );
  });

  it('uses the requested platform and locale for config resolution', async () => {
    query
      .mockResolvedValueOnce(
        queryResult([
          {
            platform_scope: 'ANDROID',
            locale: 'bn-BD',
            minimum_supported_version: '1.0.0',
            maintenance_mode: true,
            guest_policy: {
              previewEnabled: true,
            },
            legal_urls: {
              terms: '/legal/terms',
            },
          },
        ]),
      )
      .mockResolvedValueOnce(queryResult([]));

    const result = await service.getAppConfig({
      platform: 'ANDROID',
      locale: 'bn-BD',
      appVersion: '1.2.0',
    });

    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.any(String),
      ['ANDROID', 'bn-BD'],
    );

    expect(result).toEqual({
      minimumSupportedVersion: '1.0.0',
      maintenanceMode: true,
      featureFlags: {},
      legalUrls: {
        terms: '/legal/terms',
      },
      guestPolicy: {
        previewEnabled: true,
      },
    });
  });

  it('throws when no application configuration can be resolved', async () => {
    query
      .mockResolvedValueOnce(queryResult([]))
      .mockResolvedValueOnce(queryResult([]));

    await expect(
      service.getAppConfig({
        platform: 'WEB',
        locale: 'en-US',
      }),
    ).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('returns false for a disabled feature flag', async () => {
    query
      .mockResolvedValueOnce(
        queryResult([
          {
            platform_scope: 'ALL',
            locale: '*',
            minimum_supported_version: null,
            maintenance_mode: false,
            guest_policy: {},
            legal_urls: {},
          },
        ]),
      )
      .mockResolvedValueOnce(
        queryResult([
          {
            key: 'disabledFeature',
            enabled: false,
            rollout_percentage: null,
            targeting: {},
          },
        ]),
      );

    const result = await service.getAppConfig({});

    expect(result.featureFlags).toEqual({
      disabledFeature: false,
    });
  });

  it('returns true for an enabled global feature flag', async () => {
    query
      .mockResolvedValueOnce(
        queryResult([
          {
            platform_scope: 'ALL',
            locale: '*',
            minimum_supported_version: null,
            maintenance_mode: false,
            guest_policy: {},
            legal_urls: {},
          },
        ]),
      )
      .mockResolvedValueOnce(
        queryResult([
          {
            key: 'globalFeature',
            enabled: true,
            rollout_percentage: null,
            targeting: {},
          },
        ]),
      );

    const result = await service.getAppConfig({});

    expect(result.featureFlags).toEqual({
      globalFeature: true,
    });
  });

  it('fails closed for a percentage-rollout feature flag', async () => {
    query
      .mockResolvedValueOnce(
        queryResult([
          {
            platform_scope: 'ALL',
            locale: '*',
            minimum_supported_version: null,
            maintenance_mode: false,
            guest_policy: {},
            legal_urls: {},
          },
        ]),
      )
      .mockResolvedValueOnce(
        queryResult([
          {
            key: 'rolloutFeature',
            enabled: true,
            rollout_percentage: '25.00',
            targeting: {},
          },
        ]),
      );

    const result = await service.getAppConfig({});

    expect(result.featureFlags).toEqual({
      rolloutFeature: false,
    });
  });

  it('fails closed for a targeted feature flag', async () => {
    query
      .mockResolvedValueOnce(
        queryResult([
          {
            platform_scope: 'ALL',
            locale: '*',
            minimum_supported_version: null,
            maintenance_mode: false,
            guest_policy: {},
            legal_urls: {},
          },
        ]),
      )
      .mockResolvedValueOnce(
        queryResult([
          {
            key: 'androidFeature',
            enabled: true,
            rollout_percentage: null,
            targeting: {
              platform: 'ANDROID',
            },
          },
        ]),
      );

    const result = await service.getAppConfig({
      platform: 'ANDROID',
    });

    expect(result.featureFlags).toEqual({
      androidFeature: false,
    });
  });

  it('fails closed when feature flag targeting is malformed', async () => {
    query
      .mockResolvedValueOnce(
        queryResult([
          {
            platform_scope: 'ALL',
            locale: '*',
            minimum_supported_version: null,
            maintenance_mode: false,
            guest_policy: {},
            legal_urls: {},
          },
        ]),
      )
      .mockResolvedValueOnce(
        queryResult([
          {
            key: 'malformedTargetingFeature',
            enabled: true,
            rollout_percentage: null,
            targeting: 'ANDROID',
          },
        ]),
      );

    const result = await service.getAppConfig({
      platform: 'ANDROID',
    });

    expect(result.featureFlags).toEqual({
      malformedTargetingFeature: false,
    });
  });

  it('throws when stored application config JSON is malformed', async () => {
    query
      .mockResolvedValueOnce(
        queryResult([
          {
            platform_scope: 'ALL',
            locale: '*',
            minimum_supported_version: null,
            maintenance_mode: false,
            guest_policy: [],
            legal_urls: {},
          },
        ]),
      )
      .mockResolvedValueOnce(queryResult([]));

    await expect(
      service.getAppConfig({}),
    ).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});