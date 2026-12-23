import { IdempotencyCleanupService } from './maintenance/idempotency-cleanup.service';
import { Module } from '@nestjs/common';
import { AppConfigModule } from '@app/config/config.module';
import { DatabaseModule } from '@app/database/database.module';
import { RedisModule } from '@app/redis/redis.module';
import { StorageModule } from '@app/storage/storage.module';
import { QueueModule } from '@app/queue/queue.module';
import { ObservabilityModule } from '@app/observability/observability.module';
import { NotificationsInfrastructureModule } from '@app/notifications/notifications.module';
import { EpubModule } from '@app/epub/epub.module';
import { DomainEventsModule } from '@app/domain-events/domain-events.module';
import { AuditModule } from '@app/audit/audit.module';
import { PartitionMaintenanceService } from './maintenance/partition-maintenance.service';
import { SuperAdminBootstrapService } from './maintenance/super-admin-bootstrap.service';
import { JobProcessorService } from './jobs/job-processor.service';

@Module({
  imports: [
    AppConfigModule,
    DatabaseModule,
    RedisModule,
    StorageModule,
    QueueModule,
    ObservabilityModule,
    NotificationsInfrastructureModule,
    EpubModule,
    DomainEventsModule,
    AuditModule,
  ],
  providers: [
    IdempotencyCleanupService,
    PartitionMaintenanceService,
    SuperAdminBootstrapService,
    JobProcessorService,
  ],
})
export class WorkerModule {}