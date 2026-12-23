import type { PoolClient } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { StaffContextService } from '@app/auth/staff-context.service';
import type { AuditService } from '@app/audit/audit.service';
import type { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { AdminUsersService } from './admin-users.service';

type QueryResultLike = { rows: unknown[]; rowCount: number };
type QueryFn = (
  text: string,
  values?: unknown[],
) => Promise<QueryResultLike>;

const AUTH = {
  sub: 's',
  groups: ['ADMIN'],
  tokenUse: 'access',
  claims: { iss: 'iss' },
} as AuthUser;

const DETAIL = {
  id: 'u1',
  email: 'a@example.com',
  display_name: 'A',
  status: 'SUSPENDED',
  email_verified: true,
  last_seen_at: null,
  created_at: new Date('2026-01-01T00:00:00Z'),
  status_reason: 'spam',
  suspended_until: null,
  admin_note: 'spam',
  onboarding_completed_at: null,
  preferences_configured_at: null,
  is_staff: false,
  revision: 2,
  updated_at: new Date('2026-01-02T00:00:00Z'),
  identities: [],
};

interface Options {
  userExists?: boolean;
  lockStatus?: string;
  lockDeleted?: boolean;
  commitError?: Error;
}

function makeHarness(options: Options = {}) {
  const auditRecord = jest
    .fn<Promise<void>, unknown[]>()
    .mockResolvedValue(undefined);
  const audit = { record: auditRecord } as unknown as AuditService;
  const staffContext = {
    resolve: jest
      .fn()
      .mockResolvedValue({ userId: 'u0', staffProfileId: 'sp1' }),
  } as unknown as StaffContextService;

  const clientQuery = jest.fn<ReturnType<QueryFn>, Parameters<QueryFn>>(
    (sql: string) => {
      if (sql.includes('INSERT INTO app_database.idempotency_records')) {
        return Promise.resolve({ rows: [{ id: 'claim' }], rowCount: 1 });
      }
      if (sql.includes('UPDATE app_database.idempotency_records')) {
        return Promise.resolve({ rows: [], rowCount: 1 });
      }
      if (sql.includes('SELECT u.id')) {
        const status = options.lockStatus === 'SUSPENDED' ? 'ACTIVE' : 'SUSPENDED';
        return Promise.resolve({ rows: [{ ...DETAIL, status }], rowCount: 1 });
      }
      if (/FOR UPDATE/.test(sql)) {
        if (options.lockStatus === undefined && !options.lockDeleted) {
          return Promise.resolve({ rows: [], rowCount: 0 });
        }
        return Promise.resolve({
          rows: [
            {
              status: options.lockStatus ?? 'ACTIVE',
              deleted_at: options.lockDeleted ? new Date() : null,
            },
          ],
          rowCount: 1,
        });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  );
  const client = { query: clientQuery } as unknown as PoolClient;

  const poolQuery = jest.fn<ReturnType<QueryFn>, Parameters<QueryFn>>(
    (sql: string) => {
      if (/count\(\*\)/.test(sql)) {
        return Promise.resolve({ rows: [{ total: '1' }], rowCount: 1 });
      }
      if (/SELECT u\.id/.test(sql)) {
        return Promise.resolve({
          rows: options.userExists === false ? [] : [DETAIL],
          rowCount: options.userExists === false ? 0 : 1,
        });
      }
      // list
      return Promise.resolve({ rows: [DETAIL], rowCount: 1 });
    },
  );

  const withTransaction = jest.fn(
    async (op: (c: PoolClient) => Promise<unknown>) => {
      const result = await op(client);
      if (options.commitError) throw options.commitError;
      return result;
    },
  );
  const database = {
    query: poolQuery,
    withTransaction,
  } as unknown as DatabaseService;

  const service = new AdminUsersService(
    database, audit, staffContext, new IdempotencyService(),
  );
  return { service, auditRecord };
}

describe('AdminUsersService', () => {
  it('lists users with a page envelope', async () => {
    const { service } = makeHarness();
    const result = await service.listUsers({
      page: 1,
      limit: 20,
      sort: 'newest',
    });
    expect(result.data).toHaveLength(1);
    expect(result.page.total).toBe(1);
  });

  it('returns 404 for a missing user', async () => {
    const { service } = makeHarness({ userExists: false });
    await expect(service.getUser('missing')).rejects.toMatchObject({
      code: ErrorCodes.NotFound,
    });
  });

  it('suspends a user and records an audit entry', async () => {
    const { service, auditRecord } = makeHarness({ lockStatus: 'ACTIVE' });
    const result = await service.suspend(AUTH, 'u1', { reason: 'spam' }, 'test-key', 'req');
    expect(result.status).toBe('SUSPENDED');
    expect(auditRecord).toHaveBeenCalledTimes(1);
  });

  it('unsuspends a user and records an audit entry', async () => {
    const { service, auditRecord } = makeHarness({ lockStatus: 'SUSPENDED' });
    const result = await service.unsuspend(AUTH, 'u1', 'test-key', 'req');
    expect(result.status).toBe('ACTIVE');
    expect(auditRecord).toHaveBeenCalledTimes(1);
  });

  it('rejects suspending a deleted user with 409', async () => {
    const { service } = makeHarness({ lockStatus: 'DELETED' });
    await expect(
      service.suspend(AUTH, 'u1', {}, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
  });

  it('returns 404 suspending a non-existent user', async () => {
    const { service } = makeHarness();
    await expect(
      service.suspend(AUTH, 'missing', {}, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });

  it('maps the deferred last-super-admin constraint to 409', async () => {
    const commitError = Object.assign(new Error('blocked'), {
      code: '23514', constraint: 'active_super_admin_invariant',
    });
    const { service } = makeHarness({ lockStatus: 'ACTIVE', commitError });
    await expect(service.suspend(AUTH, 'u1', {}, 'test-key')).rejects.toMatchObject({
      code: ErrorCodes.Conflict,
    });
  });

  it('propagates unrelated commit errors unchanged', async () => {
    const commitError = Object.assign(new Error('failed'), {
      code: '23514', constraint: 'other_check',
    });
    const { service } = makeHarness({ lockStatus: 'ACTIVE', commitError });
    await expect(service.suspend(AUTH, 'u1', {}, 'test-key')).rejects.toBe(commitError);
  });
});
