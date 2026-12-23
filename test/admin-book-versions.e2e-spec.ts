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
import { StorageService } from '@app/storage/storage.service';
import { AppModule } from '../apps/api/src/app.module';

process.env.REDIS_URL = '';

const SHORT = randomUUID().slice(0, 8);
const ISSUER = `https://e2e-ver/${randomUUID()}`;
const SUBJECT = `e2e-ver-${randomUUID()}`;
const BEARER = 'Bearer e2e-ver-token';
const FAKE_STAFF_AUTH = {
  sub: SUBJECT,
  groups: ['EDITOR'],
  tokenUse: 'access',
  claims: { iss: ISSUER },
};

interface Envelope<T> {
  data: T;
}

describe('Admin Book Versions/Assets/Validation (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let db: DatabaseService;
  let userId: string;
  let staffProfileId: string;
  let languageId: string;
  let bookId: string;
  let uploadId: string;
  let versionId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(CognitoTokenVerifierService)
      .useValue({ verify: () => Promise.resolve(FAKE_STAFF_AUTH) })
      .overrideProvider(StorageService)
      .useValue({
        privateBucket: 'test-bucket',
        createProtectedContentUrl: () =>
          Promise.resolve({
            url: 'https://s3.example/signed-epub',
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            delivery: 's3',
          }),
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
      [`ev-${SHORT}`],
    );
    languageId = lang.rows[0].id;

    const book = await db.query<{ id: string }>(
      `INSERT INTO app_database.books
         (slug, title, title_normalized, description, source_language_id, reading_language_id, created_by_staff_id)
       VALUES ($1, 'E2E Book', 'e2e book', 'desc', $2, $2, $3) RETURNING id`,
      [`e2e-book-${SHORT}`, languageId, staffProfileId],
    );
    bookId = book.rows[0].id;

    const upload = await db.query<{ id: string }>(
      `INSERT INTO app_database.uploads
         (created_by_staff_id, type, file_name, content_type, size_bytes, checksum_sha256, s3_bucket, s3_key, status)
       VALUES ($1, 'EPUB', 'book.epub', 'application/epub+zip', 1000, $2, 'test-bucket', $3, 'CLEAN') RETURNING id`,
      [staffProfileId, 'a'.repeat(64), `quarantine/epub/${SHORT}/book.epub`],
    );
    uploadId = upload.rows[0].id;
  });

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
          'DELETE FROM app_database.book_files WHERE book_id = $1',
          [bookId],
        );
        await client.query(
          'DELETE FROM app_database.processing_jobs WHERE requested_by_staff_id = $1',
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.book_versions WHERE book_id = $1',
          [bookId],
        );
        await client.query('DELETE FROM app_database.books WHERE id = $1', [
          bookId,
        ]);
        await client.query(
          'DELETE FROM app_database.uploads WHERE created_by_staff_id = $1',
          [staffProfileId],
        );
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

  it('creates a DRAFT version from a source upload', async () => {
    const response = await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/versions`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ versionLabel: '1.0', sourceUploadId: uploadId })
      .expect(201);

    const body = response.body as Envelope<{
      id: string;
      status: string;
      validationState: string;
    }>;
    expect(body.data.status).toBe('DRAFT');
    expect(body.data.validationState).toBe('PENDING');
    versionId = body.data.id;
  });

  it('rejects a duplicate version label with 409', async () => {
    await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/versions`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ versionLabel: '1.0', sourceUploadId: uploadId })
      .expect(409);
  });

  it('gets the version detail', async () => {
    const response = await request(httpServer)
      .get(`/api/v1/admin/books/${bookId}/versions/${versionId}`)
      .set('Authorization', BEARER)
      .expect(200);
    const body = response.body as Envelope<{
      versionLabel: string;
      validationResults: unknown[];
    }>;
    expect(body.data.versionLabel).toBe('1.0');
    expect(body.data.validationResults).toEqual([]);
  });

  it('queues a validation run, and dedupes a second request (409)', async () => {
    const first = await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/validation-runs`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ versionId })
      .expect(202);
    const jobId = (first.body as Envelope<{ jobId: string }>).data.jobId;
    expect(jobId).toMatch(/[0-9a-f-]{36}/);

    await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/validation-runs`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ versionId })
      .expect(409);

    const detail = await request(httpServer)
      .get(`/api/v1/admin/books/${bookId}/validation-runs/${jobId}`)
      .set('Authorization', BEARER)
      .expect(200);
    expect(
      (detail.body as Envelope<{ status: string }>).data.status,
    ).toBe('QUEUED');
  });

  it('rejects validation for a version without a source upload (422)', async () => {
    const created = await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/versions`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ versionLabel: '2.0' })
      .expect(201);
    const noSourceVersionId = (
      created.body as Envelope<{ id: string }>
    ).data.id;

    await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/validation-runs`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ versionId: noSourceVersionId })
      .expect(422);
  });

  it('attaches a CLEAN upload as the primary EPUB asset', async () => {
    const response = await request(httpServer)
      .post(`/api/v1/admin/books/${bookId}/assets`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ uploadId, role: 'EPUB' })
      .expect(201);
    const body = response.body as Envelope<{
      assetId: string;
      isPrimary: boolean;
    }>;
    expect(body.data.isPrimary).toBe(true);
  });

  it('returns a signed preview URL for the attached EPUB', async () => {
    const response = await request(httpServer)
      .get(`/api/v1/admin/books/${bookId}/preview`)
      .set('Authorization', BEARER)
      .expect(200);
    const body = response.body as Envelope<{
      url: string;
      bookFileId: string;
      delivery: string;
    }>;
    expect(body.data.url).toContain('http');
    expect(body.data.delivery).toBe('s3');
  });

  function post(path: string, key: string, body: object, target = bookId) {
    return request(httpServer)
      .post(`/api/v1/admin/books/${target}/${path}`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', key)
      .send(body);
  }

  async function repeat<T>(path: string, key: string, body: object, status: number): Promise<T> {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => post(path, key, body).expect(status)),
    );
    const results = responses.map((response) => (response.body as Envelope<T>).data);
    for (const result of results) expect(result).toEqual(results[0]);
    return results[0];
  }

  async function expectOneAudit(action: string, id: string) {
    const saved = await db.query(
      `SELECT id FROM app_database.audit_logs
       WHERE actor_staff_profile_id = $1 AND action = $2 AND resource_id = $3`,
      [staffProfileId, action, id],
    );
    expect(saved.rows).toHaveLength(1);
  }

  async function createUpload(status: 'CLEAN' | 'PROCESSING') {
    const result = await db.query<{ id: string }>(
      `INSERT INTO app_database.uploads
         (created_by_staff_id, type, file_name, content_type, size_bytes, checksum_sha256, s3_bucket, s3_key, status)
       VALUES ($1, 'EPUB', 'retry.epub', 'application/epub+zip', 1000, $2, 'test-bucket', $3, $4)
       RETURNING id`,
      [staffProfileId, 'b'.repeat(64), `quarantine/epub/${randomUUID()}/retry.epub`, status],
    );
    return result.rows[0].id;
  }

  it('creates one version for five retries and rejects a different label or book', async () => {
    const key = randomUUID();
    const body = { versionLabel: 'retry-v1', changelog: 'Test only' };
    const saved = await repeat<{ id: string }>('versions', key, body, 201);
    await post('versions', key, { ...body, versionLabel: 'changed' }).expect(409);
    await post('versions', key, body, randomUUID()).expect(409);
    const versions = await db.query(
      'SELECT id FROM app_database.book_versions WHERE book_id = $1 AND version_label = $2',
      [bookId, body.versionLabel],
    );
    expect(versions.rows).toEqual([{ id: saved.id }]);
    await expectOneAudit('BOOK_VERSION_CREATED', saved.id);
    const stored = await db.query(
      `SELECT response_body FROM app_database.idempotency_records
       WHERE actor_type = 'STAFF' AND actor_id = $1 AND idempotency_key = $2`,
      [staffProfileId, key],
    );
    expect(stored.rows).toEqual([{ response_body: {
      id: saved.id, versionLabel: body.versionLabel, status: 'DRAFT', validationState: 'PENDING',
    } }]);
  });

  it('releases the claim after a missing source upload rolls back creation', async () => {
    const key = randomUUID();
    const versionLabel = 'retry-fk';
    await post('versions', key, { versionLabel, sourceUploadId: randomUUID() }).expect(422);
    await post('versions', key, { versionLabel, sourceUploadId: uploadId }).expect(201);
  });

  it('keeps keys route-specific and replays one validation job even after it finishes', async () => {
    const key = randomUUID();
    const created = await post('versions', key, {
      versionLabel: 'retry-validation', sourceUploadId: uploadId,
    }).expect(201);
    const target = (created.body as Envelope<{ id: string }>).data.id;
    const body = { versionId: target };
    const job = await repeat<{ jobId: string }>('validation-runs', key, body, 202);
    await post('validation-runs', key, { versionId: randomUUID() }).expect(409);
    await post('validation-runs', key, body, randomUUID()).expect(409);
    await post('validation-runs', randomUUID(), { versionId: target.toUpperCase() }).expect(409);
    await db.query(
      `UPDATE app_database.processing_jobs SET status = 'SUCCEEDED', completed_at = now()
       WHERE id = $1 AND requested_by_staff_id = $2`,
      [job.jobId, staffProfileId],
    );
    const replay = await post('validation-runs', key, body).expect(202);
    expect((replay.body as Envelope<unknown>).data).toEqual({ jobId: job.jobId, status: 'QUEUED' });
    const jobs = await db.query(
      `SELECT id, status FROM app_database.processing_jobs
       WHERE resource_type = 'book_version' AND resource_id = $1`,
      [target],
    );
    expect(jobs.rows).toEqual([{ id: job.jobId, status: 'SUCCEEDED' }]);
    await expectOneAudit('BOOK_VERSION_VALIDATION_REQUESTED', target);
  });

  it('allows the same attachment request to succeed once the upload is CLEAN', async () => {
    const key = randomUUID();
    const body = { uploadId: await createUpload('PROCESSING'), role: 'EPUB' };
    await post('assets', key, body).expect(409);
    await db.query(
      `UPDATE app_database.uploads SET status = 'CLEAN' WHERE id = $1`,
      [body.uploadId],
    );
    await post('assets', key, body).expect(201);
  });

  it('attaches once and never reactivates a retired EPUB when an older request is retried', async () => {
    const key = randomUUID();
    const body = { uploadId: await createUpload('CLEAN'), role: 'EPUB' };
    const first = await repeat<{ assetId: string }>('assets', key, body, 201);
    await post('assets', key, { ...body, role: 'COVER' }).expect(409);
    await post('assets', key, body, randomUUID()).expect(409);
    const replacement = await post('assets', randomUUID(), {
      uploadId: await createUpload('CLEAN'), role: 'EPUB',
    }).expect(201);
    const currentId = (replacement.body as Envelope<{ assetId: string }>).data.assetId;
    const replay = await post('assets', key, body).expect(201);
    expect((replay.body as Envelope<unknown>).data).toEqual(first);
    const active = await db.query(
      `SELECT id FROM app_database.book_files WHERE book_id = $1
       AND role = 'EPUB' AND is_primary AND status = 'ACTIVE' AND book_version_id IS NULL`,
      [bookId],
    );
    expect(active.rows).toEqual([{ id: currentId }]);
    const old = await db.query(
      'SELECT id, status, is_primary FROM app_database.book_files WHERE upload_id = $1',
      [body.uploadId],
    );
    expect(old.rows).toEqual([{ id: first.assetId, status: 'RETIRED', is_primary: false }]);
    await expectOneAudit('BOOK_ASSET_ATTACHED', first.assetId);
  });
});
