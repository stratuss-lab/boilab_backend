import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import {
  HttpStatus,
  ServiceUnavailableException,
  type INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { CognitoTokenVerifierService } from '@app/auth/cognito-token-verifier.service';
import { DatabaseService } from '@app/database/database.service';
import { type CreateUploadUrlInput, StorageService } from '@app/storage/storage.service';
import { AppModule } from '../apps/api/src/app.module';

// Keep Redis disabled for the e2e boot (rate-limit policies are not exercised here).
process.env.REDIS_URL = '';

const ISSUER = `https://e2e-test/${randomUUID()}`;
const SUBJECT = `e2e-staff-${randomUUID()}`;
const BEARER = 'Bearer e2e-staff-token';
const FAKE_STAFF_AUTH = {
  sub: SUBJECT,
  groups: ['EDITOR'],
  tokenUse: 'access',
  claims: { iss: ISSUER },
};

interface Envelope<T> {
  data: T;
}

describe('Admin Uploads (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let db: DatabaseService;
  let userId: string;
  let staffProfileId: string;
  let uploadId: string;
  const sign = jest.fn((input: CreateUploadUrlInput) => Promise.resolve({
    url: 'https://s3.example/signed',
    expiresAt: (input.notAfter ?? new Date(Date.now() + 900_000)).toISOString(),
  }));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Run the real guard chain; only the Cognito token verification is stubbed.
      .overrideProvider(CognitoTokenVerifierService)
      .useValue({
        verify: (token: string) => Promise.resolve(
          token === 'reviewer-only' ? { ...FAKE_STAFF_AUTH, groups: ['REVIEWER'] } : FAKE_STAFF_AUTH,
        ),
      })
      .overrideProvider(StorageService)
      .useValue({
        privateBucket: 'test-bucket',
        createUploadUrl: sign,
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
      `
        INSERT INTO app_database.user_auth_identities
          (user_id, provider, issuer, subject)
        VALUES ($1, 'COGNITO', $2, $3)
      `,
      [userId, ISSUER, SUBJECT],
    );

    const staff = await db.query<{ id: string }>(
      `INSERT INTO app_database.staff_profiles (user_id, status) VALUES ($1, 'ACTIVE') RETURNING id`,
      [userId],
    );
    staffProfileId = staff.rows[0].id;
  });

  afterAll(async () => {
    if (db && staffProfileId) {
      await db.withTransaction(async (client) => {
        // Disable the SUPER_ADMIN guard/FK triggers for teardown only.
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query(
          `DELETE FROM app_database.idempotency_records WHERE actor_type = 'STAFF' AND actor_id = $1`,
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.audit_logs WHERE actor_staff_profile_id = $1',
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.processing_jobs WHERE requested_by_staff_id = $1',
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.uploads WHERE created_by_staff_id = $1',
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.staff_profiles WHERE id = $1',
          [staffProfileId],
        );
        await client.query(
          'DELETE FROM app_database.user_auth_identities WHERE user_id = $1',
          [userId],
        );
        await client.query(
          'DELETE FROM app_database.users WHERE id = $1',
          [userId],
        );
      });
    }
    await app?.close();
  });

  it('creates a presigned upload (real insert, FK to staff, CHECKs, audit)', async () => {
    const response = await request(httpServer)
      .post('/api/v1/admin/uploads')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({
        type: 'EPUB',
        fileName: 'book.epub',
        contentType: 'application/epub+zip',
        sizeBytes: 1_000_000,
      })
      .expect(201);

    const body = response.body as Envelope<{
      uploadId: string;
      url: string;
      expiresAt: string;
    }>;
    expect(body.data.uploadId).toMatch(/[0-9a-f-]{36}/);
    expect(body.data.url).toContain('http');
    uploadId = body.data.uploadId;

    const audit = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM app_database.audit_logs
       WHERE action = 'UPLOAD_CREATED' AND resource_id = $1`,
      [uploadId],
    );
    expect(Number(audit.rows[0].count)).toBe(1);
  });

  it('returns the upload with status UPLOADING', async () => {
    const response = await request(httpServer)
      .get(`/api/v1/admin/uploads/${uploadId}`)
      .set('Authorization', BEARER)
      .expect(200);

    const body = response.body as Envelope<{ status: string }>;
    expect(body.data.status).toBe('UPLOADING');
  });

  const completeKey = randomUUID();

  function complete(id: string, etag: string, key: string = completeKey) {
    return request(httpServer)
      .post(`/api/v1/admin/uploads/${id}/complete`)
      .set('Authorization', BEARER)
      .set('Idempotency-Key', key)
      .send({ etag });
  }

  it('returns the same job for five concurrent completions and audits once', async () => {
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => complete(uploadId, 'abc').expect(202)),
    );
    const response = responses[0];
    for (const retry of responses.slice(1)) {
      expect((retry.body as Envelope<unknown>).data).toEqual((response.body as Envelope<unknown>).data);
    }

    const body = response.body as Envelope<{
      jobId: string;
      status: string;
    }>;
    expect(body.data.jobId).toMatch(/[0-9a-f-]{36}/);
    expect(body.data.status).toBe('PROCESSING');

    const job = await db.query<{ job_type: string; status: string }>(
      `SELECT job_type, status FROM app_database.processing_jobs WHERE id = $1`,
      [body.data.jobId],
    );
    expect(job.rows[0]).toEqual({
      job_type: 'ASSET_VALIDATION',
      status: 'QUEUED',
    });
  });

  it('rejects changed upload, ETag and fresh completion without creating another job', async () => {
    await complete(randomUUID(), 'abc').expect(409);
    await complete(uploadId, 'different').expect(409);
    await complete(uploadId, 'abc', randomUUID()).expect(409);
    const replay = await complete(uploadId, 'abc').expect(202);
    const jobId = (replay.body as Envelope<{ jobId: string }>).data.jobId;
    const jobs = await db.query(
      `SELECT id FROM app_database.processing_jobs
       WHERE resource_type = 'upload' AND resource_id = $1 AND job_type = 'ASSET_VALIDATION'`,
      [uploadId],
    );
    expect(jobs.rows).toEqual([{ id: jobId }]);
    const audits = await db.query(
      `SELECT id FROM app_database.audit_logs WHERE resource_id = $1 AND action = 'UPLOAD_COMPLETED'`,
      [uploadId],
    );
    expect(audits.rows).toHaveLength(1);
    const record = await db.query(
      `SELECT response_status, response_body FROM app_database.idempotency_records
       WHERE actor_type = 'STAFF' AND actor_id = $1 AND idempotency_key = $2`,
      [staffProfileId, completeKey],
    );
    expect(record.rows).toEqual([{
      response_status: 202, response_body: { uploadId, jobId, status: 'PROCESSING' },
    }]);
  });

  it('rejects aborting an already-processing upload (409)', async () => {
    await request(httpServer)
      .post(`/api/v1/admin/uploads/${uploadId}/abort`)
      .set('Authorization', BEARER)
      .expect(409);
  });

  it('rejects an invalid body (422)', async () => {
    await request(httpServer)
      .post('/api/v1/admin/uploads')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({
        type: 'EPUB',
        contentType: 'application/epub+zip',
        sizeBytes: 1_000_000,
      })
      .expect(422);
  });

  it('rejects a content type not allowed for the type (422)', async () => {
    await request(httpServer)
      .post('/api/v1/admin/uploads')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({
        type: 'EPUB',
        fileName: 'cover.png',
        contentType: 'image/png',
        sizeBytes: 1_000,
      })
      .expect(422);
  });

  it('requires an Idempotency-Key (428)', async () => {
    await request(httpServer)
      .post('/api/v1/admin/uploads')
      .set('Authorization', BEARER)
      .send({
        type: 'EPUB',
        fileName: 'book.epub',
        contentType: 'application/epub+zip',
        sizeBytes: 1_000,
      })
      .expect(428);
  });

  async function claims(key: string) {
    const result = await db.query(
      `SELECT route, response_status, response_body FROM app_database.idempotency_records
       WHERE actor_type = 'STAFF' AND actor_id = $1 AND idempotency_key = $2`,
      [staffProfileId, key],
    );
    return result.rows;
  }

  const upload = {
    type: 'EPUB', fileName: 'retry.epub', contentType: 'application/epub+zip', sizeBytes: 500,
  };
  function create(key: string, body: object = upload, bearer = BEARER) {
    return request(httpServer).post('/api/v1/admin/uploads')
      .set('Authorization', bearer).set('Idempotency-Key', key).send(body);
  }

  async function start(key: string) {
    const response = await create(key).expect(201);
    return (response.body as Envelope<{ uploadId: string }>).data.uploadId;
  }

  it('keeps one upload, object key, original deadline and audit event across five requests', async () => {
    const key = randomUUID();
    const body = { ...upload, fileName: 'five.epub' };
    sign.mockClear();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => create(key, body).expect(201)),
    );
    const { uploadId: id, expiresAt } = (responses[0].body as Envelope<{
      uploadId: string; expiresAt: string;
    }>).data;
    for (const reply of responses) {
      expect(reply.body).toMatchObject({ data: { uploadId: id, expiresAt } });
    }
    const saved = await db.query<{ id: string; s3_key: string; presign_expires_at: Date }>(
      `SELECT id, s3_key, presign_expires_at FROM app_database.uploads
       WHERE created_by_staff_id = $1 AND file_name = $2`, [staffProfileId, body.fileName],
    );
    expect(saved.rows).toHaveLength(1);
    const row = saved.rows[0];
    expect(row.id).toBe(id);
    expect(row.presign_expires_at.toISOString()).toBe(expiresAt);
    expect(sign).toHaveBeenCalledTimes(5);
    for (const [index, [input]] of sign.mock.calls.entries()) {
      expect(input.key).toBe(row.s3_key);
      expect(input.notAfter).toEqual(index === 0 ? undefined : row.presign_expires_at);
    }
    const audit = await db.query(
      `SELECT id FROM app_database.audit_logs WHERE action = 'UPLOAD_CREATED' AND resource_id = $1`,
      [id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(await claims(key)).toEqual([{
      route: '/api/v1/admin/uploads', response_status: 201, response_body: { resourceId: id },
    }]);
  });

  it('rejects altered metadata and insufficient roles before signing a retry', async () => {
    const key = randomUUID();
    await start(key);
    sign.mockClear();
    await create(key, { ...upload, sizeBytes: 501 }).expect(409);
    await create(key, { ...upload, fileName: 'other.epub' }).expect(409);
    await create(key, { ...upload, checksumSha256: 'a'.repeat(64) }).expect(409);
    await create(key, upload, 'Bearer reviewer-only').expect(403);
    expect(sign).not.toHaveBeenCalled();
  });

  it('does not reissue a URL after abort', async () => {
    const key = randomUUID();
    const id = await start(key);
    await request(httpServer).post(`/api/v1/admin/uploads/${id}/abort`)
      .set('Authorization', BEARER).expect(204);
    sign.mockClear();
    await create(key).expect(409);
    expect(sign).not.toHaveBeenCalled();
  });

  it('keeps creation distinct from completion and does not sign a processing upload', async () => {
    const key = randomUUID();
    const id = await start(key);
    await complete(id, 'test-etag', key).expect(202);
    sign.mockClear();
    await create(key).expect(409);
    await complete(id, 'test-etag', key).expect(202);
    expect(await claims(key)).toHaveLength(2);
    expect(sign).not.toHaveBeenCalled();
  });

  it('does not extend an expired upload window within the 24-hour retry period', async () => {
    const key = randomUUID();
    const id = await start(key);
    await db.query(
      `UPDATE app_database.uploads SET presign_expires_at = now() - interval '1 minute' WHERE id = $1`,
      [id],
    );
    sign.mockClear();
    await create(key).expect(409);
    expect(sign).not.toHaveBeenCalled();
    expect(await start(randomUUID())).not.toBe(id);
  });

  it('does not sign a different bucket or a key outside the original quarantine path', async () => {
    const key = randomUUID();
    const id = await start(key);
    sign.mockClear();
    await db.query(`UPDATE app_database.uploads SET s3_bucket = 'changed' WHERE id = $1`, [id]);
    await create(key).expect(409);
    await db.query(
      `UPDATE app_database.uploads SET s3_bucket = 'test-bucket', s3_key = $2 WHERE id = $1`,
      [id, `other/${id}/retry.epub`],
    );
    await create(key).expect(409);
    expect(sign).not.toHaveBeenCalled();
  });

  it('releases the claim after a signing failure and allows a retry', async () => {
    const key = randomUUID();
    sign.mockRejectedValueOnce(new ServiceUnavailableException('Signing unavailable'));
    await create(key).expect(503);
    expect(await claims(key)).toEqual([]);
    await create(key).expect(201);
    expect(await claims(key)).toHaveLength(1);
  });
});
