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
const ISSUER = `https://e2e-hs/${randomUUID()}`;
const SUBJECT = `e2e-hs-${randomUUID()}`;
const BEARER = 'Bearer e2e-hs-token';
const KEY = `e2e-hs-${SHORT}`;
const FAKE_STAFF_AUTH = {
  sub: SUBJECT,
  groups: ['EDITOR'],
  tokenUse: 'access',
  claims: { iss: ISSUER },
};

interface Envelope<T> {
  data: T;
}

interface SectionDetail {
  id: string;
  key: string;
  status: string;
  revision: number;
  books: { bookId: string; displayOrder: number }[];
}

describe('Admin Home Sections (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let db: DatabaseService;
  let staffUserId: string;
  let staffProfileId: string;
  let languageId: string;
  let bookA: string;
  let bookB: string;
  let sectionId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(CognitoTokenVerifierService)
      .useValue({
        verify: (token: string) => Promise.resolve(
          token === 'reviewer-only' ? { ...FAKE_STAFF_AUTH, groups: ['REVIEWER'] } : FAKE_STAFF_AUTH,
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

    const lang = await db.query<{ id: string }>(
      `INSERT INTO app_database.languages (code, name) VALUES ($1, 'E2E Lang') RETURNING id`,
      [`e2e-hs-${SHORT}`],
    );
    languageId = lang.rows[0].id;

    const insertBook = async (slug: string): Promise<string> => {
      const r = await db.query<{ id: string }>(
        `
          INSERT INTO app_database.books
            (slug, title, title_normalized, description, source_language_id,
             reading_language_id, search_text_normalized, created_by_staff_id,
             updated_by_staff_id)
          VALUES ($1, 'HS Book', 'hs book', 'x', $2, $2, 'hs book', $3, $3)
          RETURNING id
        `,
        [slug, languageId, staffProfileId],
      );
      return r.rows[0].id;
    };
    bookA = await insertBook(`e2e-hs-a-${SHORT}`);
    bookB = await insertBook(`e2e-hs-b-${SHORT}`);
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
          `DELETE FROM app_database.home_section_books WHERE home_section_id IN
             (SELECT id FROM app_database.home_sections WHERE key LIKE $1)`,
          [`e2e-hs-${SHORT}%`],
        );
        await client.query(
          'DELETE FROM app_database.home_sections WHERE key LIKE $1',
          [`e2e-hs-${SHORT}%`],
        );
        await client.query(
          'DELETE FROM app_database.books WHERE created_by_staff_id = $1',
          [staffProfileId],
        );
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
        await client.query('DELETE FROM app_database.users WHERE id = $1', [
          staffUserId,
        ]);
      });
    }
    await app?.close();
  });

  it('creates a FEATURED section (INACTIVE by default)', async () => {
    const response = await request(httpServer)
      .post('/api/v1/admin/home-sections')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ key: KEY, title: 'Featured This Week', type: 'FEATURED' })
      .expect(201);
    const body = response.body as Envelope<SectionDetail>;
    expect(body.data.key).toBe(KEY);
    expect(body.data.status).toBe('INACTIVE');
    expect(body.data.books).toEqual([]);
    sectionId = body.data.id;
  });

  it('rejects COLLECTION type without collectionId (422)', async () => {
    await request(httpServer)
      .post('/api/v1/admin/home-sections')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ key: `${KEY}-c`, title: 'C', type: 'COLLECTION' })
      .expect(422);
  });

  it('rejects a duplicate key (409)', async () => {
    await request(httpServer)
      .post('/api/v1/admin/home-sections')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ key: KEY, title: 'Dup', type: 'FEATURED' })
      .expect(409);
  });

  it('returns detail with an ETag', async () => {
    const response = await request(httpServer)
      .get(`/api/v1/admin/home-sections/${sectionId}`)
      .set('Authorization', BEARER)
      .expect(200);
    expect(response.headers.etag).toBe('"1"');
  });

  it('activates via PATCH with If-Match', async () => {
    const response = await request(httpServer)
      .patch(`/api/v1/admin/home-sections/${sectionId}`)
      .set('Authorization', BEARER)
      .set('If-Match', '"1"')
      .send({ status: 'ACTIVE' })
      .expect(200);
    expect(response.headers.etag).toBe('"2"');
    expect((response.body as Envelope<SectionDetail>).data.status).toBe(
      'ACTIVE',
    );
  });

  it('requires If-Match on PATCH (428)', async () => {
    await request(httpServer)
      .patch(`/api/v1/admin/home-sections/${sectionId}`)
      .set('Authorization', BEARER)
      .send({ title: 'Nope' })
      .expect(428);
  });

  it('replaces the ordered book list', async () => {
    const response = await request(httpServer)
      .put(`/api/v1/admin/home-sections/${sectionId}/books`)
      .set('Authorization', BEARER)
      .send({ bookIds: [bookB, bookA] })
      .expect(200);
    const body = response.body as Envelope<SectionDetail>;
    expect(body.data.books).toEqual([
      { bookId: bookB, displayOrder: 0 },
      { bookId: bookA, displayOrder: 1 },
    ]);
  });

  it('rejects an unknown book reference (422)', async () => {
    await request(httpServer)
      .put(`/api/v1/admin/home-sections/${sectionId}/books`)
      .set('Authorization', BEARER)
      .send({ bookIds: [randomUUID()] })
      .expect(422);
  });

  it('lists active sections including the created one', async () => {
    const response = await request(httpServer)
      .get('/api/v1/admin/home-sections?status=ACTIVE&limit=100')
      .set('Authorization', BEARER)
      .expect(200);
    const body = response.body as { data: { id: string }[] };
    expect(body.data.some((s) => s.id === sectionId)).toBe(true);
  });

  it('returns 404 for a missing section', async () => {
    await request(httpServer)
      .get(`/api/v1/admin/home-sections/${randomUUID()}`)
      .set('Authorization', BEARER)
      .expect(404);
  });

  async function claims(key: string) {
    const result = await db.query(
      `SELECT route, response_status, response_body FROM app_database.idempotency_records
       WHERE actor_type = 'STAFF' AND actor_id = $1 AND idempotency_key = $2`,
      [staffProfileId, key],
    );
    return result.rows;
  }

  function create(key: string, body: object, bearer = BEARER) {
    return request(httpServer).post('/api/v1/admin/home-sections')
      .set('Authorization', bearer).set('Idempotency-Key', key).send(body);
  }

  it('creates one section and one audit event for five concurrent attempts', async () => {
    const key = randomUUID();
    const body = { key: `${KEY}-retry`, type: 'CUSTOM', title: 'Retry' };
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => create(key, body).expect(201)),
    );
    const { id } = (responses[0].body as Envelope<SectionDetail>).data;
    for (const response of responses) {
      expect(response.body).toMatchObject({ data: { id, revision: 1 } });
    }
    const saved = await db.query('SELECT id FROM app_database.home_sections WHERE key = $1', [body.key]);
    expect(saved.rows).toEqual([{ id }]);
    const audit = await db.query(
      `SELECT id FROM app_database.audit_logs WHERE action = 'HOME_SECTION_CREATED' AND resource_id = $1`,
      [id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(await claims(key)).toEqual([{
      route: '/api/v1/admin/home-sections', response_status: 201, response_body: { resourceId: id },
    }]);
  });

  it('returns later edits and ordered books without replaying the initial write', async () => {
    const key = randomUUID();
    const body = { key: `${KEY}-current`, title: 'Before', type: 'CUSTOM' };
    const first = await create(key, body).expect(201);
    const { id } = (first.body as Envelope<SectionDetail>).data;
    await request(httpServer).patch(`/api/v1/admin/home-sections/${id}`)
      .set('Authorization', BEARER).set('If-Match', '"1"').send({ title: 'Edited' }).expect(200);
    await request(httpServer).put(`/api/v1/admin/home-sections/${id}/books`)
      .set('Authorization', BEARER).send({ bookIds: [bookB, bookA] }).expect(200);
    const retry = await create(key, body).expect(201);
    expect(retry.body).toMatchObject({
      data: {
        id, revision: 3, title: 'Edited',
        books: [{ bookId: bookB, displayOrder: 0 }, { bookId: bookA, displayOrder: 1 }],
      },
    });
  });

  it('compares nested configuration, preserves array order and checks current role', async () => {
    const key = randomUUID();
    const base = { key: `${KEY}-config`, title: 'Config', type: 'CUSTOM' };
    const body = { ...base, config: { layout: { rows: 2, order: [1, 2] } } };
    await create(key, body).expect(201);
    await create(key, { ...base, config: { layout: { order: [1, 2], rows: 2 } } }).expect(201);
    await create(key, { ...base, config: { layout: { rows: 2, order: [2, 1] } } }).expect(409);
    await create(key, { ...body, key: `${KEY}-different` }).expect(409);
    await create(key, body, 'Bearer reviewer-only').expect(403);
  });

  it('releases failed claims for duplicate section keys and missing collections', async () => {
    const key = randomUUID();
    const body = { key: `${KEY}-duplicate`, title: 'Duplicate', type: 'CUSTOM' };
    await create(randomUUID(), body).expect(201);
    await create(key, body).expect(409);
    expect(await claims(key)).toEqual([]);
    const corrected = { ...body, key: `${KEY}-corrected` };
    await create(key, { ...corrected, type: 'COLLECTION', collectionId: randomUUID() }).expect(422);
    expect(await claims(key)).toEqual([]);
    await create(key, corrected).expect(201);
  });

  it('requires an idempotency header and chooses one concurrent payload per key', async () => {
    const key = randomUUID();
    const body = { key: `${KEY}-winner`, title: 'Race', type: 'CUSTOM' };
    await request(httpServer).post('/api/v1/admin/home-sections')
      .set('Authorization', BEARER).send(body).expect(428);
    const results = await Promise.all([
      create(key, body),
      create(key, { ...body, key: `${KEY}-other` }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await claims(key)).toHaveLength(1);
  });
});
