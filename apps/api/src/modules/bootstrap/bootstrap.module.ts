import { Module } from '@nestjs/common';
import { BootstrapController } from './bootstrap.controller';
import { BootstrapService } from './bootstrap.service';

@Module({
  controllers: [
    BootstrapController,
  ],
  providers: [
    BootstrapService,
  ],
})
export class BootstrapModule {}

/**
 * Application configuration and startup bootstrap contract.
 * Controllers/services/DTOs are implemented endpoint-by-endpoint from API Spec v1.2.
 * Database assumptions are intentionally deferred.
 */
