import { Injectable } from '@nestjs/common';
import { DatabaseService } from '@app/database/database.service';

@Injectable()
export class IdempotencyCleanupService {
  constructor(private readonly database: DatabaseService) {}

  /** One atomic batch. Concurrent invocations skip rows held by writers. */
  async run(batchSize = 500): Promise<number> {
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
      throw new RangeError('Batch size must be an integer from 1 to 1000.');
    }
    const result = await this.database.query(
      `WITH expired AS (
         SELECT id FROM app_database.idempotency_records
         WHERE status IN ('COMPLETED', 'FAILED')
           AND expires_at <= statement_timestamp()
         ORDER BY expires_at, id
         LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       DELETE FROM app_database.idempotency_records AS r
       USING expired
       WHERE r.id = expired.id AND r.status IN ('COMPLETED', 'FAILED')
         AND r.expires_at <= statement_timestamp()`,
      [batchSize],
    );
    return result.rowCount ?? 0;
  }
}
