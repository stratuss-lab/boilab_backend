import { IdempotencyService } from '@app/idempotency/idempotency.service';
import type { PoolClient } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { StaffContextService } from '@app/auth/staff-context.service';
import type { AuditService } from '@app/audit/audit.service';
import type { DatabaseService } from '@app/database/database.service';
import type { StorageService } from '@app/storage/storage.service';
import { AdminUploadsService } from './admin-uploads.service';
import type { CreateUploadDto } from './dto/create-upload.dto';

type QueryResultLike = { rows: unknown[]; rowCount: number };
type QueryFn = (
  text: string,
  values?: unknown[],
) => Promise<QueryResultLike>;

const AUTH = {
  sub: 'cognito-sub',
  groups: ['EDITOR'],
  tokenUse: 'access',
  claims: { iss: 'https://cognito/pool' },
} as AuthUser;

const EPUB_DTO: CreateUploadDto = {
  type: 'EPUB',
  fileName: 'book.epub',
  contentType: 'application/epub+zip',
  sizeBytes: 1_000_000,
};

function makeHarness(options: { lockStatus?: string | null; completionFails?: boolean } = {}) {
  const auditRecord = jest
    .fn<Promise<void>, unknown[]>()
    .mockResolvedValue(undefined);
  const audit = {
    record: auditRecord,
  } as unknown as AuditService;

  const staffResolve = jest
    .fn()
    .mockResolvedValue({ userId: 'u1', staffProfileId: 'sp1' });
  const staffContext = {
    resolve: staffResolve,
  } as unknown as StaffContextService;

  const createUploadUrl = jest.fn().mockResolvedValue({
    url: 'https://s3.example/signed',
    expiresAt: '2026-10-15T00:10:00.000Z',
  });
  const storage = {
    createUploadUrl,
    privateBucket: 'boilab-private',
  } as unknown as StorageService;

  const clientCalls: Array<{ sql: string; values: unknown[] }> = [];
  const clientQuery = jest.fn<ReturnType<QueryFn>, Parameters<QueryFn>>(
    (sql: string, values: unknown[] = []) => {
      if (sql.includes('INSERT INTO app_database.idempotency_records')) {
        return Promise.resolve({ rows: [{ id: 'claim-id' }], rowCount: 1 });
      }
      if (sql.includes('UPDATE app_database.idempotency_records')) {
        return Promise.resolve({ rows: [], rowCount: options.completionFails ? 0 : 1 });
      }
      clientCalls.push({ sql, values });
      if (/SELECT\s+status\s+FROM app_database\.uploads/.test(sql)) {
        const status = options.lockStatus ?? null;
        return Promise.resolve({
          rows: status === null ? [] : [{ status }],
          rowCount: status === null ? 0 : 1,
        });
      }
      if (sql.includes('INSERT INTO app_database.uploads')) {
        return Promise.resolve({ rows: [{ id: 'up1' }], rowCount: 1 });
      }
      if (sql.includes('INSERT INTO app_database.processing_jobs')) {
        return Promise.resolve({ rows: [{ id: 'job1' }], rowCount: 1 });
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

  const service = new AdminUploadsService(
    database,
    storage,
    audit,
    staffContext,
    new IdempotencyService(),
  );

  return {
    service,
    clientCalls,
    clientQuery,
    poolQuery,
    createUploadUrl,
    auditRecord,
    staffResolve,
  };
}

describe('AdminUploadsService', () => {
  describe('createUpload', () => {
    it('presigns, inserts the row and audits', async () => {
      const { service, createUploadUrl, clientCalls, auditRecord } =
        makeHarness();

      const result = await service.createUpload(AUTH, EPUB_DTO, 'create-key', 'req-1');

      expect(result).toEqual({
        uploadId: 'up1',
        url: 'https://s3.example/signed',
        expiresAt: '2026-10-15T00:10:00.000Z',
      });

      const [{ key, contentType }] = createUploadUrl.mock.calls[0] as [
        { key: string; contentType: string },
      ];
      expect(key).toMatch(
        /^quarantine\/epub\/[0-9a-f-]+\/book\.epub$/,
      );
      expect(contentType).toBe('application/epub+zip');
      expect(
        clientCalls.some((c) =>
          c.sql.includes('INSERT INTO app_database.uploads'),
        ),
      ).toBe(true);
      expect(auditRecord).toHaveBeenCalledTimes(1);
    });

    it('rejects a content type not allowed for the upload type', async () => {
      const { service, createUploadUrl } = makeHarness();

      await expect(
        service.createUpload(
          AUTH,
          { ...EPUB_DTO, contentType: 'image/png' },
          'create-key', 'req-1',
        ),
      ).rejects.toMatchObject({ code: ErrorCodes.ValidationFailed });
      expect(createUploadUrl).not.toHaveBeenCalled();
    });

    it('rejects an oversize upload', async () => {
      const { service } = makeHarness();

      await expect(
        service.createUpload(
          AUTH,
          { ...EPUB_DTO, sizeBytes: 999_999_999 },
          'create-key', 'req-1',
        ),
      ).rejects.toMatchObject({ code: ErrorCodes.ValidationFailed });
    });

    it('does not insert or audit an upload when signing fails', async () => {
      const { service, createUploadUrl, clientCalls, auditRecord } = makeHarness();
      createUploadUrl.mockRejectedValueOnce(new Error('signing unavailable'));
      await expect(service.createUpload(AUTH, EPUB_DTO, 'create-key'))
        .rejects.toThrow('signing unavailable');
      expect(clientCalls).toEqual([]);
      expect(auditRecord).not.toHaveBeenCalled();
    });

    it('does not return a URL if the upload acknowledgement cannot be saved', async () => {
      const { service } = makeHarness({ completionFails: true });
      await expect(service.createUpload(AUTH, EPUB_DTO, 'create-key'))
        .rejects.toThrow('Failed to complete idempotency record');
    });
  });

  describe('getUpload', () => {
    it('returns mapped metadata', async () => {
      const harness = makeHarness();
      harness.poolQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'up1',
            type: 'EPUB',
            file_name: 'book.epub',
            content_type: 'application/epub+zip',
            size_bytes: '1000000',
            checksum_sha256: null,
            status: 'UPLOADING',
            created_at: new Date('2026-10-15T00:00:00Z'),
            updated_at: new Date('2026-10-15T00:05:00Z'),
          },
        ],
        rowCount: 1,
      });

      const result = await harness.service.getUpload(AUTH, 'up1');

      expect(result).toMatchObject({
        id: 'up1',
        status: 'UPLOADING',
        sizeBytes: 1000000,
        checksumSha256: null,
      });
    });

    it('throws 404 when the upload is missing', async () => {
      const harness = makeHarness();
      await expect(
        harness.service.getUpload(AUTH, 'missing'),
      ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
    });
  });

  describe('completeUpload', () => {
    it('moves the upload to PROCESSING and queues a validation job', async () => {
      const { service, clientCalls } = makeHarness({
        lockStatus: 'UPLOADING',
      });

      const result = await service.completeUpload(
        AUTH,
        'up1',
        { etag: 'abc' },
        'test-key',
        'req-1',
      );

      expect(result).toEqual({
        uploadId: 'up1',
        jobId: 'job1',
        status: 'PROCESSING',
      });
      expect(
        clientCalls.some(
          (c) =>
            c.sql.includes('UPDATE app_database.uploads') &&
            c.sql.includes("'PROCESSING'"),
        ),
      ).toBe(true);
      expect(
        clientCalls.some((c) =>
          c.sql.includes('INSERT INTO app_database.processing_jobs'),
        ),
      ).toBe(true);
    });

    it('conflicts when the upload is already processing', async () => {
      const { service } = makeHarness({ lockStatus: 'PROCESSING' });
      await expect(
        service.completeUpload(AUTH, 'up1', {}, 'test-key', 'req-1'),
      ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
    });

    it('throws 404 when the upload is missing', async () => {
      const { service } = makeHarness({ lockStatus: null });
      await expect(
        service.completeUpload(AUTH, 'up1', {}, 'test-key', 'req-1'),
      ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
    });
  });

  describe('abortUpload', () => {
    it('aborts an in-flight upload', async () => {
      const { service, clientCalls } = makeHarness({
        lockStatus: 'UPLOADING',
      });

      await service.abortUpload(AUTH, 'up1', 'req-1');

      expect(
        clientCalls.some(
          (c) =>
            c.sql.includes('UPDATE app_database.uploads') &&
            c.sql.includes("'ABORTED'"),
        ),
      ).toBe(true);
    });

    it('is a no-op when already aborted', async () => {
      const { service, clientCalls } = makeHarness({
        lockStatus: 'ABORTED',
      });

      await service.abortUpload(AUTH, 'up1', 'req-1');

      expect(
        clientCalls.some((c) =>
          c.sql.includes('UPDATE app_database.uploads'),
        ),
      ).toBe(false);
    });

    it('conflicts when the upload is already processing', async () => {
      const { service } = makeHarness({ lockStatus: 'PROCESSING' });
      await expect(
        service.abortUpload(AUTH, 'up1', 'req-1'),
      ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
    });
  });
});
