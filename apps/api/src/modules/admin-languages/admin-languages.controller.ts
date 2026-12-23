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
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import type { AuthUser } from '@app/auth/auth-user';
import { NoStore } from '@app/cache/cache-policy.decorator';
import { CurrentUser } from '@app/common/decorators/current-user.decorator';
import { Idempotent } from '@app/common/decorators/idempotent.decorator';
import { RequireIfMatch } from '@app/common/decorators/if-match.decorator';
import { MinimumRole } from '@app/common/decorators/roles.decorator';
import { AdminLanguagesService } from './admin-languages.service';
import { ListLanguagesQueryDto } from './dto/list-languages-query.dto';
import { CreateLanguageDto } from './dto/create-language.dto';
import { UpdateLanguageDto } from './dto/update-language.dto';
import {
  LanguageItemDto,
  LanguageListResponseDto,
} from './dto/language-admin-response.dto';

type RequestWithId = { requestId?: string };

@ApiTags('Admin Languages')
@MinimumRole('REVIEWER')
@NoStore()
@Controller('admin/languages')
export class AdminLanguagesController {
  constructor(private readonly service: AdminLanguagesService) {}

  @Get()
  @ApiOperation({ summary: 'List languages with filters' })
  @ApiOkResponse({ type: LanguageListResponseDto })
  list(@Query() query: ListLanguagesQueryDto) {
    return this.service.list(query);
  }

  @MinimumRole('EDITOR')
  @Idempotent()
  @ApiHeader({
    name: 'Idempotency-Key', required: true,
    description: '8-128 characters. Reuse for retries within 24 hours.',
  })
  @ApiConflictResponse({ description: 'Key conflict or duplicate resource' })
  @Post()
  @ApiOperation({ summary: 'Create a language' })
  @ApiCreatedResponse({ type: LanguageItemDto })
  create(
    @CurrentUser() auth: AuthUser,
    @Body() dto: CreateLanguageDto,
    @Headers('idempotency-key') key: string,
    @Req() request: RequestWithId,
  ) {
    return this.service.create(auth, dto, key, request.requestId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a language' })
  @ApiOkResponse({ type: LanguageItemDto })
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LanguageItemDto> {
    const item = await this.service.get(id);
    res.setHeader('ETag', `"${item.revision}"`);
    return item;
  }

  @MinimumRole('EDITOR')
  @RequireIfMatch()
  @Patch(':id')
  @ApiOperation({ summary: 'Update a language (If-Match)' })
  @ApiOkResponse({ type: LanguageItemDto })
  async update(
    @CurrentUser() auth: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() dto: UpdateLanguageDto,
    @Req() request: RequestWithId,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LanguageItemDto> {
    const item = await this.service.update(
      auth,
      id,
      dto,
      ifMatch,
      request.requestId,
    );
    res.setHeader('ETag', `"${item.revision}"`);
    return item;
  }
}
