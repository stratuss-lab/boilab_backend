import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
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
import { AdminHomeService } from './admin-home.service';
import { ListHomeSectionsQueryDto } from './dto/list-home-sections-query.dto';
import { CreateHomeSectionDto } from './dto/create-home-section.dto';
import {
  SetHomeSectionBooksDto,
  UpdateHomeSectionDto,
} from './dto/update-home-section.dto';
import {
  HomeSectionDetailDto,
  HomeSectionListResponseDto,
} from './dto/home-section-response.dto';

type RequestWithId = { requestId?: string };

@ApiTags('Admin Home Sections')
@MinimumRole('REVIEWER')
@NoStore()
@Controller('admin/home-sections')
export class AdminHomeController {
  constructor(private readonly service: AdminHomeService) {}

  @Get()
  @ApiOperation({ summary: 'List home sections with filters' })
  @ApiOkResponse({ type: HomeSectionListResponseDto })
  list(@Query() query: ListHomeSectionsQueryDto) {
    return this.service.list(query);
  }

  @MinimumRole('EDITOR')
  @Idempotent()
  @Post()
  @ApiOperation({ summary: 'Create a home section' })
  @ApiHeader({
    name: 'Idempotency-Key', required: true,
    description: '8-128 characters. Reuse for retries within 24 hours.',
  })
  @ApiConflictResponse({ description: 'Key conflict or duplicate section key' })
  @ApiCreatedResponse({ type: HomeSectionDetailDto })
  create(
    @CurrentUser() auth: AuthUser,
    @Headers('idempotency-key') key: string,
    @Body() dto: CreateHomeSectionDto,
    @Req() request: RequestWithId,
  ) {
    return this.service.create(auth, dto, key, request.requestId);
  }

  @Get(':sectionId')
  @ApiOperation({ summary: 'Get a home section with its books' })
  @ApiOkResponse({ type: HomeSectionDetailDto })
  async get(
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<HomeSectionDetailDto> {
    const detail = await this.service.get(sectionId);
    res.setHeader('ETag', `"${detail.revision}"`);
    return detail;
  }

  @MinimumRole('EDITOR')
  @RequireIfMatch()
  @Patch(':sectionId')
  @ApiOperation({ summary: 'Update a home section (If-Match)' })
  @ApiOkResponse({ type: HomeSectionDetailDto })
  async update(
    @CurrentUser() auth: AuthUser,
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() dto: UpdateHomeSectionDto,
    @Req() request: RequestWithId,
    @Res({ passthrough: true }) res: Response,
  ): Promise<HomeSectionDetailDto> {
    const detail = await this.service.update(
      auth,
      sectionId,
      dto,
      ifMatch,
      request.requestId,
    );
    res.setHeader('ETag', `"${detail.revision}"`);
    return detail;
  }

  @MinimumRole('EDITOR')
  @Put(':sectionId/books')
  @ApiOperation({ summary: 'Replace the ordered book list of a section' })
  @ApiOkResponse({ type: HomeSectionDetailDto })
  setBooks(
    @CurrentUser() auth: AuthUser,
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Body() dto: SetHomeSectionBooksDto,
    @Req() request: RequestWithId,
  ) {
    return this.service.setBooks(auth, sectionId, dto, request.requestId);
  }
}
