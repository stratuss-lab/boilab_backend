import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { CognitoTokenVerifierService } from '@app/auth/cognito-token-verifier.service';
import { RedisService } from '@app/redis/redis.service';
import { AppModule } from '../apps/api/src/app.module';
import { configureHttp } from '../apps/api/src/bootstrap/configure-http';
import { CatalogService } from '../apps/api/src/modules/catalog/catalog.service';
import { FeedbackService } from '../apps/api/src/modules/feedback/feedback.service';
import { ReadingProgressService } from '../apps/api/src/modules/library/reading-progress.service';
import { ReaderAccessService } from '../apps/api/src/modules/reader-access/reader-access.service';
import { SearchService } from '../apps/api/src/modules/search/search.service';

// CI supplies a disposable instance. Never fall back to the application's Redis.
const redisUrl = process.env.REDIS_TEST_URL?.trim();
const withRedis = redisUrl ? describe : describe.skip;

withRedis('Reader limits with Redis (e2e)', () => {
  let app: INestApplication;
  let server: Server;
  const bookId = randomUUID();
  const api = '/api/v1';
  const ok = () => Promise.resolve({ ok: true });
  const create = jest.fn(ok);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(RedisService)
      .useFactory({
        factory: () => new RedisService(new ConfigService({
          REDIS_URL: redisUrl,
          REDIS_KEY_PREFIX: 'e2e-reader-' + randomUUID() + ':',
        })),
      })
      .overrideProvider(CognitoTokenVerifierService)
      .useValue({
        verify: (sub: string) => Promise.resolve({
          sub, tokenUse: 'access', groups: [], claims: { iss: 'reader-limit-test' },
        }),
      })
      .overrideProvider(CatalogService)
      .useValue({ listBooks: ok, getBook: ok, getPreview: ok, getPreviewAccess: ok })
      .overrideProvider(SearchService)
      .useValue({ search: ok })
      .overrideProvider(ReaderAccessService)
      .useValue({ grantAccess: ok })
      .overrideProvider(ReadingProgressService)
      .useValue({ upsert: ok })
      .overrideProvider(FeedbackService)
      .useValue({ create, listCategories: ok })
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    configureHttp(app);
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
    expect(await moduleRef.get(RedisService).ping()).toBe('PONG');
  }, 20000);

  afterAll(async () => {
    await app?.close();
  });

  it('keeps catalog reads and search in separate IP windows', async () => {
    for (const path of ['/books', '/books/' + bookId, '/books/' + bookId + '/preview']) {
      await request(server).get(api + path).expect(200)
        .expect('RateLimit-Limit', '120').expect('RateLimit-Remaining', '119');
    }
    await request(server).get(api + '/search?q=fiction').expect(200)
      .expect('RateLimit-Limit', '30').expect('RateLimit-Remaining', '29');
    await request(server).get(api + '/search?q=history').expect(200)
      .expect('RateLimit-Remaining', '28');
  });

  it('counts preview grants across book IDs and rejects the 21st request', async () => {
    const grant = () => request(server).post(api + '/books/' + randomUUID() + '/preview-access');
    for (let i = 0; i < 20; i++) {
      await grant().expect(200).expect('RateLimit-Limit', '20')
        .expect('RateLimit-Remaining', String(19 - i));
    }
    const blocked = await grant().expect(429);
    const retry = Number(blocked.headers['retry-after']);
    expect(retry).toBeGreaterThan(3500);
    expect(retry).toBeLessThanOrEqual(3600);
  });

  it('separates book grants and progress writes for the same reader', async () => {
    await request(server).post(api + '/books/' + bookId + '/access').expect(401);
    await request(server).post(api + '/books/' + bookId + '/access')
      .set('Authorization', 'Bearer reader-a').send({}).expect(200)
      .expect('RateLimit-Limit', '30').expect('RateLimit-Remaining', '29');
    await request(server).put(api + '/me/reading-progress/' + bookId)
      .set('Authorization', 'Bearer reader-a')
      .send({
        locator: { href: 'ch1.xhtml' }, percentage: 10,
        bookVersion: '1.0', clientUpdatedAt: new Date().toISOString(),
      })
      .expect(200).expect('RateLimit-Limit', '30').expect('RateLimit-Remaining', '29');
  });

  it('admits only ten concurrent feedback writes and isolates subjects on one IP', async () => {
    const submit = (sub: string) => request(server).post(api + '/feedback')
      .set('Authorization', 'Bearer ' + sub)
      .set('Idempotency-Key', randomUUID())
      .send({
        bookId, bookVersion: '1.0', locator: { href: 'ch1.xhtml' },
        issueType: 'TYPO', selectedText: 'teh',
      });
    const results = await Promise.all(Array.from({ length: 11 }, () => submit('reader-a')));
    expect(results.filter((r) => r.status === 201)).toHaveLength(10);
    expect(results.filter((r) => r.status === 429)).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(10);

    const blocked = await submit('reader-a').expect(429)
      .expect('RateLimit-Limit', '10').expect('RateLimit-Remaining', '0')
      .expect('Cache-Control', 'no-store');
    expect(blocked.body).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    const retry = Number(blocked.headers['retry-after']);
    expect(retry).toBeGreaterThan(3500);
    expect(retry).toBeLessThanOrEqual(3600);
    expect(blocked.headers['ratelimit-reset']).toBe(String(retry));
    expect(create).toHaveBeenCalledTimes(10);
    await submit('reader-b').expect(201).expect('RateLimit-Remaining', '9');
    await request(server).get(api + '/feedback/categories')
      .expect(200).expect('Cache-Control', 'public, max-age=300');
  });
});
