import {
  Controller,
  Get,
  Req,
} from '@nestjs/common';
import {
  ApiForbiddenResponse,
  ApiInternalServerErrorResponse,
  ApiOkResponse,
  ApiOperation,
  ApiUnauthorizedResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import type { AuthUser } from '@app/auth/auth-user';
import { NoStore } from '@app/cache/cache-policy.decorator';
import { MeEnvelopeResponseDto } from './dto/me-response.dto';
import { IdentityService } from './identity.service';

type AuthenticatedRequest =
  Request & {
    auth: AuthUser;
    accessToken: string;
  };

@ApiTags('Identity')
@Controller('me')
export class IdentityController {
  constructor(
    private readonly identityService: IdentityService,
  ) {}

  @NoStore()
  @Get()
  @ApiOperation({
    summary: 'Get or synchronize the current user profile',
    description:
      'Resolves the verified Cognito identity to the internal Boilab user and creates the internal profile on first login.',
  })
  @ApiOkResponse({
    description:
      'Current user profile resolved successfully.',
    type: MeEnvelopeResponseDto,
  })
  @ApiUnauthorizedResponse({
    description:
      'Authentication token is missing, invalid, or expired.',
  })
  @ApiForbiddenResponse({
    description:
      'The authenticated Boilab account is not active.',
  })
  @ApiInternalServerErrorResponse({
    description:
      'The internal user profile could not be synchronized.',
  })
  getMe(
    @Req() request: AuthenticatedRequest,
  ) {
    return this.identityService.getMe(
      request.auth,
      request.accessToken,
    );
  }
}