import { Transform, type TransformFnParams } from 'class-transformer';
import {
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

export const APP_CONFIG_CLIENT_PLATFORMS = [
  'ANDROID',
  'IOS',
  'WEB',
  'WINDOWS',
] as const;

export type AppConfigClientPlatform =
  (typeof APP_CONFIG_CLIENT_PLATFORMS)[number];

export class GetAppConfigQueryDto {
  @ApiPropertyOptional({
    description: 'Client platform requesting bootstrap configuration.',
    enum: APP_CONFIG_CLIENT_PLATFORMS,
    example: 'ANDROID',
  })
  @IsOptional()
  @Transform((params: TransformFnParams) => {
    const value: unknown = params.value;

    return typeof value === 'string'
      ? value.trim().toUpperCase()
      : value;
  })
  @IsIn(APP_CONFIG_CLIENT_PLATFORMS)
  platform?: AppConfigClientPlatform;

  @ApiPropertyOptional({
    description: 'Current client application version.',
    example: '1.0.0',
    maxLength: 32,
  })
  @IsOptional()
  @Transform((params: TransformFnParams) => {
    const value: unknown = params.value;

    return typeof value === 'string'
      ? value.trim()
      : value;
  })
  @IsString()
  @Matches(
    /^\d+(?:\.\d+){0,3}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
    {
      message:
        'appVersion must be a valid client version such as 1.0.0 or 1.0.0-beta.1',
    },
  )
  @MaxLength(32)
  appVersion?: string;

  @ApiPropertyOptional({
    description: 'Client locale, for example bn-BD or en-US.',
    example: 'bn-BD',
    maxLength: 20,
  })
  @IsOptional()
  @Transform((params: TransformFnParams) => {
    const value: unknown = params.value;

    return typeof value === 'string'
      ? value.trim()
      : value;
  })
  @IsString()
  @MaxLength(20)
  locale?: string;
}
