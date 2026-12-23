import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UnprocessableEntityException,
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
import { AdminTaxonomyService } from './admin-taxonomy.service';
import { CreateTaxonomyDto } from './dto/create-taxonomy.dto';
import { UpdateTaxonomyDto } from './dto/update-taxonomy.dto';
import { ListTaxonomyQueryDto } from './dto/list-taxonomy-query.dto';
import {
  TaxonomyItemDto,
  TaxonomyListResponseDto,
} from './dto/taxonomy-response.dto';
import type { TaxonomyKind } from './taxonomy-kind';

type RequestWithId = { requestId?: string };

/**
 * Shared CRUD surface for the genre/theme/mood vocab tables. Concrete
 * controllers bind a route prefix and the taxonomy kind; all route and
 * guard decorators are inherited from here.
 */
@MinimumRole('REVIEWER')
@NoStore()
export abstract class AdminTaxonomyBaseController {
  protected abstract readonly kind: TaxonomyKind;

  constructor(protected readonly service: AdminTaxonomyService) {}

  private requireEmptyBody(body: unknown): void {
    if (body === undefined) return;
    if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
      throw new UnprocessableEntityException('Archive and restore take no request fields.');
    }
  }

  @Get()
  @ApiOperation({ summary: 'List taxonomy terms with filters' })
  @ApiOkResponse({ type: TaxonomyListResponseDto })
  list(@Query() query: ListTaxonomyQueryDto) {
    return this.service.list(this.kind, query);
  }

  @MinimumRole('EDITOR')
  @Idempotent()
  @ApiHeader({
    name: 'Idempotency-Key', required: true,
    description: '8-128 characters. Reuse for retries within 24 hours.',
  })
  @ApiConflictResponse({ description: 'Key conflict or duplicate resource' })
  @Post()
  @ApiOperation({ summary: 'Create a taxonomy term' })
  @ApiCreatedResponse({ type: TaxonomyItemDto })
  create(
    @CurrentUser() auth: AuthUser,
    @Body() dto: CreateTaxonomyDto,
    @Headers('idempotency-key') key: string,
    @Req() request: RequestWithId,
  ) {
    return this.service.create(this.kind, auth, dto, key, request.requestId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a taxonomy term' })
  @ApiOkResponse({ type: TaxonomyItemDto })
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TaxonomyItemDto> {
    const item = await this.service.get(this.kind, id);
    res.setHeader('ETag', `"${item.revision}"`);
    return item;
  }

  @MinimumRole('EDITOR')
  @RequireIfMatch()
  @Patch(':id')
  @ApiOperation({
    summary: 'Update a taxonomy term (optimistic concurrency via If-Match)',
  })
  @ApiOkResponse({ type: TaxonomyItemDto })
  async update(
    @CurrentUser() auth: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() dto: UpdateTaxonomyDto,
    @Req() request: RequestWithId,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TaxonomyItemDto> {
    const item = await this.service.update(
      this.kind,
      auth,
      id,
      dto,
      ifMatch,
      request.requestId,
    );
    res.setHeader('ETag', `"${item.revision}"`);
    return item;
  }

  @MinimumRole('EDITOR')
  @Idempotent()
  @ApiHeader({
    name: 'Idempotency-Key', required: true,
    description: '8-128 characters. Reuse for retries within 24 hours.',
  })
  @ApiConflictResponse({ description: 'Key conflict or duplicate resource' })
  @HttpCode(200)
  @Post(':id/archive')
  @ApiOperation({ summary: 'Archive a taxonomy term' })
  @ApiOkResponse({ type: TaxonomyItemDto })
  archive(
    @CurrentUser() auth: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: string,
    @Req() request: RequestWithId,
  ) {
    this.requireEmptyBody(body);
    return this.service.archive(this.kind, auth, id, key, request.requestId);
  }

  @MinimumRole('EDITOR')
  @Idempotent()
  @ApiHeader({
    name: 'Idempotency-Key', required: true,
    description: '8-128 characters. Reuse for retries within 24 hours.',
  })
  @ApiConflictResponse({ description: 'Key conflict or duplicate resource' })
  @HttpCode(200)
  @Post(':id/restore')
  @ApiOperation({ summary: 'Restore an archived taxonomy term' })
  @ApiOkResponse({ type: TaxonomyItemDto })
  restore(
    @CurrentUser() auth: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
    @Headers('idempotency-key') key: string,
    @Req() request: RequestWithId,
  ) {
    this.requireEmptyBody(body);
    return this.service.restore(this.kind, auth, id, key, request.requestId);
  }
}

@ApiTags('Admin Genres')
@Controller('admin/genres')
export class AdminGenresController extends AdminTaxonomyBaseController {
  protected readonly kind = 'GENRE' as const;
}

@ApiTags('Admin Themes')
@Controller('admin/themes')
export class AdminThemesController extends AdminTaxonomyBaseController {
  protected readonly kind = 'THEME' as const;
}

@ApiTags('Admin Moods')
@Controller('admin/moods')
export class AdminMoodsController extends AdminTaxonomyBaseController {
  protected readonly kind = 'MOOD' as const;
}
