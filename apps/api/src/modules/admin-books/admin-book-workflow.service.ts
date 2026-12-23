import { HttpStatus, Injectable } from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { StaffContextService } from '@app/auth/staff-context.service';
import { AuditService } from '@app/audit/audit.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { DatabaseService } from '@app/database/database.service';
import { OutboxService } from '@app/domain-events/outbox.service';
import type {
  ArchiveBookDto,
  PublishBookDto,
  UnpublishBookDto,
  WorkflowResponseDto,
} from './dto/workflow.dto';

interface BookStateRow extends QueryResultRow {
  status: string;
  current_version_id: string | null;
}

interface RevisionRow extends QueryResultRow {
  revision: number;
  current_version_id: string | null;
}

const PUBLISHABLE_VALIDATION_STATES = ['PASS', 'WARN'];

@Injectable()
export class AdminBookWorkflowService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly staffContext: StaffContextService,
    private readonly outbox: OutboxService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async publish(
    auth: AuthUser,
    bookId: string,
    dto: PublishBookDto,
    key: string,
    requestId?: string,
  ): Promise<WorkflowResponseDto> {
    const staff = await this.staffContext.resolve(auth);

    return this.database.withTransaction(async (client) => {
      const claim = await this.idempotency.claimPost(client, {
        actorType: 'STAFF', actorId: staff.staffProfileId,
        route: '/api/v1/admin/books/:bookId/publish', key,
        payload: { bookId: bookId.toLowerCase(), body: dto },
      }, 200);
      if (claim.kind === 'replay') {
        const { bookId: originalId, status, currentVersionId, revision } = claim.body;
        if (typeof originalId !== 'string' || originalId.toLowerCase() !== bookId.toLowerCase() ||
            status !== 'PUBLISHED' || typeof currentVersionId !== 'string' ||
            typeof revision !== 'number') {
          throw new Error('Invalid stored book publish result.');
        }
        return { bookId: originalId, status, currentVersionId, revision };
      }

      const book = await this.lockBook(client, bookId);

      if (book.status === 'ARCHIVED') {
        throw this.conflict('Archived books must be restored before publishing.');
      }
      if (book.status === 'PUBLISHED') {
        throw this.conflict('Book is already published.');
      }

      const versionId = dto.versionId ?? book.current_version_id;
      if (!versionId) {
        throw new ApiException(
          ErrorCodes.ValidationFailed,
          'No version specified and the book has no current version.',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }

      const versionResult = await client.query<{
        validation_state: string;
      }>(
        `
          SELECT validation_state
          FROM app_database.book_versions
          WHERE id = $1 AND book_id = $2
          FOR UPDATE
        `,
        [versionId, bookId],
      );
      const version = versionResult.rows[0];
      if (!version) {
        throw new ApiException(
          ErrorCodes.ValidationFailed,
          'Version does not belong to this book.',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      if (
        !PUBLISHABLE_VALIDATION_STATES.includes(version.validation_state)
      ) {
        throw this.conflict(
          `Version is not validated (state: ${version.validation_state}).`,
        );
      }

      const updated = await client.query<RevisionRow>(
        `
          UPDATE app_database.books
          SET status = 'PUBLISHED',
              published_at = COALESCE(published_at, now()),
              current_version_id = $2,
              updated_by_staff_id = $3,
              revision = revision + 1,
              updated_at = now()
          WHERE id = $1
          RETURNING revision, current_version_id
        `,
        [bookId, versionId, staff.staffProfileId],
      );

      await client.query(
        `
          UPDATE app_database.book_versions
          SET status = 'ACTIVE',
              activated_at = now(),
              published_at = COALESCE(published_at, now()),
              updated_at = now()
          WHERE id = $1
        `,
        [versionId],
      );

      await this.insertWorkflowHistory(client, {
        bookId,
        workflowType: 'PUBLISH',
        fromStatus: book.status,
        toStatus: 'PUBLISHED',
        staffProfileId: staff.staffProfileId,
        requestId,
      });

      await this.outbox.enqueueInTransaction(
        {
          aggregateType: 'book',
          aggregateId: bookId,
          eventType: 'BOOK_PUBLISHED',
          payload: { bookId, versionId },
        },
        client,
      );

      await this.audit.record(
        {
          actorType: 'STAFF',
          actorStaffProfileId: staff.staffProfileId,
          action: 'BOOK_PUBLISHED',
          resourceType: 'book',
          resourceId: bookId,
          requestId,
          metadata: { versionId },
        },
        client,
      );

      const result = {
        bookId,
        status: 'PUBLISHED',
        currentVersionId: updated.rows[0].current_version_id,
        revision: updated.rows[0].revision,
      };
      await this.idempotency.completePost(client, claim.recordId, 200, result);
      return result;
    });
  }

  async unpublish(
    auth: AuthUser,
    bookId: string,
    dto: UnpublishBookDto,
    requestId?: string,
  ): Promise<WorkflowResponseDto> {
    const staff = await this.staffContext.resolve(auth);

    return this.database.withTransaction(async (client) => {
      const book = await this.lockBook(client, bookId);
      if (book.status !== 'PUBLISHED') {
        throw this.conflict('Only a published book can be unpublished.');
      }

      const updated = await client.query<RevisionRow>(
        `
          UPDATE app_database.books
          SET status = 'UNPUBLISHED',
              unpublished_at = now(),
              updated_by_staff_id = $2,
              revision = revision + 1,
              updated_at = now()
          WHERE id = $1
          RETURNING revision, current_version_id
        `,
        [bookId, staff.staffProfileId],
      );

      await this.insertWorkflowHistory(client, {
        bookId,
        workflowType: 'UNPUBLISH',
        fromStatus: 'PUBLISHED',
        toStatus: 'UNPUBLISHED',
        staffProfileId: staff.staffProfileId,
        reason: dto.reason,
        requestId,
      });

      await this.outbox.enqueueInTransaction(
        {
          aggregateType: 'book',
          aggregateId: bookId,
          eventType: 'BOOK_UNPUBLISHED',
          payload: { bookId },
        },
        client,
      );

      await this.audit.record(
        {
          actorType: 'STAFF',
          actorStaffProfileId: staff.staffProfileId,
          action: 'BOOK_UNPUBLISHED',
          resourceType: 'book',
          resourceId: bookId,
          requestId,
          metadata: { reason: dto.reason },
        },
        client,
      );

      return {
        bookId,
        status: 'UNPUBLISHED',
        currentVersionId: updated.rows[0].current_version_id,
        revision: updated.rows[0].revision,
      };
    });
  }

  async archive(
    auth: AuthUser,
    bookId: string,
    dto: ArchiveBookDto,
    requestId?: string,
  ): Promise<WorkflowResponseDto> {
    const staff = await this.staffContext.resolve(auth);

    return this.database.withTransaction(async (client) => {
      const book = await this.lockBook(client, bookId);
      if (book.status === 'ARCHIVED') {
        throw this.conflict('Book is already archived.');
      }

      const updated = await client.query<RevisionRow>(
        `
          UPDATE app_database.books
          SET status = 'ARCHIVED',
              archived_at = now(),
              updated_by_staff_id = $2,
              revision = revision + 1,
              updated_at = now()
          WHERE id = $1
          RETURNING revision, current_version_id
        `,
        [bookId, staff.staffProfileId],
      );

      await this.insertWorkflowHistory(client, {
        bookId,
        workflowType: 'ARCHIVE',
        fromStatus: book.status,
        toStatus: 'ARCHIVED',
        staffProfileId: staff.staffProfileId,
        reason: dto.reason,
        requestId,
      });

      await this.audit.record(
        {
          actorType: 'STAFF',
          actorStaffProfileId: staff.staffProfileId,
          action: 'BOOK_ARCHIVED',
          resourceType: 'book',
          resourceId: bookId,
          requestId,
          metadata: { reason: dto.reason },
        },
        client,
      );

      return {
        bookId,
        status: 'ARCHIVED',
        currentVersionId: updated.rows[0].current_version_id,
        revision: updated.rows[0].revision,
      };
    });
  }

  private async lockBook(
    client: PoolClient,
    bookId: string,
  ): Promise<BookStateRow> {
    const result = await client.query<BookStateRow>(
      `
        SELECT status, current_version_id
        FROM app_database.books
        WHERE id = $1
        FOR UPDATE
      `,
      [bookId],
    );
    const book = result.rows[0];
    if (!book) {
      throw new ApiException(
        ErrorCodes.NotFound,
        'Book not found.',
        HttpStatus.NOT_FOUND,
      );
    }
    return book;
  }

  private async insertWorkflowHistory(
    client: PoolClient,
    entry: {
      bookId: string;
      workflowType: string;
      fromStatus: string;
      toStatus: string;
      staffProfileId: string;
      reason?: string;
      requestId?: string;
    },
  ): Promise<void> {
    await client.query(
      `
        INSERT INTO app_database.workflow_history (
          resource_type, resource_id, workflow_type,
          from_status, to_status, actor_staff_profile_id, reason, request_id
        )
        VALUES ('book', $1, $2, $3, $4, $5, $6, $7)
      `,
      [
        entry.bookId,
        entry.workflowType,
        entry.fromStatus,
        entry.toStatus,
        entry.staffProfileId,
        entry.reason ?? null,
        entry.requestId ?? null,
      ],
    );
  }

  private conflict(message: string): ApiException {
    return new ApiException(
      ErrorCodes.Conflict,
      message,
      HttpStatus.CONFLICT,
    );
  }
}
