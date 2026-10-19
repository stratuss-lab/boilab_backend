import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { DatabaseService } from '@app/database/database.service';
import { StorageService } from '@app/storage/storage.service';
import { ClamAvScanner, type ClamAvResult } from './clamav-scanner.service';
import {
  EpubCheckRunner,
  type EpubCheckReport,
} from './epubcheck-runner.service';

type UploadStatus = 'CLEAN' | 'REJECTED';
type VersionValidationState = 'PASS' | 'WARN' | 'FAIL';
type ValidationResultStatus = 'PASS' | 'WARN' | 'FAIL';
type ValidationSeverity = 'INFO' | 'WARN' | 'ERROR' | 'CRITICAL';

export type AssetValidationReason = 'MALWARE' | 'EPUBCHECK_ERRORS';

export interface AssetValidationOutcome {
  uploadId: string;
  jobId: string;
  uploadStatus: UploadStatus;
  versionState: VersionValidationState;
  bookVersionId: string | null;
  reason?: AssetValidationReason;
  clamav: ClamAvResult;
  epubcheck?: EpubCheckReport;
}

interface UploadRow extends QueryResultRow {
  id: string;
  s3_key: string;
  type: string;
  status: string;
}

interface InsertedRow extends QueryResultRow {
  id: string;
}

interface ValidationResultRecord {
  validator: 'CLAMAV' | 'EPUBCHECK';
  validatorVersion: string | null;
  status: ValidationResultStatus;
  severity: ValidationSeverity;
  code: string | null;
  message: string | null;
  location: string | null;
  details: unknown;
}

/**
 * Asset validation pipeline for an uploaded EPUB:
 * download from the private bucket -> ClamAV malware scan -> EPUBCheck
 * structural validation -> persist validation_results, processing_jobs and
 * book_versions.validation_state.
 *
 * Fails closed: if a scanner is not configured the asset is never certified clean.
 */
@Injectable()
export class AssetValidationService {
  private readonly logger = new Logger(AssetValidationService.name);

  constructor(
    private readonly database: DatabaseService,
    private readonly storage: StorageService,
    private readonly clamav: ClamAvScanner,
    private readonly epubcheck: EpubCheckRunner,
  ) {}

  async validateUpload(
    uploadId: string,
  ): Promise<AssetValidationOutcome> {
    const upload = await this.loadUpload(uploadId);
    const bookVersionId = await this.findBookVersionId(uploadId);
    const jobId = await this.startJob(uploadId);

    const tempPath = join(
      tmpdir(),
      `asset-${uploadId}-${randomUUID()}.epub`,
    );

    try {
      this.assertScannersReady();

      await this.storage.downloadToFile(upload.s3_key, tempPath);

      const outcome = await this.runScanners(
        upload,
        jobId,
        bookVersionId,
        tempPath,
      );

      await this.persistOutcome(outcome);
      return outcome;
    } catch (error) {
      await this.failJob(jobId, uploadId, error);
      throw error;
    } finally {
      await rm(tempPath, { force: true }).catch(() => undefined);
    }
  }

  private async runScanners(
    upload: UploadRow,
    jobId: string,
    bookVersionId: string | null,
    filePath: string,
  ): Promise<AssetValidationOutcome> {
    const clamav = await this.clamav.scanFile(filePath);

    if (!clamav.clean) {
      return {
        uploadId: upload.id,
        jobId,
        bookVersionId,
        uploadStatus: 'REJECTED',
        versionState: 'FAIL',
        reason: 'MALWARE',
        clamav,
      };
    }

    const epubcheck = await this.epubcheck.run(filePath);

    if (!epubcheck.valid) {
      return {
        uploadId: upload.id,
        jobId,
        bookVersionId,
        uploadStatus: 'REJECTED',
        versionState: 'FAIL',
        reason: 'EPUBCHECK_ERRORS',
        clamav,
        epubcheck,
      };
    }

    return {
      uploadId: upload.id,
      jobId,
      bookVersionId,
      uploadStatus: 'CLEAN',
      versionState: epubcheck.warningCount > 0 ? 'WARN' : 'PASS',
      clamav,
      epubcheck,
    };
  }

  private assertScannersReady(): void {
    if (!this.clamav.enabled) {
      throw new Error(
        'ClamAV is not configured; refusing to certify asset.',
      );
    }
    if (!this.epubcheck.enabled) {
      throw new Error(
        'EPUBCheck is not configured; refusing to certify asset.',
      );
    }
  }

  private async loadUpload(uploadId: string): Promise<UploadRow> {
    const result = await this.database.query<UploadRow>(
      `
        SELECT id, s3_key, type, status
        FROM app_database.uploads
        WHERE id = $1
      `,
      [uploadId],
    );

    const upload = result.rows[0];

    if (!upload) {
      throw new NotFoundException('Upload not found.');
    }

    return upload;
  }

  private async findBookVersionId(
    uploadId: string,
  ): Promise<string | null> {
    const result = await this.database.query<InsertedRow>(
      `
        SELECT id
        FROM app_database.book_versions
        WHERE source_upload_id = $1
        LIMIT 1
      `,
      [uploadId],
    );

    return result.rows[0]?.id ?? null;
  }

  private async startJob(uploadId: string): Promise<string> {
    const result = await this.database.query<InsertedRow>(
      `
        INSERT INTO app_database.processing_jobs (
          job_type,
          status,
          resource_type,
          resource_id,
          attempt_count,
          started_at
        )
        VALUES ('ASSET_VALIDATION', 'RUNNING', 'upload', $1, 1, now())
        RETURNING id
      `,
      [uploadId],
    );

    return result.rows[0].id;
  }

  private async failJob(
    jobId: string,
    uploadId: string,
    error: unknown,
  ): Promise<void> {
    const message =
      error instanceof Error ? error.message : 'Unknown error';

    this.logger.error(
      `Asset validation failed for upload ${uploadId}: ${message}`,
    );

    await this.database.withTransaction(async (client) => {
      await client.query(
        `
          UPDATE app_database.processing_jobs
          SET status = 'FAILED',
              error_code = 'VALIDATION_ERROR',
              error_message = $2,
              failed_at = now(),
              updated_at = now()
          WHERE id = $1
        `,
        [jobId, message],
      );

      await client.query(
        `
          UPDATE app_database.uploads
          SET status = 'FAILED', updated_at = now()
          WHERE id = $1
        `,
        [uploadId],
      );
    });
  }

  private async persistOutcome(
    outcome: AssetValidationOutcome,
  ): Promise<void> {
    const records = this.buildRecords(outcome);

    await this.database.withTransaction(async (client) => {
      for (const record of records) {
        await this.insertValidationResult(
          client,
          outcome,
          record,
        );
      }

      await client.query(
        `
          UPDATE app_database.uploads
          SET status = $2, updated_at = now()
          WHERE id = $1
        `,
        [outcome.uploadId, outcome.uploadStatus],
      );

      if (outcome.bookVersionId) {
        await client.query(
          `
            UPDATE app_database.book_versions
            SET validation_state = $2, updated_at = now()
            WHERE id = $1
          `,
          [outcome.bookVersionId, outcome.versionState],
        );
      }

      await client.query(
        `
          UPDATE app_database.processing_jobs
          SET status = 'SUCCEEDED',
              completed_at = now(),
              result = $2::jsonb,
              updated_at = now()
          WHERE id = $1
        `,
        [
          outcome.jobId,
          JSON.stringify({
            uploadStatus: outcome.uploadStatus,
            versionState: outcome.versionState,
            reason: outcome.reason ?? null,
            clamav: {
              clean: outcome.clamav.clean,
              signature: outcome.clamav.signature ?? null,
            },
            epubcheck: outcome.epubcheck
              ? {
                  version: outcome.epubcheck.version,
                  fatalCount: outcome.epubcheck.fatalCount,
                  errorCount: outcome.epubcheck.errorCount,
                  warningCount: outcome.epubcheck.warningCount,
                }
              : null,
          }),
        ],
      );
    });
  }

  private async insertValidationResult(
    client: PoolClient,
    outcome: AssetValidationOutcome,
    record: ValidationResultRecord,
  ): Promise<void> {
    await client.query(
      `
        INSERT INTO app_database.validation_results (
          processing_job_id,
          upload_id,
          book_version_id,
          validator,
          validator_version,
          status,
          severity,
          code,
          message,
          location,
          details
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
      `,
      [
        outcome.jobId,
        outcome.uploadId,
        outcome.bookVersionId,
        record.validator,
        record.validatorVersion,
        record.status,
        record.severity,
        record.code,
        record.message,
        record.location,
        JSON.stringify(record.details ?? {}),
      ],
    );
  }

  private buildRecords(
    outcome: AssetValidationOutcome,
  ): ValidationResultRecord[] {
    const records: ValidationResultRecord[] = [
      {
        validator: 'CLAMAV',
        validatorVersion: null,
        status: outcome.clamav.clean ? 'PASS' : 'FAIL',
        severity: outcome.clamav.clean ? 'INFO' : 'CRITICAL',
        code: outcome.clamav.signature ?? null,
        message: outcome.clamav.clean
          ? 'No malware detected.'
          : `Malware detected: ${outcome.clamav.signature ?? 'unknown'}`,
        location: null,
        details: { raw: outcome.clamav.raw },
      },
    ];

    if (outcome.epubcheck) {
      const report = outcome.epubcheck;
      records.push({
        validator: 'EPUBCHECK',
        validatorVersion: report.version,
        status: this.epubStatus(report),
        severity: this.epubSeverity(report),
        code: report.findings.find(
          (finding) =>
            finding.severity === 'FATAL' ||
            finding.severity === 'ERROR',
        )?.id ?? null,
        message: `EPUBCheck: ${report.fatalCount} fatal, ${report.errorCount} error, ${report.warningCount} warning.`,
        location: null,
        details: {
          version: report.version,
          fatalCount: report.fatalCount,
          errorCount: report.errorCount,
          warningCount: report.warningCount,
          findings: report.findings,
        },
      });
    }

    return records;
  }

  private epubStatus(report: EpubCheckReport): ValidationResultStatus {
    if (!report.valid) {
      return 'FAIL';
    }
    return report.warningCount > 0 ? 'WARN' : 'PASS';
  }

  private epubSeverity(report: EpubCheckReport): ValidationSeverity {
    if (report.fatalCount > 0) {
      return 'CRITICAL';
    }
    if (report.errorCount > 0) {
      return 'ERROR';
    }
    if (report.warningCount > 0) {
      return 'WARN';
    }
    return 'INFO';
  }
}
