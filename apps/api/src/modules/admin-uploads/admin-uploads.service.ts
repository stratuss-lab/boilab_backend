import { randomUUID } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { StaffContextService } from '@app/auth/staff-context.service';
import { AuditService } from '@app/audit/audit.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { DatabaseService } from '@app/database/database.service';
import { StorageService } from '@app/storage/storage.service';
import type { CompleteUploadDto } from './dto/complete-upload.dto';
import {
  type CreateUploadDto,
  type UploadType,
} from './dto/create-upload.dto';
import type {
  CompleteUploadResponseDto,
  CreateUploadResponseDto,
  UploadResponseDto,
} from './dto/upload-response.dto';

const ALLOWED_CONTENT_TYPES: Record<UploadType, readonly string[]> = {
  EPUB: ['application/epub+zip'],
  COVER: ['image/jpeg', 'image/png', 'image/webp'],
  ASSET: ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'],
};

const MAX_BYTES_BY_TYPE: Record<UploadType, number> = {
  EPUB: 209_715_200, // 200 MB
  COVER: 10_485_760, // 10 MB
  ASSET: 52_428_800, // 50 MB
};

const COMPLETABLE_STATUSES = ['CREATED', 'UPLOADING', 'UPLOADED'];
const ABORTABLE_STATUSES = ['CREATED', 'UPLOADING', 'UPLOADED', 'FAILED'];

interface UploadRow extends QueryResultRow {
  id: string;
  type: string;
  file_name: string;
  content_type: string;
  size_bytes: string;
  checksum_sha256: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
}

interface IdRow extends QueryResultRow {
  id: string;
}

interface StatusRow extends QueryResultRow {
  status: string;
}

@Injectable()
export class AdminUploadsService {
  constructor(
    private readonly database: DatabaseService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly staffContext: StaffContextService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async createUpload(
    auth: AuthUser,
    dto: CreateUploadDto,
    key: string,
    requestId?: string,
  ): Promise<CreateUploadResponseDto> {
    const staff = await this.staffContext.resolve(auth);
    this.assertContentPolicy(dto);

    return this.database.withTransaction(async (client) => {
      const claim = await this.idempotency.claimCreate(client, {
        actorType: 'STAFF',
        actorId: staff.staffProfileId,
        route: '/api/v1/admin/uploads',
        key,
        payload: dto,
      });
      if (claim.kind === 'replay') {
        return this.replayUpload(client, staff.staffProfileId, claim.resourceId, dto);
      }

      const objectKey = `quarantine/${dto.type.toLowerCase()}/${randomUUID()}/${dto.fileName}`;
      const presigned = await this.storage.createUploadUrl({
        key: objectKey,
        contentType: dto.contentType,
      });
      const inserted = await client.query<IdRow>(
        `
          INSERT INTO app_database.uploads (
            created_by_staff_id,
            type,
            file_name,
            content_type,
            size_bytes,
            checksum_sha256,
            s3_bucket,
            s3_key,
            presign_expires_at,
            status
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'UPLOADING')
          RETURNING id
        `,
        [
          staff.staffProfileId,
          dto.type,
          dto.fileName,
          dto.contentType,
          dto.sizeBytes,
          dto.checksumSha256 ?? null,
          this.storage.privateBucket,
          objectKey,
          presigned.expiresAt,
        ],
      );

      const id = inserted.rows[0].id;

      await this.audit.record(
        {
          actorType: 'STAFF',
          actorStaffProfileId: staff.staffProfileId,
          action: 'UPLOAD_CREATED',
          resourceType: 'upload',
          resourceId: id,
          requestId,
          metadata: { type: dto.type, fileName: dto.fileName },
        },
        client,
      );

      await this.idempotency.completeCreate(client, claim.recordId, id);
      return { uploadId: id, url: presigned.url, expiresAt: presigned.expiresAt };
    });
  }

  private async replayUpload(
    client: PoolClient,
    staffId: string,
    uploadId: string,
    dto: CreateUploadDto,
  ): Promise<CreateUploadResponseDto> {
    // Serialize the eligibility check with complete and abort. Never persist a signed URL.
    const result = await client.query<{
      s3_key: string;
      presign_expires_at: Date | null;
    }>(
      `SELECT s3_key, presign_expires_at FROM app_database.uploads
       WHERE id = $1 AND created_by_staff_id = $2 AND status = 'UPLOADING'
         AND s3_bucket = $3 AND type = $4 AND content_type = $5 AND file_name = $6
         AND completed_at IS NULL AND aborted_at IS NULL
         AND presign_expires_at > clock_timestamp()
       FOR UPDATE`,
      [uploadId, staffId, this.storage.privateBucket, dto.type, dto.contentType, dto.fileName],
    );
    const row = result.rows[0];
    const parts = row?.s3_key.split('/');
    if (!row?.presign_expires_at || !parts || parts.length !== 4 ||
        parts[0] !== 'quarantine' || parts[1] !== dto.type.toLowerCase() ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(parts[2]) ||
        parts[3] !== dto.fileName) {
      throw new ApiException(
        ErrorCodes.Conflict,
        'Upload no longer available for writing. Check its status before starting a new upload.',
        HttpStatus.CONFLICT,
      );
    }
    const signed = await this.storage.createUploadUrl({
      key: row.s3_key,
      contentType: dto.contentType,
      notAfter: row.presign_expires_at,
    });
    return { uploadId, url: signed.url, expiresAt: signed.expiresAt };
  }

  async getUpload(
    auth: AuthUser,
    uploadId: string,
  ): Promise<UploadResponseDto> {
    await this.staffContext.resolve(auth);

    const result = await this.database.query<UploadRow>(
      `
        SELECT
          id, type, file_name, content_type, size_bytes,
          checksum_sha256, status, created_at, updated_at
        FROM app_database.uploads
        WHERE id = $1
      `,
      [uploadId],
    );

    const row = result.rows[0];

    if (!row) {
      throw new ApiException(
        ErrorCodes.NotFound,
        'Upload not found.',
        HttpStatus.NOT_FOUND,
      );
    }

    return this.toResponse(row);
  }

  async completeUpload(
    auth: AuthUser,
    uploadId: string,
    dto: CompleteUploadDto,
    key: string,
    requestId?: string,
  ): Promise<CompleteUploadResponseDto> {
    const staff = await this.staffContext.resolve(auth);

    return this.database.withTransaction(async (client) => {
      const claim = await this.idempotency.claimPost(client, {
        actorType: 'STAFF', actorId: staff.staffProfileId,
        route: '/api/v1/admin/uploads/:uploadId/complete', key,
        payload: { uploadId: uploadId.toLowerCase(), body: dto },
      }, 202);
      if (claim.kind === 'replay') {
        const { uploadId: originalId, jobId, status } = claim.body;
        if (typeof originalId !== 'string' || originalId.toLowerCase() !== uploadId.toLowerCase() ||
            typeof jobId !== 'string' || status !== 'PROCESSING') {
          throw new Error('Invalid stored upload completion result.');
        }
        return { uploadId: originalId, jobId, status };
      }

      const current = await this.lockUpload(client, uploadId);

      if (!COMPLETABLE_STATUSES.includes(current.status)) {
        throw new ApiException(
          ErrorCodes.Conflict,
          `Upload cannot be completed from status ${current.status}.`,
          HttpStatus.CONFLICT,
        );
      }

      await client.query(
        `
          UPDATE app_database.uploads
          SET status = 'PROCESSING',
              completed_at = now(),
              etag = COALESCE($2, etag),
              checksum_sha256 = COALESCE($3, checksum_sha256),
              updated_at = now()
          WHERE id = $1
        `,
        [uploadId, dto.etag ?? null, dto.checksumSha256 ?? null],
      );

      const job = await client.query<IdRow>(
        `
          INSERT INTO app_database.processing_jobs (
            job_type,
            status,
            resource_type,
            resource_id,
            requested_by_staff_id,
            dedupe_key,
            payload
          )
          VALUES (
            'ASSET_VALIDATION', 'QUEUED', 'upload', $1, $2, $3, '{}'::jsonb
          )
          RETURNING id
        `,
        [uploadId, staff.staffProfileId, uploadId],
      );

      const jobId = job.rows[0].id;

      await this.audit.record(
        {
          actorType: 'STAFF',
          actorStaffProfileId: staff.staffProfileId,
          action: 'UPLOAD_COMPLETED',
          resourceType: 'upload',
          resourceId: uploadId,
          requestId,
          metadata: { jobId },
        },
        client,
      );

      const result = { uploadId, jobId, status: 'PROCESSING' };
      await this.idempotency.completePost(client, claim.recordId, 202, result);
      return result;
    });
  }

  async abortUpload(
    auth: AuthUser,
    uploadId: string,
    requestId?: string,
  ): Promise<void> {
    const staff = await this.staffContext.resolve(auth);

    await this.database.withTransaction(async (client) => {
      const current = await this.lockUpload(client, uploadId);

      if (current.status === 'ABORTED') {
        return;
      }

      if (!ABORTABLE_STATUSES.includes(current.status)) {
        throw new ApiException(
          ErrorCodes.Conflict,
          `Upload cannot be aborted from status ${current.status}.`,
          HttpStatus.CONFLICT,
        );
      }

      await client.query(
        `
          UPDATE app_database.uploads
          SET status = 'ABORTED', aborted_at = now(), updated_at = now()
          WHERE id = $1
        `,
        [uploadId],
      );

      await this.audit.record(
        {
          actorType: 'STAFF',
          actorStaffProfileId: staff.staffProfileId,
          action: 'UPLOAD_ABORTED',
          resourceType: 'upload',
          resourceId: uploadId,
          requestId,
        },
        client,
      );
    });
  }

  private async lockUpload(
    client: PoolClient,
    uploadId: string,
  ): Promise<StatusRow> {
    const result = await client.query<StatusRow>(
      `
        SELECT status
        FROM app_database.uploads
        WHERE id = $1
        FOR UPDATE
      `,
      [uploadId],
    );

    const row = result.rows[0];

    if (!row) {
      throw new ApiException(
        ErrorCodes.NotFound,
        'Upload not found.',
        HttpStatus.NOT_FOUND,
      );
    }

    return row;
  }

  private assertContentPolicy(dto: CreateUploadDto): void {
    if (!ALLOWED_CONTENT_TYPES[dto.type].includes(dto.contentType)) {
      throw new ApiException(
        ErrorCodes.ValidationFailed,
        `contentType ${dto.contentType} is not allowed for ${dto.type}.`,
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    if (dto.sizeBytes > MAX_BYTES_BY_TYPE[dto.type]) {
      throw new ApiException(
        ErrorCodes.ValidationFailed,
        `sizeBytes exceeds the limit for ${dto.type}.`,
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
  }

  private toResponse(row: UploadRow): UploadResponseDto {
    return {
      id: row.id,
      type: row.type,
      fileName: row.file_name,
      contentType: row.content_type,
      sizeBytes: Number(row.size_bytes),
      status: row.status,
      checksumSha256: row.checksum_sha256,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }
}
