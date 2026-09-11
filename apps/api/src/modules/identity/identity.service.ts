import {
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import type {
  PoolClient,
  QueryResultRow,
} from 'pg';
import { ErrorCodes } from '@app/api-contract/error-codes';
import type { AuthUser } from '@app/auth/auth-user';
import { CognitoUserInfoService } from '@app/auth/cognito-user-info.service';
import { ApiException } from '@app/common/exceptions/api.exception';
import { DatabaseService } from '@app/database/database.service';
import {
  type MeResponseDto,
  type MeUserStatus,
} from './dto/me-response.dto';

interface UserProfileRow extends QueryResultRow {
  id: string;
  display_name: string | null;
  email: string | null;
  avatar_url: string | null;
  status: MeUserStatus;
  onboarding_completed_at: Date | null;
  preferences_configured_at: Date | null;
}

interface IdentityClaims {
  issuer: string;
  email: string | null;
  emailVerified: boolean | null;
}

@Injectable()
export class IdentityService {
  constructor(
    private readonly database: DatabaseService,
    private readonly cognitoUserInfo: CognitoUserInfoService,
  ) {}

  async getMe(
    auth: AuthUser,
    accessToken: string,
  ): Promise<MeResponseDto> {
    try {
      const claims =
        await this.resolveIdentityClaims(
          auth,
          accessToken,
        );

      const user =
        await this.database.withTransaction(
          (client) =>
            this.resolveOrCreateUser(
              client,
              auth.sub,
              claims,
            ),
        );

      if (user.status !== 'ACTIVE') {
        throw new ApiException(
          ErrorCodes.AccountDisabled,
          'Account is not active.',
          HttpStatus.FORBIDDEN,
        );
      }

      return this.toResponse(user);
    } catch (error) {
      if (error instanceof ApiException) {
        throw error;
      }

      throw new ApiException(
        ErrorCodes.ProfileSyncFailed,
        'Unable to synchronize user profile.',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  private async resolveOrCreateUser(
    client: PoolClient,
    subject: string,
    claims: IdentityClaims,
  ): Promise<UserProfileRow> {
    const normalizedSubject =
      subject.trim();

    if (!normalizedSubject) {
      throw new ApiException(
        ErrorCodes.ProfileSyncFailed,
        'Unable to synchronize user profile.',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    await client.query(
      `
        SELECT pg_advisory_xact_lock(
          hashtextextended($1, 0)
        )
      `,
      [
        JSON.stringify([
          claims.issuer,
          normalizedSubject,
        ]),
      ],
    );

    const existing =
      await client.query<UserProfileRow>(
        `
          SELECT
            u.id,
            u.display_name,
            u.email,
            u.avatar_url,
            u.status,
            u.onboarding_completed_at,
            u.preferences_configured_at
          FROM app_database.user_auth_identities AS i
          INNER JOIN app_database.users AS u
            ON u.id = i.user_id
          WHERE i.issuer = $1
            AND i.subject = $2
          FOR UPDATE OF i, u
        `,
        [
          claims.issuer,
          normalizedSubject,
        ],
      );

    const existingUser =
      existing.rows[0];

    if (existingUser) {
      if (existingUser.status !== 'ACTIVE') {
        return existingUser;
      }

      return this.syncExistingUser(
        client,
        existingUser,
        normalizedSubject,
        claims,
      );
    }

    return this.createUser(
      client,
      normalizedSubject,
      claims,
    );
  }

  private async syncExistingUser(
    client: PoolClient,
    user: UserProfileRow,
    subject: string,
    claims: IdentityClaims,
  ): Promise<UserProfileRow> {
    await client.query(
      `
        UPDATE app_database.user_auth_identities
        SET
          email_snapshot = CASE
            WHEN $3::text IS NULL
              THEN email_snapshot
            ELSE $3
          END,
          email_verified = CASE
            WHEN $3::text IS NULL
              THEN email_verified
            ELSE $4::boolean
          END,
          last_synced_at = now(),
          updated_at = now()
        WHERE issuer = $1
          AND subject = $2
      `,
      [
        claims.issuer,
        subject,
        claims.email,
        claims.emailVerified,
      ],
    );

    if (
      !claims.email ||
      claims.emailVerified !== true
    ) {
      return user;
    }

    const normalizedEmail =
      this.normalizeEmail(
        claims.email,
      );

    const updated =
      await client.query<UserProfileRow>(
        `
          UPDATE app_database.users
          SET
            email = $2,
            normalized_email = $3,
            email_verified = true,
            updated_at = now()
          WHERE id = $1
          RETURNING
            id,
            display_name,
            email,
            avatar_url,
            status,
            onboarding_completed_at,
            preferences_configured_at
        `,
        [
          user.id,
          claims.email,
          normalizedEmail,
        ],
      );

    return updated.rows[0] ?? user;
  }

  private async createUser(
    client: PoolClient,
    subject: string,
    claims: IdentityClaims,
  ): Promise<UserProfileRow> {
    const normalizedEmail =
      claims.email &&
      claims.emailVerified === true
        ? this.normalizeEmail(claims.email)
        : null;

    const created =
      await client.query<UserProfileRow>(
        `
          INSERT INTO app_database.users (
            email,
            normalized_email,
            email_verified
          )
          VALUES ($1, $2, $3)
          RETURNING
            id,
            display_name,
            email,
            avatar_url,
            status,
            onboarding_completed_at,
            preferences_configured_at
        `,
        [
          claims.email,
          normalizedEmail,
          claims.emailVerified === true,
        ],
      );

    const user = created.rows[0];

    if (!user) {
      throw new Error(
        'User insert returned no row.',
      );
    }

    await client.query(
      `
        INSERT INTO app_database.user_auth_identities (
          user_id,
          provider,
          issuer,
          subject,
          email_snapshot,
          email_verified
        )
        VALUES (
          $1,
          'COGNITO',
          $2,
          $3,
          $4,
          $5
        )
      `,
      [
        user.id,
        claims.issuer,
        subject,
        claims.email,
        claims.emailVerified,
      ],
    );

    return user;
  }

  private async resolveIdentityClaims(
    auth: AuthUser,
    accessToken: string,
  ): Promise<IdentityClaims> {
    const tokenClaims =
      this.extractIdentityClaims(auth);

    const userInfo =
      await this.cognitoUserInfo.getUserInfo(
        accessToken,
      );

    if (userInfo.sub !== auth.sub) {
      throw new ApiException(
        ErrorCodes.ProfileSyncFailed,
        'Unable to synchronize user profile.',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    if (!userInfo.email) {
      return tokenClaims;
    }

    if (
      tokenClaims.email &&
      tokenClaims.emailVerified === true &&
      userInfo.emailVerified !== true
    ) {
      return tokenClaims;
    }

    return {
      ...tokenClaims,
      email: userInfo.email,
      emailVerified:
        userInfo.emailVerified,
    };
  }

  private extractIdentityClaims(
    auth: AuthUser,
  ): IdentityClaims {
    const issuer =
      this.stringClaim(
        auth.claims['iss'],
      );

    if (!issuer) {
      throw new ApiException(
        ErrorCodes.ProfileSyncFailed,
        'Unable to synchronize user profile.',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    return {
      issuer,
      email: this.emailClaim(
        auth.claims['email'],
      ),
      emailVerified:
        this.booleanClaim(
          auth.claims['email_verified'],
        ),
    };
  }

  private stringClaim(
    value: unknown,
  ): string | null {
    if (typeof value !== 'string') {
      return null;
    }

    const trimmed = value.trim();

    return trimmed || null;
  }

  private emailClaim(
    value: unknown,
  ): string | null {
    const email =
      this.stringClaim(value);

    if (!email || email.length > 320) {
      return null;
    }

    return email;
  }

  private booleanClaim(
    value: unknown,
  ): boolean | null {
    return typeof value === 'boolean'
      ? value
      : null;
  }

  private normalizeEmail(
    email: string,
  ): string {
    return email.trim().toLowerCase();
  }

  private toResponse(
    user: UserProfileRow,
  ): MeResponseDto {
    return {
      id: user.id,
      displayName: user.display_name,
      email: user.email,
      avatarUrl: user.avatar_url,
      status: user.status,
      isNewUser:
        user.onboarding_completed_at === null,
      preferencesConfigured:
        user.preferences_configured_at !== null,
    };
  }
}
