import type { DatabaseService } from '@app/database/database.service';
import type { AssetValidationService } from '@app/epub/asset-validation.service';
import { JobProcessorService } from './job-processor.service';

describe('JobProcessorService', () => {
  function harness(resourceType: string, sourceId?: string) {
    const query = jest.fn((sql: string, _values?: unknown[]) => {
      if (sql.includes('FROM app_database.processing_jobs')) {
        return Promise.resolve({ rows: [{
          id: 'job', resource_type: resourceType, resource_id: 'target',
          payload: { uploadId: 'stale' },
        }] });
      }
      return Promise.resolve({ rows: sourceId ? [{ source_upload_id: sourceId }] : [] });
    });
    const validateUpload = jest.fn().mockResolvedValue({ uploadStatus: 'CLEAN', versionState: 'PASS' });
    const service = new JobProcessorService(
      { query } as unknown as DatabaseService,
      { validateUpload } as unknown as AssetValidationService,
    );
    return { service, validateUpload, query };
  }

  it('uses the upload resource directly and does not change a version', async () => {
    const { service, validateUpload, query } = harness('upload');
    expect(await service.drainOnce()).toBe(1);
    expect(query).toHaveBeenCalledTimes(1);
    expect(validateUpload).toHaveBeenCalledWith('target', { jobId: 'job', bookVersionId: null });
  });

  it('resolves the source of the queued book version', async () => {
    const { service, validateUpload } = harness('book_version', 'source');
    await service.drainOnce();
    expect(validateUpload).toHaveBeenCalledWith('source', { jobId: 'job', bookVersionId: 'target' });
  });

  it('only fails still-queued jobs when a source is missing', async () => {
    const { service, validateUpload, query } = harness('book_version');
    await service.drainOnce();
    expect(validateUpload).not.toHaveBeenCalled();
    expect(query.mock.calls.at(-1)?.[0]).toContain("WHERE id = $1 AND status = 'QUEUED'");
  });
});
