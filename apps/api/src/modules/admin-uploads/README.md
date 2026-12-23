# admin-uploads

Presigned uploads/quarantine/asset attachment.

Implementation layout:

```text
admin-uploads/
  dto/
  policies/
  mappers/
  admin-uploads.controller.ts
  admin-uploads.service.ts
  admin-uploads.module.ts
```

Controllers stay thin. Authorization, business transitions, persistence and external-service logic must remain in their proper boundaries.

## Retrying upload completion

POST /api/v1/admin/uploads/:uploadId/complete replays the original 202
acknowledgement, including jobId, for 24 hours for the same staff profile,
key, upload and body. GET the upload for its current state. Changing the
upload ID or request body under the same key returns 409. The job, upload
status, audit and acknowledgement commit together. No signed URL is stored
in the acknowledgement.

## Retrying upload creation

POST /api/v1/admin/uploads requires an editor and an Idempotency-Key of 8 to
128 characters. Within 24 hours, retry a lost response with the same staff
profile, key and payload. The transaction saves only the upload ID in the
acknowledgement. Different valid payloads return 409. A failed transaction
leaves the key available for retry.

A matching retry can return 201 with a short-lived PUT URL for the original
quarantine object while the upload is UPLOADING. The signing deadline cannot
exceed the initial upload deadline or the current configured TTL. An expired,
aborted or completed upload cannot receive a new URL from this endpoint.
On 409 check the upload status if its ID is known. Use a new key only for a
new upload. A previously issued URL can remain usable until expiry. This
change does not revoke URLs or guarantee a single S3 PUT.
