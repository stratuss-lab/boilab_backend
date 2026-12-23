import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
  Query,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '@app/auth/auth-user';
import { NoStore } from '@app/cache/cache-policy.decorator';
import { CurrentUser } from '@app/common/decorators/current-user.decorator';
import { RateLimit } from '@app/rate-limit/rate-limit.decorator';
import {
  ListProgressQueryDto,
  ReadingProgressDto,
  ReadingProgressListResponseDto,
  UpsertProgressDto,
} from './dto/reading-progress.dto';
import { ReadingProgressService } from './reading-progress.service';

@ApiTags('Library')
@NoStore()
@Controller('me/reading-progress')
export class ReadingProgressController {
  constructor(private readonly service: ReadingProgressService) {}

  @Get()
  @ApiOperation({ summary: 'List reading progress (continue reading)' })
  @ApiOkResponse({ type: ReadingProgressListResponseDto })
  list(
    @CurrentUser() auth: AuthUser,
    @Query() query: ListProgressQueryDto,
  ): Promise<ReadingProgressListResponseDto> {
    return this.service.list(auth, query);
  }

  @Get(':bookId')
  @ApiOperation({ summary: 'Get reading progress for a book' })
  @ApiOkResponse({ type: ReadingProgressDto })
  get(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
  ): Promise<ReadingProgressDto> {
    return this.service.get(auth, bookId);
  }

  @RateLimit({ limit: 30, windowSeconds: 60, scope: 'user' })
  @Put(':bookId')
  @ApiOperation({ summary: 'Save reading progress for a book' })
  @ApiOkResponse({ type: ReadingProgressDto })
  upsert(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @Body() dto: UpsertProgressDto,
  ): Promise<ReadingProgressDto> {
    return this.service.upsert(auth, bookId, dto);
  }
}
