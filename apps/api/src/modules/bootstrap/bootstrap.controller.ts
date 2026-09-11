import {
  Controller,
  Get,
  Query,
} from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import { OptionalAuth } from '@app/common/decorators/public.decorator';
import { CachePublic } from '@app/cache/cache-policy.decorator';
import { BootstrapService } from './bootstrap.service';
import { GetAppConfigQueryDto } from './dto/get-app-config-query.dto';
import { AppConfigEnvelopeResponseDto } from './dto/app-config-response.dto';

@ApiTags('Bootstrap')
@Controller('app-config')
export class BootstrapController {
  constructor(
    private readonly bootstrapService: BootstrapService,
  ) {}

  @OptionalAuth()
  @CachePublic(60)
  @Get()
  @ApiOperation({
    summary: 'Get runtime application configuration',
    description:
      'Returns platform/locale-aware bootstrap configuration, feature flags, legal metadata, and guest policy.',
  })
  @ApiOkResponse({
    description:
      'Application bootstrap configuration resolved successfully.',
    type: AppConfigEnvelopeResponseDto,
  })
  @ApiServiceUnavailableResponse({
    description:
      'Application configuration is unavailable.',
  })
  getAppConfig(
    @Query() query: GetAppConfigQueryDto,
  ) {
    return this.bootstrapService.getAppConfig(
      query,
    );
  }
}
