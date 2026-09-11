import {
  Injectable,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'node:fs';
import {
  Pool,
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from 'pg';

type DatabaseSslMode =
  | 'disable'
  | 'require'
  | 'verify-full';

@Injectable()
export class DatabaseService
  implements OnModuleDestroy
{
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    const sslMode =
      config.get<DatabaseSslMode>(
        'DATABASE_SSL_MODE',
      ) ?? 'disable';

    let ssl: PoolConfig['ssl'] = false;

    if (sslMode === 'require') {
      ssl = {
        rejectUnauthorized: false,
      };
    }

    if (sslMode === 'verify-full') {
      const caPath =
        config.getOrThrow<string>(
          'DATABASE_SSL_CA_PATH',
        );

      let ca: string;

      try {
        ca = readFileSync(
          caPath,
          'utf8',
        );
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : 'unknown error';

        throw new Error(
          `Failed to read PostgreSQL CA bundle from "${caPath}": ${message}`,
        );
      }

      ssl = {
        rejectUnauthorized: true,
        ca,
      };
    }

    this.pool = new Pool({
      connectionString:
        config.getOrThrow<string>(
          'DATABASE_URL',
        ),
      max: 5,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      application_name:
        'boilab-backend',
      ssl,
    });
  }

  async query<
    T extends QueryResultRow =
      QueryResultRow,
  >(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<T>> {
    return this.pool.query<T>(
      text,
      values,
    );
  }

  async withTransaction<T>(
    operation: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.pool.connect();
    let destroyClient = false;

    try {
      await client.query('BEGIN');

      const result = await operation(client);

      await client.query('COMMIT');

      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        destroyClient = true;
      }

      throw error;
    } finally {
      client.release(destroyClient);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }
}