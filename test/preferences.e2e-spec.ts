import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import {
  HttpStatus,
  type INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { CognitoTokenVerifierService } from '@app/auth/cognito-token-verifier.service';
import { DatabaseService } from '@app/database/database.service';
import { AppModule } from '../apps/api/src/app.module';

process.env.REDIS_URL = '';

const SHORT = randomUUID().slice(0, 8);
const ISSUER = `https://e2e-pref/${randomUUID()}`;
const SUBJECT = `e2e-pref-${randomUUID()}`;
const BEARER = 'Bearer e2e-pref-token';
const READER_AUTH = {
  sub: SUBJECT,
  groups: [],
  tokenUse: 'access',
  claims: { iss: ISSUER },
};

interface Envelope<T> {
  data: T;
}

describe('Preferences (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let db: DatabaseService;
  let readerUserId: string;
  let genreId: string;
  let themeId: string;
  let moodId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CognitoTokenVerifierService)
      .useValue({ verify: () => Promise.resolve(READER_AUTH) })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1', {
      exclude: ['health/live', 'health/ready', 'metrics'],
    });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY,
      }),
    );
    await app.init();
    httpServer = app.getHttpServer() as Server;
    db = moduleRef.get(DatabaseService);

    const reader = await db.query<{ id: string }>(
      `INSERT INTO app_database.users (status) VALUES ('ACTIVE') RETURNING id`,
    );
    readerUserId = reader.rows[0].id;
    await db.query(
      `INSERT INTO app_database.user_auth_identities (user_id, provider, issuer, subject)
       VALUES ($1, 'COGNITO', $2, $3)`,
      [readerUserId, ISSUER, SUBJECT],
    );

    const genre = await db.query<{ id: string }>(
      `INSERT INTO app_database.genres (name, normalized_name, slug) VALUES ('Pref Genre', $1, $1) RETURNING id`,
      [`pref-genre-${SHORT}`],
    );
    genreId = genre.rows[0].id;
    const theme = await db.query<{ id: string }>(
      `INSERT INTO app_database.themes (name, normalized_name, slug) VALUES ('Pref Theme', $1, $1) RETURNING id`,
      [`pref-theme-${SHORT}`],
    );
    themeId = theme.rows[0].id;
    const mood = await db.query<{ id: string }>(
      `INSERT INTO app_database.moods (name, normalized_name, slug) VALUES ('Pref Mood', $1, $1) RETURNING id`,
      [`pref-mood-${SHORT}`],
    );
    moodId = mood.rows[0].id;
  });

  afterAll(async () => {
    if (db && readerUserId) {
      await db.withTransaction(async (client) => {
        await client.query('SET LOCAL session_replication_role = replica');
        for (const table of [
          'user_genre_preferences',
          'user_theme_preferences',
          'user_mood_preferences',
          'user_reader_settings',
          'notification_preferences',
        ]) {
          await client.query(
            `DELETE FROM app_database.${table} WHERE user_id = $1`,
            [readerUserId],
          );
        }
        await client.query('DELETE FROM app_database.genres WHERE id = $1', [genreId]);
        await client.query('DELETE FROM app_database.themes WHERE id = $1', [themeId]);
        await client.query('DELETE FROM app_database.moods WHERE id = $1', [moodId]);
        await client.query(
          'DELETE FROM app_database.user_auth_identities WHERE user_id = $1',
          [readerUserId],
        );
        await client.query('DELETE FROM app_database.users WHERE id = $1', [
          readerUserId,
        ]);
      });
    }
    await app?.close();
  });

  it('requires authentication', async () => {
    await request(httpServer).get('/api/v1/me/preferences').expect(401);
  });

  describe('/me/preferences (taxonomy)', () => {
    it('returns empty selections for a fresh user', async () => {
      const res = await request(httpServer)
        .get('/api/v1/me/preferences')
        .set('Authorization', BEARER)
        .expect(200);
      const body = (
        res.body as Envelope<{
          genreIds: string[];
          themeIds: string[];
          moodIds: string[];
          configuredAt: string | null;
        }>
      ).data;
      expect(body).toEqual({
        genreIds: [],
        themeIds: [],
        moodIds: [],
        configuredAt: null,
      });
    });

    it('rejects reader-settings fields in the body (whitelist)', async () => {
      await request(httpServer)
        .put('/api/v1/me/preferences')
        .set('Authorization', BEARER)
        .send({ theme: 'DARK' })
        .expect(422);
    });

    it('rejects an unknown genre id with 422', async () => {
      await request(httpServer)
        .put('/api/v1/me/preferences')
        .set('Authorization', BEARER)
        .send({ genreIds: [randomUUID()] })
        .expect(422);
    });

    it('persists and re-reads selections, marking configuredAt', async () => {
      const put = await request(httpServer)
        .put('/api/v1/me/preferences')
        .set('Authorization', BEARER)
        .send({ genreIds: [genreId], themeIds: [themeId], moodIds: [moodId] })
        .expect(200);
      const body = (put.body as Envelope<{ configuredAt: string | null }>).data;
      expect(body).toMatchObject({
        genreIds: [genreId],
        themeIds: [themeId],
        moodIds: [moodId],
      });
      expect(body.configuredAt).not.toBeNull();

      const get = await request(httpServer)
        .get('/api/v1/me/preferences')
        .set('Authorization', BEARER)
        .expect(200);
      expect((get.body as Envelope<unknown>).data).toEqual(body);
    });
  });

  describe('/me/reader-settings', () => {
    it('returns defaults with an ETag', async () => {
      const res = await request(httpServer)
        .get('/api/v1/me/reader-settings')
        .set('Authorization', BEARER)
        .expect(200);
      expect(res.headers.etag).toBe('"0"');
      expect((res.body as Envelope<{ theme: string }>).data.theme).toBe('SYSTEM');
    });

    it('updates settings and bumps the revision', async () => {
      const put = await request(httpServer)
        .put('/api/v1/me/reader-settings')
        .set('Authorization', BEARER)
        .send({ theme: 'DARK', fontSize: 1.25, pagingMode: 'SCROLL' })
        .expect(200);
      const body = (put.body as Envelope<{ theme: string; fontSize: number; revision: number }>).data;
      expect(body.theme).toBe('DARK');
      expect(body.fontSize).toBe(1.25);
      expect(body.revision).toBeGreaterThanOrEqual(1);
    });

    it('rejects a stale If-Match with 412', async () => {
      await request(httpServer)
        .put('/api/v1/me/reader-settings')
        .set('Authorization', BEARER)
        .set('If-Match', '"999"')
        .send({ theme: 'LIGHT' })
        .expect(412);
    });
  });

  describe('/me/notification-preferences', () => {
    it('rejects an unknown category with 422', async () => {
      await request(httpServer)
        .put('/api/v1/me/notification-preferences')
        .set('Authorization', BEARER)
        .send({ preferences: [{ categoryCode: 'NOT_A_CATEGORY', enabled: true }] })
        .expect(422);
    });

    it('upserts and re-reads known categories', async () => {
      await request(httpServer)
        .put('/api/v1/me/notification-preferences')
        .set('Authorization', BEARER)
        .send({ preferences: [{ categoryCode: 'NEW_RELEASES', enabled: false }] })
        .expect(200);
      const get = await request(httpServer)
        .get('/api/v1/me/notification-preferences')
        .set('Authorization', BEARER)
        .expect(200);
      const body = (
        get.body as Envelope<{ preferences: { categoryCode: string; enabled: boolean }[] }>
      ).data;
      expect(body.preferences).toEqual([
        { categoryCode: 'NEW_RELEASES', enabled: false },
      ]);
    });
  });
});
