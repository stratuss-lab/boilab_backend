import { ApiProperty } from '@nestjs/swagger';

export class AppConfigResponseDto {
  @ApiProperty({
    description:
      'Minimum supported application version for the resolved client scope.',
    example: '1.0.0',
    nullable: true,
    type: String,
  })
  minimumSupportedVersion!: string | null;

  @ApiProperty({
    description:
      'Whether the client should enter maintenance mode.',
    example: false,
  })
  maintenanceMode!: boolean;

  @ApiProperty({
    description:
      'Resolved server-owned feature flags available to the client.',
    type: 'object',
    additionalProperties: {
      type: 'boolean',
    },
    example: {
      newReaderNavigation: true,
    },
  })
  featureFlags!: Record<string, boolean>;

  @ApiProperty({
    description:
      'Public legal URLs or route metadata. Never contains secrets.',
    type: 'object',
    additionalProperties: true,
    example: {
      terms: 'https://boilab.app/terms',
      privacy: 'https://boilab.app/privacy',
    },
  })
  legalUrls!: Record<string, unknown>;

  @ApiProperty({
    description:
      'Guest browsing and preview policy exposed to clients.',
    type: 'object',
    additionalProperties: true,
    example: {
      browsingEnabled: true,
      previewEnabled: true,
    },
  })
  guestPolicy!: Record<string, unknown>;
}

export class AppConfigResponseMetaDto {
  @ApiProperty({
    description:
      'Request correlation identifier.',
    example: 'req_01...',
    required: false,
  })
  requestId?: string;
}

export class AppConfigEnvelopeResponseDto {
  @ApiProperty({
    type: AppConfigResponseDto,
  })
  data!: AppConfigResponseDto;

  @ApiProperty({
    type: AppConfigResponseMetaDto,
  })
  meta!: AppConfigResponseMetaDto;
}
