import { HttpStatus, Injectable } from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { StaffContextService } from '@app/auth/staff-context.service';
import { AuditService } from '@app/audit/audit.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { DatabaseService } from '@app/database/database.service';
import type { ListHomeSectionsQueryDto } from './dto/list-home-sections-query.dto';
import type { CreateHomeSectionDto } from './dto/create-home-section.dto';
import type {
  SetHomeSectionBooksDto,
  UpdateHomeSectionDto,
} from './dto/update-home-section.dto';
import type {
  HomeSectionDetailDto,
  HomeSectionListResponseDto,
  HomeSectionSummaryDto,
} from './dto/home-section-response.dto';

interface SummaryRow extends QueryResultRow {
  id: string;
  key: string;
  title: string;
  type: string;
  collection_id: string | null;
  locale: string;
  status: string;
  visibility: string;
  display_order: number;
  revision: number;
  created_at: Date;
  updated_at: Date;
}

interface DetailRow extends SummaryRow {
  config: unknown;
  activated_at: Date | null;
  deactivated_at: Date | null;
  books: unknown;
}

interface CurrentRow extends QueryResultRow {
  title: string;
  status: string;
  visibility: string;
  display_order: number;
  locale: string;
  config: unknown;
  revision: number;
}

const PG_UNIQUE_VIOLATION = '23505';
const PG_FOREIGN_KEY_VIOLATION = '23503';
const ACTIVE = 'ACTIVE';

@Injectable()
export class AdminHomeService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly staffContext: StaffContextService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async list(
    query: ListHomeSectionsQueryDto,
  ): Promise<HomeSectionListResponseDto> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    const add = (clause: (p: string) => string, value: unknown): void => {
      values.push(value);
      conditions.push(clause(`$${values.length}`));
    };

    if (query.status) add((p) => `status = ${p}`, query.status);
    if (query.type) add((p) => `type = ${p}`, query.type);
    if (query.locale) add((p) => `locale = ${p}`, query.locale);

    const where = conditions.length
      ? `WHERE ${conditions.join(' AND ')}`
      : '';

    const totalResult = await this.database.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM app_database.home_sections ${where}`,
      values,
    );
    const total = Number(totalResult.rows[0].total);

    const offset = (query.page - 1) * query.limit;
    const rows = await this.database.query<SummaryRow>(
      `
        SELECT id, key, title, type, collection_id, locale, status, visibility,
               display_order, revision, created_at, updated_at
        FROM app_database.home_sections
        ${where}
        ORDER BY display_order ASC, created_at DESC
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

  async get(sectionId: string): Promise<HomeSectionDetailDto> {
    return this.requireDetail(sectionId);
  }

  async create(
    auth: AuthUser,
    dto: CreateHomeSectionDto,
    key: string,
    requestId?: string,
  ): Promise<HomeSectionDetailDto> {
    const staff = await this.staffContext.resolve(auth);
    this.assertCollectionConsistency(dto.type, dto.collectionId);

    const status = dto.status ?? 'INACTIVE';
    try {
      return await this.database.withTransaction(async (client) => {
        const claim = await this.idempotency.claimCreate(client, {
          actorType: 'STAFF',
          actorId: staff.staffProfileId,
          route: '/api/v1/admin/home-sections',
          key,
          payload: dto,
        });
        if (claim.kind === 'replay') {
          return this.requireDetail(claim.resourceId, client);
        }


        const inserted = await client.query<{ id: string }>(
          `
            INSERT INTO app_database.home_sections
              (key, title, type, collection_id, locale, visibility, status,
               display_order, config, activated_at, created_by_staff_id)
            VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb,
              CASE WHEN $10 THEN now() ELSE NULL END, $11
            )
            RETURNING id
          `,
          [
            dto.key,
            dto.title.trim(),
            dto.type,
            dto.collectionId ?? null,
            dto.locale?.trim() || '*',
            dto.visibility ?? 'PUBLIC',
            status,
            dto.displayOrder ?? 0,
            JSON.stringify(dto.config ?? {}),
            status === ACTIVE,
            staff.staffProfileId,
          ],
        );
        const id = inserted.rows[0].id;
        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: 'HOME_SECTION_CREATED',
            resourceType: 'home_section',
            resourceId: id,
            requestId,
            metadata: { key: dto.key, type: dto.type },
          },
          client,
        );
        const detail = await this.requireDetail(id, client);
        await this.idempotency.completeCreate(client, claim.recordId, id);
        return detail;
      });
    } catch (error) {
      throw this.mapWriteError(error);
    }
  }

  async update(
    auth: AuthUser,
    sectionId: string,
    dto: UpdateHomeSectionDto,
    ifMatch: string | undefined,
    requestId?: string,
  ): Promise<HomeSectionDetailDto> {
    const staff = await this.staffContext.resolve(auth);
    const expectedRevision = this.parseIfMatch(ifMatch);

    try {
      await this.database.withTransaction(async (client) => {
        const result = await client.query<CurrentRow>(
          `
            SELECT title, status, visibility, display_order, locale, config, revision
            FROM app_database.home_sections
            WHERE id = $1
            FOR UPDATE
          `,
          [sectionId],
        );
        const current = result.rows[0];
        if (!current) {
          throw this.notFound();
        }
        if (current.revision !== expectedRevision) {
          throw this.stale();
        }

        const status = dto.status ?? current.status;
        const activating = status === ACTIVE && current.status !== ACTIVE;
        const deactivating =
          status !== ACTIVE && current.status === ACTIVE;

        await client.query(
          `
            UPDATE app_database.home_sections
            SET title = $2,
                status = $3,
                visibility = $4,
                display_order = $5,
                locale = $6,
                config = $7::jsonb,
                activated_at = CASE WHEN $8 THEN now() ELSE activated_at END,
                deactivated_at = CASE WHEN $9 THEN now() ELSE deactivated_at END,
                revision = revision + 1,
                updated_at = now()
            WHERE id = $1
          `,
          [
            sectionId,
            dto.title?.trim() ?? current.title,
            status,
            dto.visibility ?? current.visibility,
            dto.displayOrder ?? current.display_order,
            dto.locale?.trim() ?? current.locale,
            JSON.stringify(dto.config ?? current.config ?? {}),
            activating,
            deactivating,
          ],
        );

        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: 'HOME_SECTION_UPDATED',
            resourceType: 'home_section',
            resourceId: sectionId,
            requestId,
          },
          client,
        );
      });
    } catch (error) {
      throw this.mapWriteError(error);
    }

    return this.requireDetail(sectionId);
  }

  async setBooks(
    auth: AuthUser,
    sectionId: string,
    dto: SetHomeSectionBooksDto,
    requestId?: string,
  ): Promise<HomeSectionDetailDto> {
    const staff = await this.staffContext.resolve(auth);

    try {
      await this.database.withTransaction(async (client) => {
        const exists = await client.query(
          `SELECT 1 FROM app_database.home_sections WHERE id = $1 FOR UPDATE`,
          [sectionId],
        );
        if (exists.rowCount === 0) {
          throw this.notFound();
        }

        await client.query(
          `DELETE FROM app_database.home_section_books WHERE home_section_id = $1`,
          [sectionId],
        );
        if (dto.bookIds.length > 0) {
          await client.query(
            `
              INSERT INTO app_database.home_section_books
                (home_section_id, book_id, display_order)
              SELECT $1, b, ord - 1
              FROM unnest($2::uuid[]) WITH ORDINALITY AS t(b, ord)
            `,
            [sectionId, dto.bookIds],
          );
        }

        await client.query(
          `
            UPDATE app_database.home_sections
            SET revision = revision + 1, updated_at = now()
            WHERE id = $1
          `,
          [sectionId],
        );

        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: 'HOME_SECTION_BOOKS_SET',
            resourceType: 'home_section',
            resourceId: sectionId,
            requestId,
            metadata: { count: dto.bookIds.length },
          },
          client,
        );
      });
    } catch (error) {
      throw this.mapWriteError(error);
    }

    return this.requireDetail(sectionId);
  }

  private async requireDetail(
    sectionId: string,
    client?: PoolClient,
  ): Promise<HomeSectionDetailDto> {
    const sql = `
        SELECT s.id, s.key, s.title, s.type, s.collection_id, s.locale, s.status,
               s.visibility, s.display_order, s.revision, s.created_at,
               s.updated_at, s.config, s.activated_at, s.deactivated_at,
               (SELECT coalesce(json_agg(json_build_object(
                   'bookId', sb.book_id, 'displayOrder', sb.display_order
                 ) ORDER BY sb.display_order), '[]'::json)
                FROM app_database.home_section_books sb
                WHERE sb.home_section_id = s.id) AS books
        FROM app_database.home_sections s
        WHERE s.id = $1
      `;
    const result = client
      ? await client.query<DetailRow>(sql, [sectionId])
      : await this.database.query<DetailRow>(sql, [sectionId]);
    const row = result.rows[0];
    if (!row) throw this.notFound();
    return this.toDetail(row);
  }

  private toSummary(row: SummaryRow): HomeSectionSummaryDto {
    return {
      id: row.id,
      key: row.key,
      title: row.title,
      type: row.type,
      collectionId: row.collection_id,
      locale: row.locale,
      status: row.status,
      visibility: row.visibility,
      displayOrder: row.display_order,
      revision: row.revision,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  private toDetail(row: DetailRow): HomeSectionDetailDto {
    return {
      ...this.toSummary(row),
      config: (row.config as Record<string, unknown>) ?? {},
      activatedAt: row.activated_at ? row.activated_at.toISOString() : null,
      deactivatedAt: row.deactivated_at
        ? row.deactivated_at.toISOString()
        : null,
      books: Array.isArray(row.books)
        ? (row.books as HomeSectionDetailDto['books'])
        : [],
    };
  }

  private assertCollectionConsistency(
    type: string,
    collectionId: string | undefined,
  ): void {
    if (type === 'COLLECTION' && !collectionId) {
      throw new ApiException(
        ErrorCodes.ValidationFailed,
        'collectionId is required when type is COLLECTION.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    if (type !== 'COLLECTION' && collectionId) {
      throw new ApiException(
        ErrorCodes.ValidationFailed,
        'collectionId is only allowed when type is COLLECTION.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
  }

  private parseIfMatch(ifMatch: string | undefined): number {
    const raw = (ifMatch ?? '').replace(/^"|"$/g, '').trim();
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw this.stale();
    }
    return parsed;
  }

  private stale(): ApiException {
    return new ApiException(
      ErrorCodes.StaleResourceVersion,
      'Home section has been modified by someone else.',
      HttpStatus.PRECONDITION_FAILED,
    );
  }

  private notFound(): ApiException {
    return new ApiException(
      ErrorCodes.NotFound,
      'Home section not found.',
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
    if (code === PG_UNIQUE_VIOLATION) {
      return new ApiException(
        ErrorCodes.Conflict,
        'A home section with this key already exists.',
        HttpStatus.CONFLICT,
      );
    }
    if (code === PG_FOREIGN_KEY_VIOLATION) {
      return new ApiException(
        ErrorCodes.ValidationFailed,
        'One or more referenced records do not exist.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    throw error;
  }
}
