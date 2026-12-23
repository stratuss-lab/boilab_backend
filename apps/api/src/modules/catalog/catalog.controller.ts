import {
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '@app/auth/auth-user';
import { CachePublic, NoStore } from '@app/cache/cache-policy.decorator';
import { CurrentUser } from '@app/common/decorators/current-user.decorator';
import { OptionalAuth, Public } from '@app/common/decorators/public.decorator';
import { RateLimit } from '@app/rate-limit/rate-limit.decorator';
import { CatalogService } from './catalog.service';
import { ListPublicBooksQueryDto } from './dto/list-books-query.dto';
import {
  BookDetailDto,
  BookListResponseDto,
  BookPreviewDto,
  PreviewAccessDto,
} from './dto/book-response.dto';

@ApiTags('Books & Catalog')
@Controller('books')
export class CatalogController {
  constructor(private readonly service: CatalogService) {}

  @Public()
  @CachePublic(60)
  @RateLimit({ limit: 120, windowSeconds: 60, scope: 'ip' })
  @Get()
  @ApiOperation({ summary: 'List published books with filters' })
  @ApiOkResponse({ type: BookListResponseDto })
  list(@Query() query: ListPublicBooksQueryDto) {
    return this.service.listBooks(query);
  }

  @OptionalAuth()
  @NoStore()
  @RateLimit({ limit: 120, windowSeconds: 60, scope: 'ip' })
  @Get(':bookId')
  @ApiOperation({
    summary: 'Get a published book (enriched when authenticated)',
  })
  @ApiOkResponse({ type: BookDetailDto })
  get(
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @CurrentUser() auth?: AuthUser,
  ) {
    return this.service.getBook(bookId, auth);
  }

  @Public()
  @CachePublic(120)
  @RateLimit({ limit: 120, windowSeconds: 60, scope: 'ip' })
  @Get(':bookId/preview')
  @ApiOperation({ summary: 'Get preview policy and sample availability' })
  @ApiOkResponse({ type: BookPreviewDto })
  preview(@Param('bookId', ParseUUIDPipe) bookId: string) {
    return this.service.getPreview(bookId);
  }

  @Public()
  @NoStore()
  @HttpCode(200)
  @RateLimit({ limit: 20, windowSeconds: 3600, scope: 'ip' })
  @Post(':bookId/preview-access')
  @ApiOperation({ summary: 'Get a short-lived signed preview sample URL' })
  @ApiOkResponse({ type: PreviewAccessDto })
  previewAccess(@Param('bookId', ParseUUIDPipe) bookId: string) {
    return this.service.getPreviewAccess(bookId);
  }
}
