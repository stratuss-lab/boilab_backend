import { ApiProperty } from '@nestjs/swagger';

export type MeUserStatus =
  | 'ACTIVE'
  | 'SUSPENDED'
  | 'DISABLED'
  | 'DELETED';

export class MeResponseDto {
  @ApiProperty({
    description:
      'Opaque internal Boilab user identifier.',
    example: '0198f4c8-5fd7-7f02-a2e4-24cc7d49f651',
  })
  id!: string;

  @ApiProperty({
    description:
      'User-editable display name.',
    example: 'Reader Name',
    nullable: true,
    type: String,
  })
  displayName!: string | null;

  @ApiProperty({
    description:
      'Current contact/profile email snapshot when available.',
    example: 'reader@example.com',
    nullable: true,
    type: String,
  })
  email!: string | null;

  @ApiProperty({
    description:
      'Profile avatar URL when available.',
    example: 'https://example.com/avatar.jpg',
    nullable: true,
    type: String,
  })
  avatarUrl!: string | null;

  @ApiProperty({
    description:
      'Current Boilab account status.',
    enum: [
      'ACTIVE',
      'SUSPENDED',
      'DISABLED',
      'DELETED',
    ],
    example: 'ACTIVE',
  })
  status!: MeUserStatus;

  @ApiProperty({
    description:
      'True when onboarding has not yet been completed.',
    example: true,
  })
  isNewUser!: boolean;

  @ApiProperty({
    description:
      'True when initial user preferences have been configured.',
    example: false,
  })
  preferencesConfigured!: boolean;
}

export class MeResponseMetaDto {
  @ApiProperty({
    description:
      'Request correlation identifier.',
    example: 'req_01...',
    required: false,
  })
  requestId?: string;
}

export class MeEnvelopeResponseDto {
  @ApiProperty({
    type: MeResponseDto,
  })
  data!: MeResponseDto;

  @ApiProperty({
    type: MeResponseMetaDto,
  })
  meta!: MeResponseMetaDto;
}