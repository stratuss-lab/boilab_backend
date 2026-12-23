import { HttpStatus, Injectable } from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { StaffContextService } from '@app/auth/staff-context.service';
import { AuditService } from '@app/audit/audit.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import type { ListFeedbackQueryDto } from './dto/list-feedback-query.dto';
import type {
  AcceptFeedbackDto,
  RejectFeedbackDto,
  ResolveFeedbackDto,
} from './dto/feedback-actions.dto';
import type {
  FeedbackDetailDto,
  FeedbackListResponseDto,
  FeedbackSummaryDto,
} from './dto/feedback-response.dto';

interface SummaryRow extends QueryResultRow {
  id: string;
  status: string;
  book_id: string;
  book_version_id: string;
  category_id: string;
  user_id: string;
  selected_text: string;
  comment: string | null;
  submitted_at: Date;
  revision: number;
}

interface DetailRow extends SummaryRow {
  locator: unknown;
  suggested_correction: string | null;
  resolution_note: string | null;
  fixed_in_version_id: string | null;
  resolved_at: Date | null;
  updated_at: Date;
  history: unknown;
}

const PG_FOREIGN_KEY_VIOLATION = '23503';

interface TransitionConfig {
  operation: 'accept' | 'reject' | 'resolve';
  target: string;
  allowedFrom: readonly string[];
  action: string;
  note: string | null;
  reason: string | null;
  fixedInVersionId: string | null;
  setResolved: boolean;
}

@Injectable()
export class AdminFeedbackService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly staffContext: StaffContextService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async list(query: ListFeedbackQueryDto): Promise<FeedbackListResponseDto> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    const add = (clause: (p: string) => string, value: unknown): void => {
      values.push(value);
      conditions.push(clause(`$${values.length}`));
    };

    if (query.status) add((p) => `status = ${p}`, query.status);
    if (query.bookId) add((p) => `book_id = ${p}::uuid`, query.bookId);
    if (query.categoryId)
      add((p) => `category_id = ${p}::uuid`, query.categoryId);

    const where = conditions.length
      ? `WHERE ${conditions.join(' AND ')}`
      : '';
    const orderBy =
      query.sort === 'oldest' ? 'submitted_at ASC' : 'submitted_at DESC';

    const totalResult = await this.database.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM app_database.feedback ${where}`,
      values,
    );
    const total = Number(totalResult.rows[0].total);

    const offset = (query.page - 1) * query.limit;
    const rows = await this.database.query<SummaryRow>(
      `
        SELECT id, status, book_id, book_version_id, category_id, user_id,
               selected_text, comment, submitted_at, revision
        FROM app_database.feedback
        ${where}
        ORDER BY ${orderBy}
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}
      `,
      [...values, query.limit, offset],
    );

    return {
      data: rows.rows.map((row) => this.toSummary(row)),
      page: {
        number: query.page,
        limit: query.limit,
        total,
        hasNext: offset + rows.rows.length < total,
      },
    };
  }

  async get(feedbackId: string): Promise<FeedbackDetailDto> {
    return this.fetchDetail(feedbackId);
  }

  accept(
    auth: AuthUser,
    id: string,
    dto: AcceptFeedbackDto,
    key: string,
    requestId?: string,
  ): Promise<FeedbackDetailDto> {
    return this.transition(auth, id, key, dto, requestId, {
      operation: 'accept',
      target: 'ACCEPTED',
      allowedFrom: ['SUBMITTED', 'UNDER_REVIEW'],
      action: 'FEEDBACK_ACCEPTED',
      note: dto.note?.trim() || null,
      reason: null,
      fixedInVersionId: null,
      setResolved: false,
    });
  }

  reject(
    auth: AuthUser,
    id: string,
    dto: RejectFeedbackDto,
    key: string,
    requestId?: string,
  ): Promise<FeedbackDetailDto> {
    return this.transition(auth, id, key, dto, requestId, {
      operation: 'reject',
      target: 'REJECTED',
      allowedFrom: ['SUBMITTED', 'UNDER_REVIEW'],
      action: 'FEEDBACK_REJECTED',
      note: null,
      reason: dto.reason?.trim() || null,
      fixedInVersionId: null,
      setResolved: false,
    });
  }

  resolve(
    auth: AuthUser,
    id: string,
    dto: ResolveFeedbackDto,
    key: string,
    requestId?: string,
  ): Promise<FeedbackDetailDto> {
    return this.transition(auth, id, key, dto, requestId, {
      operation: 'resolve',
      target: 'RESOLVED',
      allowedFrom: ['ACCEPTED', 'FIXED'],
      action: 'FEEDBACK_RESOLVED',
      note: dto.resolutionNote?.trim() || null,
      reason: null,
      fixedInVersionId: dto.fixedInVersionId ?? null,
      setResolved: true,
    });
  }

  private async transition(
    auth: AuthUser,
    id: string,
    key: string,
    body: AcceptFeedbackDto | RejectFeedbackDto | ResolveFeedbackDto,
    requestId: string | undefined,
    config: TransitionConfig,
  ): Promise<FeedbackDetailDto> {
    const staff = await this.staffContext.resolve(auth);

    try {
      return await this.database.withTransaction(async (client) => {
        const feedbackId = id.toLowerCase();
        const claim = await this.idempotency.claimPost(client, {
          actorType: 'STAFF',
          actorId: staff.staffProfileId,
          route: `/api/v1/admin/feedback/:feedbackId/${config.operation}`,
          key,
          payload: { feedbackId, body },
        }, 200);

        if (claim.kind === 'replay') {
          if (claim.body.resourceId !== feedbackId) {
            throw new Error('Invalid stored feedback moderation result.');
          }
          // The admin UI caches this response. Never replay a superseded status.
          return this.fetchDetail(feedbackId, client);
        }

        await this.applyTransition(client, feedbackId, staff.staffProfileId, requestId, config);
        const detail = await this.fetchDetail(feedbackId, client);
        await this.idempotency.completePost(client, claim.recordId, 200, {
          resourceId: feedbackId,
        });
        return detail;
      });
    } catch (error) {
      throw this.mapWriteError(error);
    }
  }

  private async applyTransition(
    client: PoolClient,
    id: string,
    staffProfileId: string,
    requestId: string | undefined,
    config: TransitionConfig,
  ): Promise<void> {
    const current = await client.query<{ status: string; book_id: string }>(
      `SELECT status, book_id FROM app_database.feedback WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const row = current.rows[0];
    if (!row) {
      throw this.notFound();
    }
    if (row.status === config.target) {
      return; // idempotent: already in target state
    }
    if (!config.allowedFrom.includes(row.status)) {
      throw new ApiException(
        ErrorCodes.Conflict,
        `Cannot move feedback from ${row.status} to ${config.target}.`,
        HttpStatus.CONFLICT,
      );
    }

    if (config.setResolved) {
      if (config.fixedInVersionId) {
        const version = await client.query<{ id: string }>(
          `SELECT id FROM app_database.book_versions
           WHERE id = $1 AND book_id = $2 FOR SHARE`,
          [config.fixedInVersionId, row.book_id],
        );
        if (!version.rows[0]) {
          throw new ApiException(
            ErrorCodes.ValidationFailed,
            'The correction version must belong to this feedback book.',
            HttpStatus.UNPROCESSABLE_ENTITY,
          );
        }
      }
      await client.query(
        `
          UPDATE app_database.feedback
          SET status = $2,
              resolution_note = COALESCE($3, resolution_note),
              fixed_in_version_id = COALESCE($4, fixed_in_version_id),
              resolved_at = now(),
              revision = revision + 1,
              updated_at = now()
          WHERE id = $1
        `,
        [id, config.target, config.note, config.fixedInVersionId],
      );
    } else {
      await client.query(
        `
          UPDATE app_database.feedback
          SET status = $2, revision = revision + 1, updated_at = now()
          WHERE id = $1
        `,
        [id, config.target],
      );
    }

    await this.recordHistory(client, id, row.status, config, staffProfileId);

    await this.audit.record(
      {
        actorType: 'STAFF',
        actorStaffProfileId: staffProfileId,
        action: config.action,
        resourceType: 'feedback',
        resourceId: id,
        requestId,
        beforeData: { status: row.status },
        afterData: { status: config.target },
      },
      client,
    );
  }

  private async recordHistory(
    client: PoolClient,
    feedbackId: string,
    fromStatus: string,
    config: TransitionConfig,
    staffProfileId: string,
  ): Promise<void> {
    await client.query(
      `
        INSERT INTO app_database.feedback_status_history
          (feedback_id, from_status, to_status, actor_type,
           actor_staff_profile_id, note, reason, fixed_in_version_id)
        VALUES ($1, $2, $3, 'STAFF', $4, $5, $6, $7)
      `,
      [
        feedbackId,
        fromStatus,
        config.target,
        staffProfileId,
        config.note,
        config.reason,
        config.fixedInVersionId,
      ],
    );
  }

  private async fetchDetail(
    feedbackId: string,
    client?: PoolClient,
  ): Promise<FeedbackDetailDto> {
    const sql = `
        SELECT f.id, f.status, f.book_id, f.book_version_id, f.category_id,
               f.user_id, f.selected_text, f.comment, f.submitted_at, f.revision,
               f.locator, f.suggested_correction, f.resolution_note,
               f.fixed_in_version_id, f.resolved_at, f.updated_at,
               (SELECT coalesce(json_agg(json_build_object(
                   'fromStatus', h.from_status, 'toStatus', h.to_status,
                   'actorType', h.actor_type, 'note', h.note, 'reason', h.reason,
                   'createdAt', h.created_at
                 ) ORDER BY h.created_at), '[]'::json)
                FROM app_database.feedback_status_history h
                WHERE h.feedback_id = f.id) AS history
        FROM app_database.feedback f
        WHERE f.id = $1
      `;
    const result = client
      ? await client.query<DetailRow>(sql, [feedbackId])
      : await this.database.query<DetailRow>(sql, [feedbackId]);
    const row = result.rows[0];
    if (!row) throw this.notFound();
    return this.toDetail(row);
  }

  private toSummary(row: SummaryRow): FeedbackSummaryDto {
    return {
      id: row.id,
      status: row.status,
      bookId: row.book_id,
      bookVersionId: row.book_version_id,
      categoryId: row.category_id,
      userId: row.user_id,
      selectedText: row.selected_text,
      comment: row.comment,
      submittedAt: row.submitted_at.toISOString(),
      revision: row.revision,
    };
  }

  private toDetail(row: DetailRow): FeedbackDetailDto {
    return {
      ...this.toSummary(row),
      locator: row.locator,
      suggestedCorrection: row.suggested_correction,
      resolutionNote: row.resolution_note,
      fixedInVersionId: row.fixed_in_version_id,
      resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
      updatedAt: row.updated_at.toISOString(),
      history: Array.isArray(row.history)
        ? (row.history as FeedbackDetailDto['history'])
        : [],
    };
  }

  private notFound(): ApiException {
    return new ApiException(
      ErrorCodes.NotFound,
      'Feedback not found.',
      HttpStatus.NOT_FOUND,
    );
  }

  private mapWriteError(error: unknown): ApiException {
    if (error instanceof ApiException) {
      return error;
    }
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
    if (code === PG_FOREIGN_KEY_VIOLATION) {
      return new ApiException(
        ErrorCodes.ValidationFailed,
        'Referenced version does not exist.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    throw error;
  }
}
