import { Module } from '@nestjs/common';
import { IdentityController } from './identity.controller';
import { IdentityService } from './identity.service';

@Module({
  controllers: [
    IdentityController,
  ],
  providers: [
    IdentityService,
  ],
})
export class IdentityModule {}

/**
 * Identity API surface is implemented endpoint-by-endpoint from API Spec v1.2.
 * GET /me is currently wired; remaining identity endpoints stay deferred.
 */
