# identity

Identity & profile surface (API spec v1.2 "Identity & Profile").

| Method | Path | Phase | Notes |
|--------|------|-------|-------|
| `GET` | `/me` | MVP | Profile sync; provisions the internal user on first login. |
| `PATCH` | `/me` | MVP | Update allowlisted fields (`displayName`); optional `If-Match` → `412`. |
| `POST` | `/auth/logout` | MVP | Detach backend session(s); `{deviceId?}`; idempotent `204`. |
| `POST` | `/me/account-deletion` | MVP | Request deletion (`Idempotency-Key`); `confirmation` must be true; 30-day grace. |
| `GET` | `/me/account-deletion` | P1 | Current active deletion request (or `null`). |

## Behavior

- Profile updates lock the active user row while checking the optional revision and writing the response.
- A deletion request starts a 30-day grace period. Different keys share an existing active request.
  The same user and key with an identical payload return the original request's current status for 24 hours,
  including CANCELLED. A changed payload returns 409. Only the request ID goes in the replay response store.
  After expiry the key can start another request. GET returns only active requests.
- These endpoints do not delete accounts. Finalization, anonymization and protection of the last active
  super administrator require a separate workflow.
- `logout-all`, `/me/sessions` and data-export remain P1/Later.
- Device registration (`/devices`) is P1 (ships with push) and is not yet wired.
