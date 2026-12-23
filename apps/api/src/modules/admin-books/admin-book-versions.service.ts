import { HttpStatus, Injectable } from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { StaffContextService } from '@app/auth/staff-context.service';
import { AuditService } from '@app/audit/audit.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { StorageService } from '@app/storage/storage.service';
import type { CreateVersionDto } from './dto/create-version.dto';
import type {
  CreateVersionResponseDto,
  PreviewResponseDto,
  ValidationResultDto,
  ValidationRunDetailDto,
  ValidationRunResponseDto,
  VersionDetailDto,
  VersionSummaryDto,
} from './dto/version-response.dto';

interface VersionRow extends QueryResultRow {
  id: string;
  version_label: string;
  status: string;
  validation_state: string;
  format: string;
  source_upload_id: string | null;
  changelog: string | null;
  activated_at: Date | null;
  published_at: Date | null;
  created_at: Date;
}

interface ResultRow extends QueryResultRow {
  validator: string;
  status: string;
  severity: string | null;
  message: string | null;
  created_at: Date;
}

interface JobRow extends QueryResultRow {
  id: string;
  job_type: string;
  status: string;
  resource_id: string | null;
  created_at: Date;
  completed_at: Date | null;
}

const PG_FK_VIOLATION = '23503';
const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class AdminBookVersionsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly staffContext: StaffContextService,
    private readonly storage: StorageService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async listVersions(
    auth: AuthUser,
    bookId: string,
  ): Promise<VersionSummaryDto[]> {
    await this.staffContext.resolve(auth);
    const result = await this.database.query<VersionRow>(
      `
        SELECT id, version_label, status, validation_state, format,
               source_upload_id, changelog, activated_at, published_at, created_at
        FROM app_database.book_versions
        WHERE book_id = $1
        ORDER BY created_at DESC
      `,
      [bookId],
    );
    return result.rows.map((row) => this.toSummary(row));
  }

  async createVersion(
    auth: AuthUser,
    bookId: string,
    dto: CreateVersionDto,
    key: string,
    requestId?: string,
  ): Promise<CreateVersionResponseDto> {
    const staff = await this.staffContext.resolve(auth);

    try {
      return await this.database.withTransaction(async (client) => {
        const claim = await this.idempotency.claimPost(client, {
          actorType: 'STAFF', actorId: staff.staffProfileId,
          route: '/api/v1/admin/books/:bookId/versions', key,
          payload: { bookId: bookId.toLowerCase(), body: dto },
        }, 201);
        if (claim.kind === 'replay') {
          const { id, versionLabel, status, validationState } = claim.body;
          if (typeof id !== 'string' || typeof versionLabel !== 'string' ||
              versionLabel !== dto.versionLabel.trim() ||
              typeof status !== 'string' || typeof validationState !== 'string') {
            throw new Error('Invalid stored version creation result.');
          }
          return { id, versionLabel, status, validationState };
        }

        await this.lockBook(client, bookId);
        const inserted = await client.query<VersionRow>(
          `
            INSERT INTO app_database.book_versions (
              book_id, version_label, changelog, source_upload_id, created_by_staff_id
            )
            VALUES ($1, $2, $3, $4, $5)
            RETURNING id, version_label, status, validation_state
          `,
          [
            bookId,
            dto.versionLabel.trim(),
            dto.changelog?.trim() ?? null,
            dto.sourceUploadId ?? null,
            staff.staffProfileId,
          ],
        );
        const version = inserted.rows[0];

        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: 'BOOK_VERSION_CREATED',
            resourceType: 'book_version',
            resourceId: version.id,
            requestId,
            metadata: { bookId, versionLabel: dto.versionLabel },
          },
          client,
        );

        const result = {
          id: version.id,
          versionLabel: version.version_label,
          status: version.status,
          validationState: version.validation_state,
        };
        await this.idempotency.completePost(client, claim.recordId, 201, result);
        return result;
      });
    } catch (error) {
      throw this.mapWriteError(error);
    }
  }

  async getVersion(
    auth: AuthUser,
    bookId: string,
    versionId: string,
  ): Promise<VersionDetailDto> {
    await this.staffContext.resolve(auth);

    const result = await this.database.query<VersionRow>(
      `
        SELECT id, version_label, status, validation_state, format,
               source_upload_id, changelog, activated_at, published_at, created_at
        FROM app_database.book_versions
        WHERE id = $1 AND book_id = $2
      `,
      [versionId, bookId],
    );
    const version = result.rows[0];
    if (!version) {
      throw this.notFound('Book version not found.');
    }

    const results = await this.database.query<ResultRow>(
      `
        SELECT validator, status, severity, message, created_at
        FROM app_database.validation_results
        WHERE book_version_id = $1
        ORDER BY created_at DESC
      `,
      [versionId],
    );

    return {
      ...this.toSummary(version),
      changelog: version.changelog,
      activatedAt: version.activated_at
        ? version.activated_at.toISOString()
        : null,
      publishedAt: version.published_at
        ? version.published_at.toISOString()
        : null,
      validationResults: results.rows.map((row) => this.toResult(row)),
    };
  }

  async triggerValidation(
    auth: AuthUser,
    bookId: string,
    versionId: string,
    key: string,
    requestId?: string,
  ): Promise<ValidationRunResponseDto> {
    const staff = await this.staffContext.resolve(auth);

    try {
      return await this.database.withTransaction(async (client) => {
        const claim = await this.idempotency.claimPost(client, {
          actorType: 'STAFF', actorId: staff.staffProfileId,
          route: '/api/v1/admin/books/:bookId/validation-runs', key,
          payload: { bookId: bookId.toLowerCase(), versionId: versionId.toLowerCase() },
        }, 202);
        if (claim.kind === 'replay') {
          const { jobId, status } = claim.body;
          if (typeof jobId !== 'string' || status !== 'QUEUED') {
            throw new Error('Invalid stored validation result.');
          }
          return { jobId, status };
        }

        const uploadId = await this.loadSourceUploadId(client, bookId, versionId);
        const job = await client.query<{ id: string }>(
          `
            INSERT INTO app_database.processing_jobs (
              job_type, status, resource_type, resource_id,
              requested_by_staff_id, dedupe_key, payload
            )
            VALUES (
              'ASSET_VALIDATION', 'QUEUED', 'book_version', $1, $2, $3,
              jsonb_build_object('versionId', $4::text, 'uploadId', $5::text)
            )
            RETURNING id
          `,
          [
            versionId,
            staff.staffProfileId,
            versionId.toLowerCase(),
            versionId,
            uploadId,
          ],
        );
        const jobId = job.rows[0].id;

        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: 'BOOK_VERSION_VALIDATION_REQUESTED',
            resourceType: 'book_version',
            resourceId: versionId,
            requestId,
            metadata: { jobId },
          },
          client,
        );

        const result = { jobId, status: 'QUEUED' };
        await this.idempotency.completePost(client, claim.recordId, 202, result);
        return result;
      });
    } catch (error) {
      if (this.pgCode(error) === PG_UNIQUE_VIOLATION) {
        throw new ApiException(
          ErrorCodes.Conflict,
          'A validation run is already queued or running for this version.',
          HttpStatus.CONFLICT,
        );
      }
      throw error;
    }
  }

  async getValidationRun(
    auth: AuthUser,
    bookId: string,
    jobId: string,
  ): Promise<ValidationRunDetailDto> {
    await this.staffContext.resolve(auth);

    const jobResult = await this.database.query<JobRow>(
      `
        SELECT pj.id, pj.job_type, pj.status, pj.resource_id,
               pj.created_at, pj.completed_at
        FROM app_database.processing_jobs pj
        JOIN app_database.book_versions bv
          ON bv.id = pj.resource_id AND bv.book_id = $2
        WHERE pj.id = $1 AND pj.resource_type = 'book_version'
      `,
      [jobId, bookId],
    );
    const job = jobResult.rows[0];
    if (!job) {
      throw this.notFound('Validation run not found.');
    }

    const results = await this.database.query<ResultRow>(
      `
        SELECT validator, status, severity, message, created_at
        FROM app_database.validation_results
        WHERE processing_job_id = $1
        ORDER BY created_at DESC
      `,
      [jobId],
    );

    return {
      jobId: job.id,
      jobType: job.job_type,
      status: job.status,
      resourceId: job.resource_id,
      results: results.rows.map((row) => this.toResult(row)),
      createdAt: job.created_at.toISOString(),
      completedAt: job.completed_at
        ? job.completed_at.toISOString()
        : null,
    };
  }

  async getPreview(
    auth: AuthUser,
    bookId: string,
    requestId?: string,
  ): Promise<PreviewResponseDto> {
    const staff = await this.staffContext.resolve(auth);

    const fileResult = await this.database.query<{
      id: string;
      s3_key: string;
    }>(
      `
        SELECT id, s3_key
        FROM app_database.book_files
        WHERE book_id = $1 AND role = 'EPUB' AND status = 'ACTIVE'
        ORDER BY is_primary DESC, created_at DESC
        LIMIT 1
      `,
      [bookId],
    );
    const file = fileResult.rows[0];
    if (!file) {
      throw this.notFound('No EPUB asset available to preview.');
    }

    const signed = await this.storage.createProtectedContentUrl(
      file.s3_key,
    );

    await this.audit.record({
      actorType: 'STAFF',
      actorStaffProfileId: staff.staffProfileId,
      action: 'BOOK_PREVIEW_ACCESSED',
      resourceType: 'book',
      resourceId: bookId,
      requestId,
      metadata: { bookFileId: file.id, delivery: signed.delivery },
    });

    return {
      bookFileId: file.id,
      url: signed.url,
      expiresAt: signed.expiresAt,
      delivery: signed.delivery,
    };
  }

  private async loadSourceUploadId(
    client: PoolClient,
    bookId: string,
    versionId: string,
  ): Promise<string> {
    const versionResult = await client.query<{
      source_upload_id: string | null;
    }>(
      `
        SELECT source_upload_id
        FROM app_database.book_versions
        WHERE id = $1 AND book_id = $2 FOR SHARE
      `,
      [versionId, bookId],
    );
    const version = versionResult.rows[0];
    if (!version) {
      throw this.notFound('Book version not found.');
    }
    if (!version.source_upload_id) {
      throw new ApiException(
        ErrorCodes.ValidationFailed,
        'Version has no source upload to validate.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    return version.source_upload_id;
  }

  private async lockBook(client: PoolClient, bookId: string): Promise<void> {
    const result = await client.query<{ id: string }>(
      'SELECT id FROM app_database.books WHERE id = $1 FOR KEY SHARE',
      [bookId],
    );
    if (!result.rows[0]) {
      throw this.notFound('Book not found.');
    }
  }

  private toSummary(row: VersionRow): VersionSummaryDto {
    return {
      id: row.id,
      versionLabel: row.version_label,
      status: row.status,
      validationState: row.validation_state,
      format: row.format,
      sourceUploadId: row.source_upload_id,
      createdAt: row.created_at.toISOString(),
    };
  }

  private toResult(row: ResultRow): ValidationResultDto {
    return {
      validator: row.validator,
      status: row.status,
      severity: row.severity,
      message: row.message,
      createdAt: row.created_at.toISOString(),
    };
  }

  private notFound(message: string): ApiException {
    return new ApiException(
      ErrorCodes.NotFound,
      message,
      HttpStatus.NOT_FOUND,
    );
  }

  private pgCode(error: unknown): string | undefined {
    return typeof error === 'object' &&
      error !== null &&
      'code' in error
      ? String(error.code)
      : undefined;
  }

  private mapWriteError(error: unknown): ApiException {
    if (error instanceof ApiException) {
      return error;
    }
    const code = this.pgCode(error);
    if (code === PG_FK_VIOLATION) {
      return new ApiException(
        ErrorCodes.ValidationFailed,
        'Referenced upload does not exist.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    if (code === PG_UNIQUE_VIOLATION) {
      return new ApiException(
        ErrorCodes.Conflict,
        'A version with this label already exists for the book.',
        HttpStatus.CONFLICT,
      );
    }
    throw error;
  }
}
