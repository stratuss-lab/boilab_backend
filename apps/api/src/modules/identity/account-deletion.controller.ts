import { Body, Controller, Get, Headers, HttpCode, Post } from '@nestjs/common';
import { ApiConflictResponse, ApiCreatedResponse, ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '@app/auth/auth-user';
import { NoStore } from '@app/cache/cache-policy.decorator';
import { CurrentUser } from '@app/common/decorators/current-user.decorator';
import { Idempotent } from '@app/common/decorators/idempotent.decorator';
import {
  AccountDeletionDto,
  AccountDeletionStatusDto,
  RequestAccountDeletionDto,
} from './dto/identity-actions.dto';
import { IdentityService } from './identity.service';

@ApiTags('Identity')
@NoStore()
@Controller('me/account-deletion')
export class AccountDeletionController {
  constructor(private readonly identityService: IdentityService) {}

  @Idempotent()
  @Post()
  @HttpCode(201)
  @ApiOperation({ summary: 'Request account deletion (idempotent; grace period)' })
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: '8–128 characters. Reuse for retries within 24 hours.' })
  @ApiConflictResponse({ description: 'Key already used for a different request or result unavailable.' })
  @ApiCreatedResponse({ type: AccountDeletionDto })
  request(
    @CurrentUser() auth: AuthUser,
    @Headers('idempotency-key') key: string,
    @Body() dto: RequestAccountDeletionDto,
  ): Promise<AccountDeletionDto> {
    return this.identityService.requestAccountDeletion(auth, dto, key);
  }

  @Get()
  @ApiOperation({ summary: 'Get the current account-deletion request status' })
  @ApiOkResponse({ type: AccountDeletionStatusDto })
  status(@CurrentUser() auth: AuthUser): Promise<AccountDeletionStatusDto> {
    return this.identityService.getAccountDeletion(auth);
  }
}
