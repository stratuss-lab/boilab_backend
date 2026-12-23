## Expired idempotency records

The worker command `cleanup-idempotency [batchSize]` runs one batch, then exits.
It defaults to 500 records and accepts 1–1000. Schedule repeated invocations explicitly
if needed. Starting the API or polling the validation queue does not run cleanup.

Only expired COMPLETED and FAILED records are eligible. Locked, IN_PROGRESS and undated
records stay in the table. The command reports a count and does not delete user accounts,
requests, uploads or books. The API can reuse expired keys without waiting for cleanup.
