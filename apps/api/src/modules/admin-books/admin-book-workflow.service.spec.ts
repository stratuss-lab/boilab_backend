import { IdempotencyService } from '@app/idempotency/idempotency.service';
import type { PoolClient } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { StaffContextService } from '@app/auth/staff-context.service';
import type { AuditService } from '@app/audit/audit.service';
import type { DatabaseService } from '@app/database/database.service';
import type { OutboxService } from '@app/domain-events/outbox.service';
import { AdminBookWorkflowService } from './admin-book-workflow.service';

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

interface Options {
  bookStatus?: string;
  currentVersionId?: string | null;
  bookMissing?: boolean;
  versionValidationState?: string;
  versionMissing?: boolean;
}

function makeHarness(options: Options = {}) {
  const enqueue = jest
    .fn<Promise<void>, unknown[]>()
    .mockResolvedValue(undefined);
  const outbox = {
    enqueueInTransaction: enqueue,
  } as unknown as OutboxService;

  const audit = {
    record: jest.fn<Promise<void>, unknown[]>().mockResolvedValue(undefined),
  } as unknown as AuditService;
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
      if (/SELECT status, current_version_id/.test(sql)) {
        return Promise.resolve({
          rows: options.bookMissing
            ? []
            : [
                {
                  status: options.bookStatus ?? 'DRAFT',
                  current_version_id:
                    options.currentVersionId === undefined
                      ? 'v1'
                      : options.currentVersionId,
                },
              ],
          rowCount: options.bookMissing ? 0 : 1,
        });
      }
      if (/SELECT validation_state/.test(sql)) {
        return Promise.resolve({
          rows: options.versionMissing
            ? []
            : [
                {
                  validation_state:
                    options.versionValidationState ?? 'PASS',
                },
              ],
          rowCount: options.versionMissing ? 0 : 1,
        });
      }
      if (/UPDATE app_database\.books/.test(sql)) {
        return Promise.resolve({
          rows: [{ revision: 2, current_version_id: 'v1' }],
          rowCount: 1,
        });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  );
  const client = { query: clientQuery } as unknown as PoolClient;

  const database = {
    query: jest.fn(),
    withTransaction: jest.fn(
      (op: (c: PoolClient) => Promise<unknown>) => op(client),
    ),
  } as unknown as DatabaseService;

  const service = new AdminBookWorkflowService(
    database,
    audit,
    staffContext,
    outbox,
    new IdempotencyService(),
  );
  return { service, enqueue };
}

describe('AdminBookWorkflowService', () => {
  it('publishes a book with a validated version and emits an event', async () => {
    const { service, enqueue } = makeHarness({
      bookStatus: 'DRAFT',
      currentVersionId: 'v1',
      versionValidationState: 'PASS',
    });
    const result = await service.publish(AUTH, 'b1', {}, 'test-key', 'req');
    expect(result).toMatchObject({
      status: 'PUBLISHED',
      currentVersionId: 'v1',
      revision: 2,
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('409s publishing an archived book', async () => {
    const { service } = makeHarness({ bookStatus: 'ARCHIVED' });
    await expect(
      service.publish(AUTH, 'b1', {}, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
  });

  it('409s publishing an already-published book', async () => {
    const { service } = makeHarness({ bookStatus: 'PUBLISHED' });
    await expect(
      service.publish(AUTH, 'b1', {}, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
  });

  it('409s publishing an unvalidated version', async () => {
    const { service } = makeHarness({
      bookStatus: 'DRAFT',
      versionValidationState: 'PENDING',
    });
    await expect(
      service.publish(AUTH, 'b1', {}, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
  });

  it('422s publishing with no version available', async () => {
    const { service } = makeHarness({
      bookStatus: 'DRAFT',
      currentVersionId: null,
    });
    await expect(
      service.publish(AUTH, 'b1', {}, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.ValidationFailed });
  });

  it('404s when the book is missing', async () => {
    const { service } = makeHarness({ bookMissing: true });
    await expect(
      service.publish(AUTH, 'missing', {}, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });

  it('409s unpublishing a non-published book', async () => {
    const { service } = makeHarness({ bookStatus: 'DRAFT' });
    await expect(
      service.unpublish(AUTH, 'b1', { reason: 'x' }, 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
  });

  it('archives a draft book', async () => {
    const { service } = makeHarness({ bookStatus: 'DRAFT' });
    const result = await service.archive(AUTH, 'b1', {}, 'req');
    expect(result.status).toBe('ARCHIVED');
  });

  it('409s archiving an already-archived book', async () => {
    const { service } = makeHarness({ bookStatus: 'ARCHIVED' });
    await expect(
      service.archive(AUTH, 'b1', {}, 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
  });
});
