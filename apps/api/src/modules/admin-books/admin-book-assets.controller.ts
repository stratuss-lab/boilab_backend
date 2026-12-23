import {
  Body,
  Controller,
  Headers,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { AuthUser } from '@app/auth/auth-user';
import { NoStore } from '@app/cache/cache-policy.decorator';
import { CurrentUser } from '@app/common/decorators/current-user.decorator';
import { Idempotent } from '@app/common/decorators/idempotent.decorator';
import { MinimumRole } from '@app/common/decorators/roles.decorator';
import { AdminBookAssetsService } from './admin-book-assets.service';
import { AttachAssetDto } from './dto/attach-asset.dto';
import { AttachAssetResponseDto } from './dto/version-response.dto';

type RequestWithId = { requestId?: string };

@ApiTags('Admin Books')
@MinimumRole('EDITOR')
@NoStore()
@Controller('admin/books/:bookId/assets')
export class AdminBookAssetsController {
  constructor(private readonly service: AdminBookAssetsService) {}

  @Idempotent()
  @Post()
  @ApiOperation({ summary: 'Attach a CLEAN upload as a book asset' })
  @ApiHeader({
    name: 'Idempotency-Key', required: true,
    description: '8-128 characters. Reuse for retries within 24 hours.',
  })
  @ApiConflictResponse({ description: 'Idempotency key conflict or business conflict' })
  @ApiCreatedResponse({ type: AttachAssetResponseDto })
  attach(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @Headers('idempotency-key') key: string,
    @Body() dto: AttachAssetDto,
    @Req() request: RequestWithId,
  ) {
    return this.service.attachAsset(auth, bookId, dto, key, request.requestId);
  }
}
