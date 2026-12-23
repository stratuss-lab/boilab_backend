import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { AuthUser } from '@app/auth/auth-user';
import { NoStore } from '@app/cache/cache-policy.decorator';
import { CurrentUser } from '@app/common/decorators/current-user.decorator';
import { Idempotent } from '@app/common/decorators/idempotent.decorator';
import { MinimumRole } from '@app/common/decorators/roles.decorator';
import { AdminBookVersionsService } from './admin-book-versions.service';
import { CreateVersionDto } from './dto/create-version.dto';
import { TriggerValidationDto } from './dto/trigger-validation.dto';
import {
  CreateVersionResponseDto,
  PreviewResponseDto,
  ValidationRunDetailDto,
  ValidationRunResponseDto,
  VersionDetailDto,
  VersionSummaryDto,
} from './dto/version-response.dto';

type RequestWithId = { requestId?: string };

@ApiTags('Admin Books')
@MinimumRole('REVIEWER')
@NoStore()
@Controller('admin/books/:bookId')
export class AdminBookVersionsController {
  constructor(private readonly service: AdminBookVersionsService) {}

  @Get('versions')
  @ApiOperation({ summary: 'List versions of a book' })
  @ApiOkResponse({ type: [VersionSummaryDto] })
  listVersions(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
  ) {
    return this.service.listVersions(auth, bookId);
  }

  @MinimumRole('EDITOR')
  @Idempotent()
  @Post('versions')
  @ApiOperation({ summary: 'Create a DRAFT book version' })
  @ApiHeader({
    name: 'Idempotency-Key', required: true,
    description: '8-128 characters. Reuse for retries within 24 hours.',
  })
  @ApiConflictResponse({ description: 'Idempotency key conflict or business conflict' })
  @ApiCreatedResponse({ type: CreateVersionResponseDto })
  createVersion(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @Headers('idempotency-key') key: string,
    @Body() dto: CreateVersionDto,
    @Req() request: RequestWithId,
  ) {
    return this.service.createVersion(auth, bookId, dto, key, request.requestId);
  }

  @Get('versions/:versionId')
  @ApiOperation({ summary: 'Get a version with validation status' })
  @ApiOkResponse({ type: VersionDetailDto })
  getVersion(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
  ) {
    return this.service.getVersion(auth, bookId, versionId);
  }

  @MinimumRole('EDITOR')
  @Idempotent()
  @HttpCode(202)
  @Post('validation-runs')
  @ApiOperation({ summary: 'Queue a validation run for a version' })
  @ApiHeader({
    name: 'Idempotency-Key', required: true,
    description: '8-128 characters. Reuse for retries within 24 hours.',
  })
  @ApiConflictResponse({ description: 'Idempotency key conflict or business conflict' })
  @ApiAcceptedResponse({ type: ValidationRunResponseDto })
  triggerValidation(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @Headers('idempotency-key') key: string,
    @Body() dto: TriggerValidationDto,
    @Req() request: RequestWithId,
  ) {
    return this.service.triggerValidation(
      auth,
      bookId,
      dto.versionId,
      key,
      request.requestId,
    );
  }

  @Get('validation-runs/:jobId')
  @ApiOperation({ summary: 'Get a validation run and its findings' })
  @ApiOkResponse({ type: ValidationRunDetailDto })
  getValidationRun(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @Param('jobId', ParseUUIDPipe) jobId: string,
  ) {
    return this.service.getValidationRun(auth, bookId, jobId);
  }

  @Get('preview')
  @ApiOperation({ summary: 'Get a short-lived signed admin preview URL' })
  @ApiOkResponse({ type: PreviewResponseDto })
  getPreview(
    @CurrentUser() auth: AuthUser,
    @Param('bookId', ParseUUIDPipe) bookId: string,
    @Req() request: RequestWithId,
  ) {
    return this.service.getPreview(auth, bookId, request.requestId);
  }
}
