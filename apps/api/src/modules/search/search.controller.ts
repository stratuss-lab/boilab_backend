import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CachePublic } from '@app/cache/cache-policy.decorator';
import { Public } from '@app/common/decorators/public.decorator';
import { RateLimit } from '@app/rate-limit/rate-limit.decorator';
import { SearchQueryDto, SearchResponseDto } from './dto/search.dto';
import { SearchService } from './search.service';

@ApiTags('Search')
@Controller('search')
export class SearchController {
  constructor(private readonly service: SearchService) {}

  @Public()
  @CachePublic(30)
  @RateLimit({ limit: 30, windowSeconds: 60, scope: 'ip' })
  @Get()
  @ApiOperation({
    summary: 'Full-text + typo-tolerant search over books, authors, translators',
  })
  @ApiOkResponse({ type: SearchResponseDto })
  search(@Query() query: SearchQueryDto): Promise<SearchResponseDto> {
    return this.service.search(query);
  }
}
