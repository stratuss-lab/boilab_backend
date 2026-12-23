import { HttpStatus, Injectable } from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { StaffContextService } from '@app/auth/staff-context.service';
import { AuditService } from '@app/audit/audit.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import type { ListLanguagesQueryDto } from './dto/list-languages-query.dto';
import type { CreateLanguageDto } from './dto/create-language.dto';
import type { UpdateLanguageDto } from './dto/update-language.dto';
import type {
  LanguageItemDto,
  LanguageListResponseDto,
} from './dto/language-admin-response.dto';

interface LanguageRow extends QueryResultRow {
  id: string;
  code: string;
  name: string;
  native_name: string | null;
  display_order: number;
  is_active: boolean;
  archived_at: Date | null;
  revision: number;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = `
  id, code, name, native_name, display_order, is_active, archived_at,
  revision, created_at, updated_at
`;
const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class AdminLanguagesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly staffContext: StaffContextService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async list(query: ListLanguagesQueryDto): Promise<LanguageListResponseDto> {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (query.q) {
      values.push(`%${query.q.trim().toLowerCase()}%`);
      conditions.push(
        `(lower(code) LIKE $${values.length} OR lower(name) LIKE $${values.length})`,
      );
    }
    if (query.isActive !== undefined) {
      values.push(query.isActive);
      conditions.push(`is_active = $${values.length}`);
    }

    const where = conditions.length
      ? `WHERE ${conditions.join(' AND ')}`
      : '';

    const totalResult = await this.database.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM app_database.languages ${where}`,
      values,
    );
    const total = Number(totalResult.rows[0].total);

    const offset = (query.page - 1) * query.limit;
    const rows = await this.database.query<LanguageRow>(
      `
        SELECT ${COLUMNS}
        FROM app_database.languages
        ${where}
        ORDER BY display_order ASC, name ASC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}
      `,
      [...values, query.limit, offset],
    );

    return {
      data: rows.rows.map((row) => this.toItem(row)),
      page: {
        number: query.page,
        limit: query.limit,
        total,
        hasNext: offset + rows.rows.length < total,
      },
    };
  }

  async get(id: string): Promise<LanguageItemDto> {
    const row = await this.fetch(id);
    if (!row) {
      throw this.notFound();
    }
    return this.toItem(row);
  }

  async create(
    auth: AuthUser,
    dto: CreateLanguageDto,
    key: string,
    requestId?: string,
  ): Promise<LanguageItemDto> {
    const staff = await this.staffContext.resolve(auth);
    const code = dto.code.trim();
    const name = dto.name.trim();

    try {
      const created = await this.database.withTransaction(async (client) => {
        const claim = await this.idempotency.claimCreate(client, {
          actorType: 'STAFF',
          actorId: staff.staffProfileId,
          route: '/api/v1/admin/languages',
          key,
          payload: dto,
        });
        if (claim.kind === 'replay') {
          const existing = await this.fetch(claim.resourceId, client);
          if (!existing) throw this.notFound();
          return existing;
        }
        const inserted = await client.query<LanguageRow>(
          `
            INSERT INTO app_database.languages
              (code, name, native_name, display_order)
            VALUES ($1, $2, $3, $4)
            RETURNING ${COLUMNS}
          `,
          [code, name, this.normalizeNullable(dto.nativeName), dto.displayOrder ?? 0],
        );
        const row = inserted.rows[0];
        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: 'LANGUAGE_CREATED',
            resourceType: 'language',
            resourceId: row.id,
            requestId,
            metadata: { code, name },
          },
          client,
        );
        await this.idempotency.completeCreate(client, claim.recordId, row.id);
        return row;
      });
      return this.toItem(created);
    } catch (error) {
      throw this.mapWriteError(error);
    }
  }

  async update(
    auth: AuthUser,
    id: string,
    dto: UpdateLanguageDto,
    ifMatch: string | undefined,
    requestId?: string,
  ): Promise<LanguageItemDto> {
    const staff = await this.staffContext.resolve(auth);
    const expectedRevision = this.parseIfMatch(ifMatch);

    try {
      const updated = await this.database.withTransaction(async (client) => {
        const current = await client.query<{ revision: number }>(
          `SELECT revision FROM app_database.languages WHERE id = $1 FOR UPDATE`,
          [id],
        );
        if (!current.rows[0]) {
          throw this.notFound();
        }
        if (current.rows[0].revision !== expectedRevision) {
          throw new ApiException(
            ErrorCodes.StaleResourceVersion,
            'Language has been modified by someone else.',
            HttpStatus.PRECONDITION_FAILED,
          );
        }

        const result = await client.query<LanguageRow>(
          `
            UPDATE app_database.languages
            SET name = COALESCE($2, name),
                native_name = CASE WHEN $3::boolean THEN $4 ELSE native_name END,
                display_order = COALESCE($5, display_order),
                is_active = COALESCE($6::boolean, is_active),
                archived_at = CASE
                  WHEN $6::boolean IS NULL THEN archived_at
                  WHEN $6::boolean = false THEN now()
                  ELSE NULL
                END,
                revision = revision + 1,
                updated_at = now()
            WHERE id = $1
            RETURNING ${COLUMNS}
          `,
          [
            id,
            dto.name ? dto.name.trim() : null,
            dto.nativeName !== undefined,
            dto.nativeName === undefined
              ? null
              : this.normalizeNullable(dto.nativeName),
            dto.displayOrder ?? null,
            dto.isActive ?? null,
          ],
        );
        const row = result.rows[0];
        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: 'LANGUAGE_UPDATED',
            resourceType: 'language',
            resourceId: id,
            requestId,
          },
          client,
        );
        return row;
      });
      return this.toItem(updated);
    } catch (error) {
      throw this.mapWriteError(error);
    }
  }

  private async fetch(id: string, client?: PoolClient): Promise<LanguageRow | null> {
    const sql = `SELECT ${COLUMNS} FROM app_database.languages WHERE id = $1`;
    const result = client
      ? await client.query<LanguageRow>(sql, [id])
      : await this.database.query<LanguageRow>(sql, [id]);
    return result.rows[0] ?? null;
  }

  private toItem(row: LanguageRow): LanguageItemDto {
    return {
      id: row.id,
      code: row.code,
      name: row.name,
      nativeName: row.native_name,
      displayOrder: row.display_order,
      isActive: row.is_active,
      archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
      revision: row.revision,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  private normalizeNullable(value?: string | null): string | null {
    if (value === undefined || value === null) return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }

  private parseIfMatch(ifMatch: string | undefined): number {
    const raw = (ifMatch ?? '').replace(/^"|"$/g, '').trim();
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new ApiException(
        ErrorCodes.StaleResourceVersion,
        'Invalid or missing If-Match revision.',
        HttpStatus.PRECONDITION_FAILED,
      );
    }
    return parsed;
  }

  private notFound(): ApiException {
    return new ApiException(
      ErrorCodes.NotFound,
      'Language not found.',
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
        'A language with this code already exists.',
        HttpStatus.CONFLICT,
      );
    }
    throw error;
  }
}
