# feedback

Reader translation/content feedback (API spec v1.2 "Feedback & Corrections").

| Method | Path | Auth | Notes |
|--------|------|------|-------|
| `GET` | `/feedback/categories` | Public | Active controlled issue categories (cacheable). |
| `POST` | `/feedback` | User | Submit. Requires `Idempotency-Key`. Appends status history. |
| `GET` | `/me/feedback` | User | List own submissions; `status` filter + pagination. |
| `GET` | `/me/feedback/:feedbackId` | User | Own submission + status history. |

## Behavior

- Submit resolves `bookVersion` (label) → `book_versions` id and `issueType`
  (code) → an **active** `feedback_categories` row; unknown/inactive → `422`.
  Unpublished/missing book → `404`.
- Insert and the initial `feedback_status_history` row (`→ SUBMITTED`, actor
  `USER`) happen in one transaction.
- Admin moderation of the queue lives in the separate `admin-feedback` module.

## Submission retries

- Supply the same 8–128 character key for retries of one submission. Use a new
  key for a new report. The API scopes keys to the authenticated user and
  the POST route. Object key order is ignored. Array order matters.
- The current replay window is 24 hours from successful completion. A matching
  retry returns 201 and the same feedback ID. The API reads the current owned
  record, so moderation changes may appear. Changed input returns 409.
- PostgreSQL commits the claim, feedback, initial history and result together.
  A rollback leaves the key free. Only the result ID is kept in response_body.
- Expired keys can be claimed again. Scheduled removal of unused expired records
  is separate maintenance work. Retries still consume the existing rate limit.
