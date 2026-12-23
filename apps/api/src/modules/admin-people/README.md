# admin-people

Shared, kind-generic CRUD for the author/translator "person" tables. Consumed by
[`admin-authors`](../admin-authors) and [`admin-translators`](../admin-translators),
which each register one concrete controller plus their own `PeopleAdminService`
instance.

```text
admin-people/
  dto/
  person-kind.ts              # kind -> table whitelist
  people-admin.controller.ts  # base controller + 2 concrete controllers
  people-admin.service.ts
```

This folder contributes no module to `AppModule` directly; it is a reuse point
for the two person modules.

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
