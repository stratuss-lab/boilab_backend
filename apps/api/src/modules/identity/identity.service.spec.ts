import { IdempotencyService } from '@app/idempotency/idempotency.service';
import type {
  PoolClient,
  QueryResult,
  QueryResultRow,
} from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { CognitoUserInfoService } from '@app/auth/cognito-user-info.service';
import type { UserContextService } from '@app/auth/user-context.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import type { DatabaseService } from '@app/database/database.service';
import { IdentityService } from './identity.service';

interface UserRow extends QueryResultRow {
  id: string;
  display_name: string | null;
  email: string | null;
  avatar_url: string | null;
  status:
    | 'ACTIVE'
    | 'SUSPENDED'
    | 'DISABLED'
    | 'DELETED';
  onboarding_completed_at: Date | null;
  preferences_configured_at: Date | null;
}

type QueryFunction = (
  text: string,
  values?: unknown[],
) => Promise<QueryResult<QueryResultRow>>;

type QueryMock =
  jest.MockedFunction<QueryFunction>;

function result<T extends QueryResultRow>(
  rows: T[] = [],
): QueryResult<T> {
  return {
    command: 'SELECT',
    rowCount: rows.length,
    oid: 0,
    fields: [],
    rows,
  };
}

function authUser(
  claims: Record<string, unknown> = {},
): AuthUser {
  return {
    sub: 'cognito-sub-123',
    groups: [],
    tokenUse: 'access',
    claims: {
      iss: 'https://cognito.example/pool',
      ...claims,
    },
  };
}

function activeUser(
  overrides: Partial<UserRow> = {},
): UserRow {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    display_name: 'Reader Name',
    email: null,
    avatar_url: null,
    status: 'ACTIVE',
    onboarding_completed_at: null,
    preferences_configured_at: null,
    ...overrides,
  };
}

function getMeWithToken(
  service: IdentityService,
  auth: AuthUser,
) {
  return service.getMe(
    auth,
    'test-access-token',
  );
}

describe('IdentityService', () => {
  let client: PoolClient;
  let query: QueryMock;
  let withTransaction: jest.Mock;
  let database: DatabaseService;
  let getUserInfo: jest.Mock;
  let cognitoUserInfo: CognitoUserInfoService;
  let service: IdentityService;

  beforeEach(() => {
    query = jest.fn<
      ReturnType<QueryFunction>,
      Parameters<QueryFunction>
    >();

    client = {
      query,
    } as unknown as PoolClient;

    withTransaction = jest.fn(
      async (
        operation:
          (transactionClient: PoolClient) =>
            Promise<unknown>,
      ) => operation(client),
    );

    database = {
      withTransaction,
    } as unknown as DatabaseService;

    getUserInfo = jest.fn().mockResolvedValue({
      sub: 'cognito-sub-123',
      email: null,
      emailVerified: null,
    });

    cognitoUserInfo = {
      getUserInfo,
    } as unknown as CognitoUserInfoService;

    const userContext = {
      resolve: jest.fn().mockResolvedValue({ userId: 'user-1' }),
    } as unknown as UserContextService;

    service = new IdentityService(
      database,
      cognitoUserInfo,
      userContext,
      new IdempotencyService(),
    );
  });

  it('returns an existing active user and derives onboarding flags', async () => {
    const user = activeUser({
      onboarding_completed_at:
        new Date('2026-09-01T10:00:00Z'),
      preferences_configured_at: null,
    });

    query
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(result([user]))
      .mockResolvedValueOnce(result());

    const response =
      await getMeWithToken(service,
        authUser(),
      );

    expect(response).toEqual({
      id: user.id,
      displayName: 'Reader Name',
      email: null,
      avatarUrl: null,
      status: 'ACTIVE',
      isNewUser: false,
      preferencesConfigured: false,
    });

    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('creates an internal user and identity mapping on first login', async () => {
    const createdUser = activeUser({
      display_name: null,
      email: 'Reader@Example.com',
    });

    query
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([createdUser]),
      )
      .mockResolvedValueOnce(result());

    const response =
      await getMeWithToken(service,
        authUser({
          email: 'Reader@Example.com',
          email_verified: true,
        }),
      );

    expect(response).toEqual({
      id: createdUser.id,
      displayName: null,
      email: 'Reader@Example.com',
      avatarUrl: null,
      status: 'ACTIVE',
      isNewUser: true,
      preferencesConfigured: false,
    });

    const userInsert =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'INSERT INTO app_database.users',
          ),
      );

    expect(userInsert).toBeDefined();
    expect(userInsert?.[1]).toEqual([
      'Reader@Example.com',
      'reader@example.com',
      true,
    ]);

    const identityInsert =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'INSERT INTO app_database.user_auth_identities',
          ),
      );

    expect(identityInsert).toBeDefined();
    expect(identityInsert?.[1]).toEqual([
      createdUser.id,
      'https://cognito.example/pool',
      'cognito-sub-123',
      'Reader@Example.com',
      true,
    ]);
  });

  it('does not create a normalized email from an unverified email claim', async () => {
    const createdUser = activeUser({
      display_name: null,
      email: 'reader@example.com',
    });

    query
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([createdUser]),
      )
      .mockResolvedValueOnce(result());

    await getMeWithToken(service,
      authUser({
        email: 'reader@example.com',
        email_verified: false,
      }),
    );

    const userInsert =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'INSERT INTO app_database.users',
          ),
      );

    expect(userInsert?.[1]).toEqual([
      'reader@example.com',
      null,
      false,
    ]);
  });

  it('synchronizes verified email claims for an existing active user', async () => {
    const existingUser = activeUser({
      email: 'old@example.com',
    });

    const updatedUser = activeUser({
      email: 'New@Example.com',
    });

    query
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([existingUser]),
      )
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([updatedUser]),
      );

    const response =
      await getMeWithToken(service,
        authUser({
          email: 'New@Example.com',
          email_verified: true,
        }),
      );

    expect(response.email).toBe(
      'New@Example.com',
    );

    const userUpdate =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'UPDATE app_database.users',
          ),
      );

    expect(userUpdate?.[1]).toEqual([
      existingUser.id,
      'New@Example.com',
      'new@example.com',
    ]);
  });

  it('does not overwrite an existing verified profile email with an unverified claim', async () => {
    const existingUser = activeUser({
      email: 'verified@example.com',
    });

    query
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([existingUser]),
      )
      .mockResolvedValueOnce(result());

    const response =
      await getMeWithToken(service,
        authUser({
          email: 'unverified@example.com',
          email_verified: false,
        }),
      );

    expect(response.email).toBe(
      'verified@example.com',
    );

    const userUpdate =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'UPDATE app_database.users',
          ),
      );

    expect(userUpdate).toBeUndefined();

    const identityUpdate =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'UPDATE app_database.user_auth_identities',
          ),
      );

    expect(identityUpdate?.[1]).toEqual([
      'https://cognito.example/pool',
      'cognito-sub-123',
      'unverified@example.com',
      false,
    ]);
  });
  it('keeps the verified profile email unchanged when a new identity email has no verification claim', async () => {
    const existingUser = activeUser({
      email: 'verified@example.com',
    });

    query
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([existingUser]),
      )
      .mockResolvedValueOnce(result());

    const response =
      await getMeWithToken(service,
        authUser({
          email: 'new@example.com',
        }),
      );

    expect(response.email).toBe(
      'verified@example.com',
    );

    const identityUpdate =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'UPDATE app_database.user_auth_identities',
          ),
      );

    expect(identityUpdate?.[1]).toEqual([
      'https://cognito.example/pool',
      'cognito-sub-123',
      'new@example.com',
      null,
    ]);

    const userUpdate =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'UPDATE app_database.users',
          ),
      );

    expect(userUpdate).toBeUndefined();
  });
  it('does not replace a verified token email with an unverified user info email', async () => {
    const existingUser = activeUser({
      email: 'old@example.com',
    });

    const updatedUser = activeUser({
      email: 'Verified.Token@Example.com',
    });

    getUserInfo.mockResolvedValueOnce({
      sub: 'cognito-sub-123',
      email: 'userinfo@example.com',
      emailVerified: false,
    });

    query
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([existingUser]),
      )
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([updatedUser]),
      );

    const response =
      await getMeWithToken(
        service,
        authUser({
          email: 'Verified.Token@Example.com',
          email_verified: true,
        }),
      );

    expect(response.email).toBe(
      'Verified.Token@Example.com',
    );

    const identityUpdate =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'UPDATE app_database.user_auth_identities',
          ),
      );

    expect(identityUpdate?.[1]).toEqual([
      'https://cognito.example/pool',
      'cognito-sub-123',
      'Verified.Token@Example.com',
      true,
    ]);

    const userUpdate =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'UPDATE app_database.users',
          ),
      );

    expect(userUpdate?.[1]).toEqual([
      existingUser.id,
      'Verified.Token@Example.com',
      'verified.token@example.com',
    ]);
  });
  it('synchronizes a verified email resolved from Cognito user info', async () => {
    const existingUser = activeUser({
      email: null,
    });

    const updatedUser = activeUser({
      email: 'Google.User@Example.com',
    });

    getUserInfo.mockResolvedValueOnce({
      sub: 'cognito-sub-123',
      email: 'Google.User@Example.com',
      emailVerified: true,
    });

    query
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([existingUser]),
      )
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([updatedUser]),
      );

    const response =
      await getMeWithToken(
        service,
        authUser(),
      );

    expect(getUserInfo).toHaveBeenCalledWith(
      'test-access-token',
    );

    expect(response.email).toBe(
      'Google.User@Example.com',
    );

    const identityUpdate =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'UPDATE app_database.user_auth_identities',
          ),
      );

    expect(identityUpdate?.[1]).toEqual([
      'https://cognito.example/pool',
      'cognito-sub-123',
      'Google.User@Example.com',
      true,
    ]);

    const userUpdate =
      query.mock.calls.find(
        ([sql]) =>
          String(sql).includes(
            'UPDATE app_database.users',
          ),
      );

    expect(userUpdate?.[1]).toEqual([
      existingUser.id,
      'Google.User@Example.com',
      'google.user@example.com',
    ]);
  });

  it('rejects Cognito user info when its subject does not match the verified token', async () => {
    getUserInfo.mockResolvedValueOnce({
      sub: 'different-cognito-subject',
      email: 'reader@example.com',
      emailVerified: true,
    });

    await expect(
      getMeWithToken(
        service,
        authUser(),
      ),
    ).rejects.toMatchObject({
      code: ErrorCodes.ProfileSyncFailed,
    });

    expect(getUserInfo).toHaveBeenCalledWith(
      'test-access-token',
    );

    expect(
      withTransaction,
    ).not.toHaveBeenCalled();
  });
  it('rejects a non-active account with ACCOUNT_DISABLED', async () => {
    const disabledUser = activeUser({
      status: 'DISABLED',
    });

    query
      .mockResolvedValueOnce(result())
      .mockResolvedValueOnce(
        result([disabledUser]),
      );

    await expect(
      getMeWithToken(service,
        authUser(),
      ),
    ).rejects.toMatchObject({
      code: ErrorCodes.AccountDisabled,
    });

    expect(query).toHaveBeenCalledTimes(2);
  });

  it('returns PROFILE_SYNC_FAILED when profile persistence fails', async () => {
    withTransaction.mockRejectedValueOnce(
      new Error('database failure'),
    );

    await expect(
      getMeWithToken(service,
        authUser(),
      ),
    ).rejects.toMatchObject({
      code: ErrorCodes.ProfileSyncFailed,
    });
  });

  it('returns PROFILE_SYNC_FAILED when the verified token has no issuer claim', async () => {
    const auth = authUser();

    delete auth.claims['iss'];

    let caught: unknown;

    try {
      await getMeWithToken(service, auth);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(
      ApiException,
    );

    expect(caught).toMatchObject({
      code: ErrorCodes.ProfileSyncFailed,
    });

    expect(withTransaction).not.toHaveBeenCalled();
  });
});