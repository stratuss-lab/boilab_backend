# Ebook Platform Backend Bootstrap — v0.1.1 Revised

Production-oriented **modular monolith + isolated worker** bootstrap aligned with **API Specification v1.2**.

## Implementation status (updated 2026-10-19)

API-first build against spec v1.2 (269 operations; MVP scope first). **The admin MVP backend is complete** (PRs #1–#21), and the **reader-side MVP backend is now complete** (PRs #23+). The full MVP surface (99/99 MVP operations) is verified against the spec. Every endpoint ships with unit + e2e tests.

**Frontend:** the **admin PWA** (separate repo, `boilab-admin-pwa`) is **feature-complete (M1–M6)** against this API — auth/dashboard, catalog (languages/books/taxonomy/people with create/edit), the publishing pipeline (upload → versions → validation → publish/unpublish/archive → covers → preview-settings), home merchandising, feedback/users/audit moderation, and PWA installability — all covered by a Playwright e2e suite and verified live against this backend. The Android reader is still to come.

**Content pipeline — verified live end-to-end (2026-10-19):** object storage is provisioned (`S3_PRIVATE_BUCKET`), and a book was taken from upload (3-step presigned PUT with SHA-256 checksum) → validation (ClamAV CLEAN + EPUBCheck) → EPUB asset attach → publish → preview link serving the real EPUB from S3. The validation queue consumer and the relaxed validation policy (below) are both exercised by this flow. Remaining is infra: PWA hosting and production object-storage/CDN provisioning.

**Test coverage:** 250+ unit tests across 45 spec files + 23 e2e spec files (including a cross-module golden-path integration), lint + build green in CI. e2e runs against a real local PostgreSQL.

### ✅ Done — foundation

- **Database**: 83-table production schema, raw-SQL migrations, partitioning, partial-unique / NULLS-NOT-DISTINCT indexes, FTS + pg_trgm, 143 CHECK constraints, and the transactional "≥1 ACTIVE SUPER_ADMIN" invariant.
- **Storage**: S3 presigned uploads (quarantine prefix) + protected delivery via CloudFront signed URLs (S3 presigned-GET fallback).
- **Governance**: append-only audit log + transactional outbox for domain events.
- **Worker**: ClamAV + EPUBCheck asset-validation pipeline (fail-closed) with a **`process-jobs` queue consumer** that drains `ASSET_VALIDATION` jobs from `processing_jobs` so the admin "Validate" button runs end-to-end (`--once` for CI/cron, or a polling loop); idempotent first-super-admin bootstrap command. **Validation policy:** a version is rejected only on malware (ClamAV) or an EPUBCheck **FATAL**; non-fatal EPUBCheck errors/warnings are advisory (upload stays `CLEAN`, version lands `WARN`) so real-world EPUBs with minor issues still publish.
- **Cross-cutting**: global guard chain (JWT → Roles → Permissions → RateLimit → Idempotency → IfMatch), `{data, meta}` response envelope, stable error codes, Idempotency-Key + ETag/If-Match, cache-policy interceptor, and auto-generated **OpenAPI/Swagger at `/docs`**.

### ✅ Done — endpoints

| Area                   | Endpoints                                                                                                                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public / bootstrap     | `GET /app-config`, `GET /me`, `GET /languages`                                                                                                                                               |
| Reader · catalog       | `GET /books` (filters + signed covers), `GET /books/:id` (guest/auth), `GET /books/:id/preview`, `POST /books/:id/preview-access`                                                            |
| Reader · discovery     | `GET /home` (sections + new/popular/genres + continue-reading), `GET /genres`, `GET /authors`, `GET /authors/:id`, `GET /translators`, `GET /translators/:id`, `GET /search` (FTS + pg_trgm) |
| Reader · preferences   | `GET/PUT /me/preferences`, `GET/PUT /me/reader-settings`, `GET/PUT /me/notification-preferences`                                                                                             |
| Reader · access        | `POST /books/:id/access` (signed EPUB), `GET /books/:id/access-status`                                                                                                                       |
| Reader · library       | `GET /me/library`, `GET /me/library/summary`, `PUT/DELETE /me/library/:bookId`, reading-progress list/get/`PUT`                                                                              |
| Reader · annotations   | bookmarks + highlights CRUD (version-bound, soft-delete)                                                                                                                                     |
| Reader · feedback      | `GET /feedback/categories`, `POST /feedback`, `GET /me/feedback`, `GET /me/feedback/:id`                                                                                                     |
| Reader · identity      | `PATCH /me`, `POST /auth/logout`, `POST/GET /me/account-deletion`                                                                                                                            |
| Admin · books pipeline | uploads (create/get/complete/abort), books CRUD, versions, validation-runs, assets, preview, publish/unpublish/archive, **preview-settings**                                                 |
| Admin · taxonomy       | genres / themes / moods — CRUD + archive/restore                                                                                                                                             |
| Admin · people         | authors / translators — CRUD + archive/restore                                                                                                                                               |
| Admin · merchandising  | home-sections CRUD + ordered book list                                                                                                                                                       |
| Admin · languages      | admin CRUD (case-insensitive code)                                                                                                                                                           |
| Admin · feedback       | queue list/detail + accept/reject/resolve, categories                                                                                                                                        |
| Admin · users          | list/detail/suspend/unsuspend                                                                                                                                                                |
| Admin · audit          | audit-logs list/detail                                                                                                                                                                       |
| Admin · dashboard      | overview aggregates (books/feedback/users/jobs)                                                                                                                                              |

### 🔜 Not yet built (next phases)

- **Reader-side P1 / Later**: `/search/suggestions` + search-history, collections reads, `books/:id/related` + `/toc`, notes, reading-history, device registration + push inbox, legal consents, data-export, `/me/sessions` + `logout-all`.
- **Admin P1 / Later** (modules stubbed, deferred): staff, collections, series, publishers, jobs, config, legal, notifications, analytics.
- **Frontends**: admin PWA (installable Next.js, cross-platform) — **feature-complete** (`boilab-admin-pwa`), pending hosting + production object-storage/CDN provisioning (dev storage is already wired and the content pipeline verified live); Android reader — not yet started. Both build against this platform-independent API.

## What this revision fixes

- valid `package.json` and clean NestJS monorepo build configuration
- API/infrastructure notification module naming collision removed
- explicit Public / Optional Auth / Required Auth boundary
- Cognito access-token verifier scaffold using cached JWKS library behavior
- role hierarchy boundary and future MFA/step-up service
- 422 DTO validation, 409 vs 412/428 foundations, request IDs and stable error envelope
- Redis rate-limit guard boundary
- Idempotency-Key and If-Match enforcement decorators/guards
- audit service boundary
- centralized `canReadBook` access-policy boundary for future entitlements
- cache-control metadata/interceptor
- explicit modules for v1.1/v1.2 reserved languages, publishers, legal, Home curation, feedback categories and jobs
- isolated worker job layout for upload validation, notification dispatch and scheduled publishing
- worker runtime includes Java + ClamAV prerequisites; EPUBCheck binary remains pinned externally
- Docker healthchecks, `.dockerignore`, lint/format/typecheck/test configuration
- Terraform environment/module folder blueprint
- package-lock bootstrap policy so first install can generate the lock without breaking the template
- Prisma 7.10 PostgreSQL integration
- production database schema for API v1.2
- consolidated production baseline migration
- PostgreSQL partitioning, advanced uniqueness constraints and search extensions
- Prisma PostgreSQL driver adapter runtime integration

## Architecture

```text
Android / Admin PWA
        |
      HTTPS
        |
   API / Edge Layer
        |
   API app (NestJS)
    /      |       \
Postgres  Redis     S3
   |                 |
   |              CloudFront
   |
Queue / EventBridge
        |
  isolated Worker
   |      |       |
ClamAV EPUBCheck  FCM
```
