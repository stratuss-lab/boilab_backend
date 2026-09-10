import {
  HttpStatus,
  type INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import {
  APP_FILTER,
  APP_GUARD,
  APP_INTERCEPTOR,
} from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { CognitoTokenVerifierService } from '@app/auth/cognito-token-verifier.service';
import { JwtAuthGuard } from '@app/auth/jwt-auth.guard';
import { CachePolicyInterceptor } from '@app/cache/cache-policy.interceptor';
import { GlobalExceptionFilter } from '@app/common/filters/global-exception.filter';
import { ApiException } from '@app/common/exceptions/api.exception';
import { ResponseEnvelopeInterceptor } from '@app/common/interceptors/response-envelope.interceptor';
import { RequestIdMiddleware } from '@app/common/middleware/request-id.middleware';
import { IdentityController } from './identity.controller';
import { IdentityService } from './identity.service';

describe('IdentityController HTTP', () => {
  let app: INestApplication;
  let httpServer: Server;
  let verify: jest.Mock;
  let getMe: jest.Mock;

  const auth: AuthUser = {
    sub: 'cognito-sub-123',
    groups: [],
    tokenUse: 'access',
    claims: {
      iss: 'https://cognito.example/pool',
    },
  };

  const profile = {
    id: '11111111-1111-4111-8111-111111111111',
    displayName: 'Reader Name',
    email: 'reader@example.com',
    avatarUrl: null,
    status: 'ACTIVE' as const,
    isNewUser: false,
    preferencesConfigured: true,
  };

  beforeEach(async () => {
    verify = jest.fn().mockResolvedValue(
      auth,
    );

    getMe = jest.fn().mockResolvedValue(
      profile,
    );

    const moduleRef =
      await Test.createTestingModule({
        controllers: [
          IdentityController,
        ],
        providers: [
          {
            provide: IdentityService,
            useValue: {
              getMe,
            },
          },
          {
            provide:
              CognitoTokenVerifierService,
            useValue: {
              verify,
            },
          },
          {
            provide: APP_GUARD,
            useClass: JwtAuthGuard,
          },
          {
            provide: APP_FILTER,
            useClass:
              GlobalExceptionFilter,
          },
          {
            provide: APP_INTERCEPTOR,
            useClass:
              CachePolicyInterceptor,
          },
          {
            provide: APP_INTERCEPTOR,
            useClass:
              ResponseEnvelopeInterceptor,
          },
        ],
      }).compile();

    app =
      moduleRef.createNestApplication();

    const requestIdMiddleware =
      new RequestIdMiddleware();

    app.use(
      requestIdMiddleware.use.bind(
        requestIdMiddleware,
      ),
    );

    app.setGlobalPrefix('api/v1');

    await app.init();

    httpServer =
      app.getHttpServer() as Server;
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns the authenticated profile with envelope, request ID, and no-store caching', async () => {
    const response =
      await request(
        httpServer,
      )
        .get('/api/v1/me')
        .set(
          'Authorization',
          'Bearer valid-token',
        )
        .set(
          'X-Request-Id',
          'request-test-123',
        )
        .expect(HttpStatus.OK);

    expect(
      response.headers['x-request-id'],
    ).toBe('request-test-123');

    expect(
      response.headers['cache-control'],
    ).toBe('no-store');

    expect(response.body).toEqual({
      data: profile,
      meta: {
        requestId:
          'request-test-123',
      },
    });

    expect(verify).toHaveBeenCalledWith(
      'valid-token',
    );

    expect(getMe).toHaveBeenCalledWith(
      auth,
      'valid-token',
    );
  });

  it('returns INVALID_TOKEN when the bearer token is missing', async () => {
    const response =
      await request(
        httpServer,
      )
        .get('/api/v1/me')
        .set(
          'X-Request-Id',
          'request-missing-token',
        )
        .expect(
          HttpStatus.UNAUTHORIZED,
        );

    expect(verify).not.toHaveBeenCalled();
    expect(getMe).not.toHaveBeenCalled();

    expect(
      response.headers['cache-control'],
    ).toBe('no-store');

    expect(response.body).toEqual({
      error: {
        code: ErrorCodes.InvalidToken,
        message:
          'Authentication required.',
        details: [],
        requestId:
          'request-missing-token',
      },
    });
  });

  it('returns INVALID_TOKEN for a malformed authorization header', async () => {
    const response =
      await request(
        httpServer,
      )
        .get('/api/v1/me')
        .set(
          'Authorization',
          'Token not-a-bearer-token',
        )
        .set(
          'X-Request-Id',
          'request-bad-header',
        )
        .expect(
          HttpStatus.UNAUTHORIZED,
        );

    expect(verify).not.toHaveBeenCalled();
    expect(getMe).not.toHaveBeenCalled();

    expect(response.body).toEqual({
      error: {
        code: ErrorCodes.InvalidToken,
        message:
          'Invalid authorization header.',
        details: [],
        requestId:
          'request-bad-header',
      },
    });

    expect(
      response.headers['cache-control'],
    ).toBe('no-store');
  });

  it('replaces an overlong incoming request ID', async () => {
    const response =
      await request(
        httpServer,
      )
        .get('/api/v1/me')
        .set(
          'Authorization',
          'Bearer valid-token',
        )
        .set(
          'X-Request-Id',
          'x'.repeat(129),
        )
        .expect(HttpStatus.OK);

    const requestId =
      response.headers['x-request-id'];

    expect(requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    expect(response.body).toEqual({
      data: profile,
      meta: {
        requestId,
      },
    });
  });
  it('returns INVALID_TOKEN when token verification fails', async () => {
    verify.mockRejectedValueOnce(
      new UnauthorizedException(
        'Invalid or expired authentication token.',
      ),
    );

    const response =
      await request(
        httpServer,
      )
        .get('/api/v1/me')
        .set(
          'Authorization',
          'Bearer invalid-token',
        )
        .set(
          'X-Request-Id',
          'request-invalid-token',
        )
        .expect(
          HttpStatus.UNAUTHORIZED,
        );

    expect(getMe).not.toHaveBeenCalled();

    expect(response.body).toEqual({
      error: {
        code: ErrorCodes.InvalidToken,
        message:
          'Invalid or expired authentication token.',
        details: [],
        requestId:
          'request-invalid-token',
      },
    });

    expect(
      response.headers['cache-control'],
    ).toBe('no-store');
  });

  it('returns ACCOUNT_DISABLED for a non-active account', async () => {
    getMe.mockRejectedValueOnce(
      new ApiException(
        ErrorCodes.AccountDisabled,
        'Account is not active.',
        HttpStatus.FORBIDDEN,
      ),
    );

    const response =
      await request(
        httpServer,
      )
        .get('/api/v1/me')
        .set(
          'Authorization',
          'Bearer valid-token',
        )
        .set(
          'X-Request-Id',
          'request-disabled',
        )
        .expect(
          HttpStatus.FORBIDDEN,
        );

    expect(response.body).toEqual({
      error: {
        code:
          ErrorCodes.AccountDisabled,
        message:
          'Account is not active.',
        details: [],
        requestId:
          'request-disabled',
      },
    });

    expect(
      response.headers['cache-control'],
    ).toBe('no-store');
  });

  it('returns PROFILE_SYNC_FAILED when profile synchronization fails', async () => {
    getMe.mockRejectedValueOnce(
      new ApiException(
        ErrorCodes.ProfileSyncFailed,
        'Unable to synchronize user profile.',
        HttpStatus.INTERNAL_SERVER_ERROR,
      ),
    );

    const response =
      await request(
        httpServer,
      )
        .get('/api/v1/me')
        .set(
          'Authorization',
          'Bearer valid-token',
        )
        .set(
          'X-Request-Id',
          'request-sync-failed',
        )
        .expect(
          HttpStatus.INTERNAL_SERVER_ERROR,
        );

    expect(response.body).toEqual({
      error: {
        code:
          ErrorCodes.ProfileSyncFailed,
        message:
          'Unable to synchronize user profile.',
        details: [],
        requestId:
          'request-sync-failed',
      },
    });

    expect(
      response.headers['cache-control'],
    ).toBe('no-store');
  });
});