# admin-books

Books, versions, validation, publishing workflow.

Implementation layout:

```text
admin-books/
  dto/
  policies/
  mappers/
  admin-books.controller.ts
  admin-books.service.ts
  admin-books.module.ts
```

Controllers stay thin. Authorization, business transitions, persistence and external-service logic must remain in their proper boundaries.

## Retrying book creation and publication

Use one Idempotency-Key per operation. For 24 hours, matching retries by the
same active staff profile return the original creation (201) or publication
(200) acknowledgement. Fetch the book separately for its latest state.
A publish retry cannot undo a later unpublish. A different payload or target
book under the same key and route returns 409. Authorization is checked again.
Claim, writes, audit, history and any outbox event commit together. Failed
transactions leave the key available. Use a fresh key for a new operation.

## Retrying versions, validation runs and asset attachments

POST operations under `/api/v1/admin/books/:bookId` for `versions` (201),
`validation-runs` (202) and `assets` (201) use the same 24-hour window.
Each route has a separate key space per active staff profile. Reusing the
key on the same route with a different target book or changed input returns
409. A failed transaction releases the key. Authorization runs on every request.

A retry returns the original acknowledgement. A job may already have finished
and a primary file may have since been replaced. Use the job detail endpoint
for current validation status. Retrying never queues a second job or changes
the primary file. A new key still respects active job and version uniqueness.
No signed preview URL, storage key or changelog is saved in the acknowledgement.
