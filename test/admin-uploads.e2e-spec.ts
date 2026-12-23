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

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      // Run the real guard chain; only the Cognito token verification is stubbed.
      .overrideProvider(CognitoTokenVerifierService)
      .useValue({
        verify: () => Promise.resolve(FAKE_STAFF_AUTH),
      })
      .overrideProvider(StorageService)
      .useValue({
        privateBucket: 'test-bucket',
        createUploadUrl: () =>
          Promise.resolve({
            url: 'https://s3.example/signed',
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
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
});
