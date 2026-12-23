import { HttpStatus, Injectable } from '@nestjs/common';
import type { PoolClient, QueryResultRow } from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { StaffContextService } from '@app/auth/staff-context.service';
import { AuditService } from '@app/audit/audit.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { DatabaseService } from '@app/database/database.service';
import { IdempotencyService } from '@app/idempotency/idempotency.service';
import type { ListUsersQueryDto } from './dto/list-users-query.dto';
import type { SuspendUserDto } from './dto/suspend-user.dto';
import type {
  UserDetailDto,
  UserListResponseDto,
  UserSummaryDto,
} from './dto/user-response.dto';

interface SummaryRow extends QueryResultRow {
  id: string;
  email: string | null;
  display_name: string | null;
  status: string;
  email_verified: boolean;
  last_seen_at: Date | null;
  created_at: Date;
}

interface DetailRow extends SummaryRow {
  status_reason: string | null;
  suspended_until: Date | null;
  admin_note: string | null;
  onboarding_completed_at: Date | null;
  preferences_configured_at: Date | null;
  is_staff: boolean;
  revision: number;
  updated_at: Date;
  identities: unknown;
}

type StatusChange =
  | { action: 'suspend'; dto: SuspendUserDto }
  | { action: 'unsuspend' };

@Injectable()
export class AdminUsersService {
  constructor(
    private readonly database: DatabaseService,
    private readonly audit: AuditService,
    private readonly staffContext: StaffContextService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async listUsers(query: ListUsersQueryDto): Promise<UserListResponseDto> {
    const conditions: string[] = ['deleted_at IS NULL'];
    const values: unknown[] = [];

    if (query.status) {
      values.push(query.status);
      conditions.push(`status = $${values.length}`);
    }
    if (query.q) {
      values.push(`%${query.q.trim().toLowerCase()}%`);
      conditions.push(
        `(normalized_email LIKE $${values.length} OR lower(display_name) LIKE $${values.length})`,
      );
    }

    const where = `WHERE ${conditions.join(' AND ')}`;
    const orderBy =
      query.sort === 'email'
        ? 'normalized_email ASC NULLS LAST'
        : query.sort === 'recently_seen'
          ? 'last_seen_at DESC NULLS LAST'
          : 'created_at DESC';

    const totalResult = await this.database.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM app_database.users ${where}`,
      values,
    );
    const total = Number(totalResult.rows[0].total);

    const offset = (query.page - 1) * query.limit;
    const rows = await this.database.query<SummaryRow>(
      `
        SELECT id, email, display_name, status, email_verified,
               last_seen_at, created_at
        FROM app_database.users
        ${where}
        ORDER BY ${orderBy}
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}
      `,
      [...values, query.limit, offset],
    );

    return {
      data: rows.rows.map((row) => this.toSummary(row)),
      page: {
        number: query.page,
        limit: query.limit,
        total,
        hasNext: offset + rows.rows.length < total,
      },
    };
  }

  getUser(userId: string): Promise<UserDetailDto> {
    return this.readUser(userId);
  }

  private async readUser(userId: string, client?: PoolClient): Promise<UserDetailDto> {
    const sql = `
        SELECT u.id, u.email, u.display_name, u.status, u.email_verified,
               u.last_seen_at, u.created_at, u.status_reason, u.suspended_until,
               u.admin_note, u.onboarding_completed_at, u.preferences_configured_at,
               u.revision, u.updated_at,
               EXISTS (SELECT 1 FROM app_database.staff_profiles sp WHERE sp.user_id = u.id) AS is_staff,
               (SELECT coalesce(json_agg(json_build_object(
                   'provider', i.provider, 'issuer', i.issuer, 'subject', i.subject,
                   'emailSnapshot', i.email_snapshot, 'lastSyncedAt', i.last_synced_at
                 ) ORDER BY i.created_at), '[]'::json)
                FROM app_database.user_auth_identities i WHERE i.user_id = u.id) AS identities
        FROM app_database.users u
        WHERE u.id = $1 AND u.deleted_at IS NULL
      `;
    const result = client
      ? await client.query<DetailRow>(sql, [userId])
      : await this.database.query<DetailRow>(sql, [userId]);

    const row = result.rows[0];
    if (!row) {
      throw this.notFound();
    }
    return this.toDetail(row);
  }

  suspend(
    auth: AuthUser,
    userId: string,
    dto: SuspendUserDto,
    key: string,
    requestId?: string,
  ): Promise<UserDetailDto> {
    return this.changeStatus(auth, userId, key, { action: 'suspend', dto }, requestId);
  }

  unsuspend(
    auth: AuthUser,
    userId: string,
    key: string,
    requestId?: string,
  ): Promise<UserDetailDto> {
    return this.changeStatus(auth, userId, key, { action: 'unsuspend' }, requestId);
  }

  private async changeStatus(
    auth: AuthUser,
    id: string,
    key: string,
    change: StatusChange,
    requestId?: string,
  ): Promise<UserDetailDto> {
    const staff = await this.staffContext.resolve(auth);
    const userId = id.toLowerCase();
    const body = change.action === 'suspend' ? change.dto : {};

    try {
      return await this.database.withTransaction(async (client) => {
        const claim = await this.idempotency.claimPost(client, {
          actorType: 'STAFF',
          actorId: staff.staffProfileId,
          route: `/api/v1/admin/users/:userId/${change.action}`,
          key,
          payload: { userId, body },
        }, 200);
        if (claim.kind === 'replay') {
          if (claim.body.resourceId !== userId) {
            throw new Error('Invalid stored user status result.');
          }
          // The admin UI caches this response. Read the current user without repeating the write.
          return this.readUser(userId, client);
        }

        const before = await this.lockUser(client, userId);
        if (change.action === 'suspend' || before.status === 'SUSPENDED') {
          await this.applyChange(client, userId, before.status, staff.staffProfileId, change, requestId);
        }

        const detail = await this.readUser(userId, client);
        await this.idempotency.completePost(client, claim.recordId, 200, { resourceId: userId });
        return detail;
      });
    } catch (error) {
      // The database checks this invariant at COMMIT, after the audit and claim writes.
      if (typeof error === 'object' && error !== null &&
          'code' in error && error.code === '23514' &&
          'constraint' in error && error.constraint === 'active_super_admin_invariant') {
        throw new ApiException(
          ErrorCodes.Conflict,
          'At least one active super admin must remain.',
          HttpStatus.CONFLICT,
        );
      }
      throw error;
    }
  }

  private async applyChange(
    client: PoolClient,
    userId: string,
    previousStatus: string,
    staffProfileId: string,
    change: StatusChange,
    requestId?: string,
  ): Promise<void> {
    const reason = change.action === 'suspend' ? change.dto.reason?.trim() || null : null;
    if (change.action === 'suspend') {
      await client.query(
        `
          UPDATE app_database.users
          SET status = 'SUSPENDED',
              status_reason = $2,
              suspended_until = $3::timestamptz,
              admin_note = COALESCE($2, admin_note),
              revision = revision + 1,
              updated_at = now()
          WHERE id = $1
        `,
        [userId, reason, change.dto.suspendedUntil ?? null],
      );
    } else {
      await client.query(
        `
          UPDATE app_database.users
          SET status = 'ACTIVE',
              status_reason = NULL,
              suspended_until = NULL,
              revision = revision + 1,
              updated_at = now()
          WHERE id = $1
        `,
        [userId],
      );
    }
    await this.audit.record(
      {
        actorType: 'STAFF',
        actorStaffProfileId: staffProfileId,
        action: change.action === 'suspend' ? 'USER_SUSPENDED' : 'USER_UNSUSPENDED',
        resourceType: 'user',
        resourceId: userId,
        requestId,
        beforeData: { status: previousStatus },
        afterData: { status: change.action === 'suspend' ? 'SUSPENDED' : 'ACTIVE' },
        metadata: reason ? { reason } : {},
      },
      client,
    );
  }

  private async lockUser(
    client: PoolClient,
    userId: string,
  ): Promise<{ status: string }> {
    const result = await client.query<{ status: string; deleted_at: Date | null }>(
      `SELECT status, deleted_at FROM app_database.users WHERE id = $1 FOR UPDATE`,
      [userId],
    );
    const row = result.rows[0];
    if (!row || row.deleted_at) {
      throw this.notFound();
    }
    if (row.status !== 'ACTIVE' && row.status !== 'SUSPENDED') {
      throw new ApiException(
        ErrorCodes.Conflict,
        'Only active or suspended accounts can be changed here.',
        HttpStatus.CONFLICT,
      );
    }
    return { status: row.status };
  }

  private toSummary(row: SummaryRow): UserSummaryDto {
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      status: row.status,
      emailVerified: row.email_verified,
      lastSeenAt: row.last_seen_at ? row.last_seen_at.toISOString() : null,
      createdAt: row.created_at.toISOString(),
    };
  }

  private toDetail(row: DetailRow): UserDetailDto {
    return {
      ...this.toSummary(row),
      statusReason: row.status_reason,
      suspendedUntil: row.suspended_until
        ? row.suspended_until.toISOString()
        : null,
      adminNote: row.admin_note,
      onboardingCompletedAt: row.onboarding_completed_at
        ? row.onboarding_completed_at.toISOString()
        : null,
      preferencesConfiguredAt: row.preferences_configured_at
        ? row.preferences_configured_at.toISOString()
        : null,
      isStaff: row.is_staff,
      revision: row.revision,
      updatedAt: row.updated_at.toISOString(),
      identities: Array.isArray(row.identities)
        ? (row.identities as UserDetailDto['identities'])
        : [],
    };
  }

  private notFound(): ApiException {
    return new ApiException(
      ErrorCodes.NotFound,
      'User not found.',
      HttpStatus.NOT_FOUND,
    );
  }
}
