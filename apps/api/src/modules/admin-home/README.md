# admin-home

Home curation management.

Implementation layout:

```text
admin-home/
  dto/
  policies/
  mappers/
  admin-home.controller.ts
  admin-home.service.ts
  admin-home.module.ts
```

Controllers stay thin. Authorization, business transitions, persistence and external-service logic must remain in their proper boundaries.

## Retrying a section creation

POST /api/v1/admin/home-sections requires an editor and an Idempotency-Key
of 8 to 128 characters. Reuse the same key and payload on retries within 24
hours. The key is scoped to the current staff profile and route. The section,
audit entry and ID-only acknowledgement commit together. Errors release the
claim. Matching retries return 201 with the current section and ordered books.
They cannot undo a later edit. Reusing the key with a different payload returns
409. The section's own unique key is independent of the request header.
PATCH still uses If-Match. PUT still replaces the ordered list.
