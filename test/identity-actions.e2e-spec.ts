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
import { IdempotencyCleanupService } from '../apps/worker/src/maintenance/idempotency-cleanup.service';
import { AppModule } from '../apps/api/src/app.module';

process.env.REDIS_URL = '';

const ISSUER = `https://e2e-id/${randomUUID()}`;
const SUBJECT = `e2e-id-${randomUUID()}`;
const BEARER = 'Bearer e2e-id-token';
const READER_AUTH = {
  sub: SUBJECT,
  groups: [],
  tokenUse: 'access',
  claims: { iss: ISSUER },
};

interface Envelope<T> {
  data: T;
}

describe('Identity actions (e2e)', () => {
  let app: INestApplication;
  let httpServer: Server;
  let db: DatabaseService;
  let readerUserId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CognitoTokenVerifierService)
      .useValue({
        verify: (token: string) => Promise.resolve(
          token === 'unlinked-reader' ? { ...READER_AUTH, sub: 'unlinked' } : READER_AUTH,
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

    const reader = await db.query<{ id: string }>(
      `INSERT INTO app_database.users (status, display_name) VALUES ('ACTIVE', 'Old Name') RETURNING id`,
    );
    readerUserId = reader.rows[0].id;
    await db.query(
      `INSERT INTO app_database.user_auth_identities (user_id, provider, issuer, subject)
       VALUES ($1, 'COGNITO', $2, $3)`,
      [readerUserId, ISSUER, SUBJECT],
    );
  });

  afterAll(async () => {
    if (db && readerUserId) {
      await db.withTransaction(async (client) => {
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query("DELETE FROM app_database.idempotency_records WHERE actor_type = 'USER' AND actor_id = $1", [readerUserId]);
        await client.query('DELETE FROM app_database.account_deletion_requests WHERE user_id = $1', [readerUserId]);
        await client.query('DELETE FROM app_database.sessions WHERE user_id = $1', [readerUserId]);
        await client.query('DELETE FROM app_database.user_auth_identities WHERE user_id = $1', [readerUserId]);
        await client.query('DELETE FROM app_database.users WHERE id = $1', [readerUserId]);
      });
    }
    await app?.close();
  });

  it('requires authentication for PATCH /me', async () => {
    await request(httpServer).patch('/api/v1/me').send({ displayName: 'x' }).expect(401);
  });

  it('updates the display name via PATCH /me', async () => {
    const res = await request(httpServer)
      .patch('/api/v1/me')
      .set('Authorization', BEARER)
      .send({ displayName: 'Reader Renamed' })
      .expect(200);
    expect((res.body as Envelope<{ displayName: string }>).data.displayName).toBe('Reader Renamed');
  });

  it('rejects an over-long display name (422)', async () => {
    await request(httpServer)
      .patch('/api/v1/me')
      .set('Authorization', BEARER)
      .send({ displayName: 'x'.repeat(101) })
      .expect(422);
  });

  it('logout returns 204 (idempotent)', async () => {
    await request(httpServer)
      .post('/api/v1/auth/logout')
      .set('Authorization', BEARER)
      .send({})
      .expect(204);
  });

  it('account-deletion requires an Idempotency-Key (428)', async () => {
    await request(httpServer)
      .post('/api/v1/me/account-deletion')
      .set('Authorization', BEARER)
      .send({ confirmation: true })
      .expect(428);
  });

  it('rejects account-deletion without confirmation (422)', async () => {
    await request(httpServer)
      .post('/api/v1/me/account-deletion')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ confirmation: false })
      .expect(422);
  });

  it('requests account deletion and is idempotent for an active request', async () => {
    const first = await request(httpServer)
      .post('/api/v1/me/account-deletion')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ confirmation: true, reason: 'leaving' })
      .expect(201);
    const req1 = (first.body as Envelope<{ id: string; status: string }>).data;
    expect(req1.status).toBe('REQUESTED');

    const second = await request(httpServer)
      .post('/api/v1/me/account-deletion')
      .set('Authorization', BEARER)
      .set('Idempotency-Key', randomUUID())
      .send({ confirmation: true })
      .expect(201);
    expect((second.body as Envelope<{ id: string }>).data.id).toBe(req1.id);

    const status = await request(httpServer)
      .get('/api/v1/me/account-deletion')
      .set('Authorization', BEARER)
      .expect(200);
    expect((status.body as Envelope<{ request: { id: string } | null }>).data.request?.id).toBe(req1.id);
  });
  it('accepts only one concurrent profile update for a shared revision', async () => {
    const current = await db.query<{ revision: number }>(
      'SELECT revision FROM app_database.users WHERE id = $1', [readerUserId],
    );
    const writes = await Promise.all(['One', 'Two'].map((displayName) =>
      request(httpServer).patch('/api/v1/me').set('Authorization', BEARER)
        .set('If-Match', `"${current.rows[0].revision}"`).send({ displayName }),
    ));
    expect(writes.map((r) => r.status).sort()).toEqual([200, 412]);
  });

  describe('deletion retries', () => {
    const route = '/api/v1/me/account-deletion';
    function submit(key: string, reason = 'leaving', auth = BEARER) {
      return request(httpServer).post(route).set('Authorization', auth)
        .set('Idempotency-Key', key).send({ confirmation: true, reason });
    }

    beforeEach(async () => {
      await db.query('DELETE FROM app_database.account_deletion_requests WHERE user_id = $1', [readerUserId]);
    });

    it('checks caller access before replay and rejects changed payloads', async () => {
      const key = randomUUID();
      await submit(key).expect(201);
      await request(httpServer).post(route).set('Idempotency-Key', key)
        .send({ confirmation: true, reason: 'leaving' }).expect(401);
      await submit(key, 'leaving', 'Bearer unlinked-reader').expect(403);
      await submit(key, 'different').expect(409);
      await submit('short').expect(422);
    });

    it('returns the original cancelled request even when a new one is active', async () => {
      const key = randomUUID();
      const first = await submit(key).expect(201);
      const original = (first.body as Envelope<{ id: string }>).data.id;
      await db.query(
        `UPDATE app_database.account_deletion_requests SET status = 'CANCELLED', cancelled_at = now()
         WHERE id = $1 AND user_id = $2`, [original, readerUserId],
      );
      const replay = await submit(key).expect(201);
      expect((replay.body as Envelope<unknown>).data).toMatchObject({ id: original, status: 'CANCELLED' });
      const active = await request(httpServer).get(route).set('Authorization', BEARER).expect(200);
      expect((active.body as Envelope<{ request: unknown }>).data.request).toBeNull();
      const next = await submit(randomUUID()).expect(201);
      expect((next.body as Envelope<{ id: string }>).data.id).not.toBe(original);
      const again = await submit(key).expect(201);
      expect((again.body as Envelope<unknown>).data).toMatchObject({ id: original, status: 'CANCELLED' });
    });

    it('handles 32 retries in four bursts with one request and one minimal replay record', async () => {
      const key = randomUUID();
      const ids = new Set<string>();
      const started = Date.now();
      for (let burst = 0; burst < 4; burst++) {
        const responses = await Promise.all(Array.from({ length: 8 }, () => submit(key).expect(201)));
        for (const r of responses) ids.add((r.body as Envelope<{ id: string }>).data.id);
      }
      console.log('Deletion retry smoke (32 requests, concurrency 8), ms', Date.now() - started);
      const requests = await db.query<{ id: string }>(
        'SELECT id FROM app_database.account_deletion_requests WHERE user_id = $1', [readerUserId],
      );
      expect(requests.rows).toHaveLength(1);
      expect([...ids]).toEqual([requests.rows[0].id]);
      const records = await db.query<{ response_body: unknown }>(
        `SELECT response_body FROM app_database.idempotency_records
         WHERE actor_type = 'USER' AND actor_id = $1 AND route = $2 AND idempotency_key = $3
           AND status = 'COMPLETED' AND expires_at > now()`, [readerUserId, route, key],
      );
      expect(records.rows).toEqual([{ response_body: { resourceId: requests.rows[0].id } }]);
    }, 30000);
  });

  it('prunes expired terminal records in bounded batches on a temporary table only', async () => {
    await db.withTransaction(async (client) => {
      await client.query(
        'CREATE TEMP TABLE replay_test (LIKE app_database.idempotency_records INCLUDING ALL) ON COMMIT DROP',
      );
      await client.query(
        `INSERT INTO pg_temp.replay_test
           (actor_type, actor_id, method, route, idempotency_key, request_hash, status, expires_at)
         SELECT 'USER', $1, 'POST', '/test', label, repeat('a',64), state, expiry
         FROM (VALUES
           ('oldest','FAILED',now() - interval '2 days'),
           ('old','COMPLETED',now() - interval '1 day'),
           ('running','IN_PROGRESS',now() - interval '1 day'),
           ('fresh','COMPLETED',now() + interval '1 day'),
           ('undated','FAILED',NULL)
         ) AS fixtures(label,state,expiry)`, [readerUserId],
      );
      const isolated = {
        query: (sql: string, params: unknown[]) => {
          const scoped = sql.replaceAll('app_database.idempotency_records', 'pg_temp.replay_test');
          if (!scoped.includes('DELETE FROM pg_temp.replay_test') || scoped.includes('app_database')) {
            throw new Error('Expected maintenance on the test table only.');
          }
          return client.query(scoped, params);
        },
      };
      const cleaner = new IdempotencyCleanupService(isolated as unknown as DatabaseService);
      await expect(cleaner.run(0)).rejects.toThrow(RangeError);
      await expect(cleaner.run(1001)).rejects.toThrow(RangeError);
      expect(await cleaner.run(1)).toBe(1);
      const remaining = () => client.query<{ idempotency_key: string }>(
        'SELECT idempotency_key FROM pg_temp.replay_test ORDER BY idempotency_key',
      );
      expect((await remaining()).rows.map((r) => r.idempotency_key)).toEqual(['fresh', 'old', 'running', 'undated']);
      expect(await cleaner.run()).toBe(1);
      expect(await cleaner.run()).toBe(0);
      expect((await remaining()).rows.map((r) => r.idempotency_key)).toEqual(['fresh', 'running', 'undated']);
    });
  });
});
