# admin-feedback

Editorial feedback workflow.

Implementation layout:

```text
admin-feedback/
  dto/
  policies/
  mappers/
  admin-feedback.controller.ts
  admin-feedback.service.ts
  admin-feedback.module.ts
```

Controllers stay thin. Authorization, business transitions, persistence and external-service logic must remain in their proper boundaries.

## Moderation retries

Accept, reject and resolve require an active staff profile, EDITOR access or
higher, and an Idempotency-Key (8 to 128 characters). During the 24-hour
window the key is scoped to the staff profile and action. Reusing the key
with different input or a different feedback ID on that route returns 409.
A separate action has its own key space.

Successful retries return HTTP 200 with the current feedback detail. A delayed
accept retry after resolution therefore returns RESOLVED. Only the feedback
ID is kept in the stored response. The transaction includes the key, transition,
history, audit entry and readback. A failed operation does not consume the key.
A fresh key for an already reached state acknowledges it without appending
history or changing notes. When resolving a correction with fixedInVersionId,
the chosen version must belong to the feedback book (422 otherwise).
