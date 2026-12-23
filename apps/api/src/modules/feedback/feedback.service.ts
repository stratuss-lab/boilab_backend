import { HttpStatus, Injectable } from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { UserContextService } from '@app/auth/user-context.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import type {
  CreateFeedbackDto,
  FeedbackCategoriesResponseDto,
  FeedbackDetailDto,
  FeedbackDto,
  FeedbackListResponseDto,
  ListFeedbackQueryDto,
} from './dto/feedback.dto';

interface FeedbackRow extends QueryResultRow {
  id: string;
  book_id: string;
  book_title: string;
  book_slug: string;
  version_label: string;
  issue_type: string;
  status: string;
  locator: Record<string, unknown>;
  selected_text: string;
  comment: string | null;
  suggested_correction: string | null;
  submitted_at: Date;
  created_at: Date;
  updated_at: Date;
}

@Injectable()
export class FeedbackService {
  constructor(
    private readonly database: DatabaseService,
    private readonly userContext: UserContextService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async listCategories(): Promise<FeedbackCategoriesResponseDto> {
    const result = await this.database.query<{
      code: string;
      label: string;
      description: string | null;
      display_order: number;
    }>(
      `
        SELECT code, label, description, display_order
        FROM app_database.feedback_categories
        WHERE is_active = true AND archived_at IS NULL
        ORDER BY display_order ASC, label ASC
      `,
    );
    return {
      categories: result.rows.map((row) => ({
        code: row.code,
        label: row.label,
        description: row.description,
        displayOrder: row.display_order,
      })),
    };
  }

  async create(auth: AuthUser, dto: CreateFeedbackDto, key: string): Promise<FeedbackDto> {
    const { userId } = await this.userContext.resolve(auth);

    return this.database.withTransaction(async (client) => {
      const claim = await this.idempotency.claimCreate(client, {
        actorType: 'USER', actorId: userId, route: '/api/v1/feedback', key, payload: dto,
      });
      if (claim.kind === 'replay') {
        return this.loadSubmission(client, userId, claim.resourceId);
      }

      await this.assertPublished(client, dto.bookId);
      const versionId = await this.resolveVersionId(
        client,
        dto.bookId,
        dto.bookVersion,
      );
      const categoryId = await this.resolveCategoryId(client, dto.issueType);

      const inserted = await client.query<{ id: string }>(
        `
          INSERT INTO app_database.feedback
            (user_id, book_id, book_version_id, category_id, status, locator,
             selected_text, comment, suggested_correction)
          VALUES ($1, $2, $3, $4, 'SUBMITTED', $5::jsonb, $6, $7, $8)
          RETURNING id
        `,
        [
          userId,
          dto.bookId,
          versionId,
          categoryId,
          JSON.stringify(dto.locator),
          dto.selectedText,
          dto.comment ?? null,
          dto.suggestedCorrection ?? null,
        ],
      );
      const feedbackId = inserted.rows[0].id;

      await client.query(
        `
          INSERT INTO app_database.feedback_status_history
            (feedback_id, from_status, to_status, actor_type, actor_user_id)
          VALUES ($1, NULL, 'SUBMITTED', 'USER', $2)
        `,
        [feedbackId, userId],
      );

      const response = await this.loadSubmission(client, userId, feedbackId);
      await this.idempotency.completeCreate(client, claim.recordId, feedbackId);
      return response;
    });
  }

  private async loadSubmission(
    client: PoolClient,
    userId: string,
    feedbackId: string,
  ): Promise<FeedbackDto> {
    const row = await this.findOwnedRow(userId, feedbackId, client);
    if (!row) {
      throw new ApiException(ErrorCodes.NotFound, 'Feedback not found.', HttpStatus.NOT_FOUND);
    }
    return this.toDto(row);
  }

  async listMine(
    auth: AuthUser,
    query: ListFeedbackQueryDto,
  ): Promise<FeedbackListResponseDto> {
    const { userId } = await this.userContext.resolve(auth);

    const values: unknown[] = [userId];
    let where = `f.user_id = $1`;
    if (query.status) {
      values.push(query.status);
      where += ` AND f.status = $${values.length}`;
    }

    const total = Number(
      (
        await this.database.query<{ total: string }>(
          `SELECT count(*)::text AS total FROM app_database.feedback f WHERE ${where}`,
          values,
        )
      ).rows[0].total,
    );

    const offset = (query.page - 1) * query.limit;
    const rows = await this.database.query<FeedbackRow>(
      `
        ${this.selectSql}
        WHERE ${where}
        ORDER BY f.created_at DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}
      `,
      [...values, query.limit, offset],
    );

    return {
      data: rows.rows.map((row) => this.toDto(row)),
      page: {
        number: query.page,
        limit: query.limit,
        total,
        hasNext: offset + rows.rows.length < total,
      },
    };
  }

  async getMine(auth: AuthUser, feedbackId: string): Promise<FeedbackDetailDto> {
    const { userId } = await this.userContext.resolve(auth);
    const row = await this.findOwnedRow(userId, feedbackId);
    if (!row) {
      throw new ApiException(
        ErrorCodes.NotFound,
        'Feedback not found.',
        HttpStatus.NOT_FOUND,
      );
    }

    const history = await this.database.query<{
      from_status: string | null;
      to_status: string;
      actor_type: string;
      note: string | null;
      reason: string | null;
      created_at: Date;
    }>(
      `
        SELECT from_status, to_status, actor_type, note, reason, created_at
        FROM app_database.feedback_status_history
        WHERE feedback_id = $1
        ORDER BY created_at ASC
      `,
      [feedbackId],
    );

    return {
      ...this.toDto(row),
      locator: row.locator,
      statusHistory: history.rows.map((h) => ({
        fromStatus: h.from_status,
        toStatus: h.to_status,
        actorType: h.actor_type,
        note: h.note,
        reason: h.reason,
        createdAt: h.created_at.toISOString(),
      })),
    };
  }

  private get selectSql(): string {
    return `
      SELECT f.id, f.book_id, b.title AS book_title, b.slug AS book_slug,
             bv.version_label, fc.code AS issue_type, f.status, f.locator,
             f.selected_text, f.comment, f.suggested_correction,
             f.submitted_at, f.created_at, f.updated_at
      FROM app_database.feedback f
      JOIN app_database.books b ON b.id = f.book_id
      JOIN app_database.book_versions bv ON bv.id = f.book_version_id
      JOIN app_database.feedback_categories fc ON fc.id = f.category_id
    `;
  }

  private async findOwnedRow(
    userId: string,
    feedbackId: string,
    client?: PoolClient,
  ): Promise<FeedbackRow | null> {
    const sql = `${this.selectSql} WHERE f.id = $1 AND f.user_id = $2`;
    const params = [feedbackId, userId];
    const result = client
      ? await client.query<FeedbackRow>(sql, params)
      : await this.database.query<FeedbackRow>(sql, params);
    return result.rows[0] ?? null;
  }

  private async assertPublished(
    client: PoolClient,
    bookId: string,
  ): Promise<void> {
    const result = await client.query(
      `SELECT 1 FROM app_database.books WHERE id = $1 AND status = 'PUBLISHED'`,
      [bookId],
    );
    if (result.rowCount === 0) {
      throw new ApiException(
        ErrorCodes.NotFound,
        'Book not found.',
        HttpStatus.NOT_FOUND,
      );
    }
  }

  private async resolveVersionId(
    client: PoolClient,
    bookId: string,
    versionLabel: string,
  ): Promise<string> {
    const result = await client.query<{ id: string }>(
      `SELECT id FROM app_database.book_versions WHERE book_id = $1 AND version_label = $2`,
      [bookId, versionLabel],
    );
    const id = result.rows[0]?.id;
    if (!id) {
      throw new ApiException(
        ErrorCodes.ValidationFailed,
        'Unknown book version for this book.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    return id;
  }

  private async resolveCategoryId(
    client: PoolClient,
    code: string,
  ): Promise<string> {
    const result = await client.query<{ id: string }>(
      `SELECT id FROM app_database.feedback_categories WHERE code = $1 AND is_active = true AND archived_at IS NULL`,
      [code],
    );
    const id = result.rows[0]?.id;
    if (!id) {
      throw new ApiException(
        ErrorCodes.ValidationFailed,
        'Unknown or inactive feedback category.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    return id;
  }

  private toDto(row: FeedbackRow): FeedbackDto {
    return {
      id: row.id,
      book: { id: row.book_id, title: row.book_title, slug: row.book_slug },
      bookVersion: row.version_label,
      issueType: row.issue_type,
      status: row.status,
      selectedText: row.selected_text,
      comment: row.comment,
      suggestedCorrection: row.suggested_correction,
      submittedAt: row.submitted_at.toISOString(),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }
}
