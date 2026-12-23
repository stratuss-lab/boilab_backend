import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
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
  @ApiCreatedResponse({ type: FeedbackDto })
  create(
    @CurrentUser() auth: AuthUser,
    @Body() dto: CreateFeedbackDto,
  ): Promise<FeedbackDto> {
    return this.service.create(auth, dto);
  }
}
