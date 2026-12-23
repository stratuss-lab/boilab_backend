# admin-taxonomy

Genre/theme/mood administration (REVIEWER read, EDITOR write).

The three vocab tables are structurally identical, so one generic
`AdminTaxonomyService` (keyed by `TaxonomyKind`) backs three thin controllers
that inherit the CRUD route surface from `AdminTaxonomyBaseController`:

Each kind (`genres`, `themes`, `moods`) exposes:

- `GET /admin/{kind}`, `POST /admin/{kind}`
- `GET /admin/{kind}/:id`, `PATCH /admin/{kind}/:id`
- `POST /admin/{kind}/:id/archive`, `POST /admin/{kind}/:id/restore`

PATCH uses optimistic concurrency via `If-Match`.
Archive stamps `archived_at` and sets `is_active = false`; restore clears it.
`PATCH { isActive }` also toggles the same state for convenience.

```text
admin-taxonomy/
  dto/
  taxonomy-kind.ts            # kind -> table whitelist
  admin-taxonomy.controller.ts
  admin-taxonomy.service.ts
  admin-taxonomy.module.ts
```

## Retrying writes

An editor or higher must send an `Idempotency-Key` of 8 to 128 characters on
POST. Retry the same decision with the same key. Keys are scoped to a staff
profile and route for 24 hours after completion. The response record stores
only the resource ID. A create retry returns the current item with HTTP 201.
Changing the payload under the same key returns 409. A failed transaction
rolls back the key, write and audit together. PATCH still requires `If-Match`.

Archive and restore have separate scopes for each collection. Send no body
or `{}`. Extra fields return 422. Reusing an action key on another ID returns
409. A retry returns the current state with HTTP 200 without reversing later
decisions. Use a fresh key for a new decision. If the requested state already
holds, the key is recorded without changing the revision, timestamp or audit.
