import type { PoolClient } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { StaffContextService } from '@app/auth/staff-context.service';
import type { AuditService } from '@app/audit/audit.service';
import type { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { AdminTaxonomyService } from './admin-taxonomy.service';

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
  id: 'g1',
  name: 'Horror',
  slug: 'horror',
  description: null,
  display_order: 0,
  is_active: true,
  archived_at: null,
  revision: 1,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z'),
};

interface HarnessOptions {
  slugExists?: boolean;
  current?: { revision: number } | null;
  completionFails?: boolean;
  insertError?: { code: string };
  archived?: boolean;
  missing?: boolean;
}

function makeHarness(options: HarnessOptions = {}) {
  const auditRecord = jest
    .fn<Promise<void>, unknown[]>()
    .mockResolvedValue(undefined);
  const audit = { record: auditRecord } as unknown as AuditService;

  const staffContext = {
    resolve: jest
      .fn()
      .mockResolvedValue({ userId: 'u1', staffProfileId: 'sp1' }),
  } as unknown as StaffContextService;

  const clientQuery = jest.fn<ReturnType<QueryFn>, Parameters<QueryFn>>(
    (sql: string) => {
      if (sql.includes('INSERT INTO app_database.idempotency_records')) {
        return Promise.resolve({ rows: [{ id: 'claim' }], rowCount: 1 });
      }
      if (sql.includes('UPDATE app_database.idempotency_records')) {
        return Promise.resolve({ rows: [], rowCount: options.completionFails ? 0 : 1 });
      }
      if (/SELECT EXISTS/.test(sql)) {
        return Promise.resolve({
          rows: [{ exists: options.slugExists ?? false }],
          rowCount: 1,
        });
      }
      if (sql.includes('SELECT id, name') && sql.includes('FOR UPDATE')) {
        const rows = options.missing ? [] : [{ ...ROW, is_active: !options.archived }];
        return Promise.resolve({ rows, rowCount: rows.length });
      }
      if (/INSERT INTO app_database\./.test(sql)) {
        if (options.insertError) {
          return Promise.reject(
            Object.assign(new Error('pg'), options.insertError),
          );
        }
        return Promise.resolve({ rows: [ROW], rowCount: 1 });
      }
      if (/SELECT revision FROM app_database\./.test(sql)) {
        const current = options.current ?? null;
        return Promise.resolve({
          rows: current ? [current] : [],
          rowCount: current ? 1 : 0,
        });
      }
      if (/UPDATE app_database\./.test(sql)) {
        return Promise.resolve({
          rows: [{ ...ROW, revision: 2 }],
          rowCount: 1,
        });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  );
  const client = { query: clientQuery } as unknown as PoolClient;

  const poolQuery = jest.fn<ReturnType<QueryFn>, Parameters<QueryFn>>(
    () => Promise.resolve({ rows: [], rowCount: 0 }),
  );

  const withTransaction = jest.fn(
    (op: (c: PoolClient) => Promise<unknown>) => op(client),
  );

  const database = {
    query: poolQuery,
    withTransaction,
  } as unknown as DatabaseService;

  const service = new AdminTaxonomyService(
    database, audit, staffContext, new IdempotencyService(),
  );
  return { service, auditRecord };
}

describe('AdminTaxonomyService', () => {
  it('creates a term and records an audit entry', async () => {
    const { service, auditRecord } = makeHarness();
    const result = await service.create(
      'GENRE',
      AUTH,
      { name: 'Horror' },
      'create-key',
      'req',
    );
    expect(result).toMatchObject({ id: 'g1', slug: 'horror', revision: 1 });
    expect(auditRecord).toHaveBeenCalledTimes(1);
  });

  it('maps a unique violation to 409', async () => {
    const { service } = makeHarness({ insertError: { code: '23505' } });
    await expect(
      service.create('THEME', AUTH, { name: 'Dup' }, 'retry-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
  });

  it('rejects a stale If-Match revision with 412', async () => {
    const { service } = makeHarness({ current: { revision: 5 } });
    await expect(
      service.update('MOOD', AUTH, 'm1', { name: 'x' }, '"1"', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.StaleResourceVersion });
  });

  it('rejects a missing If-Match with 412', async () => {
    const { service } = makeHarness({ current: { revision: 1 } });
    await expect(
      service.update('GENRE', AUTH, 'g1', { name: 'x' }, undefined, 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.StaleResourceVersion });
  });

  it('bumps the revision on a valid update', async () => {
    const { service } = makeHarness({ current: { revision: 1 } });
    const result = await service.update(
      'GENRE',
      AUTH,
      'g1',
      { description: 'scary' },
      '"1"',
      'req',
    );
    expect(result.revision).toBe(2);
  });

  it('returns 404 when updating a missing term', async () => {
    const { service } = makeHarness({ current: null });
    await expect(
      service.update('GENRE', AUTH, 'missing', { name: 'x' }, '"1"', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });

  it('returns 404 when getting a missing term', async () => {
    const { service } = makeHarness();
    await expect(service.get('GENRE', 'missing')).rejects.toMatchObject({
      code: ErrorCodes.NotFound,
    });
  });

  it('archives a term and records an audit entry', async () => {
    const { service, auditRecord } = makeHarness();
    const result = await service.archive('GENRE', AUTH, 'g1', 'retry-key', 'req');
    expect(result.revision).toBe(2);
    expect(auditRecord).toHaveBeenCalledTimes(1);
  });

  it('restores a term and records an audit entry', async () => {
    const { service, auditRecord } = makeHarness({ archived: true });
    const result = await service.restore('GENRE', AUTH, 'g1', 'retry-key', 'req');
    expect(result.revision).toBe(2);
    expect(auditRecord).toHaveBeenCalledTimes(1);
  });

  it('returns 404 when archiving a missing term', async () => {
    const { service } = makeHarness({ missing: true });
    await expect(
      service.archive('GENRE', AUTH, 'missing', 'retry-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });

  it('propagates a failed completion so the creation transaction rolls back', async () => {
    const { service } = makeHarness({ completionFails: true });
    await expect(
      service.create('GENRE', AUTH, { name: 'Retry' }, 'retry-key'),
    ).rejects.toThrow('Failed to complete idempotency record');
  });
});
