import {
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl as presignS3Url } from '@aws-sdk/s3-request-presigner';
import { getSignedUrl as signCloudFrontUrl } from '@aws-sdk/cloudfront-signer';
import { createWriteStream } from 'node:fs';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface CreateUploadUrlInput {
  /** Object key within the private bucket, e.g. `quarantine/<uuid>.epub`. */
  key: string;
  /** Required Content-Type the client must send on the PUT. */
  contentType: string;
  /** A retry can only reuse the original upload window. */
  notAfter?: Date;
}

export interface PresignedUpload {
  url: string;
  /** ISO-8601 UTC expiry; after this the presigned URL is rejected. */
  expiresAt: string;
}

export type ProtectedDelivery = 'cloudfront' | 's3';

export interface SignedContent {
  url: string;
  expiresAt: string;
  /** Which signing path produced the URL. */
  delivery: ProtectedDelivery;
}

/**
 * Boundary for private S3 objects and short-lived protected delivery.
 *
 * - Uploads use short-lived S3 presigned PUT URLs (binary never proxied through the API).
 * - Protected content uses CloudFront signed URLs when a CloudFront key-pair is
 *   configured, and otherwise falls back to short-lived S3 presigned GET URLs.
 *
 * Permanent/public EPUB URLs are never issued.
 */
@Injectable()
export class StorageService {
  private readonly bucket: string;
  private readonly region: string;
  private readonly cloudFrontBaseUrl: string;
  private readonly cloudFrontKeyPairId: string;
  private readonly cloudFrontPrivateKey: string;
  private readonly uploadTtlSeconds: number;
  private readonly contentTtlSeconds: number;
  private readonly s3Client?: S3Client;

  /** True when a private bucket is configured and S3 operations can run. */
  readonly storageEnabled: boolean;
  /** True when CloudFront signed-URL delivery is fully configured. */
  readonly cloudFrontSigningEnabled: boolean;

  constructor(config: ConfigService) {
    this.region = config.getOrThrow<string>('AWS_REGION');
    this.bucket = config.get<string>('S3_PRIVATE_BUCKET', '').trim();
    this.cloudFrontBaseUrl = this.normalizeBaseUrl(
      config.get<string>('CLOUDFRONT_DOMAIN', ''),
    );
    this.cloudFrontKeyPairId = config
      .get<string>('CLOUDFRONT_KEY_PAIR_ID', '')
      .trim();
    this.cloudFrontPrivateKey = this.normalizePrivateKey(
      config.get<string>('CLOUDFRONT_PRIVATE_KEY', ''),
    );
    this.uploadTtlSeconds = config.get<number>(
      'PRESIGNED_UPLOAD_TTL_SECONDS',
      900,
    );
    this.contentTtlSeconds = config.get<number>(
      'SIGNED_CONTENT_TTL_SECONDS',
      300,
    );

    this.storageEnabled = Boolean(this.bucket);
    this.s3Client = this.storageEnabled
      ? new S3Client({ region: this.region })
      : undefined;
    this.cloudFrontSigningEnabled = Boolean(
      this.cloudFrontBaseUrl &&
        this.cloudFrontKeyPairId &&
        this.cloudFrontPrivateKey,
    );
  }

  /** The configured private bucket name (empty when storage is disabled). */
  get privateBucket(): string {
    return this.bucket;
  }

  /**
   * Short-lived presigned S3 PUT URL for an admin upload. The caller is
   * responsible for key conventions (quarantine prefix) and MIME/size policy.
   */
  async createUploadUrl(
    input: CreateUploadUrlInput,
  ): Promise<PresignedUpload> {
    const client = this.requireS3();

    // Use one whole-second clock for the signature and the persisted deadline.
    const signingDate = new Date(Math.floor(Date.now() / 1000) * 1000);
    const start = signingDate.getTime();
    const expiresIn = input.notAfter === undefined
      ? this.uploadTtlSeconds
      : Math.min(this.uploadTtlSeconds, Math.floor((input.notAfter.getTime() - start) / 1000));
    if (!Number.isFinite(expiresIn) || expiresIn < 1) {
      throw new ConflictException('Upload window expired. Start a new upload.');
    }

    const url = await presignS3Url(
      client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: input.key,
        ContentType: input.contentType,
      }),
      { expiresIn, signingDate },
    );

    const deadline = start + expiresIn * 1000;
    if (deadline <= Date.now()) {
      throw new ConflictException('Upload window expired. Start a new upload.');
    }
    return { url, expiresAt: new Date(deadline).toISOString() };
  }

  /**
   * Short-lived signed URL for protected content (e.g. a published EPUB).
   * Prefers CloudFront signed URLs; falls back to an S3 presigned GET.
   */
  async createProtectedContentUrl(
    key: string,
  ): Promise<SignedContent> {
    const expiresAt = this.expiryIso(this.contentTtlSeconds);

    if (this.cloudFrontSigningEnabled) {
      const url = signCloudFrontUrl({
        url: `${this.cloudFrontBaseUrl}/${this.encodeKeyForUrl(key)}`,
        keyPairId: this.cloudFrontKeyPairId,
        privateKey: this.cloudFrontPrivateKey,
        dateLessThan: expiresAt,
      });

      return { url, expiresAt, delivery: 'cloudfront' };
    }

    const client = this.requireS3();

    const url = await presignS3Url(
      client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
      { expiresIn: this.contentTtlSeconds },
    );

    return { url, expiresAt, delivery: 's3' };
  }

  /**
   * Download a private object to a local file (used by the validation worker
   * before scanning). Streams the body; never buffers the whole object.
   */
  async downloadToFile(
    key: string,
    destinationPath: string,
  ): Promise<void> {
    const client = this.requireS3();

    const response = await client.send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
    );

    const body = response.Body as Readable | undefined;

    if (!body) {
      throw new ServiceUnavailableException(
        'Object storage returned an empty object body.',
      );
    }

    await pipeline(body, createWriteStream(destinationPath));
  }

  private requireS3(): S3Client {
    if (!this.s3Client) {
      throw new ServiceUnavailableException(
        'Object storage is not configured.',
      );
    }

    return this.s3Client;
  }

  private expiryIso(ttlSeconds: number): string {
    return new Date(Date.now() + ttlSeconds * 1000).toISOString();
  }

  private encodeKeyForUrl(key: string): string {
    return key
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/');
  }

  private normalizeBaseUrl(value: string): string {
    const trimmed = value.trim().replace(/\/+$/, '');

    if (!trimmed) {
      return '';
    }

    return /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
  }

  private normalizePrivateKey(value: string): string {
    // Secrets are often stored with literal "\n" instead of real newlines.
    return value.includes('\\n') ? value.replace(/\\n/g, '\n') : value;
  }
}
