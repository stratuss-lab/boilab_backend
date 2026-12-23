import type { PoolClient } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { StaffContextService } from '@app/auth/staff-context.service';
import type { AuditService } from '@app/audit/audit.service';
import type { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { AdminHomeService } from './admin-home.service';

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

const DETAIL = {
  id: 'h1',
  key: 'featured',
  title: 'Featured',
  type: 'FEATURED',
  collection_id: null,
  locale: '*',
  status: 'INACTIVE',
  visibility: 'PUBLIC',
  display_order: 0,
  revision: 1,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z'),
  config: {},
  activated_at: null,
  deactivated_at: null,
  books: [],
};

interface Options {
  current?: { revision: number } | null;
  sectionExists?: boolean;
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

  const bookInserts = { count: 0 };

  const clientQuery = jest.fn<ReturnType<QueryFn>, Parameters<QueryFn>>(
    (sql: string) => {
      if (sql.includes('INSERT INTO app_database.idempotency_records')) {
        return Promise.resolve({ rows: [{ id: 'claim' }], rowCount: 1 });
      }
      if (sql.includes('UPDATE app_database.idempotency_records')) {
        return Promise.resolve({ rows: [], rowCount: options.completionFails ? 0 : 1 });
      }
      if (sql.includes('FROM app_database.home_sections s')) {
        return Promise.resolve({ rows: [DETAIL], rowCount: 1 });
      }
      if (/INSERT INTO app_database\.home_sections/.test(sql)) {
        if (options.insertError) {
          return Promise.reject(
            Object.assign(new Error('pg'), options.insertError),
          );
        }
        return Promise.resolve({ rows: [{ id: 'h1' }], rowCount: 1 });
      }
      if (/SELECT title, status/.test(sql)) {
        const current = options.current ?? null;
        return Promise.resolve({
          rows: current
            ? [
                {
                  title: 't',
                  status: 'INACTIVE',
                  visibility: 'PUBLIC',
                  display_order: 0,
                  locale: '*',
                  config: {},
                  revision: current.revision,
                },
              ]
            : [],
          rowCount: current ? 1 : 0,
        });
      }
      if (/SELECT 1 FROM app_database\.home_sections/.test(sql)) {
        return Promise.resolve({
          rows: options.sectionExists === false ? [] : [{}],
          rowCount: options.sectionExists === false ? 0 : 1,
        });
      }
      if (/INSERT INTO app_database\.home_section_books/.test(sql)) {
        bookInserts.count += 1;
        return Promise.resolve({ rows: [], rowCount: 1 });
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
      if (/FROM app_database\.home_sections s/.test(sql)) {
        return Promise.resolve({ rows: [DETAIL], rowCount: 1 });
      }
      return Promise.resolve({ rows: [DETAIL], rowCount: 1 });
    },
  );

  const withTransaction = jest.fn(
    (op: (c: PoolClient) => Promise<unknown>) => op(client),
  );
  const database = {
    query: poolQuery,
    withTransaction,
  } as unknown as DatabaseService;

  const service = new AdminHomeService(
    database, audit, staffContext, new IdempotencyService(),
  );
  return { service, auditRecord, bookInserts };
}

describe('AdminHomeService', () => {
  it('creates a FEATURED section and records audit', async () => {
    const { service, auditRecord } = makeHarness();
    const result = await service.create(
      AUTH,
      { key: 'featured', title: 'Featured', type: 'FEATURED' },
      'create-key', 'req',
    );
    expect(result.id).toBe('h1');
    expect(auditRecord).toHaveBeenCalledTimes(1);
  });

  it('rejects COLLECTION type without collectionId (422)', async () => {
    const { service } = makeHarness();
    await expect(
      service.create(AUTH, { key: 'c', title: 'C', type: 'COLLECTION' }, 'create-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.ValidationFailed });
  });

  it('rejects collectionId on a non-COLLECTION type (422)', async () => {
    const { service } = makeHarness();
    await expect(
      service.create(
        AUTH,
        {
          key: 'f',
          title: 'F',
          type: 'FEATURED',
          collectionId: '11111111-1111-4111-8111-111111111111',
        },
        'create-key', 'req',
      ),
    ).rejects.toMatchObject({ code: ErrorCodes.ValidationFailed });
  });

  it('maps a duplicate key to 409', async () => {
    const { service } = makeHarness({ insertError: { code: '23505' } });
    await expect(
      service.create(AUTH, { key: 'dup', title: 'D', type: 'CUSTOM' }, 'create-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
  });

  it('rejects the transaction if the section acknowledgement cannot be saved', async () => {
    const { service } = makeHarness({ completionFails: true });
    await expect(
      service.create(AUTH, { key: 'featured', title: 'Featured', type: 'FEATURED' }, 'create-key'),
    ).rejects.toThrow('Failed to complete idempotency record');
  });

  it('rejects a stale If-Match on update (412)', async () => {
    const { service } = makeHarness({ current: { revision: 5 } });
    await expect(
      service.update(AUTH, 'h1', { title: 'x' }, '"1"', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.StaleResourceVersion });
  });

  it('returns 404 updating a missing section', async () => {
    const { service } = makeHarness({ current: null });
    await expect(
      service.update(AUTH, 'missing', { title: 'x' }, '"1"', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });

  it('updates a section with a correct If-Match', async () => {
    const { service, auditRecord } = makeHarness({ current: { revision: 1 } });
    await service.update(AUTH, 'h1', { status: 'ACTIVE' }, '"1"', 'req');
    expect(auditRecord).toHaveBeenCalledTimes(1);
  });

  it('replaces the ordered book list', async () => {
    const { service, bookInserts } = makeHarness();
    await service.setBooks(
      AUTH,
      'h1',
      {
        bookIds: [
          '11111111-1111-4111-8111-111111111111',
          '22222222-2222-4222-8222-222222222222',
        ],
      },
      'req',
    );
    expect(bookInserts.count).toBe(1);
  });

  it('returns 404 setting books on a missing section', async () => {
    const { service } = makeHarness({ sectionExists: false });
    await expect(
      service.setBooks(AUTH, 'missing', { bookIds: [] }, 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });
});
