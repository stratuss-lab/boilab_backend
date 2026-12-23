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
const FAKE_STAFF_AUTH = {
  sub: SUBJECT,
  groups: ['EDITOR'],
  tokenUse: 'access',
  claims: { iss: ISSUER },
};

interface Envelope<T> {
  data: T;
}

describe('Admin Feedback (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let db: DatabaseService;
  let staffUserId: string;
  let staffProfileId: string;
  let submitterId: string;
  let languageId: string;
  let bookId: string;
  let versionId: string;
  let categoryId: string;
  let feedbackId: string;
  const bookIds: string[] = [];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(CognitoTokenVerifierService)
      .useValue({
        verify: (token: string) => Promise.resolve(
          token === 'reviewer-only'
            ? { ...FAKE_STAFF_AUTH, groups: ['REVIEWER'] }
            : FAKE_STAFF_AUTH,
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
    await app.init();
    httpServer = app.getHttpServer() as Server;
    db = moduleRef.get(DatabaseService);

    const staffUser = await db.query<{ id: string }>(
      `INSERT INTO app_database.users (status) VALUES ('ACTIVE') RETURNING id`,
    );
    staffUserId = staffUser.rows[0].id;
    await db.query(
      `INSERT INTO app_database.user_auth_identities (user_id, provider, issuer, subject)
       VALUES ($1, 'COGNITO', $2, $3)`,
      [staffUserId, ISSUER, SUBJECT],
    );
    const staff = await db.query<{ id: string }>(
      `INSERT INTO app_database.staff_profiles (user_id, status) VALUES ($1, 'ACTIVE') RETURNING id`,
      [staffUserId],
    );
    staffProfileId = staff.rows[0].id;

    const submitter = await db.query<{ id: string }>(
      `INSERT INTO app_database.users (status) VALUES ('ACTIVE') RETURNING id`,
    );
    submitterId = submitter.rows[0].id;

    const lang = await db.query<{ id: string }>(
      `INSERT INTO app_database.languages (code, name) VALUES ($1, 'E2E Lang') RETURNING id`,
      [`e2e-fb-${SHORT}`],
    );
    languageId = lang.rows[0].id;

    const book = await db.query<{ id: string }>(
      `
        INSERT INTO app_database.books
          (slug, title, title_normalized, description, source_language_id,
           reading_language_id, search_text_normalized, created_by_staff_id,
           updated_by_staff_id)
        VALUES ($1, 'FB Book', 'fb book', 'x', $2, $2, 'fb book', $3, $3)
        RETURNING id
      `,
      [`e2e-fb-${SHORT}`, languageId, staffProfileId],
    );
    bookId = book.rows[0].id;
    bookIds.push(bookId);

    const version = await db.query<{ id: string }>(
      `INSERT INTO app_database.book_versions (book_id, version_label) VALUES ($1, 'v1') RETURNING id`,
      [bookId],
    );
    versionId = version.rows[0].id;

    const category = await db.query<{ id: string }>(
      `INSERT INTO app_database.feedback_categories (code, label) VALUES ($1, 'Typo') RETURNING id`,
      [`E2E_${SHORT}`],
    );
    categoryId = category.rows[0].id;

    feedbackId = await createFeedback();
  });

  async function createFeedback(): Promise<string> {
    const feedback = await db.query<{ id: string }>(
      `
        INSERT INTO app_database.feedback
          (user_id, book_id, book_version_id, category_id, locator,
           selected_text, comment)
        VALUES ($1, $2, $3, $4, '{"cfi":"/6/4"}'::jsonb, 'teh', 'typo')
        RETURNING id
      `,
      [submitterId, bookId, versionId, categoryId],
    );
    return feedback.rows[0].id;
  }

  afterAll(async () => {
    if (db && staffProfileId) {
      await db.withTransaction(async (client) => {
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query(
          `DELETE FROM app_database.idempotency_records
           WHERE actor_type = 'STAFF' AND actor_id = $1`,
          [staffProfileId],
        );
        await client.query(
          `DELETE FROM app_database.feedback_status_history
           WHERE feedback_id IN (SELECT id FROM app_database.feedback WHERE book_id = $1)`,
          [bookId],
        );
        await client.query('DELETE FROM app_database.feedback WHERE book_id = $1', [bookId]);
        await client.query(
          'DELETE FROM app_database.feedback_categories WHERE id = $1',
          [categoryId],
        );
        await client.query(
          'DELETE FROM app_database.book_versions WHERE book_id = ANY($1::uuid[])',
          [bookIds],
        );
        await client.query('DELETE FROM app_database.books WHERE id = ANY($1::uuid[])', [bookIds]);
        await client.query(
          'DELETE FROM app_database.languages WHERE id = $1',
          [languageId],
        );
        await client.query(
          'DELETE FROM app_database.audit_logs WHERE actor_staff_profile_id = $1',
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.staff_profiles WHERE id = $1',
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.user_auth_identities WHERE user_id = $1',
          [staffUserId],
        );
        await client.query(
          'DELETE FROM app_database.users WHERE id = ANY($1::uuid[])',
          [[staffUserId, submitterId]],
        );
      });
    }
    await app?.close();
  });

  it('lists feedback categories', async () => {
    const response = await request(httpServer)
      .get('/api/v1/admin/feedback-categories')
      .set('Authorization', BEARER)
      .expect(200);
    const body = response.body as { data: { id: string }[] };
    expect(body.data.some((c) => c.id === categoryId)).toBe(true);
  });

  it('lists the feedback queue filtered by status', async () => {
    const response = await request(httpServer)
      .get('/api/v1/admin/feedback?status=SUBMITTED&limit=50')
      .set('Authorization', BEARER)
      .expect(200);
    const body = response.body as { data: { id: string }[] };
    expect(body.data.some((f) => f.id === feedbackId)).toBe(true);
  });

  it('returns feedback detail with an empty history', async () => {
    const response = await request(httpServer)
      .get(`/api/v1/admin/feedback/${feedbackId}`)
      .set('Authorization', BEARER)
      .expect(200);
    const body = response.body as Envelope<{
      status: string;
      history: unknown[];
    }>;
    expect(body.data.status).toBe('SUBMITTED');
    expect(body.data.history).toEqual([]);
  });

  it('accepts then resolves the feedback, recording history', async () => {
    await request(httpServer)
      .post(`/api/v1/admin/feedback/${feedbackId}/accept`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ note: 'valid correction' })
      .expect(200)
      .expect((res) => {
        expect((res.body as Envelope<{ status: string }>).data.status).toBe(
          'ACCEPTED',
        );
      });

    const resolved = await request(httpServer)
      .post(`/api/v1/admin/feedback/${feedbackId}/resolve`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ resolutionNote: 'fixed', fixedInVersionId: versionId })
      .expect(200);
    const body = resolved.body as Envelope<{
      status: string;
      resolvedAt: string | null;
      history: unknown[];
    }>;
    expect(body.data.status).toBe('RESOLVED');
    expect(body.data.resolvedAt).not.toBeNull();
    expect(body.data.history.length).toBe(2);
  });

  it('rejects an invalid transition with 409', async () => {
    await request(httpServer)
      .post(`/api/v1/admin/feedback/${feedbackId}/accept`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({})
      .expect(409);
  });

  it('returns 404 for a missing feedback item', async () => {
    await request(httpServer)
      .get(`/api/v1/admin/feedback/${randomUUID()}`)
      .set('Authorization', BEARER)
      .expect(404);
  });

  it('requires an Idempotency-Key to accept (428)', async () => {
    await request(httpServer)
      .post(`/api/v1/admin/feedback/${feedbackId}/accept`)
      .set('Authorization', BEARER)
      .send({})
      .expect(428);
  });

  type Action = 'accept' | 'reject' | 'resolve';
  type Detail = { id: string; status: string; revision: number; history: unknown[] };

  function moderate(id: string, action: Action, key: string, body: object, bearer = BEARER) {
    return request(httpServer)
      .post(`/api/v1/admin/feedback/${id}/${action}`)
      .set('Authorization', bearer)
      .set('Idempotency-Key', key)
      .send(body);
  }

  async function state(id: string, status: string, changes: number) {
    const saved = await db.query(
      `SELECT status, revision,
         (SELECT count(*)::int FROM app_database.feedback_status_history
          WHERE feedback_id = f.id AND actor_staff_profile_id = $2) AS history,
         (SELECT count(*)::int FROM app_database.audit_logs
          WHERE resource_type = 'feedback' AND resource_id = f.id
            AND actor_staff_profile_id = $2) AS audits
       FROM app_database.feedback f WHERE id = $1`,
      [id, staffProfileId],
    );
    expect(saved.rows).toEqual([{ status, revision: 1 + changes, history: changes, audits: changes }]);
  }

  for (const action of ['accept', 'reject', 'resolve'] as const) {
    it(`applies five concurrent ${action} requests once and rejects changed input`, async () => {
      const id = await createFeedback();
      const key = randomUUID();
      if (action === 'resolve') {
        await moderate(id, 'accept', randomUUID(), { note: 'reviewed' }).expect(200);
      }
      const field = { accept: 'note', reject: 'reason', resolve: 'resolutionNote' }[action];
      const status = { accept: 'ACCEPTED', reject: 'REJECTED', resolve: 'RESOLVED' }[action];
      const body = { [field]: 'editorial note' };
      const replies = await Promise.all(
        Array.from({ length: 5 }, () => moderate(id, action, key, body).expect(200)),
      );
      for (const reply of replies) {
        expect((reply.body as Envelope<Detail>).data).toMatchObject({ id, status });
      }
      await moderate(id, action, key, { [field]: 'changed' }).expect(409);
      await moderate(randomUUID(), action, key, body).expect(409);
      await state(id, status, action === 'resolve' ? 2 : 1);
      const records = await db.query(
        `SELECT route, response_status, response_body FROM app_database.idempotency_records
         WHERE actor_type = 'STAFF' AND actor_id = $1 AND idempotency_key = $2`,
        [staffProfileId, key],
      );
      expect(records.rows).toEqual([{
        route: `/api/v1/admin/feedback/:feedbackId/${action}`,
        response_status: 200, response_body: { resourceId: id },
      }]);
    });
  }

  it('scopes keys per action and returns current status on a late accept retry', async () => {
    const id = await createFeedback();
    const key = randomUUID();
    await moderate(id, 'accept', key, { note: 'ok' }).expect(200);
    await moderate(id, 'resolve', key, { resolutionNote: 'done' }).expect(200);
    const replay = await moderate(id, 'accept', key, { note: 'ok' }).expect(200);
    const detail = (replay.body as Envelope<Detail>).data;
    expect(detail).toMatchObject({ id, status: 'RESOLVED', revision: 3 });
    expect(detail.history).toHaveLength(2);
    await state(id, 'RESOLVED', 2);
  });

  it('keeps same-state requests as no-ops and binds their new keys', async () => {
    const id = await createFeedback();
    const key = randomUUID();
    await moderate(id, 'accept', randomUUID(), { note: 'first' }).expect(200);
    await moderate(id, 'accept', key, { note: 'second' }).expect(200);
    await moderate(id, 'accept', key, { note: 'different' }).expect(409);
    await state(id, 'ACCEPTED', 1);
  });

  it('rejects a correction version from another book and releases the key on rollback', async () => {
    const id = await createFeedback();
    const key = randomUUID();
    await moderate(id, 'accept', randomUUID(), {}).expect(200);
    const other = await db.query<{ id: string }>(
      `INSERT INTO app_database.books
         (slug, title, title_normalized, description, source_language_id, reading_language_id)
       VALUES ($1, 'Other', 'other', 'test', $2, $2) RETURNING id`,
      ['other-' + SHORT, languageId],
    );
    bookIds.push(other.rows[0].id);
    const wrong = await db.query<{ id: string }>(
      `INSERT INTO app_database.book_versions (book_id, version_label) VALUES ($1, 'v1') RETURNING id`,
      [other.rows[0].id],
    );
    await moderate(id, 'resolve', key, {
      resolutionNote: 'fixed', fixedInVersionId: wrong.rows[0].id,
    }).expect(422);
    await state(id, 'ACCEPTED', 1);
    const result = await moderate(id, 'resolve', key, {
      resolutionNote: 'fixed', fixedInVersionId: versionId,
    }).expect(200);
    expect((result.body as Envelope<unknown>).data).toMatchObject({
      status: 'RESOLVED', fixedInVersionId: versionId,
    });
    await state(id, 'RESOLVED', 2);
  });

  it('allows only one winning action when accept and reject race', async () => {
    const id = await createFeedback();
    const [accept, reject] = await Promise.all([
      moderate(id, 'accept', randomUUID(), { note: 'valid' }),
      moderate(id, 'reject', randomUUID(), { reason: 'duplicate' }),
    ]);
    expect([accept.status, reject.status].sort()).toEqual([200, 409]);
    await state(id, accept.status === 200 ? 'ACCEPTED' : 'REJECTED', 1);
  });

  it('checks the current role before replaying a successful request', async () => {
    const id = await createFeedback();
    const key = randomUUID();
    await moderate(id, 'accept', key, {}).expect(200);
    await moderate(id, 'accept', key, {}, 'Bearer reviewer-only').expect(403);
    await state(id, 'ACCEPTED', 1);
  });
});
