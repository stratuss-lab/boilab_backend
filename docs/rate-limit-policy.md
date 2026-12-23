# Rate-limit policy

The reader API uses the initial limits in section 10 of the API specification.
Each row has its own sliding window. The route template is the key, so changing
a book ID or search query does not start a new window.

| Method and path under `/api/v1` | Identity | Requests | Window |
| --- | --- | ---: | --- |
| GET /books | IP | 120 | 60 seconds |
| GET /books/:bookId | IP | 120 | 60 seconds |
| GET /books/:bookId/preview | IP | 120 | 60 seconds |
| GET /search | IP | 30 | 60 seconds |
| POST /books/:bookId/preview-access | IP | 20 | 1 hour |
| POST /books/:bookId/access | Cognito subject | 30 | 60 seconds |
| PUT /me/reading-progress/:bookId | Cognito subject | 30 | 60 seconds |
| POST /feedback | Cognito subject | 10 | 1 hour |

The guard runs after authentication and before idempotency checks, validation
and persistence. It counts admitted attempts, including retries and requests
that later fail validation. An atomic Redis script maintains the sliding window.
A rejected request returns HTTP 429 with `Retry-After` in seconds and does
not add an entry. Reading feedback categories does not spend the posting quota.

## Deployment

- Set `REDIS_URL` to enable the guard. If unset, the current deployment allows
  requests without distributed limits and readiness reports Redis as disabled.
- A configured but unreachable Redis returns HTTP 503 on limited routes and
  readiness. Health liveness is independent of Redis.
- Check `TRUST_PROXY` against the actual ingress path before rollout. Public
  limits use Express's resolved client IP. Preview grants currently have no
  verified device identity. Keep edge controls in place for cache hits.
- Review 429 rates and legitimate traffic before changing these defaults.

## Tests

Set `REDIS_TEST_URL` to a disposable local Redis instance to include the reader
rate-limit suite in `npm run test:e2e`. CI supplies this value. The suite uses
a unique prefix with expiring keys, the real HTTP controllers and guards, a
stub token verifier and stub data services. It never uses the deployment Redis
URL for the test client. Other suites retain their existing Redis settings.
