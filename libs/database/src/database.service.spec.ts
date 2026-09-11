import type { PoolClient } from 'pg';
import { DatabaseService } from './database.service';

describe('DatabaseService.withTransaction', () => {
  let query: jest.Mock;
  let release: jest.Mock;
  let connect: jest.Mock;
  let client: PoolClient;
  let service: DatabaseService;

  beforeEach(() => {
    query = jest.fn().mockResolvedValue({
      rows: [],
      rowCount: 0,
    });

    release = jest.fn();

    client = {
      query,
      release,
    } as unknown as PoolClient;

    connect = jest.fn().mockResolvedValue(
      client,
    );

    service = Object.create(
      DatabaseService.prototype,
    ) as DatabaseService;

    (
      service as unknown as {
        pool: {
          connect: jest.Mock;
        };
      }
    ).pool = {
      connect,
    };
  });

  it('commits and releases the same client when the operation succeeds', async () => {
    const operation = jest.fn(
      async (
        transactionClient: PoolClient,
      ) => {
        expect(transactionClient).toBe(
          client,
        );

        await transactionClient.query(
          'SELECT 1',
        );

        return 'done';
      },
    );

    const result =
      await service.withTransaction(
        operation,
      );

    expect(result).toBe('done');
    expect(connect).toHaveBeenCalledTimes(1);
    expect(operation).toHaveBeenCalledTimes(1);

    expect(query.mock.calls).toEqual([
      ['BEGIN'],
      ['SELECT 1'],
      ['COMMIT'],
    ]);

    expect(release).toHaveBeenCalledTimes(1);
  });

  it('preserves the original error and destroys the client when rollback also fails', async () => {
    const originalError =
      new Error('operation failed');

    query
      .mockResolvedValueOnce({
        rows: [],
        rowCount: 0,
      })
      .mockRejectedValueOnce(
        new Error('rollback failed'),
      );

    const operation = jest.fn(
      () => Promise.reject(originalError),
    );

    let caught: unknown;

    try {
      await service.withTransaction(
        operation,
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(originalError);

    expect(query.mock.calls).toEqual([
      ['BEGIN'],
      ['ROLLBACK'],
    ]);

    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(
      true,
    );
  });
  it('rolls back, releases the client, and rethrows the original operation error', async () => {
    const originalError =
      new Error('operation failed');

    const operation = jest.fn(
      () => Promise.reject(originalError),
    );

    let caught: unknown;

    try {
      await service.withTransaction(
        operation,
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(originalError);

    expect(query.mock.calls).toEqual([
      ['BEGIN'],
      ['ROLLBACK'],
    ]);

    expect(release).toHaveBeenCalledTimes(1);
  });
});