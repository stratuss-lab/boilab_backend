import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiConflictResponse,
  ApiHeader,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import type { AuthUser } from '@app/auth/auth-user';
import { NoStore } from '@app/cache/cache-policy.decorator';
import { CurrentUser } from '@app/common/decorators/current-user.decorator';
import { Idempotent } from '@app/common/decorators/idempotent.decorator';
import { RequireIfMatch } from '@app/common/decorators/if-match.decorator';
import { MinimumRole } from '@app/common/decorators/roles.decorator';
import { AdminBooksService } from './admin-books.service';
import { CreateBookDto } from './dto/create-book.dto';
import { UpdateBookDto } from './dto/update-book.dto';
import { ListBooksQueryDto } from './dto/list-books-query.dto';
import {
  BookDetailDto,
  BookListResponseDto,
  CreateBookResponseDto,
} from './dto/book-response.dto';

type RequestWithId = { requestId?: string };

@ApiTags('Admin Books')
@MinimumRole('REVIEWER')
@NoStore()
@Controller('admin/books')
export class AdminBooksController {
  constructor(private readonly service: AdminBooksService) {}

  @Get()
  @ApiOperation({ summary: 'List books (any status) with filters' })
  @ApiOkResponse({ type: BookListResponseDto })
  list(@Query() query: ListBooksQueryDto) {
    return this.service.listBooks(query);
  }

  @MinimumRole('EDITOR')
  @Idempotent()
  @Post()
  @ApiOperation({ summary: 'Create a DRAFT book' })
  @ApiHeader({ name: 'Idempotency-Key', required: true, description: '8-128 characters. Reuse for retries within 24 hours.' })
  @ApiConflictResponse({ description: 'Idempotency key conflict or business conflict' })
  @ApiCreatedResponse({ type: CreateBookResponseDto })
  create(
    @CurrentUser() auth: AuthUser,
    @Req() request: RequestWithId,
    @Headers('idempotency-key') key: string,
    @Body() dto: CreateBookDto,
  ) {
    return this.service.createBook(auth, dto, key, request.requestId);
  }

  @Get(':bookId')
  @ApiOperation({ summary: 'Get full editable book detail' })
  @ApiOkResponse({ type: BookDetailDto })
  async get(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BookDetailDto> {
    const detail = await this.service.getBook(auth, bookId);
    res.setHeader('ETag', `"${detail.revision}"`);
    return detail;
  }

  @MinimumRole('EDITOR')
  @RequireIfMatch()
  @Patch(':bookId')
  @ApiOperation({
    summary: 'Update book metadata (optimistic concurrency via If-Match)',
  })
  @ApiOkResponse({ type: BookDetailDto })
  async update(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() dto: UpdateBookDto,
    @Req() request: RequestWithId,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BookDetailDto> {
    const detail = await this.service.updateBook(
      auth,
      bookId,
      dto,
      ifMatch,
      request.requestId,
    );
    res.setHeader('ETag', `"${detail.revision}"`);
    return detail;
  }
}
