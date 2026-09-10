import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AUTH_MODE_KEY, type AuthMode } from '@app/common/decorators/public.decorator';
import { CognitoTokenVerifierService } from './cognito-token-verifier.service';

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly verifier: CognitoTokenVerifierService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const mode = this.reflector.getAllAndOverride<AuthMode>(AUTH_MODE_KEY, [
      context.getHandler(), context.getClass(),
    ]) ?? 'required';

    if (mode === 'public') return true;

    const req = context
      .switchToHttp()
      .getRequest<{
        headers: Record<string, string | undefined>;
        auth?: unknown;
        accessToken?: string;
      }>();

    const header = req.headers.authorization;

    if (!header) {
      if (mode === 'optional') return true;
      throw new UnauthorizedException('Authentication required.');
    }
    if (!header.startsWith('Bearer ')) throw new UnauthorizedException('Invalid authorization header.');

    const accessToken = header.slice(7);

    req.auth =
      await this.verifier.verify(accessToken);

    req.accessToken = accessToken;

    return true;
  }
}
