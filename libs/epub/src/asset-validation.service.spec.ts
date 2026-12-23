import type { PoolClient } from 'pg';
import type { DatabaseService } from '@app/database/database.service';
import type { StorageService } from '@app/storage/storage.service';
import { AssetValidationService } from './asset-validation.service';
import type { ClamAvScanner, ClamAvResult } from './clamav-scanner.service';
import type {
  EpubCheckRunner,
  EpubCheckReport,
} from './epubcheck-runner.service';

type QueryResultLike = { rows: unknown[]; rowCount: number };
type QueryFn = (
  text: string,
  values?: unknown[],
) => Promise<QueryResultLike>;

function cleanReport(
  overrides: Partial<EpubCheckReport> = {},
): EpubCheckReport {
  return {
    version: '5.1.0',
    findings: [],
    fatalCount: 0,
    errorCount: 0,
    warningCount: 0,
    valid: true,
    ...overrides,
  };
}

interface HarnessOptions {
  bookVersionId?: string | null;
  claimed?: boolean;
  clamavEnabled?: boolean;
  clamavResult?: ClamAvResult;
  epubcheckResult?: EpubCheckReport;
}

function makeHarness(options: HarnessOptions = {}) {
  const clientCalls: Array<{ sql: string; values: unknown[] }> = [];

  const clientQuery = jest.fn<ReturnType<QueryFn>, Parameters<QueryFn>>(
    (sql: string, values: unknown[] = []) => {
      clientCalls.push({ sql, values });
      if (sql.includes('UPDATE app_database.book_versions')) {
        return Promise.resolve({ rows: [], rowCount: 1 });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    },
  );
  const client = { query: clientQuery } as unknown as PoolClient;

  const poolQuery = jest.fn<ReturnType<QueryFn>, Parameters<QueryFn>>(
    (sql: string) => {
      if (sql.includes('FROM app_database.uploads')) {
        return Promise.resolve({
          rows: [
            {
              id: 'u1',
              s3_key: 'quarantine/u1.epub',
              type: 'EPUB',
              status: 'UPLOADED',
            },
          ],
          rowCount: 1,
        });
      }
      if (sql.includes('FROM app_database.book_versions')) {
        const id = options.bookVersionId ?? null;
        return Promise.resolve({
          rows: id ? [{ id }] : [],
          rowCount: id ? 1 : 0,
        });
      }
      if (sql.includes('UPDATE app_database.processing_jobs') && options.claimed) {
        return Promise.resolve({ rows: [{ id: 'existing' }], rowCount: 1 });
      }
      if (sql.includes('INSERT INTO app_database.processing_jobs')) {
        return Promise.resolve({ rows: [{ id: 'job-1' }], rowCount: 1 });
      }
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

  const download = jest
    .fn<Promise<void>, [string, string]>()
    .mockResolvedValue(undefined);
  const storage = {
    downloadToFile: download,
  } as unknown as StorageService;

  const clamavScan = jest
    .fn<Promise<ClamAvResult>, [string]>()
    .mockResolvedValue(
      options.clamavResult ?? { clean: true, raw: 'stream: OK' },
    );
  const clamav = {
    enabled: options.clamavEnabled ?? true,
    scanFile: clamavScan,
  } as unknown as ClamAvScanner;

  const epubRun = jest
    .fn<Promise<EpubCheckReport>, [string]>()
    .mockResolvedValue(options.epubcheckResult ?? cleanReport());
  const epubcheck = {
    enabled: true,
    run: epubRun,
  } as unknown as EpubCheckRunner;

  const service = new AssetValidationService(
    database,
    storage,
    clamav,
    epubcheck,
  );

  return {
    service,
    poolQuery,
    clientCalls,
    withTransaction,
    download,
    clamavScan,
    epubRun,
  };
}

function uploadStatusWrites(
  clientCalls: Array<{ sql: string; values: unknown[] }>,
): unknown[] {
  return clientCalls
    .filter((call) => call.sql.includes('UPDATE app_database.uploads'))
    .map((call) => call.values[1]);
}

describe('AssetValidationService', () => {
  it('does not rescan or insert a second job after losing a queue claim', async () => {
    const { service, download, poolQuery } = makeHarness();
    await expect(service.validateUpload('u1', { jobId: 'existing', bookVersionId: null }))
      .rejects.toThrow('no longer queued');
    expect(download).not.toHaveBeenCalled();
    const sql = poolQuery.mock.calls.map(([text]) => text).join(' ');
    expect(sql).toContain("WHERE id = $1 AND status = 'QUEUED'");
    expect(sql).not.toContain('INSERT INTO app_database.processing_jobs');
  });

  it('writes results for the queued version instead of an arbitrary version', async () => {
    const { service, clientCalls } = makeHarness({ claimed: true, bookVersionId: 'wrong' });
    const result = await service.validateUpload('u1', { jobId: 'existing', bookVersionId: 'correct' });
    expect(result).toMatchObject({ bookVersionId: 'correct', jobId: 'existing' });
    expect(clientCalls.find((c) => c.sql.includes('UPDATE app_database.book_versions'))?.values)
      .toEqual(['correct', 'PASS', 'u1']);
  });

  it('certifies a clean EPUB and updates upload + version + job', async () => {
    const { service, clientCalls, withTransaction, epubRun } =
      makeHarness({ bookVersionId: 'bv1' });

    const outcome = await service.validateUpload('u1');

    expect(outcome).toMatchObject({
      uploadId: 'u1',
      jobId: 'job-1',
      uploadStatus: 'CLEAN',
      versionState: 'PASS',
      bookVersionId: 'bv1',
    });
    expect(epubRun).toHaveBeenCalledTimes(1);
    expect(withTransaction).toHaveBeenCalled();
    expect(uploadStatusWrites(clientCalls)).toContain('CLEAN');
    expect(
      clientCalls.some(
        (c) =>
          c.sql.includes('UPDATE app_database.book_versions') &&
          c.values[1] === 'PASS',
      ),
    ).toBe(true);
    expect(
      clientCalls.filter((c) =>
        c.sql.includes('INSERT INTO app_database.validation_results'),
      ),
    ).toHaveLength(2);
    expect(
      clientCalls.some(
        (c) =>
          c.sql.includes('UPDATE app_database.processing_jobs') &&
          c.sql.includes("'SUCCEEDED'"),
      ),
    ).toBe(true);
  });

  it('marks a warnings-only EPUB clean with WARN version state', async () => {
    const { service } = makeHarness({
      epubcheckResult: cleanReport({ warningCount: 2 }),
    });

    const outcome = await service.validateUpload('u1');

    expect(outcome.uploadStatus).toBe('CLEAN');
    expect(outcome.versionState).toBe('WARN');
  });

  it('rejects an infected upload and skips EPUBCheck', async () => {
    const { service, clientCalls, epubRun } = makeHarness({
      bookVersionId: 'bv1',
      clamavResult: {
        clean: false,
        signature: 'Eicar-Test',
        raw: 'stream: Eicar-Test FOUND',
      },
    });

    const outcome = await service.validateUpload('u1');

    expect(outcome.uploadStatus).toBe('REJECTED');
    expect(outcome.reason).toBe('MALWARE');
    expect(epubRun).not.toHaveBeenCalled();
    expect(uploadStatusWrites(clientCalls)).toContain('REJECTED');
    expect(
      clientCalls.some(
        (c) =>
          c.sql.includes('UPDATE app_database.book_versions') &&
          c.values[1] === 'FAIL',
      ),
    ).toBe(true);
  });

  it('treats non-fatal EPUBCheck errors as advisory (clean + WARN)', async () => {
    const { service, clientCalls } = makeHarness({
      epubcheckResult: cleanReport({ valid: false, errorCount: 3 }),
    });

    const outcome = await service.validateUpload('u1');

    expect(outcome.uploadStatus).toBe('CLEAN');
    expect(outcome.versionState).toBe('WARN');
    expect(outcome.reason).toBeUndefined();
    expect(uploadStatusWrites(clientCalls)).toContain('CLEAN');
  });

  it('rejects an EPUB with EPUBCheck fatals', async () => {
    const { service, clientCalls } = makeHarness({
      epubcheckResult: cleanReport({ valid: false, fatalCount: 1 }),
    });

    const outcome = await service.validateUpload('u1');

    expect(outcome.uploadStatus).toBe('REJECTED');
    expect(outcome.reason).toBe('EPUBCHECK_ERRORS');
    expect(outcome.versionState).toBe('FAIL');
    expect(uploadStatusWrites(clientCalls)).toContain('REJECTED');
  });

  it('fails closed and marks the job failed when a scanner is unconfigured', async () => {
    const { service, clientCalls, download } = makeHarness({
      clamavEnabled: false,
    });

    await expect(service.validateUpload('u1')).rejects.toThrow(
      /ClamAV is not configured/,
    );

    expect(download).not.toHaveBeenCalled();
    expect(
      clientCalls.some(
        (c) =>
          c.sql.includes('UPDATE app_database.processing_jobs') &&
          c.sql.includes("'FAILED'"),
      ),
    ).toBe(true);
    expect(
      clientCalls.some(
        (c) =>
          c.sql.includes('UPDATE app_database.uploads') &&
          c.sql.includes("'FAILED'"),
      ),
    ).toBe(true);
  });
});
