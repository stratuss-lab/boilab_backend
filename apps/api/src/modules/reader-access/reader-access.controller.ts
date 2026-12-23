import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '@app/auth/auth-user';
import { NoStore } from '@app/cache/cache-policy.decorator';
import { CurrentUser } from '@app/common/decorators/current-user.decorator';
import { RateLimit } from '@app/rate-limit/rate-limit.decorator';
import {
  AccessGrantDto,
  AccessStatusDto,
  RequestAccessDto,
} from './dto/reader-access.dto';
import { ReaderAccessService } from './reader-access.service';

@ApiTags('Reader Access')
@NoStore()
@Controller('books')
export class ReaderAccessController {
  constructor(private readonly service: ReaderAccessService) {}

  @RateLimit({ limit: 30, windowSeconds: 60, scope: 'user' })
  @Post(':bookId/access')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Get a short-lived signed EPUB access URL for a published book',
  })
  @ApiOkResponse({ type: AccessGrantDto })
  grant(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @Body() dto: RequestAccessDto,
  ): Promise<AccessGrantDto> {
    return this.service.grantAccess(auth, bookId, dto);
  }

  @Get(':bookId/access-status')
  @ApiOperation({ summary: 'Cheap preflight: can the current user read this book' })
  @ApiOkResponse({ type: AccessStatusDto })
  status(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
  ): Promise<AccessStatusDto> {
    return this.service.getAccessStatus(auth, bookId);
  }
}
