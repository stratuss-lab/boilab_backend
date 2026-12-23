import { IdempotencyCleanupService } from './maintenance/idempotency-cleanup.service';
import { Logger } from '@nestjs/common';
import type { INestApplicationContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AssetValidationService } from '@app/epub/asset-validation.service';
import { PartitionMaintenanceService } from './maintenance/partition-maintenance.service';
import { SuperAdminBootstrapService } from './maintenance/super-admin-bootstrap.service';
import { JobProcessorService } from './jobs/job-processor.service';
import { WorkerModule } from './worker.module';

const bootstrapLogger = new Logger('WorkerBootstrap');

const CLEANUP_COMMAND = 'cleanup-idempotency';
const PARTITION_MAINTENANCE_COMMAND = 'partition-maintenance';
const VALIDATE_ASSET_COMMAND = 'validate-asset';
const BOOTSTRAP_SUPER_ADMIN_COMMAND = 'bootstrap-super-admin';
const PROCESS_JOBS_COMMAND = 'process-jobs';

async function runProcessJobs(app: INestApplicationContext): Promise<void> {
  const service = app.get(JobProcessorService);
  // `process-jobs --once` drains the queue a single time (useful in CI/cron);
  // without it, poll continuously until the process is stopped.
  if (process.argv.includes('--once')) {
    const count = await service.drainOnce();
    bootstrapLogger.log(`Drained ${count} queued validation job(s).`);
    return;
  }
  const rawInterval = Number(process.argv[3]);
  const intervalMs =
    Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : 3000;
  await service.run(intervalMs);
}

async function runSuperAdminBootstrap(
  app: INestApplicationContext,
): Promise<void> {
  const subject = process.argv[3];
  if (!subject) {
    throw new Error(
      `"${BOOTSTRAP_SUPER_ADMIN_COMMAND}" requires a Cognito subject argument ` +
        `(optionally followed by email and issuer).`,
    );
  }
  const email = process.argv[4];
  const issuer = process.argv[5];

  const service = app.get(SuperAdminBootstrapService);
  await service.run(subject, email, issuer);
}

async function runPartitionMaintenance(
  app: INestApplicationContext,
): Promise<void> {
  const config = app.get(ConfigService);

  const configuredMonthsAhead = config.getOrThrow<number>(
    'PARTITION_MAINTENANCE_MONTHS_AHEAD',
  );

  const rawMonthsAhead = process.argv[3];

  const monthsAhead =
    rawMonthsAhead === undefined
      ? configuredMonthsAhead
      : Number(rawMonthsAhead);

  const service = app.get(PartitionMaintenanceService);
  await service.run(monthsAhead);
}

async function runAssetValidation(
  app: INestApplicationContext,
): Promise<void> {
  const uploadId = process.argv[3];

  if (!uploadId) {
    throw new Error(
      `"${VALIDATE_ASSET_COMMAND}" requires an uploadId argument.`,
    );
  }

  const service = app.get(AssetValidationService);
  const outcome = await service.validateUpload(uploadId);

  bootstrapLogger.log(
    JSON.stringify({
      event: 'asset_validation_complete',
      uploadId: outcome.uploadId,
      jobId: outcome.jobId,
      uploadStatus: outcome.uploadStatus,
      versionState: outcome.versionState,
      reason: outcome.reason ?? null,
    }),
  );
}

async function bootstrap(): Promise<void> {
  const command = process.argv[2];

  if (
    command !== CLEANUP_COMMAND &&
    command !== PARTITION_MAINTENANCE_COMMAND &&
    command !== VALIDATE_ASSET_COMMAND &&
    command !== BOOTSTRAP_SUPER_ADMIN_COMMAND &&
    command !== PROCESS_JOBS_COMMAND
  ) {
    throw new Error(
      `Unsupported worker command "${command ?? '<none>'}". ` +
        `Supported commands: "${PROCESS_JOBS_COMMAND} [intervalMs|--once]", ` +
        `"${CLEANUP_COMMAND} [batchSize]", ` +
        `"${PARTITION_MAINTENANCE_COMMAND}", ` +
        `"${VALIDATE_ASSET_COMMAND} <uploadId>", ` +
        `"${BOOTSTRAP_SUPER_ADMIN_COMMAND} <subject> [email] [issuer]".`,
    );
  }

  const app =
    await NestFactory.createApplicationContext(WorkerModule);

  app.enableShutdownHooks();

  try {
    if (command === CLEANUP_COMMAND) {
      const raw = process.argv[3];
      if (process.argv.length > 4 || (raw !== undefined && !/^[1-9]\d*$/.test(raw))) {
        throw new Error('Expected cleanup-idempotency [batchSize].');
      }
      const removed = await app.get(IdempotencyCleanupService).run(
        raw === undefined ? undefined : Number(raw),
      );
      bootstrapLogger.log(`Removed ${removed} expired idempotency record(s).`);
    } else if (command === PARTITION_MAINTENANCE_COMMAND) {
      await runPartitionMaintenance(app);
    } else if (command === VALIDATE_ASSET_COMMAND) {
      await runAssetValidation(app);
    } else if (command === PROCESS_JOBS_COMMAND) {
      await runProcessJobs(app);
    } else {
      await runSuperAdminBootstrap(app);
    }
  } finally {
    await app.close();
  }
}

void bootstrap().catch((error: unknown) => {
  if (error instanceof Error) {
    bootstrapLogger.error(error.message, error.stack);
  } else {
    bootstrapLogger.error(
      'Worker bootstrap failed with an unknown error.',
    );
  }

  process.exitCode = 1;
});
