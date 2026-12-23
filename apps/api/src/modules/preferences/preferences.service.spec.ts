import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import type { UserContextService } from '@app/auth/user-context.service';
import type { DatabaseService } from '@app/database/database.service';
import { PreferencesService } from './preferences.service';

type QueryResultLike = { rows: unknown[]; rowCount: number };
type QueryFn = (text: string, values?: unknown[]) => Promise<QueryResultLike>;

const AUTH = {
  sub: 's',
  groups: [],
  tokenUse: 'access',
  claims: { iss: 'i' },
} as AuthUser;

interface Options {
  readerSettingsRow?: Record<string, unknown> | null;
  genreIds?: string[];
  themeIds?: string[];
  moodIds?: string[];
  notifications?: { category_code: string; enabled: boolean }[];
  configuredAt?: Date | null;
  existingTaxonomyCount?: number | null;
}

function makeHarness(options: Options = {}) {
  const calls: { sql: string; values?: unknown[] }[] = [];

  const query: QueryFn = (sql: string, values?: unknown[]) => {
    calls.push({ sql, values });
    const head = sql.trim().slice(0, 6).toUpperCase();

    if (/count\(\*\)::text AS n/.test(sql)) {
      const n =
        options.existingTaxonomyCount ??
        (Array.isArray(values?.[0]) ? (values?.[0] as unknown[]).length : 0);
      return Promise.resolve({ rows: [{ n: String(n) }], rowCount: 1 });
    }
    if (head === 'SELECT' && /user_reader_settings/.test(sql)) {
      const row = options.readerSettingsRow ?? null;
      return Promise.resolve({ rows: row ? [row] : [], rowCount: row ? 1 : 0 });
    }
    if (head === 'SELECT' && /user_genre_preferences/.test(sql)) {
      return Promise.resolve({
        rows: [
          {
            genre_ids: options.genreIds ?? [],
            theme_ids: options.themeIds ?? [],
            mood_ids: options.moodIds ?? [],
            preferences_configured_at: options.configuredAt ?? null,
          },
        ],
        rowCount: 1,
      });
    }
    if (head === 'SELECT' && /notification_preferences/.test(sql)) {
      const rows = options.notifications ?? [];
      return Promise.resolve({ rows, rowCount: rows.length });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  };

  const database = {
    query: jest.fn(query),
    withTransaction: (op: (c: { query: QueryFn }) => Promise<unknown>) =>
      op({ query: jest.fn(query) }),
  } as unknown as DatabaseService;

  const userContext = {
    resolve: jest.fn().mockResolvedValue({ userId: 'u1' }),
  } as unknown as UserContextService;

  return { service: new PreferencesService(database, userContext), calls };
}

describe('PreferencesService', () => {
  describe('/me/preferences (taxonomy)', () => {
    it('returns empty selections and null configuredAt for a fresh user', async () => {
      const { service } = makeHarness();
      const result = await service.getPreferences(AUTH);
      expect(result).toEqual({
        genreIds: [],
        themeIds: [],
        moodIds: [],
        configuredAt: null,
      });
    });

    it('projects stored selections and configuredAt', async () => {
      const { service } = makeHarness({
        genreIds: ['g1', 'g2'],
        configuredAt: new Date('2026-02-01T00:00:00Z'),
      });
      const result = await service.getPreferences(AUTH);
      expect(result.genreIds).toEqual(['g1', 'g2']);
      expect(result.configuredAt).toBe('2026-02-01T00:00:00.000Z');
    });

    it('reads back all preferences with one query on the transaction client', async () => {
      const { service, calls } = makeHarness({
        genreIds: ['g1'],
        themeIds: ['t1'],
        moodIds: ['m1'],
      });
      const result = await service.updatePreferences(AUTH, { genreIds: ['g1'] });
      const reads = calls.filter(
        ({ sql }) => /^\s*SELECT/i.test(sql) && !/count\(\*\)/i.test(sql),
      );
      expect(reads).toHaveLength(1);
      expect(reads[0].values).toEqual(['u1']);
      expect(result).toMatchObject({
        genreIds: ['g1'],
        themeIds: ['t1'],
        moodIds: ['m1'],
      });
    });

    it('replaces taxonomy (de-duplicated) and marks configured', async () => {
      const { service, calls } = makeHarness({ genreIds: ['g1'] });
      await service.updatePreferences(AUTH, { genreIds: ['g1', 'g1'] });
      const sql = calls.map((c) => c.sql).join('\n');
      expect(sql).toMatch(/DELETE FROM app_database\.user_genre_preferences/);
      expect(sql).toMatch(/INSERT INTO app_database\.user_genre_preferences/);
      expect(sql).toMatch(/preferences_configured_at = now\(\)/);
      const insert = calls.find((c) =>
        /INSERT INTO app_database\.user_genre_preferences/.test(c.sql),
      );
      expect(insert?.values?.[1]).toEqual(['g1']);
    });

    it('rejects unknown taxonomy ids with 422', async () => {
      const { service } = makeHarness({ existingTaxonomyCount: 1 });
      await expect(
        service.updatePreferences(AUTH, {
          genreIds: ['11111111-1111-1111-1111-111111111111', 'missing'],
        }),
      ).rejects.toMatchObject({ code: ErrorCodes.ValidationFailed });
    });
  });

  describe('/me/reader-settings', () => {
    it('returns defaults with revision 0 when unset', async () => {
      const { service } = makeHarness();
      const result = await service.getReaderSettings(AUTH);
      expect(result).toMatchObject({
        theme: 'SYSTEM',
        pagingMode: 'PAGED',
        fontSize: 1,
        revision: 0,
      });
    });

    it('merges a partial update and upserts', async () => {
      const { service, calls } = makeHarness();
      await service.updateReaderSettings(AUTH, { theme: 'DARK' });
      const sql = calls.map((c) => c.sql).join('\n');
      expect(sql).toMatch(/INSERT INTO app_database\.user_reader_settings/);
      expect(sql).toMatch(/revision = app_database\.user_reader_settings\.revision \+ 1/);
    });

    it('rejects a stale If-Match with 412', async () => {
      const { service } = makeHarness({
        readerSettingsRow: {
          font_family: null,
          font_size: '1.00',
          line_height: '1.50',
          margin_horizontal: 16,
          margin_vertical: 16,
          theme: 'SYSTEM',
          paging_mode: 'PAGED',
          revision: 5,
        },
      });
      await expect(
        service.updateReaderSettings(AUTH, { theme: 'DARK' }, '"4"'),
      ).rejects.toMatchObject({ code: ErrorCodes.StaleResourceVersion });
    });
  });

  describe('/me/notification-preferences', () => {
    it('upserts known categories', async () => {
      const { service, calls } = makeHarness({
        notifications: [{ category_code: 'NEW_RELEASES', enabled: false }],
      });
      const result = await service.updateNotificationPreferences(AUTH, {
        preferences: [{ categoryCode: 'NEW_RELEASES', enabled: false }],
      });
      expect(result.preferences).toEqual([
        { categoryCode: 'NEW_RELEASES', enabled: false },
      ]);
      const sql = calls.map((c) => c.sql).join('\n');
      expect(sql).toMatch(/INSERT INTO app_database\.notification_preferences/);
    });

    it('rejects an unknown category with 422', async () => {
      const { service } = makeHarness();
      await expect(
        service.updateNotificationPreferences(AUTH, {
          preferences: [{ categoryCode: 'NOT_A_CATEGORY', enabled: true }],
        }),
      ).rejects.toMatchObject({ code: ErrorCodes.ValidationFailed });
    });
  });
});
