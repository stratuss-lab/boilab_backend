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
const ISSUER = `https://e2e-books/${randomUUID()}`;
const SUBJECT = `e2e-books-${randomUUID()}`;
const BEARER = 'Bearer e2e-books-token';
const FAKE_STAFF_AUTH = {
  sub: SUBJECT,
  groups: ['EDITOR'],
  tokenUse: 'access',
  claims: { iss: ISSUER },
};

interface Envelope<T> {
  data: T;
}

describe('Admin Books (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let db: DatabaseService;
  let userId: string;
  let staffProfileId: string;
  let languageId: string;
  let authorId: string;
  let genreId: string;
  let bookId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(CognitoTokenVerifierService)
      .useValue({ verify: () => Promise.resolve(FAKE_STAFF_AUTH) })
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

    const user = await db.query<{ id: string }>(
      `INSERT INTO app_database.users (status) VALUES ('ACTIVE') RETURNING id`,
    );
    userId = user.rows[0].id;
    await db.query(
      `INSERT INTO app_database.user_auth_identities (user_id, provider, issuer, subject)
       VALUES ($1, 'COGNITO', $2, $3)`,
      [userId, ISSUER, SUBJECT],
    );
    const staff = await db.query<{ id: string }>(
      `INSERT INTO app_database.staff_profiles (user_id, status) VALUES ($1, 'ACTIVE') RETURNING id`,
      [userId],
    );
    staffProfileId = staff.rows[0].id;

    const lang = await db.query<{ id: string }>(
      `INSERT INTO app_database.languages (code, name) VALUES ($1, 'E2E Lang') RETURNING id`,
      [`e2e-${SHORT}`],
    );
    languageId = lang.rows[0].id;

    const author = await db.query<{ id: string }>(
      `INSERT INTO app_database.authors (name, normalized_name, slug) VALUES ('E2E Author', 'e2e author', $1) RETURNING id`,
      [`e2e-author-${SHORT}`],
    );
    authorId = author.rows[0].id;

    const genre = await db.query<{ id: string }>(
      `INSERT INTO app_database.genres (name, normalized_name, slug) VALUES ('E2E Genre', $1, $1) RETURNING id`,
      [`e2e-genre-${SHORT}`],
    );
    genreId = genre.rows[0].id;
  });

  afterAll(async () => {
    if (db && staffProfileId) {
      await db.withTransaction(async (client) => {
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query(
          `DELETE FROM app_database.idempotency_records WHERE actor_type = 'STAFF' AND actor_id = $1`,
          [staffProfileId],
        );
        for (const table of [
          'book_authors',
          'book_translators',
          'book_genres',
          'book_themes',
          'book_moods',
        ]) {
          await client.query(
            `DELETE FROM app_database.${table}
             WHERE book_id IN (SELECT id FROM app_database.books WHERE created_by_staff_id = $1)`,
            [staffProfileId],
          );
        }
        await client.query(
          'DELETE FROM app_database.books WHERE created_by_staff_id = $1',
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.audit_logs WHERE actor_staff_profile_id = $1',
          [staffProfileId],
        );
        await client.query('DELETE FROM app_database.genres WHERE id = $1', [
          genreId,
        ]);
        await client.query('DELETE FROM app_database.authors WHERE id = $1', [
          authorId,
        ]);
        await client.query(
          'DELETE FROM app_database.languages WHERE id = $1',
          [languageId],
        );
        await client.query(
          'DELETE FROM app_database.staff_profiles WHERE id = $1',
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.user_auth_identities WHERE user_id = $1',
          [userId],
        );
        await client.query('DELETE FROM app_database.users WHERE id = $1', [
          userId,
        ]);
      });
    }
    await app?.close();
  });

  it('creates a DRAFT book with relations (real FKs, slug, search trigger)', async () => {
    const response = await request(httpServer)
      .post('/api/v1/admin/books')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({
        title: 'The Wendigo',
        description: 'A 1910 novella.',
        sourceLanguageId: languageId,
        readingLanguageId: languageId,
        authorIds: [authorId],
        genreIds: [genreId],
      })
      .expect(201);

    const body = response.body as Envelope<{
      id: string;
      slug: string;
      status: string;
      revision: number;
    }>;
    expect(body.data.status).toBe('DRAFT');
    expect(body.data.slug).toContain('the-wendigo');
    expect(body.data.revision).toBe(1);
    bookId = body.data.id;
  });

  it('returns detail with aggregated relations and an ETag', async () => {
    const response = await request(httpServer)
      .get(`/api/v1/admin/books/${bookId}`)
      .set('Authorization', BEARER)
      .expect(200);

    expect(response.headers.etag).toBe('"1"');
    const body = response.body as Envelope<{
      authors: { id: string; name: string }[];
      genres: { id: string; name: string; slug: string }[];
      status: string;
    }>;
    expect(body.data.authors).toEqual([
      { id: authorId, name: 'E2E Author' },
    ]);
    expect(body.data.genres[0]).toMatchObject({
      id: genreId,
      name: 'E2E Genre',
    });
  });

  it('rejects a stale If-Match with 412', async () => {
    await request(httpServer)
      .patch(`/api/v1/admin/books/${bookId}`)
      .set('Authorization', BEARER)
      .set('If-Match', '"99"')
      .send({ title: 'Nope' })
      .expect(412);
  });

  it('requires If-Match (428)', async () => {
    await request(httpServer)
      .patch(`/api/v1/admin/books/${bookId}`)
      .set('Authorization', BEARER)
      .send({ title: 'Nope' })
      .expect(428);
  });

  it('updates with a correct If-Match and bumps the revision', async () => {
    const response = await request(httpServer)
      .patch(`/api/v1/admin/books/${bookId}`)
      .set('Authorization', BEARER)
      .set('If-Match', '"1"')
      .send({ title: 'The Wendigo (Revised)' })
      .expect(200);

    expect(response.headers.etag).toBe('"2"');
    const body = response.body as Envelope<{
      title: string;
      revision: number;
    }>;
    expect(body.data.title).toBe('The Wendigo (Revised)');
    expect(body.data.revision).toBe(2);
  });

  it('lists books including the created one', async () => {
    const response = await request(httpServer)
      .get('/api/v1/admin/books?status=DRAFT&limit=50')
      .set('Authorization', BEARER)
      .expect(200);

    const body = response.body as {
      data: { id: string }[];
      page: { total: number };
    };
    expect(body.data.some((b) => b.id === bookId)).toBe(true);
  });

  it('rejects an unknown author reference with 422', async () => {
    await request(httpServer)
      .post('/api/v1/admin/books')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({
        title: 'Orphan',
        description: 'x',
        sourceLanguageId: languageId,
        readingLanguageId: languageId,
        authorIds: [randomUUID()],
      })
      .expect(422);
  });

  it('requires an Idempotency-Key (428)', async () => {
    await request(httpServer)
      .post('/api/v1/admin/books')
      .set('Authorization', BEARER)
      .send({
        title: 'NoKey',
        description: 'x',
        sourceLanguageId: languageId,
        readingLanguageId: languageId,
        authorIds: [authorId],
      })
      .expect(428);
  });

  function createDraft(key: string, title: string, author = authorId) {
    return request(httpServer)
      .post('/api/v1/admin/books')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', key)
      .send({
        title, description: 'Retry fixture', authorIds: [author],
        sourceLanguageId: languageId, readingLanguageId: languageId,
      });
  }

  it('creates one book and one audit entry for five concurrent retries', async () => {
    const key = randomUUID();
    const title = 'Concurrency ' + key;
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => createDraft(key, title).expect(201)),
    );
    const results = responses.map((res) => (res.body as Envelope<{ id: string }>).data);
    for (const result of results) expect(result).toEqual(results[0]);
    await createDraft(key, title + ' changed').expect(409);
    const saved = await db.query(
      `SELECT b.id, count(a.id)::int AS audits
       FROM app_database.books b
       LEFT JOIN app_database.audit_logs a ON a.resource_id = b.id AND a.action = 'BOOK_CREATED'
       WHERE b.created_by_staff_id = $1 AND b.title = $2 GROUP BY b.id`,
      [staffProfileId, title],
    );
    expect(saved.rows).toEqual([{ id: results[0].id, audits: 1 }]);
  });

  it('rolls back both the draft and key on an invalid author', async () => {
    const key = randomUUID();
    const title = 'Rollback ' + key;
    await createDraft(key, title, randomUUID()).expect(422);
    const result = await db.query(
      `SELECT id FROM app_database.books WHERE created_by_staff_id = $1 AND title = $2`,
      [staffProfileId, title],
    );
    expect(result.rows).toHaveLength(0);
    await createDraft(key, title).expect(201);
  });
});
