import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { AuthUser } from '@app/auth/auth-user';
import { NoStore } from '@app/cache/cache-policy.decorator';
import { CurrentUser } from '@app/common/decorators/current-user.decorator';
import { Idempotent } from '@app/common/decorators/idempotent.decorator';
import { MinimumRole } from '@app/common/decorators/roles.decorator';
import { AdminUsersService } from './admin-users.service';
import { ListUsersQueryDto } from './dto/list-users-query.dto';
import { SuspendUserDto } from './dto/suspend-user.dto';
import { UserDetailDto, UserListResponseDto } from './dto/user-response.dto';

type RequestWithId = { requestId?: string };

@ApiTags('Admin Users')
@MinimumRole('ADMIN')
@NoStore()
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly service: AdminUsersService) {}

  @Get()
  @ApiOperation({ summary: 'List users with filters' })
  @ApiOkResponse({ type: UserListResponseDto })
  list(@Query() query: ListUsersQueryDto) {
    return this.service.listUsers(query);
  }

  @Get(':userId')
  @ApiOperation({ summary: 'Get user detail with auth identities' })
  @ApiOkResponse({ type: UserDetailDto })
  get(@Param('userId', ParseUUIDPipe) userId: string) {
    return this.service.getUser(userId);
  }

  @Idempotent()
  @ApiHeader({
    name: 'Idempotency-Key', required: true,
    description: '8-128 characters. Reuse for retries within 24 hours.',
  })
  @ApiConflictResponse({ description: 'Key conflict or prohibited account status change' })
  @HttpCode(200)
  @Post(':userId/suspend')
  @ApiOperation({ summary: 'Suspend a user account' })
  @ApiOkResponse({ type: UserDetailDto })
  suspend(
    @CurrentUser() auth: AuthUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Headers('idempotency-key') key: string,
    @Body() dto: SuspendUserDto,
    @Req() request: RequestWithId,
  ) {
    return this.service.suspend(auth, userId, dto, key, request.requestId);
  }

  @Idempotent()
  @ApiHeader({
    name: 'Idempotency-Key', required: true,
    description: '8-128 characters. Reuse for retries within 24 hours.',
  })
  @ApiConflictResponse({ description: 'Key conflict or prohibited account status change' })
  @HttpCode(200)
  @Post(':userId/unsuspend')
  @ApiOperation({ summary: 'Reactivate a suspended user account' })
  @ApiOkResponse({ type: UserDetailDto })
  unsuspend(
    @CurrentUser() auth: AuthUser,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Headers('idempotency-key') key: string,
    @Body() body: unknown,
    @Req() request: RequestWithId,
  ) {
    // Support both an absent body and the empty object used by older clients.
    if (body !== undefined && (body === null || typeof body !== 'object' ||
        Array.isArray(body) || Object.keys(body).length > 0)) {
      throw new UnprocessableEntityException('Unsuspend takes no request fields.');
    }
    return this.service.unsuspend(auth, userId, key, request.requestId);
  }
}
