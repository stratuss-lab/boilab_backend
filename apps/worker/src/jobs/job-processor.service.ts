import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DatabaseService } from '@app/database/database.service';
import { AssetValidationService } from '@app/epub/asset-validation.service';

interface QueuedJobRow {
  id: string;
  resource_id: string | null;
  resource_type: string | null;
}

/**
 * Drains the `processing_jobs` work queue. The admin "Validate" action enqueues
 * an ASSET_VALIDATION job (status QUEUED); this picks those up and runs the
 * asset-validation pipeline, transitioning the *same* job so the admin UI that
 * polls it sees the terminal status and results.
 */
@Injectable()
export class JobProcessorService {
  private readonly logger = new Logger(JobProcessorService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly validation: AssetValidationService,
  ) {}

  /** Process all currently-queued validation jobs once. Returns the count. */
  async drainOnce(batchSize = 10): Promise<number> {
    const queued = await this.database.query<QueuedJobRow>(
      `
        SELECT id, resource_id, resource_type
        FROM app_database.processing_jobs
        WHERE status = 'QUEUED' AND job_type = 'ASSET_VALIDATION'
          AND available_at <= statement_timestamp()
        ORDER BY created_at ASC, id
        LIMIT $1
      `,
      [batchSize],
    );

    for (const job of queued.rows) {
      const bookVersionId = job.resource_type === 'book_version' ? job.resource_id : null;
      const uploadId = job.resource_type === 'upload'
        ? job.resource_id
        : await this.uploadForVersion(bookVersionId);
      if (!uploadId) {
        await this.failJob(job.id, 'No source upload to validate.');
        continue;
      }
      try {
        const outcome = await this.validation.validateUpload(uploadId, {
          jobId: job.id,
          bookVersionId,
        });
        this.logger.log(
          JSON.stringify({
            event: 'validation_job_processed',
            jobId: job.id,
            uploadId,
            uploadStatus: outcome.uploadStatus,
            versionState: outcome.versionState,
          }),
        );
      } catch (error) {
        // Upload lookup happens before the claim. Never overwrite another worker's claim.
        if (error instanceof NotFoundException) {
          await this.failJob(job.id, 'Source upload not found.');
          continue;
        }
        this.logger.error(
          `Validation job ${job.id} failed: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
    }

    return queued.rows.length;
  }

  /** Poll the queue on an interval until the process is asked to stop. */
  async run(intervalMs = 3000): Promise<void> {
    this.logger.log(
      `Validation job processor started (polling every ${intervalMs}ms). Ctrl+C to stop.`,
    );
    let stopping = false;
    const stop = () => {
      stopping = true;
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);

    while (!stopping) {
      try {
        await this.drainOnce();
      } catch (error) {
        this.logger.error(
          `Queue poll failed: ${
            error instanceof Error ? error.message : 'unknown error'
          }`,
        );
      }
      await this.sleep(intervalMs);
    }

    this.logger.log('Validation job processor stopped.');
  }

  private async uploadForVersion(
    versionId: string | null,
  ): Promise<string | undefined> {
    if (!versionId) return undefined;
    const r = await this.database.query<{ source_upload_id: string | null }>(
      `SELECT source_upload_id FROM app_database.book_versions WHERE id = $1`,
      [versionId],
    );
    return r.rows[0]?.source_upload_id ?? undefined;
  }

  private async failJob(jobId: string, message: string): Promise<void> {
    await this.database.query(
      `
        UPDATE app_database.processing_jobs
        SET status = 'FAILED',
            error_code = 'VALIDATION_ERROR',
            error_message = $2,
            failed_at = now(),
            updated_at = now(),
            completed_at = now()
        WHERE id = $1 AND status = 'QUEUED' AND job_type = 'ASSET_VALIDATION'
      `,
      [jobId, message],
    );
    this.logger.error(`Validation job ${jobId}: ${message}`);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
