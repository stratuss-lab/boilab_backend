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
in the acknowledgement. This applies only to completion.
