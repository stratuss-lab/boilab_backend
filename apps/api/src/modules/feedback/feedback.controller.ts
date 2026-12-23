import { Body, Controller, Get, Headers, Post } from '@nestjs/common';
import { ApiConflictResponse, ApiCreatedResponse, ApiHeader, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '@app/auth/auth-user';
import { CachePublic, NoStore } from '@app/cache/cache-policy.decorator';
import { CurrentUser } from '@app/common/decorators/current-user.decorator';
import { Idempotent } from '@app/common/decorators/idempotent.decorator';
import { Public } from '@app/common/decorators/public.decorator';
import { RateLimit } from '@app/rate-limit/rate-limit.decorator';
import {
  CreateFeedbackDto,
  FeedbackCategoriesResponseDto,
  FeedbackDto,
} from './dto/feedback.dto';
import { FeedbackService } from './feedback.service';

@ApiTags('Feedback')
@Controller('feedback')
export class FeedbackController {
  constructor(private readonly service: FeedbackService) {}

  @Public()
  @CachePublic(300)
  @Get('categories')
  @ApiOperation({ summary: 'List active feedback/issue categories' })
  @ApiOkResponse({ type: FeedbackCategoriesResponseDto })
  categories(): Promise<FeedbackCategoriesResponseDto> {
    return this.service.listCategories();
  }

  @NoStore()
  @Idempotent()
  @RateLimit({ limit: 10, windowSeconds: 3600, scope: 'user' })
  @Post()
  @ApiOperation({ summary: 'Submit translation/content feedback for a book' })
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: '8-128 characters. Reuse for retries within 24 hours.' })
  @ApiConflictResponse({ description: 'Idempotency key conflict' })
  @ApiCreatedResponse({ type: FeedbackDto })
  create(
    @CurrentUser() auth: AuthUser,
    @Headers('idempotency-key') key: string,
    @Body() dto: CreateFeedbackDto,
  ): Promise<FeedbackDto> {
    return this.service.create(auth, dto, key);
  }
}
