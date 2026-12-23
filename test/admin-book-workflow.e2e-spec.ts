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
const ISSUER = `https://e2e-wf/${randomUUID()}`;
const SUBJECT = `e2e-wf-${randomUUID()}`;
const BEARER = 'Bearer e2e-wf-token';
const FAKE_STAFF_AUTH = {
  sub: SUBJECT,
  groups: ['ADMIN'],
  tokenUse: 'access',
  claims: { iss: ISSUER },
};

interface Envelope<T> {
  data: T;
}

describe('Admin Book Workflow (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let db: DatabaseService;
  let userId: string;
  let staffProfileId: string;
  let languageId: string;
  let bookId: string;
  let passVersionId: string;
  let pendingVersionId: string;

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
      [`wf-${SHORT}`],
    );
    languageId = lang.rows[0].id;

    const book = await db.query<{ id: string }>(
      `INSERT INTO app_database.books
         (slug, title, title_normalized, description, source_language_id, reading_language_id, created_by_staff_id)
       VALUES ($1, 'E2E Book', 'e2e book', 'desc', $2, $2, $3) RETURNING id`,
      [`e2e-wf-book-${SHORT}`, languageId, staffProfileId],
    );
    bookId = book.rows[0].id;

    const pass = await db.query<{ id: string }>(
      `INSERT INTO app_database.book_versions (book_id, version_label, validation_state, created_by_staff_id)
       VALUES ($1, '1.0', 'PASS', $2) RETURNING id`,
      [bookId, staffProfileId],
    );
    passVersionId = pass.rows[0].id;

    const pending = await db.query<{ id: string }>(
      `INSERT INTO app_database.book_versions (book_id, version_label, validation_state, created_by_staff_id)
       VALUES ($1, '2.0', 'PENDING', $2) RETURNING id`,
      [bookId, staffProfileId],
    );
    pendingVersionId = pending.rows[0].id;
  });

  afterAll(async () => {
    if (db && staffProfileId) {
      await db.withTransaction(async (client) => {
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query(
          `DELETE FROM app_database.idempotency_records WHERE actor_type = 'STAFF' AND actor_id = $1`,
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.outbox_events WHERE aggregate_id = $1',
          [bookId],
        );
        await client.query(
          'DELETE FROM app_database.workflow_history WHERE resource_id = $1',
          [bookId],
        );
        await client.query(
          'DELETE FROM app_database.book_versions WHERE book_id = $1',
          [bookId],
        );
        await client.query('DELETE FROM app_database.books WHERE id = $1', [
          bookId,
        ]);
        await client.query(
          'DELETE FROM app_database.audit_logs WHERE actor_staff_profile_id = $1',
          [staffProfileId],
        );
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

  it('rejects publishing an unvalidated version (409)', async () => {
    await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/publish`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ versionId: pendingVersionId })
      .expect(409);
  });

  const publishKey = randomUUID();

  function publish(id: string, versionId: string) {
    return request(httpServer)
      .post(`/api/v1/admin/books/${id}/publish`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', publishKey)
      .send({ versionId });
  }

  it('publishes once with a single history entry, event and audit under concurrent retries', async () => {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => publish(bookId, passVersionId).expect(200)),
    );
    const response = responses[0];
    for (const retry of responses.slice(1)) {
      expect((retry.body as Envelope<unknown>).data).toEqual((response.body as Envelope<unknown>).data);
    }
    const audit = await db.query(
      `SELECT id FROM app_database.audit_logs WHERE resource_id = $1 AND action = 'BOOK_PUBLISHED'`,
      [bookId],
    );
    expect(audit.rows).toHaveLength(1);

    const body = response.body as Envelope<{
      status: string;
      currentVersionId: string;
      revision: number;
    }>;
    expect(body.data.status).toBe('PUBLISHED');
    expect(body.data.currentVersionId).toBe(passVersionId);
    expect(body.data.revision).toBe(2);

    const history = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM app_database.workflow_history
       WHERE resource_id = $1 AND workflow_type = 'PUBLISH'`,
      [bookId],
    );
    expect(Number(history.rows[0].count)).toBe(1);

    const outbox = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM app_database.outbox_events
       WHERE aggregate_id = $1 AND event_type = 'BOOK_PUBLISHED'`,
      [bookId],
    );
    expect(Number(outbox.rows[0].count)).toBe(1);
  });

  it('rejects re-publishing an already-published book (409)', async () => {
    await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/publish`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ versionId: passVersionId })
      .expect(409);
  });

  it('unpublishes a published book', async () => {
    const response = await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/unpublish`)
      .set('Authorization', BEARER)
      .send({ reason: 'Editorial hold' })
      .expect(200);
    expect(
      (response.body as Envelope<{ status: string }>).data.status,
    ).toBe('UNPUBLISHED');
  });

  it('replays the original acknowledgement without reversing an unpublish', async () => {
    await publish(bookId, pendingVersionId).expect(409);
    await publish(randomUUID(), passVersionId).expect(409);
    const replay = await publish(bookId, passVersionId).expect(200);
    expect((replay.body as Envelope<unknown>).data).toEqual({
      bookId, status: 'PUBLISHED', currentVersionId: passVersionId, revision: 2,
    });
    const saved = await db.query(
      'SELECT status, revision FROM app_database.books WHERE id = $1', [bookId],
    );
    expect(saved.rows).toEqual([{ status: 'UNPUBLISHED', revision: 3 }]);
  });

  it('archives the book', async () => {
    const response = await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/archive`)
      .set('Authorization', BEARER)
      .send({ reason: 'Deprecated' })
      .expect(200);
    expect(
      (response.body as Envelope<{ status: string }>).data.status,
    ).toBe('ARCHIVED');
  });

  it('rejects publishing an archived book (409)', async () => {
    await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/publish`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ versionId: passVersionId })
      .expect(409);
  });
});
