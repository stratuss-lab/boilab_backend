import { randomBytes } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { StaffContextService } from '@app/auth/staff-context.service';
import { AuditService } from '@app/audit/audit.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import type { CreateTaxonomyDto } from './dto/create-taxonomy.dto';
import type { UpdateTaxonomyDto } from './dto/update-taxonomy.dto';
import type { ListTaxonomyQueryDto } from './dto/list-taxonomy-query.dto';
import type {
  TaxonomyItemDto,
  TaxonomyListResponseDto,
} from './dto/taxonomy-response.dto';
import {
  TAXONOMY_RESOURCE,
  TAXONOMY_TABLE,
  type TaxonomyKind,
} from './taxonomy-kind';

interface TaxonomyRow extends QueryResultRow {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  display_order: number;
  is_active: boolean;
  archived_at: Date | null;
  revision: number;
  created_at: Date;
  updated_at: Date;
}

const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class AdminTaxonomyService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly staffContext: StaffContextService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async list(
    kind: TaxonomyKind,
    query: ListTaxonomyQueryDto,
  ): Promise<TaxonomyListResponseDto> {
    const table = TAXONOMY_TABLE[kind];
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (query.q) {
      values.push(`%${this.normalizeLower(query.q)}%`);
      conditions.push(`normalized_name LIKE $${values.length}`);
    }
    if (query.isActive !== undefined) {
      values.push(query.isActive);
      conditions.push(`is_active = $${values.length}`);
    }

    const where = conditions.length
      ? `WHERE ${conditions.join(' AND ')}`
      : '';

    const orderBy =
      query.sort === 'name'
        ? 'normalized_name ASC'
        : query.sort === 'newest'
          ? 'created_at DESC'
          : 'display_order ASC, normalized_name ASC';

    const totalResult = await this.database.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM app_database.${table} ${where}`,
      values,
    );
    const total = Number(totalResult.rows[0].total);

    const offset = (query.page - 1) * query.limit;
    const rows = await this.database.query<TaxonomyRow>(
      `
        SELECT id, name, slug, description, display_order, is_active,
               archived_at, revision, created_at, updated_at
        FROM app_database.${table}
        ${where}
        ORDER BY ${orderBy}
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

  async get(kind: TaxonomyKind, id: string): Promise<TaxonomyItemDto> {
    const row = await this.fetch(kind, id);
    if (!row) {
      throw this.notFound(kind);
    }
    return this.toItem(row);
  }

  async create(
    kind: TaxonomyKind,
    auth: AuthUser,
    dto: CreateTaxonomyDto,
    key: string,
    requestId?: string,
  ): Promise<TaxonomyItemDto> {
    const staff = await this.staffContext.resolve(auth);
    const table = TAXONOMY_TABLE[kind];
    const name = dto.name.trim().normalize('NFKC');

    try {
      const created = await this.database.withTransaction(async (client) => {
        const claim = await this.idempotency.claimCreate(client, {
          actorType: 'STAFF',
          actorId: staff.staffProfileId,
          route: `/api/v1/admin/${table}`,
          key,
          payload: dto,
        });
        if (claim.kind === 'replay') {
          const existing = await this.fetch(kind, claim.resourceId, client);
          if (!existing) throw this.notFound(kind);
          return existing;
        }
        const slug = await this.buildUniqueSlug(client, table, name);
        const inserted = await client.query<TaxonomyRow>(
          `
            INSERT INTO app_database.${table}
              (name, normalized_name, slug, description, display_order)
            VALUES ($1, $2, $3, $4, $5)
            RETURNING id, name, slug, description, display_order, is_active,
                      archived_at, revision, created_at, updated_at
          `,
          [
            name,
            this.normalizeLower(name),
            slug,
            this.normalizeNullable(dto.description),
            dto.displayOrder ?? 0,
          ],
        );
        const row = inserted.rows[0];

        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: `${kind}_CREATED`,
            resourceType: TAXONOMY_RESOURCE[kind],
            resourceId: row.id,
            requestId,
            metadata: { name, slug },
          },
          client,
        );

        await this.idempotency.completeCreate(client, claim.recordId, row.id);
        return row;
      });

      return this.toItem(created);
    } catch (error) {
      throw this.mapWriteError(error, kind);
    }
  }

  async update(
    kind: TaxonomyKind,
    auth: AuthUser,
    id: string,
    dto: UpdateTaxonomyDto,
    ifMatch: string | undefined,
    requestId?: string,
  ): Promise<TaxonomyItemDto> {
    const staff = await this.staffContext.resolve(auth);
    const table = TAXONOMY_TABLE[kind];
    const expectedRevision = this.parseIfMatch(ifMatch);

    const name = dto.name ? dto.name.trim().normalize('NFKC') : null;

    try {
      const updated = await this.database.withTransaction(async (client) => {
        const current = await client.query<{ revision: number }>(
          `SELECT revision FROM app_database.${table} WHERE id = $1 FOR UPDATE`,
          [id],
        );
        if (!current.rows[0]) {
          throw this.notFound(kind);
        }
        if (current.rows[0].revision !== expectedRevision) {
          throw new ApiException(
            ErrorCodes.StaleResourceVersion,
            `${TAXONOMY_RESOURCE[kind]} has been modified by someone else.`,
            HttpStatus.PRECONDITION_FAILED,
          );
        }

        const result = await client.query<TaxonomyRow>(
          `
            UPDATE app_database.${table}
            SET
              name = COALESCE($2, name),
              normalized_name = COALESCE($3, normalized_name),
              description = CASE WHEN $4::boolean THEN $5 ELSE description END,
              display_order = COALESCE($6, display_order),
              is_active = COALESCE($7::boolean, is_active),
              archived_at = CASE
                WHEN $7::boolean IS NULL THEN archived_at
                WHEN $7::boolean = false THEN now()
                ELSE NULL
              END,
              revision = revision + 1,
              updated_at = now()
            WHERE id = $1
            RETURNING id, name, slug, description, display_order, is_active,
                      archived_at, revision, created_at, updated_at
          `,
          [
            id,
            name,
            name === null ? null : this.normalizeLower(name),
            dto.description !== undefined,
            dto.description === undefined
              ? null
              : this.normalizeNullable(dto.description),
            dto.displayOrder ?? null,
            dto.isActive ?? null,
          ],
        );
        const row = result.rows[0];

        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: `${kind}_UPDATED`,
            resourceType: TAXONOMY_RESOURCE[kind],
            resourceId: id,
            requestId,
          },
          client,
        );

        return row;
      });

      return this.toItem(updated);
    } catch (error) {
      throw this.mapWriteError(error, kind);
    }
  }

  async archive(
    kind: TaxonomyKind,
    auth: AuthUser,
    id: string,
    key: string,
    requestId?: string,
  ): Promise<TaxonomyItemDto> {
    return this.setActive(kind, auth, id, false, key, requestId);
  }

  async restore(
    kind: TaxonomyKind,
    auth: AuthUser,
    id: string,
    key: string,
    requestId?: string,
  ): Promise<TaxonomyItemDto> {
    return this.setActive(kind, auth, id, true, key, requestId);
  }

  private async setActive(
    kind: TaxonomyKind,
    auth: AuthUser,
    id: string,
    active: boolean,
    key: string,
    requestId?: string,
  ): Promise<TaxonomyItemDto> {
    const staff = await this.staffContext.resolve(auth);
    const table = TAXONOMY_TABLE[kind];

    const resourceId = id.toLowerCase();
    const action = active ? 'restore' : 'archive';
    const updated = await this.database.withTransaction(async (client) => {
      const claim = await this.idempotency.claimPost(client, {
        actorType: 'STAFF',
        actorId: staff.staffProfileId,
        route: `/api/v1/admin/${table}/:id/${action}`,
        key,
        payload: { resourceId },
      }, 200);
      if (claim.kind === 'replay' && claim.body.resourceId !== resourceId) {
        throw new Error('Invalid stored status result.');
      }

      // Serialize fresh decisions on this row. A retry only reads current state.
      const current = await this.fetch(kind, resourceId, client, claim.kind === 'new');
      if (!current) throw this.notFound(kind);
      if (claim.kind === 'replay') return current;
      if (current.is_active === active) {
        await this.idempotency.completePost(client, claim.recordId, 200, { resourceId });
        return current;
      }

      const result = await client.query<TaxonomyRow>(
        `
          UPDATE app_database.${table}
          SET is_active = $2,
              archived_at = CASE WHEN $2 THEN NULL ELSE now() END,
              revision = revision + 1,
              updated_at = now()
          WHERE id = $1
          RETURNING id, name, slug, description, display_order, is_active,
                    archived_at, revision, created_at, updated_at
        `,
        [resourceId, active],
      );
      const row = result.rows[0];
      if (!row) {
        throw this.notFound(kind);
      }

      await this.audit.record(
        {
          actorType: 'STAFF',
          actorStaffProfileId: staff.staffProfileId,
          action: active ? `${kind}_RESTORED` : `${kind}_ARCHIVED`,
          resourceType: TAXONOMY_RESOURCE[kind],
          resourceId,
          requestId,
        },
        client,
      );

      await this.idempotency.completePost(client, claim.recordId, 200, { resourceId });
      return row;
    });

    return this.toItem(updated);
  }

  private async fetch(
    kind: TaxonomyKind,
    id: string,
    client?: PoolClient,
    lock = false,
  ): Promise<TaxonomyRow | null> {
    const table = TAXONOMY_TABLE[kind];
    const sql = `
        SELECT id, name, slug, description, display_order, is_active,
               archived_at, revision, created_at, updated_at
        FROM app_database.${table}
        WHERE id = $1
        ${lock ? 'FOR UPDATE' : ''}
      `;
    const result = client
      ? await client.query<TaxonomyRow>(sql, [id])
      : await this.database.query<TaxonomyRow>(sql, [id]);
    return result.rows[0] ?? null;
  }

  private toItem(row: TaxonomyRow): TaxonomyItemDto {
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      description: row.description,
      displayOrder: row.display_order,
      isActive: row.is_active,
      archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
      revision: row.revision,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  private async buildUniqueSlug(
    client: PoolClient,
    table: string,
    name: string,
  ): Promise<string> {
    const base = this.slugify(name);
    const existing = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM app_database.${table} WHERE slug = $1) AS exists`,
      [base],
    );
    if (!existing.rows[0].exists) {
      return base;
    }
    return `${base.slice(0, 130)}-${randomBytes(3).toString('hex')}`;
  }

  private slugify(name: string): string {
    const base = name
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 140);
    return base || 'item';
  }

  private normalizeLower(value: string): string {
    return value.trim().normalize('NFKC').toLowerCase().slice(0, 120);
  }

  private normalizeNullable(value?: string | null): string | null {
    if (value === undefined || value === null) return null;
    const trimmed = value.trim();
    return trimmed ? trimmed.normalize('NFKC') : null;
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

  private notFound(kind: TaxonomyKind): ApiException {
    return new ApiException(
      ErrorCodes.NotFound,
      `${TAXONOMY_RESOURCE[kind]} not found.`,
      HttpStatus.NOT_FOUND,
    );
  }

  private mapWriteError(error: unknown, kind: TaxonomyKind): ApiException {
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
        `A ${TAXONOMY_RESOURCE[kind]} with this name already exists.`,
        HttpStatus.CONFLICT,
      );
    }
    throw error;
  }
}
