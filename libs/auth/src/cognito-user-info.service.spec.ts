import type { ConfigService } from '@nestjs/config';
import { CognitoUserInfoService } from './cognito-user-info.service';

function configWithDomain(
  domain: string,
): ConfigService {
  return {
    get: jest.fn((key: string) =>
      key === 'COGNITO_USER_POOL_DOMAIN'
        ? domain
        : undefined,
    ),
  } as unknown as ConfigService;
}

describe('CognitoUserInfoService', () => {
  let fetchSpy: jest.SpiedFunction<
    typeof globalThis.fetch
  >;

  beforeEach(() => {
    fetchSpy = jest.spyOn(
      globalThis,
      'fetch',
    );
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('loads user info and normalizes string email_verified=true', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          sub: 'cognito-sub-123',
          email: 'reader@example.com',
          email_verified: 'true',
        }),
        {
          status: 200,
          headers: {
            'Content-Type':
              'application/json',
          },
        },
      ),
    );

    const service =
      new CognitoUserInfoService(
        configWithDomain(
          'https://auth.example.com/',
        ),
      );

    const result =
      await service.getUserInfo(
        'test-access-token',
      );

    expect(result).toEqual({
      sub: 'cognito-sub-123',
      email: 'reader@example.com',
      emailVerified: true,
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://auth.example.com/oauth2/userInfo',
      expect.objectContaining({
        method: 'GET',
        headers: {
          Authorization:
            'Bearer test-access-token',
          Accept: 'application/json',
        },
      }),
    );
  });

  it('normalizes boolean email verification values', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          sub: 'cognito-sub-123',
          email: 'reader@example.com',
          email_verified: false,
        }),
        {
          status: 200,
          headers: {
            'Content-Type':
              'application/json',
          },
        },
      ),
    );

    const service =
      new CognitoUserInfoService(
        configWithDomain(
          'https://auth.example.com',
        ),
      );

    await expect(
      service.getUserInfo(
        'test-access-token',
      ),
    ).resolves.toEqual({
      sub: 'cognito-sub-123',
      email: 'reader@example.com',
      emailVerified: false,
    });
  });

  it('fails when the user info endpoint is not configured', async () => {
    const service =
      new CognitoUserInfoService(
        configWithDomain(''),
      );

    await expect(
      service.getUserInfo(
        'test-access-token',
      ),
    ).rejects.toThrow(
      'Cognito user info endpoint is not configured.',
    );

    expect(
      fetchSpy,
    ).not.toHaveBeenCalled();
  });

  it('fails when Cognito returns a non-success response', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        'Unauthorized',
        {
          status: 401,
        },
      ),
    );

    const service =
      new CognitoUserInfoService(
        configWithDomain(
          'https://auth.example.com',
        ),
      );

    await expect(
      service.getUserInfo(
        'test-access-token',
      ),
    ).rejects.toThrow(
      'Cognito user info request failed with status 401.',
    );
  });

  it('fails when the user info response has no subject', async () => {
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          email: 'reader@example.com',
          email_verified: 'true',
        }),
        {
          status: 200,
          headers: {
            'Content-Type':
              'application/json',
          },
        },
      ),
    );

    const service =
      new CognitoUserInfoService(
        configWithDomain(
          'https://auth.example.com',
        ),
      );

    await expect(
      service.getUserInfo(
        'test-access-token',
      ),
    ).rejects.toThrow(
      'Cognito user info response has no subject.',
    );
  });

  it('propagates network failures', async () => {
    fetchSpy.mockRejectedValue(
      new Error('network unavailable'),
    );

    const service =
      new CognitoUserInfoService(
        configWithDomain(
          'https://auth.example.com',
        ),
      );

    await expect(
      service.getUserInfo(
        'test-access-token',
      ),
    ).rejects.toThrow(
      'network unavailable',
    );
  });
});
