import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { CognitoUserInfoService } from '@app/auth/cognito-user-info.service';
import type { UserContextService } from '@app/auth/user-context.service';
import type { DatabaseService } from '@app/database/database.service';
import { IdentityService } from './identity.service';

type QueryResultLike = { rows: unknown[]; rowCount: number };

const AUTH = {
  sub: 's',
  groups: [],
  tokenUse: 'access',
  claims: { iss: 'i' },
} as AuthUser;

const PROFILE = {
  id: 'u1',
  display_name: 'New Name',
  email: 'r@example.com',
  avatar_url: null,
  status: 'ACTIVE',
  onboarding_completed_at: null,
  preferences_configured_at: null,
};

const ADR = {
  id: 'adr1',
  status: 'REQUESTED',
  requested_at: new Date('2026-01-01T00:00:00Z'),
  scheduled_for: new Date('2026-01-31T00:00:00Z'),
};

interface Options {
  revision?: number | null;
  insertReturns?: boolean;
  activeDeletion?: Record<string, unknown> | null;
}

function makeHarness(options: Options = {}) {
  const calls: string[] = [];
  const query = (sql: string): Promise<QueryResultLike> => {
    calls.push(sql);
    if (sql.includes('INSERT INTO app_database.idempotency_records')) {
      return Promise.resolve({ rows: [{ id: 'claim' }], rowCount: 1 });
    }
    if (sql.includes('UPDATE app_database.idempotency_records')) {
      return Promise.resolve({ rows: [], rowCount: 1 });
    }
    if (/SELECT revision FROM app_database\.users/.test(sql)) {
      const rev = options.revision === undefined ? 1 : options.revision;
      return Promise.resolve({ rows: rev === null ? [] : [{ revision: rev }], rowCount: rev === null ? 0 : 1 });
    }
    if (/SELECT id, display_name, email, avatar_url, status/.test(sql)) {
      return Promise.resolve({ rows: [PROFILE], rowCount: 1 });
    }
    if (/INSERT INTO app_database\.account_deletion_requests/.test(sql)) {
      const ret = options.insertReturns !== false;
      return Promise.resolve({ rows: ret ? [ADR] : [], rowCount: ret ? 1 : 0 });
    }
    if (/FROM app_database\.account_deletion_requests/.test(sql)) {
      const r = options.activeDeletion === undefined ? ADR : options.activeDeletion;
      return Promise.resolve({ rows: r ? [r] : [], rowCount: r ? 1 : 0 });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  };

  const database = {
    query: jest.fn(query),
    withTransaction: (op: (client: { query: typeof query }) => Promise<unknown>) => op({ query }),
  } as unknown as DatabaseService;
  const cognitoUserInfo = {} as unknown as CognitoUserInfoService;
  const userContext = {
    resolve: jest.fn().mockResolvedValue({ userId: 'u1' }),
  } as unknown as UserContextService;

  return {
    service: new IdentityService(database, cognitoUserInfo, userContext, new IdempotencyService()),
    calls,
  };
}

describe('IdentityService (profile actions)', () => {
  it('updates the display name and returns the profile', async () => {
    const { service, calls } = makeHarness();
    const me = await service.updateMe(AUTH, { displayName: 'New Name' });
    expect(me.displayName).toBe('New Name');
    expect(calls.join('\n')).toMatch(/UPDATE app_database\.users/);
  });

  it('403s update when the account is not active', async () => {
    const { service } = makeHarness({ revision: null });
    await expect(service.updateMe(AUTH, { displayName: 'x' })).rejects.toMatchObject({
      code: ErrorCodes.AccountDisabled,
    });
  });

  it('412s update on a stale If-Match', async () => {
    const { service } = makeHarness({ revision: 5 });
    await expect(
      service.updateMe(AUTH, { displayName: 'x' }, '"4"'),
    ).rejects.toMatchObject({ code: ErrorCodes.StaleResourceVersion });
  });

  it('logout revokes active sessions', async () => {
    const { service, calls } = makeHarness();
    await service.logout(AUTH, undefined);
    expect(calls.join('\n')).toMatch(/UPDATE app_database\.sessions\s+SET revoked_at = now\(\)/);
  });

  it('logout scopes to a device when provided', async () => {
    const { service, calls } = makeHarness();
    await service.logout(AUTH, '11111111-1111-1111-1111-111111111111');
    expect(calls.join('\n')).toMatch(/AND device_id = \$2/);
  });

  it('requests account deletion and returns the request', async () => {
    const { service } = makeHarness();
    const req = await service.requestAccountDeletion(AUTH, { confirmation: true }, 'test-key');
    expect(req).toMatchObject({ id: 'adr1', status: 'REQUESTED' });
  });

  it('returns the existing active request when one already exists', async () => {
    const { service, calls } = makeHarness({ insertReturns: false });
    const req = await service.requestAccountDeletion(AUTH, { confirmation: true }, 'test-key');
    expect(req.id).toBe('adr1');
    expect(calls.some((c) => /FROM app_database\.account_deletion_requests/.test(c))).toBe(true);
  });

  it('does not complete a claim when the conflicting active request disappears', async () => {
    const { service, calls } = makeHarness({ insertReturns: false, activeDeletion: null });
    await expect(service.requestAccountDeletion(AUTH, { confirmation: true }, 'test-key'))
      .rejects.toMatchObject({ code: ErrorCodes.Conflict });
    expect(calls.some((sql) => sql.includes('UPDATE app_database.idempotency_records'))).toBe(false);
  });

  it('reports the active deletion status, or null', async () => {
    const present = makeHarness();
    expect((await present.service.getAccountDeletion(AUTH)).request?.status).toBe('REQUESTED');
    const none = makeHarness({ activeDeletion: null });
    expect((await none.service.getAccountDeletion(AUTH)).request).toBeNull();
  });
});
