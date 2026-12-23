# admin-languages

Language administration for reviewers and editors.

Implementation layout:

```text
admin-languages/
  dto/
  policies/
  mappers/
  admin-languages.controller.ts
  admin-languages.service.ts
  admin-languages.module.ts
```

Controllers stay thin. Authorization, business transitions, persistence and external-service logic must remain in their proper boundaries.

## Retrying writes

An editor or higher must send an `Idempotency-Key` of 8 to 128 characters on
POST. Retry the same decision with the same key. Keys are scoped to a staff
profile and route for 24 hours after completion. The response record stores
only the resource ID. A create retry returns the current item with HTTP 201.
Changing the payload under the same key returns 409. A failed transaction
rolls back the key, write and audit together. PATCH still requires `If-Match`.
