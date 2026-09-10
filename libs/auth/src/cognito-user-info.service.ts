import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface CognitoUserInfo {
  sub: string;
  email: string | null;
  emailVerified: boolean | null;
}

@Injectable()
export class CognitoUserInfoService {
  private readonly userInfoUrl: string | null;

  constructor(config: ConfigService) {
    const domain =
      config
        .get<string>('COGNITO_USER_POOL_DOMAIN')
        ?.trim()
        .replace(/\/+$/, '') ?? '';

    this.userInfoUrl = domain
      ? `${domain}/oauth2/userInfo`
      : null;
  }

  async getUserInfo(
    accessToken: string,
  ): Promise<CognitoUserInfo> {
    if (!this.userInfoUrl) {
      throw new Error(
        'Cognito user info endpoint is not configured.',
      );
    }

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      5_000,
    );

    try {
      const response = await fetch(
        this.userInfoUrl,
        {
          method: 'GET',
          headers: {
            Authorization:
              `Bearer ${accessToken}`,
            Accept: 'application/json',
          },
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        throw new Error(
          `Cognito user info request failed with status ${response.status}.`,
        );
      }

      const payload =
        (await response.json()) as unknown;

      if (!this.isRecord(payload)) {
        throw new Error(
          'Cognito user info response is invalid.',
        );
      }

      const sub = this.stringClaim(
        payload['sub'],
      );

      if (!sub) {
        throw new Error(
          'Cognito user info response has no subject.',
        );
      }

      return {
        sub,
        email: this.emailClaim(
          payload['email'],
        ),
        emailVerified:
          this.booleanClaim(
            payload['email_verified'],
          ),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  private isRecord(
    value: unknown,
  ): value is Record<string, unknown> {
    return (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value)
    );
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
    if (typeof value === 'boolean') {
      return value;
    }

    if (typeof value !== 'string') {
      return null;
    }

    const normalized =
      value.trim().toLowerCase();

    if (normalized === 'true') {
      return true;
    }

    if (normalized === 'false') {
      return false;
    }

    return null;
  }
}
