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
import { PeopleAdminService } from './people-admin.service';
import { CreatePersonDto } from './dto/create-person.dto';
import { UpdatePersonDto } from './dto/update-person.dto';
import { ListPeopleQueryDto } from './dto/list-people-query.dto';
import {
  PersonItemDto,
  PersonListResponseDto,
} from './dto/person-response.dto';
import type { PersonKind } from './person-kind';

type RequestWithId = { requestId?: string };

/**
 * Shared CRUD surface for the author/translator person tables. Concrete
 * controllers bind a route prefix and the person kind; all route and guard
 * decorators are inherited from here.
 */
@MinimumRole('REVIEWER')
@NoStore()
export abstract class PeopleAdminBaseController {
  protected abstract readonly kind: PersonKind;

  constructor(protected readonly service: PeopleAdminService) {}

  private requireEmptyBody(body: unknown): void {
    if (body === undefined) return;
    if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) {
      throw new UnprocessableEntityException('Archive and restore take no request fields.');
    }
  }

  @Get()
  @ApiOperation({ summary: 'List people with filters' })
  @ApiOkResponse({ type: PersonListResponseDto })
  list(@Query() query: ListPeopleQueryDto) {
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
  @ApiOperation({ summary: 'Create a person' })
  @ApiCreatedResponse({ type: PersonItemDto })
  create(
    @CurrentUser() auth: AuthUser,
    @Body() dto: CreatePersonDto,
    @Headers('idempotency-key') key: string,
    @Req() request: RequestWithId,
  ) {
    return this.service.create(this.kind, auth, dto, key, request.requestId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get a person' })
  @ApiOkResponse({ type: PersonItemDto })
  async get(
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PersonItemDto> {
    const item = await this.service.get(this.kind, id);
    res.setHeader('ETag', `"${item.revision}"`);
    return item;
  }

  @MinimumRole('EDITOR')
  @RequireIfMatch()
  @Patch(':id')
  @ApiOperation({
    summary: 'Update a person (optimistic concurrency via If-Match)',
  })
  @ApiOkResponse({ type: PersonItemDto })
  async update(
    @CurrentUser() auth: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() dto: UpdatePersonDto,
    @Req() request: RequestWithId,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PersonItemDto> {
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
  @ApiOperation({ summary: 'Archive a person' })
  @ApiOkResponse({ type: PersonItemDto })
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
  @ApiOperation({ summary: 'Restore an archived person' })
  @ApiOkResponse({ type: PersonItemDto })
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

@ApiTags('Admin Authors')
@Controller('admin/authors')
export class AdminAuthorsController extends PeopleAdminBaseController {
  protected readonly kind = 'AUTHOR' as const;
}

@ApiTags('Admin Translators')
@Controller('admin/translators')
export class AdminTranslatorsController extends PeopleAdminBaseController {
  protected readonly kind = 'TRANSLATOR' as const;
}
