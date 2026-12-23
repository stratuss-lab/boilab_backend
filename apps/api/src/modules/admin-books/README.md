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
