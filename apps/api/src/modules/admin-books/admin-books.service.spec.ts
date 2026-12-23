import { IdempotencyService } from '@app/idempotency/idempotency.service';
import type { PoolClient } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { StaffContextService } from '@app/auth/staff-context.service';
import type { AuditService } from '@app/audit/audit.service';
import type { DatabaseService } from '@app/database/database.service';
import { AdminBooksService } from './admin-books.service';
import type { CreateBookDto } from './dto/create-book.dto';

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

const CREATE_DTO: CreateBookDto = {
  title: 'The Wendigo',
  description: 'A novella.',
  sourceLanguageId: '11111111-1111-4111-8111-111111111111',
  readingLanguageId: '11111111-1111-4111-8111-111111111111',
  authorIds: ['22222222-2222-4222-8222-222222222222'],
};

interface HarnessOptions {
  slugExists?: boolean;
  current?: { title: string; original_title: string | null; subtitle: string | null; revision: number } | null;
  insertError?: { code: string };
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
        return Promise.resolve({ rows: [{ id: 'claim-id' }], rowCount: 1 });
      }
      if (sql.includes('UPDATE app_database.idempotency_records')) {
        return Promise.resolve({ rows: [], rowCount: 1 });
      }
      if (/SELECT EXISTS/.test(sql)) {
        return Promise.resolve({
          rows: [{ exists: options.slugExists ?? false }],
          rowCount: 1,
        });
      }
      if (/INSERT INTO app_database\.books \(/.test(sql)) {
        if (options.insertError) {
          return Promise.reject(
            Object.assign(new Error('pg'), options.insertError),
          );
        }
        return Promise.resolve({
          rows: [
            { id: 'b1', slug: 'the-wendigo', status: 'DRAFT', revision: 1 },
          ],
          rowCount: 1,
        });
      }
      if (/SELECT title, original_title/.test(sql)) {
        const current = options.current ?? null;
        return Promise.resolve({
          rows: current ? [current] : [],
          rowCount: current ? 1 : 0,
        });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  );
  const client = { query: clientQuery } as unknown as PoolClient;

  const poolQuery = jest.fn<ReturnType<QueryFn>, Parameters<QueryFn>>(
    () => {
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  );

  const withTransaction = jest.fn(
    (op: (c: PoolClient) => Promise<unknown>) => op(client),
  );

  const database = {
    query: poolQuery,
    withTransaction,
  } as unknown as DatabaseService;

  const service = new AdminBooksService(database, audit, staffContext, new IdempotencyService());
  return { service, auditRecord };
}

describe('AdminBooksService', () => {
  it('creates a DRAFT book and records an audit entry', async () => {
    const { service, auditRecord } = makeHarness();
    const result = await service.createBook(AUTH, CREATE_DTO, 'test-key', 'req');
    expect(result).toEqual({
      id: 'b1',
      slug: 'the-wendigo',
      status: 'DRAFT',
      revision: 1,
    });
    expect(auditRecord).toHaveBeenCalledTimes(1);
  });

  it('maps a foreign-key violation to 422', async () => {
    const { service } = makeHarness({ insertError: { code: '23503' } });
    await expect(
      service.createBook(AUTH, CREATE_DTO, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.ValidationFailed });
  });

  it('rejects a stale If-Match revision with 412', async () => {
    const { service } = makeHarness({
      current: {
        title: 't',
        original_title: null,
        subtitle: null,
        revision: 5,
      },
    });
    await expect(
      service.updateBook(AUTH, 'b1', { title: 'x' }, '"1"', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.StaleResourceVersion });
  });

  it('rejects a missing If-Match with 412', async () => {
    const { service } = makeHarness({
      current: {
        title: 't',
        original_title: null,
        subtitle: null,
        revision: 1,
      },
    });
    await expect(
      service.updateBook(AUTH, 'b1', { title: 'x' }, undefined, 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.StaleResourceVersion });
  });

  it('returns 404 when updating a missing book', async () => {
    const { service } = makeHarness({ current: null });
    await expect(
      service.updateBook(AUTH, 'missing', { title: 'x' }, '"1"', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });

  it('returns 404 when getting a missing book', async () => {
    const { service } = makeHarness();
    await expect(
      service.getBook(AUTH, 'missing'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });
});
