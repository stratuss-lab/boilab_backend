import { createHash } from 'node:crypto';
import { ConflictException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import type { PoolClient } from 'pg';

interface CreateRequest {
  actorType: 'USER' | 'STAFF' | 'SERVICE';
  actorId: string;
  route: string;
  key: string;
  payload: object;
}

type Claim =
  | { kind: 'new'; recordId: string }
  | { kind: 'replay'; resourceId: string };

// Sort JSON object keys at every level. Array order and string contents are significant.
function requestHash(payload: object): string {
  const json = JSON.stringify(payload, (_key, value: unknown): unknown => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(fields).sort().map((key) => [key, fields[key]]));
  });
  return createHash('sha256').update(json).digest('hex');
}

@Injectable()
export class IdempotencyService {
  validateKey(key: string): string {
    const normalized = key.trim();
    if (normalized.length < 8 || normalized.length > 128) {
      throw new UnprocessableEntityException('Invalid Idempotency-Key length.');
    }
    return normalized;
  }

  // Call inside the same transaction as the write and completeCreate().
  // The unique index arbitrates concurrent claims, including expired-key reuse.
  async claimCreate(client: PoolClient, request: CreateRequest): Promise<Claim> {
    const scope = [
      request.actorType, request.actorId, request.route, this.validateKey(request.key),
    ];
    const hash = requestHash(request.payload);
    const claim = await client.query<{ id: string }>(
      `
        INSERT INTO app_database.idempotency_records AS existing
          (actor_type, actor_id, method, route, idempotency_key, request_hash)
        VALUES ($1, $2, 'POST', $3, $4, $5)
        ON CONFLICT (actor_type, actor_id, method, route, idempotency_key)
        DO UPDATE SET request_hash = EXCLUDED.request_hash,
          status = 'IN_PROGRESS', response_status = NULL, response_body = NULL,
          completed_at = NULL, expires_at = NULL, created_at = statement_timestamp()
        WHERE existing.status IN ('COMPLETED', 'FAILED')
          AND existing.expires_at <= statement_timestamp()
        RETURNING id
      `,
      [...scope, hash],
    );
    if (claim.rows[0]) return { kind: 'new', recordId: claim.rows[0].id };

    // A separate statement sees the winner's commit under READ COMMITTED.
    const result = await client.query<{
      request_hash: string;
      status: string;
      resource_id: string | null;
    }>(
      `
        SELECT request_hash, status, response_body->>'resourceId' AS resource_id
        FROM app_database.idempotency_records
        WHERE actor_type = $1 AND actor_id = $2 AND method = 'POST'
          AND route = $3 AND idempotency_key = $4
        FOR UPDATE
      `,
      scope,
    );
    const record = result.rows[0];
    if (record && record.request_hash !== hash) {
      throw new ConflictException('Idempotency-Key already used for a different request.');
    }
    if (record?.status !== 'COMPLETED' || !record.resource_id) {
      throw new ConflictException('No completed result is available for this Idempotency-Key.');
    }
    return { kind: 'replay', resourceId: record.resource_id };
  }

  // Store only the ID. The caller must reload the resource with its ownership check.
  async completeCreate(client: PoolClient, recordId: string, resourceId: string): Promise<void> {
    const result = await client.query(
      `
        UPDATE app_database.idempotency_records
        SET status = 'COMPLETED', response_status = 201,
            response_body = jsonb_build_object('resourceId', $2::text),
            completed_at = statement_timestamp(),
            expires_at = statement_timestamp() + interval '24 hours'
        WHERE id = $1 AND status = 'IN_PROGRESS'
      `,
      [recordId, resourceId],
    );
    if (result.rowCount !== 1) throw new Error('Failed to complete idempotency record.');
  }
}
