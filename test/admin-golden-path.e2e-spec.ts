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
const ISSUER = `https://e2e-gp/${randomUUID()}`;
const SUBJECT = `e2e-gp-${randomUUID()}`;
const BEARER = 'Bearer e2e-gp-token';
// SUPER_ADMIN satisfies every MinimumRole and keeps the global invariant valid
// while a different user's status is changed.
const FAKE_STAFF_AUTH = {
  sub: SUBJECT,
  groups: ['SUPER_ADMIN'],
  tokenUse: 'access',
  claims: { iss: ISSUER },
};

interface Envelope<T> {
  data: T;
}

/**
 * Cross-module "golden path": one staff actor drives the whole admin content
 * lifecycle over real HTTP and we assert the modules compose and that the audit
 * trail + dashboard aggregates reflect the composed state. This is the
 * integration baseline on top of the per-module e2e suites.
 */
describe('Admin golden path (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let db: DatabaseService;
  let staffUserId: string;
  let staffProfileId: string;
  let targetUserId: string;
  let languageId: string;
  let authorId: string;
  let genreId: string;
  let bookId: string;
  let versionId: string;
  let categoryId: string;
  let feedbackId: string;
  let sectionId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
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

    await db.query(
      `INSERT INTO app_database.roles (key, name, is_system, is_active)
       VALUES ('SUPER_ADMIN', 'Super Admin', true, true)
       ON CONFLICT (key) DO NOTHING`,
    );
    const role = await db.query<{ id: string }>(
      `SELECT id FROM app_database.roles WHERE key = 'SUPER_ADMIN'`,
    );
    await db.query(
      `INSERT INTO app_database.role_assignments (staff_profile_id, role_id) VALUES ($1, $2)`,
      [staffProfileId, role.rows[0].id],
    );

    const target = await db.query<{ id: string }>(
      `INSERT INTO app_database.users (status) VALUES ('ACTIVE') RETURNING id`,
    );
    targetUserId = target.rows[0].id;
  });

  afterAll(async () => {
    if (db && staffProfileId) {
      await db.withTransaction(async (client) => {
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query(
          `DELETE FROM app_database.idempotency_records WHERE actor_type = 'STAFF' AND actor_id = $1`,
          [staffProfileId],
        );
        const run = (sql: string, params: unknown[] = []) =>
          client.query(sql, params);
        if (sectionId) {
          await run(
            'DELETE FROM app_database.home_section_books WHERE home_section_id = $1',
            [sectionId],
          );
          await run('DELETE FROM app_database.home_sections WHERE id = $1', [
            sectionId,
          ]);
        }
        if (feedbackId) {
          await run(
            'DELETE FROM app_database.feedback_status_history WHERE feedback_id = $1',
            [feedbackId],
          );
          await run('DELETE FROM app_database.feedback WHERE id = $1', [
            feedbackId,
          ]);
        }
        if (categoryId) {
          await run(
            'DELETE FROM app_database.feedback_categories WHERE id = $1',
            [categoryId],
          );
        }
        if (bookId) {
          await run(
            'DELETE FROM app_database.book_authors WHERE book_id = $1',
            [bookId],
          );
          await run('DELETE FROM app_database.book_genres WHERE book_id = $1', [
            bookId,
          ]);
          await run(
            'DELETE FROM app_database.book_versions WHERE book_id = $1',
            [bookId],
          );
          await run('DELETE FROM app_database.books WHERE id = $1', [bookId]);
        }
        if (authorId)
          await run('DELETE FROM app_database.authors WHERE id = $1', [
            authorId,
          ]);
        if (genreId)
          await run('DELETE FROM app_database.genres WHERE id = $1', [genreId]);
        if (languageId)
          await run('DELETE FROM app_database.languages WHERE id = $1', [
            languageId,
          ]);
        await run(
          'DELETE FROM app_database.audit_logs WHERE actor_staff_profile_id = $1',
          [staffProfileId],
        );
        await run(
          'DELETE FROM app_database.role_assignments WHERE staff_profile_id = $1',
          [staffProfileId],
        );
        await run('DELETE FROM app_database.staff_profiles WHERE id = $1', [
          staffProfileId,
        ]);
        await run(
          'DELETE FROM app_database.user_auth_identities WHERE user_id = $1',
          [staffUserId],
        );
        await run('DELETE FROM app_database.users WHERE id = ANY($1::uuid[])', [
          [staffUserId, targetUserId],
        ]);
      });
    }
    await app?.close();
  });

  const post = (path: string) =>
    request(httpServer)
      .post(`/api/v1/${path}`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID());
  const get = (path: string) =>
    request(httpServer).get(`/api/v1/${path}`).set('Authorization', BEARER);

  it('creates language, author and genre', async () => {
    const lang = await post('admin/languages')
      .send({ code: `gp${SHORT.slice(0, 6)}`, name: 'GP Lang' })
      .expect(201);
    languageId = (lang.body as Envelope<{ id: string }>).data.id;

    const author = await post('admin/authors')
      .send({ name: `GP Author ${SHORT}` })
      .expect(201);
    authorId = (author.body as Envelope<{ id: string }>).data.id;

    const genre = await post('admin/genres')
      .send({ name: `GP Genre ${SHORT}` })
      .expect(201);
    genreId = (genre.body as Envelope<{ id: string }>).data.id;
  });

  it('creates a DRAFT book referencing the new language/author/genre', async () => {
    const book = await post('admin/books')
      .send({
        title: `GP Book ${SHORT}`,
        description: 'Golden path book.',
        sourceLanguageId: languageId,
        readingLanguageId: languageId,
        authorIds: [authorId],
        genreIds: [genreId],
      })
      .expect(201);
    const data = (book.body as Envelope<{ id: string; status: string }>).data;
    expect(data.status).toBe('DRAFT');
    bookId = data.id;
  });

  it('publishes the book once its version is validated', async () => {
    const version = await db.query<{ id: string }>(
      `INSERT INTO app_database.book_versions
         (book_id, version_label, validation_state)
       VALUES ($1, 'v1', 'PASS') RETURNING id`,
      [bookId],
    );
    versionId = version.rows[0].id;

    const published = await post(`admin/books/${bookId}/publish`)
      .send({ versionId })
      .expect(200);
    expect((published.body as Envelope<{ status: string }>).data.status).toBe(
      'PUBLISHED',
    );
  });

  it('features the book in a home section', async () => {
    const section = await post('admin/home-sections')
      .send({ key: `gp-${SHORT}`, title: 'GP Featured', type: 'CUSTOM' })
      .expect(201);
    sectionId = (section.body as Envelope<{ id: string }>).data.id;

    const withBooks = await request(httpServer)
      .put(`/api/v1/admin/home-sections/${sectionId}/books`)
      .set('Authorization', BEARER)
      .send({ bookIds: [bookId] })
      .expect(200);
    expect(
      (withBooks.body as Envelope<{ books: unknown[] }>).data.books,
    ).toHaveLength(1);
  });

  it('accepts and resolves reader feedback on the book', async () => {
    const category = await db.query<{ id: string }>(
      `INSERT INTO app_database.feedback_categories (code, label)
       VALUES ($1, 'Typo') RETURNING id`,
      [`GP_${SHORT}`],
    );
    categoryId = category.rows[0].id;
    const feedback = await db.query<{ id: string }>(
      `INSERT INTO app_database.feedback
         (user_id, book_id, book_version_id, category_id, locator, selected_text)
       VALUES ($1, $2, $3, $4, '{"cfi":"/6/4"}'::jsonb, 'teh') RETURNING id`,
      [targetUserId, bookId, versionId, categoryId],
    );
    feedbackId = feedback.rows[0].id;

    await post(`admin/feedback/${feedbackId}/accept`).send({}).expect(200);
    const resolved = await post(`admin/feedback/${feedbackId}/resolve`)
      .send({ resolutionNote: 'fixed', fixedInVersionId: versionId })
      .expect(200);
    expect((resolved.body as Envelope<{ status: string }>).data.status).toBe(
      'RESOLVED',
    );
  });

  it('suspends then unsuspends the reader', async () => {
    const suspended = await post(`admin/users/${targetUserId}/suspend`)
      .send({ reason: 'golden path' })
      .expect(200);
    expect((suspended.body as Envelope<{ status: string }>).data.status).toBe(
      'SUSPENDED',
    );
    await post(`admin/users/${targetUserId}/unsuspend`).send({}).expect(200);
  });

  it('records every action in the audit trail', async () => {
    const response = await get(
      `admin/audit-logs?actorStaffProfileId=${staffProfileId}&limit=50`,
    ).expect(200);
    const actions = (
      response.body as { data: { action: string }[] }
    ).data.map((e) => e.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'LANGUAGE_CREATED',
        'AUTHOR_CREATED',
        'GENRE_CREATED',
        'BOOK_CREATED',
        'HOME_SECTION_CREATED',
        'FEEDBACK_RESOLVED',
        'USER_SUSPENDED',
        'USER_UNSUSPENDED',
      ]),
    );
  });

  it('reflects the composed state in the dashboard', async () => {
    const response = await get('admin/dashboard').expect(200);
    const data = (
      response.body as Envelope<{
        books: { total: number; byStatus: Record<string, number> };
        feedback: { byStatus: Record<string, number> };
        users: { total: number };
      }>
    ).data;
    expect(data.books.byStatus.PUBLISHED).toBeGreaterThanOrEqual(1);
    expect(data.feedback.byStatus.RESOLVED).toBeGreaterThanOrEqual(1);
    expect(data.users.total).toBeGreaterThanOrEqual(2);
  });
});
