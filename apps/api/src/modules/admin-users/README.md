# admin-users

User administration.

Implementation layout:

```text
admin-users/
  dto/
  policies/
  mappers/
  admin-users.controller.ts
  admin-users.service.ts
  admin-users.module.ts
```

Controllers stay thin. Authorization, business transitions, persistence and external-service logic must remain in their proper boundaries.

## Suspend and unsuspend

Both POST routes require ADMIN access and an Idempotency-Key of 8 to 128 characters.
Reuse the same key for retries of one decision. For 24 hours after completion, a
matching request by the same staff profile on the same action returns the current
user detail without another write or audit event. Reusing the key for a different
user or payload returns 409. Suspend and unsuspend have separate key scopes.
The stored response contains only the user ID. The claim, state change and audit
commit together. A failed transaction leaves the key available for a retry.

Use a new key for each new decision. A new suspend can revise an existing reason
or deadline. Unsuspend accepts an absent body or an empty object. Extra fields
return 422. For an already active account, unsuspend records the key without
changing the revision or audit log. A fresh request for a disabled or deleted
account returns 409. A missing or soft-deleted row returns 404. Removing the
last active super admin returns 409. These endpoints update database state only.
They do not change Cognito or schedule future reactivation.
