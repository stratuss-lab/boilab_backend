import type { PoolClient } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { StaffContextService } from '@app/auth/staff-context.service';
import type { AuditService } from '@app/audit/audit.service';
import type { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { AdminBookAssetsService } from './admin-book-assets.service';
import type { AttachAssetDto } from './dto/attach-asset.dto';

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

const DTO: AttachAssetDto = {
  uploadId: '22222222-2222-4222-8222-222222222222',
  role: 'EPUB',
};

interface UploadShape {
  status: string;
  s3_bucket: string;
  s3_key: string;
  file_name: string;
  content_type: string;
  size_bytes: string;
  checksum_sha256: string | null;
}

function cleanUpload(overrides: Partial<UploadShape> = {}): UploadShape {
  return {
    status: 'CLEAN',
    s3_bucket: 'b',
    s3_key: 'k',
    file_name: 'book.epub',
    content_type: 'application/epub+zip',
    size_bytes: '1000',
    checksum_sha256: 'a'.repeat(64),
    ...overrides,
  };
}

function makeService(options: {
  bookExists?: boolean;
  upload?: UploadShape | null;
}) {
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
      if (sql.includes('SELECT id FROM app_database.books')) {
        const rows = options.bookExists === false ? [] : [{ id: 'b1' }];
        return Promise.resolve({ rows, rowCount: rows.length });
      }
      if (/FROM app_database\.uploads/.test(sql)) {
        const upload =
          options.upload === undefined ? cleanUpload() : options.upload;
        return Promise.resolve({
          rows: upload ? [upload] : [],
          rowCount: upload ? 1 : 0,
        });
      }
      if (/INSERT INTO app_database\.book_files/.test(sql)) {
        return Promise.resolve({ rows: [{ id: 'bf1' }], rowCount: 1 });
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

  const database = {
    query: poolQuery,
    withTransaction: jest.fn(
      (op: (c: PoolClient) => Promise<unknown>) => op(client),
    ),
  } as unknown as DatabaseService;

  return new AdminBookAssetsService(
    database, audit, staffContext, new IdempotencyService(),
  );
}

describe('AdminBookAssetsService', () => {
  it('attaches a CLEAN upload as the primary asset', async () => {
    const service = makeService({ upload: cleanUpload() });
    const result = await service.attachAsset(AUTH, 'b1', DTO, 'test-key', 'req');
    expect(result).toEqual({
      assetId: 'bf1',
      role: 'EPUB',
      isPrimary: true,
    });
  });

  it('404s when the book is missing', async () => {
    const service = makeService({ bookExists: false, upload: cleanUpload() });
    await expect(
      service.attachAsset(AUTH, 'missing', DTO, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });

  it('404s when the upload is missing', async () => {
    const service = makeService({ upload: null });
    await expect(
      service.attachAsset(AUTH, 'b1', DTO, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.NotFound });
  });

  it('409s when the upload is not CLEAN', async () => {
    const service = makeService({
      upload: cleanUpload({ status: 'PROCESSING' }),
    });
    await expect(
      service.attachAsset(AUTH, 'b1', DTO, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.Conflict });
  });

  it('422s when the upload has no checksum', async () => {
    const service = makeService({
      upload: cleanUpload({ checksum_sha256: null }),
    });
    await expect(
      service.attachAsset(AUTH, 'b1', DTO, 'test-key', 'req'),
    ).rejects.toMatchObject({ code: ErrorCodes.ValidationFailed });
  });
});
