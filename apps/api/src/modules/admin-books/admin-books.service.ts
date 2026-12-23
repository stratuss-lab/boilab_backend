import { randomBytes } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { StaffContextService } from '@app/auth/staff-context.service';
import { AuditService } from '@app/audit/audit.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import { DatabaseService } from '@app/database/database.service';
import type { CreateBookDto } from './dto/create-book.dto';
import type { UpdateBookDto } from './dto/update-book.dto';
import type { ListBooksQueryDto } from './dto/list-books-query.dto';
import type {
  BookDetailDto,
  BookListResponseDto,
  BookRefDto,
  BookSummaryDto,
  CreateBookResponseDto,
} from './dto/book-response.dto';

interface DetailRow extends QueryResultRow {
  id: string;
  slug: string;
  title: string;
  original_title: string | null;
  subtitle: string | null;
  description: string;
  source_language_id: string;
  reading_language_id: string;
  publisher_id: string | null;
  status: string;
  current_version_id: string | null;
  original_publication_date: Date | string | null;
  published_at: Date | null;
  revision: number;
  created_at: Date;
  updated_at: Date;
  authors: unknown;
  translators: unknown;
  genres: unknown;
  themes: unknown;
  moods: unknown;
}

interface CurrentRow extends QueryResultRow {
  title: string;
  original_title: string | null;
  subtitle: string | null;
  revision: number;
}

interface SummaryRow extends QueryResultRow {
  id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  authors: unknown;
  status: string;
  source_language_id: string;
  reading_language_id: string;
  publisher_id: string | null;
  revision: number;
  published_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const PG_FOREIGN_KEY_VIOLATION = '23503';
const PG_UNIQUE_VIOLATION = '23505';

@Injectable()
export class AdminBooksService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly staffContext: StaffContextService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async createBook(
    auth: AuthUser,
    dto: CreateBookDto,
    key: string,
    requestId?: string,
  ): Promise<CreateBookResponseDto> {
    const staff = await this.staffContext.resolve(auth);

    const title = dto.title.trim().normalize('NFKC');

    try {
      const created = await this.database.withTransaction(
        async (client) => {
          const claim = await this.idempotency.claimPost(client, {
            actorType: 'STAFF', actorId: staff.staffProfileId,
            route: '/api/v1/admin/books', key, payload: dto,
          }, 201);
          if (claim.kind === 'replay') {
            const { id, slug, status, revision } = claim.body;
            if (typeof id !== 'string' || typeof slug !== 'string' ||
                status !== 'DRAFT' || typeof revision !== 'number') {
              throw new Error('Invalid stored book creation result.');
            }
            return { id, slug, status, revision };
          }

          const slug = await this.buildUniqueSlug(client, title);
          const inserted = await client.query<{
            id: string;
            slug: string;
            status: string;
            revision: number;
          }>(
            `
              INSERT INTO app_database.books (
                slug, title, title_normalized, original_title, subtitle,
                description, source_language_id, reading_language_id,
                publisher_id, original_publication_date,
                search_text_normalized, created_by_staff_id, updated_by_staff_id
              )
              VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12
              )
              RETURNING id, slug, status, revision
            `,
            [
              slug,
              title,
              this.normalizeLower(title),
              this.normalizeNullable(dto.originalTitle),
              this.normalizeNullable(dto.subtitle),
              dto.description.trim(),
              dto.sourceLanguageId,
              dto.readingLanguageId,
              dto.publisherId ?? null,
              dto.originalPublicationDate ?? null,
              this.buildSearchText(
                title,
                dto.originalTitle,
                dto.subtitle,
              ),
              staff.staffProfileId,
            ],
          );

          const book = inserted.rows[0];

          await this.insertAuthors(client, book.id, dto.authorIds);
          await this.insertTranslators(
            client,
            book.id,
            dto.translatorIds,
          );
          await this.insertTaxonomy(
            client,
            'book_genres',
            'genre_id',
            book.id,
            dto.genreIds,
          );
          await this.insertTaxonomy(
            client,
            'book_themes',
            'theme_id',
            book.id,
            dto.themeIds,
          );
          await this.insertTaxonomy(
            client,
            'book_moods',
            'mood_id',
            book.id,
            dto.moodIds,
          );

          await this.audit.record(
            {
              actorType: 'STAFF',
              actorStaffProfileId: staff.staffProfileId,
              action: 'BOOK_CREATED',
              resourceType: 'book',
              resourceId: book.id,
              requestId,
              metadata: { slug: book.slug, title },
            },
            client,
          );

          await this.idempotency.completePost(client, claim.recordId, 201, {
            id: book.id, slug: book.slug, status: book.status, revision: book.revision,
          });
          return book;
        },
      );

      return {
        id: created.id,
        slug: created.slug,
        status: created.status,
        revision: created.revision,
      };
    } catch (error) {
      throw this.mapWriteError(error);
    }
  }

  async listBooks(
    query: ListBooksQueryDto,
  ): Promise<BookListResponseDto> {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (query.status) {
      values.push(query.status);
      conditions.push(`b.status = $${values.length}`);
    }

    if (query.q) {
      values.push(`%${query.q.trim().normalize('NFKC').toLowerCase()}%`);
      conditions.push(`b.title_normalized LIKE $${values.length}`);
    }

    if (query.genreId) {
      values.push(query.genreId);
      conditions.push(
        `EXISTS (SELECT 1 FROM app_database.book_genres bg WHERE bg.book_id = b.id AND bg.genre_id = $${values.length})`,
      );
    }

    const where = conditions.length
      ? `WHERE ${conditions.join(' AND ')}`
      : '';

    const orderBy =
      query.sort === 'title'
        ? 'b.title_normalized ASC'
        : query.sort === 'updated'
          ? 'b.updated_at DESC'
          : 'b.created_at DESC';

    const totalResult = await this.database.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM app_database.books b ${where}`,
      values,
    );
    const total = Number(totalResult.rows[0].total);

    const offset = (query.page - 1) * query.limit;
    const rows = await this.database.query<SummaryRow>(
      `
        SELECT
          b.id, b.slug, b.title, b.subtitle, b.status, b.source_language_id,
          b.reading_language_id, b.publisher_id, b.revision,
          b.published_at, b.created_at, b.updated_at,
          (SELECT coalesce(json_agg(json_build_object('id', a.id, 'name', a.name) ORDER BY ba.display_order), '[]'::json)
             FROM app_database.book_authors ba JOIN app_database.authors a ON a.id = ba.author_id WHERE ba.book_id = b.id) AS authors
        FROM app_database.books b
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

  async getBook(
    auth: AuthUser,
    bookId: string,
  ): Promise<BookDetailDto> {
    await this.staffContext.resolve(auth);
    const detail = await this.fetchDetail(this.database, bookId);

    if (!detail) {
      throw this.notFound();
    }

    return detail;
  }

  async updateBook(
    auth: AuthUser,
    bookId: string,
    dto: UpdateBookDto,
    ifMatch: string | undefined,
    requestId?: string,
  ): Promise<BookDetailDto> {
    const staff = await this.staffContext.resolve(auth);
    const expectedRevision = this.parseIfMatch(ifMatch);

    try {
      await this.database.withTransaction(async (client) => {
        const result = await client.query<CurrentRow>(
          `
            SELECT title, original_title, subtitle, revision
            FROM app_database.books
            WHERE id = $1
            FOR UPDATE
          `,
          [bookId],
        );

        const current = result.rows[0];
        if (!current) {
          throw this.notFound();
        }

        if (current.revision !== expectedRevision) {
          throw new ApiException(
            ErrorCodes.StaleResourceVersion,
            'Book has been modified by someone else.',
            HttpStatus.PRECONDITION_FAILED,
          );
        }

        const title = (dto.title ?? current.title)
          .trim()
          .normalize('NFKC');
        const originalTitle =
          dto.originalTitle === undefined
            ? current.original_title
            : this.normalizeNullable(dto.originalTitle);
        const subtitle =
          dto.subtitle === undefined
            ? current.subtitle
            : this.normalizeNullable(dto.subtitle);

        await client.query(
          `
            UPDATE app_database.books
            SET
              title = $2,
              title_normalized = $3,
              original_title = $4,
              subtitle = $5,
              description = COALESCE($6, description),
              source_language_id = COALESCE($7, source_language_id),
              reading_language_id = COALESCE($8, reading_language_id),
              publisher_id = CASE WHEN $9::boolean THEN $10 ELSE publisher_id END,
              original_publication_date = CASE WHEN $11::boolean THEN $12 ELSE original_publication_date END,
              search_text_normalized = $13,
              updated_by_staff_id = $14,
              revision = revision + 1,
              updated_at = now()
            WHERE id = $1
          `,
          [
            bookId,
            title,
            this.normalizeLower(title),
            originalTitle,
            subtitle,
            dto.description?.trim() ?? null,
            dto.sourceLanguageId ?? null,
            dto.readingLanguageId ?? null,
            dto.publisherId !== undefined,
            dto.publisherId ?? null,
            dto.originalPublicationDate !== undefined,
            dto.originalPublicationDate ?? null,
            this.buildSearchText(title, originalTitle, subtitle),
            staff.staffProfileId,
          ],
        );

        await this.replaceRelations(client, bookId, dto);

        await this.audit.record(
          {
            actorType: 'STAFF',
            actorStaffProfileId: staff.staffProfileId,
            action: 'BOOK_UPDATED',
            resourceType: 'book',
            resourceId: bookId,
            requestId,
          },
          client,
        );
      });
    } catch (error) {
      throw this.mapWriteError(error);
    }

    const detail = await this.fetchDetail(this.database, bookId);
    if (!detail) {
      throw this.notFound();
    }
    return detail;
  }

  private async replaceRelations(
    client: PoolClient,
    bookId: string,
    dto: UpdateBookDto,
  ): Promise<void> {
    if (dto.authorIds !== undefined) {
      await client.query(
        'DELETE FROM app_database.book_authors WHERE book_id = $1',
        [bookId],
      );
      await this.insertAuthors(client, bookId, dto.authorIds);
    }
    if (dto.translatorIds !== undefined) {
      await client.query(
        'DELETE FROM app_database.book_translators WHERE book_id = $1',
        [bookId],
      );
      await this.insertTranslators(client, bookId, dto.translatorIds);
    }
    const taxonomy: Array<
      ['book_genres' | 'book_themes' | 'book_moods', string, string[] | undefined]
    > = [
      ['book_genres', 'genre_id', dto.genreIds],
      ['book_themes', 'theme_id', dto.themeIds],
      ['book_moods', 'mood_id', dto.moodIds],
    ];
    for (const [table, column, ids] of taxonomy) {
      if (ids !== undefined) {
        await client.query(
          `DELETE FROM app_database.${table} WHERE book_id = $1`,
          [bookId],
        );
        await this.insertTaxonomy(client, table, column, bookId, ids);
      }
    }
  }

  private async insertAuthors(
    client: PoolClient,
    bookId: string,
    ids: string[] | undefined,
  ): Promise<void> {
    if (!ids?.length) return;
    await client.query(
      `
        INSERT INTO app_database.book_authors (book_id, author_id, role, display_order)
        SELECT $1, a, 'AUTHOR', ord - 1
        FROM unnest($2::uuid[]) WITH ORDINALITY AS t(a, ord)
      `,
      [bookId, ids],
    );
  }

  private async insertTranslators(
    client: PoolClient,
    bookId: string,
    ids: string[] | undefined,
  ): Promise<void> {
    if (!ids?.length) return;
    await client.query(
      `
        INSERT INTO app_database.book_translators (book_id, translator_id, role, display_order)
        SELECT $1, t, 'TRANSLATOR', ord - 1
        FROM unnest($2::uuid[]) WITH ORDINALITY AS u(t, ord)
      `,
      [bookId, ids],
    );
  }

  private async insertTaxonomy(
    client: PoolClient,
    table: 'book_genres' | 'book_themes' | 'book_moods',
    column: string,
    bookId: string,
    ids: string[] | undefined,
  ): Promise<void> {
    if (!ids?.length) return;
    await client.query(
      `
        INSERT INTO app_database.${table} (book_id, ${column})
        SELECT $1, v FROM unnest($2::uuid[]) AS v
      `,
      [bookId, ids],
    );
  }

  private async fetchDetail(
    executor: DatabaseService,
    bookId: string,
  ): Promise<BookDetailDto | null> {
    const result = await executor.query<DetailRow>(
      `
        SELECT
          b.id, b.slug, b.title, b.original_title, b.subtitle, b.description,
          b.source_language_id, b.reading_language_id, b.publisher_id, b.status,
          b.current_version_id, b.original_publication_date, b.published_at,
          b.revision, b.created_at, b.updated_at,
          (SELECT coalesce(json_agg(json_build_object('id', a.id, 'name', a.name) ORDER BY ba.display_order), '[]'::json)
             FROM app_database.book_authors ba JOIN app_database.authors a ON a.id = ba.author_id WHERE ba.book_id = b.id) AS authors,
          (SELECT coalesce(json_agg(json_build_object('id', tr.id, 'name', tr.name) ORDER BY bt.display_order), '[]'::json)
             FROM app_database.book_translators bt JOIN app_database.translators tr ON tr.id = bt.translator_id WHERE bt.book_id = b.id) AS translators,
          (SELECT coalesce(json_agg(json_build_object('id', g.id, 'name', g.name, 'slug', g.slug) ORDER BY g.display_order), '[]'::json)
             FROM app_database.book_genres bg JOIN app_database.genres g ON g.id = bg.genre_id WHERE bg.book_id = b.id) AS genres,
          (SELECT coalesce(json_agg(json_build_object('id', th.id, 'name', th.name, 'slug', th.slug) ORDER BY th.display_order), '[]'::json)
             FROM app_database.book_themes bth JOIN app_database.themes th ON th.id = bth.theme_id WHERE bth.book_id = b.id) AS themes,
          (SELECT coalesce(json_agg(json_build_object('id', m.id, 'name', m.name, 'slug', m.slug) ORDER BY m.display_order), '[]'::json)
             FROM app_database.book_moods bm JOIN app_database.moods m ON m.id = bm.mood_id WHERE bm.book_id = b.id) AS moods
        FROM app_database.books b
        WHERE b.id = $1
      `,
      [bookId],
    );

    const row = result.rows[0];
    return row ? this.toDetail(row) : null;
  }

  private toSummary(row: SummaryRow): BookSummaryDto {
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      subtitle: row.subtitle,
      authors: (row.authors as BookRefDto[]) ?? [],
      status: row.status,
      sourceLanguageId: row.source_language_id,
      readingLanguageId: row.reading_language_id,
      publisherId: row.publisher_id,
      revision: row.revision,
      publishedAt: row.published_at
        ? row.published_at.toISOString()
        : null,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  private toDetail(row: DetailRow): BookDetailDto {
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      status: row.status,
      sourceLanguageId: row.source_language_id,
      readingLanguageId: row.reading_language_id,
      publisherId: row.publisher_id,
      revision: row.revision,
      publishedAt: row.published_at
        ? row.published_at.toISOString()
        : null,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
      originalTitle: row.original_title,
      subtitle: row.subtitle,
      description: row.description,
      originalPublicationDate: this.dateOnly(
        row.original_publication_date,
      ),
      currentVersionId: row.current_version_id,
      authors: this.asArray(row.authors),
      translators: this.asArray(row.translators),
      genres: this.asArray(row.genres),
      themes: this.asArray(row.themes),
      moods: this.asArray(row.moods),
    };
  }

  private asArray<T>(value: unknown): T[] {
    return Array.isArray(value) ? (value as T[]) : [];
  }

  private dateOnly(value: Date | string | null): string | null {
    if (value === null) return null;
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    return value.slice(0, 10);
  }

  private async buildUniqueSlug(client: PoolClient, title: string): Promise<string> {
    const base = this.slugify(title);
    const existing = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM app_database.books WHERE slug = $1) AS exists`,
      [base],
    );
    if (!existing.rows[0].exists) {
      return base;
    }
    return `${base.slice(0, 230)}-${randomBytes(3).toString('hex')}`;
  }

  private slugify(title: string): string {
    const base = title
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 240);
    return base || 'book';
  }

  private buildSearchText(
    title: string,
    originalTitle?: string | null,
    subtitle?: string | null,
  ): string {
    return [title, originalTitle, subtitle]
      .filter((part): part is string => Boolean(part))
      .join(' ')
      .normalize('NFKC');
  }

  private normalizeLower(value: string): string {
    return value.trim().normalize('NFKC').toLowerCase().slice(0, 300);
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

  private notFound(): ApiException {
    return new ApiException(
      ErrorCodes.NotFound,
      'Book not found.',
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
        'One or more referenced records do not exist.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    if (code === PG_UNIQUE_VIOLATION) {
      return new ApiException(
        ErrorCodes.Conflict,
        'A book with a conflicting unique value already exists.',
        HttpStatus.CONFLICT,
      );
    }
    throw error;
  }
}
