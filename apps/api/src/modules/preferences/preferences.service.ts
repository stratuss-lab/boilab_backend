import { HttpStatus, Injectable } from '@nestjs/common';
import type { QueryResult, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { UserContextService } from '@app/auth/user-context.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { DatabaseService } from '@app/database/database.service';
import type { PreferencesDto } from './dto/preferences-response.dto';
import type { ReaderSettingsDto } from './dto/reader-settings.dto';
import type { NotificationPreferencesDto } from './dto/notification-preferences.dto';
import type { UpdatePreferencesDto } from './dto/update-preferences.dto';
import type { UpdateReaderSettingsDto } from './dto/reader-settings.dto';
import type { UpdateNotificationPreferencesDto } from './dto/notification-preferences.dto';

/**
 * Minimal executor shared by DatabaseService and a transaction PoolClient so
 * read helpers can run either standalone or inside a write transaction.
 */
interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>;
}

interface ReaderSettingsRow extends QueryResultRow {
  font_family: string | null;
  font_size: string;
  line_height: string;
  margin_horizontal: number;
  margin_vertical: number;
  theme: string;
  paging_mode: string;
  revision: number;
}

const READER_SETTINGS_DEFAULTS: ReaderSettingsDto = {
  fontFamily: null,
  fontSize: 1,
  lineHeight: 1.5,
  marginHorizontal: 16,
  marginVertical: 16,
  theme: 'SYSTEM',
  pagingMode: 'PAGED',
  revision: 0,
};

/**
 * Server-controlled notification categories. Codes are allowlisted here rather
 * than stored per-category so new categories ship by code review (schema note).
 */
export const NOTIFICATION_CATEGORIES = [
  'NEW_RELEASES',
  'RECOMMENDATIONS',
  'FEEDBACK_UPDATES',
  'READING_REMINDERS',
  'ACCOUNT',
] as const;

const TAXONOMY_TABLES = {
  genre: { link: 'user_genre_preferences', fk: 'genre_id', source: 'genres' },
  theme: { link: 'user_theme_preferences', fk: 'theme_id', source: 'themes' },
  mood: { link: 'user_mood_preferences', fk: 'mood_id', source: 'moods' },
} as const;

type TaxonomyKind = keyof typeof TAXONOMY_TABLES;

@Injectable()
export class PreferencesService {
  constructor(
    private readonly database: DatabaseService,
    private readonly userContext: UserContextService,
  ) {}

  // ---------------------------------------------------------------------------
  // /me/preferences — taxonomy affinity (MVP)
  // ---------------------------------------------------------------------------

  async getPreferences(auth: AuthUser): Promise<PreferencesDto> {
    const { userId } = await this.userContext.resolve(auth);
    return this.readTaxonomyPreferences(this.database, userId);
  }

  async updatePreferences(
    auth: AuthUser,
    dto: UpdatePreferencesDto,
  ): Promise<PreferencesDto> {
    const { userId } = await this.userContext.resolve(auth);

    return this.database.withTransaction(async (client) => {
      if (dto.genreIds) {
        await this.replaceTaxonomy(client, userId, 'genre', dto.genreIds);
      }
      if (dto.themeIds) {
        await this.replaceTaxonomy(client, userId, 'theme', dto.themeIds);
      }
      if (dto.moodIds) {
        await this.replaceTaxonomy(client, userId, 'mood', dto.moodIds);
      }

      const taxonomyTouched =
        dto.genreIds !== undefined ||
        dto.themeIds !== undefined ||
        dto.moodIds !== undefined;
      if (taxonomyTouched) {
        await client.query(
          `
            UPDATE app_database.users
            SET preferences_configured_at = now(), updated_at = now()
            WHERE id = $1 AND preferences_configured_at IS NULL
          `,
          [userId],
        );
      }

      return this.readTaxonomyPreferences(client, userId);
    });
  }

  // ---------------------------------------------------------------------------
  // /me/reader-settings — reader display settings (P1)
  // ---------------------------------------------------------------------------

  async getReaderSettings(auth: AuthUser): Promise<ReaderSettingsDto> {
    const { userId } = await this.userContext.resolve(auth);
    return this.readReaderSettings(this.database, userId);
  }

  async updateReaderSettings(
    auth: AuthUser,
    patch: UpdateReaderSettingsDto,
    ifMatch?: string,
  ): Promise<ReaderSettingsDto> {
    const { userId } = await this.userContext.resolve(auth);

    return this.database.withTransaction(async (client) => {
      const current = await this.readReaderSettings(client, userId);
      this.assertRevisionMatches(ifMatch, current.revision);

      const merged = {
        fontFamily:
          patch.fontFamily !== undefined ? patch.fontFamily : current.fontFamily,
        fontSize: patch.fontSize ?? current.fontSize,
        lineHeight: patch.lineHeight ?? current.lineHeight,
        marginHorizontal: patch.marginHorizontal ?? current.marginHorizontal,
        marginVertical: patch.marginVertical ?? current.marginVertical,
        theme: patch.theme ?? current.theme,
        pagingMode: patch.pagingMode ?? current.pagingMode,
      };

      await client.query(
        `
          INSERT INTO app_database.user_reader_settings
            (user_id, font_family, font_size, line_height,
             margin_horizontal, margin_vertical, theme, paging_mode)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          ON CONFLICT (user_id) DO UPDATE SET
            font_family = EXCLUDED.font_family,
            font_size = EXCLUDED.font_size,
            line_height = EXCLUDED.line_height,
            margin_horizontal = EXCLUDED.margin_horizontal,
            margin_vertical = EXCLUDED.margin_vertical,
            theme = EXCLUDED.theme,
            paging_mode = EXCLUDED.paging_mode,
            revision = app_database.user_reader_settings.revision + 1,
            updated_at = now()
        `,
        [
          userId,
          merged.fontFamily,
          merged.fontSize,
          merged.lineHeight,
          merged.marginHorizontal,
          merged.marginVertical,
          merged.theme,
          merged.pagingMode,
        ],
      );

      return this.readReaderSettings(client, userId);
    });
  }

  // ---------------------------------------------------------------------------
  // /me/notification-preferences — per-category toggles (P1)
  // ---------------------------------------------------------------------------

  async getNotificationPreferences(
    auth: AuthUser,
  ): Promise<NotificationPreferencesDto> {
    const { userId } = await this.userContext.resolve(auth);
    return this.readNotificationPreferences(this.database, userId);
  }

  async updateNotificationPreferences(
    auth: AuthUser,
    dto: UpdateNotificationPreferencesDto,
  ): Promise<NotificationPreferencesDto> {
    const { userId } = await this.userContext.resolve(auth);

    for (const pref of dto.preferences) {
      if (!NOTIFICATION_CATEGORIES.includes(pref.categoryCode as never)) {
        throw new ApiException(
          ErrorCodes.ValidationFailed,
          `Unknown notification category: ${pref.categoryCode}.`,
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
    }

    return this.database.withTransaction(async (client) => {
      for (const pref of dto.preferences) {
        await client.query(
          `
            INSERT INTO app_database.notification_preferences
              (user_id, category_code, enabled)
            VALUES ($1, $2, $3)
            ON CONFLICT (user_id, category_code)
            DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()
          `,
          [userId, pref.categoryCode, pref.enabled],
        );
      }
      return this.readNotificationPreferences(client, userId);
    });
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private async replaceTaxonomy(
    executor: Queryable,
    userId: string,
    kind: TaxonomyKind,
    ids: string[],
  ): Promise<void> {
    const table = TAXONOMY_TABLES[kind];
    const unique = [...new Set(ids)];

    if (unique.length > 0) {
      const found = await executor.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM app_database.${table.source} WHERE id = ANY($1::uuid[]) AND archived_at IS NULL`,
        [unique],
      );
      if (Number(found.rows[0].n) !== unique.length) {
        throw new ApiException(
          ErrorCodes.ValidationFailed,
          `One or more ${kind} ids do not exist or are archived.`,
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
    }

    await executor.query(
      `DELETE FROM app_database.${table.link} WHERE user_id = $1`,
      [userId],
    );

    if (unique.length > 0) {
      await executor.query(
        `
          INSERT INTO app_database.${table.link} (user_id, ${table.fk}, preference_rank)
          SELECT $1, t.id, t.rank
          FROM unnest($2::uuid[]) WITH ORDINALITY AS t(id, rank)
        `,
        [userId, unique],
      );
    }
  }

  private async readTaxonomyPreferences(
    executor: Queryable,
    userId: string,
  ): Promise<PreferencesDto> {
    // A write transaction uses one pg client. Read all four values in one statement.
    const { rows } = await executor.query<{
      genre_ids: string[];
      theme_ids: string[];
      mood_ids: string[];
      preferences_configured_at: Date | null;
    }>(
      `
        SELECT
          ARRAY(
            SELECT genre_id FROM app_database.user_genre_preferences
            WHERE user_id = u.id
            ORDER BY preference_rank ASC NULLS LAST, created_at ASC
          ) AS genre_ids,
          ARRAY(
            SELECT theme_id FROM app_database.user_theme_preferences
            WHERE user_id = u.id
            ORDER BY preference_rank ASC NULLS LAST, created_at ASC
          ) AS theme_ids,
          ARRAY(
            SELECT mood_id FROM app_database.user_mood_preferences
            WHERE user_id = u.id
            ORDER BY preference_rank ASC NULLS LAST, created_at ASC
          ) AS mood_ids,
          u.preferences_configured_at
        FROM app_database.users AS u
        WHERE u.id = $1
      `,
      [userId],
    );

    const row = rows[0];
    return {
      genreIds: row?.genre_ids ?? [],
      themeIds: row?.theme_ids ?? [],
      moodIds: row?.mood_ids ?? [],
      configuredAt: row?.preferences_configured_at?.toISOString() ?? null,
    };
  }

  private async readReaderSettings(
    executor: Queryable,
    userId: string,
  ): Promise<ReaderSettingsDto> {
    const result = await executor.query<ReaderSettingsRow>(
      `
        SELECT font_family, font_size, line_height, margin_horizontal,
               margin_vertical, theme, paging_mode, revision
        FROM app_database.user_reader_settings
        WHERE user_id = $1
      `,
      [userId],
    );
    const row = result.rows[0];
    if (!row) {
      return { ...READER_SETTINGS_DEFAULTS };
    }
    return {
      fontFamily: row.font_family,
      fontSize: Number(row.font_size),
      lineHeight: Number(row.line_height),
      marginHorizontal: row.margin_horizontal,
      marginVertical: row.margin_vertical,
      theme: row.theme,
      pagingMode: row.paging_mode,
      revision: row.revision,
    };
  }

  private async readNotificationPreferences(
    executor: Queryable,
    userId: string,
  ): Promise<NotificationPreferencesDto> {
    const result = await executor.query<{
      category_code: string;
      enabled: boolean;
    }>(
      `
        SELECT category_code, enabled
        FROM app_database.notification_preferences
        WHERE user_id = $1
        ORDER BY category_code ASC
      `,
      [userId],
    );
    return {
      preferences: result.rows.map((row) => ({
        categoryCode: row.category_code,
        enabled: row.enabled,
      })),
    };
  }

  private assertRevisionMatches(
    ifMatch: string | undefined,
    currentRevision: number,
  ): void {
    if (ifMatch === undefined) {
      return;
    }
    const expected = ifMatch.replace(/^(W\/)?"(.*)"$/, '$2').trim();
    if (expected !== String(currentRevision)) {
      throw new ApiException(
        ErrorCodes.StaleResourceVersion,
        'Reader settings have changed since the last read.',
        HttpStatus.PRECONDITION_FAILED,
      );
    }
  }
}
