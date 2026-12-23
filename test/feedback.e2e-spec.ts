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
const ISSUER = `https://e2e-fb/${randomUUID()}`;
const SUBJECT = `e2e-fb-${randomUUID()}`;
const BEARER = 'Bearer e2e-fb-token';
const READER_AUTH = {
  sub: SUBJECT,
  groups: [],
  tokenUse: 'access',
  claims: { iss: ISSUER },
};

interface Envelope<T> {
  data: T;
}

describe('Feedback (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let db: DatabaseService;
  let staffUserId: string;
  let staffProfileId: string;
  let readerUserId: string;
  let otherReaderId: string;
  let languageId: string;
  let bookId: string;
  let draftBookId: string;
  let versionId: string;
  let categoryCreated = false;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CognitoTokenVerifierService)
      .useValue({
        verify: (token: string) => Promise.resolve(
          token === 'second-reader' ? { ...READER_AUTH, sub: SUBJECT + '-other' } : READER_AUTH,
        ),
      })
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
    await app.listen(0, '127.0.0.1');
    httpServer = app.getHttpServer() as Server;
    db = moduleRef.get(DatabaseService);

    const staffUser = await db.query<{ id: string }>(
      `INSERT INTO app_database.users (status) VALUES ('ACTIVE') RETURNING id`,
    );
    staffUserId = staffUser.rows[0].id;
    const staff = await db.query<{ id: string }>(
      `INSERT INTO app_database.staff_profiles (user_id, status) VALUES ($1, 'ACTIVE') RETURNING id`,
      [staffUserId],
    );
    staffProfileId = staff.rows[0].id;

    const reader = await db.query<{ id: string }>(
      `INSERT INTO app_database.users (status) VALUES ('ACTIVE'), ('ACTIVE') RETURNING id`,
    );
    readerUserId = reader.rows[0].id;
    otherReaderId = reader.rows[1].id;
    await db.query(
      `INSERT INTO app_database.user_auth_identities (user_id, provider, issuer, subject)
       VALUES ($1, 'COGNITO', $2, $3), ($4, 'COGNITO', $2, $5)`,
      [readerUserId, ISSUER, SUBJECT, otherReaderId, SUBJECT + '-other'],
    );

    const lang = await db.query<{ id: string }>(
      `INSERT INTO app_database.languages (code, name) VALUES ($1, 'E2E Lang') RETURNING id`,
      [`e2e-f-${SHORT}`],
    );
    languageId = lang.rows[0].id;

    // Ensure a TYPO category exists (seeded or created here).
    const cat = await db.query<{ id: string }>(
      `INSERT INTO app_database.feedback_categories (code, label, display_order)
       VALUES ('TYPO', 'Typo', 1)
       ON CONFLICT (code) DO NOTHING
       RETURNING id`,
    );
    categoryCreated = (cat.rowCount ?? 0) > 0;

    const insertBook = async (slug: string, status: string): Promise<string> => {
      const r = await db.query<{ id: string }>(
        `
          INSERT INTO app_database.books
            (slug, title, title_normalized, description, source_language_id,
             reading_language_id, search_text_normalized, status, published_at,
             created_by_staff_id, updated_by_staff_id)
          VALUES ($1, 'FB Book', 'fb book', 'A book.', $2, $2, 'fb book',
                  $3, $4::timestamptz, $5, $5)
          RETURNING id
        `,
        [slug, languageId, status, status === 'PUBLISHED' ? new Date().toISOString() : null, staffProfileId],
      );
      return r.rows[0].id;
    };
    bookId = await insertBook(`fb-book-${SHORT}`, 'PUBLISHED');
    draftBookId = await insertBook(`fb-draft-${SHORT}`, 'DRAFT');

    const version = await db.query<{ id: string }>(
      `
        INSERT INTO app_database.book_versions
          (book_id, version_label, status, format, validation_state, activated_at, created_by_staff_id)
        VALUES ($1, '1.0', 'ACTIVE', 'EPUB3', 'PASS', now(), $2)
        RETURNING id
      `,
      [bookId, staffProfileId],
    );
    versionId = version.rows[0].id;
    await db.query(`UPDATE app_database.books SET current_version_id = $1 WHERE id = $2`, [
      versionId,
      bookId,
    ]);
  });

  afterAll(async () => {
    if (db && bookId) {
      await db.withTransaction(async (client) => {
        await client.query('SET LOCAL session_replication_role = replica');
        const ids = [bookId, draftBookId];
        const readers = [readerUserId, otherReaderId];
        await client.query(
          `DELETE FROM app_database.idempotency_records
           WHERE actor_type = 'USER' AND actor_id = ANY($1::uuid[])`,
          [readers],
        );
        await client.query(
          `DELETE FROM app_database.feedback_status_history
             WHERE feedback_id IN (SELECT id FROM app_database.feedback WHERE user_id = ANY($1::uuid[]))`,
          [readers],
        );
        await client.query('DELETE FROM app_database.feedback WHERE user_id = ANY($1::uuid[])', [readers]);
        if (categoryCreated) {
          await client.query(`DELETE FROM app_database.feedback_categories WHERE code = 'TYPO'`);
        }
        await client.query('UPDATE app_database.books SET current_version_id = NULL WHERE id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM app_database.book_versions WHERE book_id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM app_database.books WHERE id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM app_database.languages WHERE id = $1', [languageId]);
        await client.query('DELETE FROM app_database.user_auth_identities WHERE user_id = ANY($1::uuid[])', [readers]);
        await client.query('DELETE FROM app_database.staff_profiles WHERE id = $1', [staffProfileId]);
        await client.query('DELETE FROM app_database.users WHERE id = ANY($1::uuid[])', [
          [...readers, staffUserId],
        ]);
      });
    }
    await app?.close();
  });

  const body = (overrides: Record<string, unknown> = {}) => ({
    bookId,
    bookVersion: '1.0',
    locator: { href: 'ch1.xhtml' },
    selectedText: 'teh',
    issueType: 'TYPO',
    suggestedCorrection: 'the',
    ...overrides,
  });

  it('exposes categories publicly', async () => {
    const res = await request(httpServer).get('/api/v1/feedback/categories').expect(200);
    const cats = (res.body as Envelope<{ categories: { code: string }[] }>).data.categories;
    expect(cats.some((c) => c.code === 'TYPO')).toBe(true);
  });

  it('requires an Idempotency-Key to submit (428)', async () => {
    await request(httpServer)
      .post('/api/v1/feedback')
      .set('Authorization', BEARER)
      .send(body())
      .expect(428);
  });

  it('submits feedback and lists it with status history', async () => {
    const create = await request(httpServer)
      .post('/api/v1/feedback')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send(body())
      .expect(201);
    const fb = (create.body as Envelope<{ id: string; status: string; issueType: string }>).data;
    expect(fb.status).toBe('SUBMITTED');
    expect(fb.issueType).toBe('TYPO');

    const list = await request(httpServer)
      .get('/api/v1/me/feedback')
      .set('Authorization', BEARER)
      .expect(200);
    expect((list.body as { page: { total: number } }).page.total).toBe(1);

    const detail = await request(httpServer)
      .get(`/api/v1/me/feedback/${fb.id}`)
      .set('Authorization', BEARER)
      .expect(200);
    const d = (detail.body as Envelope<{ statusHistory: { toStatus: string }[] }>).data;
    expect(d.statusHistory[0].toStatus).toBe('SUBMITTED');
  });

  it('rejects an unknown issue type (422)', async () => {
    await request(httpServer)
      .post('/api/v1/feedback')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send(body({ issueType: 'NOT_A_TYPE' }))
      .expect(422);
  });

  it('404s feedback for a draft book', async () => {
    await request(httpServer)
      .post('/api/v1/feedback')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send(body({ bookId: draftBookId }))
      .expect(404);
  });

  const submit = (key: string, changes: Record<string, unknown> = {}, token = BEARER) =>
    request(httpServer)
      .post('/api/v1/feedback')
      .set('Authorization', token)
      .set('Idempotency-Key', key)
      .send(body(changes));

  it('replays a matching submission even if nested JSON keys are reordered', async () => {
    const key = randomUUID();
    const first = await submit(key, { locator: { href: 'ch1.xhtml', locations: { position: 2 } } })
      .expect(201);
    const retry = await submit(key, { locator: { locations: { position: 2 }, href: 'ch1.xhtml' } })
      .expect(201);
    const data = (first.body as Envelope<{ id: string }>).data;
    expect((retry.body as Envelope<unknown>).data).toEqual(data);
    const record = await db.query(
      `SELECT status, response_status, response_body, expires_at > now() AS active
       FROM app_database.idempotency_records WHERE actor_id = $1 AND idempotency_key = $2`,
      [readerUserId, key],
    );
    expect(record.rows).toEqual([{
      status: 'COMPLETED', response_status: 201, response_body: { resourceId: data.id }, active: true,
    }]);
  });

  it('rejects a changed payload with 409 and preserves the original result', async () => {
    const key = randomUUID();
    const first = await submit(key).expect(201);
    const conflict = await submit(key, { selectedText: 'other' }).expect(409);
    expect(conflict.body).toMatchObject({ error: { code: 'CONFLICT' } });
    const retry = await submit(key).expect(201);
    expect((retry.body as Envelope<unknown>).data).toEqual((first.body as Envelope<unknown>).data);
  });

  it('persists one feedback and one history row for concurrent identical requests', async () => {
    const key = randomUUID();
    const comment = 'parallel-' + key;
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => submit(key, { comment }).expect(201)),
    );
    const ids = responses.map((res) => (res.body as Envelope<{ id: string }>).data.id);
    expect(new Set(ids).size).toBe(1);
    const saved = await db.query(
      `SELECT f.id, count(h.id)::int AS history_count FROM app_database.feedback f
       LEFT JOIN app_database.feedback_status_history h ON h.feedback_id = f.id
       WHERE f.user_id = $1 AND f.comment = $2 GROUP BY f.id`,
      [readerUserId, comment],
    );
    expect(saved.rows).toEqual([{ id: ids[0], history_count: 1 }]);
  });

  it('releases the claim when the business transaction fails', async () => {
    const key = randomUUID();
    await submit(key, { bookId: draftBookId }).expect(404);
    const pending = await db.query(
      'SELECT id FROM app_database.idempotency_records WHERE actor_id = $1 AND idempotency_key = $2',
      [readerUserId, key],
    );
    expect(pending.rowCount).toBe(0);
    await submit(key).expect(201);
  });

  it('keeps the same key independent across two authenticated users', async () => {
    const key = randomUUID();
    const first = await submit(key).expect(201);
    const other = await submit(key, {}, 'Bearer second-reader').expect(201);
    const id = (first.body as Envelope<{ id: string }>).data.id;
    expect((other.body as Envelope<{ id: string }>).data.id).not.toBe(id);
    await request(httpServer).get('/api/v1/me/feedback/' + id)
      .set('Authorization', 'Bearer second-reader').expect(404);
  });

  it('permits a new submission after the replay window expires', async () => {
    const key = randomUUID();
    const first = await submit(key).expect(201);
    await db.query(
      `UPDATE app_database.idempotency_records SET expires_at = now() - interval '1 minute'
       WHERE actor_id = $1 AND idempotency_key = $2`,
      [readerUserId, key],
    );
    const after = await submit(key, { selectedText: 'new selection' }).expect(201);
    expect((after.body as Envelope<{ id: string }>).data.id)
      .not.toBe((first.body as Envelope<{ id: string }>).data.id);
  });
});
