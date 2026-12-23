import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { getSignedUrl as presignS3Url } from '@aws-sdk/s3-request-presigner';
import { getSignedUrl as signCloudFrontUrl } from '@aws-sdk/cloudfront-signer';
import { StorageService } from './storage.service';

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn().mockImplementation(() => ({ __kind: 's3' })),
  PutObjectCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ input, __command: 'put' })),
  GetObjectCommand: jest
    .fn()
    .mockImplementation((input: unknown) => ({ input, __command: 'get' })),
}));

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

jest.mock('@aws-sdk/cloudfront-signer', () => ({
  getSignedUrl: jest.fn(),
}));

const presignS3 = presignS3Url as jest.MockedFunction<typeof presignS3Url>;
const signCloudFront = signCloudFrontUrl as jest.MockedFunction<
  typeof signCloudFrontUrl
>;

function configFrom(
  values: Record<string, unknown>,
): ConfigService {
  return {
    get: (key: string, defaultValue?: unknown) =>
      key in values ? values[key] : defaultValue,
    getOrThrow: (key: string) => {
      if (!(key in values)) {
        throw new Error(`missing ${key}`);
      }
      return values[key];
    },
  } as unknown as ConfigService;
}

const BASE = {
  AWS_REGION: 'eu-north-1',
  S3_PRIVATE_BUCKET: 'boilab-private',
  PRESIGNED_UPLOAD_TTL_SECONDS: 900,
  SIGNED_CONTENT_TTL_SECONDS: 300,
};

const CLOUD_FRONT = {
  CLOUDFRONT_DOMAIN: 'https://cdn.boilab.app',
  CLOUDFRONT_KEY_PAIR_ID: 'K123',
  CLOUDFRONT_PRIVATE_KEY:
    '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
};

type S3Call = [unknown, { __command: string }, { expiresIn: number }];
type CfArg = { url: string; keyPairId: string; privateKey: string };

describe('StorageService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    presignS3.mockResolvedValue('https://s3.example/signed');
    signCloudFront.mockReturnValue('https://cdn.boilab.app/signed');
  });

  it('reports storage enabled and CloudFront signing based on configuration', () => {
    const s3Only = new StorageService(configFrom(BASE));
    expect(s3Only.storageEnabled).toBe(true);
    expect(s3Only.cloudFrontSigningEnabled).toBe(false);

    const withCloudFront = new StorageService(
      configFrom({ ...BASE, ...CLOUD_FRONT }),
    );
    expect(withCloudFront.cloudFrontSigningEnabled).toBe(true);
  });

  it('is disabled when no private bucket is configured', () => {
    const service = new StorageService(
      configFrom({ ...BASE, S3_PRIVATE_BUCKET: '' }),
    );
    expect(service.storageEnabled).toBe(false);
  });

  it('creates a presigned S3 PUT upload URL with an expiry', async () => {
    const service = new StorageService(configFrom(BASE));

    const result = await service.createUploadUrl({
      key: 'quarantine/a.epub',
      contentType: 'application/epub+zip',
    });

    expect(result.url).toBe('https://s3.example/signed');
    expect(Date.parse(result.expiresAt)).toBeGreaterThan(Date.now());

    const [, command, options] = presignS3.mock
      .calls[0] as unknown as S3Call;
    expect(command.__command).toBe('put');
    expect(options).toMatchObject({ expiresIn: 900 });
    expect(options).toHaveProperty('signingDate');
  });

  it('limits a retry to whole seconds remaining before the original expiry', async () => {
    const service = new StorageService(configFrom(BASE));
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_750);
    try {
      const result = await service.createUploadUrl({
        key: 'quarantine/test', contentType: 'image/png',
        notAfter: new Date(1_800_000_030_550),
      });
      const [, , options] = presignS3.mock.calls[0] as unknown as S3Call;
      expect(options).toEqual({ expiresIn: 30, signingDate: new Date(1_800_000_000_000) });
      expect(Date.parse(result.expiresAt)).toBe(1_800_000_030_000);
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects expired or invalid upload deadlines before signing', async () => {
    const service = new StorageService(configFrom(BASE));
    for (const notAfter of [new Date(0), new Date(NaN)]) {
      await expect(service.createUploadUrl({
        key: 'quarantine/test', contentType: 'image/png', notAfter,
      })).rejects.toBeInstanceOf(ConflictException);
    }
    expect(presignS3).not.toHaveBeenCalled();
  });

  it('does not return a URL that expired while signing', async () => {
    const service = new StorageService(configFrom(BASE));
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    try {
      presignS3.mockImplementationOnce(() => {
        clock.mockReturnValue(1_800_000_015_000);
        return Promise.resolve('https://s3.example/signed');
      });
      await expect(service.createUploadUrl({
        key: 'quarantine/test', contentType: 'image/png', notAfter: new Date(1_800_000_010_000),
      })).rejects.toBeInstanceOf(ConflictException);
    } finally {
      clock.mockRestore();
    }
  });

  it('throws ServiceUnavailable for uploads when storage is not configured', async () => {
    const service = new StorageService(
      configFrom({ ...BASE, S3_PRIVATE_BUCKET: '' }),
    );

    await expect(
      service.createUploadUrl({ key: 'k', contentType: 'x' }),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(presignS3).not.toHaveBeenCalled();
  });

  it('signs protected content via CloudFront when configured', async () => {
    const service = new StorageService(
      configFrom({ ...BASE, ...CLOUD_FRONT }),
    );

    const result = await service.createProtectedContentUrl(
      'books/v1/book.epub',
    );

    expect(result.delivery).toBe('cloudfront');
    expect(result.url).toBe('https://cdn.boilab.app/signed');
    expect(presignS3).not.toHaveBeenCalled();

    const arg = signCloudFront.mock.calls[0][0] as unknown as CfArg;
    expect(arg.url).toBe('https://cdn.boilab.app/books/v1/book.epub');
    expect(arg.keyPairId).toBe('K123');
    // escaped "\n" sequences are normalized to real newlines
    expect(arg.privateKey).toContain('\n');
    expect(arg.privateKey).not.toContain('\\n');
  });

  it('falls back to a presigned S3 GET when CloudFront is not configured', async () => {
    const service = new StorageService(configFrom(BASE));

    const result = await service.createProtectedContentUrl(
      'books/v1/book.epub',
    );

    expect(result.delivery).toBe('s3');
    expect(result.url).toBe('https://s3.example/signed');
    expect(signCloudFront).not.toHaveBeenCalled();

    const [, command, options] = presignS3.mock
      .calls[0] as unknown as S3Call;
    expect(command.__command).toBe('get');
    expect(options).toEqual({ expiresIn: 300 });
  });

  it('normalizes a CloudFront domain supplied without a scheme', async () => {
    const service = new StorageService(
      configFrom({
        ...BASE,
        ...CLOUD_FRONT,
        CLOUDFRONT_DOMAIN: 'cdn.boilab.app',
      }),
    );

    await service.createProtectedContentUrl('cover.jpg');

    const arg = signCloudFront.mock.calls[0][0] as unknown as CfArg;
    expect(arg.url).toBe('https://cdn.boilab.app/cover.jpg');
  });
});
