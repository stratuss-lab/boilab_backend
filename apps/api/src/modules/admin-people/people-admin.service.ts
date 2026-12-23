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
import type { CreatePersonDto } from './dto/create-person.dto';
import type { UpdatePersonDto } from './dto/update-person.dto';
import type { ListPeopleQueryDto } from './dto/list-people-query.dto';
import type {
  PersonItemDto,
  PersonListResponseDto,
} from './dto/person-response.dto';
import {
  PERSON_RESOURCE,
  PERSON_TABLE,
  type PersonKind,
} from './person-kind';

interface PersonRow extends QueryResultRow {
  id: string;
  name: string;
  sort_name: string | null;
  slug: string;
  bio: string | null;
  website: string | null;
  is_active: boolean;
  archived_at: Date | null;
  revision: number;
  created_at: Date;
  updated_at: Date;
}

const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class PeopleAdminService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly staffContext: StaffContextService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async list(
    kind: PersonKind,
    query: ListPeopleQueryDto,
  ): Promise<PersonListResponseDto> {
    const table = PERSON_TABLE[kind];
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (query.q) {
      values.push(`%${this.normalizeLower(query.q)}%`);
      conditions.push(`search_text_normalized LIKE $${values.length}`);
    }
    if (query.isActive !== undefined) {
      values.push(query.isActive);
      conditions.push(`is_active = $${values.length}`);
    }

    const where = conditions.length
      ? `WHERE ${conditions.join(' AND ')}`
      : '';

    const orderBy =
      query.sort === 'newest'
        ? 'created_at DESC'
        : query.sort === 'updated'
          ? 'updated_at DESC'
          : 'coalesce(sort_name, normalized_name) ASC';

    const totalResult = await this.database.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM app_database.${table} ${where}`,
      values,
    );
    const total = Number(totalResult.rows[0].total);

    const offset = (query.page - 1) * query.limit;
    const rows = await this.database.query<PersonRow>(
      `
        SELECT id, name, sort_name, slug, bio, website, is_active,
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

  async get(kind: PersonKind, id: string): Promise<PersonItemDto> {
    const row = await this.fetch(kind, id);
    if (!row) {
      throw this.notFound(kind);
    }
    return this.toItem(row);
  }

  async create(
    kind: PersonKind,
    auth: AuthUser,
    dto: CreatePersonDto,
    key: string,
    requestId?: string,
  ): Promise<PersonItemDto> {
    const staff = await this.staffContext.resolve(auth);
    const table = PERSON_TABLE[kind];
    const name = dto.name.trim().normalize('NFKC');
    const sortName = this.normalizeNullable(dto.sortName);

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
        const inserted = await client.query<PersonRow>(
          `
            INSERT INTO app_database.${table}
              (name, normalized_name, sort_name, slug, bio, website,
               search_text_normalized)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id, name, sort_name, slug, bio, website, is_active,
                      archived_at, revision, created_at, updated_at
          `,
          [
            name,
            this.normalizeLower(name),
            sortName,
            slug,
            this.normalizeNullable(dto.bio),
            this.normalizeNullable(dto.website),
            this.buildSearchText(name, sortName),
          ],
        );
        const row = inserted.rows[0];

        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: `${kind}_CREATED`,
            resourceType: PERSON_RESOURCE[kind],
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
    kind: PersonKind,
    auth: AuthUser,
    id: string,
    dto: UpdatePersonDto,
    ifMatch: string | undefined,
    requestId?: string,
  ): Promise<PersonItemDto> {
    const staff = await this.staffContext.resolve(auth);
    const table = PERSON_TABLE[kind];
    const expectedRevision = this.parseIfMatch(ifMatch);

    try {
      const updated = await this.database.withTransaction(async (client) => {
        const current = await client.query<{
          name: string;
          sort_name: string | null;
          revision: number;
        }>(
          `SELECT name, sort_name, revision FROM app_database.${table}
           WHERE id = $1 FOR UPDATE`,
          [id],
        );
        if (!current.rows[0]) {
          throw this.notFound(kind);
        }
        if (current.rows[0].revision !== expectedRevision) {
          throw new ApiException(
            ErrorCodes.StaleResourceVersion,
            `${PERSON_RESOURCE[kind]} has been modified by someone else.`,
            HttpStatus.PRECONDITION_FAILED,
          );
        }

        const name = dto.name
          ? dto.name.trim().normalize('NFKC')
          : current.rows[0].name;
        const sortName =
          dto.sortName === undefined
            ? current.rows[0].sort_name
            : this.normalizeNullable(dto.sortName);

        const result = await client.query<PersonRow>(
          `
            UPDATE app_database.${table}
            SET
              name = $2,
              normalized_name = $3,
              sort_name = $4,
              bio = CASE WHEN $5::boolean THEN $6 ELSE bio END,
              website = CASE WHEN $7::boolean THEN $8 ELSE website END,
              search_text_normalized = $9,
              is_active = COALESCE($10::boolean, is_active),
              archived_at = CASE
                WHEN $10::boolean IS NULL THEN archived_at
                WHEN $10::boolean = false THEN now()
                ELSE NULL
              END,
              revision = revision + 1,
              updated_at = now()
            WHERE id = $1
            RETURNING id, name, sort_name, slug, bio, website, is_active,
                      archived_at, revision, created_at, updated_at
          `,
          [
            id,
            name,
            this.normalizeLower(name),
            sortName,
            dto.bio !== undefined,
            dto.bio === undefined ? null : this.normalizeNullable(dto.bio),
            dto.website !== undefined,
            dto.website === undefined
              ? null
              : this.normalizeNullable(dto.website),
            this.buildSearchText(name, sortName),
            dto.isActive ?? null,
          ],
        );
        const row = result.rows[0];

        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: `${kind}_UPDATED`,
            resourceType: PERSON_RESOURCE[kind],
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
    kind: PersonKind,
    auth: AuthUser,
    id: string,
    key: string,
    requestId?: string,
  ): Promise<PersonItemDto> {
    return this.setActive(kind, auth, id, false, key, requestId);
  }

  async restore(
    kind: PersonKind,
    auth: AuthUser,
    id: string,
    key: string,
    requestId?: string,
  ): Promise<PersonItemDto> {
    return this.setActive(kind, auth, id, true, key, requestId);
  }

  private async setActive(
    kind: PersonKind,
    auth: AuthUser,
    id: string,
    active: boolean,
    key: string,
    requestId?: string,
  ): Promise<PersonItemDto> {
    const staff = await this.staffContext.resolve(auth);
    const table = PERSON_TABLE[kind];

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

      const result = await client.query<PersonRow>(
        `
          UPDATE app_database.${table}
          SET is_active = $2,
              archived_at = CASE WHEN $2 THEN NULL ELSE now() END,
              revision = revision + 1,
              updated_at = now()
          WHERE id = $1
          RETURNING id, name, sort_name, slug, bio, website, is_active,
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
          resourceType: PERSON_RESOURCE[kind],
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
    kind: PersonKind,
    id: string,
    client?: PoolClient,
    lock = false,
  ): Promise<PersonRow | null> {
    const table = PERSON_TABLE[kind];
    const sql = `
        SELECT id, name, sort_name, slug, bio, website, is_active,
               archived_at, revision, created_at, updated_at
        FROM app_database.${table}
        WHERE id = $1
        ${lock ? 'FOR UPDATE' : ''}
      `;
    const result = client
      ? await client.query<PersonRow>(sql, [id])
      : await this.database.query<PersonRow>(sql, [id]);
    return result.rows[0] ?? null;
  }

  private toItem(row: PersonRow): PersonItemDto {
    return {
      id: row.id,
      name: row.name,
      sortName: row.sort_name,
      slug: row.slug,
      bio: row.bio,
      website: row.website,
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
    return `${base.slice(0, 210)}-${randomBytes(3).toString('hex')}`;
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
      .slice(0, 220);
    return base || 'person';
  }

  private buildSearchText(name: string, sortName: string | null): string {
    return [name, sortName]
      .filter((part): part is string => Boolean(part))
      .join(' ')
      .normalize('NFKC')
      .toLowerCase();
  }

  private normalizeLower(value: string): string {
    return value.trim().normalize('NFKC').toLowerCase().slice(0, 200);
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

  private notFound(kind: PersonKind): ApiException {
    return new ApiException(
      ErrorCodes.NotFound,
      `${PERSON_RESOURCE[kind]} not found.`,
      HttpStatus.NOT_FOUND,
    );
  }

  private mapWriteError(error: unknown, kind: PersonKind): ApiException {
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
        `A ${PERSON_RESOURCE[kind]} with a conflicting unique value already exists.`,
        HttpStatus.CONFLICT,
      );
    }
    throw error;
  }
}
