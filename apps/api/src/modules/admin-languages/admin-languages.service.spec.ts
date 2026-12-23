import type { PoolClient } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { StaffContextService } from '@app/auth/staff-context.service';
import type { AuditService } from '@app/audit/audit.service';
import type { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { AdminLanguagesService } from './admin-languages.service';

type QueryResultLike = { rows: unknown[]; rowCount: number };
type QueryFn = (
  text: string,
  values?: unknown[],
) => Promise<QueryResultLike>;

const AUTH = {
  sub: 's',
  groups: ['EDITOR'],
  tokenUse: 'access',
  claims: { iss: 'iss' },
} as AuthUser;

const ROW = {
  id: 'l1',
  code: 'bn',
  name: 'Bengali',
  native_name: 'বাংলা',
  display_order: 0,
  is_active: true,
  archived_at: null,
  revision: 1,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z'),
};

interface Options {
  current?: { revision: number } | null;
  completionFails?: boolean;
  insertError?: { code: string };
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
        return Promise.resolve({ rows: [], rowCount: options.completionFails ? 0 : 1 });
      }
      if (/INSERT INTO app_database\.languages/.test(sql)) {
        if (options.insertError) {
          return Promise.reject(
            Object.assign(new Error('pg'), options.insertError),
          );
        }
        return Promise.resolve({ rows: [ROW], rowCount: 1 });
      }
      if (/SELECT revision FROM app_database\.languages/.test(sql)) {
        const current = options.current ?? null;
        return Promise.resolve({
          rows: current ? [current] : [],
          rowCount: current ? 1 : 0,
        });
      }
      if (/UPDATE app_database\.languages/.test(sql)) {
        return Promise.resolve({
          rows: [{ ...ROW, revision: 2 }],
          rowCount: 1,
        });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  );
  const client = { query: clientQuery } as unknown as PoolClient;

  const poolQuery = jest.fn<ReturnType<QueryFn>, Parameters<QueryFn>>(() =>
    Promise.resolve({ rows: [], rowCount: 0 }),
  );

  const withTransaction = jest.fn(
    (op: (c: PoolClient) => Promise<unknown>) => op(client),
  );
  const database = {
    query: poolQuery,
    withTransaction,
  } as unknown as DatabaseService;

  const service = new AdminLanguagesService(
    database, audit, staffContext, new IdempotencyService(),
  );
  return { service, auditRecord };
}

describe('AdminLanguagesService', () => {
  it('creates a language and records audit', async () => {
    const { service, auditRecord } = makeHarness();
    const result = await service.create(
      AUTH,
      { code: 'bn', name: 'Bengali' },
      'create-key',
      'req',
    );
    expect(result).toMatchObject({ id: 'l1', code: 'bn', revision: 1 });
    expect(auditRecord).toHaveBeenCalledTimes(1);
  });

  it('maps a duplicate code to 409', async () => {
    const { service } = makeHarness({ insertError: { code: '23505' } });
    await expect(
      service.create(AUTH, { code: 'bn', name: 'Dup' }, 'retry-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
  });

  it('rejects a stale If-Match (412)', async () => {
    const { service } = makeHarness({ current: { revision: 5 } });
    await expect(
      service.update(AUTH, 'l1', { name: 'x' }, '"1"', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.StaleResourceVersion });
  });

  it('bumps revision on a valid update', async () => {
    const { service } = makeHarness({ current: { revision: 1 } });
    const result = await service.update(
      AUTH,
      'l1',
      { isActive: false },
      '"1"',
      'req',
    );
    expect(result.revision).toBe(2);
  });

  it('returns 404 updating a missing language', async () => {
    const { service } = makeHarness({ current: null });
    await expect(
      service.update(AUTH, 'missing', { name: 'x' }, '"1"', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });

  it('propagates a failed completion so the creation transaction rolls back', async () => {
    const { service } = makeHarness({ completionFails: true });
    await expect(
      service.create(AUTH, { code: 'bn', name: 'Retry' }, 'retry-key'),
    ).rejects.toThrow('Failed to complete idempotency record');
  });
});
